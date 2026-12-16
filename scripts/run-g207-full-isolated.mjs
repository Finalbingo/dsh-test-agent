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
const CONCURRENCY = Math.max(1, Math.min(24, Number(process.env.G207_CONCURRENCY) || 8));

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
	await copyIfExists(path.join(READONLY_G207_ROOT, 'design', PROJECT_ID), path.join(RUN_ROOT, 'design', PROJECT_ID));

	for (const mod of ALL_MODULES) {
		const srcMod = path.join(READONLY_G207_ROOT, 'artifacts', PROJECT_ID, mod.id);
		const dstMod = path.join(RUN_ROOT, 'artifacts', PROJECT_ID, mod.id);
		await fs.mkdir(dstMod, { recursive: true });
		for (const f of ['material-selection.json', 'source-scope.json', 'design-sources.json']) {
			await copyIfExists(path.join(srcMod, f), path.join(dstMod, f));
		}
		// 将各模块 material-selection.json 中用户选定的资料同步到隔离副本的 source-scope.json，确保多模块 PRD 精确绑定本模块资料
		const selPath = path.join(dstMod, 'material-selection.json');
		if (fsSync.existsSync(selPath)) {
			const selDoc = JSON.parse(await fs.readFile(selPath, 'utf8'));
			const scopeItems = (selDoc.items || []).map((item) => ({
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
				if (attempt < 3 && /429|502|503|504|timeout|未得到有效的合同草稿|rate_limit/i.test(errText)) {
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

	if (process.env.G207_REBUILD_EVIDENCE === '1' && !fsSync.existsSync(path.join(RUN_ROOT, 'evidence', PROJECT_ID, 'items.json'))) {
		console.log(`[evidence.build] 重新从原始资料解析项目级证据...`);
		const evRes = await api(ALL_MODULES[0].id, 'evidence.build');
		console.log(`[evidence.build] 完成: ${JSON.stringify(evRes.stats?.sources?.length || evRes.stats || {})}`);
	}

	try {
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

			if (resumeCasesOnly) {
				const loadedNow = await api(mod.id, 'artifacts.load');
				const contractsDocNow = fsSync.existsSync(path.join(modArtDir, 'contracts.json'))
					? JSON.parse(await fs.readFile(path.join(modArtDir, 'contracts.json'), 'utf8'))
					: { items: [] };
				allContracts = contractsDocNow.items || [];
				ctSign.approved = allContracts.filter((c) => c.status === 'approved').map((c) => c.contract_id);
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
				// 1. UI 索引
				try {
					await api(mod.id, 'ui.build');
				} catch (e) {
					console.log(`  [${mod.id}/ui.build] warn: ${e.message}`);
				}

				// 2. 事实
				if (!fsSync.existsSync(path.join(modArtDir, 'facts.json'))) {
					const r = await gen(mod.id, 'facts', { draft: false, replace: true });
					stageTimings.factsMs = r.elapsedMs;
				}

				// 3. 功能点
				if (!fsSync.existsSync(path.join(modArtDir, 'features.json'))) {
					const r = await gen(mod.id, 'features', { draft: false, replace: true });
					stageTimings.featuresMs = r.elapsedMs;
				}

				// 4. 绑定建议（必须在 states 之前，否则 ecsm.freeze 会因绑定更新要求重推状态）
				try {
					await api(mod.id, 'binding.suggest');
				} catch (e) {
					console.log(`  [${mod.id}/binding.suggest] info: ${e.message}`);
				}

				// 5. 状态机
				if (!fsSync.existsSync(path.join(modArtDir, 'states.json'))) {
					const r = await gen(mod.id, 'states', { draft: false, replace: true });
					stageTimings.statesMs = r.elapsedMs;
				}

				// 6. 合同（含自动 1 次语义回炉；若已落盘且未指定 --force 则直接复用）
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
					? await api(mod.id, 'review.humanSignoff', { kind: 'contracts', scope: 'ids', ids: ctIds, reviewer: 'g207-full-runner' })
					: { approved: [], blocked: [] };
				console.log(`  [${mod.id}/contracts] total=${allContracts.length}, approved=${ctSign.approved?.length || 0}, blocked=${ctSign.blocked?.length || 0}`);

				// 7. ECSM 冻结 & 大纲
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
					reviewer: 'g207-full-runner'
				});

				// 8. 测试点
				const ptGen = await gen(mod.id, 'points', { draft: false, replace: true, from_contracts: true });
				stageTimings.pointsMs = ptGen.elapsedMs;
				const loadedPts = (await api(mod.id, 'artifacts.load')).points?.items || [];
				const ptIds = loadedPts.map((p) => p.point_id);
				ptSign = ptIds.length
					? await api(mod.id, 'review.humanSignoff', { kind: 'points', scope: 'ids', ids: ptIds, reviewer: 'g207-full-runner' })
					: { approved: [], blocked: [] };
				reloadedPts = (await api(mod.id, 'artifacts.load')).points?.items || [];
				approvedPtIds = reloadedPts.filter((p) => p.review_status === 'approved').map((p) => p.point_id);
				console.log(`  [${mod.id}/points] total=${reloadedPts.length}, approved=${approvedPtIds.length}, blocked=${ptSign.blocked?.length || 0}`);

				// 9. 用例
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
				elapsedMs: Date.now() - modT0,
				stageTimings,
				funnel: {
					facts: factsCount,
					features: loadedFeatures.length,
					skippedFeatures,
					contractsTotal: allContracts.length,
					contractsApproved: ctSign.approved?.length || 0,
					contractsBlocked: ctSign.blocked?.length || 0,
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
					contracts: ctSign.blocked || [],
					points: ptSign.blocked || []
				},
				quality: {
					stats: qualityStats,
					hardDefectCases: qualityResults.filter((r) => !r.structural_pass).length,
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
