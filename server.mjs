import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from './index.js';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Math.max(1, Number(process.env.PORT || 3721));
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.resolve(
	process.env.CTS_DATA_DIR || path.join(os.homedir(), 'Documents', 'CTS-testagent')
);
const LLM_CONFIG_FILE = path.join(DATA_DIR, 'standalone-llm.json');
const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';
const DEFAULT_MODEL = 'deepseek-chat';

function maskKey(key) {
	const clean = String(key || '').trim();
	if (!clean) return '';
	if (clean.length <= 8) return '****';
	return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

function readLegacyCredentials() {
	const credPath = process.env.CTS_CREDENTIALS || path.join(os.homedir(), '.dsh', '.credentials.yaml');
	try {
		const raw = fsSync.readFileSync(credPath, 'utf8');
		const pick = (name) => {
			const hit = new RegExp(`^\\s*${name}:\\s*['"]?([^'"\\s]+)['"]?\\s*$`, 'm').exec(raw);
			return hit ? hit[1].trim() : '';
		};
		const xmKey = pick('XIAOMI_API_KEY');
		if (xmKey) return { baseUrl: 'https://api.xiaomimimo.com/v1', apiKey: xmKey, model: 'mimo-v2.6-flash', source: 'legacy-credentials' };
		const dsKey = pick('DEEPSEEK_API_KEY');
		if (dsKey) return { baseUrl: DEFAULT_BASE_URL, apiKey: dsKey, model: DEFAULT_MODEL, source: 'legacy-credentials' };
		const oaKey = pick('OPENAI_API_KEY');
		if (oaKey) return { baseUrl: 'https://api.openai.com/v1', apiKey: oaKey, model: 'gpt-4o', source: 'legacy-credentials' };
		const orKey = pick('OPENROUTER_API_KEY');
		if (orKey) return { baseUrl: 'https://openrouter.ai/api/v1', apiKey: orKey, model: 'deepseek/deepseek-chat', source: 'legacy-credentials' };
	} catch {
		// 无旧凭据文件时忽略
	}
	return null;
}

function loadLlmConfig() {
	const envKey = String(process.env.CTS_LLM_API_KEY || process.env.XIAOMI_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || '').trim();
	let fileCfg = {};
	try {
		fileCfg = JSON.parse(fsSync.readFileSync(LLM_CONFIG_FILE, 'utf8'));
	} catch {
		fileCfg = {};
	}
	const hasFileKey = Boolean(String(fileCfg.apiKey || '').trim());
	if (envKey) {
		return {
			baseUrl: String(process.env.CTS_LLM_BASE_URL || fileCfg.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
			apiKey: envKey,
			model: String(process.env.CTS_LLM_MODEL || fileCfg.model || DEFAULT_MODEL).trim(),
			source: 'env'
		};
	}
	if (hasFileKey) {
		return {
			baseUrl: String(fileCfg.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
			apiKey: String(fileCfg.apiKey).trim(),
			model: String(fileCfg.model || DEFAULT_MODEL).trim(),
			source: 'standalone-file'
		};
	}
	const legacy = readLegacyCredentials();
	if (legacy) {
		return {
			baseUrl: String(fileCfg.baseUrl || legacy.baseUrl).trim().replace(/\/+$/, ''),
			apiKey: legacy.apiKey,
			model: String(fileCfg.model || legacy.model).trim(),
			source: legacy.source
		};
	}
	return {
		baseUrl: String(fileCfg.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
		apiKey: '',
		model: String(fileCfg.model || DEFAULT_MODEL).trim(),
		source: 'unconfigured'
	};
}

async function saveLlmConfig(patch = {}) {
	const prev = loadLlmConfig();
	let existingFile = {};
	try {
		existingFile = JSON.parse(await fs.readFile(LLM_CONFIG_FILE, 'utf8'));
	} catch {
		existingFile = {};
	}
	const nextBase = String(patch.baseUrl ?? existingFile.baseUrl ?? prev.baseUrl ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
	const nextModel = String(patch.model ?? existingFile.model ?? prev.model ?? DEFAULT_MODEL).trim();
	const nextKey = typeof patch.apiKey === 'string' && patch.apiKey.trim()
		? patch.apiKey.trim()
		: String(existingFile.apiKey || prev.apiKey || '').trim();
	if (!nextBase) throw new Error('Base URL 不能为空');
	if (!nextModel) throw new Error('Model 不能为空');
	await fs.mkdir(path.dirname(LLM_CONFIG_FILE), { recursive: true });
	await fs.writeFile(LLM_CONFIG_FILE, JSON.stringify({
		baseUrl: nextBase,
		apiKey: nextKey,
		model: nextModel,
		updatedAt: new Date().toISOString()
	}, null, 2), 'utf8');
	return loadLlmConfig();
}

function toOpenAiMessages(messages = []) {
	return messages.map((msg) => {
		if (!Array.isArray(msg.content)) return { role: msg.role, content: String(msg.content ?? '') };
		const hasImage = msg.content.some((part) => part?.type === 'image' || part?.type === 'image_url');
		if (!hasImage) {
			return {
				role: msg.role,
				content: msg.content.map((part) => part?.text ?? '').join('\n')
			};
		}
		return {
			role: msg.role,
			content: msg.content.map((part) => {
				if (part?.type === 'image' && part.data) {
					const mime = part.mediaType || 'image/png';
					return { type: 'image_url', image_url: { url: `data:${mime};base64,${part.data}` } };
				}
				if (part?.type === 'image_url') return part;
				return { type: 'text', text: String(part?.text ?? '') };
			})
		};
	});
}

function createOpenAiCompatibleLlm() {
	return {
		listProviders() {
			const cfg = loadLlmConfig();
			return [{ id: 'openai-compatible', name: '独立模型路由', model: cfg.model }];
		},
		async listModels() {
			const cfg = loadLlmConfig();
			return [{ id: cfg.model || DEFAULT_MODEL, name: cfg.model || DEFAULT_MODEL }];
		},
		async resolveModelInfo() {
			return { inputModalities: ['text', 'image'] };
		},
		async *stream({ model, messages, maxTokens = 6000, reasoningEffort }) {
			const cfg = loadLlmConfig();
			if (!cfg.apiKey) {
				yield {
					type: 'finish',
					reason: { kind: 'error', failure: { code: 'NO_API_KEY', message: '尚未配置模型 API Key，请点击右上角「平台设置 → 项目配置」填写 Base URL / API Key / Model' } }
				};
				return;
			}
			const endpoint = `${cfg.baseUrl}/chat/completions`;
			const IDLE_TIMEOUT_MS = 90_000;
			const baseBody = {
				model: model || cfg.model || DEFAULT_MODEL,
				messages: toOpenAiMessages(messages),
				max_tokens: maxTokens,
				stream: true
			};
			const ctrl = new AbortController();
			let timer = null;
			const resetTimer = () => {
				if (timer) clearTimeout(timer);
				timer = setTimeout(() => ctrl.abort(new Error('LLM_TIMEOUT')), IDLE_TIMEOUT_MS);
			};
			const sendReq = (extra = {}) => fetch(endpoint, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${cfg.apiKey}`
				},
				signal: ctrl.signal,
				body: JSON.stringify({ ...baseBody, ...extra })
			});
			try {
				resetTimer();
				let res = await sendReq(reasoningEffort === 'off' ? { thinking: { type: 'disabled' } } : {});
				if (res.status === 400 && reasoningEffort === 'off') {
					resetTimer();
					res = await sendReq({});
				}
				resetTimer();
				if (!res.ok || !res.body) {
					const errBody = await res.text().catch(() => '');
					yield {
						type: 'finish',
						reason: { kind: 'error', failure: { code: `HTTP_${res.status}`, message: `模型接口请求失败 (${res.status}): ${errBody.slice(0, 300)}` } }
					};
					return;
				}
				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let buf = '';
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					resetTimer();
					buf += decoder.decode(value, { stream: true });
					const lines = buf.split(/\r?\n/);
					buf = lines.pop() || '';
					for (const line of lines) {
						const trimmed = line.trim();
						if (!trimmed.startsWith('data:')) continue;
						const dataStr = trimmed.slice(5).trim();
						if (!dataStr) continue;
						if (dataStr === '[DONE]') {
							yield { type: 'finish', reason: { kind: 'stop' } };
							return;
						}
						try {
							const payload = JSON.parse(dataStr);
							const delta = payload?.choices?.[0]?.delta?.content;
							if (typeof delta === 'string' && delta.length > 0) {
								yield { type: 'text-delta', text: delta };
							}
						} catch {
							// 忽略不完整的 SSE 分片行
						}
					}
				}
				yield { type: 'finish', reason: { kind: 'stop' } };
			} catch (err) {
				if (ctrl.signal.aborted) {
					yield {
						type: 'finish',
						reason: { kind: 'error', failure: { code: 'LLM_TIMEOUT', message: '模型响应超时（90s 无新数据）' } }
					};
					return;
				}
				throw err;
			} finally {
				if (timer) clearTimeout(timer);
			}
		}
	};
}

function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			try {
				const text = Buffer.concat(chunks).toString('utf8').trim();
				resolve(text ? JSON.parse(text) : {});
			} catch (err) {
				reject(err);
			}
		});
		req.on('error', reject);
	});
}

function standaloneHtml() {
	return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CTS 测试工作台</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <style>
    html, body, #cts-standalone-root { margin: 0; padding: 0; height: 100%; width: 100%; background: #FAFAF7; }
    .cts-boot-err { padding: 32px; font-family: ui-monospace, monospace; color: #C63749; font-size: 13px; }
  </style>
</head>
<body>
  <div id="cts-standalone-root"></div>
  <script>
    window.__CTS_STANDALONE__ = true;
    window.__CTS_REGISTERED__ = {};
    window.__CTS_MODULE__ = null;
    window.__ModuleLoader__ = {
      load(mod) { window.__CTS_MODULE__ = mod; }
    };
  </script>
  <script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
  <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
  <script>
    if (!window.React) {
      document.write('<script crossorigin src="https://cdn.jsdelivr.net/npm/react@18/umd/react.production.min.js"><\\/script>');
      document.write('<script crossorigin src="https://cdn.jsdelivr.net/npm/react-dom@18/umd/react-dom.production.min.js"><\\/script>');
    }
  </script>
  <script src="/cts/client.js"></script>
  <script>
    (function boot() {
      var rootEl = document.getElementById('cts-standalone-root');
      if (!window.React || !window.ReactDOM) {
        rootEl.innerHTML = '<div class="cts-boot-err">React 运行时加载失败，请检查网络连接。</div>';
        return;
      }
      if (!window.__CTS_MODULE__) {
        rootEl.innerHTML = '<div class="cts-boot-err">工作台前端包 /cts/client.js 未加载成功。</div>';
        return;
      }
      var plugin = window.__CTS_MODULE__.factory(function (name) {
        if (name === 'react') return window.React;
        throw new Error('Unsupported dependency: ' + name);
      });
      var slots = {
        inject: function (_slot, fn) { fn(); },
        register: function (meta, comp) {
          window.__CTS_REGISTERED__[meta.name] = { meta: meta, comp: comp };
          return { meta: meta, comp: comp };
        }
      };
      plugin.apply({ slots: slots });
      var mainEntry = window.__CTS_REGISTERED__.main;
      if (!mainEntry) {
        rootEl.innerHTML = '<div class="cts-boot-err">未找到 main 插槽组件。</div>';
        return;
      }
      var el = window.React.createElement(mainEntry.comp);
      if (window.ReactDOM.createRoot) {
        window.ReactDOM.createRoot(rootEl).render(el);
      } else {
        window.ReactDOM.render(el, rootEl);
      }
    })();
  </script>
</body>
</html>`;
}

await fs.mkdir(DATA_DIR, { recursive: true });

const routes = new Map();
const cleanups = [];
const llm = createOpenAiCompatibleLlm();

apply({
	get: (name) => (name === 'llm' ? llm : undefined),
	effect(fn) {
		const dispose = fn();
		if (typeof dispose === 'function') cleanups.push(dispose);
	},
	webServer: {
		register: (route) => routes.set(route.path, route.handler)
	},
	tools: { register() {} },
	logger: {
		warn: (msg) => console.warn(msg)
	}
}, {
	dataDir: DATA_DIR,
	legacyRoot: false,
	pixsoMcpUrl: process.env.CTS_PIXSO_MCP_URL || 'http://127.0.0.1:3667/mcp'
});

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
	const pathname = url.pathname;

	if (req.method === 'GET' && (pathname === '/' || pathname === '/cts' || pathname === '/cts/')) {
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
		res.end(standaloneHtml());
		return;
	}
	if (req.method === 'GET' && pathname === '/cts/client.js') {
		const js = await fs.readFile(path.join(ROOT_DIR, 'client.js'), 'utf8');
		res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
		res.end(js);
		return;
	}
	if (req.method === 'GET' && pathname === '/favicon.svg') {
		const svg = await fs.readFile(path.join(ROOT_DIR, 'icon.svg'), 'utf8').catch(() => '<svg xmlns="http://www.w3.org/2000/svg"/>');
		res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8' });
		res.end(svg);
		return;
	}
	if (pathname === '/cts/standalone/llm') {
		if (req.method === 'GET') {
			const cfg = loadLlmConfig();
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify({
				ok: true,
				state: {
					baseUrl: cfg.baseUrl,
					model: cfg.model,
					hasKey: Boolean(cfg.apiKey),
					maskedKey: maskKey(cfg.apiKey),
					source: cfg.source,
					dataDir: DATA_DIR
				}
			}));
			return;
		}
		if (req.method === 'POST') {
			try {
				const body = await readJsonBody(req);
				const saved = await saveLlmConfig(body);
				res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({
					ok: true,
					state: {
						baseUrl: saved.baseUrl,
						model: saved.model,
						hasKey: Boolean(saved.apiKey),
						maskedKey: maskKey(saved.apiKey),
						source: saved.source,
						dataDir: DATA_DIR
					}
				}));
			} catch (err) {
				res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
			}
			return;
		}
	}

	const handler = routes.get(pathname);
	if (!handler) {
		res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
		res.end(`Not Found: ${pathname}`);
		return;
	}
	try {
		await handler(req, res);
	} catch (err) {
		if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
		if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
	}
});

server.requestTimeout = 0;

server.listen(PORT, HOST, () => {
	console.log(`CTS 测试工作台已启动: http://${HOST}:${PORT}`);
	console.log(`数据目录: ${DATA_DIR}`);
});

const shutdown = () => {
	for (const fn of cleanups) {
		try { fn(); } catch {}
	}
	server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
