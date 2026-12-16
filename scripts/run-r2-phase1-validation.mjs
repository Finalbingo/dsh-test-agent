import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply as activate } from '../index.js';
import { EXPORT_TEMPLATES } from '../artifacts.js';
import { renderAuthoritativeSteps, renderAuthoritativeExpected } from '../case-structure.js';
import { parseXlsx } from '../parsers/xlsx.js';

const READONLY_G207_ROOT = '/Users/Admin/Documents/CTS-testagent';
const READONLY_PROJECT = 'P-9138bb306b';
const LLM_CONFIG_FILE = path.join(READONLY_G207_ROOT, 'standalone-llm.json');
const DEFAULT_PROJ_ID = 'P-R2-USB-MUSIC';
const DEFAULT_MOD_ID = 'M-usb-music';

export function sha256File(filePath) {
	return crypto.createHash('sha256').update(fsSync.readFileSync(filePath)).digest('hex');
}

function isSameOrNested(a, b) {
	const ra = path.resolve(a);
	const rb = path.resolve(b);
	if (ra === rb) return true;
	const relAB = path.relative(ra, rb);
	if (relAB && !relAB.startsWith('..') && !path.isAbsolute(relAB)) return true;
	const relBA = path.relative(rb, ra);
	return Boolean(relBA && !relBA.startsWith('..') && !path.isAbsolute(relBA));
}

function assertDistinctPath(runRoot, forbiddenPath, label) {
	if (!forbiddenPath) return;
	if (isSameOrNested(runRoot, forbiddenPath)) {
		throw new Error(`路径隔离校验失败：R2_RUN_DIR (${path.resolve(runRoot)}) 不得与 ${label} (${path.resolve(forbiddenPath)}) 重合或嵌套`);
	}
}

function resolveArgValue(flag) {
	const idx = process.argv.indexOf(flag);
	return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : '';
}

function normalizeCell(v) {
	return String(v ?? '').replace(/\s*\n\s*/g, ' ').trim();
}

