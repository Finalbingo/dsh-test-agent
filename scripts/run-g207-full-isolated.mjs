import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { apply as activate } from '../index.js';
import { verifyExportedWorkbooks } from './run-r2-phase1-validation.mjs';

const READONLY_G207_ROOT = '/Users/Admin/Documents/CTS-testagent';
const PROJECT_ID = 'P-9138bb306b';
const RUN_ROOT = process.env.G207_RUN_DIR || '/tmp/cts-g207-full-rerun-20261215';
const CONCURRENCY = Math.max(1, Math.min(Number(process.env.CTS_MAX_GEN_CONCURRENCY) || 24, Number(process.env.G207_CONCURRENCY) || 8));
const REVIEWER = process.env.G207_REVIEWER || '孙甲兴';
const STOP_AFTER = process.env.G207_STOP_AFTER || '';
const HUMAN_DIR = path.join(RUN_ROOT, 'human');
const readHumanJson = (name) => {
	const file = path.join(HUMAN_DIR, name);
	return fsSync.existsSync(file) ? JSON.parse(fsSync.readFileSync(file, 'utf8')) : null;
};

function decisionAlreadyApplied(act, questionsById, bindings) {
	if (act.action !== 'answer') return false;
	const item = questionsById.get(act.id);
	if (!item || item.status !== 'answered' || item.answer !== act.answer) return false;
	if (item.kind !== 'binding') return Boolean(item.applied) === (act.apply === true);
	if (act.answer === '跳过') return true;
	const binding = (bindings.items || []).find((entry) => entry.binding_id === item.ref);
	const target = binding?.target;
	if (binding?.status !== 'bound' || !target) return false;
	const where = [target.page, target.board].filter(Boolean).join(' · ');
	const label = where ? `${target.name || target.node_id}（${where}）` : '';
	return [target.name, target.node_id, label].filter(Boolean).includes(act.answer);
}

const ALL_MODULES = [
	{ id: 'M-0373cb', name: '车载音乐' },
	{ id: 'M-main', name: '系统设置' },
	{ id: 'M-d27fba', name: '蓝牙电话' }
];

function loadMimoConfig() {
	const credPath = path.join(os.homedir(), '.dsh', '.credentials.yaml');
	const rawYaml = fsSync.readFileSync(credPath, 'utf8');
	const hit = /^\s*XIAOMI_API_KEY:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(rawYaml);
	if (!hit || !hit[1]) throw new Error('~/.dsh/.credentials.yaml 缺少 XIAOMI_API_KEY');
	return {
		baseUrl: 'https://api.xiaomimimo.com/v1',
		apiKey: hit[1].trim(),
		model: process.env.R2_LLM_MODEL || 'mimo-v2.6-flash'
	};
}

function toOpenAiMessages(messages = []) {
	return messages.map((msg) => {
		if (!Array.isArray(msg.content)) return { role: msg.role, content: String(msg.content ?? '') };
		const hasImage = msg.content.some((part) => part?.type === 'image' || part?.type === 'image_url');
		if (!hasImage) return { role: msg.role, content: msg.content.map((part) => part?.text ?? '').join('\n') };
		return {
			role: msg.role,
			content: msg.content.map((part) => {
				if (part?.type === 'image' && part.data) {
					return { type: 'image_url', image_url: { url: `data:${part.mediaType || 'image/png'};base64,${part.data}` } };
				}
				if (part?.type === 'image_url') return part;
				return { type: 'text', text: String(part?.text ?? '') };
			})
		};
	});
}

function createMeteredLlm(cfg) {
	const stats = { calls: [], currentStage: 'init', currentModule: '' };
	const llm = {
		listProviders: () => [{ id: 'openai-compatible', name: 'MiMo', model: cfg.model }],
		listModels: async () => [{ id: cfg.model, name: cfg.model }],
		resolveModelInfo: async () => ({ id: cfg.model, inputModalities: ['text', 'image'], contextWindow: 128000 }),
		async *stream({ model, messages, maxTokens = 6000, reasoningEffort }) {
			const stage = stats.currentStage;
			const mod = stats.currentModule;
			const t0 = Date.now();
			const oaiMessages = toOpenAiMessages(messages);
			const endpoint = `${cfg.baseUrl}/chat/completions`;
			const ctrl = new AbortController();
			let timer = null;
			const resetTimer = () => {
				if (timer) clearTimeout(timer);
				timer = setTimeout(() => ctrl.abort(new Error('LLM_TIMEOUT')), 120_000);
			};
			let completionChars = 0;
			let usage = null;
			let errorCode = null;
			try {
				let res = null;
				for (let attempt = 0; attempt < 5; attempt += 1) {
					resetTimer();
					const extra = reasoningEffort === 'off' ? { thinking: { type: 'disabled' } } : {};
					res = await fetch(endpoint, {
						method: 'POST',
						headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
						signal: ctrl.signal,
						body: JSON.stringify({
							model: model || cfg.model,
							messages: oaiMessages,
							max_tokens: maxTokens,
							temperature: 0,
							stream: true,
							stream_options: { include_usage: true },
							...extra
						})
					});
					if (res.status === 400) {
						resetTimer();
						res = await fetch(endpoint, {
							method: 'POST',
							headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
							signal: ctrl.signal,
							body: JSON.stringify({ model: model || cfg.model, messages: oaiMessages, max_tokens: maxTokens, temperature: 0, stream: true })
						});
					}
					if (res.ok || ![429, 502, 503, 504].includes(res.status) || attempt === 4) break;
					await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
				}
				resetTimer();
				if (!res.ok || !res.body) {
					errorCode = `HTTP_${res.status}`;
					const errBody = await res.text().catch(() => '');
					yield { type: 'finish', reason: { kind: 'error', failure: { code: errorCode, message: `HTTP ${res.status}: ${errBody.slice(0, 200)}` } } };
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
							if (payload.usage) usage = payload.usage;
							const delta = payload?.choices?.[0]?.delta?.content;
							if (typeof delta === 'string' && delta.length > 0) {
								completionChars += delta.length;
								yield { type: 'text-delta', text: delta };
							}
						} catch {}
					}
				}
				yield { type: 'finish', reason: { kind: 'stop' } };
			} catch (err) {
				errorCode = ctrl.signal.aborted ? 'LLM_TIMEOUT' : (err.code || 'STREAM_ERR');
				if (ctrl.signal.aborted) {
					yield { type: 'finish', reason: { kind: 'error', failure: { code: 'LLM_TIMEOUT', message: 'LLM timeout' } } };
					return;
				}
				throw err;
			} finally {
				if (timer) clearTimeout(timer);
				stats.calls.push({ module: mod, stage, durationMs: Date.now() - t0, completionChars, usage, errorCode });
			}
		}
	};
	return { llm, stats };
}

async function copyDir(src, dst) {
	await fs.mkdir(dst, { recursive: true });
	for (const entry of await fs.readdir(src, { withFileTypes: true })) {
		const s = path.join(src, entry.name);
		const d = path.join(dst, entry.name);
		if (entry.isDirectory()) await copyDir(s, d);
		else await fs.copyFile(s, d);
	}
}

async function copyIfExists(src, dst) {
	if (!fsSync.existsSync(src)) return false;
	const stat = await fs.stat(src);
	if (stat.isDirectory()) await copyDir(src, dst);
	else {
		await fs.mkdir(path.dirname(dst), { recursive: true });
		await fs.copyFile(src, dst);
	}
	return true;
}

async function seedIsolatedWorkspace() {
	if (fsSync.existsSync(path.join(RUN_ROOT, 'projects', PROJECT_ID, 'project.json'))) {
		console.log(`[seed] 复用已初始化隔离目录 ${RUN_ROOT}`);
		return;
	}
	console.log(`[seed] 从只读基线复制输入资料到 ${RUN_ROOT}...`);
	await copyIfExists(path.join(READONLY_G207_ROOT, 'projects', PROJECT_ID), path.join(RUN_ROOT, 'projects', PROJECT_ID));
	if (process.env.G207_REBUILD_EVIDENCE !== '1') {
		await copyIfExists(path.join(READONLY_G207_ROOT, 'evidence', PROJECT_ID), path.join(RUN_ROOT, 'evidence', PROJECT_ID));
	}

	// UI 不参与本轮：不拷贝 design 与 design-sources，source-scope 只保留 PRD 与协议资料
	for (const mod of ALL_MODULES) {
		const srcMod = path.join(READONLY_G207_ROOT, 'artifacts', PROJECT_ID, mod.id);
		const dstMod = path.join(RUN_ROOT, 'artifacts', PROJECT_ID, mod.id);
		await fs.mkdir(dstMod, { recursive: true });
		for (const f of ['material-selection.json', 'source-scope.json']) {
			await copyIfExists(path.join(srcMod, f), path.join(dstMod, f));
		}
		// 将各模块 material-selection.json 中用户选定的资料同步到隔离副本的 source-scope.json，确保多模块 PRD 精确绑定本模块资料
		const selPath = path.join(dstMod, 'material-selection.json');
		if (fsSync.existsSync(selPath)) {
			const selDoc = JSON.parse(await fs.readFile(selPath, 'utf8'));
			const scopeItems = (selDoc.items || [])
				.filter((item) => (item.usage || 'requirement') !== 'design' && !String(item.path || '').startsWith('design/'))
				.map((item) => ({
					path: item.path,
					role: item.usage || 'requirement',
					source_id: item.path,
					source_version: item.content_version || item.asset_hash || ''
				}));
			await fs.writeFile(path.join(dstMod, 'source-scope.json'), JSON.stringify({
				version: 1,
				updatedAt: new Date().toISOString(),
				mode: 'selected',
				items: scopeItems
			}, null, 2), 'utf8');
		}
	}

	// 清除任何自定义列配置，确保标准/执行模板正常生效
	const projPath = path.join(RUN_ROOT, 'projects', PROJECT_ID, 'project.json');
	const projDoc = JSON.parse(await fs.readFile(projPath, 'utf8'));
	delete projDoc.quality?.export_columns;
	delete projDoc.config?.export_columns;
	await fs.writeFile(projPath, JSON.stringify(projDoc, null, 2), 'utf8');
}