function normMatchText(v) {
	return String(v || '').normalize('NFKC').replace(/[\s，,。；;：:、()（）【】[\]「」“”"'！!？?/]+/g, '').toLowerCase();
}

function loadSafeLlmConfig() {
	if (String(process.env.R2_LLM_PROVIDER || '').toLowerCase() === 'mimo') {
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
	const raw = JSON.parse(fsSync.readFileSync(LLM_CONFIG_FILE, 'utf8'));
	if (!raw.apiKey || !raw.baseUrl || !raw.model) {
		throw new Error('standalone-llm.json 缺少必要配置');
	}
	return {
		baseUrl: String(raw.baseUrl).trim().replace(/\/+$/, ''),
		apiKey: String(raw.apiKey).trim(),
		model: String(raw.model).trim()
	};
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

function createMeteredLlm(cfg) {
	const stats = {
		model: cfg.model,
		baseUrl: cfg.baseUrl,
		calls: [],
		currentStage: 'init'
	};
	const llm = {
		listProviders: () => [{ id: 'openai-compatible', name: '独立模型路由', model: cfg.model }],
		listModels: async () => [{ id: cfg.model, name: cfg.model }],
		resolveModelInfo: async () => ({ id: cfg.model, inputModalities: ['text', 'image'], contextWindow: 128000 }),
		async *stream({ model, messages, maxTokens = 6000, reasoningEffort }) {
			const stage = stats.currentStage;
			const t0 = Date.now();
			const oaiMessages = toOpenAiMessages(messages);
			const promptChars = oaiMessages.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length), 0);
			const endpoint = `${cfg.baseUrl}/chat/completions`;
			const ctrl = new AbortController();
			let timer = null;
			const resetTimer = () => {
				if (timer) clearTimeout(timer);
				timer = setTimeout(() => ctrl.abort(new Error('LLM_TIMEOUT')), 120_000);
			};
			const sendReq = (extra = {}) => fetch(endpoint, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${cfg.apiKey}`
				},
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
			let completionChars = 0;
			let usage = null;
			let errorCode = null;
			try {
				let res = null;
				for (let attempt = 0; attempt < 3; attempt += 1) {
					resetTimer();
					res = await sendReq(reasoningEffort === 'off' ? { thinking: { type: 'disabled' } } : {});
					if (res.status === 400) {
						resetTimer();
						res = await fetch(endpoint, {
							method: 'POST',
							headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
							signal: ctrl.signal,
							body: JSON.stringify({ model: model || cfg.model, messages: oaiMessages, max_tokens: maxTokens, temperature: 0, stream: true })
						});
					}
					if (res.ok || ![429, 502, 503, 504].includes(res.status) || attempt === 2) break;
					await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
				}
				resetTimer();
				if (!res.ok || !res.body) {
					const errBody = await res.text().catch(() => '');
					errorCode = `HTTP_${res.status}`;
					yield { type: 'finish', reason: { kind: 'error', failure: { code: errorCode, message: `模型接口请求失败 (${res.status}): ${errBody.slice(0, 300)}` } } };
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
						} catch {
							// 忽略分片 JSON
						}
					}
				}
				yield { type: 'finish', reason: { kind: 'stop' } };
			} catch (err) {
				errorCode = ctrl.signal.aborted ? 'LLM_TIMEOUT' : (err.code || 'STREAM_ERR');
				if (ctrl.signal.aborted) {
					yield { type: 'finish', reason: { kind: 'error', failure: { code: 'LLM_TIMEOUT', message: '模型响应超时（120s 无新数据）' } } };
					return;
				}
				throw err;
			} finally {
				if (timer) clearTimeout(timer);
				const dur = Date.now() - t0;
				console.log(`    [LLM #${stats.calls.length + 1}] stage=${stage} in=${promptChars}c out=${completionChars}c ${usage ? `tok=${usage.prompt_tokens}/${usage.completion_tokens}` : ''} ${errorCode ? `err=${errorCode}` : 'ok'} (${(dur / 1000).toFixed(1)}s)`);
				stats.calls.push({
					stage,
					durationMs: dur,
					promptChars,
					completionChars,
					usage,
					errorCode
				});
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
	if (stat.isDirectory()) {
		await copyDir(src, dst);
	} else {
		await fs.mkdir(path.dirname(dst), { recursive: true });
		await fs.copyFile(src, dst);
	}
	return true;
}

/** 仅清理当前隔离运行根目录 project.json 内的 export_columns，避免自定义列覆盖标准/精简模板，绝不动任何源目录。 */
async function clearRunExportColumns(runRoot, projectId) {
	const projJsonPath = path.join(runRoot, 'projects', projectId, 'project.json');
	if (!fsSync.existsSync(projJsonPath)) return;
	const doc = JSON.parse(await fs.readFile(projJsonPath, 'utf8'));
	let changed = false;
	const strip = (obj) => {
		if (!obj || typeof obj !== 'object') return;
		if ('export_columns' in obj) {
			delete obj.export_columns;
			changed = true;
		}
	};
	strip(doc.quality);
	strip(doc.config);
	if (Array.isArray(doc.modules)) {
		for (const m of doc.modules) {
			strip(m?.quality);
			strip(m?.config);
		}
	}
	if (changed) {
		await fs.writeFile(projJsonPath, JSON.stringify(doc, null, 2), 'utf8');
	}
}

/**
 * 核验两次导出（execution 与 standard）的列序、SHA-256 独立性、与 JSON 的一致性及追溯表来源。
 */
export function verifyExportedWorkbooks({ execFile, stdFile, cases = [] }) {
	if (!execFile || !stdFile) throw new Error('缺少待核验的导出文件路径');
	if (path.resolve(execFile) === path.resolve(stdFile)) {
		throw new Error(`两次导出文件路径相同: ${execFile}`);
	}
	const execHash = sha256File(execFile);
	const stdHash = sha256File(stdFile);
	if (execHash === stdHash) {
		throw new Error(`精简执行视图与标准完整视图的 SHA-256 相同 (${execHash})，模板未生效`);
	}

	const checkWorkbook = (filePath, tplName) => {
		const sheets = parseXlsx(fsSync.readFileSync(filePath));
		const mainSheet = sheets.find((s) => s.name === '测试用例');
		if (!mainSheet || !mainSheet.rows?.length) {
			throw new Error(`${tplName} 工作簿缺少「测试用例」工作表或表内容为空`);
		}
		const expectedHeaders = EXPORT_TEMPLATES[tplName].columns.map((c) => c.label);
		const actualHeaders = mainSheet.rows[0];
		if (JSON.stringify(actualHeaders) !== JSON.stringify(expectedHeaders)) {
			throw new Error(`${tplName}「测试用例」列序不匹配：期望 ${JSON.stringify(expectedHeaders)}，实际 ${JSON.stringify(actualHeaders)}`);
		}
		const colIdx = (label) => actualHeaders.indexOf(label);
		const idCol = colIdx(tplName === 'execution' ? '用例编号' : '用例ID');
		const preCol = colIdx('前置条件');
		const stepCol = colIdx(tplName === 'execution' ? '执行步骤' : '操作步骤');
		const expCol = colIdx('预期结果');
		const srcCol = colIdx('来源引用');

		const rowById = new Map();
		for (const row of mainSheet.rows.slice(1)) {
			if (row[idCol]) rowById.set(String(row[idCol]).trim(), row);
		}

		const traceSheet = sheets.find((s) => s.name === '追溯信息');
		if (!traceSheet || !traceSheet.rows?.length) {
			throw new Error(`${tplName} 工作簿缺少「追溯信息」工作表`);
		}
		const traceHeaders = traceSheet.rows[0];
		const traceIdx = (label) => traceHeaders.indexOf(label);
		const traceById = new Map();
		for (const row of traceSheet.rows.slice(1)) {
			const cid = String(row[traceIdx('用例ID')] || '').trim();
			if (cid) traceById.set(cid, row);
		}

		const mismatches = [];
		for (const c of cases) {
			const cid = String(c.case_id || '').trim();
			const row = rowById.get(cid);
			if (!row) {
				mismatches.push({ case_id: cid, field: 'row', message: '测试用例表缺少该用例' });
				continue;
			}
			const expectedPre = normalizeCell(c.precondition || '');
			const expectedSteps = normalizeCell(
				(Array.isArray(c.step_items) && c.step_items.length ? renderAuthoritativeSteps(c) : (c.steps || [])).join('\n')
			);
			const expectedOut = normalizeCell(
				Array.isArray(c.expected_items) && c.expected_items.length ? renderAuthoritativeExpected(c) : (c.expected || '')
			);
			if (normalizeCell(row[preCol]) !== expectedPre) {
				mismatches.push({ case_id: cid, field: 'precondition', expected: expectedPre, actual: normalizeCell(row[preCol]) });
			}
			if (normalizeCell(row[stepCol]) !== expectedSteps) {
				mismatches.push({ case_id: cid, field: 'steps', expected: expectedSteps, actual: normalizeCell(row[stepCol]) });
			}
			if (normalizeCell(row[expCol]) !== expectedOut) {
				mismatches.push({ case_id: cid, field: 'expected', expected: expectedOut, actual: normalizeCell(row[expCol]) });
			}
			if (srcCol >= 0 && normalizeCell(row[srcCol]) !== normalizeCell(c.source_reference || '')) {
				mismatches.push({ case_id: cid, field: 'source_reference', expected: normalizeCell(c.source_reference || ''), actual: normalizeCell(row[srcCol]) });
			}
			const tRow = traceById.get(cid);
			if (!tRow) {
				mismatches.push({ case_id: cid, field: 'trace_row', message: '追溯信息表缺少该用例' });
			} else {
				const tPoint = normalizeCell(tRow[traceIdx('测试点ID')]);
				const tSource = normalizeCell(tRow[traceIdx('来源引用')]);
				const tBasis = normalizeCell(tRow[traceIdx('依据')]);
				if (tPoint !== normalizeCell(c.point_id || '')) {
					mismatches.push({ case_id: cid, field: 'trace.point_id', expected: normalizeCell(c.point_id || ''), actual: tPoint });
				}
				if (tSource !== normalizeCell(c.source_reference || '')) {
					mismatches.push({ case_id: cid, field: 'trace.source_reference', expected: normalizeCell(c.source_reference || ''), actual: tSource });
				}
				if (tBasis !== normalizeCell(c.basis || '')) {
					mismatches.push({ case_id: cid, field: 'trace.basis', expected: normalizeCell(c.basis || ''), actual: tBasis });
				}
			}
		}
		if (mismatches.length) {
			throw new Error(`${tplName} 回读核对发现 ${mismatches.length} 处不一致: ${JSON.stringify(mismatches.slice(0, 5))}`);
		}
		return {
			file: filePath,
			sha256: tplName === 'execution' ? execHash : stdHash,
			headers: actualHeaders,
			rowCount: mainSheet.rows.length - 1,
			traceRowCount: traceSheet.rows.length - 1,
			consistencyRate: 1
		};
	};

	const execution = checkWorkbook(execFile, 'execution');
	const standard = checkWorkbook(stdFile, 'standard');
	return { execution, standard, distinctHashes: true, consistencyRate: 1 };
}

/**
 * 离线重导模式：严禁读取凭据，仅从获准隔离副本加载输入并在新 R2_RUN_DIR 下导出两种模板并回读核对。
 */
export async function runOfflineReexport({
	sourceDir,
	runRoot,
	projectId = DEFAULT_PROJ_ID,
	moduleId = DEFAULT_MOD_ID
}) {
	if (!sourceDir) throw new Error('离线重导模式必须指定 R2_EXPORT_SOURCE（或 --source）指向获准隔离副本');
	if (!runRoot) throw new Error('离线重导模式必须指定 R2_RUN_DIR');
	assertDistinctPath(runRoot, sourceDir, 'R2_EXPORT_SOURCE');
	assertDistinctPath(runRoot, READONLY_G207_ROOT, 'READONLY_G207_ROOT');
	if (!fsSync.existsSync(sourceDir)) throw new Error(`源副本目录不存在: ${sourceDir}`);

	const legacyExportsDir = path.join(sourceDir, 'exports');
	const legacyExports = fsSync.existsSync(legacyExportsDir)
		? (await fs.readdir(legacyExportsDir)).filter((n) => n.endsWith('.xlsx')).sort().map((n) => {
			const fp = path.join(legacyExportsDir, n);
			return { name: n, file: fp, sha256: sha256File(fp) };
		})
		: [];

	// 只复制项目、证据、设计索引与工件到新隔离根，不拷贝旧导出，不动源副本；并清除隔离根自定义列防止覆盖模板。
	await copyIfExists(path.join(sourceDir, 'projects', projectId), path.join(runRoot, 'projects', projectId));
	await clearRunExportColumns(runRoot, projectId);
	await copyIfExists(path.join(sourceDir, 'artifacts', projectId), path.join(runRoot, 'artifacts', projectId));
	await copyIfExists(path.join(sourceDir, 'evidence', projectId), path.join(runRoot, 'evidence', projectId));
	await copyIfExists(path.join(sourceDir, 'design', projectId), path.join(runRoot, 'design', projectId));

	const routes = new Map();
	const cleanup = [];
	await activate({
		config: { dataDir: runRoot },
		get: () => undefined,
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		connection: { requestRejection: () => undefined },
		tools: { register: () => () => {} },
		webServer: { register: ({ path: p, handler }) => { routes.set(p, handler); return () => {}; } }
	}, { dataDir: runRoot, legacyRoot: false });

	const srv = http.createServer((req, res) => {
		const h = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
		if (!h) { res.statusCode = 404; res.end(); return; }
		h(req, res);
	});
	await new Promise((r) => srv.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${srv.address().port}`;
	const api = async (action, payload = {}) => {
		const r = await fetch(`${base}/cts/api`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action, project: projectId, module: moduleId, ...payload })
		});
		const j = await r.json();
		if (!j.ok) throw new Error(`API ${action} failed: ${j.error || JSON.stringify(j)}`);
		return j.state;
	};

	try {
		const loaded = await api('artifacts.load');
		const olView = await api('outline.view');
		const cases = loaded.cases?.items || [];
		const expExec = await api('artifacts.export', { export_mode: 'candidate', export_template: 'execution' });
		await new Promise((r) => setTimeout(r, 25));
		const expStd = await api('artifacts.export', { export_mode: 'candidate', export_template: 'standard' });

		const verified = verifyExportedWorkbooks({ execFile: expExec.file, stdFile: expStd.file, cases });
		const legacyExportsAfter = legacyExports.map((item) => ({ ...item, unchanged: sha256File(item.file) === item.sha256 }));
		if (legacyExportsAfter.some((item) => !item.unchanged)) {
			throw new Error('源副本中的旧导出文件被意外修改');
		}

		const summary = {
			mode: 'offline_reexport',
			sourceDir: path.resolve(sourceDir),
			runRoot: path.resolve(runRoot),
			projectId,
			moduleId,
			counts: {
				cases: cases.length,
				execExportCount: expExec.count,
				stdExportCount: expStd.count,
				outlineRows: Array.isArray(olView.rows) ? olView.rows.length : null
			},
			quality: loaded.delivery?.approvals?.quality || null,
			exportQualityStats: {
				execution: expExec.self_check?.quality_stats || null,
				standard: expStd.self_check?.quality_stats || null
			},
			outlineCoverage: olView.coverageSummary || null,
			legacyExports: legacyExportsAfter,
			exports: verified
		};
		await fs.writeFile(path.join(runRoot, 'r2-reexport-summary.json'), JSON.stringify(summary, null, 2), 'utf8');
		return summary;
	} finally {
		srv.closeAllConnections?.();
		await new Promise((r) => srv.close(r));
		for (const dispose of cleanup.reverse()) await dispose();
	}
}

/**
 * 试跑重放基线预置：校验目录隔离与冻结指纹，只复制合同以前的可归因输入（evidence/facts/features/states）。
 */
export async function prepareReplayWorkspace({
	baselineDir,
	runRoot,
	projectId = DEFAULT_PROJ_ID,
	moduleId = DEFAULT_MOD_ID,
	expectedInputDigest = ''
}) {
	if (!baselineDir) throw new Error('必须提供 R2_REPLAY_BASELINE 目录');
	if (!runRoot) throw new Error('必须提供 R2_RUN_DIR 目录');
	assertDistinctPath(runRoot, baselineDir, 'R2_REPLAY_BASELINE');
	assertDistinctPath(runRoot, READONLY_G207_ROOT, 'READONLY_G207_ROOT');
	if (!fsSync.existsSync(baselineDir)) throw new Error(`重放基线目录不存在: ${baselineDir}`);

	const summaryPath = path.join(baselineDir, 'r2-phase1-summary.json');
	const baselineSummary = fsSync.existsSync(summaryPath)
		? JSON.parse(await fs.readFile(summaryPath, 'utf8'))
		: {};

	let fpDoc = null;
	for (const candidate of ['fingerprints.json', 'input-fingerprints.json']) {
		const fpPath = path.join(baselineDir, candidate);
		if (fsSync.existsSync(fpPath)) {
			fpDoc = JSON.parse(await fs.readFile(fpPath, 'utf8'));
			break;
		}
	}
	const fileDigests = fpDoc?.files || fpDoc?.inputs || baselineSummary?.inputFingerprints || null;
	const verifiedFingerprints = {};
	if (fileDigests && typeof fileDigests === 'object') {
		for (const [rel, expectedSha] of Object.entries(fileDigests)) {
			if (!expectedSha || typeof expectedSha !== 'string') continue;
			const target = path.join(baselineDir, rel);
			if (!fsSync.existsSync(target)) throw new Error(`冻结输入文件缺失，无法重放: ${rel}`);
			const actualSha = sha256File(target);
			if (actualSha !== expectedSha) {
				throw new Error(`冻结输入指纹不匹配 (${rel}): 期望 ${expectedSha}，实际 ${actualSha}`);
			}
			verifiedFingerprints[rel] = actualSha;
		}
	}
	const recordedDigest = fpDoc?.inputDigest || baselineSummary?.inputDigest || '';
	if (expectedInputDigest && recordedDigest !== expectedInputDigest) {
		throw new Error(`基线输入摘要不匹配: 期望 ${expectedInputDigest}，实际 ${recordedDigest || '空'}`);
	}

	const pickedIds = Array.isArray(baselineSummary?.features?.picked)
		? baselineSummary.features.picked.map((p) => p.id || p.feature_id).filter(Boolean)
		: (Array.isArray(baselineSummary?.pickedIds) ? baselineSummary.pickedIds.filter(Boolean) : []);

	const seededFiles = [];
	const seedFile = async (src, dst) => {
		if (await copyIfExists(src, dst)) seededFiles.push(path.relative(runRoot, dst));
	};

	await seedFile(path.join(baselineDir, 'projects', projectId, 'project.json'), path.join(runRoot, 'projects', projectId, 'project.json'));
	await clearRunExportColumns(runRoot, projectId);
	await seedFile(path.join(baselineDir, 'projects', projectId, 'prd'), path.join(runRoot, 'projects', projectId, 'prd'));
	await seedFile(path.join(baselineDir, 'projects', projectId, 'signals'), path.join(runRoot, 'projects', projectId, 'signals'));
	await seedFile(path.join(baselineDir, 'projects', projectId, 'design'), path.join(runRoot, 'projects', projectId, 'design'));
	await seedFile(path.join(baselineDir, 'design', projectId), path.join(runRoot, 'design', projectId));
	await seedFile(path.join(baselineDir, 'evidence', projectId), path.join(runRoot, 'evidence', projectId));

	for (const name of ['facts.json', 'features.json', 'states.json', 'source-scope.json']) {
		await seedFile(
			path.join(baselineDir, 'artifacts', projectId, moduleId, name),
			path.join(runRoot, 'artifacts', projectId, moduleId, name)
		);
	}

	return {
		baselineDir: path.resolve(baselineDir),
		runRoot: path.resolve(runRoot),
		projectId,
		moduleId,
		pickedIds,
		seededFiles,
		verifiedFingerprints
	};
}

/**
 * 以旧测试点清单为分母（不以新用例总数替代），按来源和语义对账新测试点、用例与拆分映射。
 */
export function reconcileBaselinePoints({ baselinePoints = [], newPoints = [], newCases = [] }) {
	const casesByPoint = new Map();
	for (const c of newCases) {
		if (!c?.point_id) continue;
		if (!casesByPoint.has(c.point_id)) casesByPoint.set(c.point_id, []);
		casesByPoint.get(c.point_id).push(c);
	}

	const rows = [];
	const counts = { denominator: baselinePoints.length, exact: 0, split: 0, missing: 0, needs_review: 0, case_missing: 0 };

	for (const oldPt of baselinePoints) {
		const oldId = oldPt.point_id;
		const oldFacts = new Set(oldPt.fact_refs || []);
		const oldObs = Array.isArray(oldPt.expected_items) ? oldPt.expected_items : [];
		const oldObIds = new Set(oldObs.map((e) => e.obligation_id || e.id).filter(Boolean));
		const oldReqNorm = normMatchText(oldPt.requirement || '');
		const oldActNorm = normMatchText(oldPt.action || '');
		const oldObjNorms = new Set(oldObs.map((e) => normMatchText(e.object)).filter(Boolean));

		const matchedNewPts = [];
		for (const newPt of newPoints) {
			const newFacts = newPt.fact_refs || [];
			const hasFactOverlap = oldFacts.size === 0 || newFacts.some((fid) => oldFacts.has(fid));
			if (!hasFactOverlap) continue;

			const newObs = Array.isArray(newPt.expected_items) ? newPt.expected_items : [];
			const obIdMatch = newObs.some((e) => oldObIds.has(e.obligation_id || e.id));
			const newReqNorm = normMatchText(newPt.requirement || '');
			const reqSimilar = Boolean(oldReqNorm && newReqNorm && (oldReqNorm === newReqNorm || oldReqNorm.includes(newReqNorm) || newReqNorm.includes(oldReqNorm)));
			const objOverlap = newObs.some((e) => {
				const o = normMatchText(e.object);
				return o && [...oldObjNorms].some((oo) => oo === o || oo.includes(o) || o.includes(oo));
			});
			const actSame = Boolean(oldActNorm && normMatchText(newPt.action || '') === oldActNorm);

			if (obIdMatch || reqSimilar || objOverlap || actSame) {
				matchedNewPts.push(newPt);
			}
		}

		const matchedCases = matchedNewPts.flatMap((pt) => casesByPoint.get(pt.point_id) || []);
		let mappingStatus = 'exact';
		let needsManualReview = false;
		let missingStatus = matchedCases.length > 0 ? 'covered' : 'case_missing';
		let reviewReason = '';

		if (matchedNewPts.length === 0) {
			mappingStatus = 'missing';
			missingStatus = 'point_and_case_missing';
		} else if (matchedNewPts.length > 1) {
			const distinctObjKeys = new Set(matchedNewPts.flatMap((pt) => (pt.expected_items || []).map((e) => normMatchText(e.object))).filter(Boolean));
			const hasUniqueObligations = distinctObjKeys.size >= matchedNewPts.length && matchedNewPts.every((pt) => new Set((pt.expected_items || []).map((e) => e.obligation_id || e.id)).size >= 1);
			if (hasUniqueObligations && oldObs.length > 0) {
				mappingStatus = 'split';
			} else {
				mappingStatus = 'needs_review';
				needsManualReview = true;
				reviewReason = '多个新测试点命中同一旧点但无法唯一拆分归属，需人工核查';
			}
		} else {
			const singleNewPt = matchedNewPts[0];
			const sharedByOthers = baselinePoints.filter((other) => other.point_id !== oldId && (other.fact_refs || []).some((fid) => (singleNewPt.fact_refs || []).includes(fid)) && normMatchText(other.requirement) === oldReqNorm);
			if (sharedByOthers.length > 0) {
				mappingStatus = 'needs_review';
				needsManualReview = true;
				reviewReason = `多条旧点与新点 ${singleNewPt.point_id} 存在重叠来源，需人工核查`;
			}
		}

		if (mappingStatus === 'missing') counts.missing += 1;
		else if (mappingStatus === 'needs_review') counts.needs_review += 1;
		else if (mappingStatus === 'split') counts.split += 1;
		else counts.exact += 1;
		if (matchedNewPts.length > 0 && matchedCases.length === 0) counts.case_missing += 1;

		rows.push({
			old_point_id: oldId,
			requirement: oldPt.requirement || '',
			obligations: oldObs.map((e) => ({ id: e.id || e.obligation_id, object: e.object, target: e.target })),
			sources: { fact_refs: oldPt.fact_refs || [], source: oldPt.source || null },
			matched_new_points: matchedNewPts.map((pt) => pt.point_id),
			matched_cases: matchedCases.map((c) => c.case_id),
			split_mapping: mappingStatus === 'split'
				? matchedNewPts.map((pt) => ({ new_point_id: pt.point_id, case_ids: (casesByPoint.get(pt.point_id) || []).map((c) => c.case_id) }))
				: [],
			missing_status: missingStatus,
			needs_manual_review: needsManualReview,
			mapping_status: mappingStatus,
			...(reviewReason ? { review_reason: reviewReason } : {})
		});
	}

	return {
		denominator: counts.denominator,
		counts,
		rows
	};
}

function summarizeCalls(calls) {
	const byStage = {};
	for (const c of calls) {
		if (!byStage[c.stage]) byStage[c.stage] = { calls: 0, durationMs: 0, promptChars: 0, completionChars: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0 };
		const b = byStage[c.stage];
		b.calls += 1;
		b.durationMs += c.durationMs;
		b.promptChars += c.promptChars;
		b.completionChars += c.completionChars;
		if (c.usage) {
			b.promptTokens += Number(c.usage.prompt_tokens || 0);
			b.completionTokens += Number(c.usage.completion_tokens || 0);
			b.totalTokens += Number(c.usage.total_tokens || 0);
		}
		if (c.errorCode) b.errors += 1;
	}
	return byStage;
}

function pickRepresentativeFeatures(features) {
	const groups = [
		{ label: '设备识别与扫描', patterns: [/设备识别/, /扫描/, /接入/, /挂载/, /u盘/i, /usb/i] },
		{ label: '文件异常', patterns: [/异常/, /损坏/, /不支持/, /空/, /格式/, /错误/] },
		{ label: '播放详情页', patterns: [/播放详情/, /详情/, /歌词/, /封面/, /进度/, /播放控制/, /播放页/] }
	];
	const picked = [];
	const usedIds = new Set();
	for (const g of groups) {
		let best = null;
		let bestScore = -1;
		for (const f of features) {
			if (usedIds.has(f.feature_id)) continue;
			const hay = `${f.name || ''} ${f.description || ''} ${(f.tags || []).join(' ')}`;
			let score = 0;
			for (const p of g.patterns) if (p.test(hay)) score += 2;
			if (/usb|u盘/i.test(hay)) score += 1;
			if (/电台|fm|am/i.test(hay)) score -= 5;
			if (score > bestScore) {
				bestScore = score;
				best = f;
			}
		}
		if (best && bestScore > 0) {
			usedIds.add(best.feature_id);
			picked.push({ group: g.label, feature: best, score: bestScore });
		}
	}
	for (const f of features) {
		if (picked.length >= 3) break;
		if (usedIds.has(f.feature_id)) continue;
		const hay = `${f.name || ''} ${f.description || ''}`;
		if (/电台|fm|am/i.test(hay)) continue;
		usedIds.add(f.feature_id);
		picked.push({ group: '补充代表功能', feature: f, score: 0 });
	}
	return picked;
}

async function main() {
	const RUN_ROOT = process.env.R2_RUN_DIR || path.join(os.tmpdir(), `cts-r2-validation-${new Date().toISOString().replace(/[:.]/g, '-')}`);
	const PROJ_ID = process.env.R2_PROJECT_ID || DEFAULT_PROJ_ID;
	const MOD_ID = process.env.R2_MODULE_ID || DEFAULT_MOD_ID;
	const isExportOnly = process.env.R2_EXPORT_ONLY === '1' || process.argv.includes('--export-only');
	if (isExportOnly) {
		const sourceDir = process.env.R2_EXPORT_SOURCE || resolveArgValue('--source');
		console.log(`=== R2 离线隔离重导与双模板回读 ===`);
		console.log(`源副本: ${sourceDir}`);
		console.log(`输出根: ${RUN_ROOT}`);
		const summary = await runOfflineReexport({ sourceDir, runRoot: RUN_ROOT, projectId: PROJ_ID, moduleId: MOD_ID });
		console.log(JSON.stringify({
			counts: summary.counts,
			exports: summary.exports,
			legacyExports: summary.legacyExports
		}, null, 2));
		return;
	}

	assertDistinctPath(RUN_ROOT, READONLY_G207_ROOT, 'READONLY_G207_ROOT');
	const replayBaseline = process.env.R2_REPLAY_BASELINE || resolveArgValue('--replay-baseline');
	const replayInfo = replayBaseline
		? await prepareReplayWorkspace({
			baselineDir: replayBaseline,
			runRoot: RUN_ROOT,
			projectId: PROJ_ID,
			moduleId: MOD_ID,
			expectedInputDigest: process.env.R2_EXPECTED_INPUT_DIGEST || ''
		})
		: null;

	console.log(`=== R2 Phase 1 隔离环境真实模型试跑 ===`);
	console.log(`隔离目录: ${RUN_ROOT}`);
	if (replayInfo) console.log(`重放基线: ${replayInfo.baselineDir} (预置输入=${replayInfo.seededFiles.length}, 选定功能=${replayInfo.pickedIds.join(',')})`);
	const cfg = loadSafeLlmConfig();
	console.log(`模型: ${cfg.model} (${cfg.baseUrl})`);

	const projDir = path.join(RUN_ROOT, 'projects', PROJ_ID);
	if (!fsSync.existsSync(path.join(projDir, 'project.json'))) {
		await fs.mkdir(path.join(projDir, 'prd'), { recursive: true });
		await fs.mkdir(path.join(projDir, 'signals'), { recursive: true });
		await fs.mkdir(path.join(projDir, 'design'), { recursive: true });

		await fs.copyFile(
			path.join(READONLY_G207_ROOT, 'projects', READONLY_PROJECT, 'prd', 'G207_车载音乐产品需求文档_V1.3.pdf'),
			path.join(projDir, 'prd', 'G207_车载音乐产品需求文档_V1.3.pdf')
		);
		await fs.copyFile(
			path.join(READONLY_G207_ROOT, 'projects', READONLY_PROJECT, 'signals', 'Z7协议汇总.dbc'),
			path.join(projDir, 'signals', 'Z7协议汇总.dbc')
		);
		await copyDir(
			path.join(READONLY_G207_ROOT, 'design', READONLY_PROJECT, 'mcp-store'),
			path.join(RUN_ROOT, 'design', PROJ_ID, 'mcp-store')
		);

		const origProj = JSON.parse(await fs.readFile(path.join(READONLY_G207_ROOT, 'projects', READONLY_PROJECT, 'project.json'), 'utf8'));
		await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify({
			id: PROJ_ID,
			name: 'G207-R2-USB音乐隔离验收',
			modules: [{ id: MOD_ID, name: '车载音乐', keywords: ['车载音乐', 'USB音乐'] }],
			quality: {
				...origProj.quality,
				capabilities: ['text', 'protocol', 'design'],
				sources: {
					prd: 'prd/G207_车载音乐产品需求文档_V1.3.pdf',
					dbc: 'signals/Z7协议汇总.dbc',
					design: 'design/mcp.af54f4173469fe4956139fb5'
				}
			}
		}, null, 2), 'utf8');
	}
	await clearRunExportColumns(RUN_ROOT, PROJ_ID);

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

	const api = async (action, payload = {}) => {
		const r = await fetch(`${base}/cts/api`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action, project: PROJ_ID, module: MOD_ID, ...payload })
		});
		const j = await r.json();
		if (!j.ok) throw new Error(`API ${action} failed: ${j.error || JSON.stringify(j)}`);
		return j.state;
	};

	const gen = async (kind, payload = {}) => {
		stats.currentStage = kind;
		const t0 = Date.now();
		const r = await fetch(`${base}/cts/api/generate`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ project: PROJ_ID, module: MOD_ID, kind, ...payload })
		});
		const reader = r.body.getReader();
		const dec = new TextDecoder();
		let buf = '';
		let runEnd = null;
		const events = [];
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
				if (ev === 'phase' || ev === 'artifact.updated' || ev === 'facts.table_expanded' || ev === 'run.end') {
					console.log(`    [SSE:${kind}] ${ev} ${JSON.stringify(parsed).slice(0, 160)}`);
				}
				if (ev === 'error') throw new Error(`SSE error (${kind}): ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed)}`);
				if (ev === 'run.end') runEnd = parsed;
			}
		}
		console.log(`  [${kind}] 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s, runEnd=${JSON.stringify(runEnd)}`);
		return { runEnd, events, elapsedMs: Date.now() - t0 };
	};

	try {
		const evPath = path.join(RUN_ROOT, 'evidence', PROJ_ID, 'index.json');
		if (!fsSync.existsSync(evPath)) {
			stats.currentStage = 'evidence';
			const evState = await api('evidence.build');
			console.log(`[evidence.build] stats=${JSON.stringify(evState.stats)}`);
		}
		const evFile = JSON.parse(await fs.readFile(evPath, 'utf8'));
		const evItems = evFile.items || [];
		const usbEvCount = evItems.filter((e) => /5\.1|usb/i.test(`${e.location || ''} ${e.section || ''} ${e.text || ''}`)).length;
		console.log(`[evidence] 总证据=${evItems.length}, USB相关证据=${usbEvCount}`);

		let uiBuildStats = null;
		try {
			uiBuildStats = await api('ui.build');
			console.log(`[ui.build] stats=${JSON.stringify(uiBuildStats.stats || uiBuildStats)}`);
		} catch (e) {
			console.log(`[ui.build] warn=${e.message}`);
		}

		const has51 = evItems.some((e) => /5\.1/.test(`${e.location || ''} ${e.section || ''}`));
		const secFilter = has51 ? '5.1' : 'USB';
		const modArtDir = path.join(RUN_ROOT, 'artifacts', PROJ_ID, MOD_ID);
		if (!fsSync.existsSync(path.join(modArtDir, 'facts.json'))) {
			console.log(`[facts] 使用 section_filter="${secFilter}"`);
			await gen('facts', { draft: true, replace: true, section_filter: secFilter, concurrency: 3 });
		} else {
			console.log(`[facts] 复用已落盘 facts.json`);
		}

		if (!fsSync.existsSync(path.join(modArtDir, 'features.json'))) {
			await gen('features', { draft: true, replace: true, concurrency: 2 });
		} else {
			console.log(`[features] 复用已落盘 features.json`);
		}
		const loaded0 = await api('artifacts.load');
		const allFeatures = loaded0.features?.items || [];
		console.log(`[features] 共抽取 ${allFeatures.length} 个功能:`, allFeatures.map((f) => `${f.feature_id}:${f.name}`).join(' | '));
		const picked = replayInfo?.pickedIds?.length
			? replayInfo.pickedIds.map((fid) => {
				const f = allFeatures.find((item) => item.feature_id === fid);
				if (!f) throw new Error(`重放基线功能 ${fid} 在预置 features.json 中不存在`);
				return { group: 'baseline_replay', feature: f, score: 0 };
			})
			: pickRepresentativeFeatures(allFeatures);
		const pickedIds = picked.map((p) => p.feature.feature_id);
		console.log(`[picked features]`, picked.map((p) => `${p.group} -> ${p.feature.feature_id}(${p.feature.name})`).join('; '));
		if (!pickedIds.length) throw new Error('未能选出任何代表性 USB 音乐功能');

		if (!fsSync.existsSync(path.join(modArtDir, 'states.json'))) {
			await gen('states', { draft: true, replace: true, feature_ids: pickedIds, concurrency: 2 });
		} else {
			console.log(`[states] 复用已落盘 states.json`);
		}
		if (replayInfo || !fsSync.existsSync(path.join(modArtDir, 'contracts.json'))) {
			await gen('contracts', { draft: true, replace: true, feature_ids: pickedIds, concurrency: 3 });
		} else {
			console.log(`[contracts] 复用已落盘 contracts.json`);
		}
		const contractsDoc = JSON.parse(await fs.readFile(path.join(modArtDir, 'contracts.json'), 'utf8'));
		const targetContractIds = (contractsDoc.items || []).filter((c) => pickedIds.includes(c.feature_id)).map((c) => c.contract_id);
		console.log(`[contracts] 选中功能对应合同=${targetContractIds.length} 条`);
		if (targetContractIds.length) {
			const signRes = await api('review.humanSignoff', { kind: 'contracts', scope: 'ids', ids: targetContractIds, reviewer: 'r2-validator' });
			console.log(`[contracts signoff] approved=${signRes.approved?.length || 0}, blocked=${signRes.blocked?.length || 0}`);
		}
		const ecsmState = await api('ecsm.freeze');
		console.log(`[ecsm.freeze] digest=${ecsmState.digest}`);

		const reloadedContracts = JSON.parse(await fs.readFile(path.join(modArtDir, 'contracts.json'), 'utf8'));
		const approvedFeatureSet = new Set((reloadedContracts.items || []).filter((c) => c.status === 'approved').map((c) => c.feature_id));
		const outlineScopeIds = pickedIds.filter((id) => approvedFeatureSet.has(id));
		if (outlineScopeIds.length < pickedIds.length) {
			console.log(`[outline scope] 跳过无已批准合同的功能: ${pickedIds.filter((id) => !approvedFeatureSet.has(id)).join(',')}`);
		}
		let olView1 = await api('outline.view');
		if (replayInfo || !fsSync.existsSync(path.join(modArtDir, 'outline.json')) || !olView1.digest) {
			await api('outline.save', {
				version: olView1.version || 0,
				model_digest: olView1.model_digest,
				scope: outlineScopeIds.length ? outlineScopeIds : pickedIds,
				budget: 200
			});
			olView1 = await api('outline.view');
			await api('outline.approve', {
				version: olView1.version,
				model_digest: olView1.model_digest,
				reviewer: 'r2-validator'
			});
			olView1 = await api('outline.view');
		}
		const outlineItemsCount = Array.isArray(olView1.rows) ? olView1.rows.length : (olView1.outline?.items?.length ?? null);
		console.log(`[outline.approve] version=${olView1.version}, 场景数=${outlineItemsCount}`);

		if (replayInfo || !fsSync.existsSync(path.join(modArtDir, 'points.json'))) {
			await gen('points', { draft: false, replace: true, from_contracts: true, concurrency: 3 });
		} else {
			console.log(`[points] 复用已落盘 points.json`);
		}
		const loadedPts = await api('artifacts.load');
		const allPoints = loadedPts.points?.items || [];
		const ptIds = allPoints.map((p) => p.point_id);
		console.log(`[points] 生成测试点=${ptIds.length} 条`);
		let ptSignRes = { approved: [], blocked: [] };
		if (ptIds.length) {
			ptSignRes = await api('review.humanSignoff', { kind: 'points', scope: 'ids', ids: ptIds, reviewer: 'r2-validator' });
			console.log(`[points signoff] 本轮approved=${ptSignRes.approved?.length || 0}, blocked=${ptSignRes.blocked?.length || 0}`, JSON.stringify(ptSignRes.blocked || []));
		}
		const reloadedPts = await api('artifacts.load');
		const approvedPtIds = (reloadedPts.points?.items || []).filter((p) => p.review_status === 'approved').map((p) => p.point_id);
		const blockedPoints = (reloadedPts.points?.items || []).filter((p) => p.review_status !== 'approved').map((p) => ({ point_id: p.point_id, requirement: p.requirement, condition: p.condition }));
		console.log(`[points ready for cases] 已批准=${approvedPtIds.length} 条 (${approvedPtIds.join(',')}), 未批准=${blockedPoints.length} 条`);

		const casesGen = approvedPtIds.length
			? await gen('cases', { draft: false, replace: true, point_ids: approvedPtIds, concurrency: 3 })
			: { events: [], runEnd: null };
		const loadedCases = await api('artifacts.load');
		const cases = loadedCases.cases?.items || [];
		console.log(`[cases] 生成用例=${cases.length} 条`);

		const lintEvents = casesGen.events.filter((e) => e.event === 'lint').map((e) => e.data).filter(Boolean);
		const lastLint = lintEvents.length ? lintEvents[lintEvents.length - 1] : null;
		const runEndData = casesGen.runEnd || null;
		const olView = await api('outline.view');
		const expExec = await api('artifacts.export', { export_mode: 'candidate', export_template: 'execution' });
		await new Promise((r) => setTimeout(r, 25));
		const expStd = await api('artifacts.export', { export_mode: 'candidate', export_template: 'standard' });
		const verifiedExports = cases.length
			? verifyExportedWorkbooks({ execFile: expExec.file, stdFile: expStd.file, cases })
			: { execution: { file: expExec.file, sha256: sha256File(expExec.file) }, standard: { file: expStd.file, sha256: sha256File(expStd.file) }, distinctHashes: expExec.file !== expStd.file, consistencyRate: null };

		const deliveryQuality = loadedCases.delivery?.approvals?.quality || null;
		const qualityAuditScope = deliveryQuality
			? { auditedResults: deliveryQuality.results?.length ?? null, totalCases: cases.length, scopeMatches: (deliveryQuality.results?.length ?? null) === cases.length, stats: deliveryQuality.stats || null }
			: null;

		const pureUiZeroSignal = cases.filter((c) => !Array.isArray(c.signals) || c.signals.length === 0).length;
		const signalPolluted = cases.filter((c) => Array.isArray(c.signals) && c.signals.length > 0).map((c) => ({ case_id: c.case_id, title: c.title, signals: c.signals }));
		const deferredCases = cases.filter((c) => c.needs_clarification || (c.deferred_items && c.deferred_items.length > 0)).length;
		const structuredCases = cases.filter((c) => c.structured && Array.isArray(c.expected_items) && c.expected_items.length > 0).length;

		let manualTargetCounts = null;
		const manualXlsxPath = process.env.R2_MANUAL_XLSX || '';
		if (manualXlsxPath && fsSync.existsSync(manualXlsxPath)) {
			const manualSheets = parseXlsx(fsSync.readFileSync(manualXlsxPath));
			const manualRows = manualSheets[0]?.rows || [];
			const mh = manualRows[0] || [];
			const modIdx = mh.findIndex((x) => /模块|三级/i.test(String(x)));
			manualTargetCounts = { 设备识别与扫描: 0, 文件异常: 0, 播放详情页: 0, 本地电台_已剔除: 0, USB音乐总计: 0 };
			for (const r of manualRows.slice(1)) {
				const m = String(r[modIdx] || '');
				if (m.includes('本地电台')) manualTargetCounts.本地电台_已剔除 += 1;
				if (m.includes('USB')) manualTargetCounts.USB音乐总计 += 1;
				if (m.includes('设备识别')) manualTargetCounts.设备识别与扫描 += 1;
				if (m.includes('文件异常')) manualTargetCounts.文件异常 += 1;
				if (m.includes('播放详情')) manualTargetCounts.播放详情页 += 1;
			}
		}

		let reconciliation = null;
		if (replayInfo) {
			const oldPtsCandidates = [
				path.join(replayInfo.baselineDir, 'artifacts', PROJ_ID, MOD_ID, 'points.json'),
				path.join(replayInfo.baselineDir, 'points.json')
			];
			const oldPtsPath = oldPtsCandidates.find((p) => fsSync.existsSync(p));
			if (!oldPtsPath) throw new Error(`重放基线缺少只读旧 points.json，无法按旧分母对账`);
			const oldPtsDoc = JSON.parse(await fs.readFile(oldPtsPath, 'utf8'));
			reconciliation = reconcileBaselinePoints({
				baselinePoints: oldPtsDoc.items || [],
				newPoints: reloadedPts.points?.items || [],
				newCases: cases
			});
			await fs.writeFile(path.join(RUN_ROOT, 'r2-replay-reconciliation.json'), JSON.stringify(reconciliation, null, 2), 'utf8');
		}

		const summary = {
			runRoot: RUN_ROOT,
			model: cfg.model,
			replayBaseline: replayInfo ? { baselineDir: replayInfo.baselineDir, pickedIds: replayInfo.pickedIds, verifiedFingerprints: replayInfo.verifiedFingerprints } : null,
			evidence: { total: evItems.length, usbRelated: usbEvCount, sectionFilter: secFilter },
			uiBuild: uiBuildStats?.stats || null,
			features: { total: allFeatures.length, picked: picked.map((p) => ({ group: p.group, id: p.feature.feature_id, name: p.feature.name })) },
			counts: {
				contracts: targetContractIds.length,
				outlineScenarios: outlineItemsCount,
				points: ptIds.length,
				cases: cases.length,
				structuredCases,
				deferredCases,
				pureUiZeroSignal,
				signalPollutedCount: signalPolluted.length
			},
			signalPolluted,
			lint: lastLint ? { errorCount: lastLint.errorCount ?? null, warningCount: lastLint.warningCount ?? null } : { errorCount: null, warningCount: null },
			runEndDetails: runEndData ? {
				status: runEndData.status ?? null,
				dropped: runEndData.dropped ?? null,
				dropped_details: runEndData.dropped_details ?? null,
				failed_ids: runEndData.failed_ids ?? null,
				pending_ids: runEndData.pending_ids ?? null,
				failures: runEndData.failures ?? null,
				stopped: runEndData.stopped ?? null
			} : null,
			auditSummary: qualityAuditScope,
			outlineCoverage: olView?.coverageSummary ?? null,
			outlineRows: olView?.rows ?? null,
			exports: verifiedExports,
			exportMeta: {
				execution: { file: expExec.file, count: expExec.count, quality_stats: expExec.self_check?.quality_stats ?? null },
				standard: { file: expStd.file, count: expStd.count, quality_stats: expStd.self_check?.quality_stats ?? null }
			},
			reconciliation,
			manualReferenceBaseline: manualTargetCounts,
			llmTelemetry: {
				totalCalls: stats.calls.length,
				byStage: summarizeCalls(stats.calls)
			}
		};

		await fs.writeFile(path.join(RUN_ROOT, 'r2-phase1-summary.json'), JSON.stringify(summary, null, 2), 'utf8');
		console.log('=== R2 Phase 1 试跑完成 ===');
		console.log(JSON.stringify({
			counts: summary.counts,
			lint: summary.lint,
			auditSummary: summary.auditSummary,
			outlineCoverage: summary.outlineCoverage,
			reconciliation: reconciliation ? reconciliation.counts : null,
			llmTelemetry: summary.llmTelemetry,
			exports: summary.exports
		}, null, 2));
	} finally {
		srv.closeAllConnections?.();
		await new Promise((r) => srv.close(r));
		for (const dispose of cleanup.reverse()) await dispose();
	}
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
	main().catch((err) => {
		console.error('R2 Phase 1 FAILED:', err);
		process.exit(1);
	});
}