async function run() {
	const targetArg = process.argv.find((a) => a.startsWith('--module='))?.split('=')[1]
		|| (process.argv.includes('--module') ? process.argv[process.argv.indexOf('--module') + 1] : '');
	const targetModules = targetArg ? ALL_MODULES.filter((m) => m.id === targetArg) : ALL_MODULES;
	if (!targetModules.length) throw new Error(`未知模块: ${targetArg}`);

	await seedIsolatedWorkspace();
	await fs.mkdir(path.join(RUN_ROOT, 'results'), { recursive: true });
	await fs.mkdir(path.join(RUN_ROOT, 'exports'), { recursive: true });

	const cfg = loadMimoConfig();
	console.log(`=== G207 隔离全量重跑 (${cfg.model}, concurrency=${CONCURRENCY}) ===`);
	const { llm, stats } = createMeteredLlm(cfg);

	const routes = new Map();
	const cleanup = [];
	await activate({
		config: { dataDir: RUN_ROOT, provider: 'openai-compatible', model: cfg.model },
		get: (n) => (n === 'llm' ? llm : undefined),
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		connection: { requestRejection: () => undefined },
		tools: { register: () => () => {} },
		webServer: { register: ({ path: p, handler }) => { routes.set(p, handler); return () => {}; } }
	}, { dataDir: RUN_ROOT, legacyRoot: false });

	const srv = http.createServer((req, res) => {
		const h = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
		if (!h) { res.statusCode = 404; res.end(); return; }
		h(req, res);
	});
	await new Promise((r) => srv.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${srv.address().port}`;

	const api = async (modId, action, payload = {}) => {
		const r = await fetch(`${base}/cts/api`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action, project: PROJECT_ID, module: modId, ...payload })
		});
		const j = await r.json();
		if (!j.ok) throw new Error(`[${modId}] API ${action} failed: ${j.error || JSON.stringify(j)}`);
		return j.state;
	};

	const gen = async (modId, kind, payload = {}) => {
		stats.currentModule = modId;
		stats.currentStage = kind;
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			const t0 = Date.now();
			const r = await fetch(`${base}/cts/api/generate`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ project: PROJECT_ID, module: modId, kind, concurrency: CONCURRENCY, ...payload })
			});
			const reader = r.body.getReader();
			const dec = new TextDecoder();
			let buf = '';
			let runEnd = null;
			const events = [];
			let sseErr = null;
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				const blocks = buf.split('\n\n');
				buf = blocks.pop() || '';
				for (const blk of blocks) {
					const ev = /^event:\s*(.*)$/m.exec(blk)?.[1];
					const dt = /^data:\s*(.*)$/m.exec(blk)?.[1];
					if (!ev || !dt) continue;
					const parsed = (() => { try { return JSON.parse(dt); } catch { return dt; } })();
					events.push({ event: ev, data: parsed });
					if (ev === 'error') sseErr = parsed;
					if (ev === 'run.end') runEnd = parsed;
				}
			}
			if (sseErr) {
				const errText = typeof sseErr === 'string' ? sseErr : JSON.stringify(sseErr);
				if (attempt < 3 && /429|502|503|504|timeout|未得到有效的合同草稿|rate_limit|fetch failed|ECONNRESET|socket hang up|terminated|aborted|other side closed/i.test(errText)) {
					console.log(`  [${modId}/${kind}] 第 ${attempt} 次遇到瞬时错误，${attempt * 3}s 后自动续跑: ${errText.slice(0, 120)}`);
					await new Promise((res) => setTimeout(res, attempt * 3000));
					continue;
				}
				throw new Error(`[${modId}] SSE error (${kind}): ${errText}`);
			}
			const elapsedMs = Date.now() - t0;
			console.log(`  [${modId}/${kind}] ${(elapsedMs / 1000).toFixed(1)}s -> ${JSON.stringify(runEnd).slice(0, 180)}`);
			return { runEnd, events, elapsedMs };
		}
	};

	const reviewCases = async (mod) => {
		const pageSize = Math.max(1, Math.min(8, Number(process.env.G207_REVIEW_PAGE_SIZE) || 8));
		const concurrency = Math.max(1, Math.min(4, Number(process.env.G207_REVIEW_CONCURRENCY) || 4));
		const reviewReviewer = process.env.G207_REVIEW_REVIEWER || '独立审查 Agent';
		const modArtDir = path.join(RUN_ROOT, 'artifacts', PROJECT_ID, mod.id);
		const casesDoc = JSON.parse(await fs.readFile(path.join(modArtDir, 'cases.json'), 'utf8'));
		const caseIds = (casesDoc.items || []).map((item) => item.case_id).filter(Boolean);
		const smoke = Math.max(0, Number(process.env.G207_REVIEW_SMOKE) || 0);
		const selectedIds = smoke ? caseIds.slice(0, smoke) : null;
		if (!caseIds.length) throw new Error(`[${mod.id}] cases.json 没有可审查用例`);
		stats.currentModule = mod.id;
		stats.currentStage = 'review';
		let final = null;
		let attempts = 0;
		let lastProblem = '';
		for (let attempt = 1; attempt <= 3 && !final; attempt += 1) {
			attempts = attempt;
			const t0 = Date.now();
			const r = await fetch(`${base}/cts/api/review`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					project: PROJECT_ID, module: mod.id, stage: 'cases', reviewer: reviewReviewer,
					page_size: pageSize, concurrency, retry_rounds: 2,
					...(selectedIds ? { case_ids: selectedIds } : {})
				})
			});
			if (!r.ok || !r.body) {
				lastProblem = `HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`;
				console.log(`  [${mod.id}/review] 第 ${attempt} 次请求失败: ${lastProblem}`);
				if (attempt < 3) { await new Promise((res) => setTimeout(res, attempt * 3000)); continue; }
				throw new Error(`[${mod.id}] review request failed: ${lastProblem}`);
			}
			const reader = r.body.getReader();
			const dec = new TextDecoder();
			let buf = '';
			let runEnd = null;
			let sseErr = null;
			let pagesDone = 0;
			let pagesReused = 0;
			let pageFailed = 0;
			const consume = (blk) => {
				const ev = /^event:\s*(.*)$/m.exec(blk)?.[1];
				const dt = /^data:\s*(.*)$/m.exec(blk)?.[1];
				if (!ev || !dt) return;
				const data = (() => { try { return JSON.parse(dt); } catch { return dt; } })();
				if (ev === 'run.start') console.log(`  [${mod.id}/review] start total=${data.total}`);
				if (ev === 'review.config') console.log(`  [${mod.id}/review] config page_size=${data.page_size}, concurrency=${data.concurrency}, reused=${data.reused_pages}, model=${data.model}`);
				if (ev === 'phase') console.log(`  [${mod.id}/review] ${data.label}`);
				if (ev === 'review.page') pagesDone += 1;
				if (ev === 'review.pageReused') pagesReused += 1;
				if (ev === 'review.pageFailed') { pageFailed += 1; console.log(`  [${mod.id}/review] pageFailed page=${data.page} error=${String(data.error).slice(0, 160)}`); }
				if (ev === 'review.retry') console.log(`  [${mod.id}/review] retry round=${data.round} pages=${data.pages}`);
				if (ev === 'error') { sseErr = data; console.log(`  [${mod.id}/review] error ${data.code}: ${String(data.message).slice(0, 240)}`); }
				if (ev === 'run.end') { runEnd = data; console.log(`  [${mod.id}/review] run.end ${JSON.stringify(data)}`); }
			};
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				const blocks = buf.split('\n\n');
				buf = blocks.pop() || '';
				for (const blk of blocks) consume(blk);
			}
			if (buf.trim()) consume(buf);
			const elapsedMs = Date.now() - t0;
			if (runEnd?.published) {
				final = { elapsedMs, runEnd, pagesDone, pagesReused, pageFailed };
				break;
			}
			lastProblem = sseErr ? `${sseErr.code || 'ERROR'}: ${sseErr.message || ''}` : `未返回已发布结果（stream 结束）`;
			const retryable = !sseErr || sseErr.code === 'REVIEW_INCOMPLETE'
				|| /429|502|503|504|timeout|rate_limit|fetch failed|ECONNRESET|socket hang up|terminated|aborted|other side closed/i.test(JSON.stringify(sseErr));
			console.log(`  [${mod.id}/review] 第 ${attempt} 次未发布 (${elapsedMs / 1000}s): ${lastProblem}`);
			if (!retryable) throw new Error(`[${mod.id}] review failed: ${lastProblem}`);
			if (attempt < 3) await new Promise((res) => setTimeout(res, attempt * 3000));
		}
		if (!final) throw new Error(`[${mod.id}] review 未发布: ${lastProblem}`);

		const agentReview = JSON.parse(await fs.readFile(path.join(modArtDir, 'agent-review-cases.json'), 'utf8'));
		const reviewItems = (agentReview.items || []).filter((item) => caseIds.includes(item.object_id) || caseIds.includes(item.case_id));
		const expectedIds = selectedIds || caseIds;
		const gotIds = new Set(reviewItems.map((item) => item.object_id || item.case_id));
		if (reviewItems.length !== expectedIds.length || expectedIds.some((id) => !gotIds.has(id))) {
			throw new Error(`[${mod.id}] review 回执不齐: 期望 ${expectedIds.length}, 实际 ${reviewItems.length}`);
		}
		const conclusions = {};
		const byCode = {};
		for (const item of reviewItems) {
			conclusions[item.conclusion] = (conclusions[item.conclusion] || 0) + 1;
			for (const finding of item.findings || []) byCode[finding.code || 'REVIEW'] = (byCode[finding.code || 'REVIEW'] || 0) + 1;
		}
		const findingsSample = reviewItems.filter((item) => item.conclusion !== '通过').slice(0, 20).map((item) => ({
			case_id: item.case_id, conclusion: item.conclusion, findings: (item.findings || []).slice(0, 6)
		}));
		const modCalls = stats.calls.filter((call) => call.module === mod.id && call.stage === 'review');
		const summary = {
			module: mod, reviewer: reviewReviewer, model: cfg.model, pageSize, concurrency,
			smoke: smoke || undefined, attempts, elapsedMs: final.elapsedMs,
			total: reviewItems.length, conclusions, findingsTotal: Object.values(byCode).reduce((sum, n) => sum + n, 0),
			byCode, pagesDone: final.pagesDone, pagesReused: final.pagesReused, pageFailed: final.pageFailed,
			llmCalls: modCalls.length, findingsSample
		};
		if (!smoke) {
			const resultPath = path.join(RUN_ROOT, 'results', `${mod.id}.json`);
			const prev = fsSync.existsSync(resultPath) ? JSON.parse(await fs.readFile(resultPath, 'utf8')) : {};
			prev.review = summary;
			await fs.writeFile(resultPath, JSON.stringify(prev, null, 2), 'utf8');
		}
		console.log(`  [${mod.id}/review] 完成 ${(summary.elapsedMs / 1000).toFixed(1)}s: ${JSON.stringify(conclusions)}, findings=${summary.findingsTotal}, llmCalls=${summary.llmCalls}`);
		return summary;
	};

	if (process.env.G207_REBUILD_EVIDENCE === '1' && !fsSync.existsSync(path.join(RUN_ROOT, 'evidence', PROJECT_ID, 'items.json'))) {
		console.log(`[evidence.build] 重新从原始资料解析项目级证据...`);
		const evRes = await api(ALL_MODULES[0].id, 'evidence.build');
		console.log(`[evidence.build] 完成: ${JSON.stringify(evRes.stats?.sources?.length || evRes.stats || {})}`);
	}

	try {
		if (process.argv.includes('--review-cases')) {
			await fs.mkdir(path.join(RUN_ROOT, 'results'), { recursive: true });
			for (const mod of targetModules) {
				console.log(`\n==================== 第三阶段独立审查 ${mod.name} (${mod.id}) ====================`);
				await reviewCases(mod);
			}
			return;
		}
		const resumeCasesOnly = process.argv.includes('--resume-cases');
		for (const mod of targetModules) {
			const modResultPath = path.join(RUN_ROOT, 'results', `${mod.id}.json`);
			const prevSummary = fsSync.existsSync(modResultPath) ? JSON.parse(await fs.readFile(modResultPath, 'utf8')) : null;
			if (fsSync.existsSync(modResultPath) && !process.argv.includes('--force') && !resumeCasesOnly) {
				console.log(`[skip] ${mod.name} (${mod.id}) 已有结果，跳过（加 --force 可重跑）`);
				continue;
			}
			const modT0 = Date.now();
			const stageTimings = { ...(prevSummary?.stageTimings || {}) };
			console.log(`\n==================== ${resumeCasesOnly ? '断点续跑用例' : '开始全量运行'} ${mod.name} (${mod.id}) ====================`);
			const modArtDir = path.join(RUN_ROOT, 'artifacts', PROJECT_ID, mod.id);

			let allContracts = [];
			let ctSign = { approved: [], blocked: prevSummary?.blockedDetails?.contracts || [] };
			let ctGen = { runEnd: null, elapsedMs: 0 };
			let loadedFeatures = [];
			let skippedFeatures = prevSummary?.funnel?.skippedFeatures || [];
			let reloadedPts = [];
			let ptSign = { approved: [], blocked: prevSummary?.blockedDetails?.points || [] };
			let approvedPtIds = [];
			let ctApprovedCount = prevSummary?.funnel?.contractsApproved || 0;
			let ctBlockedList = prevSummary?.blockedDetails?.contracts || [];
			let humanLog = prevSummary?.humanActions || [];

			if (resumeCasesOnly) {
				const loadedNow = await api(mod.id, 'artifacts.load');
				const contractsDocNow = fsSync.existsSync(path.join(modArtDir, 'contracts.json'))
					? JSON.parse(await fs.readFile(path.join(modArtDir, 'contracts.json'), 'utf8'))
					: { items: [] };
				allContracts = contractsDocNow.items || [];
				ctSign.approved = allContracts.filter((c) => c.status === 'approved').map((c) => c.contract_id);
				ctApprovedCount = ctSign.approved.length;
				loadedFeatures = loadedNow.features?.items || [];
				reloadedPts = loadedNow.points?.items || [];
				approvedPtIds = reloadedPts.filter((p) => p.review_status === 'approved').map((p) => p.point_id);
				const existingCases = loadedNow.cases?.items || [];
				const coveredSet = new Set(existingCases.map((c) => c.point_id));
				const remainingPtIds = approvedPtIds.filter((id) => !coveredSet.has(id));
				console.log(`  [${mod.id}/resume-cases] approvedPts=${approvedPtIds.length}, existingCases=${existingCases.length}, remainingPts=${remainingPtIds.length}`);
				const caseGen = remainingPtIds.length
					? await gen(mod.id, 'cases', { draft: false, replace: false, point_ids: remainingPtIds })
					: { runEnd: null, events: [], elapsedMs: 0 };
				stageTimings.casesResumeMs = caseGen.elapsedMs;
			} else {
				// 1. 事实
				if (!fsSync.existsSync(path.join(modArtDir, 'facts.json'))) {
					const r = await gen(mod.id, 'facts', { draft: false, replace: true });
					stageTimings.factsMs = r.elapsedMs;
				}

				// 2. 功能点
				if (!fsSync.existsSync(path.join(modArtDir, 'features.json'))) {
					const r = await gen(mod.id, 'features', { draft: false, replace: true });
					stageTimings.featuresMs = r.elapsedMs;
				}

				// 3. 绑定建议（必须在 states 之前，否则 ecsm.freeze 会因绑定更新要求重推状态；已有结果则跳过，避免改动绑定摘要导致状态机过期）
				if (!fsSync.existsSync(path.join(modArtDir, 'bindings.json'))) {
					try {
						await api(mod.id, 'binding.suggest');
					} catch (e) {
						console.log(`  [${mod.id}/binding.suggest] info: ${e.message}`);
					}
				}

				// 4. 状态机
				if (!fsSync.existsSync(path.join(modArtDir, 'states.json'))) {
					const r = await gen(mod.id, 'states', { draft: false, replace: true });
					stageTimings.statesMs = r.elapsedMs;
				}

				// 5. 合同（含自动 1 次语义回炉；若已落盘且未指定 --force 则直接复用）
				const loadedFeaturesPre = (await api(mod.id, 'artifacts.load')).features?.items || [];
				const allFeatureIds = loadedFeaturesPre.map((f) => f.feature_id);
				if (!fsSync.existsSync(path.join(modArtDir, 'contracts.json')) || process.argv.includes('--force')) {
					ctGen = await gen(mod.id, 'contracts', { draft: false, replace: true, replace_scope: 'module', force_overwrite_approved: true, feature_ids: allFeatureIds });
				} else {
					console.log(`  [${mod.id}/contracts] 复用已落盘 contracts.json`);
				}
				stageTimings.contractsMs = ctGen.elapsedMs;
				const contractsDoc = JSON.parse(await fs.readFile(path.join(modArtDir, 'contracts.json'), 'utf8'));
				allContracts = contractsDoc.items || [];
				const ctIds = allContracts.map((c) => c.contract_id);
				ctSign = ctIds.length
					? await api(mod.id, 'review.humanSignoff', { kind: 'contracts', scope: 'ids', ids: ctIds, reviewer: REVIEWER })
					: { approved: [], blocked: [] };
				await fs.mkdir(HUMAN_DIR, { recursive: true });

				// 人工① 合同评审：红桶逐条裁决（decision 文件）应用修订放行，其余保留阻断
				const decision = readHumanJson(`${mod.id}-decision.json`) || {};
				const repairResults = { applied: [], failed: [] };
				for (const repair of decision.repairs || []) {
					try {
						await api(mod.id, 'contracts.save', { id: repair.contract_id, patch: repair.patch, approve: true });
						repairResults.applied.push(repair.contract_id);
					} catch (e) {
						repairResults.failed.push({ id: repair.contract_id, error: e.message });
					}
				}
				if (repairResults.applied.length) {
					ctSign = ctIds.length
						? await api(mod.id, 'review.humanSignoff', { kind: 'contracts', scope: 'ids', ids: ctIds, reviewer: REVIEWER })
						: { approved: [], blocked: [] };
				}
				const contractsAfter = JSON.parse(await fs.readFile(path.join(modArtDir, 'contracts.json'), 'utf8'));
				ctApprovedCount = (contractsAfter.items || []).filter((c) => c.status === 'approved').length;
				ctBlockedList = ctSign.blocked || [];
				humanLog = [...humanLog.filter((entry) => entry.gate !== 'contracts'), {
					gate: 'contracts', reviewer: REVIEWER, approved: ctApprovedCount, blocked: ctBlockedList.length,
					repairsApplied: repairResults.applied.length, repairsFailed: repairResults.failed
				}];
				console.log(`  [${mod.id}/contracts] total=${allContracts.length}, approved=${ctApprovedCount}, blocked=${ctBlockedList.length}, repaired=${repairResults.applied.length}/${repairResults.applied.length + repairResults.failed.length}`);

				// 人工② 待回答问题 / 冲突：先构建清单，再按 decision 文件作答或驳回
				await api(mod.id, 'questions.build');
				const cfView = await api(mod.id, 'conflicts.view');
				const qBefore = await api(mod.id, 'questions.list');
				const qBeforeById = new Map((qBefore.document?.items || []).map((item) => [item.id, item]));
				const bindingsBefore = fsSync.existsSync(path.join(modArtDir, 'bindings.json'))
					? JSON.parse(await fs.readFile(path.join(modArtDir, 'bindings.json'), 'utf8'))
					: { items: [] };
				const qaResults = { answered: [], dismissed: [], failed: [] };
				for (const act of decision.questionActions || []) {
					try {
						if (decisionAlreadyApplied(act, qBeforeById, bindingsBefore)) {
							qaResults.answered.push(act.id);
						} else if (act.action === 'answer') {
							await api(mod.id, 'questions.answer', { id: act.id, answer: act.answer, apply: act.apply === true });
							qaResults.answered.push(act.id);
						} else {
							await api(mod.id, 'questions.dismiss', { id: act.id });
							qaResults.dismissed.push(act.id);
						}
					} catch (e) {
						qaResults.failed.push({ id: act.id, error: e.message });
					}
				}
				let cfState = cfView;
				const crResults = { resolved: [], failed: [] };
				for (const fix of decision.conflictResolutions || []) {
					try {
						cfState = await api(mod.id, 'conflict.save', { id: fix.id, version: cfState.version, conclusion: fix.conclusion, rationale: fix.rationale || '', reviewer: REVIEWER });
						crResults.resolved.push(fix.id);
					} catch (e) {
						crResults.failed.push({ id: fix.id, error: e.message });
					}
				}
				const qNow = await api(mod.id, 'questions.list');
				const openQuestions = (qNow.document?.items || []).filter((item) => item.status === 'open');
				const openConflicts = (cfState.items || []).filter((item) => item.status === 'open');
				const queue = {
					module: mod, gate: 'contracts', reviewer: REVIEWER, at: new Date().toISOString(),
					contractsTotal: allContracts.length, contractsApproved: ctApprovedCount,
					blockedContracts: (contractsAfter.items || []).filter((c) => c.status !== 'approved').map((c) => ({ id: c.contract_id, title: c.title, feature_id: c.feature_id, blocking_reasons: c.blocking_reasons || [] })),
					repairs: repairResults,
					openQuestions: openQuestions.map((q) => ({ id: q.id, kind: q.kind, scope: q.scope, question: q.question, ref: q.ref, options: q.options })),
					openConflicts: openConflicts.map((i) => ({ id: i.id, contract_id: i.contract_id, kind: i.kind, reason: i.reason })),
					questionActions: qaResults, conflictResolutions: crResults
				};
				await fs.writeFile(path.join(HUMAN_DIR, `${mod.id}-contracts.queue.json`), JSON.stringify(queue, null, 2), 'utf8');
				humanLog = [...humanLog.filter((entry) => entry.gate !== 'open-items'), {
					gate: 'open-items', reviewer: REVIEWER, openQuestions: openQuestions.length, answered: qaResults.answered.length,
					dismissed: qaResults.dismissed.length, qaFailed: qaResults.failed, conflictsResolved: crResults.resolved.length, conflictsFailed: crResults.failed
				}];
				console.log(`  [${mod.id}/human] 待回答问题=${openQuestions.length}, 待裁冲突=${openConflicts.length}, 已答=${qaResults.answered.length}, 已驳回=${qaResults.dismissed.length}, 冲突已裁=${crResults.resolved.length}`);

				if (STOP_AFTER === 'contracts') {
					console.log(`  [${mod.id}] 按 G207_STOP_AFTER=contracts 停在合同评审后，待人工裁决写入 ${mod.id}-decision.json 后重跑续跑`);
					continue;
				}

				// 6. ECSM 冻结 & 大纲
				const ecsmProbe = await api(mod.id, 'ecsm.view');
				if (ecsmProbe.changedStateSources?.length) {
					console.log(`  [${mod.id}/states] ${ecsmProbe.changedStateSources.join('、')}已更新，重新推导状态...`);
					const r = await gen(mod.id, 'states', { draft: false, replace: true });
					stageTimings.statesMs = (stageTimings.statesMs || 0) + r.elapsedMs;
				}
				await api(mod.id, 'ecsm.freeze');
				const reloadedContracts = JSON.parse(await fs.readFile(path.join(modArtDir, 'contracts.json'), 'utf8'));
				const approvedFeatureIds = [...new Set((reloadedContracts.items || []).filter((c) => c.status === 'approved').map((c) => c.feature_id))];
				loadedFeatures = (await api(mod.id, 'artifacts.load')).features?.items || [];
				skippedFeatures = loadedFeatures.filter((f) => !approvedFeatureIds.includes(f.feature_id)).map((f) => ({ feature_id: f.feature_id, name: f.name }));

				let olView = await api(mod.id, 'outline.view');
				await api(mod.id, 'outline.save', {
					version: olView.version || 0,
					model_digest: olView.model_digest,
					scope: approvedFeatureIds,
					budget: 1000
				});
				olView = await api(mod.id, 'outline.view');
				await api(mod.id, 'outline.approve', {
					version: olView.version,
					model_digest: olView.model_digest,
					reviewer: REVIEWER
				});

				// 7. 测试点（按功能点分组、每组带一句人工评语签收）
				const ptGen = await gen(mod.id, 'points', { draft: false, replace: true, from_contracts: true });
				stageTimings.pointsMs = ptGen.elapsedMs;
				const loadedPts = (await api(mod.id, 'artifacts.load')).points?.items || [];
				const commentsDoc = readHumanJson(`${mod.id}-points-comments.json`) || {};
				const byFeature = commentsDoc.byFeature || {};
				const groups = new Map();
				for (const point of loadedPts) {
					const key = point.feature_id || '';
					if (!groups.has(key)) groups.set(key, []);
					groups.get(key).push(point.point_id);
				}
				const ptApproved = [];
				const ptBlocked = [];
				for (const [fid, ids] of groups) {
					const comment = String(byFeature[fid] || commentsDoc.default || '').trim();
					const res = await api(mod.id, 'review.humanSignoff', { kind: 'points', scope: 'ids', ids, reviewer: REVIEWER, comment });
					ptApproved.push(...(res.approved || []));
					ptBlocked.push(...(res.blocked || []));
				}
				ptSign = { approved: ptApproved, blocked: ptBlocked };
				reloadedPts = (await api(mod.id, 'artifacts.load')).points?.items || [];
				approvedPtIds = reloadedPts.filter((p) => p.review_status === 'approved').map((p) => p.point_id);
				const commentedGroups = [...groups.keys()].filter((fid) => byFeature[fid]).length;
				humanLog = [...humanLog.filter((entry) => entry.gate !== 'points'), {
					gate: 'points', reviewer: REVIEWER, reviewedGroups: groups.size, commentedGroups,
					approved: approvedPtIds.length, blocked: ptBlocked.length
				}];
				console.log(`  [${mod.id}/points] total=${reloadedPts.length}, approved=${approvedPtIds.length}, blocked=${ptBlocked.length}, 分组=${groups.size}(带评语 ${commentedGroups})`);

				// 8. 用例
				const caseGen = approvedPtIds.length
					? await gen(mod.id, 'cases', { draft: false, replace: true, point_ids: approvedPtIds })
					: { runEnd: null, events: [], elapsedMs: 0 };
				stageTimings.casesMs = caseGen.elapsedMs;
			}
			const loadedAll = await api(mod.id, 'artifacts.load');
			const cases = loadedAll.cases?.items || [];
			console.log(`  [${mod.id}/cases] total=${cases.length}`);

			// 10. 按配置导出模板并按需回读校验
			const exportTemplates = new Set((process.env.G207_EXPORT_TEMPLATES || 'execution,standard').split(',').map((s) => s.trim()).filter(Boolean));
			const modExpDir = path.join(RUN_ROOT, 'exports', mod.id);
			await fs.mkdir(modExpDir, { recursive: true });
			let expExec = null;
			let expStd = null;
			if (exportTemplates.has('execution')) {
				expExec = await api(mod.id, 'artifacts.export', { export_mode: 'candidate', export_template: 'execution' });
				await new Promise((r) => setTimeout(r, 25));
				await fs.copyFile(expExec.file, path.join(modExpDir, `${mod.name}_execution.xlsx`));
			}
			if (exportTemplates.has('standard')) {
				expStd = await api(mod.id, 'artifacts.export', { export_mode: 'candidate', export_template: 'standard' });
				await fs.copyFile(expStd.file, path.join(modExpDir, `${mod.name}_standard.xlsx`));
			}
			const dstStd = path.join(modExpDir, `${mod.name}_standard.xlsx`);
			const verifiedExports = expExec && expStd && cases.length
				? verifyExportedWorkbooks({ execFile: expExec.file, stdFile: expStd.file, cases })
				: (expStd ? { standard: { file: dstStd, count: expStd.count ?? cases.length } } : null);

			const factsCount = (loadedAll.facts?.items || []).length;
			const olFinal = await api(mod.id, 'outline.view');
			const qualityStats = loadedAll.delivery?.approvals?.quality?.stats || null;
			const qualityResults = loadedAll.delivery?.approvals?.quality?.results || [];
			const modCalls = stats.calls.filter((c) => c.module === mod.id);

			const summary = {
				module: mod,
				reviewer: REVIEWER,
				humanActions: humanLog,
				elapsedMs: Date.now() - modT0,
				stageTimings,
				funnel: {
					facts: factsCount,
					features: loadedFeatures.length,
					skippedFeatures,
					contractsTotal: allContracts.length,
					contractsApproved: ctApprovedCount,
					contractsBlocked: ctBlockedList.length,
					contractsRetried: ctGen.runEnd?.retried_contracts ?? prevSummary?.funnel?.contractsRetried ?? 0,
					contractsRepaired: ctGen.runEnd?.repaired_contracts ?? prevSummary?.funnel?.contractsRepaired ?? 0,
					transitionsExpanded: ctGen.runEnd?.transitions_expanded ?? prevSummary?.funnel?.transitionsExpanded ?? 0,
					outlineScenarios: Array.isArray(olFinal.rows) ? olFinal.rows.length : 0,
					pointsTotal: reloadedPts.length,
					pointsApproved: approvedPtIds.length,
					pointsBlocked: ptSign.blocked?.length || 0,
					casesTotal: cases.length
				},
				blockedDetails: {
					contracts: ctBlockedList,
					points: ptSign.blocked || []
				},
				quality: {
					stats: qualityStats,
					hardDefectCases: qualityResults.filter((r) => !r.structuralPass).length,
					signalsNonEmptyCases: cases.filter((c) => Array.isArray(c.signals) && c.signals.length > 0).length,
					deferredCases: cases.filter((c) => c.needs_clarification || (c.deferred_items && c.deferred_items.length > 0)).length
				},
				exports: verifiedExports,
				llmCalls: modCalls.length
			};
			await fs.writeFile(modResultPath, JSON.stringify(summary, null, 2), 'utf8');
			console.log(`  [${mod.id}] 完成，总耗时 ${(summary.elapsedMs / 1000).toFixed(1)}s`);
		}
	} finally {
		srv.closeAllConnections?.();
		await new Promise((r) => srv.close(r));
		for (const dispose of cleanup.reverse()) await dispose();
	}
}

run().catch((err) => {
	console.error('G207 FULL RERUN FAILED:', err);
	process.exit(1);
});
