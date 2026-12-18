/**
 * Cockpit test agent — host side.
 *
 * The page talks to /cts/api/chat and receives SSE frames. A run first grounds
 * itself with project.summary, then loops: the model may ask for evidence, the
 * host executes the tool and feeds the result back. Every frame is appended to
 * an on-disk run log so a refresh replays the same conversation.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import http from 'node:http';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const toPosix = (p) => String(p || '').replace(/\\/g, '/');
const GEN_CONCURRENCY_CAP = Math.max(1, Math.min(128, Math.round(Number(process.env.CTS_MAX_GEN_CONCURRENCY) || 24)));
const GEN_CONCURRENCY_DEFAULT = Math.max(1, Math.min(GEN_CONCURRENCY_CAP, Math.round(Number(process.env.CTS_GEN_CONCURRENCY) || 4)));

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		t[n] = c >>> 0;
	}
	return t;
})();
const pngChunk = (type, data) => {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const tag = Buffer.from(type, 'ascii');
	let c = 0xffffffff;
	for (const b of tag) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
	for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
	return Buffer.concat([len, tag, data, crc]);
};
/** 校验即时设计 PNG 并在存在对称纯色留白（如 1024x400 内嵌 768x288）时安全裁剪对齐画板比例。 */
export function normalizeJsDesignPng(buf, expectedWidth = 0, expectedHeight = 0) {
	if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
		throw new Error('即时设计返回的不是有效 PNG 图片');
	}
	const w = buf.readUInt32BE(16);
	const h = buf.readUInt32BE(20);
	const bitDepth = buf[24];
	const colorType = buf[25];
	const interlace = buf[28];
	if (!w || !h || bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) return buf;
	const targetRatio = expectedWidth > 0 && expectedHeight > 0 ? expectedWidth / expectedHeight : 0;
	const origErr = targetRatio ? Math.abs((w / h) - targetRatio) / targetRatio : 0;
	if (targetRatio && origErr <= 0.012) return buf;
	const idatParts = [];
	let pos = 8;
	while (pos + 12 <= buf.length) {
		const len = buf.readUInt32BE(pos);
		const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
		if (pos + 12 + len > buf.length) break;
		if (type === 'IDAT') idatParts.push(buf.subarray(pos + 8, pos + 8 + len));
		pos += 12 + len;
	}
	if (!idatParts.length) return buf;
	const raw = zlib.inflateSync(Buffer.concat(idatParts));
	const bpp = colorType === 6 ? 4 : 3;
	const stride = w * bpp;
	if (raw.length < h * (stride + 1)) return buf;
	const rows = new Array(h);
	let prev = Buffer.alloc(stride);
	let idx = 0;
	for (let y = 0; y < h; y += 1) {
		const ft = raw[idx++];
		const row = Buffer.from(raw.subarray(idx, idx + stride));
		idx += stride;
		for (let i = 0; i < stride; i += 1) {
			const a = i >= bpp ? row[i - bpp] : 0;
			const b = prev[i];
			const c = i >= bpp ? prev[i - bpp] : 0;
			if (ft === 1) row[i] = (row[i] + a) & 0xff;
			else if (ft === 2) row[i] = (row[i] + b) & 0xff;
			else if (ft === 3) row[i] = (row[i] + ((a + b) >> 1)) & 0xff;
			else if (ft === 4) {
				const p = a + b - c;
				const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
				row[i] = (row[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
			}
		}
		rows[y] = row;
		prev = row;
	}
	const eqPx = (row, x, bg) => {
		const o = x * bpp;
		return row[o] === bg[0] && row[o + 1] === bg[1] && row[o + 2] === bg[2] && (bpp === 3 || row[o + 3] === bg[3]);
	};
	const bg = [rows[0][0], rows[0][1], rows[0][2], bpp === 4 ? rows[0][3] : 255];
	if (!eqPx(rows[0], w - 1, bg) || !eqPx(rows[h - 1], 0, bg) || !eqPx(rows[h - 1], w - 1, bg)) return buf;
	let minx = w, miny = h, maxx = -1, maxy = -1;
	for (let y = 0; y < h; y += 1) {
		const r = rows[y];
		for (let x = 0; x < w; x += 1) {
			if (!eqPx(r, x, bg)) {
				if (x < minx) minx = x;
				if (x > maxx) maxx = x;
				if (y < miny) miny = y;
				if (y > maxy) maxy = y;
			}
		}
	}
	if (maxx < minx || minx < 4 || miny < 4 || (w - 1 - maxx) < 4 || (h - 1 - maxy) < 4) return buf;
	const cw = maxx - minx + 1;
	const ch = maxy - miny + 1;
	if (targetRatio) {
		const cropErr = Math.abs((cw / ch) - targetRatio) / targetRatio;
		if (cropErr > 0.02 || cropErr >= origErr * 0.5) return buf;
	}
	const outStride = cw * bpp;
	const outRaw = Buffer.alloc(ch * (outStride + 1));
	for (let y = 0; y < ch; y += 1) {
		const dst = y * (outStride + 1);
		outRaw[dst] = 0;
		rows[miny + y].copy(outRaw, dst + 1, minx * bpp, (maxx + 1) * bpp);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(cw, 0);
	ihdr.writeUInt32BE(ch, 4);
	ihdr[8] = 8;
	ihdr[9] = colorType;
	return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(outRaw)), pngChunk('IEND', Buffer.alloc(0))]);
}
import { ensureDataDir, listProjects, summary, project as findProject, appendEvent, readEvents, latestRun, dataDir, sourceRoots } from './store.js';
import { build as buildEvidence, load as loadEvidence, loadAll as loadEvidenceAll, search as searchEvidence, read as readEvidence, loadDesignEvidence, formatSemanticDesignEvidence, semanticEvidenceDocument, buildDesignPageSemanticSummaries, stripDesignComponentPrefix } from './evidence.js';
import { state as designState, compile as designCompile, compileAsync, pages as designPages, search as designSearch, node as designNode, layerPages, layerChildren, layerSources, layerPagesOfFile, layerDetailLocal, layerNodeInfo, previewFile, previewNode, saveMcpDesign, copyMcpDesign, mergePreviewCache, removedDesigns, setDesignRemoved, deletePreviewCache, queryLayers } from './design.js';
import { buildIndex as buildUiIndex, state as uiState, loadIndex as loadUiIndex, query as queryUi, match as matchUi, derive as deriveUi, loadLinks as loadUiLinks, saveLinks as saveUiLinks, recordDecision as recordUiDecision, propagate as propagateUi, coverage as uiCoverage, variants as uiVariants, validateDecision as validateUiDecision, buildBoardSoMManifest } from './ui.js';
import { attachCaseFigures } from './ui-figures.js';
import { suggest as suggestBindings, loadBindings, confirm as confirmBinding, reject as rejectBinding, manual as manualBinding, stats as bindingStats, saveBindings, buildSignalIndex } from './bindings.js';
import { statePrompt, mergeStates, validate as validateState, loadStates, saveStates, evaluateStateEligibility, filterEligibleStateFeatures } from './states.js';
import { freeze as freezePackage, fork as forkPackage, list as listPackages, currentPackage, isFrozen, snapshotArtifacts, readSnapshot } from './package.js';
import { build as buildHistory, search as searchHistory, load as loadHistory } from './history.js';
import { listActivity, recordActivity } from './activity.js';
import { COPILOT_TOOL_HELP, assessToolConfirmation, parseCopilotActions, copilotPatchIds, saveCopilotSnapshot, popLatestCopilotSnapshot, loadModuleChat, saveModuleChat } from './copilot-tools.js';
import { authorRole, REVIEW_STAGES, ROLE_INSTRUCTIONS, STAGE_SKILLS } from './agent-roles.js';
import { runWorker } from './worker.js';
import { loadBundle, loadRules, makeSelection, digestFieldValid } from './tkr/registry.js';
import { deriveProfile, derivePolicy, annotateSelection } from './tkr/profile.js';
import { enterScope, isolateScope, resolveModule, currentModule, currentConfig, hasCapability, declaredSource, signalPrefixes, withModule, dutNode, defaultSurface, configTerms, coverageMode, includeSingleEntries } from './scope.js';
import { checkFacts, checkCases } from './agents.js';
import { buildOutline, buildOutlineFromBranches, branchResolvers, outlineFeatures, outlineCoverage, summarizeCoverage, deliveryCases, generatableScenario, methods, reviewChanges } from './test-design.js';
import { evaluateEvidenceExtractionState } from './obligations.js';
import { buildWorkbook, zip } from './xlsx.js';
import { listEntries, readText } from './parsers/zip.js';
import { exportDelivery } from './delivery-export.js';
import { auditChain, contractBasis, contractConflicts, editContract, contractPoints, contractDedupeKey, prepareGeneratedContract, contractObligationSetKey, markContractDedupeConflict } from './contracts.js';
import { skill, compose, enterSkillScope, listSkills, updateSkill, skillDigests } from './skills.js';
import { listDomainSkills, importDomainSkill, rollbackDomainSkill, toggleDomainSkill, validateDomainSkill, matchDomainSkills, formatDomainSkillPrompt } from './domain-skills.js';
import { acquire as acquireLock } from './lock.js';
import { loadProtocolContext as loadProjectProtocolContext } from './protocol-context.js';
import { commitWithLockGuard } from './artifact-commit.js';
import { parseXlsx, extractSignalMatrix } from './parsers/xlsx.js';
import { parsePdf } from './parsers/pdf.js';
import { parseDocx } from './parsers/docx.js';
import { PixsoMcp, savePng, isRemote, REMOTE_URL, DEFAULT_URL } from './design-mcp.js';
import { caseVisuals, caseFigurePath, missingInterfaceFigures, designEvidenceApplicable, confirmedFigures, figureBasis, auditFigureRefs } from './case-visuals.js';
import { alignObligationsWithSources } from './source-alignment.js';
import { startFlow as startPixsoOAuth, finishFlow as finishPixsoOAuth, loadToken as loadPixsoToken, recordCallback } from './oauth.js';
import { build as buildEcsm, currentVersion as currentEcsmVersion, versions as ecsmVersions, freeze as freezeEcsm, impact as ecsmImpact, frozenModel, modelIssues } from './ecsm.js';
import { derive as deriveQuestions, load as loadQuestions, save as saveQuestions, merge as mergeQuestions, planLegacyQuestions, projectQuestionView } from './questions.js';
import { startRun, recordBatch, finishRun, loadRun, listRuns, pendingPoints, pendingVariants } from './case-runs.js';
import { runWithProviderBudget } from './llm-budget.js';
import { dbcSignalFacts } from './parsers/dbc.js';
import { parseDbc, auditCases, auditQuotes, locateSignal, directionOf, suggestSignals } from './signal-audit.js';
import { auditMutationSensitivity } from './mutation-audit.js';
import { enqueueJob, listJobs, getJob, pauseJob, cancelJob, resumeJob, recoverJobs, steerJob, isJobPauseRequested, getJobSteeringNotes } from './job-runner.js';
import { caseContentDigest as caseDigest, REVIEW_FIELDS, loadReviews, recordReview, recordReviews, recordEquivalenceDecision, approvalGate, applyReviewExport, firstReviewStats, PASS, validateReceipts, loadReviewPages, saveReviewPage, reviewConfigKey, classifyApprovalBuckets } from './quality-gate.js';
import { renderAuthoritativeExpected, renderAuthoritativeSteps, renderAuthoritativeRestore } from './case-structure.js';
import { evaluateCaseQuality, QUALITY_RULE_VERSION, HARD_DBC_STATUSES } from './case-quality.js';
import { applyAuthority, applyCaseIds, attachReviewCard, buildGaps, buildRestore, normalizeCaseStructure, structureCase, enrichSignals, boundaryTargets, boundaryPrompt, buildCells, matrixPrompt, familyCoverage, digestOf, assignUnassigned, factPrompt, factTask, pointPrompt, casePrompt, caseVariant, parseJson, mergeFacts, mergePoints, checkPointQuality, mergeCases, mergeCasesDetailed, expectedPointVariants, keepPointReviews, lint, isPointCopy, load as loadArtifact, save as saveArtifact, archive as archiveArtifact, exportCases, EXPORT_TEMPLATES, CASE_COLUMN_KEYS, applyPatch, removeItem, markReview, coverage, reviewPrompt, featurePrompt, mergeFeatures, attachFeatures, decorateCases, attachPrdTaxonomy, buildClosedLoopCoveragePlan, closedLoopForBatch, evaluateClosedLoopCoverage, closedLoopSupplementPrompt, buildExhaustiveExpansionHints, resolvePointFeedbackAttribution, enrichPrepareFeedbackReadback, findCollapsedTableFacts, applyTableExpansions } from './artifacts.js';

export const name = 'cts-agent';
export const inject = ['webServer', 'connection', 'tools'];

const API = '/cts/api';
const CHAT = '/cts/api/chat';
const MAX_BODY = 8 * 1024 * 1024;
const MAX_ROUNDS = 5;
const GENERATE = '/cts/api/generate';
const REVIEW = '/cts/api/review';
const UPLOAD = '/cts/api/upload';
const OAUTH_START = '/cts/api/oauth/start';
const OAUTH_CALLBACK = '/cts/api/oauth/callback';
const OAUTH_PORT = 38123;
const FILE = '/cts/file';
const DOWNLOAD = '/cts/api/download';
const JSDESIGN_BRIDGE = '/cts/api/jsdesign/bridge';
const FACT_BATCH = 8;
const FACT_MAX_BATCHES = 90;
const POINT_BATCH = 20;
const CASE_BATCH = 4;
const MAX_BATCHES = 60;
const CASE_MAX_BATCHES = 240;

const loadStandardSpecText = async (projectDir) => {
	const rel = declaredSource('standard');
	if (!rel) return '';
	const rootDir = path.resolve(projectDir);
	const full = path.resolve(rootDir, rel);
	if (!full.startsWith(rootDir + path.sep)) return '';
	try {
		const raw = await fs.readFile(full, 'utf8');
		if (raw.includes('\u0000')) return '';
		return raw.trim().slice(0, 3500);
	} catch {
		return '';
	}
};

const SYSTEM = [
	'你是座舱测试 Agent，坐在一个测试工作台页面里，帮用户把 PRD、信号矩阵、设计稿变成测试点与用例。',
	'规则：',
	'1. 只说有据可查的话。没读到的内容不许编，明确说"资料里没有"。',
	'2. 需要资料时调用工具，不要凭印象回答。',
	'3. 回答用中文，先给结论，再给依据（引用证据编号 E-xxxx 与出处）。',
	'4. 发现资料缺口（例如信号没有定义、状态没有来源）要单独列出来。',
	'5. 排版克制：正文控制在 500 字内；不要在普通文本外面套代码块；信号名直接写，不要每个都加反引号；每条结论最多引 2 个证据编号；只有三项以上对比才用表格。'
].join('\n');

const TOOL_HELP = [
	'可用工具（需要时只输出一行 JSON，不要加解释、不要加代码块围栏）：',
	'{"tool":"evidence.search","args":{"query":"关键词","limit":8}}  → 检索证据，返回 E-xxxx 编号与片段',
	'{"tool":"evidence.read","args":{"id":"E-0001","offset":0,"limit":4000}}  → 读取某条证据正文',
	'{"tool":"signal.lookup","args":{"name":"<信号名或报文名>"}}  → 在通信/信号矩阵（DBC/Excel）或接口文档里查信号定义、方向与枚举',
	'{"tool":"design.search","args":{"query":"<控件名>","limit":10}}  → 在设计稿里按文字/控件名搜节点',
	'{"tool":"design.node","args":{"id":"pixso.x::node::123:456"}}  → 读一个设计节点的详情与子节点',
	'{"tool":"history.search","args":{"query":"<功能名>"}}  → 查历史项目里怎么定义/测过这个功能',
	'{"tool":"project.summary","args":{}}  → 项目资料清单',
	'',
	'遇到资料缺口或歧义（信号没定义、控件找不到、两处说法冲突）时，不要猜，也不要自己填。',
	'停下来输出一行：{"gate":{"question":"要问用户的一句话","options":["可选项1","可选项2"]}}',
	'用户回答后你会收到「用户回答：…」，再继续。options 可以省略（自由填写）。',
	'拿到"工具结果"后继续推理；信息够了就用中文直接回答，不要再输出 JSON。'
].join('\n');

const TOOLS = [
	{ name: 'evidence.search', description: 'Search project evidence chunks by keyword. Returns numbered hits.' },
	{ name: 'evidence.read', description: 'Read one evidence chunk by id.' },
	{ name: 'signal.lookup', description: 'Look up a CAN signal definition across the project signal matrices.' },
	{ name: 'project.summary', description: 'Project inventory: PRD / signal / design file counts.' }
];

const activityResult = Symbol('activityResult');
const ACTIVITY_ACTIONS = new Map([
	// 资料与证据
	['evidence.build', '构建证据'], ['sources.save', '保存资料配置'],
	['assets.tags.update', '更新模块资料关联'], ['assets.add', '添加资料'], ['assets.remove', '移除资料'], ['assets.adopt', '采纳资产库资料'],
	// 绑定与设计
	['binding.suggest', '推荐绑定'], ['binding.confirm', '确认绑定'], ['binding.manual', '手动绑定'], ['binding.reject', '驳回绑定'],
	['ui.build', '构建设计索引'], ['ui.links.derive', '匹配设计'], ['ui.figures', '补用例配图'],
	['design.renderAll', '批量获取设计预览'], ['design.importLibrary', '导入设计组件库'],
	// 合同 / 大纲 / 测试点 / 用例操作
	['contracts.save', '保存需求合同'], ['outline.save', '保存测试大纲'], ['outline.approve', '批准测试大纲'], ['outline.apply', '应用大纲范围'],
	['artifact.approve', '批准条目'], ['artifact.reject', '驳回条目'], ['artifact.approveBatch', '批量批准'], ['artifact.rejectBatch', '批量驳回'], ['review.humanSignoff', '人工分流签收'],
	['artifact.update', '编辑条目'], ['artifact.delete', '删除条目'], ['artifact.clear', '清空产物'], ['artifact.regenerate', '重生成条目'],
	['points.dedupe', '测试点去重'], ['points.expand', '展开测试点'], ['points.boundary', '补全边界测试点'],
	['points.transitions', '补全状态迁移测试点'], ['points.matrix', '补全组合矩阵测试点'],
	// 审查 / 修复 / 冻结 / 导出
	['agents.run', 'Agent 复核'], ['cases.reviewApply', '应用审查修订'], ['cases.reviewImport', '导入审查结果'],
	['ecsm.freeze', '冻结 ECSM 模型'], ['ecsm.repair', '修复模型缺口'], ['package.freeze', '冻结交付包'], ['package.fork', '派生交付版本'],
	['artifacts.export', '导出用例表格'], ['artifacts.exportBundle', '导出交付包'], ['outline.export', '导出测试大纲'],
	['ecsm.export', '导出 ECSM 模型'], ['package.export', '导出冻结包'],
	// 项目与模块配置
	['project.update', '更新项目配置'], ['project.autoConfig', '自动识别项目配置'],
	['module.create', '新建模块'], ['module.update', '更新模块配置'],
	['questions.build', '整理待回答问题'], ['questions.answer', '回答待决问题'], ['tkr.select', '选择测试规则']
]);
const GENERATION_LABELS = {
	facts: '提取产品事实', features: '归并功能点', states: '推导状态',
	contracts: '生成需求合同', points: '生成测试点', cases: '生成用例'
};
const moduleLockKey = (projectId) => `${projectId}__${String(currentModule() || 'default').replace(/[^a-zA-Z0-9_.-]/g, '_')}`;
const enabledProtocolSources = () => {
	if (!hasCapability('protocol')) return [];
	const dbc = declaredSource('dbc');
	if (dbc) return [dbc];
	const cfgSources = currentConfig()?.sources;
	if (cfgSources && Array.isArray(cfgSources.enabled_protocols)) return cfgSources.enabled_protocols;
	return undefined;
};

function sendJson(res, status, payload) {
	res.statusCode = status;
	res[activityResult]?.(status < 400 && payload.ok === true ? 'completed' : 'failed');
	res.setHeader('content-type', 'application/json; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	res.end(JSON.stringify(payload));
}

function inferBucket(fileName) {
	const name = String(fileName || '').toLowerCase();
	const ext = name.includes('.') ? name.split('.').pop() : '';
	if (['dbc', 'arxml', 'ldf'].includes(ext)) return 'signals';
	if (['pix', 'fig', 'sketch'].includes(ext)) return 'design';
	if (['md', 'docx', 'pdf', 'doc', 'txt'].includes(ext)) return 'prd';
	if (['xlsx', 'xls', 'csv'].includes(ext)) return /矩阵|signal|dbc|can/.test(name) ? 'signals' : 'other';
	if (['png', 'jpg', 'jpeg', 'webp'].includes(ext)) return 'design';
	return 'other';
}

async function readBody(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > MAX_BODY) return null;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString('utf8');
}

async function resolveModel(ctx, config) {
	const llm = ctx.get('llm');
	if (!llm) throw Object.assign(new Error('当前 profile 未挂载 llm 服务'), { code: 'NO_LLM' });
	const providers = llm.listProviders();
	if (!Array.isArray(providers) || providers.length === 0) {
		throw Object.assign(new Error('没有已注册的模型路由，请先在设置里配置模型'), { code: 'NO_PROVIDER' });
	}
	const wanted = typeof config?.provider === 'string' && config.provider ? config.provider : '';
	const provider = providers.find((item) => item.id === wanted) || providers[0];
	const models = await llm.listModels(provider.id);
	const wantedModel = typeof config?.model === 'string' && config.model ? config.model : '';
	const model = models.find((item) => item.id === wantedModel) || models[0];
	if (!model) throw Object.assign(new Error('该模型路由没有可用模型'), { code: 'NO_MODEL' });
	return { llm, provider: provider.id, model: model.id };
}

const message = (role, text) => ({ role, content: [{ type: 'text', text }] });

/** Models name these fields inconsistently; accept the common aliases. */
function pickArg(args, names) {
	for (const name of names) {
		const value = args?.[name];
		if (Array.isArray(value)) {
			const first = value.find((item) => typeof item === 'string' && item.trim() !== '');
			if (first) return first.trim();
			continue;
		}
		if (typeof value === 'string' && value.trim() !== '') return value.trim();
		if (typeof value === 'number') return String(value);
	}
	return '';
}

function stringify(value) {
	const text = JSON.stringify(value, null, 1);
	return text.length > 6000 ? `${text.slice(0, 6000)}\n…（已截断）` : text;
}

function chunk(list, size) {
	const out = [];
	for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
	return out;
}

/** 通用并发池：最多 concurrency 路并发执行 worker；默认按原批次顺序串行提交，unordered=true 时谁先完谁先提交。 */
async function runPool(list, concurrency, worker, { shouldStop = () => false, onResult = null, unordered = false } = {}) {
	const limit = Math.max(1, Math.min(GEN_CONCURRENCY_CAP, Number(concurrency) || 4));
	const results = new Array(list.length);
	let next = 0;
	let nextCommit = 0;
	let commitChain = Promise.resolve();
	const flushCommitted = (doneIdx) => {
		if (!onResult) return;
		if (unordered) {
			commitChain = commitChain.then(() => onResult(results[doneIdx], doneIdx));
			return;
		}
		commitChain = commitChain.then(async () => {
			while (nextCommit < list.length && results[nextCommit] !== undefined) {
				const idx = nextCommit;
				nextCommit += 1;
				await onResult(results[idx], idx);
			}
		});
	};
	const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
		while (!shouldStop()) {
			const idx = next;
			if (idx >= list.length) break;
			next += 1;
			results[idx] = await worker(list[idx], idx);
			flushCommitted(idx);
		}
	});
	await Promise.all(runners);
	await commitChain;
	return results;
}

/**
 * One model call whose text is consumed whole (generation, not conversation).
 * JSON extraction does not need deliberation, and thinking eats the token budget
 * before any text arrives, so we ask for the least reasoning the route allows.
 */
async function collect(model, prompt, maxTokens = 6000, images = []) {
	const run = async (extra) => {
		let text = '';
		for await (const part of model.llm.stream({
			provider: model.provider,
			model: model.model,
			maxTokens,
			messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, ...images] }],
			...extra
		})) {
			if (part?.type === 'text-delta' && typeof part.text === 'string') text += part.text;
			else if (part?.type === 'finish' && (part.reason?.kind === 'error' || part.reason?.kind === 'aborted')) {
				throw Object.assign(new Error(part.reason?.failure?.message || '模型调用未完成'), { code: part.reason?.failure?.code || 'LLM_FAILED' });
			}
		}
		return text;
	};
	// 全链路永久关闭思考模式：避免思考耗尽 maxTokens 预算导致 JSON 截断，并受共享 provider 并发预算与退避控制。
	return await runWithProviderBudget(model.provider || 'default', () => run({ reasoningEffort: 'off' }), {
		maxConcurrent: Number(process.env.CTS_PROVIDER_MAX_CONCURRENT) || 4,
	});
}

/**
 * One writer per run. Concurrent fs.appendFile calls interleave bytes and corrupt
 * the log (the page then replays scrambled text), so writes are queued and token
 * deltas are batched.
 */
function createLog(config, projectId, runId) {
	let queue = Promise.resolve();
	let buffer = '';
	const write = (event) => {
		const record = { ...event, at: new Date().toISOString() };
		queue = queue.then(() => appendEvent(config, projectId, runId, record)).catch(() => {});
		return queue;
	};
	const pushText = (text) => {
		buffer += text;
		if (buffer.length >= 600) {
			const chunk = buffer;
			buffer = '';
			write({ type: 'text.delta', text: chunk });
		}
	};
	const flush = () => {
		if (buffer !== '') {
			const chunk = buffer;
			buffer = '';
			write({ type: 'text.delta', text: chunk });
		}
		return queue;
	};
	return { write, pushText, flush };
}

export function apply(ctx, config) {
	const root = dataDir(config);
	const pixsoMcpFile = path.join(root, 'pixso-mcp.json');
	const readPixsoMcpSetting = () => {
		try {
			const saved = JSON.parse(fsSync.readFileSync(pixsoMcpFile, 'utf8'));
			const customUrl = typeof saved?.url === 'string' ? saved.url.trim() : '';
			if (customUrl) return { url: customUrl, source: 'ui' };
		} catch {}
		const configured = typeof config?.pixsoMcpUrl === 'string' ? config.pixsoMcpUrl.trim() : '';
		if (configured) return { url: configured, source: 'config' };
		return { url: DEFAULT_URL, source: 'default' };
	};
	const configuredPixsoMcpUrl = () => readPixsoMcpSetting().url;
	const activityFor = (project, action, role, artifact, run = crypto.randomUUID(), module = currentModule()) => {
		return (stage, detail = '') => {
			try {
				recordActivity(root, { project, module, action, stage, detail, run, role, artifact });
			} catch (error) {
				console.warn('cts-agent: 无法写入动作记录', error.code || 'WRITE_FAILED');
			}
		};
	};
	const trackStream = (record, event, data) => {
		if (event === 'run.start') record('started');
		else if (event === 'phase') record('progress', data.label);
		else if (event === 'error') record('failed', data.code);
		else if (event === 'batch.failed' || event === 'review.pageFailed') {
			record('progress', data.batch ? `第 ${data.batch} 批失败` : `第 ${data.page} 页失败`);
		} else if (event === 'run.end' && data.published !== false) {
			const detail = Number.isInteger(data.count) ? `${data.count} 条`
				: Number.isInteger(data.reviewed) ? `已审查 ${data.reviewed} 条` : '';
			record(data.failed_ids?.length || data.stopped ? 'partial' : 'completed', detail);
		}
	};
	let defaults = null;
	const previewJobs = new Map();
	const POOL_DESIGN_KEY = '__pool__';
	const poolDesignDir = () => path.join(root, 'design', POOL_DESIGN_KEY);
	const mirrorPreview = (projectId, projectDir, source, file) => {
		if (projectId === POOL_DESIGN_KEY || !source.store) return;
		const pooled = layerSources(root, POOL_DESIGN_KEY).some((entry) =>
			entry.id === source.id && entry.revision === source.revision && entry.store);
		if (pooled) mergePreviewCache(projectDir, poolDesignDir(), source.revision, path.basename(file));
	};
	const resolveDesignTarget = async (project) => (!project || project === POOL_DESIGN_KEY)
		? { isPool: true, targetKey: POOL_DESIGN_KEY, info: { id: POOL_DESIGN_KEY, dir: poolDesignDir(), readonly: false } }
		: { isPool: false, targetKey: project, info: await findProject(config, project) };
	const localPixso = () => {
		const url = configuredPixsoMcpUrl();
		return new PixsoMcp(isRemote(url) ? DEFAULT_URL : url, 45000);
	};
	const pixName = (name) => String(name || '').normalize('NFC').trim().replace(/\.pix$/i, '').toLowerCase();
	const activeDocument = async (client) => {
		const result = await client.callTool('eval_script', {
			script: 'return { name: pixso.root.name, fileKey: pixso.fileKey || "", pages: pixso.root.children.map(page => page.id) };'
		});
		const text = result?.content?.find((entry) => entry.type === 'text')?.text;
		if (!text || result?.isError) {
			throw new Error(text || '本地 Pixso MCP 未返回当前设计稿信息（请确认 Pixso 桌面端已打开设计稿并支持 eval_script）');
		}
		return JSON.parse(text);
	};
	const inspectMcpDocument = async (client) => {
		try {
			const result = await client.callTool('eval_script', {
				script: `return {
					name: pixso.root?.name || "",
					fileKey: pixso.fileKey || "",
					currentPageId: pixso.currentPage?.id || "",
					pages: (pixso.root?.children || []).map(page => ({
						id: page.id,
						name: page.name || page.id,
						framesCount: (page.children || []).filter(n => n.visible !== false).length,
						frames: (page.children || []).filter(n => n.visible !== false).slice(0, 8).map(n => ({
							id: n.id, name: n.name || n.id, type: n.type || ""
						}))
					}))
				};`
			});
			const text = result.content?.find((entry) => entry.type === 'text')?.text;
			if (text) {
				const parsed = JSON.parse(text);
				if (parsed && parsed.name && Array.isArray(parsed.pages) && parsed.pages.length > 0) {
					return {
						name: parsed.name,
						fileKey: parsed.fileKey || '',
						currentPageId: parsed.currentPageId || '',
						pages: parsed.pages.map((page) => typeof page === 'string'
							? { id: page, name: page, framesCount: 0, frames: [] }
							: { id: page.id, name: page.name || page.id, framesCount: Number(page.framesCount) || 0, frames: Array.isArray(page.frames) ? page.frames : [] })
					};
				}
			}
		} catch {
			try {
				const top = await client.callTool('get_top_level_frames', { type: 'page' });
				const text = top.content?.find((entry) => entry.type === 'text')?.text;
				const parsed = text ? JSON.parse(text) : null;
				const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.pages) ? parsed.pages : Array.isArray(parsed?.frames) ? parsed.frames : [];
				if (list.length > 0) {
					return {
						name: parsed?.name || 'Pixso 当前设计稿',
						fileKey: parsed?.fileKey || '',
						currentPageId: '',
						pages: list.map((p) => ({ id: String(p.id || p.guid || ''), name: String(p.name || p.id || ''), framesCount: 0, frames: [] })).filter((p) => p.id)
					};
				}
			} catch {
				// Neither worked -> no open design document or unsupported method
			}
		}
		return null;
	};
	const sameDocument = (doc, source, pages) => pixName(doc.name) === pixName(source.name) &&
		(!source.fileKey || doc.fileKey === source.fileKey) &&
		doc.pages.length > 0 && pages.length > 0 && pages.every((page) => doc.pages.includes(page.id));

	async function readMcpPage(client, document, pageId) {
		const nodes = [];
		const size = 500;
		let pageName;
		let total;
		do {
			const result = await client.callTool('eval_script', { script: `
				const page = pixso.getNodeById(${JSON.stringify(pageId)});
				if (!page || page.type !== "PAGE") return null;
				const all = page.findAll();
				return { name: pixso.root.name, fileKey: pixso.fileKey || "", pageName: page.name, total: all.length,
					nodes: all.slice(${nodes.length}, ${nodes.length + size}).map(node => ({
						id: node.id, parent: node.parent.id, type: node.type, name: node.name,
						visible: node.visible !== false, box: node.absoluteBoundingBox || null,
						componentKey: node.componentKey || "", componentProperties: node.componentProperties || null,
						text: node.type === "TEXT" ? node.characters.slice(0, 4000) : ""
					})) };
			` });
			const text = result?.content?.find((entry) => entry.type === 'text')?.text;
			if (!text || result?.isError) throw new Error(text || 'Pixso 读取页面图层失败');
			const chunk = JSON.parse(text);
			if (!chunk || chunk.name !== document.name || chunk.fileKey !== (document.fileKey || '')) {
				throw new Error('Pixso 当前设计稿已切换，请重新导入');
			}
			if ((total !== undefined && total !== chunk.total) || chunk.nodes.length !== Math.min(size, chunk.total - nodes.length)) {
				throw new Error('Pixso 页面读取期间发生变化，请重新导入');
			}
			total = chunk.total;
			pageName = chunk.pageName;
			nodes.push(...chunk.nodes);
		} while (nodes.length < total);
		return { id: pageId, name: pageName, nodes };
	}
	const caseImageBlocks = async (model, projectId, visualsByPoint) => {
		const attachments = ctx.get('attachments');
		if (!attachments || !model.llm.resolveModelInfo) return [];
		const info = await model.llm.resolveModelInfo(model.provider, model.model).catch(() => null);
		if (!info?.inputModalities?.includes('image')) return [];
		const entries = Object.entries(visualsByPoint);
		const figures = [0, 1].flatMap((position) => entries.flatMap(([id, list]) =>
			list[position] ? [{ id, figure: list[position] }] : []));
		const inputs = await Promise.all(figures.map(async ({ figure }) => ({
			data: await fs.readFile(caseFigurePath(root, projectId, figure)), mediaType: 'image/png'
		})));
		if (!inputs.length) return [];
		const refs = await attachments.saveImages(inputs);
		return figures.flatMap(({ id, figure }, index) => [
			{ type: 'text', text: `${id} · ${figure.role} · ${figure.name}` },
			{ type: 'image', attachment: refs[index] }
		]);
	};
	const collectCase = async (model, projectId, prompt, visuals, onFallback = () => {}, maxTokens = 12000) => {
		const images = await caseImageBlocks(model, projectId, visuals).catch((error) => { onFallback(error); return []; });
		return collect(model, prompt, maxTokens, images).catch((error) => {
			if (!images.length) throw error;
			onFallback(error);
			return collect(model, prompt, maxTokens);
		});
	};

	async function cachePreview(client, projectId, projectDir, source, id, checkDocument, bounds) {
		const { file, cached } = previewFile(projectDir, source, id);
		if (cached) return file;
		const shot = await client.screenshot(id, { scale: 1, width: bounds?.width, height: bounds?.height });
		await checkDocument();
		if (shot.buffer.length < 24 || shot.buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
			throw new Error('Pixso 未返回有效 PNG');
		}
		await fs.mkdir(path.dirname(file), { recursive: true });
		const temp = file + '.' + crypto.randomUUID() + '.tmp';
		try {
			await fs.writeFile(temp, shot.buffer);
			if (removedDesigns(root, projectId).has(source.id)) throw new Error('设计稿已删除');
			fsSync.renameSync(temp, file);
		} finally {
			await fs.unlink(temp).catch(() => {});
		}
		mirrorPreview(projectId, projectDir, source, file);
		return file;
	}

	const rememberDesignSource = async (info, projectId, moduleId, source) => {
		if (!source?.id) return null;
		const designDoc = await withModule(moduleId, () => loadArtifact(root, projectId, 'design-sources'));
		const items = [...(designDoc.items || [])];
		const entry = { source_id: source.id, version: source.revision || '', name: source.name || '', kind: 'pixso-mcp',
			provider: source.provider || (String(source.fileKey || '').startsWith('jsd:') ? 'jsdesign' : 'pixso'),
			imported_at: new Date().toISOString() };
		const index = items.findIndex((item) => item.source_id === source.id);
		if (index >= 0) items[index] = entry; else items.push(entry);
		await withModule(moduleId, () => saveArtifact(root, projectId, 'design-sources', { ...designDoc, items }));
		const scopeDoc = await withModule(moduleId, () => loadArtifact(root, projectId, 'source-scope'));
		const scopePath = `design/${source.id}`;
		const scopeItems = [...(scopeDoc.items || [])];
		const scopeEntry = { path: scopePath, role: 'design', source_id: source.id, source_version: source.revision || '' };
		const scopeIndex = scopeItems.findIndex((item) => item.path === scopePath);
		if (scopeIndex >= 0) scopeItems[scopeIndex] = { ...scopeItems[scopeIndex], ...scopeEntry };
		else scopeItems.push(scopeEntry);
		await withModule(moduleId, () => saveArtifact(root, projectId, 'source-scope', { ...scopeDoc,
			meta: { ...(scopeDoc.meta || {}), mode: scopeDoc.mode === 'selected' ? 'selected' : 'all' }, items: scopeItems }));
		return { ...entry, path: scopePath };
	};

	function startPreviews(info, projectId, filename = '', importCurrent = false, moduleId = currentModule(), selectedPages = null) {
		const isPool = projectId === POOL_DESIGN_KEY;
		const current = previewJobs.get(projectId);
		if (current?.running) return current;
		const job = { id: crypto.randomUUID(), running: true, phase: importCurrent ? 'connect' : 'compile', total: 0, done: 0, failed: 0, source: '', compiled: false, module: moduleId, scope: isPool ? 'pool' : 'project' };
		previewJobs.set(projectId, job);
		const record = isPool ? () => {} : activityFor(projectId, importCurrent ? '导入 Pixso 设计稿' : '缓存 Pixso 截图', '', 'design', job.id, moduleId);
		record('started');
		void (async () => {
			try {
				let sources = layerSources(root, projectId);
				if (!importCurrent && (filename || !sources.some((source) => source.store))) {
					const compilation = await compileAsync(info.dir, projectId, root);
					job.compiled = true;
					job.indexChanged = !compilation.reused;
					if (filename) {
						const uploaded = layerSources(root, projectId, true).filter((source) => pixName(source.name) === pixName(filename));
						if (uploaded.length === 1) setDesignRemoved(root, projectId, uploaded[0], false);
					}
					sources = layerSources(root, projectId);
				}
				job.phase = 'connect';
				const client = localPixso();
				let document;
				try {
					await client.connect();
					document = await activeDocument(client);
				} catch (error) {
					throw new Error(`请打开 Pixso 客户端和对应设计稿，并启用本地 MCP 后重试（${error.message}）`);
				}
				let importedId;
				if (importCurrent) {
					if (!document.name || !document.pages.length) throw new Error('Pixso 当前设计稿没有可导入的页面');
					const targetPageIds = Array.isArray(selectedPages) && selectedPages.length
						? document.pages.filter((id) => selectedPages.includes(id))
						: document.pages;
					if (Array.isArray(selectedPages) && selectedPages.length && !targetPageIds.length) {
						throw new Error('所选原型页面不在当前打开的设计稿中，请刷新后重试');
					}
					job.phase = 'import';
					job.source = document.name;
					job.pagesDone = 0;
					job.pagesTotal = targetPageIds.length;
					const pageTrees = [];
					for (const pageId of targetPageIds) {
						pageTrees.push(await readMcpPage(client, document, pageId));
						job.pagesDone++;
					}
					if (!pageTrees.some((page) => page.nodes.length)) {
						throw new Error(`Pixso 设计稿「${document.name}」没有图层。请打开包含设计内容的文档后重试。`);
					}
					const latest = await activeDocument(client);
					if (JSON.stringify(latest) !== JSON.stringify(document)) throw new Error('Pixso 当前设计稿已变化，请重新导入');
					if (isPool) {
						importedId = saveMcpDesign(root, POOL_DESIGN_KEY, document, pageTrees);
						job.compiled = true;
						job.indexChanged = true;
						sources = layerSources(root, POOL_DESIGN_KEY);
						const importedSource = sources.find((source) => source.id === importedId);
						if (!importedSource) throw new Error('设计稿索引未发布');
						job.designSource = { source_id: importedSource.id, version: importedSource.revision, name: importedSource.name, scope: 'pool' };
					} else {
						const uploads = layerSources(root, projectId, true).filter((source) => !source.store &&
							sameDocument(document, source, layerPagesOfFile(source.db, source.id)));
						const release = await acquireLock(root, projectId);
						try {
							assertWritable(projectId);
							importedId = saveMcpDesign(root, projectId, document, pageTrees, uploads.length === 1 ? uploads[0] : undefined);
							setDesignRemoved(root, projectId, { id: importedId }, false);
							job.compiled = true;
							job.indexChanged = true;
							sources = layerSources(root, projectId);
							const importedSource = sources.find((source) => source.id === importedId);
							if (!importedSource) throw new Error('设计稿索引未发布');
							await buildEvidence(config, info, root, { designSource: importedSource.id });
							await rememberDesignSource(info, projectId, moduleId, importedSource);
							job.designSource = { source_id: importedSource.id, version: importedSource.revision, name: importedSource.name, module: moduleId };
							job.evidenceBuilt = true;
						} finally {
							await release();
						}
					}
				} else if (!filename) {
					sources = (await moduleLayerSources({ project: projectId, module: moduleId })).filter((source) => !source.historical);
				}
				let matches = sources.filter((source) => importedId ? source.id === importedId : !filename || pixName(source.name) === pixName(filename))
					.map((source) => ({ source, pages: layerPagesOfFile(source.db, source.id) }))
					.filter(({ source, pages }) => sameDocument(document, source, pages));
				if (matches.length > 1) {
					const preferred = matches.filter(({ source }) => filename ? !source.store : source.fileKey && source.fileKey === document.fileKey);
					if (preferred.length) matches = preferred;
				}
				if (matches.length !== 1) throw new Error(`请在 Pixso 打开${filename || '待缓存的项目设计稿'}后重试（当前打开：${document.name || '未知'}）`);
				const [{ source, pages }] = matches;
				job.source = source.name;
				const activePageSet = importCurrent && Array.isArray(selectedPages) && selectedPages.length
					? new Set(selectedPages)
					: new Set(document.pages);
				const layers = pages.filter((page) => activePageSet.has(page.id))
					.flatMap((page) => layerChildren(root, projectId, page.id, source.id))
					.filter((node) => node.visible && node.width > 0 && node.height > 0);
				const checkDocument = async () => {
					if (!sameDocument(await activeDocument(client), source, pages)) {
						throw Object.assign(new Error(`Pixso 已切换设计稿，请重新打开 ${source.name} 后重试`), { code: 'PIXSO_SWITCHED' });
					}
				};
				job.phase = 'render';
				job.total = layers.length;
				record('progress', `${source.name} · ${job.total} 张截图`);
				for (const layer of layers) {
					job.layer = layer.name || layer.id;
					try {
						await cachePreview(client, projectId, info.dir, source, layer.id, checkDocument, layer);
						job.done++;
					} catch (error) {
						job.failed++;
						job.lastFailure = `${layer.name || layer.id}（${layer.id}） ${error.message}`;
						if (error.code === 'PIXSO_SWITCHED') throw error;
						await checkDocument();
					}
				}
				job.phase = 'complete';
			} catch (error) {
				job.phase = 'error';
				job.error = error.code === 'ETIMEDOUT' ? '解析超时，请确认设计稿可正常打开后重试' : error.message;
			} finally {
				job.running = false;
				record(job.error ? 'failed' : job.failed ? 'partial' : 'completed', job.error || `${job.source} · 截图 ${job.done}/${job.total}，失败 ${job.failed}`);
			}
		})();
		return job;
	}

	// 内部零冗余复用适配器：将现有 handle / runGenerate / runReview 直接封装给 Copilot 工具调用
	const makeInternalReq = (payload, baseHeaders = {}) => {
		const raw = Buffer.from(JSON.stringify(payload), 'utf8');
		return {
			method: 'POST',
			url: '/cts/api',
			headers: { ...baseHeaders, 'content-type': 'application/json' },
			once() {},
			on() {},
			async *[Symbol.asyncIterator]() { yield raw; }
		};
	};
	const callInternalApi = async (payload, baseHeaders = {}) => {
		let status = 200;
		let chunks = '';
		const res = {
			statusCode: 200,
			destroyed: false,
			writableEnded: false,
			setHeader() {},
			once() {},
			on() {},
			write(chunk) { chunks += String(chunk || ''); return true; },
			end(chunk) {
				if (chunk) chunks += String(chunk);
				status = this.statusCode;
				this.writableEnded = true;
			}
		};
		await isolateScope(() => handle(makeInternalReq(payload, baseHeaders), res));
		let parsed = {};
		try { parsed = JSON.parse(chunks || '{}'); } catch { parsed = { ok: false, error: chunks || `HTTP ${status}` }; }
		if (status >= 400 || parsed.ok === false) throw new Error(parsed.error || `内部调用失败 (${status})`);
		return parsed.state ?? parsed;
	};
	const callInternalStream = async (streamHandler, payload, baseHeaders = {}, onEvent = null) => {
		let buf = '';
		const events = [];
		const flushFrames = () => {
			let sep;
			while ((sep = buf.indexOf('\n\n')) >= 0) {
				const raw = buf.slice(0, sep);
				buf = buf.slice(sep + 2);
				let ev = 'message';
				const lines = [];
				for (const line of raw.split('\n')) {
					if (line.startsWith('event:')) ev = line.slice(6).trim();
					else if (line.startsWith('data:')) lines.push(line.slice(5).trim());
				}
				if (!lines.length) continue;
				let data;
				try { data = JSON.parse(lines.join('\n')); } catch { data = lines.join('\n'); }
				events.push({ event: ev, data });
				if (onEvent) onEvent(ev, data);
			}
		};
		const res = {
			statusCode: 200,
			destroyed: false,
			writableEnded: false,
			setHeader() {},
			once() {},
			on() {},
			write(chunk) {
				buf += String(chunk || '');
				flushFrames();
				return true;
			},
			end(chunk) {
				if (chunk) buf += String(chunk);
				flushFrames();
				this.writableEnded = true;
			}
		};
		await isolateScope(() => streamHandler(makeInternalReq(payload, baseHeaders), res));
		const errEv = events.find((e) => e.event === 'error');
		if (res.statusCode >= 400) throw new Error(`后台调用失败（HTTP ${res.statusCode}）`);
		if (errEv) throw new Error(errEv.data?.message || '流式任务执行失败');
		return events;
	};

	const backupKindsForUndo = async (projectId, moduleId, label, kinds) => {
		const files = {};
		for (const kind of kinds) {
			files[kind] = await withModule(moduleId, () => loadArtifact(root, projectId, kind));
		}
		return saveCopilotSnapshot(root, projectId, moduleId, { label, kinds, files });
	};

	const restoreLatestUndo = async (projectId, moduleId) => {
		const snap = await popLatestCopilotSnapshot(root, projectId, moduleId);
		if (!snap) return null;
		for (const [kind, doc] of Object.entries(snap.files || {})) {
			if (doc && typeof doc === 'object') {
				await withModule(moduleId, () => saveArtifact(root, projectId, kind, doc));
			}
		}
		return { snapshot_id: snap.id, label: snap.label, at: snap.at, kinds: snap.kinds };
	};

	async function runTool(context) {
		const { projectId, moduleId = currentModule(), name, args = {}, headers = {}, onProgress = null } = context;
		const withMod = { project: projectId, ...(moduleId ? { module: moduleId } : {}) };
		if (name === 'project.summary') return summary(config, args.project || projectId);
		if (name === 'workbench.inspect') {
			const [wb, loaded, evIdx] = await Promise.all([
				callInternalApi({ ...withMod, action: 'workbench.state' }, headers).catch(() => null),
				callInternalApi({ ...withMod, action: 'artifacts.load' }, headers).catch(() => null),
				callInternalApi({ ...withMod, action: 'evidence.index' }, headers).catch(() => null)
			]);
			const cases = loaded?.cases?.items || [];
			const revItems = loaded?.review?.items || [];
			const byConclusion = {};
			const byCode = {};
			for (const r of revItems) {
				const c = r.conclusion || '未知';
				byConclusion[c] = (byConclusion[c] || 0) + 1;
				for (const f of (r.findings || [])) {
					const code = f.code || 'OTHER';
					byCode[code] = (byCode[code] || 0) + 1;
				}
			}
			const topCodes = Object.entries(byCode).sort((a, b) => b[1] - a[1]).slice(0, 8);
			return {
				module: moduleId,
				phase: wb?.phase || '',
				next_action: wb?.next || null,
				blockers: (wb?.blockers || []).slice(0, 8),
				counts: {
					evidence: evIdx?.index?.items?.length || 0,
					facts: loaded?.facts?.items?.length || 0,
					features: loaded?.features?.items?.length || 0,
					states: loaded?.states?.items?.length || 0,
					points: loaded?.points?.items?.length || 0,
					points_approved: (loaded?.points?.items || []).filter((p) => p.review_status === 'approved').length,
					cases: cases.length,
					cases_approved: cases.filter((c) => c.review_status === 'approved').length
				},
				review: { total_reviewed: revItems.length, by_conclusion: byConclusion, top_finding_codes: topCodes },
				triage: loaded?.triage ? {
					contracts: loaded.triage.contracts?.counts || null,
					points: loaded.triage.points?.counts || null,
					cases: loaded.triage.cases?.counts || null
				} : null
			};
		}
		if (name === 'artifact.query') {
			const kind = ['facts', 'features', 'points', 'cases', 'questions'].includes(args.kind) ? args.kind : 'cases';
			const limit = Math.min(30, Math.max(1, Number(args.limit) || 15));
			const loaded = await callInternalApi({ ...withMod, action: 'artifacts.load' }, headers);
			let listItems = kind === 'questions'
				? ((await callInternalApi({ ...withMod, action: 'questions.list' }, headers))?.document?.items || [])
				: (loaded?.[kind]?.items || []);
			const reviewById = new Map((loaded?.review?.items || []).map((r) => [r.case_id || r.object_id, r]));
			if (Array.isArray(args.ids) && args.ids.length > 0) {
				const idSet = new Set(args.ids.map(String));
				listItems = listItems.filter((it) => idSet.has(it.case_id || it.point_id || it.fact_id || it.feature_id || it.id));
			}
			if (args.query) {
				const q = String(args.query).toLowerCase();
				listItems = listItems.filter((it) => JSON.stringify(it).toLowerCase().includes(q));
			}
			if (args.status) {
				const st = String(args.status);
				listItems = listItems.filter((it) => {
					const id = it.case_id || it.point_id || it.id;
					const rev = reviewById.get(id);
					return it.review_status === st || it.status === st || rev?.conclusion === st;
				});
			}
			if (args.code && kind === 'cases') {
				const code = String(args.code);
				listItems = listItems.filter((it) => (reviewById.get(it.case_id)?.findings || []).some((f) => f.code === code));
			}
			const compact = listItems.slice(0, limit).map((it) => {
				if (kind === 'cases') {
					const rev = reviewById.get(it.case_id);
					return {
						case_id: it.case_id, point_id: it.point_id, title: it.title, priority: it.priority,
						review_status: it.review_status, conclusion: rev?.conclusion || '',
						findings: (rev?.findings || []).slice(0, 4).map((f) => ({ code: f.code, field: f.field, message: String(f.message || '').slice(0, 120) })),
						precondition: String(it.precondition || '').slice(0, 160),
						steps: (it.steps || []).slice(0, 6),
						expected: String(it.expected || '').slice(0, 260)
					};
				}
				if (kind === 'points') {
					return {
						point_id: it.point_id, requirement: it.requirement, condition: it.condition,
						action: it.action, expected: String(it.expected || '').slice(0, 200),
						priority: it.priority, review_status: it.review_status
					};
				}
				return it;
			});
			return { kind, matched_total: listItems.length, returned: compact.length, items: compact };
		}
		if (name === 'impact.analyze') {
			const targetPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
			const impact = await callInternalApi({ ...withMod, action: 'impact.sourceChanges', path: targetPath }, headers).catch((err) => ({ error: err.message }));
			if (targetPath) return impact;
			const coverage = await callInternalApi({ ...withMod, action: 'coverage.diff' }, headers).catch(() => null);
			return { source_changes: impact, coverage_gaps: coverage };
		}
		if (name === 'materials.configure') {
			const paths = Array.isArray(args.paths) ? args.paths.filter((p) => typeof p === 'string' && p.trim()) : [];
			for (const rel of paths) {
				await callInternalApi({ ...withMod, action: 'assets.tags.update', path: rel, add: true }, headers);
			}
			const info = await findProject(config, projectId);
			const nextQuality = { ...(info?.quality || {}) };
			if (args.coverage_mode === 'exhaustive' || args.coverage_mode === 'standard') {
				nextQuality.coverage_mode = args.coverage_mode;
				nextQuality.include_single_entries = args.coverage_mode === 'exhaustive';
			}
			const prd = paths.find((p) => p.startsWith('prd/'));
			const sig = paths.find((p) => p.startsWith('signals/'));
			if (prd || sig) {
				nextQuality.sources = { ...(nextQuality.sources || {}), ...(prd ? { prd } : {}), ...(sig ? { dbc: sig } : {}) };
			}
			if (args.coverage_mode || prd || sig) {
				await callInternalApi({ ...withMod, action: 'project.update', quality: nextQuality }, headers);
			}
			return { _mutated: true, tagged_paths: paths, coverage_mode: nextQuality.coverage_mode || 'standard' };
		}
		if (name === 'evidence.build_and_bind') {
			onProgress?.('正在构建证据索引…');
			const ev = await callInternalApi({ ...withMod, action: 'evidence.build' }, headers);
			onProgress?.('正在自动推荐信号与 UI 绑定…');
			const bd = await callInternalApi({ ...withMod, action: 'binding.suggest' }, headers).catch(() => null);
			const idx = await callInternalApi({ ...withMod, action: 'evidence.index' }, headers).catch(() => null);
			return {
				_mutated: true,
				evidence_items: idx?.index?.items?.length || ev?.stats?.items || 0,
				bindings_total: bd?.document?.items?.length || 0
			};
		}
		if (name === 'artifact.patch') {
			const release = await acquireLock(root, moduleLockKey(projectId));
			try {
				const kind = args.kind === 'points' ? 'points' : 'cases';
				const op = ['add', 'update', 'delete'].includes(args.op) ? args.op : 'update';
				const patchItems = Array.isArray(args.items) ? args.items : [];
				if (patchItems.length === 0) throw new Error('artifact.patch 缺少 items');
				assertWritable(projectId);
				const doc = await withModule(moduleId, () => loadArtifact(root, projectId, kind));
				if ((doc.version || 0) !== context.patchVersion) throw new Error('制品版本已经变化，请重新确认');
				const idKey = kind === 'points' ? 'point_id' : 'case_id';
				const prefix = kind === 'points' ? 'T-' : 'C-';
				const changed = [];
				if (op !== 'add' && copilotPatchIds(args).some((id) => !doc.items.some((item) => item[idKey] === id))) {
					throw new Error('有指定条目不存在，请刷新编号后重试');
				}
				if (op === 'update') {
					for (const entry of patchItems) {
						const targetId = String(entry.id || entry[idKey] || '');
						const patch = entry.patch && typeof entry.patch === 'object' ? entry.patch : entry;
						applyPatch(doc, targetId, patch, kind);
						changed.push(targetId);
					}
				} else if (op === 'delete') {
					const delSet = new Set(patchItems.map((e) => String(e.id || e[idKey] || e)));
					const before = doc.items.length;
					doc.items = doc.items.filter((x) => !delSet.has(x[idKey]));
					changed.push(...[...delSet].slice(0, before - doc.items.length));
				} else if (op === 'add') {
					const maxNum = (doc.items || []).reduce((m, x) => {
						const hit = /(\d+)$/.exec(String(x[idKey] || ''));
						return hit ? Math.max(m, Number(hit[1])) : m;
					}, 0);
					let seq = maxNum;
					for (const entry of patchItems) {
						const patch = entry.patch && typeof entry.patch === 'object' ? entry.patch : entry;
						seq += 1;
						const newId = `${prefix}${String(seq).padStart(4, '0')}`;
						doc.items.push(kind === 'points'
							? { point_id: newId, requirement: '', condition: '', action: '', expected: '', type: '功能', priority: 'P1', fact_refs: [] }
							: { case_id: newId, point_id: typeof patch.point_id === 'string' ? patch.point_id : '', title: '', precondition: '', steps: [], expected: '', priority: 'P1' });
						applyPatch(doc, newId, patch, kind).review_status = '草稿';
						changed.push(newId);
					}
				}
				const undo = await backupKindsForUndo(projectId, moduleId, `${op === 'add' ? '新增' : op === 'delete' ? '删除' : '修改'} ${changed.length} 条 ${kind}`, [kind]);
				const { items: _i, version: _v, updatedAt: _u, digest: _d, ...meta } = doc;
				await withModule(moduleId, () => saveArtifact(root, projectId, kind, { version: _v, items: doc.items, meta }));
				return { _mutated: true, _undo: undo, kind, op, changed_count: changed.length, changed_ids: changed };
			} finally {
				await release();
			}
		}
		if (name === 'artifact.batch_status') {
			const kind = ['cases', 'contracts'].includes(args.kind) ? args.kind : 'points';
			const signoffScopes = new Set(['green_only', 'green_and_p0_passed', 'feature_group', 'inherit_outline']);
			const useSignoff = args.action !== 'reject' && (kind === 'cases' || kind === 'contracts' || signoffScopes.has(String(args.scope || '')));
			const undo = await backupKindsForUndo(projectId, moduleId, `批量${args.action === 'reject' ? '驳回' : '签收批准'} ${kind}`, [kind]);
			if (useSignoff) {
				const res = await callInternalApi({
					...withMod,
					action: 'review.humanSignoff',
					kind,
					scope: signoffScopes.has(String(args.scope || '')) ? String(args.scope) : (Array.isArray(args.ids) && args.ids.length ? 'ids' : 'green_only'),
					ids: Array.isArray(args.ids) ? args.ids : undefined,
					feature_id: args.feature_id || undefined,
					reviewer: args.reviewer || '测试工程师',
					comment: args.comment || ''
				}, headers);
				return { _mutated: (res.approved?.length || 0) > 0, _undo: (res.approved?.length || 0) > 0 ? undo : null, approved: res.approved?.length || 0, blocked: res.blocked?.length || 0, reviewer: res.reviewer };
			}
			const act = args.action === 'reject' ? 'artifact.rejectBatch' : 'artifact.approveBatch';
			const res = await callInternalApi({
				...withMod, action: act, kind,
				scope: args.scope || (Array.isArray(args.ids) && args.ids.length ? 'selected' : 'all_pending'),
				ids: Array.isArray(args.ids) ? args.ids : undefined
			}, headers);
			return { _mutated: true, _undo: undo, approved: res.approved?.length || 0, blocked: res.blocked?.length || 0, rejected: res.rejected?.length || 0 };
		}
		if (name === 'review.batch_repair') {
			const [loaded, revReport] = await Promise.all([
				callInternalApi({ ...withMod, action: 'artifacts.load' }, headers),
				callInternalApi({ ...withMod, action: 'agent.review.view', stage: 'cases' }, headers).catch(() => null)
			]);
			const casesList = loaded?.cases?.items || [];
			const caseById = new Map(casesList.map((c) => [c.case_id, c]));
			const revItems = revReport?.items?.length ? revReport.items : (loaded?.review?.items || []);
			const limit = Math.min(20, Math.max(1, Number(args.limit) || 5));
			let targetIds = Array.isArray(args.case_ids) && args.case_ids.length
				? args.case_ids.map(String)
				: revItems
					.filter((r) => r.conclusion === '待修改' && (r.findings || []).length > 0 && (!args.code || (r.findings || []).some((f) => f.code === args.code)))
					.map((r) => r.case_id || r.object_id);
			targetIds = [...new Set(targetIds.filter((id) => caseById.has(id)))].slice(0, limit);
			if (targetIds.length === 0) return { repaired_count: 0, repaired_ids: [], failed: [], note: '没有匹配到待修改的审查用例' };
			const targetPointIds = [...new Set(targetIds.map((id) => caseById.get(id)?.point_id).filter(Boolean))];
			const undo = await backupKindsForUndo(projectId, moduleId, `批量修复 ${targetIds.length} 条打回用例`, ['cases']);
			const fastTrack = loaded?.points?.source_kind === 'facts' && !loaded?.points?.source_ecsm_digest;
			onProgress?.(`正在批量定向返修 ${targetIds.length} 条打回用例…`);
			const genEvents = await callInternalStream(runGenerate, {
				...withMod,
				kind: 'cases',
				draft: false,
				...(fastTrack ? { source_mode: 'facts', require_outline: false } : {}),
				retry_defective: true,
				case_ids: targetIds,
				point_ids: targetPointIds
			}, headers, (ev, d) => {
				if (ev === 'phase' && d?.label) onProgress?.(`批量返修 · ${d.label}`);
			});
			const genEnd = genEvents.findLast((e) => e.event === 'run.end')?.data || {};
			const completedPts = new Set(genEnd.completed_ids || []);
			const repaired = targetIds.filter((id) => completedPts.has(caseById.get(id)?.point_id));
			const failed = targetIds.filter((id) => !repaired.includes(id)).map((id) => ({ case_id: id, reason: '模型未返回可通过结构校验的修订用例' }));
			if (repaired.length > 0 && args.re_review !== false) {
				onProgress?.(`已完成 ${repaired.length} 条返修，正在自动增量复审…`);
				await callInternalStream(runReview, { ...withMod, stage: 'cases', object_ids: repaired }, headers, (ev, d) => {
					if (ev === 'phase' && d?.label) onProgress?.(`自动复审 · ${d.label}`);
				}).catch(() => null);
			}
			return { _mutated: repaired.length > 0, _undo: repaired.length > 0 ? undo : null, repaired_count: repaired.length, repaired_ids: repaired, failed };
		}
		if (name === 'questions.resolve') {
			const listRes = Array.isArray(args.resolutions) ? args.resolutions : [];
			const resolved = [];
			for (const entry of listRes) {
				if (!entry?.id || !entry?.answer) continue;
				await callInternalApi({ ...withMod, action: 'questions.answer', id: entry.id, answer: String(entry.answer) }, headers);
				resolved.push(entry.id);
			}
			return { _mutated: resolved.length > 0, resolved_count: resolved.length, resolved_ids: resolved };
		}
		if (name === 'delivery.export') {
			const tpl = args.template || args.export_template || 'standard';
			const exp = await callInternalApi({ ...withMod, action: 'artifacts.export', export_template: tpl }, headers);
			const fileName = exp?.name || (exp?.file ? path.basename(exp.file) : '');
			const downloadUrl = exp?.download_url || exportDownloadUrl(exp?.file);
			return { file: exp?.file || '', filename: fileName, template: tpl, download_url: downloadUrl, _download: downloadUrl ? { url: downloadUrl, filename: fileName } : null };
		}
		if (name === 'copilot.undo') {
			assertWritable(projectId);
			const restored = await restoreLatestUndo(projectId, moduleId);
			if (!restored) return { undone: false, note: '当前模块没有可撤销的助手修改记录' };
			return { _mutated: true, undone: true, ...restored };
		}
		if (name === 'pipeline.generate') {
			const kind = String(args.kind || 'cases');
			const undo = await backupKindsForUndo(projectId, moduleId, `运行生成阶段 ${kind}`, [kind]).catch(() => null);
			const payload = {
				...withMod,
				kind,
				draft: ['facts', 'features', 'states'].includes(kind),
				replace: Boolean(args.replace),
				source_mode: 'facts',
				...(args.coverage_mode ? { coverage_mode: args.coverage_mode, include_single_entries: args.coverage_mode === 'exhaustive' } : {}),
				...(Array.isArray(args.point_ids) && args.point_ids.length ? { point_ids: args.point_ids } : {})
			};
			await callInternalStream(runGenerate, payload, headers, (ev, data) => {
				if (ev === 'phase' && data?.label) onProgress?.(data.label);
			});
			const loaded = await callInternalApi({ ...withMod, action: 'artifacts.load' }, headers);
			return { _mutated: true, _undo: undo, kind, count: loaded?.[kind]?.items?.length || 0 };
		}
		if (name === 'pipeline.steer') {
			const clean = String(args.note || '').trim();
			if (!clean) throw new Error('请提供具体的纠偏指令 note');
			const requestedId = String(args.run_id || args.job_id || '').trim();
			const activeJobs = listJobs(root, projectId).filter((j) => ['running', 'queued', 'pausing'].includes(j.status));
			const targetJob = requestedId ? getJob(root, projectId, requestedId) : activeJobs[0];
			const targetRunId = requestedId || targetJob?.job_id || (activeGenRuns.size === 1 ? [...activeGenRuns.keys()][0] : '');
			const runState = targetRunId ? activeGenRuns.get(targetRunId) : null;
			if (!runState && !targetJob) {
				return { steered: false, note: '当前没有正在运行的生成任务' };
			}
			if (runState) runState.steering_notes.push({ text: clean, at: new Date().toISOString() });
			let jobNotes = null;
			if (targetJob) {
				const steeredJob = steerJob(root, projectId, targetJob.job_id, clean);
				jobNotes = steeredJob?.steering_notes || [];
				const linkedRun = activeGenRuns.get(targetJob.job_id);
				if (linkedRun && jobNotes) linkedRun.steering_notes = jobNotes;
			}
			return { steered: true, target_id: targetJob?.job_id || targetRunId, note: clean, effect: '下一批生效' };
		}
		if (name === 'pipeline.pause') {
			const requestedId = String(args.run_id || args.job_id || '').trim();
			const activeJobs = listJobs(root, projectId).filter((j) => ['running', 'queued'].includes(j.status));
			const targetJob = requestedId ? getJob(root, projectId, requestedId) : activeJobs[0];
			const targetRunId = requestedId || targetJob?.job_id || (activeGenRuns.size === 1 ? [...activeGenRuns.keys()][0] : '');
			const runState = targetRunId ? activeGenRuns.get(targetRunId) : null;
			if (!runState && !targetJob) {
				return { paused: false, note: '当前没有正在运行的生成任务' };
			}
			if (runState) runState.pauseRequested = true;
			if (targetJob) pauseJob(root, projectId, targetJob.job_id);
			return { paused: true, target_id: targetJob?.job_id || targetRunId, note: '当前批完成后安全暂停' };
		}
		if (name === 'pipeline.review') {
			const stage = String(args.stage || 'cases');
			const payload = { ...withMod, stage, ...(Array.isArray(args.case_ids) && args.case_ids.length ? { object_ids: args.case_ids } : {}) };
			const events = await callInternalStream(runReview, payload, headers, (ev, data) => {
				if (ev === 'phase' && data?.label) onProgress?.(data.label);
			});
			const end = events.findLast((e) => e.event === 'run.end')?.data || {};
			let autoRepair = null;
			if (stage === 'cases' && args.auto_repair && Number(end.returned || 0) > 0) {
				onProgress?.(`审查发现 ${end.returned} 条待修改，正在自动闭环返修…`);
				autoRepair = await runTool({ ...context, name: 'review.batch_repair', args: { limit: Math.min(20, Number(args.repair_limit) || 15), re_review: true } });
			}
			return { _mutated: true, stage, summary: end, ...(autoRepair ? { auto_repair: autoRepair } : {}) };
		}
		if (name === 'pipeline.autopilot') {
			const cov = args.coverage_mode === 'exhaustive' ? 'exhaustive' : 'standard';
			const stepsReport = [];
			onProgress?.('步骤 1/6：构建证据并推荐绑定');
			const evRes = await callInternalApi({ ...withMod, action: 'evidence.build' }, headers);
			stepsReport.push(`证据 ${evRes?.stats?.items || 0} 条`);
			onProgress?.('步骤 2/6：提取产品事实');
			await callInternalStream(runGenerate, { ...withMod, kind: 'facts', draft: true, replace: true }, headers, (ev, d) => {
				if (ev === 'phase' && d?.label) onProgress?.(`步骤 2/6 · ${d.label}`);
			});
			await callInternalApi({ ...withMod, action: 'binding.suggest' }, headers).catch(() => null);
			onProgress?.('步骤 3/6：归并功能点与状态');
			await callInternalStream(runGenerate, { ...withMod, kind: 'features', draft: true, replace: true }, headers, (ev, d) => {
				if (ev === 'phase' && d?.label) onProgress?.(`步骤 3/6 · ${d.label}`);
			});
			await callInternalStream(runGenerate, { ...withMod, kind: 'states', draft: true, replace: true }, headers, (ev, d) => {
				if (ev === 'phase' && d?.label) onProgress?.(`步骤 3/6 · ${d.label}`);
			});
			onProgress?.(`步骤 4/6：设计测试点（${cov === 'exhaustive' ? '全覆盖' : '标准'}）并批量批准`);
			await callInternalStream(runGenerate, { ...withMod, kind: 'points', draft: false, replace: true, source_mode: 'facts', coverage_mode: cov, include_single_entries: cov === 'exhaustive' }, headers, (ev, d) => {
				if (ev === 'phase' && d?.label) onProgress?.(`步骤 4/6 · ${d.label}`);
			});
			const appRes = await callInternalApi({ ...withMod, action: 'artifact.approveBatch', kind: 'points', scope: 'all_pending' }, headers);
			stepsReport.push(`批准测试点 ${appRes?.approved?.length || 0} 条`);
			onProgress?.('步骤 5/6：展开可执行测试用例');
			await callInternalStream(runGenerate, { ...withMod, kind: 'cases', draft: false, replace: true, source_mode: 'facts' }, headers, (ev, d) => {
				if (ev === 'phase' && d?.label) onProgress?.(`步骤 5/6 · ${d.label}`);
			});
			let reviewSummary = null;
			if (args.include_review) {
				onProgress?.('附加步骤：执行独立质量审查');
				const rEvents = await callInternalStream(runReview, { ...withMod, stage: 'cases' }, headers, (ev, d) => {
					if (ev === 'phase' && d?.label) onProgress?.(`质量审查 · ${d.label}`);
				});
				reviewSummary = rEvents.findLast((e) => e.event === 'run.end')?.data || null;
				if (args.auto_repair !== false && Number(reviewSummary?.returned || 0) > 0) {
					onProgress?.(`附加步骤：自动闭环返修打回项（前 ${Math.min(15, reviewSummary.returned)} 条）`);
					const rep = await runTool({ ...context, name: 'review.batch_repair', args: { limit: 15, re_review: true } }).catch(() => null);
					if (rep) stepsReport.push(`自动返修 ${rep.repaired_count || 0} 条`);
				}
			}
			onProgress?.('步骤 6/6：导出用例 Excel');
			const tpl = args.export_template || args.template || 'standard';
			const exp = await callInternalApi({ ...withMod, action: 'artifacts.export', export_template: tpl }, headers);
			const loaded = await callInternalApi({ ...withMod, action: 'artifacts.load' }, headers);
			const fileName = exp?.name || (exp?.file ? path.basename(exp.file) : '');
			const downloadUrl = exp?.download_url || exportDownloadUrl(exp?.file);
			return {
				_mutated: true,
				_download: downloadUrl ? { url: downloadUrl, filename: fileName } : null,
				facts: loaded?.facts?.items?.length || 0,
				points: loaded?.points?.items?.length || 0,
				cases: loaded?.cases?.items?.length || 0,
				review: reviewSummary,
				export_file: exp?.file || '',
				steps: stepsReport
			};
		}
		if (name === 'evidence.search') {
			const query = pickArg(args, ['query', 'q', 'text', 'queries', 'value']);
			const result = await searchEvidence(config, projectId, root, query, { limit: args.limit, kind: args.kind, document: await scopedEvidence(projectId) });
			if (result.total === 0) return { query: result.query, hits: [], note: '没有命中；先构建证据或换关键词' };
			return result;
		}
		if (name === 'evidence.read') {
			const id = pickArg(args, ['id', 'evidence_id', 'ref', 'refs', 'ids', 'value']);
			return readEvidence(config, projectId, root, id, { offset: args.offset, limit: args.limit, document: await scopedEvidence(projectId) });
		}
		if (name.startsWith('design.')) {
			const allowed = await moduleDesignRevisions(projectId);
			const sources = layerSources(root, projectId, false, allowed).filter((source) => allowed.get(source.id) === source.revision);
			return queryLayers(sources, { action: name.slice('design.'.length), source: args.source, id: String(args.id || ''), text: String(args.query || ''), limit: args.limit });
		}
		if (name === 'history.search') {
			return searchHistory(root, String(args.query || ''), args.limit);
		}
		if (name === 'signal.lookup') {
			const query = String(args.name || args.query || '').trim();
			if (query === '') throw new Error('signal.lookup 需要 name');
			const info = await findProject(config, projectId);
			const structured = [];
			if (info?.dir) {
				const { index } = buildSignalIndex(info.dir, { enabledSources: enabledProtocolSources() });
				const needle = query.toLowerCase();
				const compactNeedle = needle.replace(/[\s_-]/g, '');
				for (const sig of index.values()) {
					const exact = sig.name.toLowerCase() === needle || sig.message.toLowerCase() === needle || sig.message_id.toLowerCase() === needle;
					const fuzzy = exact || sig.name.toLowerCase().includes(needle)
						|| sig.name.toLowerCase().replace(/[\s_-]/g, '').includes(compactNeedle)
						|| (sig.description && sig.description.toLowerCase().includes(needle))
						|| sig.message.toLowerCase().includes(needle);
					if (!fuzzy) continue;
					structured.push({
						exact,
						name: sig.name,
						description: sig.description || '',
						message: sig.message,
						message_id: sig.message_id,
						transmitter: sig.transmitter || '',
						direction: sig.transmitter ? directionOf(sig.transmitter) : '发送方未声明',
						receivers: sig.receivers || [],
						cycle: sig.cycle || '',
						range: sig.min !== '' || sig.max !== '' ? `${sig.min}~${sig.max}${sig.unit ? ` ${sig.unit}` : ''}` : '',
						initial: sig.initial || '',
						invalid: sig.invalid || '',
						value_table: sig.valueDesc || '',
						source: sig.source || ''
					});
				}
				structured.sort((a, b) => Number(b.exact) - Number(a.exact) || a.name.localeCompare(b.name));
			}
			const hits = structured.slice(0, Math.min(12, Math.max(1, Number(args.limit) || 8))).map(({ exact, ...rest }) => rest);
			if (hits.length > 0) return { query, total: structured.length, signals: hits };
			return searchEvidence(config, projectId, root, query, { limit: 6, document: await scopedEvidence(projectId) });
		}
		throw new Error(`未知工具：${name}`);
	}

	// A gate is an open question: the run waits for the user instead of guessing.
	const pendingGates = new Map();

	/** Move a flat artifacts/<project>/* layout into artifacts/<project>/<module>/. */
	const ensureModuleLayout = async (projectId, info) => {
		const modules = Array.isArray(info?.modules) ? info.modules : [];
		const moduleId = resolveModule(info, '');
		if (modules.length === 0) return;
		const flat = path.join(root, 'artifacts', projectId);
		const target = path.join(flat, moduleId);
		if (await fs.stat(target).then(() => true).catch(() => false)) return;
		const entries = await fs.readdir(flat).catch(() => []);
		if (entries.length === 0) return;
		if (!entries.includes('facts.json') && !entries.includes('cases.json')) return;
		await fs.mkdir(target, { recursive: true });
		for (const entry of entries) {
			if (entry === moduleId || entry === 'questions.json') continue;
			await fs.rename(path.join(flat, entry), path.join(target, entry)).catch(() => {});
		}
	};

	const loadQuestionView = async (projectId, moduleId = currentModule()) => {
		const legacy = loadQuestions(root, projectId);
		let plan = [];
		if (legacy.items.length) {
			const info = await findProject(config, projectId);
			const modules = info?.modules?.length ? info.modules.map((item) => item.id) : [resolveModule(info)];
			plan = planLegacyQuestions(root, projectId, modules, legacy);
		}
		const document = loadQuestions(root, projectId, moduleId);
		return { document: projectQuestionView(document, plan, moduleId), legacy: plan.filter((entry) => !entry.module || entry.conflict) };
	};

	const persistQuestionChanges = (projectId, moduleId, changes) => {
		const changesById = new Map(changes.map((item) => [item.id, item]));
		const items = loadQuestions(root, projectId, moduleId).items.map((item) => {
			const next = changesById.get(item.id);
			changesById.delete(item.id);
			return next || item;
		});
		saveQuestions(root, projectId, [...items, ...changesById.values()], moduleId);
	};

	const refreshQuestions = async (projectId, moduleId = currentModule()) => {
		const [bindings, cases, points, facts] = await Promise.all([
			Promise.resolve(loadBindings(root, projectId)),
			loadArtifact(root, projectId, 'cases'),
			loadArtifact(root, projectId, 'points'),
			loadArtifact(root, projectId, 'facts')
		]);
		const states = loadStates(root, projectId);
		const fresh = deriveQuestions({ bindings, states, cases, points, facts });
		const merged = mergeQuestions(loadQuestions(root, projectId, moduleId), fresh);
		saveQuestions(root, projectId, merged, moduleId);
		return (await loadQuestionView(projectId, moduleId)).document;
	};

	const pixsoToken = async (config) => {
		const configured = typeof config?.pixsoToken === 'string' ? config.pixsoToken.trim() : '';
		if (configured) return { token: configured, source: 'config' };
		const stored = await loadPixsoToken(root).catch(() => null);
		if (stored?.access_token) return { token: stored.access_token, source: 'oauth' };
		return { token: '', source: 'none' };
	};

	const originOf = (req) => {
		const forwarded = String(req.headers['x-forwarded-proto'] || '');
		const proto = forwarded || (req.socket?.encrypted ? 'https' : 'http');
		const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:50798');
		return `${proto}://${host}`;
	};

	const scopeRequest = async (body) => {
		if (typeof body?.project !== 'string' || body.project === '') return;
		const info = await findProject(config, body.project);
		await ensureModuleLayout(body.project, info);
		const module = resolveModule(info, body.module);
		// 同一项目可以放多份 PRD/总线：模块级 quality 覆盖项目级，sources 逐键合并。
		// shortcut: 模块级来源路径不做存在性校验（只有项目级校验），写错文件名表现为该来源没有证据。
		const base = info?.quality || {};
		const override = info?.modules?.find((item) => item.id === module)?.quality;
		if (!override) return { module, config: base };
		return { module, config: { ...base, ...override, sources: { ...(base.sources || {}), ...(override.sources || {}) } } };
	};

	const assertWritable = (projectId) => {
		if (isFrozen(root, projectId)) {
			throw new Error('该版本已冻结，不能修改；先「派生新版本」再编辑');
		}
	};

	const isSignalMatrixFile = (sourcePath) => /\.(dbc|arxml|ldf)$/i.test(sourcePath)
		|| (/^signals\//i.test(sourcePath) && /\.(xlsx|xls|csv)$/i.test(sourcePath))
		|| (/\.(xlsx|xls)$/i.test(sourcePath) && /矩阵|signal|matrix|通信|协议|接口|dbc|can/i.test(sourcePath));
	const DEFAULT_USAGE = (sourcePath, kind = '') => {
		if (sourcePath.startsWith('design/') || /\.(pix|png|jpe?g|webp|svg)$/i.test(sourcePath) || kind === 'design') return 'design';
		if (isSignalMatrixFile(sourcePath)) return 'interface';
		if (/^(prd|other)\//.test(sourcePath) || /\.(md|markdown|txt|pdf|docx?|html?)$/i.test(sourcePath)) return 'requirement';
		return 'reference';
	};
	const tagScopeFor = (tagRegistry, sourcePath, moduleId) => {
		// 模块自有资料目录按路径归属判定，不看标签：本模块目录就是本模块的，别的模块看不见。
		const owner = sourcePath.match(/^modules\/([^/]+)\/assets\//)?.[1];
		if (owner) return owner === moduleId ? 'module' : 'other_module';
		const direct = tagRegistry?.[sourcePath];
		const tags = Array.isArray(direct?.tags) ? direct.tags : null;
		if (tags) return tags.includes(moduleId) ? 'module' : tags.includes('') ? 'shared' : 'untagged';
		// 设计稿的 evidence source 是 design/<logical_id>，不是 .pix 文件路径；按设计目录的标签汇总。
		if (sourcePath.startsWith('design/')) {
			const entries = Object.entries(tagRegistry || {}).filter(([key]) => key.startsWith('design/'));
			if (entries.some(([, entry]) => (entry.tags || []).includes(moduleId))) return 'module';
			if (entries.some(([, entry]) => (entry.tags || []).includes(''))) return 'shared';
			if (entries.length) return 'untagged';
		}
		return 'untagged';
	};
	/**
	 * One resolver for material rows, evidence filtering and configuration suggestions.
	 * A row is a source file with identity, content version, usage and selection state.
	 */
	const resolveMaterials = async (projectId, requestedModule) => {
		const info = await findProject(config, projectId);
		if (!info) throw new Error(`项目不存在：${projectId}`);
		const moduleId = requestedModule ? resolveModule(info, requestedModule) : currentModule();
		const evidence = await loadEvidenceAll(config, projectId, root).catch(() => ({ items: [], stats: { sources: [] } }));
		const tagRegistry = await syncProjectAssetTags(info).catch(() => null);
		const scopeDoc = await withModule(moduleId, () => loadArtifact(root, projectId, 'source-scope'));
		const explicitSelection = scopeDoc.mode === 'selected';
		const scopeItems = new Map((scopeDoc.items || []).map((item) => [item.path, item]));
		const selectionDoc = await withModule(moduleId, () => loadArtifact(root, projectId, 'material-selection'));
		const selectionPaths = new Set((selectionDoc.items || []).map((item) => item.path));
		const designDoc = await withModule(moduleId, () => loadArtifact(root, projectId, 'design-sources'));
		const designSources = new Map((designDoc.items || []).map((item) => [`design/${item.source_id}`, item]));
		const allLayerSources = layerSources(root, projectId);
		const activeDesigns = new Map(allLayerSources.filter((source) => source.store)
			.map((source) => [`design/${source.id}`, source.revision]));
		const activeDesignProviders = new Map(allLayerSources
			.map((source) => [`design/${source.id}`, source.provider || (String(source.fileKey || '').startsWith('jsd:') ? 'jsdesign' : 'pixso')]));
		let statsSources = evidence?.stats?.sources || [];
		let evidenceItems = evidence.items;
		const pinned = new Map(designDoc.items.map((source) => [source.source_id, source.version]));
		const available = new Map(layerSources(root, projectId, false, pinned).map((source) => [`design/${source.id}`, source.revision]));
		for (const [sourcePath, binding] of designSources) {
			if (!binding.version || binding.version === activeDesigns.get(sourcePath) || available.get(sourcePath) !== binding.version) continue;
			const historical = await loadDesignEvidence(config, projectId, root, sourcePath, binding.version).catch(() => null);
			if (!historical) continue;
			statsSources = [...statsSources.filter((entry) => entry.path !== sourcePath), historical.source];
			evidenceItems = [...evidenceItems.filter((item) => item.source !== sourcePath), ...historical.items];
		}
		const legacySources = statsSources.length === 0;
		if (legacySources) {
			const bySource = new Map();
			for (const item of evidence?.items || []) {
				const entry = bySource.get(item.source) || { path: item.source, kind: '', items: 0, version: item.source_version || '' };
				entry.items += 1;
				bySource.set(item.source, entry);
			}
			statsSources = [...bySource.values()];
		}
		// 补充磁盘上新上传/刚导入但尚未执行 evidence.build 的资料，避免列表在解析前不可见
		const knownPaths = new Set(statsSources.map((s) => s.path));
		const diskAssets = await projectAssets(info).catch(() => []);
		for (const asset of diskAssets) {
			if (!knownPaths.has(asset.path)) {
				statsSources.push({ path: asset.path, kind: asset.kind || inferKind(asset.path), items: 0, bytes: asset.bytes || 0, version: '', unparsed: true });
				knownPaths.add(asset.path);
			}
		}
		const modAssetDir = path.join(info.dir, 'modules', moduleId, 'assets');
		const modFiles = await walkAssetFiles(modAssetDir).catch(() => []);
		for (const rel of modFiles) {
			const p = `modules/${moduleId}/assets/${rel.split(path.sep).join('/')}`;
			if (!knownPaths.has(p)) {
				statsSources.push({ path: p, kind: inferKind(rel), items: 0, bytes: 0, version: '', unparsed: true });
				knownPaths.add(p);
			}
		}
		const rows = [];
		const selectedPaths = new Set();
		// 只有一份需求文档时“共享”没有歧义；多份需求文档才要求按模块绑定。
		const requirementDocs = statsSources.filter((source) => DEFAULT_USAGE(source.path, source.kind) === 'requirement').length;
		for (const source of statsSources) {
			const path = source.path;
			const scopeItem = scopeItems.get(path);
			const designBinding = designSources.get(path) || null;
			const tagScope = designBinding ? 'module' : (legacySources ? 'shared' : tagScopeFor(tagRegistry, path, moduleId));
			const usage = scopeItem?.role || (designBinding ? 'design' : DEFAULT_USAGE(path, source.kind));
			// 多模块项目里需求类文档默认“共享”，等于每个模块都吞下整本别人的 PRD；必须由本模块资料范围显式绑定。
			const unboundShared = tagScope === 'shared' && usage === 'requirement' && requirementDocs > 1 && !scopeItems.has(path) && (info.modules?.length || 0) > 1;
			const tagged = (Boolean(designBinding) || tagScope === 'module' || tagScope === 'shared') && !unboundShared;
			const scopeAllows = !explicitSelection || scopeItems.has(path);
			const selected = tagged && scopeAllows;
			const error = source.error || '';
			const items = Number(source.items || 0);
			const designVersionChanged = Boolean(designBinding?.version && designBinding.version !== activeDesigns.get(path) &&
				(designBinding.version !== available.get(path) || designBinding.version !== source.design_revision));
			const designEvidenceStale = Boolean(designBinding?.version && !designVersionChanged && designBinding.version !== source.design_revision);
			let exclusion = '';
			if (error) exclusion = '解析失败：' + error;
			else if (unboundShared) exclusion = '多模块项目：需求文档需在当前模块的资料范围中显式选择后才参与生成';
			else if (tagScope === 'other_module') exclusion = '该资料属于其他模块目录，不参与本模块生成';
			else if (!tagged) exclusion = '未打当前模块或历史共享标签';
			else if (explicitSelection && !scopeItems.has(path)) exclusion = '显式资料范围未选择';
			else if (designVersionChanged) exclusion = '当前模块选用的设计稿版本已变化，请核对并重新导入本轮要用的设计稿';
			else if (designEvidenceStale) exclusion = '设计稿证据版本未同步，请重新解析本轮资料';
			else if (!items) exclusion = source.unparsed ? '待解析（点击上方「解析资料」生成证据）' : '未解析出证据条目';
			else if (usage === 'reference') exclusion = '仅供浏览（参考用途不进入生成）';
			if (selected && !error) selectedPaths.add(path);
			let version = designBinding?.version || source.version || '';
			if (!version && items) {
				const first = (evidence.items || []).find((item) => item.source === path);
				version = first?.source_version || '';
			}
			const designProvider = designBinding?.provider || activeDesignProviders.get(path) || (source.kind === 'pixso-mcp' ? 'pixso' : '');
			rows.push({
				id: source.source_id || path, source_id: source.source_id || path, path,
				name: path.split('/').pop() || path, kind: source.kind || '', items, bytes: source.bytes || 0,
				...(designProvider ? { provider: designProvider } : {}),
				content_version: version, version, usage, role: usage, tag_scope: tagScope,
				selected, used: selected && usage !== 'reference' && !error && !designVersionChanged && !designEvidenceStale,
				...(designVersionChanged ? { design_issue: 'DESIGN_REVISION_CHANGED' } : designEvidenceStale ? { design_issue: 'DESIGN_EVIDENCE_STALE' } : {}),
				explicit: explicitSelection, in_selection: selectionPaths.has(path),
				exclusion, error
			});
		}
		const usedPaths = new Set(rows.filter((row) => row.used).map((row) => row.path));
		const scopedItems = evidenceItems.filter((item) => usedPaths.has(item.source));
		const scopedSources = statsSources.filter((source) => usedPaths.has(source.path));
		const filtered = { ...evidence, items: scopedItems, stats: { ...evidence.stats, sources: scopedSources,
			parsed: scopedSources.length, items: scopedItems.length, chars: scopedItems.reduce((sum, item) => sum + item.chars, 0) } };
		return { project: info, project_id: info.id, project_name: info.name, module_id: moduleId,
			explicit_selection: explicitSelection, scope_version: scopeDoc.version || 0,
			rows, evidence: filtered, selection: selectionDoc.items || [],
			counts: { total: rows.length, selected: rows.filter((row) => row.selected).length,
				used: rows.filter((row) => row.used).length,
				reference: rows.filter((row) => row.selected && row.usage === 'reference').length,
				excluded: rows.filter((row) => row.selected && row.exclusion).length } };
	};
	const scopedEvidence = async (projectId) => {
		const resolved = await resolveMaterials(projectId, currentModule());
		const evidence = resolved.evidence;
		const pdfPaths = new Set((evidence?.stats?.sources || []).filter((source) => source.kind === '.pdf').map((source) => source.path));
		return pdfPaths.size ? { ...evidence, items: evidence.items.map((item) => pdfPaths.has(item.source) && !item.validity
			? { ...item, validity: 'pending' } : item) } : evidence;
	};
	const moduleDesignRevisions = async (projectId) => {
		const { rows } = await resolveMaterials(projectId, currentModule());
		const scoped = new Map(rows.filter((row) => row.used && (row.usage === 'design' || row.path.startsWith('design/') || row.kind === 'pixso-mcp'))
			.map((row) => [row.path.slice('design/'.length), row.content_version]));
		return new Map(layerSources(root, projectId, false, scoped).filter((source) => !source.store || scoped.get(source.id) === source.revision)
			.map((source) => [source.id, source.revision]));
	};
	const moduleCaseVisuals = async (info, projectId, bindings) => {
		let allowed = await moduleDesignRevisions(projectId);
		if (!allowed.size) {
			allowed = new Map(layerSources(root, projectId).filter((s) => s.store).map((s) => [s.id, s.revision]));
		}
		return caseVisuals(root, projectId, info.dir, bindings, allowed);
	};
	const moduleLayerSources = async ({ project, module }) => {
		const targetKey = !project || project === POOL_DESIGN_KEY ? POOL_DESIGN_KEY : project;
		if (!module || targetKey === POOL_DESIGN_KEY) return layerSources(root, targetKey);
		const { items } = await loadArtifact(root, targetKey, 'design-sources');
		return layerSources(root, targetKey, false, new Map(items.map((entry) => [entry.source_id, entry.version])));
	};
	const sourceKindRole = (row) => {
		if (row.path.startsWith('prd/')) return 'prd';
		if (row.path.startsWith('signals/') || isSignalMatrixFile(row.path) || row.usage === 'interface') return 'dbc';
		if (row.path.startsWith('design/') || row.usage === 'design') return 'design';
		return row.usage === 'reference' ? 'reference' : 'aux';
	};
	const suggestModuleQuality = async (projectId, moduleId) => {
		const resolved = await resolveMaterials(projectId, moduleId);
		const info = resolved.project;
		const used = resolved.rows.filter((row) => row.used);
		const byRole = (role) => used.filter((row) => sourceKindRole(row) === role);
		const prds = byRole('prd');
		const dbcs = byRole('dbc');
		const designs = byRole('design');
		const current = info.quality || {};
		const currentSources = { ...(current.sources || {}) };
		const candidates = { prd: prds.map((row) => ({ path: row.path, version: row.content_version, usage: row.usage, items: row.items })),
			dbc: dbcs.map((row) => ({ path: row.path, version: row.content_version, usage: row.usage, items: row.items })),
			design: designs.map((row) => ({ path: row.path, version: row.content_version, usage: row.usage, items: row.items })) };
		const invalidOverrides = [];
		const choose = (rows, currentPath, key) => {
			if (currentPath && rows.some((row) => row.path === currentPath)) return currentPath;
			if (currentPath) invalidOverrides.push({ key, path: currentPath, reason: '手工覆盖的来源已不在本模块有效范围或已失效' });
			return rows.length === 1 ? rows[0].path : '';
		};
		const prd = choose(prds, currentSources.prd, 'prd');
		const dbc = choose(dbcs, currentSources.dbc, 'dbc');
		const design = choose(designs, currentSources.design, 'design');
		const missing = [];
		if (!prds.length) missing.push({ code: 'PRD_SOURCE_MISSING', message: '本模块没有有效的产品需求资料', candidates: [] });
		else if (prds.length > 1 && !prd) missing.push({ code: 'PRD_SOURCE_AMBIGUOUS', message: '本模块有多份有效需求资料，请指定主来源', candidates: candidates.prd });
		if (!prd) delete currentSources.prd; else currentSources.prd = prd;
		if (dbcs.length > 1 && !dbc) missing.push({ code: 'DBC_SOURCE_AMBIGUOUS', message: '本模块有多份有效信号资料，请指定主来源', candidates: candidates.dbc });
		if (dbcs.length === 1) currentSources.dbc = dbc; else if (!dbc) delete currentSources.dbc;
		if (designs.length === 1) currentSources.design = design; else if (!design) delete currentSources.design;
		let base = {};
		let sibling = '';
		if (prd) {
			const prdFile = path.join(info.dir, prd);
			const prdHash = await fileHash(prdFile).catch(() => '');
			for (const item of await listProjects(config)) {
				if (item.id === info.id || !item.quality?.surfaces?.length || !item.quality.sources?.prd) continue;
				const otherPrd = path.join(item.dir, item.quality.sources.prd);
				const otherHash = await fileHash(otherPrd).catch(() => '');
				// 同名不算同源；只有内容摘要一致才继承术语与界面配置。
				if (prdHash && prdHash === otherHash) { base = item.quality; sibling = item.id; break; }
			}
		}
		const capabilities = new Set(current.capabilities?.length ? current.capabilities : (base.capabilities?.length ? base.capabilities : ['text']));
		capabilities.add('text');
		if (dbc) capabilities.add('protocol'); else capabilities.delete('protocol');
		if (design) capabilities.add('design'); else capabilities.delete('design');
		let inferredPrefixes = [];
		let inferredDut = '';
		if (dbc && ((!current.signal_prefixes?.length && !base.signal_prefixes?.length) || (!current.dut_node && !base.dut_node))) {
			try {
				const parsed = parseDbc(path.join(info.dir, dbc));
				const msgs = [...(parsed.messages?.values() || [])];
				if (!current.signal_prefixes?.length && !base.signal_prefixes?.length) {
					const prefixCounts = new Map();
					for (const msg of msgs) {
						for (const sig of msg.signals || []) {
							const hit = /^([A-Za-z][A-Za-z0-9]{1,8}_)/.exec(String(sig.name || ''));
							if (hit) prefixCounts.set(hit[1], (prefixCounts.get(hit[1]) || 0) + 1);
						}
					}
					inferredPrefixes = [...prefixCounts.entries()]
						.filter(([, count]) => count >= 2)
						.sort((a, b) => b[1] - a[1])
						.slice(0, 20)
						.map(([prefix]) => prefix);
				}
				if (!current.dut_node && !base.dut_node && msgs.length > 0) {
					const transmitters = [...new Set(msgs.map((msg) => String(msg.transmitter || '').trim()).filter(Boolean))];
					const nameTokens = path.basename(dbc, path.extname(dbc)).split(/[^A-Za-z0-9]+/).filter(Boolean);
					const exactTokenHits = transmitters.filter((tx) => nameTokens.includes(tx));
					const ciTokenHits = exactTokenHits.length
						? exactTokenHits
						: transmitters.filter((tx) => nameTokens.some((tok) => tok.toLowerCase() === tx.toLowerCase()));
					if (ciTokenHits.length === 1) {
						inferredDut = ciTokenHits[0];
					} else {
						const rxCounts = new Map();
						for (const msg of msgs) {
							for (const rx of new Set(msg.receivers || [])) {
								rxCounts.set(rx, (rxCounts.get(rx) || 0) + 1);
							}
						}
						const hubHits = transmitters.filter((tx) => (rxCounts.get(tx) || 0) >= msgs.length * 0.5);
						if (hubHits.length === 1) inferredDut = hubHits[0];
					}
				}
			} catch { /* Non-fatal if signal file is incomplete during early autoconfig. */ }
		}
		const isCustomSurfaces = (list) => Boolean(list?.length && !(list.length === 1 && list[0] === '页面'));
		const hasCustomSurfaces = isCustomSurfaces(current.surfaces);
		const hasBaseSurfaces = isCustomSurfaces(base.surfaces);
		let surfaces = hasCustomSurfaces ? [...current.surfaces] : (hasBaseSurfaces ? [...base.surfaces] : ['页面']);
		if (design && !hasCustomSurfaces && !hasBaseSurfaces) {
			try {
				const dState = designState(info.dir, info.id, root);
				const pageNames = [];
				for (const src of dState.sources || []) {
					const listed = designPages(dState.store, src.logical_file_id)?.pages || [];
					for (const p of listed) {
						const pageName = String(p?.name || '').trim();
						const count = Number(p?.board_count ?? p?.boards?.length ?? 0);
						if (!pageName || p.internal || count <= 0) continue;
						if (/^(?:cover|封面|颜色|color|颜色规范)$/i.test(pageName)) continue;
						pageNames.push(pageName);
					}
				}
				if (pageNames.length) surfaces = [...new Set(['页面', ...pageNames])];
			} catch { /* Keep default surfaces if design index is not yet compiled. */ }
		}
		// 被测节点是方向判定（请求 vs 反馈）的唯一依据，推测值不自动写入配置，只作为待确认项提示。
		if (dbc && !current.dut_node && !base.dut_node) missing.push({
			code: 'DUT_NODE_MISSING',
			message: inferredDut
				? `未声明被测节点，报文收发方向无法判定；矩阵中最可能的被测方是 ${inferredDut}，请确认后写入 quality.dut_node`
				: '未声明被测节点（quality.dut_node），报文收发方向只能标为待核',
			candidates: inferredDut ? [inferredDut] : []
		});
		const quality = {
			...base, ...current,
			capabilities: [...capabilities],
			sources: currentSources,
			surfaces: [...surfaces],
			...(inferredPrefixes.length ? { signal_prefixes: inferredPrefixes } : {}),
			default_surface: current.default_surface && surfaces.includes(current.default_surface)
				? current.default_surface
				: (base.default_surface && surfaces.includes(base.default_surface) ? base.default_surface : surfaces[0])
		};
		return { info, resolved, quality, candidates, missing, invalidOverrides, sibling,
			updated: JSON.stringify(quality) !== JSON.stringify(current) };
	};

	const ASSET_BUCKETS = [
		{ dir: 'prd', kind: 'PRD' },
		{ dir: 'signals', kind: '信号矩阵' },
		{ dir: 'design', kind: 'UI 设计' },
		{ dir: 'other', kind: '其他' }
	];
	const assetFiles = async (baseDir, scope, projectId, moduleId) => {
		const items = [];
		for (const bucket of ASSET_BUCKETS) {
			const full = path.join(baseDir, bucket.dir);
			const entries = await fs.readdir(full).catch(() => []);
			for (const entry of entries) {
				if (entry.startsWith('.')) continue;
				const file = path.join(full, entry);
				const stat = await fs.stat(file).catch(() => null);
				if (!stat || !stat.isFile()) continue;
				items.push({
					id: `${scope}:${projectId || 'global'}:${moduleId || ''}:${bucket.dir}/${entry}`,
					scope, project_id: projectId || '', module_id: moduleId || '',
					name: entry, path: `${bucket.dir}/${entry}`, kind: bucket.kind, dir: bucket.dir,
					bytes: stat.size, modified: stat.mtime.toISOString(), editable: scope === 'global' ? true : true
				});
			}
		}
		return items;
	};
	const globalAssets = async () => {
		const files = await assetFiles(path.join(root, 'assets', 'global'), 'global', '', '');
		const skills = listSkills(root).map((item) => ({
			id: `global:skill:${item.name}`, scope: 'global', project_id: '', module_id: '',
			name: item.name, path: `skills/${item.name}.md`, kind: 'Skill', dir: 'skills',
			bytes: Buffer.byteLength(item.content || '', 'utf8'), modified: item.updatedAt || null,
			editable: true, virtual: true
		}));
		return [...files, ...skills];
	};
	const projectAssets = async (info) => assetFiles(info.dir, 'project', info.id, '');
	const moduleAssets = async (info, moduleId) => assetFiles(path.join(info.dir, 'modules', moduleId, 'assets'), 'module', info.id, moduleId);
	const inferKind = (relative) => {
		const dir = String(relative).split('/')[0];
		return ({ prd: 'PRD', signals: '信号矩阵', design: 'UI 设计', other: '其他' })[dir] || '其他';
	};
	const assetBase = (scope, info, moduleId) => scope === 'global'
		? path.join(root, 'assets', 'global')
		: scope === 'inbox' ? path.join(root, 'assets', 'inbox')
			: scope === 'module' ? path.join(info.dir, 'modules', moduleId, 'assets') : info.dir;
	const assetTrashRoot = (scope, info, moduleId) => scope === 'global'
		? path.join(root, '.trash', 'assets')
		: scope === 'inbox' ? path.join(root, '.trash', 'inbox')
			: scope === 'module' ? path.join(info.dir, 'modules', moduleId, '.trash', 'assets') : path.join(info.dir, '.trash', 'assets');
	const walkAssetFiles = async (base, prefix = '') => {
		const found = [];
		const entries = await fs.readdir(path.join(base, prefix), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) found.push(...await walkAssetFiles(base, relative));
			else found.push(relative);
		}
		return found;
	};

	const assetTagsFile = path.join(root, 'assets', 'tags.json');
	const readAssetTags = async () => {
		try { return JSON.parse(await fs.readFile(assetTagsFile, 'utf8')); }
		catch { return { projects: {} }; }
	};
	const writeAssetTags = async (doc) => {
		await fs.mkdir(path.dirname(assetTagsFile), { recursive: true });
		await fs.writeFile(assetTagsFile, JSON.stringify(doc, null, 1), 'utf8');
		return doc;
	};
	const syncProjectAssetTags = async (info) => {
		const doc = await readAssetTags();
		doc.projects ||= {};
		const current = doc.projects[info.id] || {};
		let changed = false;
		for (const item of await projectAssets(info)) {
			if (!current[item.path]) {
				// 迁移旧资产：历史项目资料默认项目共享，保持原有可用性。
				current[item.path] = { name: item.name, kind: item.kind, tags: [''] };
				changed = true;
			}
		}
		if (changed) { doc.projects[info.id] = current; await writeAssetTags(doc); }
		return current;
	};
	const projectTagList = async (info, moduleId) => {
		const tags = await syncProjectAssetTags(info);
		return (await projectAssets(info)).map((item) => ({
			...item, scope: 'project', tags: tags[item.path]?.tags || [],
			visible: (tags[item.path]?.tags || []).includes('') || (moduleId ? (tags[item.path]?.tags || []).includes(moduleId) : false)
		}));
	};
	const registerProjectAsset = async (info, relative, tags = []) => {
		const doc = await readAssetTags();
		doc.projects ||= {};
		doc.projects[info.id] ||= {};
		doc.projects[info.id][relative] = { name: path.basename(relative), kind: inferKind(relative), tags };
		await writeAssetTags(doc);
	};
	const updateProjectAssetTag = async (info, relative, moduleId, action) => {
		const doc = await readAssetTags();
		doc.projects ||= {};
		const project = doc.projects[info.id] || {};
		const entry = project[relative] || { name: path.basename(relative), kind: inferKind(relative), tags: [''] };
		const tags = new Set(entry.tags || []);
		if (moduleId) {
			if (action === 'remove') tags.delete(moduleId); else tags.add(moduleId);
		}
		entry.tags = [...tags];
		project[relative] = entry;
		doc.projects[info.id] = project;
		await writeAssetTags(doc);
		return entry;
	};

	const inboxAssets = async () => (await assetFiles(path.join(root, 'assets', 'inbox'), 'inbox', '', '')).map((item) => ({ ...item, storage: 'inbox', project_id: '', project_name: '', tags: [] }));
	const fileHash = async (file) => crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
	const poolAssetList = async () => {
		const raw = [];
		for (const item of await inboxAssets()) raw.push({ ...item, abs: path.join(root, 'assets', 'inbox', item.path) });
		for (const source of layerSources(root, POOL_DESIGN_KEY)) {
			if (!source.store) continue;
			raw.push({
				id: `mcp:pool:${source.id}`,
				name: source.name || source.id,
				path: `design/${source.id}`,
				kind: 'UI 设计',
				provider: source.provider || 'pixso',
				dir: 'design',
				bytes: 0,
				modified: null,
				storage: 'mcp-pool',
				project_id: '',
				project_name: '',
				hash: source.revision,
				mcp: true,
				tags: []
			});
		}
		const projects = [];
		const global = await globalAssets();
		for (const item of await listProjects(config)) {
			const tags = await syncProjectAssetTags(item).catch(() => null);
			const files = await projectAssets(item);
			projects.push({ id: item.id, name: item.name, readonly: item.readonly, count: files.length, modules: item.modules || [] });
			const moduleNames = new Map((item.modules || []).map((module) => [module.id, module.name]));
			for (const asset of files) {
				raw.push({ ...asset, storage: 'project', project_id: item.id, project_name: item.name,
					abs: path.join(item.dir, asset.path),
					tags: (tags?.[asset.path]?.tags || []).map((moduleId) => ({ project_id: item.id, module_id: moduleId,
						module_name: moduleId ? (moduleNames.get(moduleId) || moduleId) : '' })) });
			}
			const mcpList = layerSources(root, item.id).filter((source) => source.store);
			if (mcpList.length) {
				const moduleDesignDocs = await Promise.all((item.modules || []).map(async (module) => ({
					module,
					items: (await withModule(module.id, () => loadArtifact(root, item.id, 'design-sources'))).items || []
				})));
				for (const source of mcpList) {
					const mcpTags = [];
					for (const { module, items } of moduleDesignDocs) {
						if (items.some((entry) => entry.source_id === source.id)) {
							mcpTags.push({ project_id: item.id, module_id: module.id, module_name: module.name || module.id });
						}
					}
					raw.push({
						id: `mcp:${item.id}:${source.id}`,
						name: source.name || source.id,
						path: `design/${source.id}`,
						kind: 'UI 设计',
						provider: source.provider || 'pixso',
						dir: 'design',
						bytes: 0,
						modified: null,
						storage: 'mcp-project',
						project_id: item.id,
						project_name: item.name,
						hash: source.revision,
						mcp: true,
						tags: mcpTags
					});
				}
			}
		}
		const groups = new Map();
		for (const item of raw) {
			let hash = item.hash || '';
			if (!hash) {
				try { hash = await fileHash(item.abs); }
				catch { hash = `${item.storage}:${item.abs}`; }
			}
			const key = hash;
			let group = groups.get(key);
			if (!group) {
				group = { id: `asset-${hash.slice(0, 18)}`, hash, name: item.name, kind: item.kind, bytes: item.bytes,
					...(item.provider ? { provider: item.provider } : {}),
					modified: item.modified, scope: 'project', mcp: Boolean(item.mcp), copies: [], tags: [], projects: [] };
				groups.set(key, group);
			}
			if (item.mcp) group.mcp = true;
			if (item.provider && !group.provider) group.provider = item.provider;
			group.copies.push({ storage: item.storage, project_id: item.project_id || '', project_name: item.project_name || '',
				path: item.path, tags: item.tags || [], bytes: item.bytes, kind: item.kind, modified: item.modified, mcp: Boolean(item.mcp) });
			if (item.project_id && !group.projects.some((project) => project.id === item.project_id)) {
				group.projects.push({ id: item.project_id, name: item.project_name || item.project_id });
			}
			if (item.modified && (!group.modified || String(item.modified) > String(group.modified))) group.modified = item.modified;
			for (const tag of item.tags || []) {
				if (!group.tags.some((existing) => existing.project_id === tag.project_id && existing.module_id === tag.module_id)) {
					group.tags.push(tag);
				}
			}
		}
		return { assets: [...groups.values()], projects, global };
	};

	const projectCopyByHash = async (info, hash) => {
		if (!hash) return null;
		for (const item of await projectAssets(info)) {
			const file = path.join(info.dir, item.path);
			const found = await fileHash(file).catch(() => '');
			if (found === hash) return item;
		}
		return null;
	};
	const recordMaterialSelection = async (info, moduleId, entry) => {
		const doc = await withModule(moduleId, () => loadArtifact(root, info.id, 'material-selection'));
		const items = [...(doc.items || [])];
		const index = items.findIndex((item) => item.path === entry.path);
		const next = { ...entry, selected_at: new Date().toISOString() };
		if (index >= 0) items[index] = next; else items.push(next);
		return withModule(moduleId, () => saveArtifact(root, info.id, 'material-selection', { ...doc, items, meta: { ...(doc.meta || {}), updated_at: new Date().toISOString() } }));
	};
	const poolImport = async (body) => {
		if (!body.project || !body.module) throw new Error('导入资产必须指定项目和模块');
		const info = await findProject(config, body.project);
		if (!info) throw new Error(`项目不存在：${body.project}`);
		if (info.readonly) throw new Error('只读项目不能导入资产');
		const moduleId = resolveModule(info, body.module);
		if (!(info.modules || []).some((item) => item.id === moduleId)) throw new Error('模块不存在');
		const sourceStorage = String(body.storage || 'inbox');
		const relative = String(body.path || '');
		if (!relative || relative.includes('..')) throw new Error('非法资产路径');
		if (sourceStorage === 'mcp-pool' || sourceStorage === 'mcp-project') {
			const sourceId = relative.replace(/^design\//, '');
			const fromProjectId = sourceStorage === 'mcp-pool' ? POOL_DESIGN_KEY : String(body.source_project || body.project);
			const sourceInfo = fromProjectId === POOL_DESIGN_KEY ? null : await findProject(config, fromProjectId);
			if (fromProjectId !== POOL_DESIGN_KEY && !sourceInfo) throw new Error('源项目不存在');
			const fromDir = fromProjectId === POOL_DESIGN_KEY ? poolDesignDir() : sourceInfo.dir;
			const sourceEntry = layerSources(root, fromProjectId).find((s) => s.store && s.id === sourceId);
			if (!sourceEntry) throw new Error('资产池中找不到该 MCP 设计稿');
			const expected = String(body.asset_hash || body.expected_hash || '');
			if (expected && expected !== sourceEntry.revision) throw new Error('资产内容版本已变化，请刷新预览后重新导入');
			const hadInTarget = layerSources(root, info.id).some((s) => s.store && s.id === sourceId && s.revision === sourceEntry.revision);
			if (fromProjectId === POOL_DESIGN_KEY) {
				for (const candidate of await listProjects(config)) {
					if (candidate.readonly) continue;
					const sameRevision = layerSources(root, candidate.id, true, new Map([[sourceId, sourceEntry.revision]]))
						.some((entry) => entry.store && entry.id === sourceId && entry.revision === sourceEntry.revision);
					if (sameRevision) mergePreviewCache(candidate.dir, fromDir, sourceEntry.revision);
				}
			}
			if (fromProjectId !== info.id) {
				copyMcpDesign(root, fromProjectId, info.id, sourceEntry.id, sourceEntry.revision, fromDir, info.dir);
			}
			setDesignRemoved(root, info.id, { id: sourceEntry.id }, false);
			const importedSource = layerSources(root, info.id).find((s) => s.store && s.id === sourceEntry.id);
			if (!importedSource) throw new Error('MCP 设计稿索引未发布');
			await buildEvidence(config, info, root, { designSource: importedSource.id });
			await rememberDesignSource(info, info.id, moduleId, importedSource);
			const selection = await recordMaterialSelection(info, moduleId, {
				path: `design/${importedSource.id}`, asset_hash: importedSource.revision, content_version: importedSource.revision,
				usage: 'design', source_project: fromProjectId === POOL_DESIGN_KEY ? '' : fromProjectId,
				source_path: `design/${importedSource.id}`, selected_by: String(body.selected_by || 'user')
			});
			return {
				project: info.id, path: `design/${importedSource.id}`, module: moduleId,
				reused: hadInTarget || fromProjectId === info.id,
				hash: importedSource.revision, content_version: importedSource.revision,
				selection_version: selection.version, usage: 'design'
			};
		}
		let sourceFile;
		let sourceProjectId = '';
		if (sourceStorage === 'inbox') {
			sourceFile = path.join(root, 'assets', 'inbox', relative);
		} else if (sourceStorage === 'global') {
			sourceFile = path.join(root, 'assets', 'global', relative);
		} else {
			sourceProjectId = String(body.source_project || body.project);
			const sourceInfo = await findProject(config, sourceProjectId);
			if (!sourceInfo) throw new Error('源项目不存在');
			sourceFile = path.join(sourceInfo.dir, relative);
		}
		if (!fsSync.existsSync(sourceFile)) throw new Error('资产池中找不到该资产');
		const hash = await fileHash(sourceFile);
		const expected = String(body.asset_hash || body.expected_hash || '');
		if (expected && expected !== hash) throw new Error('资产内容版本已变化，请刷新预览后重新导入');
		if (body.expected_version && String(body.expected_version) !== hash.slice(0, 18) && String(body.expected_version) !== hash) {
			throw new Error('资产内容版本已变化，请刷新预览后重新导入');
		}
		let projectPath = relative;
		let target = null;
		let created = false;
		if (sourceProjectId === info.id && sourceStorage === 'project') {
			target = (await projectAssets(info)).find((item) => item.path === relative);
			if (!target) throw new Error('项目资产不存在');
			projectPath = target.path;
		} else {
			target = await projectCopyByHash(info, hash);
			if (target) {
				projectPath = target.path;
			} else {
				const bucket = ['prd', 'signals', 'design', 'other'].includes(relative.split('/')[0]) ? relative.split('/')[0] : inferBucket(relative);
				const name = path.basename(relative);
				const dir = path.join(info.dir, bucket);
				await fs.mkdir(dir, { recursive: true });
				let dest = path.join(dir, name);
				if (fsSync.existsSync(dest)) dest = path.join(dir, `${hash.slice(0, 6)}-${name}`);
				await fs.copyFile(sourceFile, dest);
				projectPath = `${bucket}/${path.basename(dest)}`;
				target = { path: projectPath };
				created = true;
				await registerProjectAsset(info, projectPath, []);
			}
		}
		try {
			await updateProjectAssetTag(info, projectPath, moduleId, 'add');
			const usage = ['requirement', 'interface', 'design', 'reference'].includes(body.usage) ? body.usage
				: (['requirement', 'interface', 'design', 'reference'].includes(body.purpose) ? body.purpose : DEFAULT_USAGE(projectPath));
			const scope = await withModule(moduleId, () => loadArtifact(root, info.id, 'source-scope'));
			const previousScope = scope.items.find((entry) => entry.path === projectPath);
			if (scope.mode === 'selected' || previousScope || usage !== DEFAULT_USAGE(projectPath)) {
				if (previousScope?.role !== usage) await withModule(moduleId, () => saveArtifact(root, info.id, 'source-scope', {
					...scope, meta: { ...(scope.meta || {}), mode: scope.mode === 'selected' ? 'selected' : 'all' },
					items: [...scope.items.filter((entry) => entry.path !== projectPath), { ...previousScope, path: projectPath, role: usage }]
				}));
			}
			const selection = await recordMaterialSelection(info, moduleId, {
				path: projectPath, asset_hash: hash, content_version: hash.slice(0, 18),
				usage, source_project: sourceProjectId || '', source_path: relative, selected_by: String(body.selected_by || 'user')
			});
			return { project: info.id, path: projectPath, module: moduleId, reused: Boolean(target) && !created,
				hash, content_version: hash.slice(0, 18), selection_version: selection.version, usage };
		} catch (error) {
			if (created) {
				await fs.rm(path.join(info.dir, projectPath), { force: true }).catch(() => {});
				const doc = await readAssetTags();
				if (doc.projects?.[info.id]) { delete doc.projects[info.id][projectPath]; await writeAssetTags(doc); }
			}
			throw error;
		}
	};

	const resolveAssetRef = async (projectId, ref) => {
		const storage = String(ref?.storage || 'project');
		const relative = String(ref?.path || '');
		if (!relative || relative.includes('..')) throw new Error('非法资产路径');
		if (storage === 'inbox') return { storage, project_id: '', path: relative, file: path.join(root, 'assets', 'inbox', relative) };
		const info = await findProject(config, String(ref?.project_id || projectId));
		if (!info) throw new Error('项目不存在');
		return { storage, project_id: info.id, project_name: info.name, path: relative, file: path.join(info.dir, relative) };
	};
	const assetImpact = async (projectId, relative) => {
		const info = await findProject(config, projectId);
		const modules = [];
		for (const item of info?.modules || []) {
			const doc = await withModule(item.id, () => loadArtifact(root, projectId, 'source-scope'));
			const explicit = doc.mode === 'selected';
			modules.push({ id: item.id, name: item.name, visible: explicit ? doc.items.some((entry) => entry.path === relative) : true });
		}
		const evidence = await loadEvidenceAll(config, projectId, root).catch(() => ({ items: [] }));
		return { modules, evidence: evidence.items.filter((item) => item.source === relative).length };
	};
	const batchImportPlan = async (body) => {
		if (!body.project || !body.module) throw new Error('批量导入必须指定项目和模块');
		const info = await findProject(config, body.project);
		if (!info) throw new Error(`项目不存在：${body.project}`);
		const moduleId = resolveModule(info, body.module);
		const items = Array.isArray(body.items) ? body.items : [];
		const plans = [];
		for (const item of items) {
			const id = String(item.id || `${item.storage || 'inbox'}:${item.path || ''}`);
			const relative = String(item.path || '');
			const sourceStorage = String(item.storage || 'inbox');
			const sourceProject = String(item.source_project || body.project || '');
			try {
				if (!relative || relative.includes('..')) throw new Error('非法资产路径');
				if (sourceStorage === 'mcp-pool' || sourceStorage === 'mcp-project') {
					const sourceId = relative.replace(/^design\//, '');
					const fromProjectId = sourceStorage === 'mcp-pool' ? POOL_DESIGN_KEY : sourceProject;
					const sourceEntry = layerSources(root, fromProjectId).find((s) => s.store && s.id === sourceId);
					if (!sourceEntry) throw new Error('源 MCP 设计稿不存在');
					if (item.asset_hash && item.asset_hash !== sourceEntry.revision) throw new Error('内容版本已变化');
					const hasInTarget = layerSources(root, info.id).some((s) => s.store && s.id === sourceId && s.revision === sourceEntry.revision);
					const action = hasInTarget ? 'reuse' : 'copy';
					plans.push({
						id, path: `design/${sourceId}`, storage: sourceStorage,
						source_project: fromProjectId === POOL_DESIGN_KEY ? '' : fromProjectId, source_path: `design/${sourceId}`,
						hash: sourceEntry.revision, action,
						reason: action === 'reuse' ? '当前项目已有同版本 MCP 设计稿' : '从资产池分配 MCP 设计稿到当前模块'
					});
					continue;
				}
				const sourceInfo = sourceStorage === 'inbox' ? null : await findProject(config, sourceProject);
				const sourceFile = sourceStorage === 'inbox' ? path.join(root, 'assets', 'inbox', relative) : path.join(sourceInfo?.dir || '', relative);
				if (!fsSync.existsSync(sourceFile)) throw new Error('源资产不存在');
				const hash = await fileHash(sourceFile);
				if (item.asset_hash && item.asset_hash !== hash) throw new Error('内容版本已变化');
				const existingByHash = await projectCopyByHash(info, hash);
				const sameName = (await projectAssets(info)).find((asset) => asset.name === path.basename(relative));
				const action = existingByHash ? 'reuse' : sameName ? 'rename' : 'copy';
				plans.push({ id, path: existingByHash?.path || sameName?.path || '', storage: sourceStorage,
					source_project: sourceProject, source_path: relative, hash, action,
					reason: action === 'reuse' ? '当前项目已有同哈希副本' : action === 'rename' ? '同名不同内容，将改名复制' : '复制到当前项目' });
			} catch (error) {
				plans.push({ id, path: relative, storage: sourceStorage, source_project: sourceProject, source_path: relative,
					action: 'error', reason: error.message });
			}
		}
		return { info, moduleId, plans };
	};
	const modelContracts = async (projectId, facts, features, evidence) => {
		const doc = await loadArtifact(root, projectId, 'contracts');
		if (!doc.items.length) return [];
		const active = evidence ?? await scopedEvidence(projectId).catch(() => null);
		const conflicts = (await loadArtifact(root, projectId, 'conflicts')).items;
		const evidenceHashes = new Map((active?.items || []).map((item) => [item.id, item.sha256]));
		const affected = new Set(conflicts.filter((issue) => issue.status === 'open'
			|| issue.decision_sources?.some(({ id, sha256 }) => evidenceHashes.get(id) !== sha256))
			.flatMap((issue) => [issue.contract_id, issue.related?.id]).filter(Boolean));
		const overlaps = contractConflicts(doc.items);
		const featureIds = new Set(features.map((item) => item.feature_id));
		const transitions = new Map(loadStates(root, projectId).items.flatMap((machine) =>
			(machine.transitions || []).map((entry) => [entry.transition_id, machine.feature_id])));
		return doc.items.map((item) => item.status === 'approved' &&
			(!featureIds.has(item.feature_id) || overlaps.has(item.contract_id) || affected.has(item.contract_id)
				|| conflicts.some((issue) => (issue.contract_id === item.contract_id || issue.related?.id === item.contract_id) && issue.resolved_at > item.approved_at)
				|| (item.transition_ref && transitions.get(item.transition_ref) !== item.feature_id)
				|| !item.basis || item.basis !== contractBasis(item, facts, active?.items || []))
			? { ...item, status: 'stale' } : item);
	};

	const loadModel = async (projectId, downstream = {}) => {
		const [facts, features] = await Promise.all([
			loadArtifact(root, projectId, 'facts'),
			loadArtifact(root, projectId, 'features')
		]);
		const contracts = await modelContracts(projectId, facts.items, features.items);
		return buildEcsm(root, projectId, { facts, features, states: loadStates(root, projectId), bindings: loadBindings(root, projectId), ...downstream, contracts });
	};

	const requireFrozenModel = async (projectId) => {
		const frozen = frozenModel(root, projectId);
		if (!frozen?.inputs) throw new Error('请先在 ECSM 确认并冻结产品模型');
		if ((await loadModel(projectId)).digest !== frozen.digest) throw new Error('产品模型有修改，请重新确认并冻结');
		return frozen;
	};

	const changedStateSources = (model, states) => Object.entries({ facts: '事实', features: '功能点', bindings: '绑定' })
		.filter(([kind]) => {
			const source = states[`source_${kind}_digest`];
			return source && source !== digestOf(model.inputs[kind].items);
		}).map(([, label]) => label);

	const summarizeOutline = (outline, stale = false) => outline ? {
		status: outline.status, modelDigest: outline.source_ecsm_digest,
		sourceKind: outline.source_kind, stale,
		generatable: outline.items.filter(generatableScenario).length,
		rebuild: Boolean(outline.pending?.length || outline.empty?.length)
	} : null;

	const caseGaps = (projectId, item, revisions) => {
		const audited = auditFigureRefs(item, revisions);
		return missingInterfaceFigures(item, audited.valid.filter((figure) => {
			const image = caseFigurePath(root, projectId, figure);
			return image && fsSync.existsSync(image);
		}));
	};

	// 真实 UI 配图与信号/需求卡片分开统计，不把卡片算成界面覆盖。
	const UI_FIGURE_ROLES = new Set(['页面定位', '操作定位', '控件局部', '预期界面参考', '界面参考', '恢复入口']);

	// Manual approvals can follow independent review without changing the content it saw.
	const casesContentBaseline = (cases) => digestOf(cases.items.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => !REVIEW_FIELDS.includes(key)))));
	const reviewBasis = (review, cases) => review.cases_digest_kind === 'content' ? casesContentBaseline(cases) : digestOf(cases.items);

	const deliveryState = async (projectId, { points, cases, review }, model) => {
		const gaps = {};
		const covered = new Set(cases.items.map((item) => item.point_id));
		const revisions = await moduleDesignRevisions(projectId);
		for (const item of cases.items) {
			const missing = caseGaps(projectId, item, revisions);
			if (missing.length) gaps[item.case_id] = missing;
		}
		const runs = listRuns(root, projectId);
		const latestRun = runs.at(-1) || null;
		// 最近几次运行里仍未被覆盖的失败点与门禁退回点都保留：一次成功的局部分支重试不应抹掉其它缺口。
		const failureByPoint = new Map();
		const droppedByPoint = new Map();
		for (const run of [...runs].reverse().slice(0, 5)) {
			const detail = loadRun(root, projectId, run.run_id) || null;
			for (const drop of detail?.dropped_details || []) {
				const pointId = drop?.point_id;
				if (!pointId || covered.has(pointId) || droppedByPoint.has(pointId)) continue;
				droppedByPoint.set(pointId, {
					point_id: pointId,
					reason: String(drop.reason || ''),
					assertion_refs: Array.isArray(drop.assertion_refs) ? drop.assertion_refs : [],
					messages: Array.isArray(drop.messages) ? drop.messages : [],
					run_id: run.run_id
				});
			}
			for (const batch of detail?.batches || []) {
				for (const failure of batch.failed_points || []) {
					const pointId = failure?.point_id;
					if (!pointId || covered.has(pointId) || failureByPoint.has(pointId)) continue;
					failureByPoint.set(pointId, { point_id: pointId, batch: batch.index ?? null,
						error: String(failure.error || ''), run_id: run.run_id });
				}
			}
		}
		const failedPoints = [...failureByPoint.values()];
		const droppedPoints = [...droppedByPoint.values()];
		const pendingPointIds = (latestRun?.pending_ids || []).filter((pointId) => !covered.has(pointId));
		return {
			gaps,
			failedPoints,
			droppedPoints,
			pendingPointIds,
			withAuxiliaryImages: cases.items.filter((item) => (item.image_refs || []).some((figure) =>
				(!figure.revision || revisions.get(figure.source_id) === figure.revision) &&
				fsSync.existsSync(caseFigurePath(root, projectId, figure)))).length,
			withUiImages: cases.items.filter((item) => (item.image_refs || []).some((figure) => UI_FIGURE_ROLES.has(figure.role) &&
				(!figure.revision || revisions.get(figure.source_id) === figure.revision) &&
				fsSync.existsSync(caseFigurePath(root, projectId, figure)))).length,
			staleImages: Object.fromEntries(cases.items.flatMap((item) => {
				const stale = (item.image_refs || []).filter((figure) => figure.source_id && figure.revision && revisions.get(figure.source_id) !== figure.revision);
				return stale.length ? [[item.case_id, stale.map(({ file }) => file)]] : [];
			})),
			pointsPending: points.items.filter((item) => item.review_status !== 'approved').length,
			casesPending: cases.items.filter((item) => item.review_status !== 'approved').length,
			pointsStale: !model?.inputs || points.source_ecsm_digest !== model.digest,
			casesStale: !cases.source_points_digest || cases.source_points_digest !== digestOf(points.items) || cases.source_ecsm_digest !== model?.digest,
			reviewStale: Boolean((review.cases_digest || review.items.length) && review.cases_digest !== reviewBasis(review, cases)),
			missingCases: points.items.filter((point) => !covered.has(point.point_id)).length
		};
	};

	/** Every approval must still match the content it was granted for. */
	const loadProtocolContext = (projectId) => loadProjectProtocolContext({ root, projectId, hasCapability, declaredSource });

	const approvalAudit = (projectId, { points, cases }, factIds = new Set()) => {
		const reviews = loadReviews(root, projectId);
		const pointById = new Map(points.items.map((entry) => [entry.point_id, entry]));
		const proto = loadProtocolContext(projectId);
		const quality = evaluateCaseQuality(cases.items, {
			allCases: cases.items,
			points: points.items,
			pointById,
			factIds,
			reviews,
			casesDoc: cases,
			...proto
		});
		const stale = [];
		const unexpanded = [];
		const decisions = {};
		cases.items.forEach((item, index) => {
			const res = quality.results[index];
			const gate = res.gate;
			if (item.review_status === 'approved' && !res.approvalEligible) stale.push({ case_id: item.case_id, reasons: gate.reasons });
			if (isPointCopy(item, pointById.get(item.point_id))) unexpanded.push(item.case_id);
			const rec = reviews.items.find((entry) => entry.case_id === item.case_id && entry.case_digest === gate.case_digest);
			const dbcFindings = res.defects
				.filter((d) => String(d.code || '').startsWith('DBC_'))
				.map((d) => ({ code: d.code, field: d.field || 'signal', message: d.message }));
			decisions[item.case_id] = {
				rejected: Boolean(rec) && !PASS.has(rec.conclusion),
				conclusion: rec ? rec.conclusion : (item.review_status === 'approved' ? '记录失效' : ((item.needs_clarification || item.review_status === '待确认') ? '待确认' : '待评审')),
				comment: gate.ok ? (rec?.basis || '') : gate.reasons.join('；'),
				findings: [...(rec?.findings || []), ...dbcFindings],
				reviewer: rec?.reviewer || ''
			};
		});
		return { stale, unexpanded, reviewed: reviews.items.length, decisions, quality };
	};

	const branchOutlineStale = async (projectId, outline) => outline?.source_kind === 'branches' &&
		outline.source_branches_digest !== (await loadArtifact(root, projectId, 'branches')).digest;
	const staleBranchOutlineMessage = '大纲对应当前分支清单已过期，请重新生成大纲';
	const waitingDeferrals = (deferrals) => deferrals.filter((item) => item.status === 'pending' || item.status === 'open');
	const deliveryBlocker = ({ points, cases }, model, design, accounting, status) => {
		const outline = design.items[0];
		if (status.outlineBranchesStale) return { step: 'outline', message: staleBranchOutlineMessage };
		if (outline && (outline.status !== 'approved' || outline.source_ecsm_digest !== model.digest)) {
			return { step: 'outline', message: '请确认本轮范围并批准当前测试大纲。' };
		}
		if (outline && points.source_outline_digest !== design.digest) return { step: 'outline', message: '请从当前大纲生成测试点。' };
		if (accounting.some((row) => row.required && row.state === 'deferral_expired')) {
			return { step: 'outline', message: '存在已失效的延期申请，请重新评估或补齐测试点与用例。' };
		}
		if (accounting.some((row) => row.required && row.state === 'budget_exceeded')) {
			return { step: 'outline', message: '存在超预算未能生成的必测场景，请扩大预算或完成延期审批后再冻结。' };
		}
		if (accounting.some((row) => row.required && row.state === 'needs_evidence')) {
			return { step: 'outline', message: '存在证据不足的必测场景，请补充材料或完成延期审批。' };
		}
		const allDeferred = accounting.length > 0 && accounting.every((row) => row.state === 'deferred');
		if (status.pointsStale) return { step: 'points', message: '请按当前冻结模型生成测试点。' };
		if (status.pointsPending) return { step: 'points', message: '请先完成测试点评审。' };
		if (status.deferralsPending) return { step: 'outline', message: '请先核对本轮待确认的延期。' };
		if (allDeferred) return null;
		if (!cases.items.length || status.casesStale) return { step: 'cases', message: '请按本轮已批准的测试点生成用例。' };
		if (cases.items.some((item) => item.review_status !== 'approved')) return { step: 'cases', message: '请先完成用例评审。' };
		const missingCaseRows = accounting.filter((row) => row.required && (row.state === 'uncovered' || row.state === 'missing' || row.state === 'case_missing'));
		const incompleteCaseRows = accounting.filter((row) => row.required && (row.state === 'partial' || row.state === 'case_incomplete' || row.state === 'unassessed'));
		const needsFigures = designEvidenceApplicable();
		const gapCount = cases.items.filter((item) => status.gaps?.[item.case_id]).length;
		const blockedByCases = (!outline && status.missingCases) || missingCaseRows.length || incompleteCaseRows.length
			|| (needsFigures && gapCount > 0);
		if (blockedByCases) {
			const details = [];
			if (missingCaseRows.length) {
				const ids = missingCaseRows.map((row) => row.point_id || row.scenario_id || row.requirement).filter(Boolean);
				details.push(`未覆盖的必测场景/测试点 ${missingCaseRows.length} 个${ids.length ? `（${ids.slice(0, 5).join('、')}${ids.length > 5 ? ' 等' : ''}）` : ''}`);
			}
			if (incompleteCaseRows.length) details.push(`判据未全或未评估的用例 ${incompleteCaseRows.length} 条`);
			if (needsFigures && gapCount) details.push(`缺界面图 ${gapCount} 条`);
			const failures = (status.failedPoints || []).filter((entry) => missingCaseRows.some((row) => row.point_id === entry.point_id));
			const reason = failures.slice(0, 3).map((entry) => `${entry.point_id}（${String(entry.error || '').slice(0, 80)}）`).join('；');
			return { step: 'cases', message: `请补齐${details.length ? details.join('；') : '缺失的用例'}${reason ? `；生成失败：${reason}` : ''}。` };
		}
		if (status.approvals.stale.length) {
			return { step: 'cases', message: `有 ${status.approvals.stale.length} 条用例缺少本版本的有效裁决，请重新评审。` };
		}
		if (status.approvals.unexpanded.length) {
			return { step: 'cases', message: `有 ${status.approvals.unexpanded.length} 条用例只是复制测试点，请展开执行步骤。` };
		}
		const qStats = status.approvals?.quality?.stats;
		const sysDefects = status.approvals?.quality?.systemDefects || [];
		if (sysDefects.length > 0 || (qStats && qStats.error_count > 0)) {
			return { step: 'issues', message: '用例仍有校验错误或系统级阻断缺陷，请处理问题清单。' };
		}
		return null;
	};

	/** Raw body upload: the browser sends the file bytes, the name rides in a header. */
	const runUpload = async (req, res) => {
		const rejection = ctx.connection?.requestRejection?.(req);
		if (rejection !== undefined) {
			res.statusCode = rejection;
			res.end();
			return;
		}
		if (req.method !== 'POST') {
			sendJson(res, 405, { ok: false, error: '仅支持 POST' });
			return;
		}
		const projectId = String(req.headers['x-project'] || '');
		const requestedDir = String(req.headers['x-dir'] || '');
		const rawScope = String(req.headers['x-scope'] || 'project');
		const scope = ['global', 'project', 'module', 'pool'].includes(rawScope) ? rawScope : 'project';
		const moduleHeader = String(req.headers['x-module'] || '');
		const rawName = String(req.headers['x-filename'] || '');
		let name = '';
		try {
			name = decodeURIComponent(rawName).replace(/[\\/]/g, '_').trim();
		} catch {
			name = '';
		}
		if (name === '' || (scope !== 'global' && scope !== 'pool' && projectId === '')) {
			sendJson(res, 400, { ok: false, error: '缺少项目或文件名' });
			return;
		}
		const bucket = ['prd', 'signals', 'design', 'other'].includes(requestedDir) ? requestedDir : inferBucket(name);
		const info = scope === 'global' || scope === 'pool' ? null : await findProject(config, projectId);
		if (scope !== 'global' && scope !== 'pool' && !info) {
			sendJson(res, 404, { ok: false, error: '项目不存在' });
			return;
		}
		if (info?.readonly) {
			sendJson(res, 403, { ok: false, error: '只读项目不能上传' });
			return;
		}
		let base;
		if (scope === 'global') base = path.join(root, 'assets', 'global');
		else if (scope === 'pool') base = path.join(root, 'assets', 'inbox');
		else if (scope === 'module') {
			const moduleId = resolveModule(info, moduleHeader || undefined);
			if (!(info.modules || []).some((item) => item.id === moduleId)) {
				sendJson(res, 400, { ok: false, error: '模块不存在' });
				return;
			}
			base = path.join(info.dir, 'modules', moduleId, 'assets');
		} else base = info.dir;
		const dir = path.join(base, bucket);
		await fs.mkdir(dir, { recursive: true });
		const target = path.join(dir, name);
		const temporary = path.join(dir, '.' + crypto.randomUUID() + '.upload');
		const handle = await fs.open(temporary, 'wx');
		let bytes = 0;
		try {
			for await (const chunk of req) {
				bytes += chunk.length;
				if (bytes > 300 * 1024 * 1024) throw new Error('文件超过 300MB');
				await handle.write(chunk);
			}
		} catch (error) {
			await handle.close();
			await fs.unlink(temporary).catch(() => {});
			sendJson(res, 413, { ok: false, error: error instanceof Error ? error.message : '写入失败' });
			return;
		}
		await handle.close();
		const isPix = scope === 'project' && bucket === 'design' && /\.pix$/i.test(name);
		if (isPix && previewJobs.get(projectId)?.running) {
			await fs.unlink(temporary).catch(() => {});
			sendJson(res, 409, { ok: false, error: '项目正在解析或缓存截图，请完成后再上传设计稿' });
			return;
		}
		try {
			fsSync.renameSync(temporary, target);
		} catch (error) {
			await fs.unlink(temporary).catch(() => {});
			sendJson(res, 500, { ok: false, error: error.message });
			return;
		}
		if (projectId) {
			const uploadModule = moduleHeader || (info ? resolveModule(info) : '');
			activityFor(projectId, '上传资料', 'platform', '', undefined, uploadModule)('completed', `${bucket}/${name}`);
		}
		if (scope === 'project' && info) await registerProjectAsset(info, `${bucket}/${name}`, []).catch(() => {});
		if (isPix) startPreviews(info, projectId, name);
		sendJson(res, 200, { ok: true, state: { added: `${bucket}/${name}`, bytes, readonly: false, scope } });
	};

	const runChat = async (req, res) => {
		const rejection = ctx.connection?.requestRejection?.(req);
		if (rejection !== undefined) {
			res.statusCode = rejection;
			res.end();
			return;
		}
		if (req.method !== 'POST') {
			sendJson(res, 405, { ok: false, error: '仅支持 POST' });
			return;
		}
		const raw = await readBody(req);
		if (raw === null) {
			sendJson(res, 413, { ok: false, error: '请求体过大' });
			return;
		}
		let body;
		try {
			body = JSON.parse(raw || '{}');
		} catch {
			sendJson(res, 400, { ok: false, error: '请求不是合法 JSON' });
			return;
		}
		enterScope(await scopeRequest(body));
		enterSkillScope(root);
		const projectId = typeof body.project === 'string' ? body.project : '';
		const userMessage = typeof body.message === 'string' ? body.message.trim() : '';
		if (userMessage === '') {
			sendJson(res, 400, { ok: false, error: '缺少消息' });
			return;
		}

		res.statusCode = 200;
		res.setHeader('content-type', 'text/event-stream; charset=utf-8');
		res.setHeader('cache-control', 'no-cache, no-transform');
		res.setHeader('connection', 'keep-alive');
		res.setHeader('x-accel-buffering', 'no');
		const send = (event, data) => {
			if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		};
		const runId = `R-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
		const log = projectId ? createLog(config, projectId, runId) : null;
		const record = projectId ? activityFor(projectId, 'Agent 对话') : () => {};
		const activeTools = new Map();
		const emit = (event, data) => {
			send(event, data);
			if (log) log.write({ type: event, ...data });
			if (event === 'tool.start') {
				activeTools.set(data.callId, data.tool);
				record('tool', data.tool);
			} else if (event === 'tool.progress') {
				record('progress', data.label || '');
			} else if (event === 'tool.end') {
				record(data.ok ? 'tool_completed' : 'tool_failed', activeTools.get(data.callId));
				activeTools.delete(data.callId);
			} else if (event === 'gate.request') record('progress', '等待确认');
			else if (event === 'gate.answered') record('progress', '收到确认');
			else if (projectId) trackStream(record, event, data);
		};

		let callSeq = 0;
		const startedAt = Date.now();
		const MAX_SECONDS = Number(config?.maxRunSeconds) || 600;
		const MAX_TOOL_CALLS = Number(config?.maxToolCalls) || 30;
		let toolCalls = 0;
		try {
			const model = await resolveModel(ctx, config).catch((error) => {
				emit('error', { code: error.code || 'MODEL_UNAVAILABLE', message: error.message });
				return null;
			});
			if (!model) {
				res.end();
				return;
			}
			defaults = { provider: model.provider, model: model.model };
			emit('run.start', { runId, provider: model.provider, model: model.model });
			emit('user', { text: userMessage });

			if (!projectId) {
				const [allProjects, pool] = await Promise.all([
					listProjects(config).catch(() => []),
					poolAssetList().catch(() => null)
				]);
				const projLines = allProjects.map((p) => {
					const mods = (p.modules || []).map((m) => m.name || m.id).join('、') || '默认模块';
					return `- ${p.name}（${p.readonly ? '只读基准' : '可编辑'}，模块：${mods}，更新：${String(p.updatedAt || '').slice(0, 10) || '—'}）`;
				}).join('\n') || '暂无项目';
				const poolItems = Array.isArray(pool?.assets) ? pool.assets : [];
				const globalItems = Array.isArray(pool?.global) ? pool.global : [];
				const uiCtx = body.ui_context && typeof body.ui_context === 'object' ? body.ui_context : {};
				const uiDesc = uiCtx.view === 'assets' ? '全局资产库（支持分类卡片、MD/PDF/Excel/设计稿树状预览、上传与回收站）' : '项目与模块总览首页';
				const globalPrompt = [
					'你是 CTS 测试工作台的全局智能助手，负责解答跨项目概览、全局资产库资料以及工作台 UI 流程使用问题。',
					'请用简洁清晰的中文回答（支持标准 Markdown 排版），不要编造未在下方列出的项目或文件。',
					'',
					`【当前界面】${uiDesc}`,
					`【全部项目 (${allProjects.length})】\n${projLines}`,
					`【全局资产库】资产池共 ${poolItems.length} 项（代表资料：${poolItems.slice(0, 10).map((a) => a.name).join('、') || '无'}）；全局共享目录 ${globalItems.length} 项。`,
					'【工作台 4 阶段主流程】1. 资料范围与 UI 接入（选资料、接入即时设计/Pixso、解析证据）→ 2. 需求核对与基线冻结（产品事实/功能点/信号绑定/状态机/需求合同/冲突裁决与基线冻结）→ 3. 测试设计与用例（测试大纲与组合预算/测试点/测试用例与配图）→ 4. 质量体检与交付（信号审计/AI 审阅/绿灯签收/冻结交付包与多格式导出）。'
				].join('\n');
				let globalAnswer = '';
				for await (const chunk of model.llm.stream({
					provider: model.provider,
					model: model.model,
					maxTokens: 2000,
					reasoningEffort: 'off',
					messages: [
						message('system', globalPrompt),
						message('user', userMessage)
					]
				})) {
					if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
						globalAnswer += chunk.text;
						send('text.delta', { text: chunk.text });
					} else if (chunk?.type === 'finish') {
						const kind = chunk.reason?.kind || 'stop';
						if (kind === 'error' || kind === 'aborted') {
							throw Object.assign(new Error(chunk.reason?.failure?.message || `模型调用未完成（${kind}）`), {
								code: chunk.reason?.failure?.code || kind
							});
						}
					}
				}
				send('final', { text: globalAnswer });
				send('run.end', { runId });
				res.end();
				return;
			}

			// Ground every run in the inventory; it is cheap and always relevant.
			const callId = `t${++callSeq}`;
			emit('tool.start', { callId, tool: 'project.summary', input: { project: projectId } });
			const info = await summary(config, projectId);
			const infoText = `PRD ${info.counts.prd} · 信号 ${info.counts.signals} · 设计 ${info.counts.design} · 其他 ${info.counts.other}`;
			emit('tool.end', { callId, ok: true, summary: infoText, data: info });

			const evidenceIndex = await loadEvidence(config, projectId, root);
			const evidenceNote = evidenceIndex
				? `证据库已构建：${evidenceIndex.stats.items} 条（${evidenceIndex.stats.chars} 字），构建于 ${evidenceIndex.builtAt}`
				: '证据库尚未构建：先调用 evidence.build，否则 evidence.search 没有内容。';

			const activeModuleId = currentModule();
			const uiCtx = body.ui_context && typeof body.ui_context === 'object' ? body.ui_context : {};
			const currentLoaded = await withModule(activeModuleId, async () => {
				const [facts, points, cases, review] = await Promise.all(['facts', 'points', 'cases', 'review'].map((k) => loadArtifact(root, projectId, k)));
				return { facts, points, cases, review };
			}).catch(() => null);
			const liveCounts = {
				facts: currentLoaded?.facts?.items?.length || 0,
				points: currentLoaded?.points?.items?.length || 0,
				cases: currentLoaded?.cases?.items?.length || 0,
				reviewed: currentLoaded?.review?.items?.length || 0
			};
			const uiSummaryParts = [];
			if (uiCtx.view) uiSummaryParts.push(`当前视图=${uiCtx.view}`);
			if (uiCtx.tab) uiSummaryParts.push(`当前标签=${uiCtx.tab}`);
			if (uiCtx.selected?.id) uiSummaryParts.push(`当前选中=${uiCtx.selected.kind || ''}:${uiCtx.selected.id}`);
			if (Array.isArray(uiCtx.checkedIds) && uiCtx.checkedIds.length) uiSummaryParts.push(`已勾选 ${uiCtx.checkedIds.length} 项：${uiCtx.checkedIds.slice(0, 12).join(', ')}`);
			if (uiCtx.active_run?.label) {
				uiSummaryParts.push(`正在运行任务=${uiCtx.active_run.label}${uiCtx.active_run.run_id ? ` (run_id=${uiCtx.active_run.run_id})` : ''}`);
			}

			const messages = [
				message('system', `${SYSTEM}\n\n${COPILOT_TOOL_HELP}`),
				message('user', [
					`项目摘要：${infoText}`,
					`当前模块：${activeModuleId} · 已有事实 ${liveCounts.facts} / 测试点 ${liveCounts.points} / 用例 ${liveCounts.cases} / 已审 ${liveCounts.reviewed}`,
					uiSummaryParts.length ? `【当前界面上下文】${uiSummaryParts.join(' · ')}` : '',
					`文件：${JSON.stringify(info.files)}`,
					evidenceNote,
					'',
					`用户：${userMessage}`
				].filter(Boolean).join('\n'))
			];

			let answer = '';
			const CHAT_ROUNDS = Math.max(MAX_ROUNDS, 8);
			for (let round = 0; round < CHAT_ROUNDS; round += 1) {
				if (Date.now() - startedAt > MAX_SECONDS * 1000) {
					emit('budget', { limit: 'time', seconds: Math.round((Date.now() - startedAt) / 1000) });
					break;
				}
				if (toolCalls >= MAX_TOOL_CALLS) {
					emit('budget', { limit: 'tool_calls', calls: toolCalls });
					break;
				}
				let text = '';
				let streamingText = false;
				const display = (delta) => {
					answer += delta;
					send('text.delta', { text: delta });
					log.pushText(delta);
				};
				send('agent.status', { label: round === 0 ? '正在分析并规划…' : '正在整理回复…' });
				for await (const chunk of model.llm.stream({
					provider: model.provider,
					model: model.model,
					maxTokens: 2000,
					reasoningEffort: 'off',
					messages
				})) {
					if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
						if (streamingText) display(chunk.text);
						else {
							text += chunk.text;
							if (/^[^{\s]/.test(text.trimStart())) {
								streamingText = true;
								display(text);
								text = '';
							}
						}
					} else if (chunk?.type === 'finish') {
						const kind = chunk.reason?.kind || 'stop';
						if (kind === 'error' || kind === 'aborted') {
							throw Object.assign(new Error(chunk.reason?.failure?.message || `模型调用未完成（${kind}）`), {
								code: chunk.reason?.failure?.code || kind
							});
						}
					}
				}

				if (streamingText) break;
				let actions;
				try {
					actions = parseCopilotActions(text);
				} catch (error) {
					messages.push(message('user', `上轮工具请求格式有误，未执行：${error.message}。请按协议修正，或直接用中文回答。`));
					continue;
				}
				if (!actions.length) {
					if (text.trim()) display(text);
					break;
				}

				const replies = [];
				for (const action of actions) {
					if (toolCalls >= MAX_TOOL_CALLS) break;
					if (action.gate) {
						const gateId = `G-${crypto.randomBytes(4).toString('hex')}`;
						const question = String(action.gate.question || '').slice(0, 500);
						const options = Array.isArray(action.gate.options) ? action.gate.options.map((option) => String(option).slice(0, 120)).slice(0, 6) : [];
						emit('gate.request', { gateId, question, options });
						const answer = await new Promise((resolve) => {
							const timer = setTimeout(() => {
								pendingGates.delete(gateId);
								resolve('（用户超时未回答，请按最保守的假设继续，并在结论里标注该假设）');
							}, 15 * 60 * 1000);
							pendingGates.set(gateId, (value) => {
								clearTimeout(timer);
								pendingGates.delete(gateId);
								resolve(value);
							});
						});
						emit('gate.answered', { gateId, answer });
						replies.push(`用户回答：${answer}`);
						continue;
					}
					const patchDoc = action.tool === 'artifact.patch'
						? await loadArtifact(root, projectId, action.args.kind)
						: null;
					const patchIds = action.tool === 'artifact.patch' ? copilotPatchIds(action.args) : (action.args.case_ids || []);
					const touchesApproved = patchDoc?.items.some((item) =>
						item.review_status === 'approved' && patchIds.includes(item.case_id || item.point_id));
					const explicitIds = Array.isArray(uiCtx.checkedIds) ? uiCtx.checkedIds.filter((id) => typeof id === 'string') : [];
					if (uiCtx.selected?.id) explicitIds.push(uiCtx.selected.id);
					const requestedIds = new Set(userMessage.match(/[A-Za-z]+[-_]\d+(?:[-_][A-Za-z0-9]+)*/g) || []);
					const explicitTargets = patchIds.length > 0 && patchIds.every((id) => requestedIds.has(id) || explicitIds.includes(id));
					const confirmSpec = assessToolConfirmation(action.tool, action.args, { counts: liveCounts, explicitTargets, touchesApproved });
					let effectiveArgs = { ...(action.args || {}) };
					if (confirmSpec) {
						const gateId = `G-${crypto.randomBytes(4).toString('hex')}`;
						emit('gate.request', {
							gateId,
							kind: 'confirm_plan',
							title: confirmSpec.title,
							summary: confirmSpec.summary,
							question: confirmSpec.question,
							options: confirmSpec.options
						});
						const choice = await new Promise((resolve) => {
							const timer = setTimeout(() => {
								pendingGates.delete(gateId);
								resolve('取消');
							}, 15 * 60 * 1000);
							pendingGates.set(gateId, (value) => {
								clearTimeout(timer);
								pendingGates.delete(gateId);
								resolve(value);
							});
						});
						emit('gate.answered', { gateId, answer: choice });
						if (!confirmSpec.options.includes(choice) || choice === '取消') {
							replies.push(`用户取消了工具 ${action.tool} 的执行，请尊重用户决定并询问是否需要其他帮助。`);
							continue;
						}
						if (/标准模式/.test(String(choice))) effectiveArgs.coverage_mode = 'standard';
						if (/增量补跑/.test(String(choice))) effectiveArgs.replace = false;
						if (/前\s*3\s*条/.test(String(choice))) effectiveArgs.limit = 3;
						if (/前\s*20\s*条/.test(String(choice))) {
							effectiveArgs.case_ids = (currentLoaded?.cases?.items || []).slice(0, 20).map((c) => c.case_id);
						}
					}
					const toolId = `t${++callSeq}`;
					toolCalls += 1;
					emit('tool.start', { callId: toolId, tool: action.tool, input: effectiveArgs });
					let payload;
					let ok = true;
					try {
						payload = await runTool({
							projectId,
							moduleId: activeModuleId,
							name: action.tool,
							args: effectiveArgs,
							patchVersion: patchDoc?.version || 0,
							headers: req.headers || {},
							onProgress: (label) => emit('tool.progress', { callId: toolId, tool: action.tool, label })
						});
					} catch (error) {
						ok = false;
						payload = { error: error instanceof Error ? error.message : String(error) };
					}
					const undoMeta = payload?._undo || null;
					const downloadMeta = payload?._download || null;
					const mutated = Boolean(payload?._mutated);
					if (payload && typeof payload === 'object') {
						delete payload._undo;
						delete payload._download;
						delete payload._mutated;
					}
					const summaryLine = ok
						? (Array.isArray(payload?.hits) ? `${payload.hits.length} 条命中`
							: typeof payload?.changed_count === 'number' ? `已处理 ${payload.changed_count} 条`
							: typeof payload?.repaired_count === 'number' ? `已修复 ${payload.repaired_count} 条`
							: typeof payload?.cases === 'number' ? `已生成 ${payload.cases} 条用例`
							: payload?.filename ? `已导出 ${payload.filename}`
							: payload?.undone ? `已撤销：${payload.label || '上次修改'}`
							: action.tool === 'project.summary' ? '项目清单' : '已完成')
						: `失败：${payload.error}`;
					emit('tool.end', { callId: toolId, ok, summary: summaryLine, data: payload, meta: { undo: undoMeta, download: downloadMeta } });
					if (ok && (mutated || downloadMeta)) {
						emit('state.changed', { module: activeModuleId, tool: action.tool, undo: undoMeta, download: downloadMeta });
					}
					replies.push(`工具结果（${action.tool}）：\n${stringify(payload)}`);
				}

				// Keep the transcript user-only: durable assistant turns need adapter
				// replay metadata this host-side loop does not carry.
				messages.push(message('user', `${replies.join('\n\n')}\n\n继续；信息够了就直接回答（不要再用 JSON 输出工具或问题）。`));
			}

			log.flush();
			log.write({ type: 'final', text: answer });
			emit('run.end', { runId, chars: answer.length });
		} catch (error) {
			emit('error', { code: error.code || 'HOST_ERROR', message: error instanceof Error ? error.message : String(error) });
		} finally {
			res.end();
		}
	};


	async function refreshUiLinks(projectId, options = {}) {
		const info = await findProject(config, projectId);
		if (!info) return null;
		const [facts, contracts, points, cases, features] = await Promise.all(['facts', 'contracts', 'points', 'cases', 'features'].map((kind) => loadArtifact(root, projectId, kind)));
		if (!facts.items.length) return null;
		const result = deriveUi(root, projectId, { facts, contracts, points, cases, features }, options);
		const figureResults = [];
		let casesVersion = cases.version;
		if (options.figures && cases.items.length) {
			const index = loadUiIndex(root, projectId);
			const links = result.document;
			const allowedDesigns = await moduleDesignRevisions(projectId);
			const changed = new Map();
			for (const item of cases.items) {
				if (options.caseIds && !options.caseIds.has(item.case_id)) continue;
				const before = digestOf(item);
				try {
					const attached = await attachCaseFigures({ projectDir: info.dir, index, links, caseItem: item, allowedDesigns });
					figureResults.push(...(attached.results || []));
					if (before !== digestOf(item)) changed.set(item.case_id, { before, item });
				} catch (error) {
					figureResults.push({ case_id: item.case_id, status: 'failed', reason: String(error?.message || error) });
				}
			}
			if (changed.size) {
				const release = await acquireLock(root, moduleLockKey(projectId));
				try {
					const { items, version, updatedAt, digest, ...meta } = await loadArtifact(root, projectId, 'cases');
					if (!isFrozen(root, projectId)) {
						const merged = items.map((item) => {
							const update = changed.get(item.case_id);
							return update?.before === digestOf(item) ? update.item : item;
						});
						if (digestOf(items) !== digestOf(merged)) {
							casesVersion = (await saveArtifact(root, projectId, 'cases', { version, items: merged, meta })).version;
						}
					}
				} finally { await release(); }
			}
		}
		const coverageReport = uiCoverage(root, projectId, { contracts, points, cases });
		return { stats: { links: result.document.items.length, stale: result.stats?.stale || 0, review: result.stats?.review || 0 },
			figures: { attached: figureResults.filter((entry) => entry.status === 'attached').length,
				skipped: figureResults.filter((entry) => entry.status === 'skipped').length,
				failed: figureResults.filter((entry) => entry.status === 'failed').length },
			summary: coverageReport.stats, statusCounts: coverageReport.statusCounts, casesVersion };
	}

	const activeGenRuns = new Map();
	const runGenerate = async (req, res, persistedJob = false) => {
		const rejection = persistedJob ? undefined : ctx.connection?.requestRejection?.(req);
		if (rejection !== undefined) {
			res.statusCode = rejection;
			res.end();
			return;
		}
		const raw = await readBody(req);
		if (raw === null) {
			sendJson(res, 413, { ok: false, error: '请求体过大' });
			return;
		}
		let body;
		try {
			body = JSON.parse(raw || '{}');
		} catch {
			sendJson(res, 400, { ok: false, error: '请求不是合法 JSON' });
			return;
		}
		enterScope(await scopeRequest(body));
		enterSkillScope(root);
		const projectId = typeof body.project === 'string' ? body.project : '';
		const kind = typeof body.kind === 'string' ? body.kind : '';
		const forceWorker = body.worker === true;
		const maxBatchesOpt = Number(body.max_batches) > 0 ? Math.max(1, Math.round(Number(body.max_batches))) : 0;
		const sectionFilter = String(body.section_filter || '').trim().toLowerCase();
		const matchesSection = (value) => !sectionFilter || String(value || '').toLowerCase().includes(sectionFilter);
		if (projectId === '' || !['facts', 'features', 'states', 'contracts', 'points', 'cases'].includes(kind)) {
			sendJson(res, 400, { ok: false, error: '需要 project 与 kind（facts/points/cases）' });
			return;
		}

		res.statusCode = 200;
		res.setHeader('content-type', 'text/event-stream; charset=utf-8');
		res.setHeader('cache-control', 'no-cache, no-transform');
		res.setHeader('connection', 'keep-alive');
		res.setHeader('x-accel-buffering', 'no');
		const runId = body._job_id ? String(body._job_id) : `G-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 4)}`;
		activeGenRuns.set(runId, { steering_notes: [], pauseRequested: false, lastSteerNotified: 0 });
		const isRunPaused = () => Boolean(activeGenRuns.get(runId)?.pauseRequested || (body._job_id && isJobPauseRequested(String(body._job_id))));
		const currentSteerNotes = () => {
			const mem = activeGenRuns.get(runId)?.steering_notes || [];
			const jobNotes = body._job_id ? getJobSteeringNotes(root, projectId, String(body._job_id)) : [];
			return mem.length >= jobNotes.length ? mem : jobNotes;
		};
		const formatSteerAndNotify = (batchIndex) => {
			const notes = currentSteerNotes();
			const state = activeGenRuns.get(runId);
			if (state && notes.length > state.lastSteerNotified) {
				state.lastSteerNotified = notes.length;
				send('steer.applied', { batch: batchIndex, count: notes.length, latest: notes.at(-1)?.text || '' });
			}
			return notes.length ? '【用户中途纠偏指令（最高优先级，从本批起严格执行）】\n' + notes.map((n) => `- ${n.text}`).join('\n') : '';
		};
		const role = authorRole(kind);
		const instructions = ROLE_INSTRUCTIONS[role] + ' 输出以本阶段明确给出的任务和 JSON 格式为准。\n\n';
		const author = (model, prompt, maxTokens) => collect(model, instructions
			+ (['features', 'states', 'contracts'].includes(kind) ? compose(STAGE_SKILLS[kind], prompt) : prompt), maxTokens);
		const record = activityFor(projectId, GENERATION_LABELS[kind], role, kind);
		let aborted = false;
		const heartbeat = setInterval(() => {
			if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
		}, 15000);
		heartbeat.unref();
		res.once('close', () => {
			if (!res.writableEnded) aborted = true;
			clearInterval(heartbeat);
		});
		const send = (event, data) => {
			trackStream(record, event, data);
			if (event === 'worker') record('tool', data.tool);
			if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		};
		try {
			assertWritable(projectId);
			const projectInfo = await findProject(config, projectId);
			if (!projectInfo) throw new Error(`项目不存在：${projectId}`);
			send('run.start', { kind, run_id: runId });
			const fastTrackFacts = body.source_mode === 'facts';
			const frozen = !fastTrackFacts && body.draft === false && ['points', 'cases'].includes(kind) ? await requireFrozenModel(projectId) : null;
			const outline = frozen ? await loadArtifact(root, projectId, 'outline') : null;
			if (!fastTrackFacts && body.require_outline === true && !outline?.items.length) throw new Error('请先生成并批准测试大纲');
			if (body.outline_digest && (!outline?.digest || outline.digest !== body.outline_digest)) throw new Error('测试大纲已变化，请刷新');
			if (await branchOutlineStale(projectId, outline?.items[0])) throw new Error(staleBranchOutlineMessage);
			const fromBranches = !fastTrackFacts && kind === 'points' && body.from_branches === true;
			// 显式分支请求或快速事实轨优先：冻结模型里存在旧合同不代表本轮要走合同入口。
			const fromContracts = !fastTrackFacts && kind === 'points' && !fromBranches && Boolean(frozen && (body.from_contracts === true || frozen.inputs.contracts));
			const model = fromContracts || fromBranches || (kind === 'points' && outline?.items.length) ? null : await resolveModel(ctx, config);
			send('run.start', { runId, kind, role, provider: model?.provider, model: model?.model,
				instructions_digest: digestOf(instructions), skill: STAGE_SKILLS[kind], skill_version: skillDigests()[STAGE_SKILLS[kind]] });

			if (kind === 'contracts') {
				const [facts, features, doc, evidence] = await Promise.all([
					loadArtifact(root, projectId, 'facts'), loadArtifact(root, projectId, 'features'),
					loadArtifact(root, projectId, 'contracts'), scopedEvidence(projectId)
				]);
				const bindings = loadBindings(root, projectId);
				const statesDoc = loadStates(root, projectId);
				const machineByFeature = new Map((statesDoc.items || []).map((m) => [m.feature_id, m]));
				const validTransitionsByFeature = new Map((statesDoc.items || []).map((m) => [
					m.feature_id,
					new Set((m.transitions || []).map((t) => t?.transition_id).filter(Boolean))
				]));
				const sanitizeTransitionRef = (featureId, ref) => {
					const r = typeof ref === 'string' ? ref.trim() : '';
					return (r && validTransitionsByFeature.get(featureId)?.has(r)) ? r : '';
				};
				const ids = new Set(Array.isArray(body.feature_ids) ? body.feature_ids : []);
				const selected = features.items.filter((item) => ids.has(item.feature_id));
				if (!selected.length || selected.length !== ids.size) throw new Error('请选择要整理的功能');
				const active = new Set(evidence.items.filter((item) => !item.validity || item.validity === 'active').map((item) => item.id));
				const factById = new Map(facts.items.filter((item) => item.evidence_refs?.length && item.evidence_refs.every((id) => active.has(id)))
					.map((item) => [item.fact_id, item]));
				const signalBundle = buildSignalIndex(projectInfo.dir, { enabledSources: enabledProtocolSources() });
				const signalIndex = signalBundle.index;
				const lookupBoundMeta = (name, target) => {
					const exact = signalBundle.byExact?.get(String(name || '')) || [];
					if (exact.length === 1) return exact[0];
					if (exact.length > 1 && target?.message_id) {
						const byMsg = exact.find((e) => e.message_id === target.message_id || e.message === target.message);
						if (byMsg) return byMsg;
					}
					const normHit = signalIndex.get(String(name || '').replace(/[\s_\-]/g, '').toLowerCase());
					return normHit && !normHit.ambiguous ? normHit : null;
				};
				const bindingsFor = (factList) => {
					const factSet = new Set(factList.map((item) => item.fact_id));
					const controls = [];
					const signals = [];
					for (const b of bindings.items || []) {
						if (b.status !== 'bound' || !b.target) continue;
						if (!(b.subject?.fact_ids || []).some((id) => factSet.has(id))) continue;
						if (b.kind === 'control') controls.push({ name: b.subject.name, page: b.target.page || b.subject.page || '' });
						if (b.kind === 'signal') {
							const meta = lookupBoundMeta(b.subject.name, b.target);
							signals.push({
								name: b.subject.name, message: b.target.message, message_id: b.target.message_id,
								direction: meta?.transmitter ? directionOf(meta.transmitter) : '',
								value_table: meta?.valueDesc || b.target.valueDesc || ''
							});
						}
					}
					return { controls, signals };
				};
				const selectedIds = new Set(selected.map((item) => item.feature_id));
				const isProtectedContract = (prior) => prior.status === 'approved' || Boolean(prior.edited_at) || Boolean(prior.human_edited);
				const fullModuleReplace = body.replace === true && body.replace_scope === 'module' && body.force_overwrite_approved === true;
				// 局部重跑保护：默认仅替换选中功能的机器草稿，保护未选中功能及选中功能内的已批准/人工编辑合同。
				const items = fullModuleReplace
					? []
					: doc.items.filter((prior) => !selectedIds.has(prior.feature_id) || isProtectedContract(prior));
				let newlyAcceptedCount = 0;
				const seenFull = new Map();
				const seenTitle = new Set();
				const duplicateTitleHints = [];
				const dedupeConflicts = [];
				for (const prior of items) {
					const { fullKey, titleKey } = contractDedupeKey(prior);
					seenFull.set(fullKey, {
						contract: prior,
						obKey: contractObligationSetKey(prior, { facts: facts.items, evidence: evidence.items })
					});
					if (titleKey) seenTitle.add(titleKey);
				}
				const CONTRACT_PROMPT_VERSION = 'r2-atomic-contract-v7';
				const DOC_CONTRACT_RE = /原文文档|本版原文|章节.*不再出现|修订记录.*表述|功能清单.*支持标记|表格中.*支持标记|功能支持范围核验|枚举取值定义|有效范围定义|基线核对/;
				const VAGUE_EXP_RE = /根据.{1,12}调节|相应(?:变化|调整|更新)|正常显示|正常播放|符合预期|无异常/;
				const CONCRETE_VAL_RE = /\d|开启|关闭|白天|黑夜|选中|未选中|置灰|弹出|消失|不显示|不再出现|切换为|变为|暂停|恢复|失败|成功|Toast|提示|0x[0-9a-f]+/i;
				let filteredContractCount = 0;
				let retriedContractCount = 0;
				let repairedContractCount = 0;
				let transitionsExpandedCount = 0;
				const evById = new Map(evidence.items.map((e) => [e.id, e]));
				const quoteRule = '标明仅限 source_quotes 时，判据 quote 只能连续逐字摘自本条 fact_refs 对应的单条 source_quotes，与该条 evidence_id 配对。不同片段分别引用，不得拼接、截断关键条件或借用同块其他事实。缺少依据时填写 unresolved。存在 revision_constraints 时，相关行为留待裁决。\n';
				const evidenceForBatch = (subBatch) => {
					const rows = [];
					const seenEv = new Set();
					for (const f of subBatch) {
						for (const eid of f.evidence_refs || []) {
							if (seenEv.has(eid)) continue;
							seenEv.add(eid);
							const ev = evById.get(eid);
							if (!ev) continue;
							rows.push({
								id: ev.id,
								source: ev.source,
								location: ev.location,
								version: ev.source_version || ev.sha256 || '',
								...(ev.fragments ? { 引文来源: '仅限关联事实的 source_quotes' } : { text: ev.text || '' }),
								...(ev.revision_constraints?.length ? { revision_constraints: ev.revision_constraints } : {})
							});
						}
					}
					return rows;
				};
				const normalizeContracts = (parsed) => {
					if (Array.isArray(parsed)) return { contracts: parsed };
					if (Array.isArray(parsed?.contracts)) return parsed;
					if (Array.isArray(parsed?.items)) return { contracts: parsed.items };
					return null;
				};
				// 通用设计展开线索（L2-1 状态转移 / L2-2 多入口 / L2-3 量化边界与异常恢复，0 业务硬编码）
				const buildExpansionHints = (feature, subBatch) => {
					const lines = [];
					const boundaryFacts = subBatch.filter((f) => f.type === 'criterion'
						|| /(?:\d+\s*[-~～至]\s*\d+|最大|最小|上限|下限|步进|超过|不少于|不超过|为空|首|尾|超长|字节|字符|超时|\d+\s*(?:s|ms|秒|毫秒|%))/i.test(String(f.statement || '')));
					if (boundaryFacts.length) {
						lines.push('【边界与量化展开提示】以下事实包含数值区间/长度/时限或极值约束：'
							+ boundaryFacts.map((f) => f.fact_id).join('、')
							+ '。若原文明确给出了下界、上界、空态/首尾或超长时的预期表现，请拆分为独立需求合同（严禁编造原文未规定的越界预期）。');
					}
					const multiEntryFacts = subBatch.filter((f) => /(?:支持.{0,12}(?:或|及|、).{0,12}(?:触发|操作|方式|入口|控制)|方式一|方式二|快捷入口|物理按键|语音|方控|浮窗|下拉|手动.{0,6}(?:或|\/).{0,6}自动)/.test(String(f.statement || '')));
					if (multiEntryFacts.length) {
						lines.push('【多入口展开提示】以下事实包含多个独立触发入口或交互方式：'
							+ multiEntryFacts.map((f) => f.fact_id).join('、')
							+ '。请按原文明确列举的每个独立触发入口各自拆分为独立需求合同，并将对应入口名称显式写入各自的 trigger。');
					}
					const recoveryFacts = subBatch.filter((f) => /(?:异常|断开|拔出|超时|失败|中断|打断|恢复|重连|重新连接|重启|断电|记忆|复位|恢复出厂)/.test(String(f.statement || '')));
					if (recoveryFacts.length) {
						lines.push('【异常与恢复闭环展开提示】以下事实涉及异常中断、恢复或记忆行为：'
							+ recoveryFacts.map((f) => f.fact_id).join('、')
							+ '。若原文同时定义了异常进入表现与异常解除/恢复后的表现，请拆成成对的独立合同。');
					}
					const machine = machineByFeature.get(feature.feature_id);
					if (machine?.transitions?.length) {
						const stateNameById = new Map((machine.states || []).map((s) => [s.state_id, s.name || s.state_id]));
						const tSummary = machine.transitions.slice(0, 12).map((t) =>
							`${t.transition_id}: ${stateNameById.get(t.from) || t.from} --[${t.trigger || ''}]--> ${stateNameById.get(t.to) || t.to}`
						).join('；');
						lines.push(`【状态转移参考】本功能已推导状态转移：${tSummary}。对应合同请在 transition_ref 填入匹配的 transition_id。`);
					}
					return lines.join('\n');
				};
				// 共享的 1 次合同确定性预检与自动语义回炉（供主合同批次与状态转移补全批次共用）
				const repairContractEntries = async (feature, batch, rawContracts, contextLines) => {
					if (!Array.isArray(rawContracts) || rawContracts.length === 0) return rawContracts;
					const valid = new Set(batch.map((item) => item.fact_id));
					const inspectEntry = (entry) => {
						if (!entry?.title || !entry.fact_refs?.length || !Array.isArray(entry.fact_refs) || !entry.fact_refs.every((id) => valid.has(id))) return null;
						const hasBehavioralFact = entry.fact_refs.some((id) => {
							const ft = factById.get(id)?.type;
							return ft && ft !== 'signal' && ft !== 'scope';
						});
						if (!hasBehavioralFact || DOC_CONTRACT_RE.test(`${entry.title}\n${entry.trigger || ''}\n${entry.expected || ''}`)) return null;
						const sanitized = { ...entry, transition_ref: sanitizeTransitionRef(feature.feature_id, entry.transition_ref) };
						const prepared = prepareGeneratedContract(sanitized, facts.items, evidence.items, { validFactIds: valid });
						const checked = editContract(null, { ...prepared, feature_id: feature.feature_id }, selected, facts.items, evidence.items, false, statesDoc.items || []);
						const reasons = [
							...(Array.isArray(checked.blocking_reasons) ? checked.blocking_reasons : []),
							...(Array.isArray(checked.missing_fields) ? checked.missing_fields.map((f) => `缺少${f}`) : [])
						];
						return { prepared, checked, reasons, defectCount: reasons.length };
					};
					const normScenarioPart = (s) => String(s || '').normalize('NFKC').replace(/[\s，,。；;：:、()（）【】[\]「」“”"'！!？?]/g, '').toLowerCase();
					const scenarioSlotKey = (entry) => {
						const c = normScenarioPart(entry?.condition);
						const t = normScenarioPart(entry?.trigger);
						if (!c || !t) return '';
						return JSON.stringify([feature.feature_id, c, t, sanitizeTransitionRef(feature.feature_id, entry?.transition_ref)]);
					};
					const seenScenarioSlots = new Map();
					const defectiveEntries = [];
					rawContracts.forEach((entry, idx) => {
						const diag = inspectEntry(entry);
						if (!diag) return;
						const reasons = [...diag.reasons];
						const slotKey = scenarioSlotKey(entry);
						if (slotKey) {
							const prevSlot = seenScenarioSlots.get(slotKey);
							if (prevSlot) {
								reasons.push(`与同功能合同[${prevSlot.index}]「${prevSlot.title}」的 condition 和 trigger 完全相同，若属同一触发下的多个同时结果请合并进[${prevSlot.index}]的 expected_items，若属不同参数/档位/分支请将差异条件显式补进各自的 condition 或 trigger`);
							} else {
								seenScenarioSlots.set(slotKey, { index: idx, title: entry.title });
							}
						}
						if (diag.checked.blocking || reasons.length > 0) {
							defectiveEntries.push({ index: idx, contract: entry, errors: reasons, defectCount: reasons.length });
						}
					});
					if (defectiveEntries.length === 0) return rawContracts;
					retriedContractCount += defectiveEntries.length;
					const evRows = evidenceForBatch(batch);
					const repairOut = await author(model,
						'【合同质量门禁回炉】下面功能「' + feature.name + '」有 ' + defectiveEntries.length + ' 条需求合同未通过确定性质量门禁。请严格按每条给出的报错原因逐条修正：\n'
						+ '1) 若报错为复合对象（含 /、与、和、或顿号）：请拆成多条单一具体可观察对象的 expected_items，并各自填写对应逐字 quote；若原本误把页面名称填入 object，请改为真正被观察的提示/控件/列表名。\n'
						+ '2) 若报错为引文未绑定、未逐字命中或缺 quote，请核对事实与原文。' + quoteRule
						+ '3) 若报错为缺少前置条件（condition）：优先继承关联原文章节公共前置条件或对应事实中的初始状态填入。\n'
						+ '4) 若报错为 kind 标为 can_* 但缺少协议信号标识符：纯界面或本地状态请改标 ui_immediate 或 ui_feedback。\n'
						+ '5) 若报错为与同批合同的 condition 和 trigger 完全相同：若属同一触发下的多对象同时结果，请把其 expected_items 合并到原合同中（返回 {"index":原序号,"action":"merge_into","target_index":被并入序号,"contract":合并后完整合同}）；若属不同参数/档位/分支，请把具体差异条件显式补进各自的 condition 或 trigger。\n'
						+ '6) 若报错为证据引用「E-xxx」不属于所关联事实「F-xxx」的真实证据：请在下方关联事实列表中查找 evidence_refs 实际包含该 E-xxx 的正确 fact_id，同步补充或替换进合同顶层及该 expected_items 的 fact_refs（保留已命中的真实 evidence_refs 与逐字 quote）。\n'
						+ '7) 若原文确实不足以确认或无法安全拆分，请保留 unresolved 说明具体缺口，严禁编造。\n'
						+ '只返回修复后的条目 JSON：{"repairs":[{"index":原序号,"contract":{...}}]}\n'
						+ (contextLines ? contextLines + '\n' : '')
						+ (evRows.length ? '关联证据原文：' + JSON.stringify(evRows) + '\n' : '')
						+ '关联事实：' + JSON.stringify(batch) + '\n'
						+ '待修复条目与报错原因：' + JSON.stringify(defectiveEntries.map(({ index: idx, contract, errors }) => ({ index: idx, errors, contract }))), 8000);
					const repairParsed = parseJson(repairOut);
					const repairList = Array.isArray(repairParsed?.repairs) ? repairParsed.repairs : (Array.isArray(repairParsed) ? repairParsed : []);
					const mergedOutIndices = new Set();
					for (const rep of repairList) {
						const targetIdx = rep?.index;
						const fixed = rep?.contract;
						if (!Number.isInteger(targetIdx) || !fixed || targetIdx < 0 || targetIdx >= rawContracts.length) continue;
						const prevDefect = defectiveEntries.find((d) => d.index === targetIdx);
						if (!prevDefect) continue;
						if (rep?.action === 'merge_into' && Number.isInteger(rep?.target_index) && rep.target_index >= 0 && rep.target_index < rawContracts.length && rep.target_index !== targetIdx) {
							const nextDiag = inspectEntry(fixed);
							if (nextDiag && !nextDiag.checked.blocking && nextDiag.defectCount === 0) {
								rawContracts[rep.target_index] = fixed;
								mergedOutIndices.add(targetIdx);
								repairedContractCount += 1;
							}
							continue;
						}
						const nextDiag = inspectEntry(fixed);
						if (!nextDiag) continue;
						const newSlotKey = scenarioSlotKey(fixed);
						const priorOther = rawContracts.find((c, ci) => ci < targetIdx && !mergedOutIndices.has(ci) && scenarioSlotKey(c) === newSlotKey);
						const nextDefectCount = nextDiag.defectCount + (newSlotKey && priorOther ? 1 : 0);
						if (nextDefectCount < prevDefect.defectCount || (!nextDiag.checked.blocking && nextDefectCount === 0)) {
							rawContracts[targetIdx] = fixed;
							repairedContractCount += 1;
						}
					}
					return mergedOutIndices.size > 0 ? rawContracts.filter((_, idx) => !mergedOutIndices.has(idx)) : rawContracts;
				};
				// 共享的合同核验、部分阻塞隔离拆分与去重入库逻辑
				const acceptGeneratedContracts = (feature, batch, raw, isTransitionPass = false) => {
					const valid = new Set(batch.map((item) => item.fact_id));
					let addedInCall = 0;
					for (const rawEntry of raw?.contracts || []) {
						if (!rawEntry?.title || !rawEntry.fact_refs?.length || !Array.isArray(rawEntry.fact_refs) || !rawEntry.fact_refs.every((id) => valid.has(id))) continue;
						const hasBehavioralFact = rawEntry.fact_refs.some((id) => {
							const ft = factById.get(id)?.type;
							return ft && ft !== 'signal' && ft !== 'scope';
						});
						if (!hasBehavioralFact || DOC_CONTRACT_RE.test(`${rawEntry.title}\n${rawEntry.trigger || ''}\n${rawEntry.expected || ''}`)) {
							filteredContractCount++;
							continue;
						}
						const entry = { ...rawEntry, transition_ref: sanitizeTransitionRef(feature.feature_id, rawEntry.transition_ref) };
						const prepared = prepareGeneratedContract(entry, facts.items, evidence.items, { validFactIds: valid });
						const item = editContract(null, { ...prepared, feature_id: feature.feature_id }, selected, facts.items, evidence.items, false, statesDoc.items || []);
						const candidateItems = [];
						if (item.blocking && !item.dedupe_conflict && (!item.missing_fields || item.missing_fields.length === 0)
							&& item.obligation_contract === 'v2' && Array.isArray(item.expected_items) && item.expected_items.length > 1) {
							const cleanObs = item.expected_items.filter((e) => e && !e.blocking && e.source_verified !== false);
							const blockedObs = item.expected_items.filter((e) => e && (e.blocking || e.source_verified === false));
							if (cleanObs.length > 0 && blockedObs.length > 0) {
								const cleanEntry = {
									...entry,
									expected: '',
									expected_items: cleanObs.map(({ id: _i, obligation_id: _o, semantic_digest: _s, ...rest }) => rest)
								};
								const blockedEntry = {
									...entry,
									title: `${entry.title}（待确认项拆分）`,
									expected: '',
									expected_items: blockedObs.map(({ id: _i, obligation_id: _o, semantic_digest: _s, ...rest }) => rest)
								};
								const cleanPrep = prepareGeneratedContract(cleanEntry, facts.items, evidence.items, { validFactIds: valid });
								const blockedPrep = prepareGeneratedContract(blockedEntry, facts.items, evidence.items, { validFactIds: valid });
								candidateItems.push(
									editContract(null, { ...cleanPrep, feature_id: feature.feature_id }, selected, facts.items, evidence.items, false, statesDoc.items || []),
									editContract(null, { ...blockedPrep, feature_id: feature.feature_id }, selected, facts.items, evidence.items, false, statesDoc.items || [])
								);
							}
						}
						if (candidateItems.length === 0) candidateItems.push(item);
						for (const curItem of candidateItems) {
							const isVague = VAGUE_EXP_RE.test(curItem.expected) && !CONCRETE_VAL_RE.test(curItem.expected.replace(VAGUE_EXP_RE, ''));
							if (!curItem.blocking && isVague && items.some((prior) => prior.feature_id === curItem.feature_id
								&& prior.trigger.replace(/\s+/g, '') === curItem.trigger.replace(/\s+/g, '')
								&& !VAGUE_EXP_RE.test(prior.expected))) {
								filteredContractCount++;
								continue;
							}
							const { fullKey, titleKey } = contractDedupeKey(curItem);
							const curObKey = contractObligationSetKey(curItem, { facts: facts.items, evidence: evidence.items });
							const prev = seenFull.get(fullKey);
							if (prev) {
								if (prev.obKey === curObKey) continue;
								if (isTransitionPass) continue; // 状态转移补全遇到已存在同键合同时不制造冲突副本
								markContractDedupeConflict(curItem, prev.contract);
								dedupeConflicts.push({
									feature_id: curItem.feature_id,
									contract_id: curItem.contract_id,
									conflicting_contract_id: prev.contract?.contract_id || '',
									title: curItem.title,
									message: curItem.dedupe_conflict?.message || ''
								});
							} else {
								seenFull.set(fullKey, { contract: curItem, obKey: curObKey });
							}
							if (titleKey) {
								if (seenTitle.has(titleKey)) duplicateTitleHints.push({ feature_id: curItem.feature_id, title: curItem.title });
								seenTitle.add(titleKey);
							}
							items.push(curItem);
							newlyAcceptedCount += 1;
							addedInCall += 1;
						}
					}
					if (isTransitionPass) transitionsExpandedCount += addedInCall;
					send('artifact.updated', { kind: 'contracts', count: items.length });
				};
				const evidenceDigest = digestOf(evidence.items);
				const inputDigest = digestOf([CONTRACT_PROMPT_VERSION, evidenceDigest, facts.digest, features.digest, statesDoc.digest || '', doc.version,
					model.provider, model.model, instructions, skillDigests()[STAGE_SKILLS[kind]], selected.map((item) => item.feature_id)]);
				const cacheDir = path.join(root, 'artifacts', projectId, currentModule(), 'contract-drafts', inputDigest);
				await fs.mkdir(cacheDir, { recursive: true });
				const contractTasks = [];
				for (const feature of selected) {
					const source = feature.fact_refs.map((id) => factById.get(id)).filter(Boolean);
					// 纯 signal/scope 事实不单独生成需求合同，仅作其他功能的上下文参考。
					if (!source.some((f) => f.type !== 'signal' && f.type !== 'scope')) continue;
					for (const batch of chunk(source, 8)) contractTasks.push({ feature, batch });
				}
				const genConcurrency = Math.max(1, Math.min(GEN_CONCURRENCY_CAP, Math.round(Number(body.concurrency) || GEN_CONCURRENCY_DEFAULT)));
				await runPool(contractTasks, genConcurrency, async ({ feature, batch }, index) => {
					send('phase', { step: index + 1, total: contractTasks.length, label: '整理需求 · ' + feature.name });
					const cache = path.join(cacheDir, digestOf([feature.feature_id, batch]) + '.json');
					let raw = await fs.readFile(cache, 'utf8').then(JSON.parse).catch(() => null);
					const fromCache = Boolean(raw);
					const boundCtx = bindingsFor(batch);
					const sharedPrecondLines = [];
					const seenEvPre = new Set();
					for (const f of batch) {
						for (const eid of f.evidence_refs || []) {
							if (seenEvPre.has(eid)) continue;
							seenEvPre.add(eid);
							const evText = String(evById.get(eid)?.text || '');
							for (const m of evText.matchAll(/^[^\n]*(?:前置条件|前提条件|前提|使用条件|适用条件)[:：\s]+[^\n]+$/gm)) {
								const clean = m[0].trim();
								if (clean && !sharedPrecondLines.includes(clean)) sharedPrecondLines.push(clean);
							}
						}
					}
					const precondHint = sharedPrecondLines.join('；').slice(0, 300);
					const expansionHint = buildExpansionHints(feature, batch);
					const contextLines = [
						precondHint ? `关联原文章节公共前置条件参考（若适用于本功能请继承填入 condition，不要留空）：${precondHint}` : '',
						expansionHint,
						boundCtx.controls.length ? '已确认控件参考：' + JSON.stringify(boundCtx.controls) : '',
						boundCtx.signals.length ? '已确认信号参考（含方向与枚举，不得把反馈当请求）：' + JSON.stringify(boundCtx.signals) : ''
					].filter(Boolean).join('\n');
					const runContractBatch = async (subBatch) => {
						const evRows = evidenceForBatch(subBatch);
						const rawOut = await author(model,
							'将下面功能「' + feature.name + '」的事实拆成独立、可观察的需求合同并充分展开（一条合同对应一个独立的前置条件+触发/事件+可观察预期分支）。\n'
							+ quoteRule + '依据多个表格单元格时保留行列语义，不得把解释或计算结果当成原文。\n'
							+ '按通用测试设计维度有据展开：只要下方事实或原文中明确存在不同初始状态、不同触发入口、具体边界值（最小/最大/空/首尾/超长/越界/格式限制）、异常分支、中断与恢复闭环、联动互斥、状态迁移或断电记忆规则，请各自展开为独立需求合同（严禁把多个独立子规则、不同边界场景或不同异常分支压缩合并成一条笼统合同，也严禁编造原文未写的产品行为）。同一触发下的多个同时观察结果合并保留在同一合同的多个 expected_items 中；不同档位/阈值/参数分支必须把差异条件显式写进各自的 condition 或 trigger，禁止共用泛泛的“达到对应阈值”。\n'
							+ '在同一触发下分别列出每个单一可观察对象及其结果；expected_items[].object 严禁包含 /、与、和、或顿号连接多个对象（例如原文出现形如「A/B载体」或「A与B字段」时，必须拆成两条独立 expected_items，分别写「A载体」和「B载体」或各自具体字段名，并各自填写对应的逐字 quote）；且 object 必须是实际被观察的界面载体或字段名，不要用动作按钮名代替另一显示区域变化。同一对象既有普通结果又有附加条件结果时，必须分别列出并同时保留在 expected_items（用项级 condition 区分，严禁按对象去重）。若原文不足以确认拆分为多个对象，保留原对象并填写 unresolved 待人工核定，禁止截短或猜测。\n'
							+ '仅当原文明确涉及总线报文/信号交互时才标 can_request 或 can_feedback，纯界面控件/提示/本地状态必须标 ui_immediate 或 ui_feedback。\n'
							+ '禁止生成“读取原文文档/核对功能清单/核对信号枚举定义”类合同；每条 expected_items 的 fact_refs 必须填写下方事实列表中实际包含对应 evidence_refs 的那个 fact_id（同时同步包含进合同顶层 fact_refs），避免证据与事实归属错配；每条合同的 condition（前置条件）必须明确填写（优先继承关联原文章节公共前置条件或对应事实中的初始状态，不要轻易留空导致下游阻塞）；quote 必须直接从关联证据原文原样复制连续短句（不要改写文字）。预期无法确定时留空，不编造。只用给出的事实、关联证据原文与已确认参考。\n'
							+ '输出 JSON：{"contracts":[{"title":"","transition_ref":"可选：匹配的state转移ID","trigger":"","condition":"","expected":"","expected_items":[{"object":"单一具体可观察对象（控件/提示/列表/信号名，严禁写整条场景标题或用与/和/、/斜杠合并多个对象）","target":"明确可判定结果","condition":"可选：仅在附加条件成立时才适用的分支条件","kind":"ui_immediate|ui_feedback|can_request|can_feedback","fact_refs":["实际包含该evidence_refs的事实ID"],"evidence_refs":["关联证据ID"],"quote":"对应证据原文中的非空逐字片段","unresolved":"仅当来源不足以拆分或确认时写明具体缺口"}],"priority":"P0|P1|P2","fact_refs":[],"rule_ids":[]}]}（priority: P0=核心主流程/强约束/基础闭环，P1=分支/多入口/联动互斥，P2=边界/异常恢复/低频）。可用测试方法编号：'
							+ JSON.stringify(methods) + (contextLines ? '\n' + contextLines : '')
							+ (evRows.length ? '\n关联证据原文（逐字核对来源，严禁编造或改写引文）：' + JSON.stringify(evRows) : '')
							+ '\n' + JSON.stringify(subBatch), 8000);
						return normalizeContracts(parseJson(rawOut));
					};
					if (!raw) {
						raw = await runContractBatch(batch);
						if (!raw && batch.length > 6) {
							const mid = Math.ceil(batch.length / 2);
							const [left, right] = await Promise.all([runContractBatch(batch.slice(0, mid)), runContractBatch(batch.slice(mid))]);
							if (left && right) raw = { contracts: [...left.contracts, ...right.contracts] };
						} else if (!raw) {
							raw = await runContractBatch(batch);
						}
					} else {
						raw = normalizeContracts(raw);
					}
					if (!Array.isArray(raw?.contracts)) throw new Error('未得到有效的合同草稿，重试时会复用已完成批次');
					if (!fromCache && raw.contracts.length > 0) {
						raw.contracts = await repairContractEntries(feature, batch, raw.contracts, contextLines);
					}
					const staged = cache + '.' + crypto.randomUUID();
					await fs.writeFile(staged, JSON.stringify(raw));
					await fs.rename(staged, cache);
					return { feature, batch, raw };
				}, {
					shouldStop: () => aborted || isRunPaused(),
					onResult: ({ feature, batch, raw }) => acceptGeneratedContracts(feature, batch, raw, false)
				});
				// L2-1：受控状态转移补全合同（仅对具备真实行为事实 evidence_refs 且尚未被已有合同引用的状态转移补全，全流程同口径走 v2 逐字引文门禁与 1 次回炉）
				if (!aborted && !isRunPaused()) {
					const coveredTransitionIds = new Set(items.map((c) => c.transition_ref).filter(Boolean));
					const transitionTasks = [];
					for (const feature of selected) {
						const machine = machineByFeature.get(feature.feature_id);
						if (!machine?.transitions?.length) continue;
						const stateNameById = new Map((machine.states || []).map((s) => [s.state_id, s.name || s.state_id]));
						const uncovered = machine.transitions.filter((t) => {
							if (!t?.transition_id || !t.trigger || coveredTransitionIds.has(t.transition_id)) return false;
							const tFacts = (Array.isArray(t.evidence_refs) ? t.evidence_refs : []).map((fid) => factById.get(fid)).filter(Boolean);
							return tFacts.some((f) => f.type !== 'signal' && f.type !== 'scope');
						});
						if (!uncovered.length) continue;
						for (const tBatch of chunk(uncovered, 6)) {
							const factSet = new Set();
							for (const t of tBatch) {
								for (const fid of t.evidence_refs || []) if (factById.has(fid)) factSet.add(fid);
							}
							const tFacts = [...factSet].map((fid) => factById.get(fid)).filter(Boolean);
							if (!tFacts.length) continue;
							transitionTasks.push({ feature, stateNameById, tBatch, tFacts });
						}
					}
					if (transitionTasks.length > 0) {
						await runPool(transitionTasks, genConcurrency, async ({ feature, stateNameById, tBatch, tFacts }, tIdx) => {
							send('phase', { step: tIdx + 1, total: transitionTasks.length, label: '补全状态转移合同 · ' + feature.name });
							const tCache = path.join(cacheDir, 'tr-' + digestOf([feature.feature_id, tBatch.map((t) => t.transition_id)]) + '.json');
							let tRaw = await fs.readFile(tCache, 'utf8').then(JSON.parse).catch(() => null);
							const tFromCache = Boolean(tRaw);
							const boundCtx = bindingsFor(tFacts);
							const evRows = evidenceForBatch(tFacts);
							const tContext = [
								boundCtx.controls.length ? '已确认控件参考：' + JSON.stringify(boundCtx.controls) : '',
								boundCtx.signals.length ? '已确认信号参考：' + JSON.stringify(boundCtx.signals) : ''
							].filter(Boolean).join('\n');
							if (!tRaw) {
								const tSpec = tBatch.map((t) => ({
									transition_id: t.transition_id,
									from: stateNameById.get(t.from) || t.from,
									to: stateNameById.get(t.to) || t.to,
									trigger: t.trigger,
									conditions: t.conditions || [],
									actions: t.actions || [],
									fact_refs: (t.evidence_refs || []).filter((fid) => factById.has(fid))
								}));
								const out = await author(model,
									'【状态转移合同补全】下面功能「' + feature.name + '」存在尚未被需求合同覆盖的状态转移。请仅依据下方关联事实与关联证据原文，为每条有充分原文支撑的状态转移补全 1 条独立、可观察的需求合同（填写对应的 transition_ref）；若某条转移在原文中已与已有行为完全重复或原文未给出可观察预期，请跳过或填写 unresolved，严禁编造。\n'
									+ quoteRule + '必须遵守全部 v2 契约：单一具体可观察对象 object（严禁含 /、与、和、或顿号）、明确非空 condition 与 trigger、正确匹配 fact_refs 与 evidence_refs、从关联证据原文一字不改复制逐字 quote；纯界面对象标 ui_immediate/ui_feedback。\n'
									+ '输出 JSON：{"contracts":[{"title":"","transition_ref":"对应transition_id","trigger":"","condition":"","expected":"","expected_items":[{"object":"","target":"","kind":"ui_immediate|ui_feedback|can_request|can_feedback","fact_refs":[],"evidence_refs":[],"quote":"","unresolved":""}],"priority":"P0|P1|P2","fact_refs":[],"rule_ids":["transition"]}]}\n'
									+ (tContext ? tContext + '\n' : '')
									+ '待补全状态转移：' + JSON.stringify(tSpec) + '\n'
									+ '关联事实：' + JSON.stringify(tFacts) + '\n'
									+ '关联证据原文：' + JSON.stringify(evRows), 8000);
								tRaw = normalizeContracts(parseJson(out)) || { contracts: [] };
							} else {
								tRaw = normalizeContracts(tRaw) || { contracts: [] };
							}
							if (!tFromCache && tRaw.contracts.length > 0) {
								tRaw.contracts = await repairContractEntries(feature, tFacts, tRaw.contracts, tContext);
							}
							const staged = tCache + '.' + crypto.randomUUID();
							await fs.writeFile(staged, JSON.stringify(tRaw));
							await fs.rename(staged, tCache);
							return { feature, batch: tFacts, raw: tRaw };
						}, {
							shouldStop: () => aborted || isRunPaused(),
							onResult: ({ feature, batch, raw }) => acceptGeneratedContracts(feature, batch, raw, true)
						});
					}
				}
				if (filteredContractCount > 0) send('contracts.filtered', { count: filteredContractCount });
				if (retriedContractCount > 0) send('contracts.repaired', { retried: retriedContractCount, repaired: repairedContractCount });
				if (transitionsExpandedCount > 0) send('contracts.transitions_expanded', { count: transitionsExpandedCount });
				if (duplicateTitleHints.length > 0) send('contracts.duplicate_titles', { count: duplicateTitleHints.length, items: duplicateTitleHints.slice(0, 20) });
				if (dedupeConflicts.length > 0) send('contracts.dedupe_conflicts', { count: dedupeConflicts.length, items: dedupeConflicts.slice(0, 20) });
				const countByFeat = new Map();
				for (const item of items) countByFeat.set(item.feature_id, (countByFeat.get(item.feature_id) || 0) + 1);
				const denseFeatures = [...countByFeat.entries()].filter(([, n]) => n > 15).map(([id, count]) => ({ feature_id: id, count }));
				if (denseFeatures.length) send('contracts.dense', { features: denseFeatures });
				const unlock = await acquireLock(root, moduleLockKey(projectId));
				try {
					assertWritable(projectId);
					for (const [kind, prior] of [['contracts', doc], ['facts', facts], ['features', features]]) {
						if ((await loadArtifact(root, projectId, kind)).version !== prior.version) throw new Error('需求资料或评审已更新，请重试');
					}
					if (digestOf((await scopedEvidence(projectId)).items) !== evidenceDigest) throw new Error('证据已更新，请重试');
					// 生成期间取消、暂停或模型返回空结果时，不提交破坏性替换，保留原有合同。
					if (!aborted && !isRunPaused() && !(contractTasks.length > 0 && newlyAcceptedCount === 0)) {
						if (fullModuleReplace) await archiveArtifact(root, projectId, 'contracts');
						await saveArtifact(root, projectId, 'contracts', { ...doc, items });
					}
					await fs.rm(cacheDir, { recursive: true, force: true });
				} finally { await unlock(); }
				// 草稿缺 trigger/condition/expected 是确认阶段的真实阻塞，生成时就要点名。
				const incomplete = items
					.filter((item) => item.status !== 'approved' && (item.missing_fields?.length
						|| !item.trigger || !item.condition || !item.expected))
					.map((item) => ({ contract_id: item.contract_id, title: item.title,
						missing_fields: item.missing_fields?.length ? item.missing_fields
							: [!item.trigger && '触发动作', !item.condition && '前置条件', !item.expected && '可观察预期'].filter(Boolean) }));
				const blockedCount = items.filter((item) => item.status !== 'approved' && item.blocking).length;
				if (incomplete.length) send('contracts.incomplete', { count: incomplete.length, contracts: incomplete.slice(0, 20) });
				send('run.end', { kind, count: items.length - doc.items.length, incomplete: incomplete.length, incomplete_contracts: incomplete.slice(0, 20), blocked: blockedCount, dedupe_conflicts: dedupeConflicts.length, retried_contracts: retriedContractCount, repaired_contracts: repairedContractCount, transitions_expanded: transitionsExpandedCount });
				return;
			}

			if (kind === 'facts') {
				let evidence = await scopedEvidence(projectId);
				if (evidence) {
					const excluded = evidence.items.filter((item) => item.validity && item.validity !== 'active');
					evidence = { ...evidence, items: evidence.items.filter((item) => !item.validity || item.validity === 'active') };
					if (excluded.length) send('facts.source_excluded', { count: excluded.length, pending: excluded.filter((item) => item.validity === 'pending').length });
				}
				if (!evidence || !Array.isArray(evidence.items) || evidence.items.length === 0) {
					throw new Error('本模块可用证据为空：先在左侧点「构建证据」，并在「资料范围」为本模块绑定需求文档（多模块项目不会自动共享别人的 PRD）');
				}
				const moduleMeta = (projectInfo.modules || []).find((item) => item.id === currentModule()) || {};
				const keywords = (moduleMeta.keywords || []).filter((word) => typeof word === 'string' && word.trim() !== '');
				const nonDesign = evidence.items.filter((item) => item.kind !== 'design');
				const designItems = evidence.items.filter((item) => item.kind === 'design');
				if (nonDesign.length > 0 && designItems.length > 1) {
					const moduleTokens = [...new Set([
						...String(moduleMeta.name || '').split(/[-_\s/]+/),
						...keywords.flatMap((word) => [word, ...String(word).split(/[-_\s/]+/)])
					].map((word) => word.trim()).filter((word) => word.length >= 2))];
					const textCorpus = nonDesign.map((item) => `${item.location || ''}\n${item.text || ''}`).join('\n').toLowerCase();
					const hasTwoMentions = (needle) => {
						if (!needle) return false;
						const first = textCorpus.indexOf(needle);
						return first !== -1 && textCorpus.indexOf(needle, first + needle.length) !== -1;
					};
					const relevantDesign = designItems.filter((item) => {
						const pageName = String(item.location || '').split(/[·/]/).pop().trim();
						if (!pageName || /^(?:cover|封面|颜色|color|模型)$/i.test(pageName)) return false;
						const low = pageName.toLowerCase();
						if (moduleTokens.some((tok) => {
							const t = tok.toLowerCase();
							return low.includes(t) || t.includes(low);
						})) return true;
						return hasTwoMentions(low);
					});
					if (relevantDesign.length >= 1) {
						evidence = { ...evidence, items: [...nonDesign, ...relevantDesign] };
						send('design.filter', { before: designItems.length, after: relevantDesign.length, pages: relevantDesign.map((item) => item.location) });
					}
				}
				const rawDesignEvidenceIds = new Set(evidence.items.filter((item) => item.kind === 'design').map((item) => item.id));
				const factUiIndex = loadUiIndex(root, projectId);
				const prdTextForDesign = nonDesign.map((item) => item.text || '').join('\n');
				const designMeta = { uiIndex: factUiIndex, prdText: prdTextForDesign, aliases: configTerms('aliases') };
				evidence = semanticEvidenceDocument(evidence, designMeta);
				// 多份大型信号矩阵切块会淹没需求文档事实抽取：相关性只认协议标识符（报文ID、矩阵里的报文名/信号名），
				// 散文里的英文单词不再算交集；对确实标注了被测方参与关系的矩阵文件，再按参与方收窄。全量信号仍通过 buildSignalIndex 供绑定与查询使用。
				const signalMatrixItems = evidence.items.filter((item) => /^signals\//i.test(String(item.source || '')));
				const nonSignalItems = evidence.items.filter((item) => !/^signals\//i.test(String(item.source || '')));
				if (nonSignalItems.length > 0 && signalMatrixItems.length > 12) {
					const canId = (value) => '0x' + (parseInt(value.replace(/^0x/i, ''), 16) & 0x1FFFFFFF).toString(16).toUpperCase();
					const prdCorpus = nonSignalItems.map((item) => `${item.location || ''}\n${item.text || ''}`).join('\n');
					const knownNames = new Set();
					for (const entry of buildSignalIndex(projectInfo.dir, { enabledSources: enabledProtocolSources() }).index.values()) {
						if (entry.name) knownNames.add(String(entry.name).toLowerCase());
						if (entry.message) knownNames.add(String(entry.message).toLowerCase());
					}
					const prdIds = new Set([...prdCorpus.matchAll(/\b0x[0-9a-f]{3,8}\b/gi)].map((match) => canId(match[0])));
					const prdIdentifiers = new Set([...prdCorpus.matchAll(/[A-Za-z][A-Za-z0-9_]{2,63}/g)]
						.map((match) => match[0].toLowerCase()).filter((name) => knownNames.has(name)));
					const dut = dutNode();
					const dutPattern = dut ? new RegExp(`\\b${dut.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i') : null;
					const partyKnownSources = new Set(dutPattern ? signalMatrixItems
						.filter((item) => dutPattern.test(`${item.location || ''}\n${item.text || ''}`))
						.map((item) => item.source) : []);
					const relevantSignals = signalMatrixItems.filter((item) => {
						const txt = String(item.text || '');
						if (partyKnownSources.has(item.source) && !dutPattern.test(txt)) return false;
						if ([...txt.matchAll(/\b0x[0-9a-f]{3,8}\b/gi)].some((match) => prdIds.has(canId(match[0])))) return true;
						return [...txt.matchAll(/[A-Za-z][A-Za-z0-9_]{2,63}/g)].some((match) => prdIdentifiers.has(match[0].toLowerCase()));
					});
					evidence = { ...evidence, items: [...nonSignalItems, ...relevantSignals] };
					send('signals.filter', { before: signalMatrixItems.length, after: relevantSignals.length, dut: dut || '未声明', party_filtered: partyKnownSources.size });
				}
				const ids = new Set(evidence.items.map((item) => item.id));
				const factEvidenceById = new Map(evidence.items.map((item) => [item.id, item]));
				const current = await loadArtifact(root, projectId, 'facts');
				const replaceFacts = body.replace === true;
				if (replaceFacts) await archiveArtifact(root, projectId, 'facts');
				let items = replaceFacts ? [] : current.items.slice();
				const savedExtState = await loadArtifact(root, projectId, 'extraction-state');
				const mergedExtRecords = [...(replaceFacts ? [] : savedExtState.items || []), ...(body.extraction_records || [])];
				const evStates = (!replaceFacts && items.length > 0)
					? evaluateEvidenceExtractionState(evidence.items, items, mergedExtRecords)
					: null;
				// 目录只是编号索引、不是需求正文：进事实批次会让模型把章节名当成要求。
				// 证据已被引用过但状态为 partial / failed / needs_clarification 时，仍允许补全抽取而不整块跳过。
				const pendingEv = evidence.items.filter((item) => {
					if (item.kind === 'toc') return false;
					if (!matchesSection(`${item.location || ''} ${item.text || ''}`)) return false;
					if (!evStates) return true;
					const st = evStates.get(item.id)?.status || 'pending';
					return st !== 'completed';
				});
				// PRD/UI 行为证据与协议矩阵分轨成批，每个协议块可能有多行信号，按原文字数和块数同时限制
				const nonSignalPending = pendingEv.filter((item) => !/^signals\//i.test(String(item.source || '')));
				const signalBatches = [];
				let signalChars = 0;
				for (const item of pendingEv.filter((item) => /^signals\//i.test(String(item.source || '')))) {
					const size = item.text?.length || 0;
					if (!signalBatches.length || signalBatches.at(-1).length >= FACT_BATCH || signalChars + size > 3000) {
						signalBatches.push([]);
						signalChars = 0;
					}
					signalBatches.at(-1).push(item);
					signalChars += size;
				}
				// 逐条引文会占用输出预算，密集证据单独抽取，避免整批截断。
				const allBatches = [
					...chunk(nonSignalPending, Math.min(4, FACT_BATCH)).flatMap((batch) =>
						batch.reduce((n, item) => n + (item.fragments?.length || 0), 0) > 32 ? chunk(batch, 1) : [batch]),
					...signalBatches
				];
				const batches = allBatches.slice(0, Math.min(maxBatchesOpt || FACT_MAX_BATCHES, FACT_MAX_BATCHES));
				if (batches.length === 0) {
					send('run.end', { kind, count: items.length, version: current.version, pilot: Boolean(maxBatchesOpt), remaining_batches: 0, skipped_completed: true });
					return;
				}
				const factSignalBundle = buildSignalIndex(projectInfo.dir, { enabledSources: enabledProtocolSources() });
				const signalIndex = factSignalBundle.index;
				const lookupFactSignal = (rawName, key) => {
					const exact = factSignalBundle.byExact?.get(rawName) || [];
					if (exact.length === 1 && !factSignalBundle.collisions?.has(key)) return exact[0];
					const hit = signalIndex.get(key);
					if (hit && !hit.ambiguous) return hit;
					return null;
				};
				const designPagesSummary = buildDesignPageSemanticSummaries(evidence.items, designMeta);
				const contextForBatch = (batch) => {
					const matchedSignals = [];
					const seenSig = new Set();
					if (signalIndex.size > 0) {
						const joined = batch.map((item) => item.text).join('\n');
						for (const match of joined.matchAll(/[A-Za-z][A-Za-z0-9_]{3,40}/g)) {
							const key = match[0].replace(/[\s_-]/g, '').toLowerCase();
							if (key.length < 5) continue;
							const sig = lookupFactSignal(match[0], key);
							if (!sig || seenSig.has(sig.name)) continue;
							seenSig.add(sig.name);
							matchedSignals.push({
								name: sig.name, description: sig.description || '',
								message: sig.message, message_id: sig.message_id,
								direction: sig.transmitter ? directionOf(sig.transmitter) : '',
								valueDesc: sig.valueDesc || ''
							});
							if (matchedSignals.length >= 20) break;
						}
					}
					const hasNonDesign = batch.some((item) => item.kind !== 'design');
					return {
						signals: matchedSignals,
						design: hasNonDesign ? designPagesSummary : [],
						designMeta
					};
				};
				// Forced retrieval experiment: pull neighbouring historical definitions
				// by the batch's section wording, then hand them over as context only.
				const historyFor = (batch) => {
					if (body.history !== true) return [];
					const terms = new Set();
					for (const item of batch) {
						for (const run of String(item.location || '').match(/[\u4e00-\u9fff]{2,6}/g) || []) terms.add(run);
					}
					const picked = new Map();
					for (const term of [...terms].slice(0, 6)) {
						for (const hit of searchHistory(root, term, 2).hits || []) {
							if (!picked.has(hit.id)) picked.set(hit.id, hit);
						}
					}
					return [...picked.values()].slice(0, 4);
				};
				const genConcurrency = Math.max(1, Math.min(GEN_CONCURRENCY_CAP, Math.round(Number(body.concurrency) || GEN_CONCURRENCY_DEFAULT)));
				const factDiagnostics = [];
				await runPool(batches, genConcurrency, async (batch, index) => {
					send('phase', { step: index + 1, total: batches.length, label: `抽取产品事实 ${index + 1}/${batches.length}` });
					const extract = async (batch, retry = true) => {
						const history = historyFor(batch);
						const batchContext = contextForBatch(batch);
						const steerPrompt = formatSteerAndNotify(index + 1);
						const baseTask = factTask(batch, projectInfo.name, history, batchContext);
						const protocol = batch.every((item) => /^signals\//i.test(item.source));
						const protocolRule = protocol ? '本批只抽取协议定义。每个信号各写一条 signal 事实，同一信号的枚举合并在该条，保留报文、方向、单位和取值。不推断产品行为。没有片段编号时省略 source_quotes。' : '';
						const taskWithSteer = [baseTask, protocolRule, steerPrompt, retry ? '' : '上次返回格式不完整。只返回含 facts 数组的合法 JSON，字符串内的双引号必须转义。'].filter(Boolean).join('\n\n');
						const rawText = (config?.factsWorker === true || forceWorker) ? await runWorker({
							model,
							system: instructions + skill(STAGE_SKILLS.facts),
							task: taskWithSteer,
							tools: ['evidence.search', 'evidence.read', 'signal.lookup', 'design.search', 'design.node', 'history.search'],
							maxRounds: 3,
							maxTokens: Number(config?.factsWorkerTokens) || 8000,
							onEvent: (event) => {
								if (event.type === 'tool') send('worker', { step: index + 1, tool: event.tool, args: event.args });
							},
							runTool: async (name, args) => {
								if (name === 'evidence.search') return searchEvidence(config, projectId, root, String(args.query || ''), { limit: args.limit, document: evidence });
								if (name === 'evidence.read') return readEvidence(config, projectId, root, String(args.id || ''), { offset: args.offset, limit: args.limit, document: evidence });
								if (name === 'history.search') return searchHistory(root, String(args.query || ''), args.limit);
								if (name === 'signal.lookup' || name.startsWith('design.')) return runTool({ projectId, name, args });
								throw new Error(`未知工具：${name}`);
							}
						}) : await author(model, compose('cts-facts', taskWithSteer), protocol || batch.some((item) => item.fragments) ? 8000 : 6000);
						const parsedFacts = parseJson(rawText);
						if (Array.isArray(parsedFacts?.facts)) return parsedFacts;
						send('debug', { step: index + 1, rawLen: rawText.length, evidence: batch.map((item) => item.id) });
						if (!retry && protocol && !aborted && !isRunPaused()) {
							const signals = dbcSignalFacts(batch);
							if (signals) {
								send('facts.protocol_rows', { evidence: batch.map((item) => item.id), count: signals.length });
								return { facts: signals };
							}
						}
						if (!retry || aborted || isRunPaused()) throw new Error('事实抽取未得到完整结果，请重试：' + batch.map((item) => item.id).join('、'));
						const facts = [];
						const [item] = batch;
						let parts = batch.length === 1 && item.fragments?.length > 1
							? chunk(item.fragments, Math.ceil(item.fragments.length / 2)).map((fragments) =>
								[{ ...item, fragments, text: fragments.map((fragment) => fragment.text).join('\n') }])
							: chunk(batch, Math.ceil(batch.length / 2));
						if (protocol && batch.length === 1 && !item.fragments && /\.dbc$/i.test(item.source)) {
							parts = item.text.split(/\n(?=报文 )/).map((text) => [{ ...item, text }]);
						}
						for (const part of parts) facts.push(...(await extract(part, false)).facts);
						return { facts };
					};
					return extract(batch);
				}, {
					shouldStop: () => aborted || isRunPaused(),
					onResult: (parsedFacts) => {
						const added = mergeFacts(items, parsedFacts, ids, { designEvidenceIds: rawDesignEvidenceIds, evidenceById: factEvidenceById, diagnostics: factDiagnostics });
						let maxFactNum = items.reduce((max, f) => Math.max(max, Number(String(f.fact_id || '').replace(/^F-/, '')) || 0), 0);
						items = items.concat(added.map((fact) => ({ ...fact, fact_id: `F-${String(++maxFactNum).padStart(4, '0')}` })));
						send('artifact.updated', { kind: 'facts', count: items.length });
					}
				});
				if (factDiagnostics.length > 0) send('facts.diagnostics', { rejected_unknown_types: factDiagnostics.length, items: factDiagnostics.slice(0, 20) });
				const collapsedTables = findCollapsedTableFacts(items, evidence.items);
				if (collapsedTables.evidenceItems.length > 0 && !aborted && !isRunPaused()) {
					const expandedByEvId = new Map();
					for (const evItem of collapsedTables.evidenceItems) {
						try {
							const tablePrompt = [
								'下面这段证据包含结构化参数/门限/档位表格，之前被概括成了一句话。',
								'请严格按表格的每一行拆成独立的 criterion 事实（每行一条，原样保留档位名、门限、增益值与适用条件，不得合并概括）。',
								`只允许引用 evidence_refs: ["${evItem.id}"]，类型仅用 criterion。`,
								'',
								factTask([evItem], projectInfo.name)
							].join('\n');
							const rawTable = await author(model, compose('cts-facts', tablePrompt));
							const parsedTable = parseJson(rawTable);
							const addedRows = mergeFacts([], parsedTable, new Set([evItem.id]), { designEvidenceIds: rawDesignEvidenceIds, evidenceById: factEvidenceById });
							expandedByEvId.set(evItem.id, addedRows);
						} catch {
							expandedByEvId.set(evItem.id, []);
						}
					}
					const tableResult = applyTableExpansions(items, evidence.items, expandedByEvId);
					items = tableResult.items;
					send('facts.table_expanded', tableResult.diagnostics);
				}
				const unlock = await acquireLock(root, moduleLockKey(projectId));
				let saved;
				try {
					assertWritable(projectId);
					if ((await loadArtifact(root, projectId, 'facts')).version !== current.version) throw new Error('生成期间有修改，请重试');
					saved = await saveArtifact(root, projectId, 'facts', { version: current.version, items });
					// 按证据版本持久化抽取状态，重启或补抽时无需依赖客户端传参
					const nextEvStates = evaluateEvidenceExtractionState(evidence.items, items, mergedExtRecords);
					const persistedExt = [...nextEvStates.entries()].map(([evidence_id, info]) => ({
						evidence_id,
						status: info.status,
						factCount: info.factCount,
						reason: info.reason,
						evidence_version: info.evidence_version || evidence.items.find((e) => e.id === evidence_id)?.sha256 || digestOf(evidence.items.find((e) => e.id === evidence_id)?.text || '')
					}));
					await saveArtifact(root, projectId, 'extraction-state', { version: savedExtState.version || 0, items: persistedExt });
				} finally { await unlock(); }
				await refreshUiLinks(projectId).catch(() => null);
				send('run.end', { kind, count: items.length, version: saved.version, pilot: Boolean(maxBatchesOpt), remaining_batches: Math.max(0, allBatches.length - batches.length) });
				return;
			}

			if (kind === 'features') {
				const facts = await loadArtifact(root, projectId, 'facts');
				if (facts.items.length === 0) throw new Error('还没有产品事实：先生成事实');
				const factIds = new Set(facts.items.map((fact) => fact.fact_id));
				const current = await loadArtifact(root, projectId, 'features');
				const replaceFeatures = body.replace === true;
				if (replaceFeatures) await archiveArtifact(root, projectId, 'features');
				let items = replaceFeatures ? [] : current.items.slice();
				const coveredFacts = (!replaceFeatures && items.length > 0) ? new Set(items.flatMap((feature) => feature.fact_refs || [])) : null;
				const pendingFacts = facts.items
					.filter((fact) => (!coveredFacts || !coveredFacts.has(fact.fact_id))
						&& matchesSection(`${fact.location || ''} ${fact.statement || ''}`))
					.sort((a, b) => String(a.location || '').localeCompare(String(b.location || ''), 'zh-Hans-CN'));
				const allBatches = chunk(pendingFacts, 45).slice(0, MAX_BATCHES);
				const batches = maxBatchesOpt > 0 ? allBatches.slice(0, maxBatchesOpt) : allBatches;
				if (batches.length === 0) {
					send('run.end', { kind: 'features', count: items.length, version: current.version, pilot: Boolean(maxBatchesOpt), remaining_batches: 0, skipped_completed: true,
						feature_reconciliation: { requested_ids: [], returned_ids: [], unrequested_context_ids: [], unreturned_ids: [], pending_assignment_ids: [], named_gaps: [], diagnostics: [] } });
					return;
				}
				const prefix = 'FTR';
				const priorIds = new Map(current.items.map((item) => [item.name, item.feature_id]));
				const allocated = new Set(current.items.map((item) => item.feature_id));
				let serial = Math.max(0, ...current.items.map((item) => Number(/^FTR_(\d+)$/.exec(item.feature_id)?.[1] || 0))) + 1;
				const genConcurrency = Math.max(1, Math.min(GEN_CONCURRENCY_CAP, Math.round(Number(body.concurrency) || GEN_CONCURRENCY_DEFAULT)));
				const factDiagnostics = [];
				const ownerByFact = new Map();
				for (const feature of items) {
					for (const ref of feature.fact_refs || []) if (!ownerByFact.has(ref)) ownerByFact.set(ref, feature.feature_id || feature.name);
				}
				const allocateFeatures = (added) => {
					for (const feature of added) {
						let id = priorIds.get(feature.name);
						while (!id) {
							const candidate = prefix + '_' + String(serial++).padStart(3, '0');
							if (!allocated.has(candidate)) id = candidate;
						}
						allocated.add(id);
						items.push({ ...feature, feature_id: id });
					}
				};
				const batchReturned = batches.map(() => new Set());
				const batchDiags = batches.map(() => []);
				const requestedAll = new Set(batches.flatMap((batch) => batch.map((fact) => fact.fact_id)));
				await runPool(batches, genConcurrency, async (batch, index) => {
					send('phase', { step: index + 1, total: batches.length, label: `归并功能点 ${index + 1}/${batches.length}` });
					const existingNames = items.map((f) => f.name).filter(Boolean);
					const rawText = await author(model, featurePrompt(batch, projectInfo.name, existingNames));
					return parseJson(rawText);
				}, {
					shouldStop: () => aborted || isRunPaused(),
					onResult: (parsed, index) => {
						const batch = batches[index] || [];
						const diag = [];
						const returned = new Set();
						const added = mergeFeatures(items, parsed, factIds, {
							diagnostics: diag,
							requestedFactIds: new Set(batch.map((fact) => fact.fact_id)),
							returnedFactIds: returned,
							ownerByFact
						});
						allocateFeatures(added);
						batchReturned[index] = returned;
						batchDiags[index] = diag;
						factDiagnostics.push(...diag);
						send('artifact.updated', { kind: 'features', count: items.length });
					}
				});
				const assignedFactIds = () => new Set(items.flatMap((feature) => feature.fact_refs || []));
				const collectUnassigned = () => {
					const assigned = assignedFactIds();
					return [...requestedAll].filter((factId) => !assigned.has(factId));
				};
				const buildReconciliation = () => {
					const assigned = assignedFactIds();
					const returnedAll = new Set(batchReturned.flatMap((set) => [...set]));
					const requested = [...requestedAll];
					const unreturned = requested.filter((factId) => !returnedAll.has(factId));
					const pendingAssignment = requested.filter((factId) => returnedAll.has(factId) && !assigned.has(factId));
					const unrequestedContext = [...returnedAll].filter((factId) => !requestedAll.has(factId));
					const diagnostics = factDiagnostics;
					const namedGaps = [];
					for (const factId of [...unreturned, ...pendingAssignment]) {
						const diag = diagnostics.find((entry) => entry.fact_id === factId || (Array.isArray(entry.fact_ids) && entry.fact_ids.includes(factId)));
						const reason = assigned.has(factId) ? 'assigned' : (!returnedAll.has(factId) ? (diag?.type || 'unreturned') : (diag?.type || 'pending_assignment'));
						if (!assigned.has(factId)) namedGaps.push({ fact_id: factId, reason });
					}
					return {
						requested_ids: requested,
						returned_ids: [...returnedAll],
						unrequested_context_ids: unrequestedContext,
						unreturned_ids: unreturned,
						pending_assignment_ids: pendingAssignment,
						assigned_ids: requested.filter((factId) => assigned.has(factId)),
						illegal_ref_ids: [...new Set(diagnostics.filter((entry) => entry.type === 'invalid_ref').flatMap((entry) => entry.fact_ids || []))],
						duplicate_owner_ids: [...new Set(diagnostics.filter((entry) => entry.type === 'duplicate_ref_owner').map((entry) => entry.fact_id))],
						same_name_merges: diagnostics.filter((entry) => entry.type === 'same_name_merged'),
						protected_existing: diagnostics.filter((entry) => entry.type === 'protected_existing'),
						named_gaps: namedGaps,
						diagnostics
					};
				};
				// 仅补当前范围内、从未归属且仍可测试的事实；校验后仍归不回则保留具名缺口，不按相似度强配。
				let unassigned = collectUnassigned();
				if (unassigned.length && !aborted && !isRunPaused()) {
					const factById = new Map(facts.items.map((fact) => [fact.fact_id, fact]));
					const supplementFacts = unassigned.map((factId) => factById.get(factId)).filter(Boolean);
					const supplementBatches = chunk(supplementFacts, 45);
					const supplementReturned = supplementBatches.map(() => new Set());
					await runPool(supplementBatches, genConcurrency, async (batch, index) => {
						send('phase', { step: index + 1, total: supplementBatches.length, label: `补齐未归属事实 ${index + 1}/${supplementBatches.length}` });
						const existingNames = items.map((f) => f.name).filter(Boolean);
						const rawText = await author(model, featurePrompt(batch, projectInfo.name, existingNames)
							+ '\n以上为上一轮未能归属的事实，请只补齐这些事实的功能归属；禁止按名称相似度硬配。');
						return parseJson(rawText);
					}, {
						shouldStop: () => aborted || isRunPaused(),
						onResult: (parsed, index) => {
							const batch = supplementBatches[index] || [];
							const diag = [];
							const returned = new Set();
							const added = mergeFeatures(items, parsed, factIds, {
								diagnostics: diag,
								requestedFactIds: new Set(batch.map((fact) => fact.fact_id)),
								returnedFactIds: returned,
								ownerByFact
							});
							allocateFeatures(added);
							supplementReturned[index] = returned;
							for (const entry of returned) {
								const targetBatch = batches.findIndex((batchFacts) => batchFacts.some((fact) => fact.fact_id === entry));
								if (targetBatch >= 0) batchReturned[targetBatch].add(entry);
							}
							factDiagnostics.push(...diag.map((entry) => ({ ...entry, supplement: true })));
							send('artifact.updated', { kind: 'features', count: items.length });
						}
					});
				}
				const featureReconciliation = buildReconciliation();
				const unlock = await acquireLock(root, moduleLockKey(projectId));
				let saved;
				try {
					assertWritable(projectId);
					if ((await loadArtifact(root, projectId, 'features')).version !== current.version) throw new Error('生成期间有修改，请重试');
					saved = await saveArtifact(root, projectId, 'features', {
						version: current.version,
						items,
						meta: { ...(current.meta || {}), feature_reconciliation: featureReconciliation }
					});
				} finally { await unlock(); }
				send('run.end', { kind: 'features', count: items.length, version: saved.version, pilot: Boolean(maxBatchesOpt), remaining_batches: Math.max(0, allBatches.length - batches.length),
					feature_reconciliation: featureReconciliation, feature_gaps: featureReconciliation.named_gaps });
				return;
			}

			if (kind === 'states') {
				const features = await loadArtifact(root, projectId, 'features');
				if (features.items.length === 0) throw new Error('还没有功能点：先生成功能点');
				const facts = await loadArtifact(root, projectId, 'facts');
				const bindings = loadBindings(root, projectId);
				const statesDoc = loadStates(root, projectId);
				const machineByFeature = new Map((statesDoc.items || []).map((m) => [m.feature_id, m]));
				const validTransitionsByFeature = new Map((statesDoc.items || []).map((m) => [
					m.feature_id,
					new Set((m.transitions || []).map((t) => t?.transition_id).filter(Boolean))
				]));
				const sanitizeTransitionRef = (featureId, ref) => {
					const r = typeof ref === 'string' ? ref.trim() : '';
					return (r && validTransitionsByFeature.get(featureId)?.has(r)) ? r : '';
				};
				const current = loadStates(root, projectId);
				const decisions = new Map((await loadQuestionView(projectId)).document.items
					.filter((item) => item.kind === 'state' && item.status === 'answered' && item.answer && !item.options?.includes(item.answer))
					.map((item) => [item.ref, item.answer]));
				const replaceStates = body.replace !== false;
				// Re-derive only the named features: the remedy for a binding change
				// must not silently re-stamp the digest on untouched state machines.
				const redo = new Set(Array.isArray(body.feature_ids) ? body.feature_ids : []);
				if (redo.size) {
					await archiveArtifact(root, projectId, 'states');
					const known = new Set(features.items.map((feature) => feature.feature_id));
					if ([...redo].some((id) => !known.has(id))) throw new Error('要重新推导的功能点不存在');
				}
				if (replaceStates && !redo.size) await archiveArtifact(root, projectId, 'states');
				const done = replaceStates && !redo.size ? new Set() : new Set(current.items.filter((item) => !redo.has(item.feature_id)).map((item) => item.feature_id));
				const pending = features.items.filter((feature) => redo.has(feature.feature_id) || !done.has(feature.feature_id));
				const eligibility = filterEligibleStateFeatures(pending, facts.items, decisions);
				const eligibleFeatures = eligibility.eligible.map((entry) => entry.feature);
				send('states.eligibility', {
					eligible: eligibility.eligible.length,
					skipped_static: eligibility.skipped_static.length,
					insufficient_evidence: eligibility.insufficient_evidence.length
				});
				const batches = chunk(eligibleFeatures, 6).slice(0, MAX_BATCHES);
				const stateFeatures = batches.flat();
				let items = replaceStates && !redo.size ? [] : current.items.filter((item) => !redo.has(item.feature_id));
				const genConcurrency = Math.max(1, Math.min(GEN_CONCURRENCY_CAP, Math.round(Number(body.concurrency) || GEN_CONCURRENCY_DEFAULT)));
				await runPool(stateFeatures, genConcurrency, async (feature, index) => {
					send('phase', { step: index + 1, total: stateFeatures.length, label: `推导状态机 ${index + 1}/${stateFeatures.length}` });
					const decision = decisions.get(feature.feature_id);
					const prompt = statePrompt(feature, facts.items, bindings.items);
					const rawText = await author(model, decision ? prompt + '\n人工确认的触发条件：' + JSON.stringify(decision) : prompt, 3000);
					const machine = mergeStates(feature, parseJson(rawText), facts.items, bindings.items);
					if (decision) machine.human_decision = decision;
					machine.issues = validateState(machine);
					return machine;
				}, {
					shouldStop: () => aborted || isRunPaused(),
					onResult: (machine) => {
						items.push(machine);
						send('artifact.updated', { kind: 'states', count: items.length });
					}
				});
				const priorDiag = (!replaceStates || redo.size) && current.diagnostics ? current.diagnostics : { generated: [], skipped_static: [], insufficient_evidence: [] };
				const keepPrior = (list) => (Array.isArray(list) ? list : []).filter((entry) => !redo.has(entry.feature_id) && !pending.some((p) => p.feature_id === entry.feature_id));
				const diagnostics = {
					generated: [...keepPrior(priorDiag.generated), ...eligibility.eligible.map((entry) => entry.diagnostic)],
					skipped_static: [...keepPrior(priorDiag.skipped_static), ...eligibility.skipped_static],
					insufficient_evidence: [...keepPrior(priorDiag.insufficient_evidence), ...eligibility.insufficient_evidence]
				};
				const saved = saveStates(root, projectId, items, {
					source_features_digest: digestOf(features.items),
					source_facts_digest: digestOf(facts.items),
					source_bindings_digest: digestOf(bindings.items),
					diagnostics
				}, { expectedVersion: current?.version ?? 0 });
				const open = await refreshQuestions(projectId).then((document) => document.items.filter((item) => item.status === 'open').length).catch(() => 0);
				send('questions.updated', { open });
				const issueCount = items.reduce((sum, item) => sum + (item.issues || []).length, 0);
				send('run.end', { kind: 'states', count: items.length, version: saved.version, issues: issueCount, diagnostics });
				return;
			}

			if (kind === 'points') {
				const approved = (frozen?.inputs.contracts?.items || []).filter((item) => item.status === 'approved');
				if (fromContracts && !approved.length) throw new Error('请先确认需求合同并重新冻结 ECSM');
				const design = outline?.items.length ? outline.items[0] : null;
				// 范围只有一份：请求的输入与当前大纲的来源不一致时明确拒绝，不静默换分母。
				if (design && fromContracts && design.source_kind === 'branches') throw new Error('当前大纲由需求分支生成；请改用分支入口，或先按合同重建大纲');
				if (design && (design.status !== 'approved' || design.source_ecsm_digest !== frozen.digest)) throw new Error('请先评审当前模型的测试大纲');
				const facts = frozen?.inputs.facts || await loadArtifact(root, projectId, 'facts');
				if (facts.items.length === 0) throw new Error('还没有产品事实：先生成事实');
				const factualEvidence = !fromContracts && !fromBranches && !design ? await scopedEvidence(projectId).catch(() => null) : null;
				const unavailable = new Set((factualEvidence?.items || []).filter((item) => item.validity && item.validity !== 'active').map((item) => item.id));
				if (unavailable.size) {
					const incompatible = facts.items.filter((fact) => (fact.evidence_refs || []).some((ref) => unavailable.has(ref)));
					if (incompatible.length) throw new Error(`事实引用了非现行或未经版面核验的证据：${incompatible.slice(0, 5).map((fact) => fact.fact_id).join('、')}，请重建证据并核对事实`);
				}
				const current = await loadArtifact(root, projectId, 'points');
				// 从合同重建整组是该操作的语义；其余路径默认追加，整轮重生成须显式要求。
				const replace = fromContracts ? body.replace !== false : body.replace === true;
				const coveredPointFacts = (!replace && !fromContracts && !fromBranches && current.items.length > 0)
					? new Set(current.items.flatMap((point) => point.fact_refs || []))
					: null;
				const pendingFacts = facts.items.filter((fact) => (!coveredPointFacts || !coveredPointFacts.has(fact.fact_id))
					&& matchesSection(`${fact.location || ''} ${fact.statement || ''}`));
				const allBatches = chunk(pendingFacts, POINT_BATCH).slice(0, MAX_BATCHES);
				const batches = maxBatchesOpt > 0 ? allBatches.slice(0, maxBatchesOpt) : allBatches;
				if (fromContracts && !replace) throw new Error('合同生成按冻结版本重新生成整组测试点');
				if (frozen && !replace && current.items.length && current.source_ecsm_digest !== frozen.digest) throw new Error('追加测试点需要使用同一 ECSM 版本');
				if (design && !design.items.some(generatableScenario)) {
					throw new Error('没有可生成的场景，请调整范围、预算或评审意见');
				}
				if (replace) await archiveArtifact(root, projectId, 'points');
				const featureDoc = frozen?.inputs.features || await loadArtifact(root, projectId, 'features');
				const stateDoc = frozen?.inputs.states || loadStates(root, projectId);
				const factToFeature = new Map();
				for (const feature of featureDoc.items) {
					for (const ref of feature.fact_refs || []) factToFeature.set(ref, feature.feature_id);
				}
				const machineByFeature = new Map(stateDoc.items.map((machine) => [machine.feature_id, machine]));
				const machinesFor = (batch) => {
					const ids = new Set(batch.map((fact) => factToFeature.get(fact.fact_id)).filter(Boolean));
					return [...ids].map((id) => machineByFeature.get(id)).filter(Boolean).slice(0, 6);
				};
				let branchList = null;
				if (fromBranches) {
					branchList = await loadArtifact(root, projectId, 'branches');
					if (!branchList.items.length) throw new Error('还没有分支清单：先运行 build-branches 并保存 branches');
					// 两处入口共读同一份冻结范围：分支必须先成为已批准大纲，测试点不再自行重算场景。
					if (design?.source_kind !== 'branches') throw new Error('请先用「从分支生成大纲」并批准，再生成测试点');
					if (design.source_branches_digest !== branchList.digest) throw new Error(staleBranchOutlineMessage);
					if (branchList.prd?.sha256 && frozen?.inputs?.facts && branchList.version !== frozen.version) {
						send('branch.version', { branches_version: branchList.version, ecsm_version: frozen.version });
					}
				}
				const tokens = (value) => new Set(String(value || '').match(/[一-龥]{2,}|[A-Za-z][A-Za-z0-9_]{3,}/g) || []);
				// 分支驱动的大纲承载全部在范围分支（含待证据/静态/排除），分母不能只取可生成项。
				const branchDrivenOutline = design?.source_kind === 'branches';
				// TKR 注解留在大纲行上，点靠 scenario_refs 关联；复制到点上会让规则包换版作废测试点与用例的基线摘要。
				let items = design ? (branchDrivenOutline ? design.items : design.items.filter(generatableScenario)).map(({ coverage_targets, tkr_rule_refs, ...item }, index) => ({
					...item, point_id: 'T-' + String(index + 1).padStart(4, '0'), scenario_refs: [item.scenario_id], review_status: 'candidate'
				})) : fromContracts ? contractPoints(approved) : replace ? [] : current.items.slice();
				const pointBindings = frozen?.inputs.bindings || loadBindings(root, projectId);
				const pointSignalBundle = buildSignalIndex(projectInfo.dir, { enabledSources: enabledProtocolSources() });
				const pointSignalIndex = pointSignalBundle.index;
				const resolvedCoverageMode = body.coverage_mode === 'exhaustive' || (!body.coverage_mode && coverageMode() === 'exhaustive') ? 'exhaustive' : 'standard';
				const resolvedIncludeSingleEntries = body.include_single_entries !== undefined
					? body.include_single_entries === true
					: (includeSingleEntries() || resolvedCoverageMode === 'exhaustive');
				const standardSpecText = await loadStandardSpecText(projectInfo.dir);
				const closedLoopPlan = buildClosedLoopCoveragePlan(facts.items, featureDoc.items, pointBindings.items, pointSignalIndex, {
					dut: dutNode(),
					includeSingleEntries: resolvedIncludeSingleEntries
				});
				const pointContextFor = (batch, closedLoopCells = []) => {
					const factIds = new Set(batch.map((fact) => fact.fact_id));
					const controls = [];
					const ambiguousControls = [];
					const signals = [];
					const seenC = new Set();
					const seenAmb = new Set();
					const seenS = new Set();
					for (const b of pointBindings.items || []) {
						if (!(b.subject?.fact_ids || []).some((id) => factIds.has(id))) continue;
						if (b.kind === 'control' && b.status === 'ambiguous' && !seenAmb.has(b.subject.name)) {
							seenAmb.add(b.subject.name);
							ambiguousControls.push({
								name: b.subject.name,
								candidates: (b.candidates || []).map((c) => `${c.name}${c.node_id ? `(${c.node_id})` : ''}`).slice(0, 4)
							});
							continue;
						}
						if (b.status !== 'bound' || !b.target) continue;
						if (b.kind === 'control' && !seenC.has(b.subject.name)) {
							seenC.add(b.subject.name);
							controls.push({
								name: b.subject.name,
								businessName: stripDesignComponentPrefix(b.subject.name),
								componentName: b.target.name || b.subject.name,
								page: b.target.page || b.subject.page || ''
							});
						}
						if (b.kind === 'signal' && !seenS.has(b.subject.name)) {
							seenS.add(b.subject.name);
							const exactList = pointSignalBundle.byExact?.get(b.subject.name) || [];
							const meta = (exactList.length > 1 && b.target?.message_id)
								? exactList.find((e) => e.message_id === b.target.message_id || e.message === b.target.message)
								: (exactList.length === 1 ? exactList[0] : (() => {
									const h = pointSignalIndex.get(String(b.subject.name || '').replace(/[\s_-]/g, '').toLowerCase());
									return h && !h.ambiguous ? h : null;
								})());
							signals.push({
								name: b.subject.name, message: b.target.message, message_id: b.target.message_id,
								direction: meta?.transmitter ? directionOf(meta.transmitter) : '',
								valueDesc: meta?.valueDesc || b.target.valueDesc || ''
							});
						}
					}
					const exhaustiveHints = resolvedCoverageMode === 'exhaustive'
						? buildExhaustiveExpansionHints(batch, pointSignalIndex, pointBindings.items)
						: [];
					return {
						controls,
						ambiguousControls,
						signals,
						closedLoopCells,
						coverageMode: resolvedCoverageMode,
						exhaustiveHints,
						standardSpec: standardSpecText
					};
				};
				const genConcurrency = Math.max(1, Math.min(GEN_CONCURRENCY_CAP, Math.round(Number(body.concurrency) || GEN_CONCURRENCY_DEFAULT)));
				if (!fromContracts && !fromBranches) await runPool(batches, genConcurrency, async (rawBatch, index) => {
					send('phase', { step: index + 1, total: batches.length, label: `设计测试点 ${index + 1}/${batches.length}` });
					const batchCl = closedLoopForBatch(rawBatch, closedLoopPlan, facts.items);
					const batch = batchCl.batchFacts;
					const machines = machinesFor(batch);
					const skillPrompt = formatDomainSkillPrompt(matchDomainSkills(root, batch.map((f) => f.statement || '').join('\n'), { projectId }));
					const steerPrompt = formatSteerAndNotify(index + 1);
					const rawText = await author(model, [pointPrompt(batch, projectInfo.name, machines, pointContextFor(batch, batchCl.cells)), skillPrompt, steerPrompt].filter(Boolean).join('\n\n'), 12000);
					return {
						parsed: parseJson(rawText),
						allowedFactIds: batchCl.allowedFactIds,
						transitionIds: new Set(machines.flatMap((machine) => machine.transitions.map((transition) => transition.transition_id)))
					};
				}, {
					shouldStop: () => aborted || isRunPaused(),
					onResult: ({ parsed, allowedFactIds, transitionIds }) => {
						const added = mergePoints(items, parsed, allowedFactIds, { requireEvidence: true, transitionIds });
						const base = items.length;
						items = items.concat(added.map((point, offset) => ({ ...point, point_id: `T-${String(base + offset + 1).padStart(4, '0')}` })));
						send('artifact.updated', { kind: 'points', count: items.length });
					}
				});
				let closedLoopCoverage = evaluateClosedLoopCoverage(items, closedLoopPlan);
				if (!aborted && !fromContracts && !fromBranches && !design && closedLoopCoverage.missing_cells.length > 0) {
					send('phase', { step: batches.length + 1, total: batches.length + 1, label: `补齐全局闭环规则×入口×分支 (${closedLoopCoverage.missing_cells.length} 项)` });
					const suppAllowedIds = new Set(closedLoopCoverage.missing_cells.flatMap((c) => c.required_fact_refs || []));
					const suppRaw = await author(model, closedLoopSupplementPrompt(closedLoopCoverage.missing_cells, projectInfo.name, closedLoopPlan, facts.items), 8000);
					const suppAdded = mergePoints(items, parseJson(suppRaw), suppAllowedIds, { requireEvidence: true });
					const base = items.length;
					items = items.concat(suppAdded.map((point, offset) => ({ ...point, point_id: `T-${String(base + offset + 1).padStart(4, '0')}` })));
					closedLoopCoverage = evaluateClosedLoopCoverage(items, closedLoopPlan);
					send('artifact.updated', { kind: 'points', count: items.length });
				} else if ((fromContracts || fromBranches || design) && closedLoopCoverage.missing_cells.length > 0) {
					for (const mc of closedLoopCoverage.missing_cells) {
						closedLoopCoverage.gaps.push({
							kind: 'out_of_frozen_scope_closed_loop_cell',
							cell_id: mc.cell_id,
							entry_label: mc.entry_label,
							branch_label: mc.branch_label,
							fact_ids: mc.required_fact_refs,
							message: `冻结范围未包含闭环格子「${mc.entry_label} × ${mc.branch_label}」，作为范围外建议登记缺口`
						});
					}
				}
				if (!fromContracts && !fromBranches) attachFeatures(items, facts.items, featureDoc.items);
				const keptReviews = keepPointReviews(items, current.items);
				const release = await acquireLock(root, moduleLockKey(projectId));
				let saved;
				try {
					assertWritable(projectId);
					const latest = await loadArtifact(root, projectId, 'points');
					if (latest.version !== current.version || latest.digest !== current.digest) throw new Error('生成期间测试点已变化，请重试');
					if (frozen && (await requireFrozenModel(projectId)).digest !== frozen.digest) throw new Error('生成期间 ECSM 已变化，请重试');
					if (design && (await loadArtifact(root, projectId, 'outline')).digest !== outline.digest) throw new Error('测试大纲已变化，请重试');
					if (await branchOutlineStale(projectId, design)) throw new Error(staleBranchOutlineMessage);
					saved = await saveArtifact(root, projectId, 'points', { version: current.version, items, meta: {
						source_facts_digest: digestOf(facts.items),
						source_features_digest: digestOf(featureDoc.items),
						source_states_digest: digestOf(stateDoc.items),
						source_ecsm_digest: frozen?.digest || null,
						source_ecsm_version: frozen?.version || null,
						source_kind: fromBranches ? 'branches' : fromContracts ? 'contracts' : 'facts',
						source_branches_digest: fromBranches ? branchList.digest : null,
						source_outline_digest: design ? outline.digest : null,
						coverage_mode: resolvedCoverageMode,
						include_single_entries: resolvedIncludeSingleEntries,
						closed_loop_coverage: closedLoopCoverage
					} });
				} finally {
					await release();
				}
				const modelTransitions = new Set(stateDoc.items.flatMap((machine) => (machine.transitions || []).map((entry) => entry.transition_id)));
				const scopedRequirements = design ? design.items.filter((item) => item.required || item.included) : fromContracts ? approved : null;
				const targets = scopedRequirements
					? new Set(scopedRequirements.map((item) => item.transition_ref).filter(Boolean))
					: modelTransitions;
				const covered = new Set(items.map((point) => point.transition_ref).filter((ref) => targets.has(ref) && modelTransitions.has(ref)));
				await refreshUiLinks(projectId).catch(() => null);
				send('run.end', {
					kind,
					count: items.length,
					version: saved.version,
					pilot: Boolean(maxBatchesOpt),
					remaining_batches: (!fromContracts && !fromBranches) ? Math.max(0, allBatches.length - batches.length) : 0,
					transitions: targets.size,
					transitionScope: design ? 'outline' : fromContracts ? 'contracts' : 'model',
					covered: covered.size,
					kept_reviews: keptReviews,
					families: familyCoverage(items),
					coverage_mode: resolvedCoverageMode,
					include_single_entries: resolvedIncludeSingleEntries,
					closed_loop_coverage: {
						total: closedLoopCoverage.cells.length,
						covered: closedLoopCoverage.covered_cells.length,
						missing: closedLoopCoverage.missing_cells.length,
						excluded: closedLoopCoverage.excluded_entries.length,
						gaps: closedLoopCoverage.gaps.length
					}
				});
				return;
			}

			const points = await loadArtifact(root, projectId, 'points');
			// 分支驱动与合同驱动共用同一道大纲闸门：范围只有一份。
			if (outline?.items.length && (points.source_outline_digest !== outline.digest || outline.items[0].status !== 'approved' || outline.items[0].source_ecsm_digest !== frozen.digest)) {
				throw new Error('请按已批准的当前大纲生成并批准测试点');
			}
			if (points.items.length === 0) throw new Error('还没有测试点：先生成测试点');
			const lastCaseRun = body.only_failed === true ? listRuns(root, projectId).filter((r) => r.kind === 'cases').at(-1) : null;
			const failedTargetIds = lastCaseRun ? [...new Set([...(lastCaseRun.failed_ids || []), ...(lastCaseRun.pending_ids || [])])] : [];
			const scopedIds = Array.isArray(body.point_ids) && body.point_ids.length
				? new Set(body.point_ids)
				: (body.only_failed === true && failedTargetIds.length ? new Set(failedTargetIds) : null);
			let inScope = scopedIds ? points.items.filter((point) => scopedIds.has(point.point_id)) : points.items;
			if (Array.isArray(body.point_ids) && body.point_ids.length && inScope.length !== scopedIds.size) throw new Error('选择的测试点不存在');
			let variant = null;
			if (body.case_variant) {
				const requested = body.case_variant;
				const alternatives = String(inScope[0]?.action || '').split(/或/).map((entry) => entry.trim());
				const position = alternatives.indexOf(requested.action);
				if (inScope.length !== 1 || !scopedIds || requested.point_id !== inScope[0].point_id ||
					alternatives.length < 2 || position < 0 || body.draft !== false ||
					body.replace === true || body.retry_defective === true || body.review_repair) {
					throw new Error('请选择同一已批准测试点中明确写出的单条触发路径');
				}
				variant = { point_id: requested.point_id, case_role: 'path-' + (position + 1), action: requested.action };
			}
			if (frozen && points.source_ecsm_digest !== frozen.digest) {
				throw new Error('请先按当前冻结模型生成并批准测试点');
			}
			// 试跑绝不自动批准或改写正式测试点，也不覆盖正式用例（写入独立候选工件 pilot-cases）。
			// 无论选中点是否已全部批准，只要请求明确 pilot: true 或旧客户端传 auto_approve_selected: true，一律走隔离试跑。
			const hasUnapprovedInScope = inScope.some((item) => item.review_status !== 'approved');
			const isPilotRun = body.pilot === true || body.auto_approve_selected === true;
			if (frozen && !isPilotRun && hasUnapprovedInScope) {
				throw new Error('请先按当前冻结模型生成并批准测试点');
			}
			const targetCasesKind = isPilotRun ? 'pilot-cases' : 'cases';
			const facts = frozen?.inputs.facts || await loadArtifact(root, projectId, 'facts');
			const factIds = new Set(facts.items.map((fact) => fact.fact_id));
			const pointIds = new Set(points.items.map((point) => point.point_id));
			const pointMap = new Map(points.items.map((point) => [point.point_id, point]));
			const current = await loadArtifact(root, projectId, targetCasesKind);
			const repair = body.review_repair ? await reviewRepairInput(projectId, 'cases', body.review_repair.object_id, body.review_repair.finding_indexes) : null;
			if (repair && (body.retry_defective !== true || body.replace === true || body.review_repair.basis !== repair.basis ||
				!Array.isArray(body.case_ids) || body.case_ids.length !== 1 || body.case_ids[0] !== repair.item.case_id ||
				!scopedIds || scopedIds.size !== 1 || !scopedIds.has(repair.item.point_id))) {
				throw new Error('修改范围或基线已变化，请重新预览');
			}
			// 重跑默认只补缺口：整轮重生成必须显式要求，only_failed 模式强制不覆盖已完成批次。
			const onCurrentPoints = current.source_points_digest === digestOf(points.items);
			const replaceCases = body.replace === true && body.only_failed !== true &&
				!(persistedJob && body._resume_job && onCurrentPoints);
			if (!replaceCases && current.items.length && current.source_points_digest && current.source_points_digest !== digestOf(points.items)) {
				throw new Error('测试点已更新，追加/补跑用例须基于同一版测试点，请先整轮重新生成用例（replace: true）');
			}
			if (replaceCases) await archiveArtifact(root, projectId, 'cases');
			// 只重做判定不合格的個案：结构闸门拦下的用例回到缺口，合格的原样保留。
			const retained = replaceCases ? [] : current.items.slice();
			let reviewFeedback = new Map();
			const redo = new Map();
			const redoPoints = new Set();
			if (body.retry_defective === true && !replaceCases) {
				const factsForLint = frozen?.inputs.facts || await loadArtifact(root, projectId, 'facts');
				const ids = new Set(points.items.map((point) => point.point_id));
				const fids = new Set(factsForLint.items.map((fact) => fact.fact_id));
				const pmap = new Map(points.items.map((point) => [point.point_id, point]));
				const defective = new Set();
				const defectNotes = new Map();
				const pushDefectNote = (caseId, msg) => {
					if (!msg) return;
					if (!defectNotes.has(caseId)) defectNotes.set(caseId, []);
					const arr = defectNotes.get(caseId);
					if (arr.length < 8 && !arr.includes(msg)) arr.push(msg);
				};
				const retryQuality = evaluateCaseQuality(retained, {
					allCases: retained,
					points: points.items,
					pointById: pmap,
					factIds: fids,
					...loadProtocolContext(projectId)
				});
				retained.forEach((item, idx) => {
					const qRes = retryQuality.results[idx];
					if (qRes.hardDefects.length) {
						defective.add(item.case_id);
						for (const d of qRes.hardDefects) pushDefectNote(item.case_id, `[${d.code}] ${d.message}`);
					}
				});
				// 内容评审退回也是不合格：只看结构错误会把语义退回当成已有产物跳过。
				const reviews = loadReviews(root, projectId);
				const reviewByCase = new Map(reviews.items.map((entry) => [entry.case_id, entry]));
				const semantic = new Map();
				for (const item of retained) {
					const entry = reviewByCase.get(item.case_id);
					const notes = defectNotes.get(item.case_id) || [];
					const hasContentReject = entry && (entry.review_kind === 'content' || entry.review_kind === 'model')
						&& entry.case_digest === caseDigest(item) && !PASS.has(entry.conclusion);
					if (hasContentReject) {
						defective.add(item.case_id);
						semantic.set(caseVariant(item), {
							case_id: item.case_id, basis: entry.basis || '', fields: entry.fields || {},
							findings: [...(entry.findings || []), ...notes.map((n) => ({ detail: n }))]
						});
					} else if (notes.length) {
						semantic.set(caseVariant(item), {
							case_id: item.case_id, basis: '结构/DBC 硬门禁自修', fields: {},
							findings: notes.map((n) => ({ detail: n }))
						});
					}
				}
				if (repair) {
					defective.add(repair.item.case_id);
					semantic.set(caseVariant(repair.item), { case_id: repair.item.case_id, findings: repair.findings });
				}
				// 限定范围时取「所选 ∩ 缺陷」：范围外的用例既不撤下也不改动，选 1 个点不会波及其他 19 条。
				const scoped = Array.isArray(body.point_ids) && body.point_ids.length ? new Set(body.point_ids) : null;
				const inScope = retained.filter((item) => defective.has(item.case_id) && (!scoped || scoped.has(item.point_id)));
				const targetedCases = Array.isArray(body.case_ids) ? new Set(body.case_ids) : null;
				const targeted = inScope.filter((item) => !targetedCases || targetedCases.has(item.case_id));
				for (const item of targeted) {
					redo.set(caseVariant(item), item);
					redoPoints.add(item.point_id);
				}
				if (redo.size) await archiveArtifact(root, projectId, 'cases');
				// 范围外的缺陷也要报数：不声不响跳过会让人以为它们合格。
				if (defective.size) {
					send('cases.defective', { case_ids: targeted.map((item) => item.case_id), count: targeted.length,
						semantic_returns: targeted.filter((item) => semantic.has(caseVariant(item))).length,
						out_of_scope: defective.size - targeted.length });
				}
				reviewFeedback = semantic;
			}
			// 增量影响重跑：显式指定 redo_selected=true 时，仅重做所选 point_ids 的用例，其余已批准用例原样保留。
			if (body.redo_selected === true && !replaceCases && Array.isArray(body.point_ids) && body.point_ids.length) {
				const redoSet = new Set(body.point_ids);
				for (const item of retained) {
					if (redoSet.has(item.point_id) && !redo.has(caseVariant(item))) {
						redo.set(caseVariant(item), item);
						redoPoints.add(item.point_id);
					}
				}
				if (redo.size) await archiveArtifact(root, projectId, 'cases');
			}
			// 旧用例先留着：新候选校验并保存成功后才按点撤下，生成失败时原用例仍可读。
			const delayed = outline?.items.length ? new Set((await loadArtifact(root, projectId, 'deferrals')).items
				.filter((item) => item.outline_digest === outline.digest && item.points_digest === digestOf(points.items)).map((item) => item.point_id)) : new Set();
			// 按变体级识别未完成测试点（P0-05）：任一变体缺失即纳入 pending，仅重跑缺失变体
			const pendingVarsBefore = pendingVariants(points, { source_points_digest: digestOf(points.items), items: retained }, digestOf(points.items), delayed);
			const pendingVarPointIds = new Set(pendingVarsBefore.map((v) => v.point_id));
			const done = new Set(retained.map((item) => item.point_id).filter((pid) => !pendingVarPointIds.has(pid)));
			for (const pointId of redoPoints) done.delete(pointId);
			if (variant && !retained.some((item) => caseVariant(item) === caseVariant(variant))) done.delete(variant.point_id);
			const pending = points.items.filter((point) => !done.has(point.point_id) && !delayed.has(point.point_id)
				&& (!scopedIds || scopedIds.has(point.point_id))
				&& matchesSection(`${point.requirement || ''} ${point.module || ''} ${point.action || ''}`));
			// Structured points carry a full assertion checklist; a batch of 8 would
			// overflow the completion budget and silently truncate the JSON.
			// Measured on V5: one case renders ~1300 + 400×assertions JSON chars.
			const assertionLoad = pending.reduce((sum, point) => sum + (point.expected_items?.length || 1), 0);
			const structured = pending.some((point) => point.expected_items?.length);
			const perCase = 1300 + 400 * (assertionLoad / Math.max(1, pending.length));
			const batchSize = structured ? Math.max(1, Math.min(CASE_BATCH, Math.floor(12000 / perCase))) : CASE_BATCH;
			const allBatches = chunk(pending, batchSize).slice(0, CASE_MAX_BATCHES);
			const batches = maxBatchesOpt > 0 ? allBatches.slice(0, maxBatchesOpt) : allBatches;
			let items = retained.slice();
			let droppedTotal = 0;
			const droppedReasons = {};
			const bindingDoc = frozen?.inputs.bindings || loadBindings(root, projectId);
			const visualLibrary = await moduleCaseVisuals(projectInfo, projectId, bindingDoc);
			const reusableFigures = confirmedFigures(current.items);
			const previousByVariant = new Map((current.source_points_digest === digestOf(points.items) ? current.items : []).map((item) => [caseVariant(item), item]));
			const variantKeyForPointRole = (pointId, roleValue) => {
				const role = String(roleValue || 'primary');
				const point = pointMap.get(pointId);
				if (!point) return role === 'primary' ? String(pointId || '') : `${pointId}::${role}`;
				const expected = expectedPointVariants(point);
				const hit = expected.find((entry) => (entry.variant_id || 'primary') === role);
				if (hit) return hit.key;
				if (role === 'primary' && expected.length === 1 && !expected[0].variant_id) return expected[0].key;
				return `${pointId}::${role}`;
			};
			const variantKeyForItem = (item) => variantKeyForPointRole(item?.point_id, item?.case_role || item?.variant_id || 'primary');
			const variantKeyForDrop = (drop) => variantKeyForPointRole(drop?.point_id, drop?.variant_id || 'primary');
			const requestedKeysForPoint = (pid) => {
				const prior = pendingVarsBefore.filter((entry) => entry.point_id === pid).map((entry) => entry.key);
				const point = pointMap.get(pid);
				const expected = point ? expectedPointVariants(point).map((entry) => entry.key) : [];
				const keys = new Set(prior.length ? prior : expected);
				for (const [, redoItem] of redo) {
					if (redoItem.point_id === pid) keys.add(variantKeyForPointRole(pid, redoItem.case_role || 'primary'));
				}
				return [...keys];
			};
			const metaForKey = (key) => {
				const idx = String(key).indexOf('::');
				const pid = idx >= 0 ? String(key).slice(0, idx) : String(key);
				const point = pointMap.get(pid);
				const expected = point ? expectedPointVariants(point) : [];
				const hit = expected.find((entry) => entry.key === key);
				if (hit) return hit;
				const role = idx >= 0 ? String(key).slice(idx + 2) : 'primary';
				const redoHit = [...redo.values()].find((item) => item.point_id === pid && (item.case_role || 'primary') === role);
				if (redoHit && redoHit.variant_action !== undefined) return { point_id: pid, variant_id: role === 'primary' ? '' : role, key };
				return { point_id: pid, variant_id: role === 'primary' ? '' : role, key };
			};
			const roleForKey = (key) => metaForKey(key).variant_id || 'primary';
			const manualFor = (pointId, role) => {
				const previous = previousByVariant.get(caseVariant({ point_id: pointId, case_role: role }));
				return previous && (!role || role === (previous.case_role || 'primary')) ? (previous.image_refs || []).filter((figure) => figure.manual) : [];
			};
			let imageWarning = '';
			const caseSignalBundle = buildSignalIndex(projectInfo.dir, { enabledSources: enabledProtocolSources() });
			const caseSignalIndex = caseSignalBundle.index;
			const caseFeaturesDoc = frozen?.inputs.features || await loadArtifact(root, projectId, 'features');
			const uiIndex = loadUiIndex(root, projectId);
			const uiStatesByNode = new Map();
			const pushNodeState = (nodeKey, stateVal) => {
				if (!nodeKey || !stateVal || stateVal === '变体' || stateVal === 'state_variant') return;
				const list = uiStatesByNode.get(nodeKey) || [];
				if (!list.includes(stateVal)) list.push(stateVal);
				uiStatesByNode.set(nodeKey, list);
			};
			for (const obj of uiIndex?.objects || []) {
				const st = obj.state;
				if (!st || st === '变体' || st === 'state_variant') continue;
				pushNodeState(obj.node_id || obj.n, st);
				pushNodeState(obj.board, st);
				pushNodeState(obj.parent, st);
			}
			const signalDetails = (name, fallback = {}) => {
				const meta = caseSignalIndex.get(String(name || '').replace(/[\s_-]/g, '').toLowerCase());
				return {
					...fallback,
					name,
					message: fallback.message || meta?.message || '',
					message_id: fallback.message_id || meta?.message_id || '',
					direction: fallback.direction || (meta?.transmitter ? directionOf(meta.transmitter) : ''),
					cycle: fallback.cycle || meta?.cycle || '',
					valueDesc: fallback.valueDesc || meta?.valueDesc || '',
					initial: fallback.initial || meta?.initial || '',
					invalid: fallback.invalid || meta?.invalid || ''
				};
			};
			const byFact = new Map();
			for (const binding of bindingDoc.items) {
				for (const factId of binding.subject.fact_ids || []) {
					const entry = byFact.get(factId) || { controls: [], ambiguousControls: [], signals: [] };
					if (binding.kind === 'control' && binding.status === 'ambiguous') {
						entry.ambiguousControls.push({
							name: binding.subject.name,
							candidates: (binding.candidates || []).map((c) => `${c.name}${c.node_id ? `(${c.node_id})` : ''}`).slice(0, 4)
						});
						byFact.set(factId, entry);
						continue;
					}
					if (binding.status !== 'bound' || !binding.target) continue;
					const target = binding.kind === 'control'
						? {
							name: binding.subject.name,
							businessName: stripDesignComponentPrefix(binding.subject.name),
							componentName: binding.target.name || binding.subject.name,
							node_id: binding.target.node_id,
							page: binding.target.page || binding.subject.page || '',
							states: uiStatesByNode.get(binding.target.node_id) || []
						}
						: signalDetails(binding.subject.name, { message: binding.target.message, message_id: binding.target.message_id });
					entry[binding.kind === 'control' ? 'controls' : 'signals'].push(target);
					byFact.set(factId, entry);
				}
			}
			// 未绑定但协议来源（DBC/Excel矩阵）能精确唯一命中的信号也要给出报文、方向与枚举，否则准备项写不出基线读回。
			// 拼写有差异的信号不给：那属于待裁决，不自动替换。
			const hintDbc = hasCapability('protocol') && declaredSource('dbc')
				? parseDbc(path.join(root, 'projects', projectId, declaredSource('dbc'))) : null;
			const exactSignals = new Map();
			const matchesSignal = (name) => {
				if (!exactSignals.has(name)) exactSignals.set(name, locateSignal(hintDbc, name));
				return exactSignals.get(name);
			};
			const formatValueTable = (signal) => {
				if (signal?.valueDesc) return signal.valueDesc;
				if (!signal?.valueTable) return '';
				return Object.entries(signal.valueTable).map(([k, v]) => `${k}:${v}`).join(' / ');
			};
			const hintsFor = (point) => {
				const merged = { controls: [], ambiguousControls: [], signals: [] };
				for (const factId of point.fact_refs || []) {
					const entry = byFact.get(factId);
					if (!entry) continue;
					merged.controls.push(...entry.controls);
					merged.ambiguousControls.push(...(entry.ambiguousControls || []));
					merged.signals.push(...entry.signals);
				}
				const feedbackAttribution = resolvePointFeedbackAttribution(point, {
					facts: facts.items,
					features: caseFeaturesDoc.items,
					bindings: bindingDoc.items,
					signalIndex: caseSignalIndex,
					dut: dutNode(),
					surface: defaultSurface()
				});
				if (feedbackAttribution.status === 'unique_feedback' && feedbackAttribution.attributions?.length) {
					for (const attr of feedbackAttribution.attributions) {
						if (attr.feedback_signal && !merged.signals.some((s) => s.name === attr.feedback_signal)) {
							merged.signals.push(signalDetails(attr.feedback_signal, { message: attr.message, message_id: attr.message_id }));
						}
					}
				}
				const subjects = (point.expected_items || []).flatMap((entry) => [entry.signal || entry.object, ...(entry.signals || [])]);
				for (const name of new Set(subjects)) {
					if (!hintDbc || !name) continue;
					const hits = matchesSignal(name);
					if (hits.length !== 1) continue;
					const { message, signal } = hits[0];
					const bound = merged.signals.find((item) => item.name === name);
					if (bound && (bound.message !== message.name || Number(bound.message_id) !== Number(message.id))) continue;
					merged.signals.push({
						name, message: message.name, message_id: message.id,
						direction: directionOf(message.transmitter),
						cycle: message.cycle || '',
						valueDesc: formatValueTable(signal),
						initial: signal.initial || '',
						invalid: signal.invalid || ''
					});
				}
				const aligned = alignObligationsWithSources([point], bindingDoc, caseSignalBundle, {
					enabledSources: enabledProtocolSources(),
					sourceVersions: caseSignalBundle.sourceVersions
				});
				if (aligned[0] && aligned[0].mode !== 'pure_ui' && Array.isArray(aligned[0].signals)) {
					for (const sig of aligned[0].signals) {
						if (sig?.name && !merged.signals.some((s) => s.name === sig.name)) {
							merged.signals.push(signalDetails(sig.name, { message: sig.message, message_id: sig.message_id, direction: sig.direction }));
						}
					}
				}
				const dedupe = (list) => [...new Map(list.map((item) => [item.name, item])).values()];
				return {
					controls: dedupe(merged.controls),
					ambiguousControls: dedupe(merged.ambiguousControls),
					signals: dedupe(merged.signals),
					feedbackAttribution
				};
			};
			const run = startRun(root, projectId, {
				points_digest: digestOf(points.items), points_version: points.version,
				ecsm_digest: frozen?.digest || null, outline_digest: outline?.digest || null,
				cases_version: current.version, cases_digest: current.digest,
				role, provider: model.provider, model: model.model, skill: STAGE_SKILLS.cases,
				instructions_digest: digestOf(instructions), point_ids: pending.map((point) => point.point_id)
			});
			send('run.manifest', { run_id: run.run_id, baseline_digest: run.baseline_digest, batches: batches.length, pending: pending.map((point) => point.point_id) });
			let tracked = current;
			let stopped = null;
			const failedPoints = [];
			const droppedDetailsByPoint = new Map();
			// Each batch is persisted on its own: a later failure keeps earlier work.
			const persist = async (nextItems) => {
				const release = await acquireLock(root, moduleLockKey(projectId));
				try {
					assertWritable(projectId);
					const latest = await loadArtifact(root, projectId, targetCasesKind);
					if (latest.version !== tracked.version || latest.digest !== tracked.digest) throw new Error('生成期间用例已被修改，请重新生成');
					if (repair && latest.version === current.version
						&& (await reviewRepairInput(projectId, 'cases', body.review_repair.object_id, body.review_repair.finding_indexes)).basis !== repair.basis) {
						throw new Error('审查资料或选中的意见已有变化，请重新预览');
					}
					if (frozen && (await requireFrozenModel(projectId)).digest !== frozen.digest) throw new Error('生成期间 ECSM 已变化，请重试');
					if (outline?.items.length && (await loadArtifact(root, projectId, 'outline')).digest !== outline.digest) throw new Error('测试大纲已变化，请重试');
					if (await branchOutlineStale(projectId, outline?.items[0])) throw new Error(staleBranchOutlineMessage);
					if (digestOf((await loadArtifact(root, projectId, 'points')).items) !== digestOf(points.items)) throw new Error('生成期间测试点已变化，请重试');
					const saved = await commitWithLockGuard({
						dataRoot: root,
						lockKey: moduleLockKey(projectId),
						ownerId: release.ownerId,
						commit: (lockCheck) => saveArtifact(root, projectId, targetCasesKind, {
							version: tracked.version,
							items: nextItems,
							meta: { source_points_digest: digestOf(points.items), source_points_version: points.version, source_ecsm_digest: frozen?.digest || null, pilot_mode: isPilotRun },
						}, { lockCheck }),
					});
					tracked = saved;
					return saved;
				} finally {
					await release();
				}
			};
			const genConcurrency = Math.max(1, Math.min(GEN_CONCURRENCY_CAP, Math.round(Number(body.concurrency) || GEN_CONCURRENCY_DEFAULT)));
			const hardDbcStatuses = HARD_DBC_STATUSES;
			const batchProtoCtx = hintDbc ? { protocolRequired: true, dbc: hintDbc, dbcError: '' } : { protocolRequired: false, dbc: null, dbcError: '' };
			const initialUntouched = items.filter((item) => !redo.has(caseVariant(item)));
			await runPool(batches, genConcurrency, async (batch, index) => {
				send('phase', { step: index + 1, total: batches.length, label: `展开用例 ${index + 1}/${batches.length}` });
				const batchPoints = batch.map((point) => point.point_id);
				const hints = {};
				const visualsByPoint = {};
				for (const point of batch) {
					const automatic = await visualLibrary.forPoint(point).catch((error) => { imageWarning = error.message; return []; });
					const figures = [...manualFor(point.point_id), ...automatic];
					visualsByPoint[point.point_id] = figures;
					const retryVariants = [...redo.values()].filter((item) => item.point_id === point.point_id);
					const reviews = retryVariants.map((item) => reviewFeedback.get(caseVariant(item))).filter(Boolean);
					const review = reviews.length ? { ...reviews[0], case_id: reviews.map((entry) => entry.case_id).join('、'),
						findings: reviews.flatMap((entry) => entry.findings || []) } : null;
					hints[point.point_id] = { ...hintsFor(point), figures, review, variant,
						retryRoles: retryVariants.map((item) => item.case_role || 'primary'),
						retryPaths: retryVariants.filter((item) => item.variant_action).map((item) => ({ case_role: item.case_role, action: item.variant_action })) };
				}
				const runSlice = async (slicePoints, sliceUntouched, opts = {}) => {
					const sliceIds = slicePoints.map((p) => p.point_id);
					let sliceRequestedKeys = new Set(opts.requestedKeys ? [...opts.requestedKeys] : sliceIds.flatMap((pid) => requestedKeysForPoint(pid)));
					const missingRetryCall = Boolean(opts.missingRetry);
					const writingPoints = slicePoints.map((point) => {
						if (!hintDbc || !point.expected_items?.length) return point;
						const confirmed = hints[point.point_id].signals.filter((item) => item.message && item.message_id);
						const known = new Set(confirmed.map((item) => item.name));
						const protocol_readbacks = Object.fromEntries(confirmed.filter(({ name }) => matchesSignal(name).length === 1)
							.map(({ name }) => [name, { message: matchesSignal(name)[0].message.name, message_id: matchesSignal(name)[0].message.id }]));
						return { ...point, protocol_readbacks, expected_items: point.expected_items.map((entry) => {
							const fields = [...new Set([...(entry.signals || []), entry.signal ||
								(/^can_(request|feedback)$/.test(entry.kind) ? entry.object : '')].filter(Boolean))];
							const missing = fields.filter((name) => !known.has(name) && matchesSignal(name).length !== 1);
							return missing.length ? { ...entry, binding_blocked: true, blocking: true,
								unresolved: [entry.unresolved, '通信来源未唯一确认原文字段「' + missing.join('、') + '」'].filter(Boolean).join('；') } : entry;
						}) };
					});
					const writingPointMap = new Map(writingPoints.map((point) => [point.point_id, point]));
					const sliceHints = {};
					for (const pid of sliceIds) {
						const base = hints[pid] || {};
						const roles = [...new Set([...sliceRequestedKeys].filter((key) => metaForKey(key).point_id === pid).map(roleForKey))];
						const showRoles = roles.length > 0 && (roles.length > 1 || roles.some((role) => role !== 'primary') || missingRetryCall);
						sliceHints[pid] = {
							...base,
							expectedRoles: showRoles ? roles : [],
							retryRoles: missingRetryCall ? [] : (base.retryRoles || [])
						};
					}
					const prompt = casePrompt(writingPoints, projectInfo.name, sliceHints);
					const environment = outline?.items[0]?.environment;
					const skillPrompt = formatDomainSkillPrompt(matchDomainSkills(root, writingPoints.map((p) => `${p.requirement || ''} ${p.action || ''} ${p.expected || ''}`).join('\n'), { projectId }));
					const steerPrompt = formatSteerAndNotify(index + 1);
					const caseInput = [
						prompt,
						environment ? '本轮环境可观察范围：' + environment + '\n区分可验证项与受限项。' : '',
						skillPrompt,
						steerPrompt
					].filter(Boolean).join('\n\n');
					const emitImageWarning = (error) => { imageWarning = error.message; };
					const sliceVisuals = Object.fromEntries(sliceIds.map((id) => [id, visualsByPoint[id]]));
					const sliceDiags = [];
					const returnedKeys = [];
					const illegalKeys = [];
					const duplicateKeys = [];
					const recordRawKeys = (parsedDoc, tag) => {
						const rawCases = Array.isArray(parsedDoc?.cases) ? parsedDoc.cases.filter((entry) => entry && typeof entry === 'object') : [];
						const localSeen = new Set();
						const beforeIllegal = illegalKeys.length;
						const beforeDuplicate = duplicateKeys.length;
						for (const rawCase of rawCases) {
							const pid = String(rawCase.point_id || '').trim();
							if (!pid || !sliceIds.includes(pid)) {
								illegalKeys.push(pid || '(empty)');
								continue;
							}
							const key = variantKeyForPointRole(pid, rawCase.case_role || rawCase.variant_id || 'primary');
							returnedKeys.push(key);
							if (!sliceRequestedKeys.has(key)) {
								illegalKeys.push(key);
								continue;
							}
							if (localSeen.has(key)) duplicateKeys.push(key);
							localSeen.add(key);
						}
						if (illegalKeys.length > beforeIllegal || duplicateKeys.length > beforeDuplicate) {
							sliceDiags.push({ stage: tag === 'initial' ? 'illegal_or_duplicate_key' : `missing_retry_${tag}`, point_ids: sliceIds, illegal_keys: illegalKeys.slice(beforeIllegal), duplicate_keys: duplicateKeys.slice(beforeDuplicate) });
						}
					};
					const filterAdded = (resultSet, allowedKeys, tag) => {
						if (!resultSet?.added?.length) return;
						const kept = [];
						for (const cand of resultSet.added) {
							const key = variantKeyForItem(cand);
							if (allowedKeys.has(key)) { kept.push(cand); continue; }
							resultSet.dropped.push({
								point_id: cand.point_id, variant_id: cand.case_role || 'primary', variant_key: key,
								reason: 'UNREQUESTED_VARIANT', issues: [{ message: `返回了本轮未请求的变体 ${key}` }]
							});
							sliceDiags.push({ stage: tag === 'initial' ? 'unrequested_variant' : `missing_retry_${tag}`, point_ids: sliceIds, key, reason: 'UNREQUESTED_VARIANT' });
						}
						resultSet.added = kept;
					};
					const rawText = await collectCase(model, projectId, instructions + caseInput, sliceVisuals, emitImageWarning);
					const parsed = parseJson(rawText);
					if (!parsed) {
						send('batch.parse_failed', { batch: index + 1, chars: String(rawText || '').length, tail: String(rawText || '').slice(-200) });
						sliceDiags.push({ stage: 'parse_failed', point_ids: sliceIds, raw_chars: String(rawText || '').length, parsed_ok: false, tail: String(rawText || '').slice(-200) });
					}
					recordRawKeys(parsed, 'initial');
					for (const pid of sliceIds) {
						const point = pointMap.get(pid);
						const expected = point ? expectedPointVariants(point) : [];
						if (expected.some((entry) => entry.variant_id)) continue;
						const returnedFor = returnedKeys.filter((key) => metaForKey(key).point_id === pid);
						if (!returnedFor.length) continue;
						const primaryKey = variantKeyForPointRole(pid, 'primary');
						if (!returnedFor.includes(primaryKey)) sliceRequestedKeys.delete(primaryKey);
						for (const key of returnedFor) sliceRequestedKeys.add(key);
					}
					const merged = mergeCasesDetailed(sliceUntouched, parsed, new Set(sliceIds), writingPointMap);
					if (parsed && merged.added.length === 0 && merged.dropped.length === 0) {
						sliceDiags.push({ stage: 'empty_output', point_ids: sliceIds, raw_chars: String(rawText || '').length, parsed_ok: true, keys: Object.keys(parsed || {}).slice(0, 8) });
					}
					filterAdded(merged, sliceRequestedKeys, 'initial');
					// 共享批内确定性校验（统一质量计算入口 evaluateCaseQuality：DBC 硬缺陷 + lint 硬错误），首次候选与回炉候选复用同一逻辑，按变体隔离归属。
					const evaluateBatchCandidates = (resultSet, tagPrefix, referenceUntouched = sliceUntouched) => {
						if (!resultSet?.added?.length) return;
						const tagged = resultSet.added.map((c, idx) => ({
							...c,
							candidate_id: c.candidate_id || c.case_id || `${tagPrefix}-B${index + 1}-${idx + 1}`
						}));
						const batchQuality = evaluateCaseQuality(tagged, {
							allCases: [...referenceUntouched, ...tagged],
							points: writingPoints,
							pointById: writingPointMap,
							pointIds: new Set(sliceIds),
							factIds,
							...batchProtoCtx
						});
						if (batchQuality.systemDefects.length) {
							resultSet.dropped.push(...tagged.map((candidate) => ({
								point_id: candidate.point_id, variant_id: candidate.case_role || 'primary', variant_key: variantKeyForItem(candidate),
								reason: 'SYSTEM_QUALITY_BLOCK',
								issues: batchQuality.systemDefects.map(({ code, message }) => ({ message: `[${code}] ${message}` }))
							})));
							resultSet.added = [];
							return;
						}
						const rejectedVariants = new Set();
						const rejectReasons = new Map();
						const recordReject = (cand, reason, msg) => {
							const vKey = variantKeyForItem(cand);
							rejectedVariants.add(vKey);
							if (!rejectReasons.has(vKey)) {
								rejectReasons.set(vKey, {
									point_id: cand.point_id,
									variant_id: cand.case_role || 'primary',
									variant_key: vKey,
									candidate_id: cand.candidate_id,
									reason,
									issues: []
								});
							}
							rejectReasons.get(vKey).issues.push({ message: msg });
						};
						tagged.forEach((cand, idx) => {
							const qRes = batchQuality.results[idx];
							for (const defect of qRes.hardDefects) {
								if (defect.disposition === 'clarify_requirement' || defect.code === 'ALL_ASSERTIONS_DEFERRED') continue;
								const isDbc = String(defect.code || '').startsWith('DBC_');
								const existing = rejectReasons.get(variantKeyForItem(cand));
								const nextReason = isDbc || existing?.reason === 'DBC_HARD_DEFECT' ? 'DBC_HARD_DEFECT' : 'LINT_HARD_DEFECT';
								recordReject(cand, nextReason, `[${defect.code}] ${defect.message}`);
							}
						});
						if (rejectedVariants.size > 0) {
							resultSet.added = tagged.filter((c) => !rejectedVariants.has(variantKeyForItem(c)));
							for (const [, entry] of rejectReasons) {
								resultSet.dropped.push({
									point_id: entry.point_id,
									variant_id: entry.variant_id,
									variant_key: entry.variant_key,
									candidate_id: entry.candidate_id,
									reason: entry.reason,
									assertion_refs: [],
									issues: entry.issues
								});
							}
						} else {
							resultSet.added = tagged;
						}
					};
					evaluateBatchCandidates(merged, 'TMP');
					const repairable = new Set(['CAPTURE_NOT_RECORDING', 'TRIGGER_MISSING', 'OBSERVATION_MISSING',
						'OBSERVATION_OBJECT_MISMATCH', 'OBSERVATION_WRONG_SURFACE', 'EXPECTED_EMPTY',
						'STEP_NO_PLACE', 'STEP_PLACE_AMBIGUOUS', 'TIMING_NO_ORIGIN', 'ASSERTION_WINDOW_MISMATCH',
						'NO_OBSERVATION_STEP', 'NO_EXECUTABLE_ASSERTIONS', 'SIGNAL_BINDING_UNRESOLVED',
						'ASSERTION_COVERAGE_MISSING', 'ASSERTION_FRAME_COUNT_MISMATCH', 'ASSERTION_REF_MISMATCH', 'DBC_HARD_DEFECT', 'LINT_HARD_DEFECT',
						'CONDITION_BRANCH_COLLISION', 'PENDING_IN_EXPECTED']);
					const addedVariants = new Set(merged.added.map(variantKeyForItem));
					const returnedDrops = merged.dropped.filter((drop) => (repairable.has(drop.reason) || drop.issues?.length)
						&& !addedVariants.has(variantKeyForDrop(drop)));
					if (returnedDrops.length) {
						const retryIds = new Set(returnedDrops.map((drop) => drop.point_id));
						const retryVariantKeys = new Set(returnedDrops.map(variantKeyForDrop));
						send('batch.candidate_rejected', { batch: index + 1, attempt: 1, candidates: returnedDrops });
						const retryPoints = writingPoints.filter((point) => retryIds.has(point.point_id));
						const feedback = returnedDrops.map((drop) =>
							`${drop.point_id}(变体 ${drop.variant_id || 'primary'}) ${drop.reason} ${(drop.assertion_refs || []).join('、')} ${(drop.issues || []).map((issue) => issue.message).join('；')}`);
						try {
							const retryInput = casePrompt(retryPoints, projectInfo.name, sliceHints)
								+ '\n只重新提交本次校验未通过的测试点及对应变体。修正下列问题：\n' + feedback.join('\n')
								+ '\n修正提示：若为 ASSERTION_TARGET_CONFLICT，请将 expected_items[].target 严格改为与测试点来源义务一字不差的原目标文本（删除擅自添加的“显示为”前缀或末尾括号补充说明）；若为 ASSERTION_WINDOW_MISMATCH，请将 delay_s / 时间窗口严格改为与测试点来源义务一致的数值与单位；若为 STEP_NO_PLACE 或 STEP_PLACE_AMBIGUOUS，请在每条（含跳转/切换后）步骤开头明确写出具体页面、界面、窗口、物理接口或设备名称；若为 TRIGGER_MISSING，请先补写一条 role 为 action 的具体触发或进入界面步骤，并将该步骤的 key 填入对应 expected_items[].trigger（ui_immediate / ui_feedback / can_* 非只读类型严禁将 trigger 留空）；若为 TIMING_NO_ORIGIN，请补充原文规定的计时起点 since 或移除原文未要求的时限；若为 OBSERVATION_OBJECT_MISMATCH，请将对应 expected_items[].object 名称一字不差写入其锚定的 observe 步骤的【】内（且每个 observe 步骤仅保留一对【】）；若为 STEP_MULTIPLE_OBJECTS，请拆成多个独立 observe 步骤；若为 EXPECTED_EMPTY，请补全非空的 expected_items（含 object/target/kind/observe），若确有阻断缺口则写入 deferred_items 并写明 unresolved；若为 DBC 硬缺陷（unknown_signal / unknown_message / ambiguous_message / value_out_of_range），请优先替换为提示中给出的 DBC 合法报文/信号并确保赋值不超位宽，若 DBC 确无对应信号或存在歧义请勿写入可执行字段，改移入 deferred_items 标待确认；若为 CONDITION_BRANCH_COLLISION，请按来源互斥前提拆成独立变体或删除未获来源支持的相反结果，禁止同对象同观察窗并存互斥判据；若为 PENDING_IN_EXPECTED，请把待裁决判据移入 deferred_items 并写明 unresolved，不得留在 expected_items；若为 LINT_HARD_DEFECT，请按错误码修正（STEP_NO_PLACE 补齐执行/观察位置；BASELINE_NO_MESSAGE 补齐报文或移入 deferred_items；STEP_UNNAMED_SIGNAL 点名具体信号或报文；ASSERTION_COMPOUND_OBJECT 拆成独立判据；ASSERTION_TARGET_CONFLICT 恢复原目标文本；PASSIVE_READBACK_AS_TRIGGER 改关联真实触发步骤；STEP_NOT_OBSERVATION 将纯等待/操作改为 role: action）。'
								+ '；若为 DOC_REVIEW_CASE，请删除读取文档/功能清单/修订记录步骤，改为车机界面/总线的运行态验证；若为 EXPECTED_VAGUE，请把“根据…调节/正常显示”改写为原文明确的具体数值、百分比、报文取值或状态词。'
								+ (environment ? '\n本轮环境可观察范围：' + environment : '');
							const retryVisuals = Object.fromEntries([...retryIds].map((id) => [id, visualsByPoint[id]]));
							const repair = parseJson(await collectCase(model, projectId, instructions + retryInput, retryVisuals, emitImageWarning));
							const retried = mergeCasesDetailed([...sliceUntouched, ...merged.added], repair, retryIds, writingPointMap);
							// 仅保留本次实际请求回炉的变体（含 redo 指定的变体），防止回炉意外引入未请求路径
							const allowedRetryVariants = new Set([...retryVariantKeys, ...redo.values().map((item) => variantKeyForPointRole(item.point_id, item.case_role || 'primary'))]);
							filterAdded(retried, allowedRetryVariants, 'repair');
							evaluateBatchCandidates(retried, 'RETRY', [...sliceUntouched, ...merged.added]);
							merged.added.push(...retried.added);
							const recoveredVariants = new Set(retried.added.map(variantKeyForItem));
							merged.dropped = merged.dropped.filter((drop) => !recoveredVariants.has(variantKeyForDrop(drop))).concat(retried.dropped);
						} catch (error) {
							send('batch.repair_failed', { batch: index + 1, point_ids: [...retryIds], error: error.message });
							sliceDiags.push({ stage: 'repair_failed', point_ids: [...retryIds], error: error.message });
						}
					}
					const reconcileState = () => {
						const completed = new Set(merged.added.map(variantKeyForItem).filter((key) => sliceRequestedKeys.has(key)));
						const rejectedMap = new Map();
						for (const drop of merged.dropped) {
							const key = variantKeyForDrop(drop);
							if (!sliceRequestedKeys.has(key) || completed.has(key)) continue;
							const issueMessages = (drop.issues || []).map((issue) => issue.message || String(issue)).filter(Boolean).slice(0, 4);
							if (!rejectedMap.has(key)) {
								rejectedMap.set(key, {
									point_id: drop.point_id, variant_id: drop.variant_id || roleForKey(key), variant_key: key,
									reason: drop.reason || 'CANDIDATE_REJECTED', messages: issueMessages
								});
							} else if (drop.reason) {
								rejectedMap.get(key).messages.push(drop.reason);
							}
						}
						const missing = [...sliceRequestedKeys].filter((key) => !completed.has(key) && !rejectedMap.has(key))
							.map((key) => ({ ...metaForKey(key), reason: 'NOT_RETURNED' }));
						return { completed, rejectedMap, missing };
					};
					let state = reconcileState();
					if (state.missing.length && merged.added.length > 0 && !missingRetryCall && !aborted && !isRunPaused()) {
						const missKeys = new Set(state.missing.map((entry) => entry.key));
						const missPids = new Set(state.missing.map((entry) => entry.point_id));
						const retryPoints = writingPoints.filter((point) => missPids.has(point.point_id));
						const retryHints = {};
						for (const point of retryPoints) {
							const base = hints[point.point_id] || {};
							const roles = [...new Set(state.missing.filter((entry) => entry.point_id === point.point_id).map((entry) => roleForKey(entry.key)))];
							retryHints[point.point_id] = { ...base, expectedRoles: roles, retryRoles: [] };
						}
						const missingLines = state.missing.map((entry) => `- ${entry.point_id}（变体 ${entry.variant_id || 'primary'}）`);
						const retryInput = casePrompt(retryPoints, projectInfo.name, retryHints)
							+ '\n上一轮只返回了部分结果。以下变体从未返回且未被明确拒绝，请只补齐这些变体，不要重复已合格项：\n' + missingLines.join('\n');
						try {
							const retryVisuals = Object.fromEntries([...missPids].map((id) => [id, visualsByPoint[id]]));
							const retryRaw = await collectCase(model, projectId, instructions + retryInput, retryVisuals, emitImageWarning);
							const retryParsed = parseJson(retryRaw);
							if (!retryParsed) {
								sliceDiags.push({ stage: 'missing_retry_parse_failed', point_ids: [...missPids], requested_keys: [...missKeys], raw_chars: String(retryRaw || '').length });
							} else {
								recordRawKeys(retryParsed, 'retry');
								const retried = mergeCasesDetailed([...sliceUntouched, ...merged.added], retryParsed, missPids, writingPointMap);
								filterAdded(retried, missKeys, 'missing_retry');
								evaluateBatchCandidates(retried, 'MISSING', [...sliceUntouched, ...merged.added]);
								merged.added.push(...retried.added);
								const recovered = new Set(retried.added.map(variantKeyForItem));
								merged.dropped = merged.dropped.filter((drop) => !recovered.has(variantKeyForDrop(drop)))
									.concat(retried.dropped.filter((drop) => missKeys.has(variantKeyForDrop(drop)) || !sliceRequestedKeys.has(variantKeyForDrop(drop))));
							}
							sliceDiags.push({ stage: 'missing_retry', point_ids: [...missPids], requested_keys: [...missKeys] });
						} catch (error) {
							const reason = /budget|预算|limit/i.test(String(error?.message || '')) ? 'budget_exhausted' : 'missing_retry_failed';
							sliceDiags.push({ stage: reason, point_ids: [...missPids], requested_keys: [...missKeys], error: error instanceof Error ? error.message : String(error) });
							send('batch.missing_retry_failed', { batch: index + 1, point_ids: [...missPids], error: error.message });
						}
						state = reconcileState();
					} else if (state.missing.length && (aborted || isRunPaused())) {
						sliceDiags.push({ stage: aborted ? 'aborted' : 'paused', point_ids: sliceIds, requested_keys: [...sliceRequestedKeys], missing_keys: state.missing.map((entry) => entry.key) });
					}
					merged.added = merged.added.filter((item) => !redoPoints.has(item.point_id) || redo.has(caseVariant(item)));
					if (variant) merged.added = merged.added.filter((item) => caseVariant(item) === caseVariant(variant));
					const finalCompleted = new Set(merged.added.map(variantKeyForItem).filter((key) => sliceRequestedKeys.has(key)));
					const rejectedList = [...state.rejectedMap.values()].filter((entry) => !finalCompleted.has(entry.variant_key));
					const stopReason = sliceDiags.find((d) => ['budget_exhausted', 'aborted', 'paused'].includes(d.stage))?.stage;
					const missingEntries = state.missing.filter((entry) => !finalCompleted.has(entry.key)).map((entry) => ({
						point_id: entry.point_id,
						variant_id: entry.variant_id || '',
						variant_key: entry.key,
						error: `模型未返回该变体（${stopReason || (parsed ? 'not_returned' : 'parse_failed')}）`
					}));
					const reconciliation = {
						requested_keys: [...sliceRequestedKeys],
						returned_keys: [...new Set(returnedKeys)],
						completed_keys: [...finalCompleted],
						rejected: rejectedList,
						missing: missingEntries,
						illegal_keys: [...new Set(illegalKeys)],
						duplicate_keys: [...new Set(duplicateKeys)],
						parse_failed: !parsed
					};
					sliceDiags.push({ stage: 'reconcile', point_ids: sliceIds, ...reconciliation });
					return { sliceAdded: merged.added, sliceDrops: merged.dropped, sliceDiags, sliceMissing: missingEntries, sliceRejected: rejectedList, requestedKeys: [...sliceRequestedKeys] };
				};
				const runWithSplit = async (slice, untouched, depth = 0) => {
					let sliceAdded = [];
					let sliceDrops = [];
					let sliceMissing = [];
					let sliceRejected = [];
					const sliceDiags = [];
					let requestedKeys = slice.flatMap((point) => requestedKeysForPoint(point.point_id));
					let sliceError = null;
					try {
						const res = await runSlice(slice, untouched, { requestedKeys });
						requestedKeys = res.requestedKeys || requestedKeys;
						sliceAdded = res.sliceAdded;
						sliceDrops = res.sliceDrops;
						sliceMissing = res.sliceMissing || [];
						sliceRejected = res.sliceRejected || [];
						sliceDiags.push(...(res.sliceDiags || []));
					} catch (err) {
						sliceError = err;
						const reason = err instanceof Error ? err.message : String(err);
						sliceDiags.push({
							stage: 'exception',
							depth,
							point_ids: slice.map((p) => p.point_id),
							error: reason
						});
						sliceMissing = requestedKeys.map((key) => {
							const meta = metaForKey(key);
							return {
								point_id: meta.point_id,
								variant_id: meta.variant_id || '',
								variant_key: key,
								kind: 'missing',
								reason: 'exception',
								error: `模型调用异常（exception: ${reason}）`
							};
						});
					}
					// 递归二分自愈（最多 3 层：8→4→2→1），保留每片真实诊断，不再吞错。
					if ((sliceError || (sliceAdded.length === 0 && sliceDrops.length === 0)) && slice.length > 1 && depth < 3 && !aborted) {
						const mid = Math.ceil(slice.length / 2);
						send('phase', { step: index + 1, total: batches.length, label: `展开用例 ${index + 1}/${batches.length}（拆半重试 ${slice.length}→${mid}+${slice.length - mid}）` });
						const left = await runWithSplit(slice.slice(0, mid), untouched, depth + 1);
						const right = await runWithSplit(slice.slice(mid), [...untouched, ...left.sliceAdded], depth + 1);
						sliceAdded = [...left.sliceAdded, ...right.sliceAdded];
						sliceDrops = [...left.sliceDrops, ...right.sliceDrops];
						requestedKeys = [...new Set([...left.requestedKeys, ...right.requestedKeys])];
						const missingMap = new Map();
						for (const entry of [...left.sliceMissing, ...right.sliceMissing]) missingMap.set(entry.variant_key, entry);
						sliceMissing = [...missingMap.values()];
						const rejectedMap = new Map();
						for (const entry of [...left.sliceRejected, ...right.sliceRejected]) rejectedMap.set(entry.variant_key, entry);
						sliceRejected = [...rejectedMap.values()];
						sliceDiags.push(...left.sliceDiags, ...right.sliceDiags);
						if (sliceAdded.length || sliceDrops.length) sliceError = null;
					}
					return { sliceAdded, sliceDrops, sliceMissing, sliceRejected, sliceDiags, sliceError, requestedKeys };
				};
				try {
					const { sliceAdded: rawAdded, sliceDrops: rawDrops, sliceMissing = [], sliceRejected = [], sliceDiags: diagnostics, sliceError, requestedKeys: requestedKeysResult } = await runWithSplit(batch, initialUntouched, 0);
					if (sliceError && rawAdded.length === 0 && rawDrops.length === 0 && sliceMissing.length === 0) {
						const reason = sliceError instanceof Error ? sliceError.message : String(sliceError);
						return { batchPoints, rawAdded: [], rawDrops: [], sliceMissing: [], sliceRejected: [], requestedKeys: requestedKeysResult, hints, visualsByPoint, diagnostics, error: reason };
					}
					return { batchPoints, rawAdded, rawDrops, sliceMissing, sliceRejected, requestedKeys: requestedKeysResult, hints, visualsByPoint, diagnostics, error: null };
				} catch (error) {
					return { batchPoints, rawAdded: [], rawDrops: [], sliceMissing: [], sliceRejected: [], requestedKeys: batch.flatMap((point) => requestedKeysForPoint(point.point_id)), hints, visualsByPoint, diagnostics: [], error: error instanceof Error ? error.message : String(error) };
				}
			}, {
				shouldStop: () => aborted || Boolean(stopped) || isRunPaused(),
				unordered: true,
				onResult: async ({ batchPoints, rawAdded, rawDrops, sliceMissing = [], sliceRejected = [], requestedKeys: requestedKeysResult, hints, visualsByPoint, diagnostics = [], error }, index) => {
					if (stopped) return;
					if (isRunPaused()) {
						stopped = '任务已暂停';
						return;
					}
					const batchRequestedKeys = Array.isArray(requestedKeysResult) && requestedKeysResult.length ? requestedKeysResult : batchPoints.flatMap((pid) => requestedKeysForPoint(pid));
					const missingEntriesFromKeys = (reason, kind) => batchRequestedKeys.map((key) => {
						const meta = metaForKey(key);
						return {
							point_id: meta.point_id, variant_id: meta.variant_id || '', variant_key: key,
							kind, reason, error: reason
						};
					});
					if (error) {
						const missing = missingEntriesFromKeys(error, 'failed');
						failedPoints.push(...missing);
						recordBatch(root, projectId, run, {
							index: index + 1, point_ids: batchPoints, status: 'failed', case_ids: [],
							failed_points: missing, failed_variants: missing, missing_variants: missing, rejected_variants: [],
							expected_variants: batchRequestedKeys, completed_variants: [],
							partial: true, gap_flag: true, diagnostics, error
						});
						send('batch.failed', { batch: index + 1, point_ids: batchPoints, diagnostics, error });
						return;
					}
					const batchDrops = rawDrops;
					if (batchDrops.length) send('batch.candidate_rejected', { batch: index + 1, candidates: batchDrops });
					for (const drop of batchDrops) {
						droppedTotal += 1;
						droppedReasons[drop.reason] = (droppedReasons[drop.reason] || 0) + 1;
						if (drop.point_id) {
							const dropKey = variantKeyForDrop(drop);
							droppedDetailsByPoint.set(dropKey, {
								point_id: drop.point_id,
								variant_id: drop.variant_id || '',
								variant_key: dropKey,
								reason: drop.reason || 'CANDIDATE_REJECTED',
								assertion_refs: Array.isArray(drop.assertion_refs) ? drop.assertion_refs : [],
								messages: (drop.issues || []).map((issue) => issue.message || String(issue)).filter(Boolean).slice(0, 6)
							});
						}
					}
					let added = decorateCases(
						rawAdded
							.map(normalizeCaseStructure)
							.map((c) => enrichPrepareFeedbackReadback(c, pointMap.get(c.point_id), hints[c.point_id]?.feedbackAttribution, defaultSurface(), bindingDoc)),
						bindingDoc,
						caseSignalBundle
					);
					for (const item of added) {
						const point = pointMap.get(item.point_id);
						const variantAction = variant?.action || redo.get(caseVariant(item))?.variant_action;
						if (variantAction) item.variant_action = variantAction;
						if (outline?.items.length) {
							item.scenario_refs = point.scenario_refs;
							item.contract_refs = point.contract_refs;
							item.fact_refs = point.fact_refs;
							if (!item.restore_steps.length && point.recovery) item.restore_steps = [point.recovery];
						}
						const figures = await visualLibrary.forPoint(point, item.steps, item.expected, item.precondition, reusableFigures)
							.catch((err) => { imageWarning = err.message; return visualsByPoint[item.point_id].filter((figure) => !figure.manual); });
						const previous = previousByVariant.get(caseVariant(item));
						const manual = manualFor(item.point_id, item.case_role).filter((figure) => {
							const basis = figureBasis(previous, figure.role, figure.step);
							return basis ? basis === figureBasis(item, figure.role, figure.step) : !figure.step && !figure.reuse;
						});
						item.image_refs = [...new Map([...figures, ...manual].map((f) => [JSON.stringify([f.role, f.step, f.file]), f])).values()];
					}
					let lastCaseNumber = items.reduce((max, item) => Math.max(max, Number(String(item.case_id || '').replace(/^C-/, '')) || 0), 0);
					added = added.map((item) => ({ ...item, case_id: redo.get(caseVariant(item))?.case_id
						|| `C-${String(++lastCaseNumber).padStart(4, '0')}` }));
					const produced = new Set(added.map((item) => item.point_id));
					const completedVariantKeys = new Set(added.map(variantKeyForItem));
					const requestedSet = new Set(batchRequestedKeys);
					const diagForPoint = (pid) => {
						const matched = diagnostics.filter((d) => Array.isArray(d.point_ids) && d.point_ids.includes(pid));
						if (!matched.length) return '';
						const last = matched[matched.length - 1];
						if (last.stage === 'parse_failed') return `parse_failed(${last.raw_chars} chars)`;
						if (last.stage === 'exception') return `exception: ${last.error}`;
						if (last.stage === 'empty_output') return `empty_output(${last.raw_chars} chars)`;
						return last.stage || '';
					};
					const rejectedMap = new Map();
					for (const drop of batchDrops) {
						const key = variantKeyForDrop(drop);
						if (!requestedSet.has(key) || completedVariantKeys.has(key)) continue;
						const messages = (drop.issues || []).map((issue) => issue.message || String(issue)).filter(Boolean).slice(0, 2);
						const refs = [...new Set(Array.isArray(drop.assertion_refs) ? drop.assertion_refs : [])];
						const textMsg = `${drop.reason || 'CANDIDATE_REJECTED'}${messages.length ? `（${messages.join('；')}）` : refs.length ? `（${refs.join('、')}）` : ''}`;
						if (!rejectedMap.has(key)) {
							rejectedMap.set(key, {
								point_id: drop.point_id, variant_id: drop.variant_id || '', variant_key: key,
								kind: 'rejected', reason: drop.reason || 'CANDIDATE_REJECTED', error: textMsg
							});
						}
					}
					for (const entry of sliceRejected) {
						if (!requestedSet.has(entry.variant_key) || completedVariantKeys.has(entry.variant_key)) continue;
						if (!rejectedMap.has(entry.variant_key)) {
							rejectedMap.set(entry.variant_key, {
								point_id: entry.point_id, variant_id: entry.variant_id === 'primary' ? '' : (entry.variant_id || ''),
								variant_key: entry.variant_key, kind: 'rejected', reason: entry.reason,
								error: `${entry.reason || 'CANDIDATE_REJECTED'}${entry.messages?.length ? `（${entry.messages.join('；')}）` : ''}`
							});
						}
					}
					const rejectedEntries = [...rejectedMap.values()];
					const rejectedKeys = new Set(rejectedEntries.map((entry) => entry.variant_key));
					const missingMap = new Map();
					for (const entry of sliceMissing) {
						if (!requestedSet.has(entry.variant_key) || completedVariantKeys.has(entry.variant_key) || rejectedKeys.has(entry.variant_key)) continue;
						if (!missingMap.has(entry.variant_key)) {
							missingMap.set(entry.variant_key, {
								point_id: entry.point_id, variant_id: entry.variant_id || '', variant_key: entry.variant_key,
								kind: 'missing', reason: entry.reason || 'missing', error: entry.error || '模型未返回该变体'
							});
						}
					}
					for (const key of batchRequestedKeys) {
						if (completedVariantKeys.has(key) || rejectedKeys.has(key) || missingMap.has(key)) continue;
						const meta = metaForKey(key);
						const reason = diagForPoint(meta.point_id) || '模型未返回该变体';
						missingMap.set(key, {
							point_id: meta.point_id, variant_id: meta.variant_id || '', variant_key: key,
							kind: 'missing', reason: 'not_returned', error: `模型未返回该变体（${reason}）`
						});
					}
					const missingInBatch = [...missingMap.values()];
					const failedVariants = [...missingInBatch, ...rejectedEntries];
					failedPoints.push(...failedVariants);
					const batchReconciliation = {
						requested_keys: batchRequestedKeys,
						returned_keys: [...new Set(diagnostics.flatMap((d) => d.returned_keys || []))],
						completed_keys: [...completedVariantKeys].filter((key) => requestedSet.has(key)),
						rejected_keys: rejectedEntries.map((entry) => ({ variant_key: entry.variant_key, reason: entry.reason })),
						missing_keys: missingInBatch.map((entry) => entry.variant_key),
						illegal_keys: [...new Set(diagnostics.flatMap((d) => d.illegal_keys || []))],
						duplicate_keys: [...new Set(diagnostics.flatMap((d) => d.duplicate_keys || []))],
						parse_failed: diagnostics.some((d) => d.stage === 'parse_failed')
					};
					if (!added.length) {
						const summaryErr = failedVariants.map((m) => `${m.variant_key || m.point_id}:${m.error}`).slice(0, 3).join('；') || '模型没有返回可用用例';
						recordBatch(root, projectId, run, {
							index: index + 1, point_ids: [], status: 'failed', case_ids: [],
							failed_points: failedVariants, failed_variants: failedVariants, missing_variants: missingInBatch, rejected_variants: rejectedEntries,
							expected_variants: batchRequestedKeys, completed_variants: [], reconciliation: batchReconciliation,
							partial: failedVariants.length > 0, gap_flag: failedVariants.length > 0, diagnostics, error: summaryErr
						});
						send('batch.failed', { batch: index + 1, point_ids: batchPoints, diagnostics, error: summaryErr, reconciliation: batchReconciliation });
						return;
					}
					const byVariant = new Map(items.map((item) => [caseVariant(item), item]));
					for (const item of added) byVariant.set(caseVariant(item), item);
					items = [...byVariant.values()];
					try {
						await persist(items);
					} catch (err) {
						stopped = err instanceof Error ? err.message : String(err);
						items = tracked.items.slice();
						const abortedMissing = missingEntriesFromKeys(stopped, 'aborted');
						failedPoints.push(...abortedMissing);
						recordBatch(root, projectId, run, {
							index: index + 1, point_ids: [], status: 'aborted', case_ids: [],
							failed_points: abortedMissing, failed_variants: abortedMissing, missing_variants: abortedMissing, rejected_variants: [],
							expected_variants: batchRequestedKeys, completed_variants: [], partial: true, gap_flag: true, error: stopped
						});
						send('batch.aborted', { batch: index + 1, point_ids: batchPoints, error: stopped });
						return;
					}
					recordBatch(root, projectId, run, {
						index: index + 1, point_ids: [...produced], status: 'ok', case_ids: added.map((item) => item.case_id),
						failed_points: failedVariants, failed_variants: failedVariants, missing_variants: missingInBatch, rejected_variants: rejectedEntries,
						expected_variants: batchRequestedKeys, completed_variants: [...completedVariantKeys].filter((key) => requestedSet.has(key)),
						reconciliation: batchReconciliation,
						partial: failedVariants.length > 0, gap_flag: failedVariants.length > 0, diagnostics
					});
					if (repair) {
						const revised = added.find((item) => caseVariant(item) === caseVariant(repair.item));
						if (revised) {
							const fields = ['title', 'precondition', 'prepare_detail', 'steps', 'expected', 'deferred_items', 'restore_steps', 'failure_policy'];
							send('repair.diff', { before_id: repair.item.case_id, after_id: revised.case_id,
								changes: fields.filter((field) => digestOf(repair.item[field] ?? null) !== digestOf(revised[field] ?? null))
									.map((field) => ({ field, before: repair.item[field], after: revised[field] })) });
						}
					}
					send('artifact.updated', { kind: 'cases', count: items.length });
				}
			});
			// Feature ids and design-node annotations are cheap and idempotent, but only
			// the new rows are touched: a retry must not rewrite an accepted case.
			const caseFeatures = frozen?.inputs.features || await loadArtifact(root, projectId, 'features');
			const factFeatures = new Map();
			for (const feature of caseFeatures.items) for (const ref of feature.fact_refs || []) factFeatures.set(ref, feature.feature_id);
			const fresh = new Set(run.batches.filter((entry) => entry.status === 'ok').flatMap((entry) => entry.case_ids));
			for (const item of items) {
				if (!fresh.has(item.case_id)) continue;
				if (item.feature_id) continue;
				const point = pointMap.get(item.point_id);
				const refs = point?.fact_refs || [];
				item.feature_id = refs.map((ref) => factFeatures.get(ref)).find(Boolean) || '';
			}
			if (fresh.size) decorateCases(items.filter((item) => fresh.has(item.case_id)), loadBindings(root, projectId), caseSignalBundle);
			// 落盘前按测试点+角色+变体+归一化标题+步骤+预期去重，保留 lint 错误最少的一条，避免跨分支误合并。
			const normCaseKey = (c) => JSON.stringify([
				String(c.point_id || ''),
				String(c.case_role || 'primary'),
				String(c.variant_action || ''),
				String(c.title || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase(),
				(c.steps || []).map((s) => String(s).normalize('NFKC').replace(/\s+/g, '').toLowerCase()),
				String(c.expected || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
			]);
			const dedupedCases = new Map();
			for (const item of items) {
				const k = normCaseKey(item);
				const prev = dedupedCases.get(k);
				if (!prev) { dedupedCases.set(k, item); continue; }
				const prevErrs = lint([prev], pointIds, factIds, pointMap).filter((e) => e.severity !== 'warning').length;
				const curErrs = lint([item], pointIds, factIds, pointMap).filter((e) => e.severity !== 'warning').length;
				if (curErrs < prevErrs) dedupedCases.set(k, item);
			}
			items = [...dedupedCases.values()];
			const errors = lint(items, pointIds, factIds, pointMap);
			if (droppedTotal > 0) send('dropped', { total: droppedTotal, reasons: droppedReasons });
			const serious = errors.filter((error) => error.severity !== 'warning');
			send('lint', { total: items.length, errors: errors.slice(0, 20), errorCount: serious.length, warningCount: errors.length - serious.length });
			let saved = tracked;
			if (digestOf(items) !== digestOf(tracked.items)) saved = await persist(items);
			const openQuestions = await refreshQuestions(projectId).then((document) => document.items.filter((item) => item.status === 'open').length).catch(() => 0);
			send('questions.updated', { open: openQuestions });
			const linked = isPilotRun ? null : await refreshUiLinks(projectId, { figures: true, caseIds: fresh }).catch(() => null);
			const finalCompletedVariantKeys = new Set(items.map(variantKeyForItem));
			const droppedDetails = [...droppedDetailsByPoint.values()].filter((entry) => !finalCompletedVariantKeys.has(entry.variant_key || entry.point_id));
			const pendingVars = pendingVariants(points, saved, digestOf(points.items), delayed);
			const pendingIds = [...new Set(pendingVars.map((v) => v.point_id))];
			const finishedRun = finishRun(root, projectId, run, { pendingIds, pendingVariants: pendingVars, stopped, droppedDetails, failedVariants: failedPoints });
			send('run.end', { kind: 'cases', pilot_mode: isPilotRun, count: items.length, version: linked?.casesVersion || saved.version, dropped: droppedTotal, dropped_details: droppedDetails, missing: pendingVars.length,
				status: finishedRun.status, partial: finishedRun.partial, gap_flag: finishedRun.gap_flag,
				pilot: Boolean(maxBatchesOpt), remaining_batches: Math.max(0, allBatches.length - batches.length),
				run_id: run.run_id, baseline_digest: run.baseline_digest,
				completed_ids: [...new Set(run.completed_ids)], failed_ids: [...new Set([...run.failed_ids, ...failedPoints.map((entry) => entry.point_id)])], pending_ids: pendingIds, pending_variants: pendingVars,
				failed_variants: failedPoints,
				batch_reconciliations: run.batches.map((entry) => ({ index: entry.index, status: entry.status, partial: Boolean(entry.partial), gap_flag: Boolean(entry.gap_flag),
					expected_variants: entry.expected_variants || [], completed_variants: entry.completed_variants || [],
					rejected_variants: entry.rejected_variants || [], missing_variants: entry.missing_variants || [] })),
				failures: failedPoints, stopped,
				missingImages: items.filter((item) => !item.image_refs?.length).length,
				missingInterfaceImages: items.filter((item) => caseGaps(projectId, item).length).length, imageWarning });
		} catch (error) {
			send('error', { code: error.code || 'GENERATE_FAILED', message: error instanceof Error ? error.message : String(error) });
		} finally {
			activeGenRuns.delete(runId);
			clearInterval(heartbeat);
			res.end();
		}
	};

	const reviewInputs = async (project, stage) => {
		const [document, facts, contracts, points, rawEvidence] = await Promise.all([
			loadArtifact(root, project, stage), loadArtifact(root, project, 'facts'),
			loadArtifact(root, project, 'contracts'), loadArtifact(root, project, 'points'),
			scopedEvidence(project).catch((error) => {
				if (error.code !== 'ENOENT') throw error;
				return { items: [] };
			})
		]);
		const reviewUiIndex = loadUiIndex(root, project);
		const reviewPrdText = (rawEvidence.items || []).filter((item) => item.kind !== 'design' && (!item.validity || item.validity === 'active'))
			.map((item) => item.text || '').join('\n');
		const evidence = semanticEvidenceDocument(rawEvidence, { uiIndex: reviewUiIndex, prdText: reviewPrdText, aliases: configTerms('aliases') });
		const key = REVIEW_STAGES[stage].id;
		const objects = stage === 'outline' ? document.items[0]?.items || [] : document.items;
		const contractsById = new Map(contracts.items.map((item) => [item.contract_id, item]));
		const factsById = new Map(facts.items.map((item) => [item.fact_id, item]));
		const pointsById = new Map(points.items.map((item) => [item.point_id, item]));
		const evidenceById = new Map(evidence.items.map((item) => [item.id, item]));
		const reviewBindings = loadBindings(root, project);
		const parentFor = (item) => pointsById.get(item.point_id);
		const contextFor = (item) => {
			const point = stage === 'cases' ? parentFor(item) : null;
			const parents = (item.contract_refs || point?.contract_refs || []).map((id) => contractsById.get(id)).filter(Boolean);
			const facts = [...new Set([...(item.fact_refs || []), ...(point?.fact_refs || []), ...parents.flatMap((row) => row.fact_refs || [])])]
				.map((id) => factsById.get(id)).filter(Boolean);
			// 优先保留直接引用的证据，再补充间接事实引用，避免长证据列表把直接证据挤出前 8 条。
			const directRefs = [];
			const addDirect = (ref) => { if (ref && !directRefs.includes(ref)) directRefs.push(ref); };
			addDirect(item.source?.evidence_id);
			addDirect(point?.source?.evidence_id);
			for (const ref of item.evidence_refs || []) addDirect(ref);
			for (const entry of item.expected_items || []) {
				const m = /^(E-\d+)/.exec(String(entry.evidence_ref || '').trim());
				if (m) addDirect(m[1]);
			}
			const indirectRefs = [...new Set(facts.flatMap((fact) => fact.evidence_refs || []))].filter((id) => !directRefs.includes(id));
			const refs = [...directRefs, ...indirectRefs.slice(0, 8)].slice(0, 16);
			// 对超长单条证据（>1200 字），优先围绕当前判据/标题关键词提取有界上下文窗口，而非盲目只截前 1200 字。
			const anchorHints = [
				item.source?.quote,
				point?.source?.quote,
				item.title,
				...(item.expected_items || []).map((e) => e.object),
				...(item.expected_items || []).map((e) => e.target)
			].map((s) => String(s || '').trim()).filter((s) => s.length >= 2).slice(0, 8);
			const buildBoundedText = (fullText) => {
				const raw = String(fullText || '');
				if (raw.length <= 1600) return { text: raw, excerpt: false, total_chars: raw.length };
				let hitPos = -1;
				for (const kw of anchorHints) {
					const pos = raw.indexOf(kw.slice(0, 24));
					if (pos >= 0) { hitPos = pos; break; }
				}
				if (hitPos < 0) return { text: raw.slice(0, 1600), excerpt: true, total_chars: raw.length };
				const start = Math.max(0, hitPos - 600);
				const end = Math.min(raw.length, hitPos + 1000);
				return {
					text: (start > 0 ? '…' : '') + raw.slice(start, end) + (end < raw.length ? '…' : ''),
					excerpt: true,
					total_chars: raw.length
				};
			};
			const sources = refs.map((id) => evidenceById.get(id)).filter(Boolean)
				.map(({ id, source, location, text, sha256, validity, page, revision_constraints }) => {
					const bounded = buildBoundedText(text);
					return { id, source, location, sha256: sha256 || digestOf(text), text: bounded.text, excerpt: bounded.excerpt,
						total_chars: bounded.total_chars, ...(validity ? { validity, page, revision_constraints } : {}) };
				});
			const figures = (item.image_refs || []).map(({ node_id, role, revision, step_id, expected_id, name, sha256, state }) =>
				({ node_id, role, revision, step_id, expected_id, name, sha256, state }));
			const itemText = JSON.stringify(item);
			const signal_bindings = (reviewBindings?.items || [])
				.filter((b) => b.kind === 'signal' && b.status === 'bound' && b.target && b.subject?.name && itemText.includes(b.subject.name))
				.map((b) => ({
					name: b.subject.name,
					description: b.target.description || '',
					message: b.target.message || '',
					message_id: b.target.message_id || '',
					transmitter: b.target.transmitter || '',
					receivers: b.target.receivers || [],
					initial: b.target.initial || '',
					invalid: b.target.invalid || '',
					valueDesc: b.target.valueDesc || ''
				}));
			return { point, requirements: parents, original: item.source || point?.source, sources, signal_bindings, deferred: item.deferred_items,
				missing_sources: refs.filter((id) => !evidenceById.has(id)), figures, allowed_refs: refs };
		};
		const sourceBasis = digestOf([evidence.items, facts.items, stage === 'contracts' ? [] : contracts.items,
			stage === 'cases' ? points.items : [], stage === 'cases' ? objects.map((item) => contextFor(item).figures) : []]);
		return { document, objects, key, contextFor, evidenceById, sourceBasis,
			baseline: stage === 'cases' ? casesContentBaseline(document) : document.digest };
	};

	const reviewRepairInput = async (project, stage, id, indexes) => {
		const inputs = await reviewInputs(project, stage);
		const report = await loadArtifact(root, project, 'agent-review-' + stage);
		if (report.baseline !== inputs.baseline || report.evidence_version !== inputs.sourceBasis) throw new Error('审查意见已过期，请重新审查');
		const item = inputs.objects.find((row) => row[inputs.key] === id);
		const receipt = report.items.find((row) => row.object_id === id);
		if (!item || !receipt || !Array.isArray(indexes) || !indexes.length ||
			indexes.some((index) => !Number.isInteger(index) || !receipt.findings[index])) throw new Error('请选择该条目当前的审查意见');
		const findings = [...new Set(indexes)].map((index) => receipt.findings[index]);
		return { inputs, item, findings, basis: digestOf([inputs.baseline, inputs.sourceBasis, id, findings]) };
	};

	const runReview = async (req, res) => {
		const rejection = ctx.connection?.requestRejection?.(req);
		if (rejection !== undefined) {
			res.statusCode = rejection;
			res.end();
			return;
		}
		const raw = await readBody(req);
		if (raw === null) {
			sendJson(res, 413, { ok: false, error: '请求体过大' });
			return;
		}
		let body;
		try {
			body = JSON.parse(raw || '{}');
		} catch {
			sendJson(res, 400, { ok: false, error: '请求不是合法 JSON' });
			return;
		}
		enterScope(await scopeRequest(body));
		enterSkillScope(root);
		if (typeof body.project !== 'string' || !body.project) {
			sendJson(res, 400, { ok: false, error: '缺少项目' });
			return;
		}
		const stage = body.stage ?? 'cases';
		if (typeof stage !== 'string' || !Object.hasOwn(REVIEW_STAGES, stage)) {
			sendJson(res, 400, { ok: false, error: '不支持的审查阶段' });
			return;
		}
		const stageInfo = REVIEW_STAGES[stage];
		res.statusCode = 200;
		res.setHeader('content-type', 'text/event-stream; charset=utf-8');
		res.setHeader('cache-control', 'no-cache, no-transform');
		res.setHeader('connection', 'keep-alive');
		res.setHeader('x-accel-buffering', 'no');
		const record = activityFor(body.project, stage === 'cases' ? '独立审查用例' : '独立审查' + stageInfo.title, 'quality', stage);
		const send = (event, data) => {
			trackStream(record, event, data);
			if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		};
		let aborted = false;
		const heartbeat = setInterval(() => {
			if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
		}, 15000);
		heartbeat.unref();
		res.once('close', () => {
			if (!res.writableEnded) aborted = true;
			clearInterval(heartbeat);
		});
		try {
			const inputs = await reviewInputs(body.project, stage);
			const { document, objects, key, contextFor, evidenceById, sourceBasis, baseline } = inputs;
			const requested = body.object_ids ?? body.case_ids;
			if (requested !== undefined && (!Array.isArray(requested) || !requested.length || requested.some((id) => typeof id !== 'string'))) {
				throw new Error('请选择需要审查的条目');
			}
			const selected = requested ? new Set(requested) : null;
			const items = selected ? objects.filter((item) => selected.has(item[key])) : objects;
			if (!items.length || (selected && items.length !== selected.size)) throw new Error('审查范围为空或存在已失效条目');
			if (body.baseline && body.baseline !== baseline) throw new Error('审查基线已变化，请重新选择');
			const model = await resolveModel(ctx, config);
			send('run.start', { kind: 'review', role: 'quality', stage, object_ids: items.map((item) => item[key]), total: items.length });
			record('progress', selected ? [...selected].join('、') : '本阶段全部条目');
			const reviewer = String(body.reviewer || '质量审查 Agent');
			const reviewVision = stage === 'cases' && (config?.reviewVision === true || currentConfig().review_vision === true);
			const defaultPageSize = stage === 'cases' ? (reviewVision ? 3 : 5) : 6;
			const pageSize = Math.max(1, Math.min(8, Math.round(Number(body.page_size) || defaultPageSize)));
			const concurrency = Math.max(1, Math.min(4, Math.round(Number(body.concurrency) || (reviewVision ? 2 : 3))));
			const reviewTokens = pageSize >= 4 ? 6000 : 4000;
			const reviewParams = { maxTokens: reviewTokens, reasoningEffort: 'off→low→default', visual: reviewVision };
			const promptFor = (rows) => [
				'角色：质量审查 Agent。只根据当前产物及所给依据审查。' + stageInfo.checks,
				stage === 'cases' ? reviewPrompt(rows) : compose(STAGE_SKILLS.review,
					'当前审查对象是' + stageInfo.title + '。按对象编号逐条返回 JSON',
					'{"receipts":[{"case_id":"从对象复制编号","conclusion":"通过|待修改|待证据","findings":[{"code":"REVIEW","field":"字段或义务","message":"具体问题"}]}]}',
					rows.map((item) => '[' + item[key] + '] ' + JSON.stringify(item)).join('\n')),
				'需要依据时为发现填写 evidence_ref（给出的证据编号）、quote（逐字引文）和 suggestion（处置建议）。资料不足写待证据并指出缺哪份资料。',
				'截图元数据只说明图的节点和用途。看不到实际图时，图证状态疑义应写待证据。',
				...rows.map((item) => '【' + item[key] + ' 的独立审查输入】' + JSON.stringify(contextFor(item)))
			].join('\n');
			const skeleton = promptFor([]);
			const skillVersion = skillDigests()[STAGE_SKILLS.review];
			const reviewConfig = reviewConfigKey({
				reviewer, pageSize, skill: skillVersion?.sha256,
				provider: model.provider, model: model.model, prompt: skeleton, params: reviewParams, evidence: sourceBasis,
				stage, qualityRuleVersion: QUALITY_RULE_VERSION
			});
			const cached = loadReviewPages(root, body.project, stage);
			const reusable = cached.baseline === baseline && cached.config === reviewConfig ? cached.pages : {};
			send('review.config', {
				reviewer, role: 'quality', stage, page_size: pageSize, concurrency, config_digest: reviewConfig, baseline,
				provider: model.provider, model: model.model, skill: STAGE_SKILLS.review,
				prompt_digest: digestOf(skeleton), skill_digest: skillVersion?.sha256 || '',
				params: { ...reviewParams, temperature: '服务未提供', top_p: '服务未提供', seed: '服务未提供' },
				evidence_version: sourceBasis, cases_version: stage === 'cases' ? document.version : undefined,
				version: document.version, reused_pages: Object.keys(reusable).length
			});
			const pages = chunk(items, pageSize);
			const receipts = new Map();
			let failedPages = [];
			const reviewOnePage = async (page, pageNumber) => {
				const ids = page.map((item) => item[key]);
				const rawText = reviewVision
					? await collectCase(model, body.project, promptFor(page),
						Object.fromEntries(page.map((item) => [item.case_id, (item.image_refs || [])
							.filter((figure) => figure.expected_id || figure.role === '预期界面参考').slice(0, 2)])),
						() => send('review.visualUnavailable', { case_ids: ids }), reviewTokens)
					: await collect(model, promptFor(page), reviewTokens);
				const rows = validateReceipts(parseJson(rawText), ids);
				for (const row of rows) {
					const ctxItem = contextFor(page.find((item) => item[key] === row.case_id));
					const allowedSet = new Set(ctxItem.allowed_refs || []);
					const normWs = (s) => String(s || '').replace(/\s+/g, ' ').trim();
					for (const finding of row.findings) {
						if (!finding.evidence_ref && !finding.quote) continue;
						// 逐字引文校验回读对应版本的完整原文（并支持空白规范化），同时严格校验 evidence_ref 属于该条目关联来源。
						const fullSource = allowedSet.has(finding.evidence_ref) ? evidenceById.get(finding.evidence_ref) : null;
						const quoteNorm = normWs(finding.quote);
						const sourceNorm = fullSource ? normWs(fullSource.text) : '';
						if (!fullSource || !quoteNorm || !sourceNorm.includes(quoteNorm)) {
							delete finding.evidence_ref;
							delete finding.quote;
							finding.code = 'EVIDENCE_REQUIRED';
							row.conclusion = '待证据';
						}
					}
				}
				saveReviewPage(root, body.project, { baseline, config: reviewConfig, ids, receipts: rows }, stage);
				for (const row of rows) receipts.set(row.case_id, row);
				send('review.page', {
					page: pageNumber,
					from: (pageNumber - 1) * pageSize + 1,
					to: Math.min(pageNumber * pageSize, items.length),
					findings: rows.reduce((sum, row) => sum + row.findings.length, 0)
				});
			};
			const pendingQueue = [];
			let finishedPages = 0;
			for (let index = 0; index < pages.length; index += 1) {
				const page = pages[index];
				const ids = page.map((item) => item[key]);
				const saved = reusable[digestOf(ids)];
				if (saved) {
					for (const row of saved.receipts) receipts.set(row.case_id, row);
					finishedPages += 1;
					send('review.pageReused', { page: index + 1, case_ids: ids });
				} else {
					pendingQueue.push({ page, pageNumber: index + 1, ids });
				}
			}
			if (finishedPages > 0 && pendingQueue.length > 0) {
				send('phase', { step: finishedPages, total: pages.length, label: `已复用缓存 ${finishedPages}/${pages.length} 页，并发审查剩余 ${pendingQueue.length} 页…` });
			}
			const runPagePool = async (queue, onFail, labelPrefix) => {
				let cursor = 0;
				const workerCount = Math.min(concurrency, queue.length);
				const workers = Array.from({ length: workerCount }, async () => {
					while (cursor < queue.length && !aborted) {
						const slot = cursor++;
						const entry = queue[slot];
						try {
							await reviewOnePage(entry.page, entry.pageNumber);
							finishedPages += 1;
							send('phase', { step: Math.min(finishedPages, pages.length), total: pages.length, label: `${labelPrefix} ${receipts.size}/${items.length} 条（已完成 ${Math.min(finishedPages, pages.length)}/${pages.length} 批）` });
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error);
							onFail(entry, message);
						}
					}
				});
				await Promise.all(workers);
			};
			if (pendingQueue.length > 0 && !aborted) {
				send('phase', { step: Math.max(1, finishedPages), total: pages.length, label: `正在并发审查（${Math.min(concurrency, pendingQueue.length)} 路）0/${items.length} 条…` });
				await runPagePool(pendingQueue, (entry, message) => {
					failedPages.push({ page: entry.pageNumber, case_ids: entry.ids, error: message, items: entry.page });
					send('review.pageFailed', { page: entry.pageNumber, case_ids: entry.ids, error: message });
				}, '审查进度');
			}
			// 失败页自动重试最多 2 轮（成功页已缓存，仅并发重跑失败页）
			const maxRetryRounds = Math.max(0, Math.min(3, Number(body.retry_rounds ?? 2)));
			for (let round = 1; round <= maxRetryRounds && failedPages.length > 0 && !aborted; round += 1) {
				const retryQueue = failedPages.map((f) => ({ page: f.items, pageNumber: f.page, ids: f.case_ids }));
				failedPages = [];
				send('review.retry', { round, pages: retryQueue.length, case_ids: retryQueue.flatMap((entry) => entry.ids) });
				await new Promise((resolve) => setTimeout(resolve, 1500));
				await runPagePool(retryQueue, (entry, message) => {
					failedPages.push({ page: entry.pageNumber, case_ids: entry.ids, error: message, items: entry.page });
					send('review.pageFailed', { page: entry.pageNumber, case_ids: entry.ids, error: message, retry_round: round });
				}, `自动重试第 ${round} 轮`);
			}
			if (aborted) {
				const reviewed = receipts.size;
				send('run.end', { kind: 'review', published: false, aborted: true, reviewed, total: items.length });
				return;
			}
			// 回执不齐就不发布：缺答的用例留待重审，绝不因为「没有发现」而被当成通过。
			if (failedPages.length) {
				const pendingIds = failedPages.flatMap((entry) => entry.case_ids);
				const publicFailed = failedPages.map(({ page, case_ids, error }) => ({ page, case_ids, error }));
				send('run.end', { kind: 'review', published: false, reviewed: receipts.size, total: items.length, pending_ids: pendingIds, failed_pages: publicFailed });
				send('error', { code: 'REVIEW_INCOMPLETE', message: `评审回执不齐，未发布结果：${failedPages.length} 页失败，${pendingIds.length} 条待重审。已成功页已留档，重跑只补失败页。` });
				return;
			}
			const findings = [];
			const entries = items.map((item) => {
				const id = item[key];
				const row = receipts.get(id);
				const own = row.findings.map((finding) => ({ object_id: id, ...(stage === 'cases' ? { case_id: id } : {}), ...finding }));
				findings.push(...own);
				return {
					object_id: id, ...(stage === 'cases' ? { case_id: id, variant_id: caseVariant(item), case_digest: caseDigest(item) } : {}),
					review_kind: 'model', conclusion: row.conclusion, reviewer, findings: row.findings,
					basis: own.map((finding) => finding.code + ': ' + finding.message).join('；')
				};
			});
			const release = await acquireLock(root, moduleLockKey(body.project));
			try {
				const latest = await reviewInputs(body.project, stage);
				if (latest.baseline !== baseline || latest.sourceBasis !== sourceBasis) throw new Error('审查期间内容或资料已变化，请重新审查');
				const reportKind = 'agent-review-' + stage;
				const prior = await loadArtifact(root, body.project, reportKind);
				const kept = prior.baseline === baseline && prior.evidence_version === sourceBasis
					? prior.items.filter((item) => !receipts.has(item.object_id)) : [];
				await archiveArtifact(root, body.project, reportKind);
				await saveArtifact(root, body.project, reportKind, {
					version: prior.version, items: [...kept, ...entries], meta: { baseline, evidence_version: sourceBasis,
						role: 'quality', stage, provider: model.provider, model: model.model, prompt_digest: digestOf(skeleton),
						skill: STAGE_SKILLS.review, skill_digest: skillVersion?.sha256 || '', config_digest: reviewConfig }
				});
				if (stage === 'cases') {
					const decisions = new Map(loadReviews(root, body.project).items.map((item) => [item.case_id, item]));
					const advisory = entries.filter((item) => {
						const decision = decisions.get(item.case_id);
						return !decision || decision.review_kind === 'model' || decision.case_digest !== item.case_digest;
					});
					if (advisory.length) recordReviews(root, body.project, advisory);
					if (!selected) {
						const priorReview = await loadArtifact(root, body.project, 'review');
						await archiveArtifact(root, body.project, 'review');
						await saveArtifact(root, body.project, 'review', {
							version: priorReview.version, items: findings,
							meta: { cases_digest: baseline, cases_digest_kind: 'content', reviewed_cases: items.length, reviewer, receipt_kind: 'per-id' }
						});
					}
				}
			} finally {
				await release();
			}
			send('review', { stage, findings, total: findings.length });
			send('run.end', { kind: 'review', published: true, total: findings.length, reviewed: items.length, passed: entries.filter((entry) => entry.conclusion === '通过').length, returned: entries.filter((entry) => entry.conclusion !== '通过').length });
		} catch (error) {
			send('error', { code: error.code || 'REVIEW_FAILED', message: error instanceof Error ? error.message : String(error), stack: process.env.CTS_DEBUG ? error?.stack : undefined });
		} finally {
			clearInterval(heartbeat);
			res.end();
		}
	};

	const handle = async (req, res) => {
		const rejection = ctx.connection?.requestRejection?.(req);
		if (rejection !== undefined) {
			res.statusCode = rejection;
			res.end();
			return;
		}
		if (req.method !== 'POST') {
			sendJson(res, 405, { ok: false, error: '仅支持 POST' });
			return;
		}
		const raw = await readBody(req);
		if (raw === null) {
			sendJson(res, 413, { ok: false, error: '请求体过大' });
			return;
		}
		let body;
		try {
			body = JSON.parse(raw || '{}');
		} catch {
			sendJson(res, 400, { ok: false, error: '请求不是合法 JSON' });
			return;
		}
		enterScope(await scopeRequest(body));
		enterSkillScope(root);
		let release = null;
		const action = ACTIVITY_ACTIONS.get(body.action);
		const actionDetail = [body.kind, body.stage, body.path, body.name, body.id].filter((v) => typeof v === 'string' && v.trim()).slice(0, 2).join(' · ');
		const record = action && typeof body.project === 'string' && body.project
			? activityFor(body.project, action, body.action === 'agents.run' ? 'quality' : 'platform', typeof body.kind === 'string' ? body.kind : (typeof body.stage === 'string' ? body.stage : ''))
			: null;
		if (record) {
			record('started', actionDetail);
			res[activityResult] = record;
		}
		const PROJECT_WRITES = new Set(['evidence.build', 'sources.save', 'ui.build']);
		const WRITES = new Set(['artifact.update', 'artifact.delete', 'artifact.clear', 'artifact.approve', 'artifact.reject', 'artifact.regenerate', 'artifact.stamp', 'points.approveAll', 'contracts.approveAll', 'review.humanSignoff', 'review.equivalence', 'binding.suggest', 'binding.confirm', 'binding.manual', 'binding.reject', 'evidence.build', 'package.freeze', 'package.fork', 'features.attach', 'cases.decorate', 'cases.images', 'ecsm.freeze', 'ecsm.export', 'questions.build', 'questions.dismiss', 'questions.answer', 'ecsm.repair', 'contracts.save', 'sources.save', 'outline.save', 'outline.approve', 'outline.apply', 'deferral.save', 'conflict.save', 'cases.reviewApply', 'cases.reviewImport', 'branches.save', 'tkr.select', 'ui.build', 'ui.links.derive', 'ui.link.save', 'ui.propagate', 'ui.figures']);
		try {
			if (WRITES.has(body.action) && typeof body.project === 'string') {
				const lockKey = PROJECT_WRITES.has(body.action) ? body.project : moduleLockKey(body.project);
				release = await acquireLock(root, lockKey);
			}
			switch (body.action) {
				case 'activity.list': {
					sendJson(res, 200, { ok: true, state: listActivity(root, body.cursor, {
						project: typeof body.project === 'string' ? body.project : '',
						module: typeof body.module === 'string' ? body.module : ''
					}) });
					return;
				}
				case 'chat.history': {
					const mod = typeof body.module === 'string' && body.module ? body.module : currentModule();
					const doc = await loadModuleChat(root, body.project || '', mod);
					sendJson(res, 200, { ok: true, state: doc });
					return;
				}
				case 'chat.save': {
					const mod = typeof body.module === 'string' && body.module ? body.module : currentModule();
					await saveModuleChat(root, body.project || '', mod, body.messages || []);
					sendJson(res, 200, { ok: true, state: { saved: true } });
					return;
				}
				case 'chat.clear': {
					const mod = typeof body.module === 'string' && body.module ? body.module : currentModule();
					await saveModuleChat(root, body.project || '', mod, []);
					sendJson(res, 200, { ok: true, state: { cleared: true } });
					return;
				}
				case 'copilot.undo': {
					const mod = typeof body.module === 'string' && body.module ? body.module : currentModule();
					const restored = body.project ? await restoreLatestUndo(body.project, mod) : null;
					sendJson(res, 200, { ok: true, state: restored ? { undone: true, ...restored } : { undone: false } });
					return;
				}
				case 'agent.review.view':
				case 'agent.review.repairPreview':
				case 'agent.review.suggest': {
					const stage = body.stage;
					if (typeof stage !== 'string' || !Object.hasOwn(REVIEW_STAGES, stage)) throw new Error('不支持的审查阶段');
					if (body.action === 'agent.review.view') {
						const inputs = await reviewInputs(body.project, stage);
						const report = await loadArtifact(root, body.project, 'agent-review-' + stage);
						sendJson(res, 200, { ok: true, state: { ...report, stale: Boolean(report.version &&
							(report.baseline !== inputs.baseline || report.evidence_version !== inputs.sourceBasis)) } });
						return;
					}
					const repair = await reviewRepairInput(body.project, stage, body.object_id, body.finding_indexes);
					const { inputs, item, findings, basis } = repair;
					const state = { basis, version: inputs.document.version, digest: inputs.document.digest, object_id: body.object_id,
						point_id: item.point_id, findings };
					if (body.action === 'agent.review.suggest') {
						if (stage === 'cases' || body.basis !== basis) throw new Error('请按当前意见重新预览');
						const model = await resolveModel(ctx, config);
						const role = authorRole(stage);
						const record = activityFor(body.project, '整理审查修订建议', role, stage);
						record('started', body.object_id);
						try {
							const fields = stage === 'contracts' ? ['title', 'condition', 'trigger', 'expected', 'verification']
								: stage === 'outline' ? ['requirement'] : ['requirement', 'condition', 'action', 'expected'];
							const prompt = compose(STAGE_SKILLS[stage],
								ROLE_INSTRUCTIONS[role],
								'只根据选中的意见和原文建议修改。输出 JSON {"patch":{}}。只允许改这些文字字段：' + fields.join('、'),
								JSON.stringify({ item, findings, context: inputs.contextFor(item) }));
							const proposed = parseJson(await collect(model, prompt, 2500))?.patch;
							if (!proposed || typeof proposed !== 'object') throw new Error('模型未返回有效修订建议');
							state.changes = fields.filter((field) => typeof proposed[field] === 'string' && proposed[field].trim()
								&& proposed[field].trim() !== item[field]).map((field) => ({
								field, before: item[field] || '', after: proposed[field].trim().slice(0, 12000)
							}));
							record('completed', `${state.changes.length} 个字段`);
						} catch (error) {
							record('failed');
							throw error;
						}
					}
					sendJson(res, 200, { ok: true, state });
					return;
				}
				case 'agent.design.coverageAdvice':
				case 'agent.review.deliverySummary': {
					const project = body.project;
					const advising = body.action === 'agent.design.coverageAdvice';
					const role = advising ? 'design' : 'quality';
					const skillName = advising ? STAGE_SKILLS.outline : STAGE_SKILLS.review;
					const [design, points, cases, delays] = await Promise.all(['outline', 'points', 'cases', 'deferrals']
						.map((kind) => loadArtifact(root, project, kind)));
					const outline = design.items[0];
					if (!outline) throw new Error('请先生成本轮测试大纲');
					const rows = outlineCoverage({ ...outline, digest: design.digest }, points, cases, delays.items);
					const counts = Object.fromEntries(Object.entries(Object.groupBy(rows, (row) => row.state)).map(([key, items]) => [key, items.length]));
					const unresolved = rows.filter((row) => row.state !== 'covered');
					const model = await resolveModel(ctx, config);
					const record = activityFor(project, advising ? '核对测试大纲范围' : '整理交付缺口', role, advising ? 'outline' : 'delivery');
					const basis = digestOf([design.digest, points.digest, cases.digest, delays.digest]);
					record('started', `大纲 v${design.version}`);
					try {
						const prompt = compose(skillName, advising
							? ROLE_INSTRUCTIONS.design + ' 根据批准需求、范围和 TKR 选用情况，核对正常、异常、边界及联动，给出供评审的建议。'
							: '角色：质量审查 Agent。用中文整理本轮交付缺口与延期影响。',
							'总数以给出的统计为准。逐项引用场景 ID，区分待办、已延期和范围外。有截断时如实说明。返回 JSON {"summary":"简短说明"}。',
							JSON.stringify({ counts, total_unresolved: unresolved.length, outside_count: outline.outside?.length || 0,
								...(advising ? { risk: outline.risk, environment: outline.environment, tkr: outline.tkr,
									scope: outline.scope, approved_requirements: outline.items.slice(0, 25).map(({ scenario_id, requirement, contract_refs, rule_ids }) =>
										({ scenario_id, requirement, contract_refs, rule_ids })) } : {}),
								rows: unresolved.slice(0, 25).map(({ scenario_id, requirement, state, point_id, deferral }) =>
									({ scenario_id, requirement, state, point_id, deferral })) }));
						const answer = parseJson(await collect(model, prompt, 2500))?.summary;
						if (typeof answer !== 'string' || !answer.trim()) throw new Error('模型未返回有效摘要');
						record('completed', `${unresolved.length} 项待对账`);
						sendJson(res, 200, { ok: true, state: { basis, counts, summary: answer.trim(), role, skill: skillName,
							versions: { outline: design.version, points: points.version, cases: cases.version } } });
					} catch (error) {
						record('failed');
						throw error;
					}
					return;
				}
				case 'settings.status': {
					const projects = await listProjects(config);
					const roots = sourceRoots(config).map((item) => ({ dir: item.dir, readonly: item.readonly }));
					const oauthFile = path.join(root, 'pixso-oauth.json');
					const resolvedModel = await resolveModel(ctx, config).catch(() => null);
					const pixsoSetting = readPixsoMcpSetting();
					sendJson(res, 200, { ok: true, state: {
						dataDir: root,
						provider: resolvedModel?.provider || config?.provider || '',
						model: resolvedModel?.model || config?.model || '',
						sourceRoots: roots,
						projects: projects.length,
						pixso: {
							mcpUrl: pixsoSetting.url,
							mcpSource: pixsoSetting.source,
							defaultMcpUrl: DEFAULT_URL,
							hasToken: Boolean(config?.pixsoToken),
							oauthStored: fsSync.existsSync(oauthFile)
						}
					} });
					return;
				}
				case 'settings.pixsoMcp': {
					const raw = typeof body.url === 'string' ? body.url.trim() : '';
					if (!raw) {
						await fs.rm(pixsoMcpFile, { force: true });
					} else {
						let parsed;
						try {
							parsed = new URL(raw);
						} catch {
							throw new Error('请输入合法的 Pixso MCP 地址，例如 http://127.0.0.1:3667/mcp');
						}
						if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
							throw new Error('Pixso MCP 地址仅支持 http:// 或 https://');
						}
						await fs.mkdir(path.dirname(pixsoMcpFile), { recursive: true });
						await fs.writeFile(pixsoMcpFile, JSON.stringify({ url: raw, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
					}
					const nextSetting = readPixsoMcpSetting();
					sendJson(res, 200, { ok: true, state: { url: nextSetting.url, source: nextSetting.source, defaultUrl: DEFAULT_URL } });
					return;
				}
				case 'state': {
					const projects = await listProjects(config);
					sendJson(res, 200, { ok: true, state: { projects, defaults, dataDir: root } });
					return;
				}
				case 'replay': {
					const runId = typeof body.run === 'string' && body.run ? body.run : await latestRun(config, body.project);
					const events = runId ? await readEvents(config, body.project, runId) : [];
					sendJson(res, 200, { ok: true, state: { runId, events } });
					return;
				}
				case 'ensure-data': {
					const dir = await ensureDataDir(config);
					sendJson(res, 200, { ok: true, state: { dataDir: dir } });
					return;
				}
				case 'points.transitions': {
					const model = await resolveModel(ctx, config);
					const [facts, points] = await Promise.all([
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'points')
					]);
					const states = loadStates(root, body.project);
					await archiveArtifact(root, body.project, 'points');
					const factIds = new Set(facts.items.map((fact) => fact.fact_id));
					const covered = new Set(points.items.map((point) => point.transition_ref).filter(Boolean));
					const pending = states.items
						.map((machine) => ({
							machine,
							transitions: (machine.transitions || []).filter((transition) => !covered.has(transition.transition_id))
						}))
						.filter((entry) => entry.transitions.length > 0)
						.slice(0, Number(body.limit) || 8);
					let items = points.items.slice();
					for (const { machine, transitions } of pending) {
						const task = [
							`功能点：${machine.feature_id} ${machine.name || ''}`,
							'下面这些状态转移还没有对应的测试点，请为每条转移产出一条点。',
							'transition_ref 必须填对应的转移编号。',
							'',
							...transitions.map((transition) => `${transition.transition_id}: ${transition.from} → ${transition.to}；触发：${transition.trigger || '(未写明)'}；条件：${(transition.conditions || []).join('、') || '(无)'}`),
							'',
							'输出 JSON：{"points":[{"transition_ref":"AC_001.T01","requirement":"…","condition":"…","action":"…","expected":"…","type":"状态迁移","priority":"P1","fact_refs":["F-0001"]}]}'
						].join('\n');
						const rawText = await collect(model, task, 4000);
						const fresh = mergePoints(items, parseJson(rawText), factIds);
						const base = items.length;
						items = items.concat(fresh.map((point, offset) => ({
							...point,
							feature_id: machine.feature_id,
							point_id: `T-${String(base + offset + 1).padStart(4, '0')}`
						})));
					}
					const saved = await saveArtifact(root, body.project, 'points', {
						version: points.version,
						items,
						meta: { ...(points.matrix ? { matrix: points.matrix } : {}), source_facts_digest: digestOf(facts.items) }
					});
					const stillCovered = new Set(items.map((point) => point.transition_ref).filter(Boolean));
					sendJson(res, 200, {
						ok: true,
						state: {
							features: pending.length,
							added: items.length - points.items.length,
							covered: stillCovered.size,
							count: items.length,
							version: saved.version
						}
					});
					return;
				}
				case 'points.boundary': {
					const model = await resolveModel(ctx, config);
					const [facts, features] = await Promise.all([
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features')
					]);
					const current = await loadArtifact(root, body.project, 'points');
					await archiveArtifact(root, body.project, 'points');
					const factIds = new Set(facts.items.map((fact) => fact.fact_id));
					const done = new Set(current.boundary_features || []);
					const targets = features.items
						.filter((feature) => !done.has(feature.feature_id))
						.map((feature) => boundaryTargets(feature, facts.items))
						.filter(Boolean)
						.slice(0, Number(body.limit) || 10);
					let items = current.items.slice();
					let added = 0;
					for (const target of targets) {
						const rawText = await collect(model, boundaryPrompt(target), 4000);
						const fresh = mergePoints(items, parseJson(rawText), factIds);
						const base = items.length;
						items = items.concat(fresh.map((point, offset) => ({
							...point,
							feature_id: target.feature.feature_id,
							point_id: `T-${String(base + offset + 1).padStart(4, '0')}`
						})));
						added += fresh.length;
						done.add(target.feature.feature_id);
					}
					const saved = await saveArtifact(root, body.project, 'points', {
						version: current.version,
						items,
						meta: {
							...(current.matrix ? { matrix: current.matrix } : {}),
							...(current.matrix_features ? { matrix_features: current.matrix_features } : {}),
							boundary_features: [...done],
							source_facts_digest: digestOf(facts.items)
						}
					});
					sendJson(res, 200, { ok: true, state: { features: targets.length, added, count: items.length, version: saved.version } });
					return;
				}
				case 'points.matrix': {
					const model = await resolveModel(ctx, config);
					const [facts, features] = await Promise.all([
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features')
					]);
					let current = await loadArtifact(root, body.project, 'points');
					await archiveArtifact(root, body.project, 'points');
					if (body.reset === true) {
						current = {
							...current,
							items: current.items.filter((point) => !point.cell),
							matrix: {},
							matrix_features: []
						};
					}
					const factIds = new Set(facts.items.map((fact) => fact.fact_id));
					const done = new Set(current.matrix_features || []);
					const pending = features.items.filter((feature) => !done.has(feature.feature_id)).slice(0, Number(body.limit) || 6);
					let items = current.items.slice();
					const matrix = { ...(current.matrix || {}) };
					let cells = 0;
					let na = 0;
					for (const feature of pending) {
						const featureCells = buildCells(feature, facts.items, Number(body.cells) || 16);
						const rawText = await collect(model, matrixPrompt(feature, facts.items, featureCells), 6000);
						const parsed = parseJson(rawText);
						const added = mergePoints(items, parsed, factIds);
						const base = items.length;
						items = items.concat(added.map((point, offset) => {
							const cell = featureCells[(Number(point.cell) || offset + 1) - 1];
							return {
								...point,
								feature_id: feature.feature_id,
								cell: cell ? `${cell.entry}|${cell.state}|${cell.verify}|${cell.object}` : '',
								point_id: `T-${String(base + offset + 1).padStart(4, '0')}`
							};
						}));
						cells += featureCells.length;
						na += Array.isArray(parsed?.na) ? parsed.na.length : 0;
						matrix[feature.feature_id] = { cells: featureCells.length, filled: added.length };
						done.add(feature.feature_id);
					}
					const saved = await saveArtifact(root, body.project, 'points', {
						version: current.version,
						items,
						meta: { source_facts_digest: digestOf(facts.items), matrix, matrix_features: [...done] }
					});
					sendJson(res, 200, {
						ok: true,
						state: {
							features: pending.length,
							cells,
							added: items.length - current.items.length,
							na,
							count: items.length,
							version: saved.version,
							remaining: features.items.length - done.size
						}
					});
					return;
				}
				case 'points.expand': {
					const model = await resolveModel(ctx, config);
					const projectInfo = await findProject(config, body.project);
					const [facts, features] = await Promise.all([
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features')
					]);
					const current = await loadArtifact(root, body.project, 'points');
					await archiveArtifact(root, body.project, 'points');
					const factIds = new Set(facts.items.map((fact) => fact.fact_id));
					const countByFeature = new Map();
					for (const point of current.items) {
						if (point.feature_id) countByFeature.set(point.feature_id, (countByFeature.get(point.feature_id) || 0) + 1);
					}
					const weakest = features.items
						.map((feature) => ({ feature, count: countByFeature.get(feature.feature_id) || 0 }))
						.sort((a, b) => a.count - b.count)
						.slice(0, Number(body.limit) || 8);
					let items = current.items.slice();
					for (const { feature, count } of weakest) {
						const featureFacts = facts.items.filter((fact) => (feature.fact_refs || []).includes(fact.fact_id));
						const existing = items.filter((point) => point.feature_id === feature.feature_id).map((point) => point.condition).slice(0, 12);
						const task = [
							`功能点：${feature.feature_id} ${feature.name}`,
							`现有测试点只覆盖了：${existing.join('；') || '（暂无）'}`,
							'请只补充缺失的场景，不要重复上面已有的：语音入口、报文中断/丢失、恢复、记忆、边界（最小/最大/越界）、连续帧、多个界面入口。',
							'输出 JSON：{"points":[{"requirement":"…","condition":"…","action":"…","expected":"…","type":"…","priority":"P0|P1|P2","fact_refs":["F-0001"]}]}',
							'',
							featureFacts.map((fact) => `[${fact.fact_id}]（${fact.type}）${fact.statement}`).join('\n')
						].join('\n');
						const rawText = await collect(model, task, 6000);
						const added = mergePoints(items, parseJson(rawText), factIds);
						const base = items.length;
						items = items.concat(added.map((point, offset) => ({ ...point, feature_id: feature.feature_id, point_id: `T-${String(base + offset + 1).padStart(4, '0')}` })));
					}
					const saved = await saveArtifact(root, body.project, 'points', { version: current.version, items, meta: { source_facts_digest: digestOf(facts.items) } });
					sendJson(res, 200, { ok: true, state: { count: items.length, version: saved.version, expanded: weakest.length, added: items.length - current.items.length } });
					return;
				}
				case 'debug.points': {
					const model = await resolveModel(ctx, config);
					const evidence = await loadEvidenceAll(config, body.project, root);
					const facts = await loadArtifact(root, body.project, 'facts');
					const batches = chunk(facts.items, POINT_BATCH);
					const batch = batches[Number(body.index) || 0] || [];
					const rawText = await collect(model, pointPrompt(batch, 'P-v5-test', []), 12000);
					const parsed = parseJson(rawText);
					const factIds = new Set(facts.items.map((fact) => fact.fact_id));
					const merged = mergePoints([], parsed, factIds);
					sendJson(res, 200, {
						ok: true,
						state: {
							batchFacts: batch.length,
							rawLen: rawText.length,
							rawPoints: Array.isArray(parsed?.points) ? parsed.points.length : null,
							merged: merged.length,
							sample: merged.slice(0, 3).map((point) => ({ condition: point.condition, action: point.action }))
						}
					});
					return;
				}
				case 'debug.batch': {
					const model = await resolveModel(ctx, config);
					const evidence = await loadEvidenceAll(config, body.project, root);
					const batches = chunk(evidence.items, FACT_BATCH);
					const batch = batches[Number(body.index) || 0] || [];
					const prompt = factPrompt(batch, 'debug');
					const raw = await collect(model, prompt);
					const parsed = parseJson(raw);
					sendJson(res, 200, {
						ok: true,
						state: {
							index: Number(body.index) || 0,
							ids: batch.map((item) => item.id),
							promptLen: prompt.length,
							rawLen: raw.length,
							rawHead: raw.slice(0, 400),
							rawTail: raw.slice(-200),
							factsParsed: Array.isArray(parsed?.facts) ? parsed.facts.length : null
						}
					});
					return;
				}
				case 'debug.raw': {
					const model = await resolveModel(ctx, config);
					const evidence = await loadEvidenceAll(config, body.project, root);
					const batch = evidence.items.slice(0, 3);
					const prompt = factPrompt(batch, 'debug');
					let raw = '';
					raw = await collect(model, prompt);
					sendJson(res, 200, { ok: true, state: { promptLen: prompt.length, ids: batch.map((item) => item.id), rawLen: raw.length, raw: raw.slice(0, 2500) } });
					return;
				}
				case 'artifact.clear': {
					assertWritable(body.project);
					const kind = String(body.kind || '');
					const doc = await loadArtifact(root, body.project, kind);
					const saved = await saveArtifact(root, body.project, kind, { version: doc.version, items: [] });
					sendJson(res, 200, { ok: true, state: { version: saved.version, count: 0 } });
					return;
				}
				case 'artifact.update': {
					assertWritable(body.project);
					const kind = String(body.kind || '');
					const doc = await loadArtifact(root, body.project, kind);
					if ((body.version !== undefined && body.version !== doc.version) || (body.digest !== undefined && body.digest !== doc.digest)) {
						sendJson(res, 409, { ok: false, error: '制品版本已变化，请刷新后重新提交' });
						return;
					}
					const before = kind === 'cases' ? doc.items.find((entry) => entry.case_id === String(body.id || '')) : null;
					const item = applyPatch(doc, String(body.id || ''), body.patch || {}, kind);
					if (kind === 'cases' && ['step_items', 'expected_items', 'prepare_items', 'restore_items', 'deferred_items'].some((key) => body.patch?.[key] !== undefined)) {
						// 结构化修订是人工/代理直接写入，必须当场过硬校验，不能把不可执行的判据留到审批才发现。
						const [points, facts] = await Promise.all(['points', 'facts'].map((name) => loadArtifact(root, body.project, name)));
						const hard = lint([item], new Set(points.items.map((entry) => entry.point_id)), new Set(facts.items.map((entry) => entry.fact_id)),
							new Map(points.items.map((entry) => [entry.point_id, entry]))).filter((entry) => entry.severity !== 'warning');
						if (hard.length) {
							doc.items[doc.items.findIndex((entry) => entry.case_id === body.id)] = before;
							sendJson(res, 409, { ok: false, error: '结构化修订未通过硬校验：' + hard.map((entry) => `${entry.code} ${entry.message}`).join('；'), state: { case_id: body.id, issues: hard } });
							return;
						}
					}
					if (kind === 'points') {
						const facts = await loadArtifact(root, body.project, 'facts');
						const ids = new Set(facts.items.map((fact) => fact.fact_id));
						if (Array.isArray(body.patch?.fact_refs) && item.fact_refs.some((ref) => !ids.has(ref))) throw new Error('来源事实编号不存在');
						if (body.patch?.transition_ref && !loadStates(root, body.project).items.some((machine) =>
							(machine.transitions || []).some((entry) => entry.transition_id === item.transition_ref))) throw new Error('状态转移编号不存在');
					}
					const { items, version, updatedAt, digest, ...meta } = doc;
					if (kind === 'cases') await archiveArtifact(root, body.project, kind);
					const saved = await saveArtifact(root, body.project, kind, { version, items, meta });
					sendJson(res, 200, { ok: true, state: { item, version: saved.version } });
					return;
				}
				case 'cases.imageCandidates':
				case 'cases.imageBatchPreview':
				case 'cases.imageBatchApply': {
					const projectId = body.project;
					const info = await findProject(config, projectId);
					const [doc, points] = await Promise.all(['cases', 'points'].map((kind) => loadArtifact(root, projectId, kind)));
					const item = doc.items.find((entry) => entry.case_id === body.id);
					if (!info || !item) throw new Error('找不到该用例');
					const step = Number(body.step || 0);
					const role = body.role;
					if (!['操作定位', '预期界面参考'].includes(role) || !Number.isInteger(step) || step < 0 ||
						step > (item.steps || []).length || (!step && role === '操作定位')) throw new Error('请选择有效的步骤和图片用途');
					const visuals = await moduleCaseVisuals(info, projectId, loadBindings(root, projectId));
					const revisions = await moduleDesignRevisions(projectId);
					const gap = { role, step };
					if (body.action === 'cases.imageCandidates') {
						const point = points.items.find((entry) => entry.point_id === item.point_id);
						const candidates = visuals.candidates(point, item, gap).slice(0, 20);
						sendJson(res, 200, { ok: true, state: { candidates } });
						return;
					}
					const [sourceId, nodeId] = String(body.node || '').split('/');
					const target = sourceId && nodeId && visuals.resolveNode({ source_id: sourceId, node_id: nodeId });
					if (!target?.cached) throw new Error('该节点的画板尚未缓存，请在 UI 设计中补齐截图');
					const key = figureBasis(item, role, step);
					if (!key) throw new Error('此步骤没有可用于批量复用的内容');
					const targets = doc.items.flatMap((entry) => {
						const gaps = caseGaps(projectId, entry, revisions);
						return gaps.filter((g) => g.role === role && figureBasis(entry, role, g.step) === key)
							.map((g) => ({ id: entry.case_id, title: entry.title, step: g.step }));
					});
					if (!targets.some((entry) => entry.id === item.case_id && entry.step === step)) throw new Error('该步骤已配图，请重新选择缺图步骤');
					const basis = digestOf([doc.version, doc.digest, sourceId, nodeId, target.source.revision, key]);
					if (body.action === 'cases.imageBatchApply') {
						if (info.readonly || basis !== body.basis) throw new Error('用例或设计稿已更新，请重新预览');
						const release = await acquireLock(root, projectId);
						try {
							assertWritable(projectId);
							const latest = await loadArtifact(root, projectId, 'cases');
							if (latest.version !== doc.version || latest.digest !== doc.digest) throw new Error('用例已更新，请重新预览');
							const images = await visuals.forNode({ source_id: sourceId, node_id: nodeId }, role);
							if (!images.length || (await moduleDesignRevisions(projectId)).get(sourceId) !== target.source.revision)
								throw new Error('截图或设计稿已更新，请重新预览');
							const byId = new Map(doc.items.map((entry) => [entry.case_id, entry]));
							for (const entry of targets) {
								const current = byId.get(entry.id);
								structureCase(current);
								const stepId = current.step_items[entry.step - 1]?.id || '';
								const expectedId = role === '预期界面参考' ? (current.expected_items.find((e) => e.step_index === entry.step)?.id || '') : '';
								current.image_refs = [...(current.image_refs || []).filter((f) => !(f.role === role && f.step === entry.step &&
									f.source_id && f.revision && revisions.get(f.source_id) !== f.revision)),
									...images.map((image) => ({ ...image, step: entry.step, step_id: stepId, expected_id: expectedId, manual: true, reuse: true }))];
								current.review_status = 'candidate';
							}
							const { items, version, updatedAt, digest, ...meta } = doc;
							await saveArtifact(root, projectId, 'cases', { version, items, meta });
						} finally { await release(); }
					}
					sendJson(res, 200, { ok: true, state: { basis, targets, name: target.node.name } });
					return;
				}
				case 'cases.imageAuto': {
					const projectId = body.project;
					const info = await findProject(config, projectId);
					if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					const [doc, points] = await Promise.all(['cases', 'points'].map((kind) => loadArtifact(root, projectId, kind)));
					assertWritable(projectId);
					const visuals = await moduleCaseVisuals(info, projectId, loadBindings(root, projectId));
					const reusable = confirmedFigures(doc.items);
					const byPoint = new Map(points.items.map((point) => [point.point_id, point]));
					const revisions = await moduleDesignRevisions(projectId);
					const missing = (item) => caseGaps(projectId, item, revisions);
					const before = doc.items.filter((item) => missing(item).length).length;
					const updated = [], failed = [];
					for (const item of doc.items) {
						const gaps = missing(item);
						const previous = item.image_refs || [];
						const usable = previous.some((f) => (!f.source_id || !f.revision || revisions.get(f.source_id) === f.revision) &&
							fsSync.existsSync(caseFigurePath(root, projectId, f)));
						if (!gaps.length && usable) continue;
						const point = byPoint.get(item.point_id);
						if (!point) continue;
						try {
							const found = await visuals.forPoint(point, item.steps, item.expected, item.precondition, reusable);
							const additions = found.filter((f) =>
								(f.role === '信号参考' || f.role === '需求参考' ? !usable : gaps.some((g) => g.role === f.role && g.step === f.step)) &&
								!previous.some((old) => old.file === f.file && old.role === f.role && old.step === f.step && old.revision === f.revision));
							if (!additions.length) continue;
							item.image_refs = [...previous, ...additions];
							item.review_status = 'candidate';
							updated.push(item.case_id);
						} catch (err) { failed.push({ id: item.case_id, message: err.message }); }
					}
					if (updated.length) {
						const release = await acquireLock(root, projectId);
						try {
							assertWritable(projectId);
							const latest = await loadArtifact(root, projectId, 'cases');
							const latestPoints = await loadArtifact(root, projectId, 'points');
							if (latest.digest !== doc.digest || latest.version !== doc.version ||
								latestPoints.digest !== points.digest || latestPoints.version !== points.version ||
								digestOf([...revisions]) !== digestOf([...(await moduleDesignRevisions(projectId))]))
								throw new Error('用例、测试点或设计稿已更新，请重新配图');
							const { items, version, updatedAt, digest, ...meta } = doc;
							await saveArtifact(root, projectId, 'cases', { version, items, meta });
						} finally { await release(); }
					}
					sendJson(res, 200, { ok: true, state: { updated, failed, before, remaining: doc.items.filter((item) => missing(item).length).length } });
					return;
				}
				case 'cases.images': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					const [doc, points] = await Promise.all([loadArtifact(root, body.project, 'cases'), loadArtifact(root, body.project, 'points')]);
					const item = doc.items.find((entry) => entry.case_id === body.id);
					if (!item) throw new Error('找不到该用例');
					const visuals = await moduleCaseVisuals(info, body.project, loadBindings(root, body.project));
					const previous = item.image_refs || [];
					if (body.remove) {
						const index = previous.findIndex((figure) => figure.file === body.remove.file &&
							(figure.step_id && body.remove.step_id ? figure.step_id === body.remove.step_id : figure.step === body.remove.step) && figure.role === body.remove.role);
						if (index >= 0) item.image_refs = previous.filter((_figure, offset) => offset !== index);
					} else if (body.node) {
						const step = Number(body.step || 0);
						if (!Number.isInteger(step) || step < 0 || step > (item.steps || []).length) throw new Error('步骤编号超出范围');
						const role = body.role === '预期界面参考' ? body.role : '操作定位';
						const [sourceId, nodeId] = String(body.node).includes('/') ? String(body.node).split('/', 2) : ['', String(body.node)];
						const figures = await visuals.forNode({ source_id: sourceId, node_id: nodeId.trim() }, role, step);
						if (!figures.length) throw new Error('找不到唯一的节点或本地截图，请核对节点 ID，并在 UI 设计中补齐截图');
						structureCase(item);
						const stepId = item.step_items[step - 1]?.id || '';
						const expectedId = role === '预期界面参考' ? (item.expected_items.find((e) => e.step_index === step)?.id || '') : '';
						const source = figures[0];
						item.image_refs = [...previous.filter((figure) => !figures.some((next) => next.file === figure.file && next.role === figure.role && next.step === figure.step)),
							...figures.map((figure) => ({ ...figure, step_id: stepId, expected_id: expectedId, manual: true }))].filter((f) =>
							f.source_id !== source.source_id || f.node_id !== source.node_id || f.role !== role || f.step !== step || !f.revision || f.revision === source.revision);
					} else {
						const point = points.items.find((entry) => entry.point_id === item.point_id);
						const figures = await visuals.forPoint(point, item.steps, item.expected, item.precondition, confirmedFigures(doc.items));
						item.image_refs = [...previous.filter((figure) => figure.manual), ...figures];
					}
					item.review_status = 'candidate';
					const { items, version, updatedAt, digest, ...meta } = doc;
					await saveArtifact(root, body.project, 'cases', { version, items, meta });
					sendJson(res, 200, { ok: true, state: { item } });
					return;
				}
				case 'artifact.delete': {
					assertWritable(body.project);
					const kind = String(body.kind || '');
					const doc = await loadArtifact(root, body.project, kind);
					removeItem(doc, String(body.id || ''), kind);
					const { items, version, updatedAt, digest, ...meta } = doc;
					const saved = await saveArtifact(root, body.project, kind, { version, items, meta });
					sendJson(res, 200, { ok: true, state: { version: saved.version, count: doc.items.length } });
					return;
				}
				case 'points.approveAll': {
					assertWritable(body.project);
					const doc = await loadArtifact(root, body.project, 'points');
					const now = new Date().toISOString();
					let approved = 0;
					let skipped = 0;
					const nextItems = doc.items.map((item) => {
						if (item.classification && item.classification !== 'required') {
							skipped += 1;
							return item;
						}
						if (item.review_status === 'approved') return item;
						approved += 1;
						return { ...item, review_status: 'approved', reviewed_at: now };
					});
					if (approved > 0) {
						const { items: _oldItems, version, updatedAt: _oldUpd, digest: _oldDig, ...meta } = doc;
						await saveArtifact(root, body.project, 'points', { version, items: nextItems, meta });
					}
					sendJson(res, 200, { ok: true, state: { approved, skipped, total: doc.items.length } });
					return;
				}
				case 'artifact.approve':
				case 'artifact.reject': {
					assertWritable(body.project);
					const kind = String(body.kind || '');
					const doc = await loadArtifact(root, body.project, kind);
					const status = body.action === 'artifact.approve' ? 'approved' : 'rejected';
					const id = String(body.id || '');
					// 资料未裁决、静态核对、已排除的分支不能批准成运行测试点。
					if (kind === 'points' && status === 'approved') {
						const target = doc.items.find((entry) => entry.point_id === id);
						if (!target) throw new Error(`条目不存在：${id}`);
						if (target.classification && target.classification !== 'required') {
							sendJson(res, 409, { ok: false, error: `测试点不能批准：${target.classification} · ${target.rule_reason || '来源未确认为可运行分支'}`,
								state: { point_id: id, classification: target.classification, reason: target.rule_reason || '' } });
							return;
						}
					}
					if (kind === 'cases' && status === 'approved') {
						const target = doc.items.find((entry) => entry.case_id === id);
						if (!target) throw new Error(`条目不存在：${id}`);
						const points = await loadArtifact(root, body.project, 'points');
						const facts = await loadArtifact(root, body.project, 'facts');
						const pointById = new Map(points.items.map((entry) => [entry.point_id, entry]));
						const factIds = new Set(facts.items.map((entry) => entry.fact_id));
						const proto = loadProtocolContext(body.project);
						let reviews = loadReviews(root, body.project);
						const existingReviews = reviews;
						let proposedEntry = null;
						// 先在内存中构造拟签收回执，经统一质量门禁校验全部通过后再落盘，禁止失败后残留脏通过回执。
						let effectiveReviews = reviews;
						if (body.human_signoff === true) {
							const reviewerName = String(body.reviewer || '测试工程师').trim() || '测试工程师';
							proposedEntry = {
								case_id: id,
								variant_id: caseVariant(target),
								case_digest: caseDigest(target),
								review_kind: 'content',
								conclusion: '通过',
								reviewer: reviewerName,
								basis: String(body.comment || '在线人工单条裁决通过').trim()
							};
							effectiveReviews = {
								...existingReviews,
								items: [...(existingReviews.items || []).filter((e) => e.case_id !== id), proposedEntry]
							};
						}
						const q = evaluateCaseQuality([target], {
							allCases: doc.items,
							points: points.items,
							pointById,
							factIds,
							reviews: effectiveReviews,
							casesDoc: doc,
							...proto
						});
						const qRes = q.results[0];
						const gate = qRes.gate;
						const reasons = [...gate.reasons];
						if (q.systemDefects.length) reasons.push(...q.systemDefects.map((d) => d.message));
						if (qRes.allDeferred) reasons.push('本例全部判据处于待确认/延期状态，不能正式批准');
						if (qRes.hasHumanReview) reasons.push('存在需要人工复核的定位疑义，请先完成人工复核');
						if (!qRes.approvalEligible || reasons.length) {
							const uniqueReasons = [...new Set(reasons)];
							sendJson(res, 409, { ok: false, error: '用例不能批准：' + uniqueReasons.join('；'), state: { case_id: id, reasons: uniqueReasons, lint_passed: gate.lint_passed, case_digest: gate.case_digest } });
							return;
						}
						if (proposedEntry) {
							reviews = recordReviews(root, body.project, [proposedEntry]);
						}
						target.review_digest = gate.case_digest;
						target.review_kind = reviews.items.find((entry) => entry.case_id === id)?.review_kind || 'content';
					}
					const item = markReview(doc, id, status, kind);
					const { items, version, updatedAt, digest, ...meta } = doc;
					const saved = await saveArtifact(root, body.project, kind, { version, items, meta });
					sendJson(res, 200, { ok: true, state: { item, version: saved.version } });
					return;
				}
				case 'review.equivalence': {
					assertWritable(body.project);
					const payload = body.decision && typeof body.decision === 'object' ? { ...body.decision } : { ...body };
					if (payload.decided_by !== undefined && String(payload.decided_by).trim() !== '' && String(payload.decided_by).trim() !== 'human') {
						throw new Error(`严禁非人工身份签发等价裁决：decided_by=${payload.decided_by}`);
					}
					const reqObligationId = String(payload.obligation_id || '').trim();
					if (!reqObligationId) throw new Error('人工等价裁决缺少必填字段：obligation_id');
					// 绑定服务端真实持久化的测试点义务与用例判据，禁止录入不存在于当前业务的虚假目标或版本
					const [ptsDoc, olDoc, casesDoc] = await Promise.all([
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'outline'),
						loadArtifact(root, body.project, 'cases')
					]);
					let srcOb = null;
					let srcPoint = null;
					for (const p of ptsDoc.items || []) {
						for (const e of p.expected_items || []) {
							if (e.obligation_id === reqObligationId || e.id === reqObligationId) {
								srcOb = e;
								srcPoint = p;
								break;
							}
						}
						if (srcOb) break;
					}
					if (!srcOb) {
						for (const sc of olDoc.items?.[0]?.items || []) {
							for (const e of sc.expected_items || []) {
								if (e.obligation_id === reqObligationId || e.id === reqObligationId) {
									srcOb = e;
									break;
								}
							}
							if (srcOb) break;
						}
					}
					if (!srcOb) {
						throw new Error(`义务ID不存在于当前测试点或大纲中：${reqObligationId}`);
					}
					const realExpectedTarget = String(srcOb.target || '').trim();
					if (realExpectedTarget && String(payload.expected_target || '').trim() !== realExpectedTarget) {
						throw new Error(`expected_target 与服务端真实来源义务不一致：期望「${realExpectedTarget}」，收到「${payload.expected_target || ''}」`);
					}
					const realEvidenceVersion = String(srcOb.evidence_version || srcPoint?.source?.version || '').trim();
					if (realEvidenceVersion && String(payload.evidence_version || '').trim() !== realEvidenceVersion) {
						throw new Error(`evidence_version 与服务端当前来源版本不一致：期望「${realEvidenceVersion}」，收到「${payload.evidence_version || ''}」`);
					}
					const reqActualTarget = String(payload.actual_target || '').trim();
					const reqCaseId = String(payload.case_id || '').trim();
					const candidateCases = reqCaseId
						? (casesDoc.items || []).filter((c) => c.case_id === reqCaseId)
						: (casesDoc.items || []);
					const matchedCaseAssertion = candidateCases.flatMap((c) => c.expected_items || []).find((e) => {
						const refMatch = e.obligation_id === reqObligationId
							|| e.assertion_ref === reqObligationId
							|| (srcOb.id && e.assertion_ref === srcOb.id)
							|| (srcOb.obligation_id && e.obligation_id === srcOb.obligation_id);
						return refMatch && String(e.target || '').trim() === reqActualTarget;
					});
					if (!matchedCaseAssertion) {
						throw new Error(`actual_target「${reqActualTarget}」未匹配到当前项目用例中对应义务 ${reqObligationId} 的真实判据`);
					}
					const realObject = String(matchedCaseAssertion.object || srcOb.object || '').trim();
					if (payload.object && String(payload.object).trim() !== realObject) {
						throw new Error(`object 与服务端真实判据不一致：期望「${realObject}」，收到「${payload.object}」`);
					}
					const realKind = String(matchedCaseAssertion.kind || srcOb.kind || '').trim();
					if (payload.kind && String(payload.kind).trim() !== realKind) {
						throw new Error(`kind 与服务端真实判据不一致：期望「${realKind}」，收到「${payload.kind}」`);
					}
					payload.expected_target = realExpectedTarget || String(payload.expected_target || '').trim();
					payload.actual_target = String(matchedCaseAssertion.target || reqActualTarget).trim();
					payload.evidence_version = realEvidenceVersion || String(payload.evidence_version || '').trim();
					payload.object = realObject;
					payload.kind = realKind;
					payload.delay_s = matchedCaseAssertion.delay_s ?? srcOb.delay_s ?? payload.delay_s ?? '';
					payload.since = matchedCaseAssertion.since || srcOb.since || payload.since || '';
					payload.signal = matchedCaseAssertion.signal || srcOb.signal || payload.signal || '';
					payload.direction = matchedCaseAssertion.direction || srcOb.direction || payload.direction || '';
					payload.decided_by = 'human';
					const saved = recordEquivalenceDecision(root, body.project, payload);
					sendJson(res, 200, { ok: true, state: { version: saved.version, count: saved.equivalence_decisions.length, equivalence_decisions: saved.equivalence_decisions } });
					return;
				}
				case 'review.humanSignoff': {
					assertWritable(body.project);
					const kind = String(body.kind || 'cases');
					if (!['points', 'cases', 'contracts'].includes(kind)) throw new Error(`不支持在线签收的产物类型：${kind}`);
					const reviewerName = String(body.reviewer || '测试工程师').trim() || '测试工程师';
					const scope = String(body.scope || 'green_only');
					const comment = String(body.comment || '').trim();
					const approved = [];
					const blocked = [];

					if (kind === 'contracts') {
						const [doc, facts, features, evidence, conflicts] = await Promise.all([
							loadArtifact(root, body.project, 'contracts'),
							loadArtifact(root, body.project, 'facts'),
							loadArtifact(root, body.project, 'features'),
							scopedEvidence(body.project).catch(() => null),
							loadArtifact(root, body.project, 'conflicts')
						]);
						const states = loadStates(root, body.project);
						const bindings = loadBindings(root, body.project);
						const triage = classifyApprovalBuckets('contracts', doc.items, {
							conflicts,
							bindings,
							factIds: new Set(facts.items.map((f) => f.fact_id))
						});
						const idFilter = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
						const overlaps = contractConflicts(doc.items);
						for (let index = 0; index < doc.items.length; index += 1) {
							const item = doc.items[index];
							if (item.status === 'approved') continue;
							if (scope === 'ids' && (!idFilter || !idFilter.has(item.contract_id))) continue;
							if (scope === 'feature_group' && body.feature_id && item.feature_id !== body.feature_id) continue;
							const t = triage.byId[item.contract_id];
							if (overlaps.has(item.contract_id)) {
								const reasons = [...overlaps.get(item.contract_id)];
								blocked.push({ id: item.contract_id, title: item.title, error: reasons.join('；'), reasons });
								continue;
							}
							if (scope === 'green_only' && t?.bucket !== 'green') continue;
							if (t?.bucket === 'red') {
								blocked.push({ id: item.contract_id, title: item.title, error: t.reasons.join('；'), reasons: t.reasons });
								continue;
							}
							try {
								doc.items[index] = editContract(item, { ...item }, features.items, facts.items, evidence?.items || [], true, states.items);
								approved.push(item.contract_id);
							} catch (error) {
								blocked.push({ id: item.contract_id, title: item.title, error: error.message, reasons: [error.message] });
							}
						}
						if (approved.length) {
							await saveArtifact(root, body.project, 'contracts', doc);
							await refreshUiLinks(body.project).catch(() => null);
						}
						sendJson(res, 200, { ok: true, state: { kind, scope, reviewer: reviewerName, approved, blocked, version: doc.version } });
						return;
					}

					if (kind === 'points') {
						const [doc, facts, outline] = await Promise.all([
							loadArtifact(root, body.project, 'points'),
							loadArtifact(root, body.project, 'facts'),
							loadArtifact(root, body.project, 'outline')
						]);
						if (scope === 'inherit_outline') {
							const design = outline.items[0];
							if (!design || design.status !== 'approved') throw new Error('当前模块尚未批准受控测试大纲，无法继承放行');
						}
						const states = loadStates(root, body.project);
						const bindings = loadBindings(root, body.project);
						const pointQuality = checkPointQuality(doc.items, new Set(facts.items.map((f) => f.fact_id)),
							new Set(states.items.flatMap((m) => (m.transitions || []).map((t) => t.transition_id))));
						const triage = classifyApprovalBuckets('points', doc.items, { pointQuality, bindings });
						const idFilter = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
						const featureMap = new Map(doc.items.map((p) => [p.point_id, p.feature_id || '']));
						for (const item of doc.items) {
							const id = item.point_id;
							if (!id || item.review_status === 'approved') continue;
							if (scope === 'ids' && (!idFilter || !idFilter.has(id))) continue;
							if (scope === 'feature_group' && body.feature_id && featureMap.get(id) !== body.feature_id) continue;
							const t = triage.byId[id];
							if ((scope === 'green_only' || scope === 'inherit_outline') && t?.bucket !== 'green') continue;
							if (scope === 'green_and_p0_passed' && t?.bucket === 'red') continue;
							if (t?.bucket === 'red') {
								blocked.push({ id, error: t.reasons.join('；'), reasons: t.reasons });
								continue;
							}
							markReview(doc, id, 'approved', 'points');
							item.reviewer = reviewerName;
							item.review_comment = comment || (scope === 'inherit_outline' ? '继承已批大纲自动放行' : '在线人工分流签收');
							approved.push(id);
						}
						let version = doc.version;
						if (approved.length) {
							const { items, version: curVer, updatedAt, digest, ...meta } = doc;
							const saved = await saveArtifact(root, body.project, 'points', { version: curVer, items, meta });
							version = saved.version;
						}
						sendJson(res, 200, { ok: true, state: { kind, scope, reviewer: reviewerName, approved, blocked, version } });
						return;
					}

					// kind === 'cases'
					const [doc, points, facts, agentReview] = await Promise.all([
						loadArtifact(root, body.project, 'cases'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'agent-review-cases')
					]);
					const factIds = new Set(facts.items.map((f) => f.fact_id));
					const pointById = new Map(points.items.map((p) => [p.point_id, p]));
					let reviews = loadReviews(root, body.project);
					const proto = loadProtocolContext(body.project);
					const quality = evaluateCaseQuality(doc.items, {
						allCases: doc.items,
						points: points.items,
						pointById,
						factIds,
						reviews,
						casesDoc: doc,
						...proto
					});
					const lintErrorsByCase = new Map();
					const dbcErrorsByCase = new Map();
					doc.items.forEach((item, idx) => {
						const qRes = quality.results[idx];
						const nonDbcHard = qRes.hardDefects.filter((d) => !String(d.code || '').startsWith('DBC_'));
						const dbcHard = qRes.hardDefects.filter((d) => String(d.code || '').startsWith('DBC_'));
						if (nonDbcHard.length) lintErrorsByCase.set(item.case_id, nonDbcHard);
						if (dbcHard.length) dbcErrorsByCase.set(item.case_id, dbcHard);
					});
					const bindings = loadBindings(root, body.project);
					const mutRes = auditMutationSensitivity(doc.items);
					const mutationWarningsByCase = new Map(Object.entries(mutRes.byCase || {}).filter(([, v]) => v?.weak));
					const triage = classifyApprovalBuckets('cases', doc.items, { reviews, agentReview, pointById, lintErrorsByCase, bindings, dbcErrorsByCase, mutationWarningsByCase });
					const idFilter = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
					const candidates = [];
					for (const item of doc.items) {
						const id = item.case_id;
						if (!id || item.review_status === 'approved') continue;
						if (scope === 'ids' && (!idFilter || !idFilter.has(id))) continue;
						if (scope === 'feature_group' && body.feature_id && (item.feature_id || '') !== body.feature_id) continue;
						const t = triage.byId[id];
						if (scope === 'green_only' && t?.bucket !== 'green') continue;
						if (scope === 'green_and_p0_passed' && !(t?.bucket === 'green' || (t?.bucket === 'yellow' && t?.p0 && t?.modelPassed && !(item.deferred_items || []).length))) continue;
						// 批量签收绝不放行红灯阻塞项（结构错误 / DBC 错误 / 来源点未批 / AI审查打回）
						if (t?.bucket === 'red') {
							blocked.push({ id, error: '红灯项禁止签收：' + t.reasons.join('；'), reasons: t.reasons });
							continue;
						}
						candidates.push(item);
					}
					if (candidates.length) {
						const basisText = comment || (scope === 'green_only' ? '绿灯已过审池一键人工签收'
							: scope === 'green_and_p0_passed' ? '绿灯池及已过审 P0 一键人工签收'
							: scope === 'feature_group' ? '按功能组人工抽检签收'
							: '在线人工裁决通过');
						const proposedMap = new Map(candidates.map((item) => [item.case_id, {
							case_id: item.case_id,
							variant_id: caseVariant(item),
							case_digest: caseDigest(item),
							review_kind: 'content',
							conclusion: '通过',
							reviewer: reviewerName,
							basis: basisText
						}]));
						const simulatedReviews = {
							...reviews,
							items: [...(reviews.items || []).filter((r) => !proposedMap.has(r.case_id)), ...proposedMap.values()]
						};
						// 先在内存中做全门禁验证，仅对通过项持久化回执与批准状态，绝不留下脏通过回执。
						const candQuality = evaluateCaseQuality(candidates, {
							allCases: doc.items,
							points: points.items,
							pointById,
							factIds,
							reviews: simulatedReviews,
							casesDoc: doc,
							...proto
						});
						const verifiedEntries = [];
						const verifiedItems = [];
						candidates.forEach((item, idx) => {
							const qRes = candQuality.results[idx];
							const gate = qRes.gate;
							const reasons = [...gate.reasons];
							if (candQuality.systemDefects.length) reasons.push(...candQuality.systemDefects.map((d) => d.message));
							if (qRes.allDeferred) reasons.push('全延期草稿不能正式批准');
							if (qRes.hasHumanReview) reasons.push('定位存在疑义，须先完成人工复核');
							if (!qRes.approvalEligible || reasons.length) {
								blocked.push({ id: item.case_id, error: '用例不能批准：' + [...new Set(reasons)].join('；'), reasons: [...new Set(reasons)] });
								return;
							}
							verifiedEntries.push(proposedMap.get(item.case_id));
							verifiedItems.push({ item, gate });
						});
						if (verifiedEntries.length) {
							reviews = recordReviews(root, body.project, verifiedEntries);
							for (const { item, gate } of verifiedItems) {
								item.review_digest = gate.case_digest;
								item.review_kind = 'content';
								item.reviewer = reviewerName;
								markReview(doc, item.case_id, 'approved', 'cases');
								approved.push(item.case_id);
							}
						}
					}
					let version = doc.version;
					if (approved.length) {
						const { items, version: curVer, updatedAt, digest, ...meta } = doc;
						const saved = await saveArtifact(root, body.project, 'cases', { version: curVer, items, meta });
						version = saved.version;
					}
					sendJson(res, 200, { ok: true, state: { kind, scope, reviewer: reviewerName, approved, blocked, version } });
					return;
				}
				case 'artifact.approveBatch':
				case 'artifact.rejectBatch': {
					assertWritable(body.project);
					const kind = String(body.kind || '');
					if (!['facts', 'points', 'cases'].includes(kind)) throw new Error(`不支持批量评审的产物类型：${kind}`);
					const status = body.action === 'artifact.approveBatch' ? 'approved' : 'rejected';
					const idField = kind === 'facts' ? 'fact_id' : kind === 'points' ? 'point_id' : 'case_id';
					const release = await acquireLock(root, moduleLockKey(body.project));
					try {
						const doc = await loadArtifact(root, body.project, kind);
						const requestedIds = body.scope === 'all_pending'
							? doc.items.filter((entry) => entry.review_status !== status).map((entry) => entry[idField]).filter(Boolean)
							: (Array.isArray(body.ids) ? [...new Set(body.ids.map((v) => String(v || '')).filter(Boolean))] : []);
						const approved = [];
						const blocked = [];
						if (requestedIds.length) {
							const itemMap = new Map(doc.items.map((entry) => [entry[idField], entry]));
							const needCaseCtx = kind === 'cases' && status === 'approved';
							const points = needCaseCtx ? await loadArtifact(root, body.project, 'points') : null;
							const facts = needCaseCtx ? await loadArtifact(root, body.project, 'facts') : null;
							const reviews = needCaseCtx ? loadReviews(root, body.project) : null;
							const factIds = facts ? new Set(facts.items.map((entry) => entry.fact_id)) : null;
							const pointById = points ? new Map(points.items.map((entry) => [entry.point_id, entry])) : null;
							const reviewKindByCase = reviews ? new Map(reviews.items.map((entry) => [entry.case_id, entry.review_kind])) : null;
							const batchQuality = needCaseCtx ? evaluateCaseQuality(doc.items, {
								allCases: doc.items,
								points: points.items,
								pointById,
								factIds,
								reviews,
								casesDoc: doc,
								...loadProtocolContext(body.project)
							}) : null;
							const qualityByIdx = new Map(doc.items.map((entry, idx) => [entry, batchQuality?.results[idx]]));
							for (const id of requestedIds) {
								const target = itemMap.get(id);
								if (!target) {
									blocked.push({ id, error: `条目不存在：${id}`, reasons: [`条目不存在：${id}`] });
									continue;
								}
								if (kind === 'points' && status === 'approved' && target.classification && target.classification !== 'required') {
									const reason = `${target.classification} · ${target.rule_reason || '来源未确认为可运行分支'}`;
									blocked.push({ id, error: `测试点不能批准：${reason}`, reasons: [reason] });
									continue;
								}
								if (needCaseCtx) {
									const qRes = qualityByIdx.get(target);
									const gate = qRes.gate;
									const reasons = [...gate.reasons];
									if (batchQuality.systemDefects.length) reasons.push(...batchQuality.systemDefects.map((d) => d.message));
									if (qRes.allDeferred) reasons.push('全延期草稿不能正式批准');
									if (qRes.hasHumanReview) reasons.push('存在定位疑义，须先完成人工复核');
									if (!qRes.approvalEligible || reasons.length) {
										const uniqueReasons = [...new Set(reasons)];
										blocked.push({ id, error: '用例不能批准：' + uniqueReasons.join('；'), reasons: uniqueReasons });
										continue;
									}
									target.review_digest = gate.case_digest;
									target.review_kind = reviewKindByCase.get(id) || 'content';
								}
								markReview(doc, id, status, kind);
								approved.push(id);
							}
						}
						let version = doc.version;
						if (approved.length > 0) {
							const { items, version: curVer, updatedAt, digest, ...meta } = doc;
							const saved = await saveArtifact(root, body.project, kind, { version: curVer, items, meta });
							version = saved.version;
						}
						sendJson(res, 200, {
							ok: true,
							state: {
								approved: status === 'approved' ? approved : [],
								rejected: status === 'rejected' ? approved : [],
								blocked,
								version
							}
						});
					} finally {
						await release();
					}
					return;
				}
				case 'artifact.regenerate': {
					assertWritable(body.project);
					const model = await resolveModel(ctx, config);
					const projectInfo = await findProject(config, body.project);
					const kind = String(body.kind || '');
					const id = String(body.id || '');
					const doc = await loadArtifact(root, body.project, kind);
					const idField = kind === 'facts' ? 'fact_id' : kind === 'points' ? 'point_id' : 'case_id';
					const index = doc.items.findIndex((entry) => entry[idField] === id);
					if (index < 0) throw new Error(`条目不存在：${id}`);
					const current = doc.items[index];
					const frozen = doc.source_ecsm_digest ? await requireFrozenModel(body.project) : null;
					if (frozen && frozen.digest !== doc.source_ecsm_digest) throw new Error('条目依据旧版模型，请先更新测试点和用例');
					let patch = null;
					let updateFigures;
					if (kind === 'facts') {
						const rawEvidence = await loadEvidenceAll(config, body.project, root);
						const prdText = (rawEvidence.items || []).filter((item) => item.kind !== 'design').map((item) => item.text || '').join('\n');
						const designMeta = { uiIndex: loadUiIndex(root, body.project), prdText, aliases: configTerms('aliases') };
						const evidence = semanticEvidenceDocument(rawEvidence, designMeta);
						const selected = evidence.items.filter((item) => (current.evidence_refs || []).includes(item.id));
						const raw = await collect(model, factPrompt(selected.length ? selected : evidence.items.slice(0, 3), projectInfo.name, { designMeta }));
						const candidate = parseJson(raw)?.facts?.[0];
						if (candidate) patch = { statement: candidate.statement, type: candidate.type, evidence_refs: candidate.evidence_refs };
					} else if (kind === 'points') {
						if (current.contract_refs?.length) throw new Error('请先修改需求合同，再从合同生成测试点');
						const facts = frozen?.inputs.facts || await loadArtifact(root, body.project, 'facts');
						const featureDoc = frozen?.inputs.features || await loadArtifact(root, body.project, 'features');
						const pointBindings = frozen?.inputs.bindings || loadBindings(root, body.project);
						const pointSigIdx = buildSignalIndex(projectInfo.dir, { enabledSources: enabledProtocolSources() }).index;
						const resolvedCoverageMode = coverageMode();
						const resolvedIncludeSingleEntries = includeSingleEntries() || resolvedCoverageMode === 'exhaustive';
						const standardSpecText = await loadStandardSpecText(projectInfo.dir);
						const closedLoopPlan = buildClosedLoopCoveragePlan(facts.items, featureDoc.items, pointBindings.items, pointSigIdx, {
							dut: dutNode(),
							includeSingleEntries: resolvedIncludeSingleEntries
						});
						const matchedCell = current.closed_loop_cell
							? (closedLoopPlan.cells.find((c) => c.cell_id === current.closed_loop_cell.cell_id) || current.closed_loop_cell)
							: null;
						const refs = [...new Set([...(current.fact_refs || []), ...(matchedCell?.required_fact_refs || [])])];
						const selected = facts.items.filter((item) => refs.includes(item.fact_id));
						const selectedFacts = selected.length ? selected : facts.items.slice(0, 10);
						const machines = (frozen?.inputs.states || loadStates(root, body.project)).items.filter((entry) => entry.feature_id === current.feature_id);
						const raw = await collect(model, pointPrompt(selectedFacts, projectInfo.name, machines, {
							closedLoopCells: matchedCell && matchedCell.instruction ? [matchedCell] : [],
							coverageMode: resolvedCoverageMode,
							exhaustiveHints: resolvedCoverageMode === 'exhaustive'
								? buildExhaustiveExpansionHints(selectedFacts, pointSigIdx, pointBindings.items)
								: [],
							standardSpec: standardSpecText
						}));
						const candidate = parseJson(raw)?.points?.[0];
						if (candidate) {
							const allowed = new Set((selected.length ? selected : facts.items.slice(0, 10)).map((fact) => fact.fact_id));
							const factRefs = [...new Set([
								...(Array.isArray(candidate.fact_refs) ? candidate.fact_refs.filter((ref) => allowed.has(ref)) : []),
								...((matchedCell?.required_fact_refs || []).filter((ref) => allowed.has(ref)))
							])];
							if (!factRefs.length) throw new Error('重生成的测试点缺少可追溯的事实编号');
							patch = {
								requirement: candidate.requirement,
								condition: candidate.condition,
								action: candidate.action,
								expected: candidate.expected,
								type: candidate.type,
								priority: candidate.priority,
								fact_refs: factRefs,
								...(current.closed_loop_cell ? { closed_loop_cell: current.closed_loop_cell } : {})
							};
						}
					} else {
						const points = await loadArtifact(root, body.project, 'points');
						const point = points.items.find((item) => item.point_id === current.point_id);
						if (!point || frozen && doc.source_points_digest !== digestOf(points.items)) throw new Error('来源测试点已变化，请重新生成用例');
						const facts = frozen?.inputs.facts || await loadArtifact(root, body.project, 'facts');
						const featureDoc = frozen?.inputs.features || await loadArtifact(root, body.project, 'features');
						const bindings = frozen?.inputs.bindings || loadBindings(root, body.project);
						const regenSigBundle = buildSignalIndex(projectInfo.dir, { enabledSources: enabledProtocolSources() });
						const { index: regenSigIdx } = regenSigBundle;
						const feedbackAttribution = resolvePointFeedbackAttribution(point, {
							facts: facts.items,
							features: featureDoc.items,
							bindings: bindings.items,
							signalIndex: regenSigIdx,
							dut: dutNode(),
							surface: defaultSurface()
						});
						const visuals = await moduleCaseVisuals(projectInfo, body.project, bindings);
						const manual = (current.image_refs || []).filter((figure) => figure.manual);
						const figures = [...manual, ...await visuals.forPoint(point).catch(() => [])];
						const raw = await collectCase(model, body.project,
							casePrompt(point ? [point] : [], projectInfo.name, { [point?.point_id]: { figures, feedbackAttribution } }),
							{ [point?.point_id]: figures });
						const candidate = parseJson(raw)?.cases?.[0];
						if (candidate) {
							patch = { title: candidate.title, type: candidate.type, priority: candidate.priority, precondition: candidate.precondition, steps: candidate.steps, expected: candidate.expected, signals: candidate.signals, basis: candidate.basis };
							updateFigures = async (item) => {
								item.controls = [];
								normalizeCaseStructure(item);
								structureCase(item);
								enrichPrepareFeedbackReadback(item, point, feedbackAttribution, defaultSurface(), bindings);
								decorateCases([item], bindings, regenSigBundle);
								// 人工图优先按稳定步骤 ID 保留；旧图没有 ID 时才比对步骤文本。
								const retained = manual.filter((figure) => figure.step_id
									? item.step_items.some((step) => step.id === figure.step_id)
									: !figure.step || current.steps[figure.step - 1] === item.steps[figure.step - 1]);
								item.image_refs = [...retained, ...await visuals.forPoint(point, item.steps, item.expected).catch(() => [])];
							};
						}
					}
					if (!patch) throw new Error('模型没有返回可用内容');
					const item = applyPatch(doc, id, patch, kind);
					if (updateFigures) await updateFigures(item);
					const { items, version, updatedAt, digest, ...meta } = doc;
					
					await saveArtifact(root, body.project, kind, { version, items, meta });
					sendJson(res, 200, { ok: true, state: { item } });
					return;
				}
				case 'coverage.diff': {
					const [facts, points, cases] = await Promise.all([
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'cases')
					]);
					sendJson(res, 200, { ok: true, state: coverage(facts, points, cases) });
					return;
				}
				case 'history.build': {
					const stats = buildHistory(root, body.legacyRoot);
					sendJson(res, 200, { ok: true, state: stats });
					return;
				}
				case 'history.search': {
					sendJson(res, 200, { ok: true, state: searchHistory(root, String(body.query || ''), body.limit) });
					return;
				}
				case 'history.load': {
					const document = loadHistory(root);
					sendJson(res, 200, { ok: true, state: { count: document.count, builtAt: document.builtAt } });
					return;
				}
				case 'questions.list': {
					const modId = currentModule();
					const { document, legacy } = await loadQuestionView(body.project, modId);
					const scope = typeof body.scope === 'string' && body.scope !== '' ? body.scope : '';
					const items = scope === '' ? document.items : document.items.filter((item) => (item.scope || 'design') === scope);
					sendJson(res, 200, { ok: true, state: { document: { ...document, items }, legacy, open: items.filter((item) => item.status === 'open').length } });
					return;
				}
				case 'questions.build': {
					assertWritable(body.project);
					const document = await refreshQuestions(body.project, currentModule());
					sendJson(res, 200, { ok: true, state: { document, open: document.items.filter((item) => item.status === 'open').length } });
					return;
				}
				case 'questions.dismiss': {
					assertWritable(body.project);
					const modId = currentModule();
					const { document } = await loadQuestionView(body.project, modId);
					const ids = body.all === true
						? document.items.filter((item) => item.status === 'open').map((item) => item.id)
						: Array.isArray(body.ids) ? body.ids : [body.id];
					const changed = [];
					for (const id of ids) {
						const item = document.items.find((entry) => entry.id === id);
						if (!item || item.status !== 'open') continue;
						item.status = 'dismissed';
						item.dismissedAt = new Date().toISOString();
						changed.push(item);
					}
					if (changed.length) persistQuestionChanges(body.project, modId, changed);
					sendJson(res, 200, { ok: true, state: { dismissed: changed.length } });
					return;
				}
				case 'questions.answer': {
					const modId = currentModule();
					const { document } = await loadQuestionView(body.project, modId);
					const item = document.items.find((entry) => entry.id === body.id);
					if (!item) throw new Error('问题不存在');
					const answer = String(body.answer || '').trim();
					if (!answer) throw new Error('请先填写答案');
					assertWritable(body.project);
					if (body.apply === true) {
						if (item.kind !== 'fact' || item.options?.includes(answer)) throw new Error('请输入新的事实陈述');
						const doc = await loadArtifact(root, body.project, 'facts');
						const fact = applyPatch(doc, item.ref, { statement: answer, review_status: 'approved' }, 'facts');
						const evidence = await scopedEvidence(body.project);
						const sources = (evidence?.items || []).filter((entry) => fact.evidence_refs?.includes(entry.id)
							&& (!entry.validity || entry.validity === 'active')).map(({ id, sha256 }) => ({ id, sha256 }));
						fact.human_decision = { question: item.question, answer, sources, applied_at: new Date().toISOString() };
						await saveArtifact(root, body.project, 'facts', { version: doc.version, items: doc.items });
					}
					item.status = 'answered';
					item.answer = answer;
					item.applied = body.apply === true;
					item.answeredAt = new Date().toISOString();
					persistQuestionChanges(body.project, modId, [item]);
					// A binding question doubles as the binding action when the answer names a candidate.
					if (item.kind === 'binding' && item.ref && answer !== '' && answer !== '跳过') {
						const bindings = loadBindings(root, body.project);
						const binding = bindings.items.find((entry) => entry.binding_id === item.ref);
						// 选项可能带页面注释（名称（页面 · 画板）），两种写法都认。
						const labelOf = (candidate) => {
							const where = [candidate.page, candidate.board].filter(Boolean).join(' · ');
							return where ? `${candidate.name || candidate.node_id}（${where}）` : (candidate.name || candidate.node_id);
						};
						const index = (binding?.candidates || []).findIndex((candidate) => (candidate.name || candidate.node_id) === answer || labelOf(candidate) === answer);
						if (index >= 0) confirmBinding(root, body.project, item.ref, index);
					}
					sendJson(res, 200, { ok: true, state: { id: item.id, status: item.status } });
					return;
				}
				case 'gate.answer': {
					const gateId = String(body.gate_id || '');
					const resolver = pendingGates.get(gateId);
					if (!resolver) throw new Error('该问题已失效或已回答');
					resolver(String(body.answer || ''));
					sendJson(res, 200, { ok: true, state: { gateId, answered: true } });
					return;
				}
				case 'issues.list': {
					const [cases, points, facts, states, bindings, review] = await Promise.all([
						loadArtifact(root, body.project, 'cases'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'facts'),
						Promise.resolve(loadStates(root, body.project)),
						Promise.resolve(loadBindings(root, body.project)),
						loadArtifact(root, body.project, 'review')
					]);
					const lintIssues = lint(cases.items, new Set(points.items.map((point) => point.point_id)), new Set(facts.items.map((fact) => fact.fact_id)))
						.map((issue) => {
							const index = Number(issue.at?.match(/\[(\d+)\]/)?.[1]);
							return { source: 'lint', severity: issue.severity || 'error', code: issue.code, message: issue.message, ref: cases.items[index]?.case_id || issue.at };
						});
					const stateIssues = states.items.flatMap((machine) => (machine.issues || []).map((issue) => ({
						source: 'state', severity: issue.code === 'UNBOUND_SIGNAL' ? 'warning' : 'error', code: issue.code, message: `${machine.feature_id}：${issue.message}`, ref: machine.feature_id
					})));
					const bindingIssues = bindings.items.filter((item) => item.status === 'ambiguous' || item.status === 'unmatched')
						.map((item) => ({ source: 'binding', severity: 'warning', code: item.status.toUpperCase(), message: `${item.kind === 'control' ? '控件' : '信号'}未确定：${item.subject.name}`, ref: item.binding_id }));
					// Old reviews with findings but no source digest need to be checked again.
					const casesDigest = reviewBasis(review, cases);
					const reviewStale = Boolean(cases.items.length > 0 && (review.cases_digest || review.items.length) && review.cases_digest !== casesDigest);
					const reviewIssues = (review.items || []).map((finding) => ({
						source: 'review', severity: 'warning', code: finding.code || 'REVIEW', message: `${finding.case_id || ''} ${finding.message || ''}`.trim(), ref: finding.case_id || ''
					}));
					// 界面类判据没有设计稿依据时，文案是模型推测的：按模块报一次，别按用例刷屏。
					const boundControls = bindings.items.some((item) => item.kind === 'control' && item.status === 'bound');
					const uiCases = cases.items.filter((item) => !boundControls
						&& (item.expected_items || []).some((entry) => /^ui/i.test(String(entry.kind || ''))));
					const granularityIssues = uiCases.length ? [{
						source: 'coverage', severity: 'warning', code: 'UI_WITHOUT_DESIGN',
						message: `${uiCases.length} 条用例含界面类判据，但本模块没有已绑定的设计稿控件，界面文案未经核对`, ref: ''
					}] : [];
					const familyIssues = familyCoverage(points.items)						.filter((family) => !family.ok)
						.map((family) => ({
							source: 'coverage',
							severity: 'warning',
							code: 'MISSING_FAMILY',
							message: `场景族「${family.family}」没有任何测试点`,
							ref: family.family
						}));
					// Collapse repeated warnings (one per case) into one entry with a count, otherwise
					// a handful of unbound controls bury everything else.
					const collapsed = new Map();
					for (const issue of [...lintIssues, ...stateIssues, ...bindingIssues, ...reviewIssues, ...granularityIssues, ...familyIssues]) {
						const key = `${issue.source}|${issue.code}|${issue.message}`;
						const existing = collapsed.get(key);
						if (existing) {
							existing.count = (existing.count || 1) + 1;
							existing.refs = [...(existing.refs || [existing.ref]).filter(Boolean), issue.ref].slice(0, 5);
							continue;
						}
						collapsed.set(key, { ...issue, count: 1 });
					}
					const issues = [...collapsed.values()];
					sendJson(res, 200, {
						ok: true,
						state: {
							total: issues.length,
							bySeverity: {
								error: issues.filter((issue) => issue.severity === 'error').length,
								warning: issues.filter((issue) => issue.severity === 'warning').length
							},
							bySource: {
								lint: new Set(lintIssues.map((issue) => `${issue.code}|${issue.message}`)).size,
								state: stateIssues.length,
								binding: bindingIssues.length,
								review: reviewIssues.length,
								coverage: familyIssues.length
							},
							reviewStale,
							documents: {
								cases: digestOf(cases.items),
								reviewBasis: review.cases_digest || null
							},
							issues: issues.slice(0, 200)
						}
					});
					return;
				}
				case 'points.dedupe': {
					const points = await loadArtifact(root, body.project, 'points');
					const seen = new Set();
					const kept = [];
					for (const point of points.items) {
						const key = `${point.condition}|${point.action}|${point.expected}`.replace(/[\s，。；：、,.!?！？;:()（）【】\[\]"'“”]/g, '').slice(0, 240);
						if (seen.has(key)) continue;
						seen.add(key);
						kept.push(point);
					}
					const removed = points.items.length - kept.length;
					const saved = await saveArtifact(root, body.project, 'points', { version: points.version, items: kept });
					sendJson(res, 200, { ok: true, state: { before: points.items.length, after: kept.length, removed, version: saved.version } });
					return;
				}
				case 'integrity.stamp': {
					// Adopt the current state as the baseline for documents written before
					// digests existed; afterwards any regeneration is detectable.
					const [facts, features, points, cases] = await Promise.all([
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'cases')
					]);
					await saveArtifact(root, body.project, 'points', { version: points.version, items: points.items, meta: { source_facts_digest: digestOf(facts.items) } });
					await saveArtifact(root, body.project, 'cases', { version: cases.version, items: cases.items, meta: { source_points_digest: digestOf(points.items) } });
					const bindings = loadBindings(root, body.project);
					saveBindings(root, body.project, bindings.items, { source_facts_digest: digestOf(facts.items) });
					const currentStates = loadStates(root, body.project);
					saveStates(root, body.project, currentStates.items, { source_features_digest: digestOf(features.items) }, { expectedVersion: currentStates.version });
					sendJson(res, 200, { ok: true, state: { stamped: true } });
					return;
				}
				case 'agents.run': {
					const model = await resolveModel(ctx, config);
					const kind = String(body.kind || 'cases');
					const limit = Math.min(20, Number(body.limit) || 8);
					const evidence = await loadEvidenceAll(config, body.project, root);
					const evidenceIds = new Set((evidence?.items || []).map((item) => item.id));
					const read = (id, options) => readEvidence(config, body.project, root, String(id), options);
					const search = (query, options) => searchEvidence(config, body.project, root, String(query), options);
					void read;
					void search;
					const toolCalls = [];
					const onEvent = (event) => {
						if (event.type === 'tool') {
							toolCalls.push({ tool: event.tool, args: event.args });
							record?.('tool', event.tool);
						}
					};
					let result;
					if (kind === 'facts') {
						const facts = await loadArtifact(root, body.project, 'facts');
						const usable = facts.items.filter((fact) => (fact.evidence_refs || []).some((ref) => evidenceIds.has(ref)));
						result = await checkFacts({ model, facts: usable, readEvidence: read, limit, onEvent });
					} else {
						const cases = await loadArtifact(root, body.project, 'cases');
						result = await checkCases({ model, cases: cases.items, searchEvidence: search, readEvidence: read, limit, onEvent });
					}
					// Deterministic guard: a finding without a verbatim quote from the cited
					// evidence is dropped, because the model does misattribute signals.
					const evidenceText = new Map((evidence?.items || []).map((item) => [item.id, item.text.replace(/\s+/g, '')]));
					const validated = [];
					let dropped = 0;
					for (const finding of result.findings) {
						const refs = Array.isArray(finding.evidence_refs) ? finding.evidence_refs : [];
						const quote = String(finding.quote || '').replace(/\s+/g, '');
						const hit = quote.length >= 10 && refs.some((ref) => (evidenceText.get(ref) || '').includes(quote));
						if (hit) validated.push(finding);
						else dropped += 1;
					}
					result.findings = validated;
					result.dropped = dropped;
					const file = path.join(root, 'artifacts', body.project, 'agents.json');
					await fs.mkdir(path.dirname(file), { recursive: true });
					await fs.writeFile(file, JSON.stringify({ kind, at: new Date().toISOString(), ...result }, null, 1), 'utf8');
					sendJson(res, 200, { ok: true, state: { kind, checked: result.checked, findings: result.findings, dropped: result.dropped, toolCalls } });
					return;
				}
				case 'agents.list': {
					// Deterministic guard: a finding without a verbatim quote from the cited
					// evidence is dropped, because the model does misattribute signals.
					const evidenceText = new Map((evidence?.items || []).map((item) => [item.id, item.text.replace(/\s+/g, '')]));
					const validated = [];
					let dropped = 0;
					for (const finding of result.findings) {
						const refs = Array.isArray(finding.evidence_refs) ? finding.evidence_refs : [];
						const quote = String(finding.quote || '').replace(/\s+/g, '');
						const hit = quote.length >= 10 && refs.some((ref) => (evidenceText.get(ref) || '').includes(quote));
						if (hit) validated.push(finding);
						else dropped += 1;
					}
					result.findings = validated;
					result.dropped = dropped;
					const file = path.join(root, 'artifacts', body.project, 'agents.json');
					let document = null;
					try {
						document = JSON.parse(await fs.readFile(file, 'utf8'));
					} catch {
						document = null;
					}
					sendJson(res, 200, { ok: true, state: { document } });
					return;
				}
				case 'project.create': {
					const name = String(body.name || '').trim();
					if (name === '') throw new Error('项目名不能为空');
					const id = `P-${crypto.createHash('sha1').update(`${name}${Date.now()}`).digest('hex').slice(0, 10)}`;
					const dir = path.join(root, 'projects', id);
					for (const bucket of ['prd', 'signals', 'design', 'other']) {
						await fs.mkdir(path.join(dir, bucket), { recursive: true });
					}
					const moduleName = String(body.module || '默认模块').trim() || '默认模块';
					const meta = {
						id,
						name,
						modules: [{ id: 'M-main', name: moduleName, keywords: [moduleName], created_at: new Date().toISOString() }],
						created_at: new Date().toISOString()
					};
					if (body.quality && typeof body.quality === 'object') {
						const quality = body.quality;
						meta.quality = {
							capabilities: Array.isArray(quality.capabilities) ? quality.capabilities : ['text'],
							surfaces: Array.isArray(quality.surfaces) ? quality.surfaces : [],
							default_surface: String(quality.default_surface || ''),
							coverage_mode: quality.coverage_mode === 'exhaustive' ? 'exhaustive' : 'standard',
							include_single_entries: quality.include_single_entries === true,
							sources: quality.sources && typeof quality.sources === 'object' ? quality.sources : {}
						};
					}
					await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(meta, null, 2), 'utf8');
					await fs.mkdir(path.join(root, 'artifacts', id, 'M-main'), { recursive: true });
					sendJson(res, 200, { ok: true, state: { project: meta } });
					return;
				}
				case 'project.update': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					if (info.readonly) throw new Error('只读项目不能修改');
					const projectFile = path.join(info.dir, 'project.json');
					const meta = JSON.parse(await fs.readFile(projectFile, 'utf8'));
					if (typeof body.name === 'string') {
						const name = body.name.trim();
						if (name === '') throw new Error('项目名不能为空');
						meta.name = name;
					}
					if (body.quality !== undefined) {
						const quality = body.quality && typeof body.quality === 'object' ? body.quality : {};
						if (quality.capabilities !== undefined && !Array.isArray(quality.capabilities)) throw new Error('capabilities 必须是数组');
						if (quality.surfaces !== undefined && !Array.isArray(quality.surfaces)) throw new Error('surfaces 必须是数组');
						if (quality.sources !== undefined && (typeof quality.sources !== 'object' || Array.isArray(quality.sources))) throw new Error('sources 必须是对象');
						if (quality.coverage_mode !== undefined && quality.coverage_mode !== '' && quality.coverage_mode !== 'standard' && quality.coverage_mode !== 'exhaustive') {
							throw new Error('coverage_mode 必须是 standard 或 exhaustive');
						}
						if (quality.include_single_entries !== undefined && typeof quality.include_single_entries !== 'boolean') {
							throw new Error('include_single_entries 必须是布尔值');
						}
						const validTemplates = [...Object.keys(EXPORT_TEMPLATES), 'custom'];
						if (quality.export_template !== undefined && quality.export_template !== '' && !validTemplates.includes(quality.export_template)) {
							throw new Error(`export_template 必须是 ${validTemplates.join(' / ')}`);
						}
						if (quality.export_columns !== undefined && !Array.isArray(quality.export_columns)) {
							throw new Error('export_columns 必须是数组');
						}
						const projectRoot = path.resolve(info.dir);
						for (const relative of Object.values(quality.sources || {})) {
							if (typeof relative !== 'string' || relative.trim() === '') continue;
							const resolved = path.resolve(projectRoot, relative.trim());
							if (!resolved.startsWith(projectRoot + path.sep)) throw new Error(`来源文件路径越界：${relative}`);
							if (!fsSync.existsSync(resolved)) throw new Error(`来源文件不存在：${relative}`);
						}
						if (quality.default_surface && Array.isArray(quality.surfaces) && quality.surfaces.length && !quality.surfaces.includes(quality.default_surface)) {
							throw new Error('默认界面必须在界面词表中');
						}
						meta.quality = quality;
					}
					await fs.writeFile(projectFile, JSON.stringify(meta, null, 2), 'utf8');
					sendJson(res, 200, { ok: true, state: { project: meta } });
					return;
				}
				case 'project.diagnose': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const quality = info.quality || null;
					const issues = [];
					if (!quality) issues.push({ code: 'QUALITY_MISSING', message: '缺少项目质量声明：类型、来源文件与界面词表未配置' });
					else {
						if (!Array.isArray(quality.capabilities) || quality.capabilities.length === 0) issues.push({ code: 'CAPABILITIES_MISSING', message: '未声明项目能力（至少 text）' });
						if (!Array.isArray(quality.surfaces) || quality.surfaces.length === 0) issues.push({ code: 'SURFACES_MISSING', message: '未声明界面词表，用例步骤可能无法定位页面' });
						if ((quality.capabilities || []).includes('text') && !String(quality.sources?.prd || '').trim()) issues.push({ code: 'PRD_SOURCE_MISSING', message: '未配置 PRD 来源文件' });
						if ((quality.capabilities || []).includes('protocol') && !String(quality.sources?.dbc || '').trim()) issues.push({ code: 'DBC_SOURCE_MISSING', message: '未配置 DBC 来源文件' });
						if (quality.default_surface && Array.isArray(quality.surfaces) && quality.surfaces.length && !quality.surfaces.includes(quality.default_surface)) {
							issues.push({ code: 'DEFAULT_SURFACE_INVALID', message: '默认界面不在界面词表中' });
						}
						for (const [role, relative] of Object.entries(quality.sources || {})) {
							if (typeof relative !== 'string' || relative.trim() === '') continue;
							if (!fsSync.existsSync(path.join(info.dir, relative.trim()))) issues.push({ code: 'SOURCE_MISSING', message: `来源文件不存在：${relative}` });
						}
						if ((quality.capabilities || []).includes('protocol') && !String(quality.sources?.dbc || '').trim()) {
							issues.push({ code: 'DBC_MISSING', message: '声明了协议能力但未配置 DBC 来源' });
						}
					}
					sendJson(res, 200, { ok: true, state: { quality, issues, readonly: info.readonly } });
					return;
				}
				case 'project.suggestQuality': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const buckets = [
						['prd', /\.(md|markdown|docx?|pdf|html?)$/i],
						['signals', /\.(dbc|xlsx)$/i],
						['design', /\.(pix|png|jpe?g|webp)$/i]
					];
					const found = {};
					for (const [bucket, pattern] of buckets) {
						const entries = await fs.readdir(path.join(info.dir, bucket)).catch(() => []);
						const name = entries.find((entry) => !entry.startsWith('.') && pattern.test(entry));
						if (name) found[bucket] = `${bucket}/${name}`;
					}
					const base = info.quality || {};
					const capabilities = new Set(base.capabilities || ['text']);
					capabilities.add('text');
					if (found.signals) capabilities.add('protocol');
					if (found.design) capabilities.add('design');
					const sources = { ...(base.sources || {}) };
					if (found.prd) sources.prd = found.prd;
					if (found.signals) sources.dbc = found.signals;
					if (found.design) sources.design = found.design;
					const surfaces = Array.isArray(base.surfaces) && base.surfaces.length ? [...base.surfaces] : ['页面'];
					sendJson(res, 200, { ok: true, state: {
						capabilities: [...capabilities], sources, surfaces,
						default_surface: base.default_surface && surfaces.includes(base.default_surface) ? base.default_surface : surfaces[0],
						found
					} });
					return;
				}
				case 'project.autoConfig': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					if (info.readonly) return sendJson(res, 200, { ok: true, state: { updated: false, reason: '只读项目' } });
					const moduleId = resolveModule(info, body.module);
					const suggestion = await suggestModuleQuality(info.id, moduleId);
					if (suggestion.updated) {
						const file = path.join(info.dir, 'project.json');
						const doc = JSON.parse(await fs.readFile(file, 'utf8'));
						doc.quality = suggestion.quality;
						await fs.writeFile(file, JSON.stringify(doc, null, 2), 'utf8');
					}
					sendJson(res, 200, { ok: true, state: {
						updated: suggestion.updated, quality: suggestion.quality, module: moduleId,
						candidates: suggestion.candidates, missing: suggestion.missing,
						invalid_overrides: suggestion.invalidOverrides, sibling: suggestion.sibling,
						rows: suggestion.resolved.rows, counts: suggestion.resolved.counts
					} });
					return;
				}
				case 'project.delete': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					if (info.readonly) throw new Error('只读项目不能删除');
					const projectId = info.id;
					const tagDoc = await readAssetTags();
					if (tagDoc.projects?.[projectId]) { delete tagDoc.projects[projectId]; await writeAssetTags(tagDoc); }
					await fs.rm(info.dir, { recursive: true, force: true });
					await fs.rm(path.join(root, 'artifacts', projectId), { recursive: true, force: true });
					await fs.rm(path.join(root, 'evidence', projectId), { recursive: true, force: true });
					await fs.rm(path.join(root, 'locks', `${projectId}.lock`), { force: true });
					const exportDir = path.join(root, 'exports');
					const entries = await fs.readdir(exportDir).catch(() => []);
					for (const entry of entries) {
						if (!entry.startsWith(projectId + '-') && !entry.startsWith(projectId + '_')) continue;
						await fs.rm(path.join(exportDir, entry), { recursive: true, force: true });
					}
					sendJson(res, 200, { ok: true, state: { deleted: projectId } });
					return;
				}
				case 'evidence.module': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const evidence = await loadEvidenceAll(config, body.project, root);
					const moduleMeta = (info.modules || []).find((item) => item.id === resolveModule(info, body.module)) || {};
					const keywords = (moduleMeta.keywords || []).filter(Boolean);
					const all = evidence?.items || [];
					const matched = keywords.length === 0 ? all : all.filter((item) => keywords.some((word) => String(item.text).includes(word) || String(item.location).includes(word)));
					const use = matched.length >= 5 ? matched : all;
					sendJson(res, 200, {
						ok: true,
						state: {
							module: moduleMeta.name || '',
							keywords,
							total: all.length,
							matched: matched.length,
							fallback: matched.length < 5,
							items: use.slice(0, 30).map((item) => ({ id: item.id, location: item.location, source: item.source, excerpt: String(item.text).slice(0, 90) }))
						}
					});
					return;
				}
				case 'module.list': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const modules = (info.modules || []).map((item) => {
						const dir = path.join(root, 'artifacts', body.project, item.id);
						const stat = fsSync.existsSync(dir) ? fsSync.statSync(dir) : null;
						return { ...item, dir, hasArtifacts: Boolean(stat) };
					});
					sendJson(res, 200, { ok: true, state: { modules, current: resolveModule(info, body.module) } });
					return;
				}
				case 'module.create': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const name = String(body.name || '').trim();
					if (name === '') throw new Error('模块名不能为空');
					const meta = JSON.parse(await fs.readFile(path.join(info.dir, 'project.json'), 'utf8'));
					meta.modules = Array.isArray(meta.modules) ? meta.modules : [];
					if (meta.modules.some((item) => item.name === name)) throw new Error('模块已存在');
					const id = `M-${crypto.createHash('sha1').update(name).digest('hex').slice(0, 6)}`;
					const module = {
						id,
						name,
						keywords: Array.isArray(body.keywords) && body.keywords.length > 0 ? body.keywords : [name],
						created_at: new Date().toISOString()
					};
					meta.modules.push(module);
					await fs.writeFile(path.join(info.dir, 'project.json'), JSON.stringify(meta, null, 2), 'utf8');
					await fs.mkdir(path.join(root, 'artifacts', body.project, id), { recursive: true });
					sendJson(res, 200, { ok: true, state: { module, modules: meta.modules } });
					return;
				}
				case 'module.update': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const meta = JSON.parse(await fs.readFile(path.join(info.dir, 'project.json'), 'utf8'));
					const module = (meta.modules || []).find((item) => item.id === body.id);
					if (!module) throw new Error('模块不存在');
					if (typeof body.name === 'string' && body.name.trim() !== '') module.name = body.name.trim();
					if (Array.isArray(body.keywords)) module.keywords = body.keywords.filter((word) => typeof word === 'string' && word.trim() !== '');
					await fs.writeFile(path.join(info.dir, 'project.json'), JSON.stringify(meta, null, 2), 'utf8');
					sendJson(res, 200, { ok: true, state: { module } });
					return;
				}
				case 'module.delete': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const meta = JSON.parse(await fs.readFile(path.join(info.dir, 'project.json'), 'utf8'));
					const modules = Array.isArray(meta.modules) ? meta.modules : [];
					if (modules.length <= 1) throw new Error('至少要保留一个模块');
					const target = modules.find((item) => item.id === body.id);
					if (!target) throw new Error('模块不存在');
					meta.modules = modules.filter((item) => item.id !== body.id);
					await fs.writeFile(path.join(info.dir, 'project.json'), JSON.stringify(meta, null, 2), 'utf8');
					const tagDoc = await readAssetTags();
					if (tagDoc.projects?.[body.project]) {
						for (const entry of Object.values(tagDoc.projects[body.project])) {
							entry.tags = (entry.tags || []).filter((tag) => tag !== body.id);
						}
						await writeAssetTags(tagDoc);
					}
					const trash = path.join(root, 'artifacts', body.project, '.trash', `${body.id}-${Date.now()}`);
					await fs.mkdir(path.dirname(trash), { recursive: true });
					await fs.rename(path.join(root, 'artifacts', body.project, target.id), trash).catch(() => {});
					sendJson(res, 200, { ok: true, state: { removed: target, modules: meta.modules, trash } });
					return;
				}
				case 'assets.library': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const rootDir = path.join(info.dir, 'design', 'library');
					const dirs = await fs.readdir(rootDir).catch(() => []);
					const libraries = [];
					for (const dir of dirs) {
						const indexFile = path.join(rootDir, dir, 'index.json');
						let index;
						try {
							index = JSON.parse(await fs.readFile(indexFile, 'utf8'));
						} catch {
							continue;
						}
						const components = Object.entries(index.components || {}).map(([nodeId, entry]) => ({
							nodeId,
							name: entry.name,
							page: entry.page || '',
							file: entry.file,
							width: Math.round(entry.width || 0),
							height: Math.round(entry.height || 0),
							bytes: entry.bytes || 0
						}));
						const pages = [...new Set(components.map((item) => item.page))].map((page) => ({
							name: page,
							count: components.filter((item) => item.page === page).length
						}));
						libraries.push({ fileKey: index.fileKey || dir, pages, components, total: components.length });
					}
					sendJson(res, 200, { ok: true, state: { libraries } });
					return;
				}
				case 'skills.list':
					sendJson(res, 200, { ok: true, state: { items: listSkills(root) } });
					return;
				case 'skills.replace':
				case 'skills.restore': {
					const upload = body.action === 'skills.replace' ? { filename: body.filename, content: body.content } : null;
					const items = updateSkill(root, body.name, upload);
					sendJson(res, 200, { ok: true, state: { items } });
					return;
				}
				case 'assets.pool.list': {
					const state = await poolAssetList();
					sendJson(res, 200, { ok: true, state });
					return;
				}
				case 'assets.compare': {
					const left = await resolveAssetRef(body.project, body.left);
					const right = await resolveAssetRef(body.project, body.right);
					const leftHash = await fileHash(left.file).catch(() => '');
					const rightHash = await fileHash(right.file).catch(() => '');
					const leftStat = await fs.stat(left.file).catch(() => null);
					const rightStat = await fs.stat(right.file).catch(() => null);
					sendJson(res, 200, { ok: true, state: {
						same: leftHash === rightHash, left: { ...left, file: undefined, hash: leftHash, bytes: leftStat?.size || 0 },
						right: { ...right, file: undefined, hash: rightHash, bytes: rightStat?.size || 0 },
						impact: await assetImpact(body.project, right.path).catch(() => null)
					} });
					return;
				}
				case 'assets.adopt': {
					assertWritable(body.project);
					const target = await resolveAssetRef(body.project, { storage: 'project', project_id: body.project, path: body.target_path || body.path });
					const source = await resolveAssetRef(body.project, body.source);
					if (!target.file || !source.file) throw new Error('目标或来源不存在');
					const release = await acquireLock(root, body.project);
					try {
						const sourceHash = await fileHash(source.file);
						if (body.source_hash && body.source_hash !== sourceHash) throw new Error('来源版本已变化，请重新选择');
						const targetHash = await fileHash(target.file).catch(() => '');
						if (sourceHash === targetHash) throw new Error('来源与目标内容相同');
						const backup = target.file + '.' + crypto.randomUUID() + '.bak';
						await fs.copyFile(target.file, backup);
						try {
							await fs.copyFile(source.file, target.file);
							const tagDoc = await readAssetTags();
							const tags = tagDoc.projects?.[body.project]?.[target.path]?.tags || [];
							await registerProjectAsset(await findProject(config, body.project), target.path, tags).catch(() => {});
							const impact = await assetImpact(body.project, target.path);
							sendJson(res, 200, { ok: true, state: { adopted: target.path, from: source.path,
								hash: sourceHash, content_version: sourceHash.slice(0, 18), tags, impact } });
						} catch (error) {
							await fs.copyFile(backup, target.file).catch(() => {});
							throw error;
						} finally { await fs.unlink(backup).catch(() => {}); }
					} finally { await release(); }
					return;
				}
				case 'assets.pool.batch': {
					assertWritable(body.project);
					const preview = await batchImportPlan(body);
					if (body.commit !== true) {
						sendJson(res, 200, { ok: true, state: { preview: true, project: preview.info.id, module: preview.moduleId, items: preview.plans } });
						return;
					}
					const release = await acquireLock(root, body.project);
					try {
						const results = [];
						for (const plan of preview.plans) {
							if (plan.action === 'error') { results.push({ ...plan, ok: false }); continue; }
							try {
								const result = await poolImport({ project: preview.info.id, module: preview.moduleId,
									storage: plan.storage, source_project: plan.source_project, path: plan.source_path,
									asset_hash: plan.hash });
								results.push({ ...plan, ok: true, target: result.path, reused: result.reused });
							} catch (error) {
								results.push({ ...plan, ok: false, reason: error.message });
							}
						}
						sendJson(res, 200, { ok: true, state: { project: preview.info.id, module: preview.moduleId,
							results, failed: results.filter((item) => !item.ok).map((item) => item.id) } });
					} finally { await release(); }
					return;
				}
				case 'assets.pool.import': {
					assertWritable(body.project);
					const release = await acquireLock(root, body.project);
					try {
						const result = await poolImport(body);
						sendJson(res, 200, { ok: true, state: result });
					} finally { await release(); }
					return;
				}
				case 'assets.tags.view': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const moduleId = body.module ? resolveModule(info, body.module) : '';
					const assets = await projectTagList(info, moduleId);
					sendJson(res, 200, { ok: true, state: { assets, modules: info.modules || [], project: info.id, module: moduleId } });
					return;
				}
				case 'assets.tags.update': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					if (info.readonly) throw new Error('只读项目不能修改标签');
					const relative = String(body.path || '');
					if (!relative || relative.includes('..')) throw new Error('非法资产路径');
					const moduleId = body.module ? resolveModule(info, body.module) : '';
					if (moduleId && !(info.modules || []).some((item) => item.id === moduleId)) throw new Error('模块不存在');
					if (relative.startsWith('design/') && moduleId) {
						const sourceId = relative.slice('design/'.length);
						if (body.add === true) {
							const src = layerSources(root, info.id).find((s) => s.store && s.id === sourceId);
							if (src) await rememberDesignSource(info, info.id, moduleId, src);
						} else {
							const designDoc = await withModule(moduleId, () => loadArtifact(root, info.id, 'design-sources'));
							const nextDesign = (designDoc.items || []).filter((item) => item.source_id !== sourceId);
							if (nextDesign.length !== (designDoc.items || []).length) {
								await withModule(moduleId, () => saveArtifact(root, info.id, 'design-sources', { ...designDoc, items: nextDesign }));
							}
							const scopeDoc = await withModule(moduleId, () => loadArtifact(root, info.id, 'source-scope'));
							const nextScope = (scopeDoc.items || []).filter((item) => item.path !== relative);
							if (nextScope.length !== (scopeDoc.items || []).length) {
								await withModule(moduleId, () => saveArtifact(root, info.id, 'source-scope', { ...scopeDoc, items: nextScope }));
							}
							const selDoc = await withModule(moduleId, () => loadArtifact(root, info.id, 'material-selection'));
							const nextSel = (selDoc.items || []).filter((item) => item.path !== relative);
							if (nextSel.length !== (selDoc.items || []).length) {
								await withModule(moduleId, () => saveArtifact(root, info.id, 'material-selection', { ...selDoc, items: nextSel }));
							}
						}
						sendJson(res, 200, { ok: true, state: { path: relative, tags: body.add === true ? [moduleId] : [] } });
						return;
					}
					const entry = await updateProjectAssetTag(info, relative, moduleId, body.add === true ? 'add' : 'remove');
					sendJson(res, 200, { ok: true, state: { path: relative, tags: entry.tags } });
					return;
				}
				case 'assets.center': {
					const info = body.project ? await findProject(config, body.project) : null;
					if (body.project && !info) throw new Error(`项目不存在：${body.project}`);
					const moduleId = info ? resolveModule(info, body.module) : '';
					const global = await globalAssets();
					const allProjects = await listProjects(config);
					const projectSummaries = [];
					const allAssets = [];
					for (const item of allProjects) {
						const tags = await syncProjectAssetTags(item).catch(() => null);
						const files = await projectAssets(item);
						projectSummaries.push({ id: item.id, name: item.name, readonly: item.readonly, count: files.length });
						for (const asset of files) {
							allAssets.push({ ...asset, project_id: item.id, project_name: item.name,
								tags: tags?.[asset.path]?.tags || [] });
						}
					}
					const project = info ? (await projectAssets(info)).map((item) => ({ ...item, editable: !info.readonly })) : [];
					const modules = info ? (info.modules || []) : [];
					const modulePrivate = info && moduleId ? (await moduleAssets(info, moduleId)).map((item) => ({ ...item, editable: !info.readonly })) : [];
					const scopeDoc = info ? await loadArtifact(root, body.project, 'source-scope') : { items: [] };
					const selected = new Set(scopeDoc.items.map((item) => item.path));
					const defaultVisible = scopeDoc.mode === 'all' ? true : scopeDoc.mode === 'selected' ? false : selected.size === 0;
					const annotated = project.map((item) => ({ ...item, visible: defaultVisible || selected.has(item.path) }));
					const effective = info ? [...global, ...annotated.filter((item) => item.visible), ...modulePrivate] : [...global];
					sendJson(res, 200, { ok: true, state: {
						scope: body.scope || 'global', project: info?.id || '', module: moduleId,
						projectName: info?.name || '', modules, projectSummaries, allAssets,
						global, project: annotated, moduleAssets: modulePrivate,
						effective, visibilityDefault: defaultVisible
					} });
					return;
				}
				case 'assets.visibility': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					if (info.readonly) throw new Error('只读项目不能修改可见性');
					const moduleId = resolveModule(info, body.module);
					const release = await acquireLock(root, body.project);
					try {
						const project = await projectAssets(info);
						const target = project.find((item) => item.path === String(body.path || ''));
						if (!target) throw new Error('项目资产不存在');
						const doc = await withModule(moduleId, () => loadArtifact(root, body.project, 'source-scope'));
						const existing = new Map((doc.items || []).map((item) => [item.path, item]));
						const current = new Set(doc.mode === 'selected' ? doc.items.map((item) => item.path) : project.map((item) => item.path));
						if (body.visible === false) current.delete(target.path);
						else current.add(target.path);
						const items = project.filter((item) => current.has(item.path)).map((item) => {
							const prior = existing.get(item.path);
							return { ...(prior || {}), path: item.path, role: prior?.role || DEFAULT_USAGE(item.path, item.kind) };
						});
						const mode = current.size === project.length ? 'all' : 'selected';
						const state = await withModule(moduleId, () => saveArtifact(root, body.project, 'source-scope', { ...doc, meta: { ...(doc.meta || {}), mode }, items }));
						sendJson(res, 200, { ok: true, state });
					} finally { await release(); }
					return;
				}
				case 'assets.trash': {
					// 冻结保护的是模块审批产物快照；资产库项目级/全局文档移入可恢复的回收站不受模块冻结阻拦（只读项目仍由 info.readonly 拦截）。
					if (body.scope === 'module') assertWritable(body.project);
					const scope = String(body.scope || 'project');
					const relative = String(body.path || '');
					if (!relative || relative.includes('..')) throw new Error('非法路径');
					let info = null;
					let moduleId = '';
					if (scope !== 'global' && scope !== 'inbox') {
						info = await findProject(config, body.project);
						if (!info) throw new Error(`项目不存在：${body.project}`);
						if (info.readonly) throw new Error('只读项目不能删除资产');
						moduleId = scope === 'module' ? resolveModule(info, body.module) : '';
					}
					const base = assetBase(scope, info, moduleId);
					const file = path.join(base, relative);
					if (!fsSync.existsSync(file)) throw new Error('资产不存在');
					const trashRoot = assetTrashRoot(scope, info, moduleId);
					const stamp = new Date().toISOString().replace(/[:.]/g, '-');
					const trash = path.join(trashRoot, stamp, relative);
					await fs.mkdir(path.dirname(trash), { recursive: true });
					await fs.rename(file, trash);
					if (scope === 'project' && info) {
						const doc = await readAssetTags();
						const entry = doc.projects?.[info.id]?.[relative] || null;
						const metaRoot = path.join(trashRoot, '.meta');
						const relTrash = toPosix(path.relative(trashRoot, trash));
						const metaFile = path.join(metaRoot, relTrash + '.json');
						await fs.mkdir(path.dirname(metaFile), { recursive: true });
						await fs.writeFile(metaFile, JSON.stringify({ original: relative, entry }, null, 1), 'utf8');
						if (doc.projects?.[info.id]) { delete doc.projects[info.id][relative]; await writeAssetTags(doc); }
					}
					sendJson(res, 200, { ok: true, state: { removed: relative, trash: toPosix(path.relative(trashRoot, trash)), scope } });
					return;
				}
				case 'assets.trashList': {
					const scope = String(body.scope || 'project');
					let info = null;
					let moduleId = '';
					if (scope !== 'global' && scope !== 'inbox') {
						info = await findProject(config, body.project);
						if (!info) throw new Error(`项目不存在：${body.project}`);
						moduleId = scope === 'module' ? resolveModule(info, body.module) : '';
					}
					const trashRoot = assetTrashRoot(scope, info, moduleId);
					const files = await walkAssetFiles(trashRoot);
					const items = [];
					for (const relative of files) {
						const file = path.join(trashRoot, relative);
						const stat = await fs.stat(file).catch(() => null);
						if (!stat || !stat.isFile()) continue;
						const parts = toPosix(relative).split('/');
						items.push({
							trash: toPosix(relative), name: path.posix.basename(toPosix(relative)),
							original_path: parts.slice(1).join('/'),
							trashed_at: parts[0], bytes: stat.size,
							scope, project_id: info?.id || '', module_id: moduleId
						});
					}
					items.sort((a, b) => String(b.trashed_at).localeCompare(String(a.trashed_at)));
					sendJson(res, 200, { ok: true, state: { scope, items } });
					return;
				}
				case 'assets.restore': {
					if (body.scope === 'module') assertWritable(body.project);
					const scope = String(body.scope || 'project');
					const relative = String(body.trash || '');
					if (!relative || relative.includes('..')) throw new Error('非法回收站路径');
					let info = null;
					let moduleId = '';
					if (scope !== 'global' && scope !== 'inbox') {
						info = await findProject(config, body.project);
						if (!info) throw new Error(`项目不存在：${body.project}`);
						if (info.readonly) throw new Error('只读项目不能恢复资产');
						moduleId = scope === 'module' ? resolveModule(info, body.module) : '';
					}
					const trashRoot = assetTrashRoot(scope, info, moduleId);
					const source = path.join(trashRoot, relative);
					if (!fsSync.existsSync(source)) throw new Error('回收站条目不存在');
					const parts = toPosix(relative).split('/');
					const original = parts.slice(1).join('/');
					if (!original || original.includes('..')) throw new Error('回收站条目缺少原路径');
					const target = path.join(assetBase(scope, info, moduleId), original);
					if (fsSync.existsSync(target)) throw new Error('原位置已有同名资产，请先处理');
					await fs.mkdir(path.dirname(target), { recursive: true });
					await fs.rename(source, target);
					let restoredEntry = null;
					if (scope === 'project' && info) {
						const metaFile = path.join(trashRoot, '.meta', relative + '.json');
						try { restoredEntry = JSON.parse(await fs.readFile(metaFile, 'utf8'))?.entry || null; } catch {}
						await registerProjectAsset(info, original, restoredEntry?.tags || []).catch(() => {});
						await fs.unlink(metaFile).catch(() => {});
					}
					sendJson(res, 200, { ok: true, state: { restored: original, scope, tags: restoredEntry?.tags || [] } });
					return;
				}
				case 'assets.refs': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const relative = String(body.path || '');
					if (!relative || relative.includes('..')) throw new Error('非法资产路径');
					const modules = [];
					for (const item of info.modules || []) {
						const doc = await withModule(item.id, () => loadArtifact(root, body.project, 'source-scope'));
						const explicit = doc.mode === 'selected';
						const visible = explicit ? doc.items.some((entry) => entry.path === relative) : true;
						modules.push({ id: item.id, name: item.name, visible });
					}
					const evidence = await loadEvidenceAll(config, body.project, root).catch(() => ({ items: [] }));
					const matchedEvidence = evidence.items.filter((item) => item.source === relative);
					const evidenceIds = new Set(matchedEvidence.map((item) => item.id));
					const facts = await loadArtifact(root, body.project, 'facts');
					const relatedFacts = facts.items.filter((fact) => (fact.evidence_refs || []).some((id) => evidenceIds.has(id)));
					const factIds = new Set(relatedFacts.map((fact) => fact.fact_id));
					const contracts = await loadArtifact(root, body.project, 'contracts');
					const relatedContracts = contracts.items.filter((item) => (item.fact_refs || []).some((id) => factIds.has(id)));
					sendJson(res, 200, { ok: true, state: {
						path: relative, modules, visibility: modules.filter((item) => item.visible).length,
						evidence: matchedEvidence.length, facts: relatedFacts.length, contracts: relatedContracts.length
					} });
					return;
				}
				case 'assets.transfer': {
					const sourceScope = String(body.scope || 'module');
					const targetScope = String(body.target_scope || 'project');
					const relative = String(body.path || '');
					if (!relative || relative.includes('..')) throw new Error('非法资产路径');
					if (sourceScope === targetScope && (body.module || '') === (body.target_module || '')) throw new Error('源和目标相同');
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					if (info.readonly) throw new Error('只读项目不能移动资产');
					const sourceModule = sourceScope === 'module' ? resolveModule(info, body.module) : '';
					const targetModule = targetScope === 'module' ? resolveModule(info, body.target_module || body.module) : '';
					const sourceBase = assetBase(sourceScope, info, sourceModule);
					const targetBase = assetBase(targetScope, info, targetModule);
					const source = path.join(sourceBase, relative);
					if (!fsSync.existsSync(source)) throw new Error('源资产不存在');
					const target = path.join(targetBase, relative);
					if (fsSync.existsSync(target)) throw new Error('目标位置已有同名资产');
					await fs.mkdir(path.dirname(target), { recursive: true });
					if (body.mode === 'copy') await fs.copyFile(source, target);
					else await fs.rename(source, target);
					sendJson(res, 200, { ok: true, state: { from: sourceScope, to: targetScope, path: relative, mode: body.mode === 'copy' ? 'copy' : 'move' } });
					return;
				}
				case 'assets.preview': {
					const relPath = String(body.path || '').trim();
					if (!relPath || relPath.includes('..') || path.isAbsolute(relPath)) {
						throw new Error('非法的预览文件路径');
					}
					const scope = String(body.scope || (body.project ? 'project' : 'pool'));
					let baseDir = '';
					let fileUrl = '';
					if (scope === 'pool') {
						baseDir = path.join(root, 'assets', 'inbox');
						fileUrl = `/cts/file?scope=pool&path=${encodeURIComponent(relPath)}`;
					} else {
						const info = await findProject(config, body.project);
						if (!info) throw new Error('项目不存在');
						if (scope === 'module' && body.module) {
							baseDir = path.join(info.dir, 'modules', String(body.module), 'assets');
							fileUrl = `/cts/file?project=${encodeURIComponent(body.project)}&path=${encodeURIComponent(path.posix.join('modules', String(body.module), 'assets', relPath))}`;
						} else {
							baseDir = info.dir;
							fileUrl = `/cts/file?project=${encodeURIComponent(body.project)}&path=${encodeURIComponent(relPath)}`;
						}
					}
					const allowedBase = path.resolve(baseDir);
					let resolved = path.resolve(path.join(baseDir, relPath));
					if (!resolved.startsWith(allowedBase + path.sep) && resolved !== allowedBase) {
						throw new Error('无权访问目标文件');
					}
					let buf;
					try {
						buf = await fs.readFile(resolved);
					} catch {
						if (scope !== 'pool') {
							const poolBase = path.resolve(path.join(root, 'assets', 'inbox'));
							const poolPath = path.resolve(path.join(poolBase, relPath));
							if (poolPath.startsWith(poolBase + path.sep)) {
								buf = await fs.readFile(poolPath);
								resolved = poolPath;
								fileUrl = `/cts/file?scope=pool&path=${encodeURIComponent(relPath)}`;
							}
						}
						if (!buf) throw new Error(`文件不存在：${relPath}`);
					}
					const ext = path.extname(resolved).toLowerCase();
					const name = path.basename(resolved);
					const buildToc = (blocks) => blocks
						.map((b, idx) => ({ idx, kind: b.kind, level: b.level || 1, text: b.text || '' }))
						.filter((b) => b.kind === 'heading' && b.text)
						.slice(0, 200);
					if (ext === '.md' || ext === '.markdown' || ext === '.txt') {
						const text = buf.toString('utf8');
						const normRel = relPath.split(path.sep).join('/');
						const relDir = path.posix.dirname(normRel);
						const assetBase = {
							scope: fileUrl.includes('scope=pool') ? 'pool' : 'project',
							project: fileUrl.includes('scope=pool') ? '' : String(body.project || ''),
							dir: relDir === '.' ? '' : (scope === 'module' && body.module ? path.posix.join('modules', String(body.module), 'assets', relDir) : relDir)
						};
						sendJson(res, 200, { ok: true, state: { kind: 'markdown', name, ext, bytes: buf.length, assetBase, text: text.slice(0, 300000), truncated: text.length > 300000 } });
						return;
					}
					if (ext === '.docx') {
						const blocks = parseDocx(buf);
						sendJson(res, 200, { ok: true, state: { kind: 'blocks', name, ext, bytes: buf.length, blocks: blocks.slice(0, 2500), totalBlocks: blocks.length, toc: buildToc(blocks) } });
						return;
					}
					if (ext === '.doc') {
						try {
							const { stdout } = await run('/usr/bin/textutil', ['-convert', 'txt', '-stdout', resolved], { timeout: 8000, maxBuffer: 10 * 1024 * 1024 });
							const rawLines = String(stdout || '').replace(/\r\n?/g, '\n').split('\n');
							const blocks = [];
							for (const rawLine of rawLines) {
								const t = rawLine.trim();
								if (!t) continue;
								const isHeading = t.length <= 60 && (/^(?:第[一二三四五六七八九十百\d]+[章节部分篇]|\d+(?:\.\d+){0,3}[\s、.．])/.test(t));
								blocks.push({ kind: isHeading ? 'heading' : 'paragraph', level: isHeading ? Math.min(3, (t.match(/\./g) || []).length + 1) : 1, text: t });
							}
							sendJson(res, 200, { ok: true, state: { kind: 'blocks', name, ext, bytes: buf.length, blocks: blocks.slice(0, 2500), totalBlocks: blocks.length, toc: buildToc(blocks) } });
							return;
						} catch {
							sendJson(res, 200, { ok: true, state: { kind: 'unsupported', name, ext, bytes: buf.length, message: '当前环境无法直接转换旧版二进制 .doc，建议另存为 .docx 或 .pdf 后预览' } });
							return;
						}
					}
					if (ext === '.pdf') {
						let blocks = [];
						try { blocks = await parsePdf(buf, '.pdf', resolved); } catch { blocks = []; }
						sendJson(res, 200, { ok: true, state: { kind: 'pdf', name, ext, bytes: buf.length, fileUrl, blocks: blocks.slice(0, 2500), totalBlocks: blocks.length, toc: buildToc(blocks) } });
						return;
					}
					if (ext === '.xlsx') {
						const rawSheets = parseXlsx(buf);
						const sheetNames = rawSheets.map((s) => s.name);
						const wantSheets = body.mode === 'sheets';
						if (!wantSheets) {
							const matrix = extractSignalMatrix(buf, resolved);
							if (matrix.signals && matrix.signals.length > 0) {
								const messagesCount = new Set(matrix.signals.map((s) => `${s.message_id || ''}::${s.message || ''}`)).size;
								sendJson(res, 200, { ok: true, state: {
									kind: 'matrix', name, ext, bytes: buf.length, sheetNames, messagesCount,
									signals: matrix.signals.slice(0, 4000), totalSignals: matrix.signals.length
								} });
								return;
							}
						}
						const activeName = body.sheet && sheetNames.includes(body.sheet) ? body.sheet : (sheetNames[0] || '');
						const targetSheet = rawSheets.find((s) => s.name === activeName) || rawSheets[0] || { name: '', rows: [] };
						const pageSize = 200;
						const page = Math.max(1, Number(body.page) || 1);
						const start = (page - 1) * pageSize;
						const rows = (targetSheet.rows || []).slice(start, start + pageSize);
						const hasMatrix = wantSheets ? (extractSignalMatrix(buf, resolved).signals?.length || 0) > 0 : false;
						sendJson(res, 200, { ok: true, state: {
							kind: 'sheets', name, ext, bytes: buf.length, sheetNames, hasMatrix,
							activeSheet: targetSheet.name, rows, totalRows: (targetSheet.rows || []).length, page, pageSize
						} });
						return;
					}
					if (ext === '.dbc') {
						const parsed = parseDbc(resolved);
						const msgList = parsed.messages instanceof Map ? [...parsed.messages.values()] : (parsed.messages || []);
						const signals = [];
						for (const msg of msgList) {
							for (const sig of (msg.signals || [])) {
								const vt = sig.valueTable || sig.values || null;
								signals.push({
									message: msg.name || '',
									message_id: msg.id || '',
									transmitter: msg.transmitter || msg.sender || '',
									cycle: msg.cycle || '',
									name: sig.name || '',
									description: sig.comment || '',
									min: sig.min ?? '',
									max: sig.max ?? '',
									unit: sig.unit || '',
									initial: sig.initial ?? '',
									invalid: sig.invalid ?? '',
									valueDesc: vt ? Object.entries(vt).map(([k, v]) => `0x${Number(k).toString(16).toUpperCase()}: ${v}`).join('\n') : ''
								});
							}
						}
						sendJson(res, 200, { ok: true, state: { kind: 'matrix', name, ext, bytes: buf.length, sheetNames: [], messagesCount: msgList.length, signals, totalSignals: signals.length } });
						return;
					}
					sendJson(res, 200, { ok: true, state: { kind: 'unsupported', name, ext, bytes: buf.length, message: `暂不支持在线预览 ${ext || '该'} 格式文件` } });
					return;
				}
				case 'assets.list': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const buckets = [
						{ dir: 'prd', kind: 'PRD' },
						{ dir: 'signals', kind: '信号矩阵' },
						{ dir: 'design', kind: 'UI 设计' },
						{ dir: 'other', kind: '其他' }
					];
					const assets = [];
					for (const bucket of buckets) {
						const full = path.join(info.dir, bucket.dir);
						const entries = await fs.readdir(full).catch(() => []);
						for (const entry of entries) {
							if (entry.startsWith('.')) continue;
							const file = path.join(full, entry);
							const stat = await fs.stat(file).catch(() => null);
							if (!stat || !stat.isFile()) continue;
							assets.push({
								name: entry,
								path: `${bucket.dir}/${entry}`,
								kind: bucket.kind,
								dir: bucket.dir,
								bytes: stat.size,
								modified: stat.mtime.toISOString()
							});
						}
					}
					sendJson(res, 200, { ok: true, state: { assets, modules: info.modules || [] } });
					return;
				}
				case 'assets.add': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					let source = String(body.path || '').trim().replace(/^file:\/\//, '');
					if (/^['"].*['"]$/.test(source)) source = source.slice(1, -1).trim();
					if (source.startsWith('~/')) source = path.join(os.homedir(), source.slice(2));
					if (source === '') throw new Error('路径为空');
					if (!fsSync.existsSync(source)) throw new Error(`源文件不存在：${source}`);
					if (fsSync.statSync(source).isDirectory()) throw new Error(`这是一个文件夹，请选择具体文件：${source}`);
					const bucket = ['prd', 'signals', 'design', 'other'].includes(body.dir) ? body.dir : inferBucket(source);
					const dir = path.join(info.dir, bucket);
					await fs.mkdir(dir, { recursive: true });
					const name = path.basename(source);
					const target = path.join(dir, name);
					await fs.copyFile(source, target);
					await registerProjectAsset(info, `${bucket}/${name}`, []).catch(() => {});
					sendJson(res, 200, { ok: true, state: { added: `${bucket}/${name}` } });
					return;
				}
				case 'assets.remove': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const relative = String(body.path || '');
					if (relative.includes('..')) throw new Error('非法路径');
					const file = path.join(info.dir, relative);
					if (!fsSync.existsSync(file)) throw new Error('文件不存在');
					const trash = path.join(info.dir, '.trash', `${Date.now()}-${path.basename(file)}`);
					await fs.mkdir(path.dirname(trash), { recursive: true });
					await fs.rename(file, trash);
					sendJson(res, 200, { ok: true, state: { removed: relative, trash } });
					return;
				}
				case 'workbench.state': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const moduleId = resolveModule(info, body.module);
					const resolved = await resolveMaterials(info.id, moduleId);
					const moduleDoc = await withModule(moduleId, async () => {
						const [facts, features, points, cases, outline, review] = await Promise.all(
							['facts', 'features', 'points', 'cases', 'outline', 'review'].map((kind) => loadArtifact(root, info.id, kind)));
						const states = loadStates(root, info.id);
						const bindings = loadBindings(root, info.id, moduleId);
						const contracts = await modelContracts(info.id, facts.items, features.items, resolved.evidence);
						const model = buildEcsm(root, info.id, { facts, features, states, bindings, points, cases, contracts });
						const current = currentEcsmVersion(root, info.id);
						const frozenPackage = isFrozen(root, info.id);
						const outlineBranchesStale = await branchOutlineStale(info.id, outline.items[0]);
						return { facts, features, points, cases, outline, review, states, bindings, contracts, model, current, frozenPackage, outlineBranchesStale };
					});
					const evidence = resolved.evidence;
					const blockers = [];
					const parseFailures = resolved.rows.filter((row) => row.selected && /解析失败/.test(row.exclusion || ''));
					for (const row of parseFailures) blockers.push({ code: 'SOURCE_PARSE_FAILED', reason: `资料解析失败：${row.path}`, object_id: row.path, target: { view: 'center', tab: 'materials', filter: { path: row.path } } });
					for (const row of resolved.rows.filter((entry) => entry.selected && entry.design_issue)) {
						blockers.push({ code: row.design_issue, reason: row.exclusion, object_id: row.path,
							target: { view: 'center', tab: 'design', filter: { path: row.path } } });
					}
					const unapproved = (moduleDoc.contracts || []).filter((item) => item.status !== 'approved');
					const outlineItem = moduleDoc.outline.items?.[0] || null;
					const pointsDigest = digestOf(moduleDoc.points.items);
					const stale = [];
					if (moduleDoc.outlineBranchesStale || (moduleDoc.current && outlineItem?.source_ecsm_digest && outlineItem.source_ecsm_digest !== moduleDoc.current.digest)) {
						stale.push({ code: 'OUTLINE_STALE', reason: moduleDoc.outlineBranchesStale ? staleBranchOutlineMessage : '资料或模型更新后，当前大纲基于旧版本', object_id: outlineItem.outline_id || '', target: { view: 'design', tab: 'outline' } });
					}
					if (moduleDoc.points.items.length && ((moduleDoc.current && moduleDoc.points.source_ecsm_digest && moduleDoc.points.source_ecsm_digest !== moduleDoc.current.digest)
						|| (moduleDoc.points.source_outline_digest && moduleDoc.points.source_outline_digest !== moduleDoc.outline.digest))) {
						stale.push({ code: 'POINTS_STALE', reason: '测试点基于旧版模型或大纲', object_id: '', target: { view: 'design', tab: 'points' } });
					}
					if (moduleDoc.points.items.length && moduleDoc.cases.items.length && moduleDoc.cases.source_points_digest && moduleDoc.cases.source_points_digest !== pointsDigest) stale.push({ code: 'CASES_STALE', reason: '测试点更新后，用例基于旧版本', object_id: '', target: { view: 'design', tab: 'cases' } });
					for (const item of stale) blockers.push(item);
					const deferrals = (await withModule(moduleId, () => loadArtifact(root, info.id, 'deferrals'))).items;
					const pendingDeferrals = waitingDeferrals(deferrals);
					for (const item of pendingDeferrals.slice(0, 8)) blockers.push({ code: 'DEFERRAL_PENDING', reason: `待处理延期：${item.title || item.id}`, object_id: item.id, target: { view: 'delivery', tab: 'delivery' } });
					let phase = 'materials';
					let state = 'blocked';
					let next = { id: 'select_materials', label: '选择本轮需求资料', target: { view: 'module', tab: 'materials' } };
					if (moduleDoc.frozenPackage) {
						phase = 'delivery'; state = 'frozen'; next = { id: 'delivery', label: '查看冻结交付包', target: { view: 'delivery', tab: 'delivery' } };
						blockers.length = 0;
					} else if (!resolved.counts.used) {
						blockers.push({ code: 'MATERIAL_SOURCE_MISSING', reason: '本模块还没有可用的需求资料', object_id: '', target: { view: 'module', tab: 'materials' } });
					} else if (!evidence.items.length) {
						phase = 'evidence'; next = { id: 'build_evidence', label: '解析资料', target: { view: 'ecsm', tab: 'materials' } };
					} else if (!moduleDoc.facts.items.length || !moduleDoc.features.items.length) {
						phase = 'upstream'; next = { id: 'generate_upstream', label: '生成需求草稿', target: { view: 'ecsm', tab: 'model' } };
					} else if (!moduleDoc.contracts.length) {
						phase = 'contracts'; next = { id: 'generate_contracts', label: '生成需求合同', target: { view: 'ecsm', tab: 'model', filter: { section: 'contracts' } } };
					} else if (unapproved.length && moduleDoc.current?.digest !== moduleDoc.model.digest) {
						phase = 'contract_review'; state = 'in_progress';
						next = { id: 'review_contract', label: '核对需求合同', target: { view: 'ecsm', tab: 'model', filter: { section: 'contracts', contract_id: unapproved[0].contract_id } }, object_id: unapproved[0].contract_id };
						for (const item of unapproved.slice(0, 8)) blockers.push({ code: 'CONTRACT_UNAPPROVED', reason: `合同待确认：${item.title || item.contract_id}`, object_id: item.contract_id, target: { view: 'ecsm', tab: 'model', filter: { contract_id: item.contract_id } } });
					} else if (!moduleDoc.current || moduleDoc.current.digest !== moduleDoc.model.digest) {
						phase = 'freeze'; state = 'ready'; next = { id: 'freeze_model', label: '冻结产品模型', target: { view: 'ecsm', tab: 'model', filter: { section: 'contracts' } } };
					} else if (!outlineItem) {
						phase = 'outline'; state = 'ready'; next = { id: 'design_outline', label: '进入测试设计', target: { view: 'design', tab: 'outline' } };
					} else if (stale.some((item) => item.code === 'OUTLINE_STALE')) {
						phase = 'outline'; state = 'in_progress'; next = { id: 'review_outline', label: '更新测试大纲', target: { view: 'design', tab: 'outline', filter: { object_id: outlineItem.outline_id || '' } }, object_id: outlineItem.outline_id || '' };
					} else if (!outlineItem.items?.length || outlineItem.status !== 'approved') {
						phase = 'outline'; state = 'in_progress'; next = { id: 'review_outline', label: '核对测试大纲', target: { view: 'design', tab: 'outline', filter: { object_id: outlineItem.outline_id || '' } }, object_id: outlineItem.outline_id || '' };
					} else if (!moduleDoc.points.items.length || stale.some((item) => item.code === 'POINTS_STALE')) {
						phase = 'points'; state = 'ready'; next = { id: 'generate_points', label: moduleDoc.points.items.length ? '更新测试点' : '生成测试点', target: { view: 'design', tab: 'points' } };
					} else if (!moduleDoc.cases.items.length || stale.some((item) => item.code === 'CASES_STALE')) {
						phase = 'cases'; state = 'ready'; next = { id: 'generate_cases', label: moduleDoc.cases.items.length ? '更新用例' : '生成用例', target: { view: 'design', tab: 'cases' } };
					} else {
						const { blocker, failed } = await withModule(moduleId, async () => {
							const { points, cases, outline, review, model } = moduleDoc;
							const status = await deliveryState(info.id, { points, cases, review }, model);
							status.deferralsPending = pendingDeferrals.length;
							const rows = outlineCoverage({ ...outlineItem, digest: outline.digest }, points, cases, deferrals);
							const signedCases = deliveryCases(cases, rows);
							status.approvals = approvalAudit(info.id, { points, cases: signedCases }, new Set(model.inputs.facts.items.map((item) => item.fact_id)));
							const missing = new Set(rows.filter((row) => row.state === 'case_missing').map((row) => row.point_id));
							return {
								blocker: deliveryBlocker({ points, cases: signedCases }, model, outline, rows, status),
								failed: status.failedPoints.filter((entry) => missing.has(entry.point_id))
							};
						});
						if (blocker?.step === 'cases' && failed.length) {
							phase = 'cases'; state = 'partial';
							next = { id: 'retry_failed_cases', label: '查看并重试失败用例', target: { view: 'design', tab: 'cases' } };
							for (const item of failed.slice(0, 8)) blockers.push({ code: 'CASE_GENERATION_FAILED', reason: item.error, object_id: item.point_id, target: next.target });
						} else if (blocker) {
							phase = blocker.step; state = 'in_progress';
							next = { id: 'address_delivery_blocker', label: blocker.message, target: { view: 'design', tab: blocker.step } };
							blockers.push({ code: 'DELIVERY_BLOCKED', reason: blocker.message, target: next.target });
						} else {
							phase = 'delivery'; state = 'ready'; next = { id: 'delivery', label: '进入交付', target: { view: 'delivery', tab: 'delivery' } };
						}
					}
					sendJson(res, 200, { ok: true, state: {
						module_id: moduleId, phase, state, basis: {
							materials: resolved.counts, evidence_items: evidence.items.length,
							model_digest: moduleDoc.model.digest, frozen: moduleDoc.current?.version || null,
							outline_digest: moduleDoc.outline.digest || null, points: moduleDoc.points.items.length, cases: moduleDoc.cases.items.length
						}, blockers: blockers.slice(0, 20), next_action: next
					} });
					return;
				}
				case 'pipeline.refresh':
				case 'pipeline.status': {
					const [facts, features, points, cases, review] = await Promise.all([
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'cases'),
						loadArtifact(root, body.project, 'review')
					]);
					const states = loadStates(root, body.project);
					const bindings = loadBindings(root, body.project);
					const ecsmCurrent = currentEcsmVersion(root, body.project);
					const contracts = await modelContracts(body.project, facts.items, features.items);
					const model = buildEcsm(root, body.project, { facts, features, states, bindings, contracts });
					const exportsDir = path.join(root, 'exports');
					const exportFiles = await fs.readdir(exportsDir).catch(() => []);
					const candidates = exportFiles
						.filter((name) => name.startsWith(`${body.project}`) && name.endsWith('.xlsx'))
						.map((name) => ({ name, mtime: fsSync.statSync(path.join(exportsDir, name)).mtimeMs }))
						.sort((a, b) => b.mtime - a.mtime);
					const latestExport = candidates[0]?.name || null;
					let exportTime = null;
					if (latestExport) {
						const stat = await fs.stat(path.join(exportsDir, latestExport)).catch(() => null);
						exportTime = stat ? new Date(stat.mtimeMs).toISOString() : null;
					}
					const casesDigest = reviewBasis(review, cases);
					const stages = [
						{ key: 'facts', count: facts.items.length, updatedAt: facts.updatedAt || null, digest: facts.digest || null },
						{ key: 'features', count: features.items.length, updatedAt: features.updatedAt || null, digest: features.digest || null },
						{ key: 'states', count: states.items.length, updatedAt: states.updatedAt || null },
						{ key: 'bindings', count: bindings.items.length, updatedAt: bindings.updatedAt || null },
						{ key: 'points', count: points.items.length, updatedAt: points.updatedAt || null, stale: Boolean(points.items.length && (
							points.source_facts_digest !== digestOf(facts.items) ||
							points.source_features_digest && points.source_features_digest !== digestOf(features.items) ||
							points.source_states_digest && points.source_states_digest !== digestOf(states.items) ||
							points.source_ecsm_digest && points.source_ecsm_digest !== model.digest)) },
						{ key: 'cases', count: cases.items.length, updatedAt: cases.updatedAt || null, stale: Boolean(cases.source_points_digest && cases.source_points_digest !== digestOf(points.items)) },
						{ key: 'review', count: review.items.length, updatedAt: review.updatedAt || null, stale: Boolean(review.cases_digest && review.cases_digest !== casesDigest) },
						{ key: 'export', count: latestExport ? 1 : 0, updatedAt: exportTime, stale: Boolean(latestExport && cases.updatedAt && exportTime && new Date(exportTime) < new Date(cases.updatedAt)) },
						{ key: 'ecsm', count: ecsmCurrent ? 1 : 0, updatedAt: ecsmCurrent?.frozen_at || null, stale: ecsmCurrent?.digest !== model.digest }
					];
					sendJson(res, 200, { ok: true, state: { stages, stale: stages.filter((stage) => stage.stale).map((stage) => stage.key) } });
					return;
				}
				case 'cases.reviewImport':
				case 'cases.reviewPreview':
				case 'cases.reviewApply': {
					const cases = await loadArtifact(root, body.project, 'cases');
					const applying = body.action === 'cases.reviewApply';
					let rows = body.rows;
					// 直接提交意见（web/脚本）也要能预览，不必先造一个 Excel。
					if (!applying && !Array.isArray(rows)) {
						const file = String(body.file || '');
						if (!file || path.extname(file).toLowerCase() !== '.xlsx' || !fsSync.existsSync(file) || (await fs.stat(file)).size > 20 * 1024 * 1024) throw new Error('请选择 20 MB 以内的 Excel 评审文件');
						const content = await fs.readFile(file);
						if ([...listEntries(content).values()].reduce((size, entry) => size + entry.size, 0) > 80 * 1024 * 1024) throw new Error('评审文件解压后过大');
						const sheets = parseXlsx(content);
						const lock = sheets.find((entry) => entry.name === '评审基线')?.rows[1];
						if (!lock || String(lock[0]) !== String(cases.version) || lock[1] !== digestOf(cases.items)) throw new Error('Excel 评审基线与当前用例不一致');
						const sheet = sheets.find((entry) => entry.name === '测试用例') || sheets[0];
						const [header, ...records] = sheet?.rows || [[]];
						const column = new Map(header.map((name, index) => [name, index]));
						if (!column.has('用例ID')) throw new Error('找不到用例ID列');
						rows = records.filter((row) => row[column.get('用例ID')]).map((row) => {
							const id = String(row[column.get('用例ID')]);
							// 同码多条必须逐条留档：只靠「修改意见」一栏会把它们压成一句话。
							const raw = String(row[column.get('逐条发现')] ?? '').trim();
							let findings = [];
							if (raw) {
								try { findings = JSON.parse(raw); } catch { throw new Error(`用例 ${id} 的「逐条发现」不是合法 JSON`); }
								if (!Array.isArray(findings)) throw new Error(`用例 ${id} 的「逐条发现」须为数组`);
							}
							return { case_id: id, review_conclusion: row[column.get('评审结论')],
								review_comment: row[column.get('修改意见')], reviewer: row[column.get('评审人')], findings };
						});
					}
					if (!Array.isArray(rows)) throw new Error('评审内容无效');
					// 两个入口共用一次归一：按错误码做键的 fields 会把同码多项压成一条。
					for (const row of rows) {
						const listed = Array.isArray(row.findings) ? row.findings : [];
						row.findings = listed.map((entry) => ({ code: String(entry?.code || 'REVIEW'), field: String(entry?.field || ''), message: String(entry?.message || '') })).filter((entry) => entry.message.trim());
						if (listed.length && !row.findings.length) throw new Error(`用例 ${row.case_id} 的逐条发现没有一条含 message`);
					}
					const changes = reviewChanges(cases, rows);
					if (applying) {
						assertWritable(body.project);
						if (body.version !== cases.version || body.digest !== cases.digest) throw new Error('用例版本已变化，评审意见基于旧基线，请重新预览');
						const patches = new Map(changes.map((entry) => [entry.case_id, entry.patch]));
						const { items, version, digest, updatedAt, ...meta } = cases;
						const kind = body.action === 'cases.reviewImport' ? 'human' : String(body.review_kind || 'content');
						const byId = new Map(items.map((item) => [item.case_id, item]));
						for (const row of rows) {
							const item = byId.get(String(row.case_id));
							if (!item) continue;
							recordReview(root, body.project, {
								case_id: item.case_id,
								variant_id: caseVariant(item),
								case_digest: caseDigest(item),
								review_kind: kind,
								conclusion: String(row.review_conclusion || '').trim(),
								reviewer: String(row.reviewer || '').trim() || '未署名',
								basis: String(row.review_comment || '').trim(),
								findings: row.findings || [],
								fields: row.fields || {}
							});
						}
						await archiveArtifact(root, body.project, 'cases');
						await saveArtifact(root, body.project, 'cases', { version, meta, items: items.map((item) =>
							patches.has(item.case_id) ? { ...item, ...patches.get(item.case_id), review_status: 'candidate' } : item) });
					}
					sendJson(res, 200, { ok: true, state: { version: cases.version, digest: cases.digest, changes, rows } });
					return;
				}
				case 'signals.audit': {
					const [cases, points] = await Promise.all([
						loadArtifact(root, body.project, 'cases'),
						loadArtifact(root, body.project, 'points')
					]);
					const bindings = loadBindings(root, body.project);
					const known = new Map();
					for (const binding of bindings.items.filter((item) => item.kind === 'signal')) {
						known.set(binding.subject.name, binding);
					}
					const messageNames = new Set(bindings.items
						.filter((item) => item.kind === 'signal' && item.target?.message)
						.map((item) => item.target.message));
					const normalize = (name) => name.replace(/[\s_]/g, '').toLowerCase();
					const suggest = (token) => {
						const key = normalize(token);
						let best = { score: 0, name: '' };
						for (const name of known.keys()) {
							const target = normalize(name);
							let hit = 0;
							const size = Math.max(key.length, target.length);
							for (let index = 0; index < Math.min(key.length, target.length); index += 1) if (key[index] === target[index]) hit += 1;
							const score = hit / Math.max(1, size);
							if (score > best.score) best = { score, name };
						}
						return best.score >= 0.6 ? best.name : '';
					};
					const byNormalized = new Map([...known.keys()].map((name) => [normalize(name), name]));
					const tokens = new Set();
					const scan = (item) => {
						const text = JSON.stringify(item);
						const prefixes = signalPrefixes().map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
						if (!prefixes) return;
						for (const match of text.matchAll(new RegExp(`(?:${prefixes})[A-Za-z0-9_]+`, 'g'))) tokens.add(match[0]);
					};
					cases.items.forEach(scan);
					points.items.forEach(scan);
					const unknown = [];
					const remapped = [];
					for (const token of tokens) {
						if (known.has(token) || messageNames.has(token)) continue;
						const canonical = byNormalized.get(normalize(token));
						if (canonical) remapped.push({ from: token, to: canonical });
						else unknown.push(token);
					}
					// Signals that really are absent from the DBC become human questions.
					const modId = currentModule();
					const document = loadQuestions(root, body.project, modId);
					const existing = new Set(document.items.map((item) => `${item.kind}:${item.subject}`));
					let created = 0;
					for (const token of unknown) {
						if (existing.has(`signal:${token}`)) continue;
						document.items.push({
							id: '',
							scope: 'design',
							kind: 'signal',
							subject: token,
							ref: '',
							question: `用例/测试点里写了信号「${token}」，但 DBC 里没有这个信号。是笔误、还是需要补 DBC？`,
							options: (() => {
								const guess = suggest(token);
								return guess
									? [`改为 ${guess}`, '忽略这条信号', '我提供正确信号名']
									: ['忽略这条信号', '我提供正确信号名', '先记为待定'];
							})(),
							status: 'open',
							answer: ''
						});
						created += 1;
					}
					// Drop stale signal questions that are now resolved (message names or known signals).
					document.items = document.items.filter((item) => !(item.kind === 'signal' && (known.has(item.subject) || messageNames.has(item.subject))));
					let nextId = Math.max(0, ...document.items.map((item) => Number(item.id?.match(/^Q-(\d+)$/)?.[1]) || 0));
					for (const item of document.items) {
						if (!item.id) item.id = `Q-${String(++nextId).padStart(3, '0')}`;
					}
					saveQuestions(root, body.project, document.items, modId);
					sendJson(res, 200, {
						ok: true,
						state: { seen: tokens.size, known: known.size, unknown: unknown.length, remappable: remapped.length, created, samples: unknown.slice(0, 12) }
					});
					return;
				}
				case 'signals.enrich': {
					const [cases, points] = await Promise.all([
						loadArtifact(root, body.project, 'cases'),
						loadArtifact(root, body.project, 'points')
					]);
					const bindings = loadBindings(root, body.project);
					const caseChanges = enrichSignals(cases.items, bindings);
					const pointChanges = enrichSignals(points.items, bindings);
					await saveArtifact(root, body.project, 'cases', { version: cases.version, items: cases.items, meta: { source_points_digest: cases.source_points_digest || digestOf(points.items) } });
					await saveArtifact(root, body.project, 'points', { version: points.version, items: points.items, meta: { source_facts_digest: points.source_facts_digest || null } });
					sendJson(res, 200, { ok: true, state: { cases: caseChanges, points: pointChanges } });
					return;
				}
				case 'integrity.check': {
					const [facts, features, points, cases, bindings] = await Promise.all([
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'cases'),
						Promise.resolve(loadBindings(root, body.project))
					]);
					const states = loadStates(root, body.project);
					const checks = [];
					const compare = (name, basis, current) => {
						const stale = Boolean(basis && current && basis !== current);
						checks.push({ name, basis: basis || null, current: current || null, stale });
					};
					compare('points ← facts', points.source_facts_digest, digestOf(facts.items));
					compare('cases ← points', cases.source_points_digest, digestOf(points.items));
					compare('bindings ← facts', bindings.source_facts_digest, digestOf(facts.items));
					compare('states ← features', states.source_features_digest, digestOf(features.items));
					const review = await loadArtifact(root, body.project, 'review');
					compare('review ← cases', review.cases_digest, reviewBasis(review, cases));
					const chainContracts = await loadArtifact(root, body.project, 'contracts');
					const chain = auditChain({ facts: facts.items, features: features.items, contracts: chainContracts.items, points: points.items, cases: cases.items,
						featureReconciliation: features.meta?.feature_reconciliation || null });
					sendJson(res, 200, { ok: true, state: { checks, stale: checks.filter((check) => check.stale).length, chain } });
					return;
				}
				case 'compile.check': {
					const cases = await loadArtifact(root, body.project, 'cases');
					const points = await loadArtifact(root, body.project, 'points');
					const facts = await loadArtifact(root, body.project, 'facts');
					const issues = lint(cases.items, new Set(points.items.map((point) => point.point_id)), new Set(facts.items.map((fact) => fact.fact_id)));
					const serious = issues.filter((issue) => issue.severity !== 'warning');
					sendJson(res, 200, { ok: true, state: { issues: issues.slice(0, 50), errorCount: serious.length, warningCount: issues.length - serious.length } });
					return;
				}
				case 'sources.selection.remove': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const moduleId = resolveModule(info, body.module);
					const pathToRemove = String(body.path || '');
					if (!pathToRemove || pathToRemove.includes('..')) throw new Error('非法资料路径');
					const release = await acquireLock(root, moduleLockKey(body.project));
					try {
						const doc = await withModule(moduleId, () => loadArtifact(root, body.project, 'material-selection'));
						const items = (doc.items || []).filter((item) => item.path !== pathToRemove);
						await withModule(moduleId, () => saveArtifact(root, body.project, 'material-selection', { ...doc, items }));
						// MCP 设计来源的“移出本轮”同时解除当前模块来源绑定；源库与冻结包不动。
						const designMatch = /^design\/(.+)$/.exec(pathToRemove);
						if (designMatch) {
							const sourceId = designMatch[1];
							const designDoc = await withModule(moduleId, () => loadArtifact(root, body.project, 'design-sources'));
							const designItems = (designDoc.items || []).filter((item) => item.source_id !== sourceId);
							await withModule(moduleId, () => saveArtifact(root, body.project, 'design-sources', { ...designDoc, items: designItems }));
							const scopeDoc = await withModule(moduleId, () => loadArtifact(root, body.project, 'source-scope'));
							const scopeItems = (scopeDoc.items || []).filter((item) => item.path !== pathToRemove);
							await withModule(moduleId, () => saveArtifact(root, body.project, 'source-scope', { ...scopeDoc,
								meta: { ...(scopeDoc.meta || {}), mode: scopeDoc.mode === 'selected' ? 'selected' : 'all' }, items: scopeItems }));
						}
						sendJson(res, 200, { ok: true, state: { removed: pathToRemove, remaining: items.length, design_scope_removed: Boolean(designMatch) } });
					} finally { await release(); }
					return;
				}
				case 'sources.resolve': {
					const resolved = await resolveMaterials(body.project, body.module);
					sendJson(res, 200, { ok: true, state: {
						project_id: resolved.project_id, project_name: resolved.project_name, module_id: resolved.module_id,
						explicit_selection: resolved.explicit_selection, scope_version: resolved.scope_version,
						rows: resolved.rows, selection: resolved.selection, counts: resolved.counts
					} });
					return;
				}
				case 'sources.view':
				case 'sources.save': {
					const doc = await withModule(body.module ? resolveModule(await findProject(config, body.project), body.module) : currentModule(), () => loadArtifact(root, body.project, 'source-scope'));
					const index = await loadEvidence(config, body.project, root);
					const sources = index?.stats.sources || [];
					let state = doc;
					if (body.action === 'sources.save') {
						assertWritable(body.project);
						if (body.version !== doc.version) throw new Error('资料范围已变化，请刷新');
						const roles = ['requirement', 'interface', 'design', 'reference'];
						if (!Array.isArray(body.items) || body.items.some((item) => !item || !roles.includes(item.role) || !sources.some((source) => source.path === item.path))
							|| new Set(body.items.map((item) => item.path)).size !== body.items.length) throw new Error('请选择有效的资料及用途');
						const mode = body.mode === 'selected' || body.mode === 'all' ? body.mode
							: (body.items.length ? 'selected' : 'all');
						const targetMod = body.module ? resolveModule(await findProject(config, body.project), body.module) : currentModule();
						const targetInfo = await findProject(config, body.project);
						state = await withModule(targetMod, () =>
							saveArtifact(root, body.project, 'source-scope', { ...doc, meta: { ...(doc.meta || {}), mode }, items: body.items.map(({ path, role }) => ({ path, role })) }));
						if (targetInfo) {
							for (const item of body.items) {
								if (!String(item.path || '').startsWith('design/')) {
									await updateProjectAssetTag(targetInfo, item.path, targetMod, 'add').catch(() => {});
								}
							}
						}
					}
					const resolved = await resolveMaterials(body.project, body.module).catch(() => null);
					sendJson(res, 200, { ok: true, state: { ...state, sources, materials: resolved?.rows || [], counts: resolved?.counts || null,
						unresolved: (await loadArtifact(root, body.project, 'facts')).items.filter((fact) =>
						(fact.evidence_refs || []).some((id) => !index?.items.some((item) => item.id === id))).map((fact) => ({ id: fact.fact_id, statement: fact.statement })) } });
					return;
				}
				case 'outline.export':
				case 'outline.reviewPreview':
				case 'outline.apply': {
					const projectId = body.project;
					const doc = await loadArtifact(root, projectId, 'outline');
					const outline = doc.items[0];
					if (!outline) throw new Error('请先生成测试大纲');
					const base = doc.digest;
					if (body.action === 'outline.export') {
						const dir = path.join(root, 'exports');
						await fs.mkdir(dir, { recursive: true });
						const folder = await fs.mkdtemp(path.join(dir, 'outline-'));
						const workbook = buildWorkbook([
							{ name: '场景与覆盖', headers: ['场景ID', '功能ID', '标题', '条件', '动作', '预期', '需求', '测试方法'],
								rows: outline.items.map((row) => [row.scenario_id, row.feature_id, row.requirement, row.condition, row.action, row.expected, row.contract_refs.join('、'), row.rule_ids.join('、')]) },
							{ name: '评审意见', headers: ['场景ID', '操作', '意见', '目标功能ID'], rows: [] },
							{ name: '评审基线', headers: ['内容摘要'], rows: [[base]] }
						]);
						const topics = outline.scope.map((id) => ({ id, title: outline.feature_names?.[id] || id, children: { attached:
							outline.items.filter((row) => row.feature_id === id).map((row) => ({ id: row.scenario_id, title: row.requirement + ' 〔' + row.scenario_id + '〕' })) } }));
						const xmind = zip([
							{ name: 'content.json', content: JSON.stringify([{ id: 'sheet', class: 'sheet', title: '测试大纲', rootTopic: { id: 'root', title: '测试大纲 · ' + base, children: { attached: topics } } }]) },
							{ name: 'metadata.json', content: JSON.stringify({ creator: { name: 'DSH 测试 Agent' } }) },
							{ name: 'manifest.json', content: JSON.stringify({ 'file-entries': { 'content.json': {}, 'metadata.json': {} } }) }
						]);
						const xlsx = path.join(folder, '测试大纲.xlsx');
						const mind = path.join(folder, '测试大纲.xmind');
						await Promise.all([fs.writeFile(xlsx, workbook), fs.writeFile(mind, xmind)]);
						sendJson(res, 200, { ok: true, state: { xlsx, xmind: mind, dir: folder } });
						return;
					}
					let changes = body.changes;
					if (body.action === 'outline.reviewPreview' && body.file) {
						const file = String(body.file);
						const stat = await fs.stat(file);
						if (stat.size > 20 * 1024 * 1024) throw new Error('评审文件过大');
						const content = await fs.readFile(file);
						const entries = listEntries(content);
						if ([...entries.values()].reduce((size, entry) => size + entry.size, 0) > 80 * 1024 * 1024) throw new Error('评审文件解压后过大');
						if (path.extname(file).toLowerCase() === '.xmind') {
							const sheets = JSON.parse(readText(content, entries, 'content.json'));
							const tree = sheets[0]?.rootTopic;
							if (!tree?.title.endsWith(base)) throw new Error('导图基线已变化');
							const current = new Map(outline.items.map((row) => [row.scenario_id, row]));
							const encountered = new Set();
							changes = (tree.children?.attached || []).flatMap((group) => (group.children?.attached || []).flatMap((topic) => {
								const id = /〔(SC-[a-f0-9]+)〕/.exec(topic.title)?.[1];
								const row = current.get(id);
								if (!row) return [{ action: 'add', comment: topic.title, feature_id: group.id }];
								encountered.add(id);
								const title = topic.title.replace(/\s*〔SC-[a-f0-9]+〕/, '');
								return [...(title !== row.requirement ? [{ id, action: 'edit', comment: title }] : []),
									...(group.id !== row.feature_id ? [{ id, action: 'move', feature_id: group.id }] : [])];
							}));
							changes.push(...outline.items.filter((row) => !encountered.has(row.scenario_id)).map((row) => ({ id: row.scenario_id, action: 'delete' })));
						} else {
							const sheets = parseXlsx(content);
							if (sheets.find((entry) => entry.name === '评审基线')?.rows[1]?.[0] !== base) throw new Error('Excel 基线已变化');
							changes = (sheets.find((entry) => entry.name === '评审意见')?.rows || []).slice(1).filter((row) => row[1])
								.map(([id, action, comment, feature_id]) => ({ id, action, comment, feature_id }));
						}
					}
					const operations = ['accept', 'edit', 'move', 'add', 'delete', 'split', 'merge', 'conflict', 'required', 'optional', 'not_applicable', 'needs_evidence'];
					if (!Array.isArray(changes) || changes.some((item) => !item || !operations.includes(item.action) ||
						(item.action !== 'add' && !outline.items.some((row) => row.scenario_id === item.id)))) throw new Error('含无效的评审动作或场景编号');
					if (body.action === 'outline.apply') {
						assertWritable(projectId);
						const frozen = await requireFrozenModel(projectId);
						const reviewer = String(body.reviewer || '').trim();
						if (base !== body.digest || outline.source_ecsm_digest !== frozen.digest || !reviewer) throw new Error('评审基线已变化，或缺少评审人');
						const item = { ...outline, status: 'draft', decisions: [...(outline.decisions || []), ...changes.map((change) =>
							({ ...change, reviewer, decided_at: new Date().toISOString() }))] };
						item.items = outline.items.map((row) => {
							const related = changes.filter((change) => change.id === row.scenario_id);
							const category = related.findLast((change) => ['required', 'optional', 'not_applicable', 'needs_evidence'].includes(change.action));
							if (category && category.action !== 'required' && !String(category.comment || '').trim()) throw new Error('请填写范围调整理由');
							const title = String(related.find((change) => change.action === 'edit')?.comment || '').trim();
							const target = related.find((change) => change.action === 'move')?.feature_id;
							if (target && !outline.scope.includes(target)) throw new Error('目标功能不在本轮范围内');
							return { ...row, ...(category ? {
								classification: category.action, scope_reason: String(category.comment || '').trim(),
								required: ['required', 'needs_evidence'].includes(category.action)
							} : {}), ...(title ? { requirement: title } : {}), ...(target ? { group_id: target } : {}),
								...(related.some((change) => change.action === 'delete') ? { omitted: true } : {}),
								...(related.some((change) => change.action === 'accept') ? { omitted: false } : {}) };
						});
						const followUps = changes.filter((change) => ['split', 'merge', 'add', 'conflict'].includes(change.action));
						for (const change of followUps) if (!String(change.comment || '').trim()) throw new Error('请说明建议内容');
						if (followUps.length) {
							const issues = await loadArtifact(root, projectId, 'conflicts');
							const entries = followUps.flatMap((change) => {
								const scenario = outline.items.find((row) => row.scenario_id === change.id);
								return (scenario?.contract_refs || []).map((id) => ({
									id: 'ISS-' + crypto.randomUUID(), contract_id: id,
									kind: change.action === 'conflict' ? 'conflict' : 'design_review', reason: String(change.comment),
									evidence_refs: [], status: 'open', origin: change.id, reviewer
								}));
							});
							if (entries.length) await saveArtifact(root, projectId, 'conflicts', { ...issues, items: [...issues.items, ...entries] });
						}
						await archiveArtifact(root, projectId, 'outline');
						await saveArtifact(root, projectId, 'outline', { ...doc, items: [item] });
					}
					sendJson(res, 200, { ok: true, state: { digest: base, changes } });
					return;
				}
				case 'outline.view':
				case 'outline.save':
				case 'outline.approve': {
					const projectId = body.project;
					const [doc, points, cases, deferrals] = await Promise.all(['outline', 'points', 'cases', 'deferrals'].map((kind) => loadArtifact(root, projectId, kind)));
					const model = await loadModel(projectId);
					let state = doc;
					if (body.action !== 'outline.view') {
						assertWritable(projectId);
						if (body.version !== doc.version || body.model_digest !== model.digest) throw new Error('模型或大纲已变化，请刷新后重试');
						const frozen = await requireFrozenModel(projectId);
						let item;
						if (body.action === 'outline.save') {
							if (body.from_branches === true) {
								const branches = await loadArtifact(root, projectId, 'branches');
								const facts = frozen.inputs.facts;
								const factToFeature = new Map();
								for (const feature of frozen.inputs.features.items) {
									for (const ref of feature.fact_refs || []) factToFeature.set(ref, feature.feature_id);
								}
								const picked = await loadArtifact(root, projectId, 'tkr-selection');
								let tkr = null;
								if (picked.items.length) {
									if (picked.source_branches_digest !== branches.digest) throw new Error('选规记录对应当前分支清单已过期，请重新运行 tkr.select');
									const annotated = annotateSelection(picked.items);
									tkr = { ...annotated, selection_digest: digestOf(picked.items), bundle_ref: picked.bundle_ref, bundle_digest: picked.bundle_digest, pack_status: picked.pack_status };
								}
								item = buildOutlineFromBranches(frozen, branches.items, doc, { ...branchResolvers(facts.items, factToFeature), tkr });
							} else {
								item = buildOutline(frozen, body.scope, doc, body.budget);
							}
							item.environment = String(body.environment || '').trim();
							item.risk = String(body.risk || '').trim();
						} else {
							item = doc.items[0];
							if (await branchOutlineStale(projectId, item)) throw new Error(staleBranchOutlineMessage);
							if (!item || item.source_ecsm_digest !== frozen.digest || !item.items.length || item.pending?.length || item.empty?.length) {
								throw new Error('请基于已确认需求更新大纲草稿后再批准');
							}
							if (!String(body.reviewer || '').trim()) throw new Error('请填写评审人');
							item = { ...item, status: 'approved', reviewed_at: new Date().toISOString(), reviewer: String(body.reviewer || '').trim() };
						}
						await archiveArtifact(root, projectId, 'outline');
						state = await saveArtifact(root, projectId, 'outline', { ...doc, items: [item] });
					}
					const outline = state.items[0];
					const branchesStale = await branchOutlineStale(projectId, outline);
					const stale = Boolean(outline && (outline.source_ecsm_digest !== model.digest || branchesStale));
					const tkrPack = branchesStale && outline.tkr ? (await loadArtifact(root, projectId, 'tkr-selection')).pack : null;
					const factsForCov = await loadArtifact(root, projectId, 'facts');
					const covApprovals = outline ? approvalAudit(projectId, { points, cases }, new Set(factsForCov.items.map((f) => f.fact_id))) : null;
					const rows = outline ? outlineCoverage({ ...outline, digest: state.digest }, points, cases, deferrals.items, {
						quality: covApprovals?.quality,
						equivalenceDecisions: loadReviews(root, body.project).equivalence_decisions
					}) : [];
					const coverageSummary = outline ? summarizeCoverage(rows, model) : null;
					sendJson(res, 200, { ok: true, state: {
						version: state.version, digest: state.digest, model_digest: model.digest,
						features: outlineFeatures(model).map(({ feature_id, name }) => ({ id: feature_id, name })),
						stale, branchesStale, tkrPack, outline, rows, coverageSummary,
						outlineStatus: summarizeOutline(outline, stale),
						generatable: outline?.items.filter(generatableScenario).length || 0,
						points_current: !stale && points.source_outline_digest === state.digest && !!state.digest,
						cases_current: !stale && cases.source_points_digest === digestOf(points.items) && cases.source_ecsm_digest === model.digest
					} });
					return;
				}
				case 'tkr.verify':
				case 'tkr.select': {
					const projectId = body.project;
					const info = await findProject(config, projectId);
					const quality = info?.quality || {};
					const packName = String(body.pack || 'pilot_registry.v0.3.manifest.json');
					const bundle = loadBundle(packName);
					const { rules, errors } = loadRules(bundle);
					const report = {
						pack: packName, bundle_id: bundle.bundle_id, revision: bundle.revision, status: bundle.status,
						members: bundle.objects.length, loaded: rules.length, errors,
						bundle_digest: bundle.bundle_digest_sha256,
						digest_valid: digestFieldValid(bundle, 'bundle_digest_sha256'),
						approved_pack_members: loadBundle('approved_registry.v0.1.manifest.json').objects.length
					};
					if (body.action === 'tkr.verify') { sendJson(res, 200, { ok: true, state: report }); return; }
					assertWritable(projectId);
					const frozen = await requireFrozenModel(projectId);
					const [branches, points, states, uiLinks, design] = await Promise.all(
						['branches', 'points', 'states', 'ui-links', 'outline'].map((kind) => loadArtifact(root, projectId, kind)));
					const capabilities = quality.tkr_capabilities || [];
					if (!capabilities.length) throw new Error('项目未声明 quality.tkr_capabilities，无法派生能力画像');
					const policy = derivePolicy(projectId, currentModule(), quality);
					const entries = [];
					for (const capability of capabilities) {
						const { profile } = deriveProfile({ capability, branches: branches.items, points: points.items, states: states.items, uiLinks: uiLinks.items, frozen, outline: design.items[0], config: quality });
						const selection = makeSelection(profile, rules, bundle, policy, 'candidate_dry_run', { bundleErrors: errors });
						entries.push({ capability, profile, selection });
					}
					const annotated = annotateSelection(entries);
					const priorSelection = await loadArtifact(root, projectId, 'tkr-selection');
					await archiveArtifact(root, projectId, 'tkr-selection');
					const saved = await saveArtifact(root, projectId, 'tkr-selection', {
						version: priorSelection.version, items: entries.map(({ capability, profile, selection }) => ({ capability, profile, selection })),
						meta: { pack: packName, bundle_ref: bundle.bundle_id, bundle_digest: bundle.bundle_digest_sha256, pack_status: bundle.status,
							policy, policy_digest: policy.object_digest_sha256, source_ecsm_digest: frozen.digest, source_branches_digest: branches.digest,
							errors, mode: 'candidate_dry_run' }
					});
					sendJson(res, 200, { ok: true, state: { ...report, version: saved.version, digest: saved.digest,
						capabilities: annotated.capabilities.map(({ capability_id, name, profile_id, selection_id, status, matched_branches, applied_rules, not_applied_rules, gaps, findings }) =>
							({ capability_id, name, profile_id, selection_id, status, matched_branches, applied: applied_rules.length, excluded: not_applied_rules.length, gaps: gaps.length, findings: findings.length })),
						coverage_targets: [...annotated.byBranch.values()].reduce((sum, list) => sum + list.length, 0) } });
					return;
				}
				case 'conflicts.view':
				case 'conflict.save': {
					const projectId = body.project;
					const doc = await loadArtifact(root, projectId, 'conflicts');
					const active = await scopedEvidence(projectId).catch(() => null);
					const activeById = new Map((active?.items || []).map((entry) => [entry.id, entry]));
					let state = doc;
					if (body.action === 'conflict.save') {
						assertWritable(projectId);
						if (body.version !== doc.version) throw new Error('问题清单已变化，请刷新');
						const prior = doc.items.find((item) => item.id === body.id);
						if (body.id && !prior) throw new Error('找不到待处理的问题');
						let item;
						if (prior) {
							const conclusion = String(body.conclusion || '').trim();
							const reviewer = String(body.reviewer || '').trim();
							if (prior.status !== 'open' || !conclusion || !reviewer) throw new Error('请填写裁决结论与评审人');
							const refs = [...new Set(prior.evidence_refs || [])];
							const decisionSources = refs.map((id) => activeById.get(id));
							if (decisionSources.some((entry) => !entry?.sha256)) throw new Error('裁决引用的原文不在当前模块资料内，请先核对资料版本');
							item = { ...prior, conclusion, rationale: String(body.rationale || '').trim(), reviewer, status: 'resolved',
								decision_sources: decisionSources.map(({ id, sha256 }) => ({ id, sha256 })), resolved_at: new Date().toISOString() };
						} else {
							const contracts = await loadArtifact(root, projectId, 'contracts');
							const contract = contracts.items.find((item) => item.contract_id === body.contract_id);
							const refs = [...new Set(Array.isArray(body.evidence_refs) ? body.evidence_refs : [])];
							const kind = String(body.kind || 'conflict');
							const reason = String(body.reason || '').trim();
							if (!contract || !reason || !['conflict', 'missing_evidence', 'binding'].includes(kind) || (kind === 'conflict' && refs.length < 2)) {
								throw new Error('请选择需求并填写问题。资料冲突需要两条证据');
							}
							if (refs.some((ref) => !activeById.has(ref))) throw new Error('请选择当前模块资料范围内的证据');
							item = { id: 'ISS-' + crypto.randomUUID(), contract_id: contract.contract_id, kind, reason, evidence_refs: refs, status: 'open' };
							const related = contracts.items.find((entry) => entry.contract_id === body.related?.id && entry.contract_id !== contract.contract_id);
							if (related) item.related = { id: related.contract_id, title: related.title, expected: related.expected };
						}
						await archiveArtifact(root, projectId, 'conflicts');
						state = await saveArtifact(root, projectId, 'conflicts', { ...doc, items: [...doc.items.filter((entry) => entry.id !== item.id), item] });
					}
					const [points, cases] = await Promise.all(['points', 'cases'].map((kind) => loadArtifact(root, projectId, kind)));
					const [contracts, facts, evidence] = await Promise.all([
						loadArtifact(root, projectId, 'contracts'), loadArtifact(root, projectId, 'facts'),
						active
					]);
					const evidenceIds = new Set((evidence?.items || []).map((item) => item.id));
					const factsById = new Map(facts.items.map((item) => [item.fact_id, item]));
					const evidenceFor = (contract) => (contract.fact_refs || []).flatMap((id) => factsById.get(id)?.evidence_refs || []);
					const scenarioKey = (contract) => JSON.stringify([contract.feature_id, contract.condition?.trim(), contract.trigger?.trim()]);
					const scenarios = new Map();
					const overlaps = contractConflicts(contracts.items);
					for (const contract of contracts.items) {
						if (!contract.condition?.trim() || !contract.trigger?.trim() || !contract.expected?.trim()) continue;
						const key = scenarioKey(contract);
						if (!scenarios.has(key)) scenarios.set(key, []);
						scenarios.get(key).push(contract);
					}
					const suggestions = contracts.items.flatMap((contract) => {
						const findings = new Map();
						const suggest = (reason, refs = [], kind = 'missing_evidence', related = null) => {
							if (!state.items.some((item) => item.contract_id === contract.contract_id && item.reason === reason)) {
								findings.set(reason, { contract_id: contract.contract_id, kind, reason, related,
									evidence_refs: [...new Set(refs.filter((id) => evidenceIds.has(id)))] });
							}
						};
						const fields = [['condition', '前置条件'], ['trigger', '触发动作'], ['expected', '可观察预期']]
							.filter(([key]) => !contract[key]?.trim()).map(([, label]) => label);
						if (fields.length) suggest('合同待补充 · ' + fields.join('、'));
						if (!contract.fact_refs?.length) suggest('合同没有关联来源事实');
						for (const reason of overlaps.get(contract.contract_id) || []) suggest(reason, evidenceFor(contract));
						for (const id of contract.fact_refs || []) {
							const fact = factsById.get(id);
							const refs = fact?.evidence_refs || [];
							const missing = refs.filter((ref) => !evidenceIds.has(ref));
							if (!fact) suggest(id + ' · 找不到关联事实，请重新选择来源');
							else if (!refs.length) suggest(id + ' · 来源事实没有引用原文');
							else if (evidence && missing.length) suggest(id + ' · 当前资料范围找不到证据 ' + missing.join('、'), refs);
							if (fact && /待确认|待定|冲突|\bTBD\b/i.test(fact.statement)) {
								suggest(id + ' · 来源事实含待确认口径，请核对原文', refs);
							}
						}
						for (const other of scenarios.get(scenarioKey(contract)) || []) {
							if (contract.contract_id >= other.contract_id || !contract.expected?.trim() || contract.expected.trim() === other.expected.trim()) continue;
							const refs = [...new Set([...evidenceFor(contract), ...evidenceFor(other)].filter((id) => evidenceIds.has(id)))];
							suggest(`相同条件和动作的预期不同，请对照「${contract.title}」与「${other.title}」`, refs,
								refs.length >= 2 ? 'conflict' : 'missing_evidence', { id: other.contract_id, title: other.title, expected: other.expected });
						}
						return [...findings.values()];
					});
					const factQuestions = (await loadQuestionView(projectId)).document.items.filter((item) =>
						item.scope === 'ecsm' && item.status === 'open' && factsById.has(item.ref))
						.map((item) => ({ id: item.id, question: item.question, fact_id: item.ref,
							evidence_refs: (factsById.get(item.ref).evidence_refs || []).filter((id) => evidenceIds.has(id)) }));
					sendJson(res, 200, { ok: true, state: { ...state, suggestions, factQuestions, items: state.items.map((item) => {
						const affected = points.items.filter((point) => (point.contract_refs || []).includes(item.contract_id));
						const ids = new Set(affected.map((point) => point.point_id));
						return { ...item, points: affected.map((point) => ({ id: point.point_id, title: point.requirement })),
							cases: cases.items.filter((entry) => ids.has(entry.point_id)).map((entry) => ({ id: entry.case_id, title: entry.title })) };
					}) } });
					return;
				}
				case 'deferral.save': {
					assertWritable(body.project);
					const [points, outline, doc] = await Promise.all(['points', 'outline', 'deferrals'].map((kind) => loadArtifact(root, body.project, kind)));
					const reason = String(body.reason || '').trim();
					const scenario = outline.items[0]?.items.find((item) => item.scenario_id === body.scenario_id && (item.budget_exceeded || item.omitted || item.classification === 'needs_evidence'));
					const reviewer = String(body.reviewer || '').trim();
					const owner = String(body.owner || '').trim();
					if (body.outline_digest !== outline.digest || points.source_outline_digest !== outline.digest || !outline.digest ||
						(!scenario && !points.items.some((item) => item.point_id === body.point_id && item.review_status === 'approved')) || !reason || !reviewer || !owner) {
						throw new Error('请在当前测试设计中填写延期原因、责任人和评审人');
					}
					const impact = String(body.impact || '').trim();
					const entry = { point_id: body.point_id, scenario_id: scenario?.scenario_id, outline_digest: outline.digest, points_digest: digestOf(points.items), reason, impact, reviewer, owner, reviewed_at: new Date().toISOString() };
					const state = await saveArtifact(root, body.project, 'deferrals', { ...doc, items: [...doc.items.filter((item) => (item.scenario_id || item.point_id) !== (entry.scenario_id || entry.point_id)), entry] });
					sendJson(res, 200, { ok: true, state });
					return;
				}
				case 'contracts.approveAll': {
					assertWritable(body.project);
					const [doc, facts, features, evidence, conflicts] = await Promise.all([
						loadArtifact(root, body.project, 'contracts'),
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features'),
						scopedEvidence(body.project).catch(() => null),
						loadArtifact(root, body.project, 'conflicts')
					]);
					const states = loadStates(root, body.project);
					const approved = [];
					const blocked = [];
					const overlaps = contractConflicts(doc.items);
					for (let index = 0; index < doc.items.length; index += 1) {
						const item = doc.items[index];
						if (item.status === 'approved') continue;
						if (overlaps.has(item.contract_id)) {
							blocked.push({ id: item.contract_id, title: item.title, error: [...overlaps.get(item.contract_id)].join('；') });
							continue;
						}
						const conflict = conflicts.items.find((entry) => entry.status === 'open' && entry.contract_id === item.contract_id);
						if (conflict) { blocked.push({ id: item.contract_id, title: item.title, error: '存在未处理的冲突：' + (conflict.message || conflict.conflict_id || '') }); continue; }
						const missing = [!item.expected && '可观察预期'].filter(Boolean);
						if (missing.length) { blocked.push({ id: item.contract_id, title: item.title, error: '缺字段：' + missing.join('、') }); continue; }
						try {
							doc.items[index] = editContract(item, { ...item }, features.items, facts.items, evidence?.items || [], true, states.items);
							approved.push(item.contract_id);
						} catch (error) {
							blocked.push({ id: item.contract_id, title: item.title, error: error.message });
						}
					}
					if (approved.length) {
						await saveArtifact(root, body.project, 'contracts', doc);
						await refreshUiLinks(body.project).catch(() => null);
					}
					sendJson(res, 200, { ok: true, state: { approved, blocked, total: doc.items.length } });
					return;
				}
				case 'contracts.save': {
					assertWritable(body.project);
					const [doc, facts, features, evidence] = await Promise.all([
						loadArtifact(root, body.project, 'contracts'), loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features'), scopedEvidence(body.project).catch(() => null)
					]);
					if (body.approve && (await loadArtifact(root, body.project, 'conflicts')).items.some((item) => item.status === 'open' && item.contract_id === body.id)) {
						throw new Error('请先处理这条需求关联的冲突');
					}
					const index = doc.items.findIndex((item) => item.contract_id === body.id);
					if (body.id && index < 0) throw new Error('需求合同不存在');
					if (body.version !== undefined && body.version !== doc.version) throw new Error('需求合同已变化，请刷新');
					const item = editContract(doc.items[index], body.patch || {}, features.items, facts.items, evidence?.items || [], body.approve === true,
						loadStates(root, body.project).items, body.approve ? doc.items : []);
					if (index < 0) doc.items.push(item);
					else doc.items[index] = item;
					await saveArtifact(root, body.project, 'contracts', doc);
					await refreshUiLinks(body.project).catch(() => null);
					sendJson(res, 200, { ok: true, state: { item } });
					return;
				}
				case 'ecsm.repair': {
					assertWritable(body.project);
					const patch = body.patch || {};
					if (body.kind === 'fact' || body.kind === 'feature') {
						const kind = body.kind === 'fact' ? 'facts' : 'features';
						const doc = await loadArtifact(root, body.project, kind);
						const key = body.kind === 'fact' ? 'fact_id' : 'feature_id';
						const item = doc.items.find((entry) => entry[key] === body.id);
						if (!item) throw new Error('模型条目不存在');
						if (body.kind === 'fact') {
							const statement = String(patch.statement || '').trim();
							if (!statement) throw new Error('事实内容不能为空');
							const refs = [...new Set((Array.isArray(patch.evidence_refs) ? patch.evidence_refs : []).map(String))];
							if (refs.some((id) => !/^E-\d+$/.test(id))) throw new Error('请填写有效的证据编号，例如 E-0001');
							const evidence = await loadEvidenceAll(config, body.project, root).catch(() => null);
							if (evidence) {
								const ids = new Set(evidence.items.map((entry) => entry.id));
								const added = refs.filter((id) => !(item.evidence_refs || []).includes(id));
								if (added.some((id) => !ids.has(id))) throw new Error('新增的来源编号在当前证据库中不存在');
							}
							const features = await loadArtifact(root, body.project, 'features');
							const feature = features.items.find((entry) => entry.feature_id === patch.feature_id);
							if (patch.feature_id && !feature) throw new Error('功能点不存在');
							const assigned = features.items.filter((entry) => entry.fact_refs?.includes(item.fact_id));
							if (feature && !assigned.includes(feature)) {
								for (const owner of assigned) owner.fact_refs = owner.fact_refs.filter((id) => id !== item.fact_id);
								feature.fact_refs = [...(feature.fact_refs || []), item.fact_id];
								await saveArtifact(root, body.project, 'features', features);
							}
							Object.assign(item, { statement, evidence_refs: refs, review_status: 'candidate' });
						} else {
							const facts = await loadArtifact(root, body.project, 'facts');
							const ids = new Set(facts.items.map((fact) => fact.fact_id));
							item.fact_refs = (item.fact_refs || []).filter((id) => ids.has(id));
						}
						const { version, items, updatedAt, digest, ...meta } = doc;
						await saveArtifact(root, body.project, kind, { version, items, meta });
					} else if (body.kind === 'transition' || body.kind === 'state') {
						const doc = loadStates(root, body.project);
						const features = await loadArtifact(root, body.project, 'features');
						const feature = features.items.find((item) => item.feature_id === body.feature_id);
						if (!feature) throw new Error('功能点不存在');
						let machine = doc.items.find((item) => item.feature_id === feature.feature_id);
						if (!machine) {
							machine = { feature_id: feature.feature_id, name: feature.name, states: [], transitions: [], rejected: [] };
							doc.items.push(machine);
						}
						const parts = (value) => Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter(Boolean) : [];
						if (body.kind === 'state') {
							const name = String(patch.name || '').trim();
							if (!name || machine.states.some((state) => state.name === name)) throw new Error('请输入未使用的状态名称');
							let id = 1;
							while (machine.states.some((state) => state.state_id === `${feature.feature_id}.S${String(id).padStart(2, '0')}`)) id++;
							machine.states.push({ state_id: `${feature.feature_id}.S${String(id).padStart(2, '0')}`, name });
						} else {
							const ids = new Set(machine.states.map((item) => item.state_id));
							const trigger = String(patch.trigger || '').trim();
							if (!ids.has(patch.from) || !ids.has(patch.to) || !trigger) throw new Error('请选择起点、终点并填写触发条件');
							const prior = machine.transitions.find((item) => item.transition_id === body.id);
							if (body.id && !prior) throw new Error('转移不存在');
							let n = 1;
							while (machine.transitions.some((item) => item.transition_id === `${feature.feature_id}.T${String(n).padStart(2, '0')}`)) n++;
							const actions = parts(patch.actions);
							const names = loadBindings(root, body.project).items.filter((item) => item.status === 'bound' && item.kind === 'signal')
								.flatMap((item) => [item.subject?.name, item.target?.name]).filter(Boolean);
							const transition = { transition_id: prior?.transition_id || `${feature.feature_id}.T${String(n).padStart(2, '0')}`,
								from: patch.from, to: patch.to, trigger, conditions: parts(patch.conditions), actions,
								evidence_refs: prior?.evidence_refs || feature.fact_refs || [],
								unbound_signals: actions.filter((action) => /[A-Z][A-Za-z0-9_]{4,}/.test(action) && !names.some((name) => action.includes(name))) };
							if (prior) Object.assign(prior, transition);
							else machine.transitions.push(transition);
							if (Number.isInteger(body.rejected_index) && body.rejected_index >= 0) {
								machine.rejected?.splice(body.rejected_index, 1);
							}
						}
						machine.issues = validateState(machine);
						const { items, version, updatedAt, ...meta } = doc;
						saveStates(root, body.project, items, meta, { expectedVersion: version });
					} else throw new Error('未知修正类型');
					sendJson(res, 200, { ok: true, state: {} });
					return;
				}
				case 'ecsm.view': {
					const [facts, features, points, cases] = await Promise.all([
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'cases')
					]);
					const evidence = await scopedEvidence(body.project).catch(() => null);
					const contracts = await modelContracts(body.project, facts.items, features.items, evidence);
					const states = loadStates(root, body.project);
					const model = buildEcsm(root, body.project, { facts, features, states, bindings: loadBindings(root, body.project), points, cases, contracts });
					const current = currentEcsmVersion(root, body.project);
					const covered = points.items.length ? new Set(points.items.map((point) => point.transition_ref)) : null;
					const issues = modelIssues(model, evidence ? new Set(evidence.items.map((item) => item.id)) : null, covered);
					sendJson(res, 200, {
						ok: true,
						state: {
							model, issues,
							current,
							changedStateSources: changedStateSources(model, states),
							drifted: Boolean(current && current.digest !== model.digest),
							versions: ecsmVersions(root, body.project).map(({ version, digest, frozen_at }) => ({ version, digest, frozen_at }))
						}
					});
					return;
				}
				case 'ecsm.version': {
					const model = frozenModel(root, body.project, Number(body.version));
					if (!model) throw new Error('找不到该 ECSM 版本');
					sendJson(res, 200, { ok: true, state: { ...model, issues: modelIssues(model) } });
					return;
				}
				case 'ecsm.export':
				case 'ecsm.freeze': {
					const [points, cases] = await Promise.all(['points', 'cases'].map((kind) => loadArtifact(root, body.project, kind)));
					const live = await loadModel(body.project, { points, cases });
					const model = body.frozen === true ? frozenModel(root, body.project, body.version === undefined ? undefined : Number(body.version)) : live;
					if (!model) throw new Error('还没有冻结版本');
					if (body.action === 'ecsm.freeze') {
						assertWritable(body.project);
						if (!live.stats.features || !live.stats.facts) throw new Error('请先生成事实和功能点');
						const changed = changedStateSources(live, loadStates(root, body.project));
						if (changed.length) throw new Error(`${changed.join('、')}已更新，请重新推导状态后冻结产品模型`);
					}
					const record = body.action === 'ecsm.freeze' ? freezeEcsm(root, body.project, live) : null;
					const file = record
						? path.join(root, 'artifacts', body.project, currentModule(), 'ecsm-versions', `ecsm-v${record.version}-${record.digest.slice(0, 8)}.json`)
						: path.join(root, 'artifacts', body.project, currentModule(), body.frozen === true ? `ecsm-v${model.version}.json` : 'ecsm.json');
					if (!record) {
						await fs.mkdir(path.dirname(file), { recursive: true });
						await fs.writeFile(file, JSON.stringify(model, null, 1), 'utf8');
					}
					const stateDoc = loadStates(root, body.project);
					const stateIssues = stateDoc.items.reduce((sum, machine) => sum + (machine.issues || []).length, 0);
					const issueMachines = stateDoc.items
						.filter((machine) => (machine.issues || []).length)
						.map((machine) => ({ feature_id: machine.feature_id, count: machine.issues.length,
							codes: [...new Set(machine.issues.map((issue) => issue.code))] }));
					sendJson(res, 200, {
						ok: true,
						state: {
							file,
							digest: model.digest,
							stats: model.stats,
							version: record?.version || model.version || currentEcsmVersion(root, body.project)?.version || 0,
							frozen: Boolean(record),
							stateIssues: { count: stateIssues, machines: issueMachines.slice(0, 20) }
						}
					});
					return;
				}
				case 'ecsm.versions': {
					sendJson(res, 200, { ok: true, state: { current: currentEcsmVersion(root, body.project), versions: ecsmVersions(root, body.project) } });
					return;
				}
				case 'ecsm.impact': {
					const [points, cases] = await Promise.all([
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'cases')
					]);
					sendJson(res, 200, { ok: true, state: ecsmImpact(root, body.project, String(body.fact_id || ''), { points, cases, transitionId: String(body.transition_id || '') }) });
					return;
				}
				case 'impact.sourceChanges': {
					const [evidence, facts, points, cases] = await Promise.all([
						scopedEvidence(body.project).catch(() => ({ items: [] })),
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'cases')
					]);
					const evItems = evidence.items || [];
					const evIdsAll = new Set(evItems.map((e) => e.id));
					const evBySource = new Map();
					for (const e of evItems) {
						const src = String(e.source || '').trim();
						if (!src) continue;
						if (!evBySource.has(src)) evBySource.set(src, new Set());
						evBySource.get(src).add(e.id);
					}
					const traceFromEvIds = (evSet, includeOrphans = false) => {
						const affFacts = (facts.items || []).filter((f) => {
							const refs = f.evidence_refs || [];
							if (refs.some((id) => evSet.has(id))) return true;
							if (includeOrphans && refs.length > 0 && refs.some((id) => !evIdsAll.has(id))) return true;
							return false;
						});
						const affFactIds = new Set(affFacts.map((f) => f.fact_id));
						const affPoints = (points.items || []).filter((p) =>
							(p.fact_refs || []).some((id) => affFactIds.has(id)) || (p.source?.evidence_id && evSet.has(p.source.evidence_id))
						);
						const affPointIds = new Set(affPoints.map((p) => p.point_id));
						const affCases = (cases.items || []).filter((c) => affPointIds.has(c.point_id));
						return { affFacts, affPoints, affCases };
					};
					const sourcesSummary = [...evBySource.entries()].map(([src, evSet]) => {
						const { affFacts, affPoints, affCases } = traceFromEvIds(evSet, false);
						return {
							source: src,
							evidence_count: evSet.size,
							fact_count: affFacts.length,
							point_count: affPoints.length,
							case_count: affCases.length
						};
					}).sort((a, b) => b.case_count - a.case_count || b.point_count - a.point_count);
					const targetPath = String(body.path || '').trim();
					const targetEvIds = new Set(Array.isArray(body.evidence_ids) ? body.evidence_ids : []);
					if (targetPath) {
						const baseName = path.basename(targetPath);
						for (const [src, set] of evBySource.entries()) {
							if (src === targetPath || src.endsWith('/' + baseName) || path.basename(src) === baseName) {
								for (const id of set) targetEvIds.add(id);
							}
						}
					}
					const { affFacts, affPoints, affCases } = traceFromEvIds(targetEvIds, true);
					const affCaseIds = new Set(affCases.map((c) => c.case_id));
					const untouchedApproved = (cases.items || []).filter((c) => c.review_status === 'approved' && !affCaseIds.has(c.case_id)).length;
					sendJson(res, 200, {
						ok: true,
						state: {
							path: targetPath,
							sources_summary: sourcesSummary,
							affected_facts: affFacts.map((f) => ({ fact_id: f.fact_id, statement: String(f.statement || '').slice(0, 90) })),
							affected_points: affPoints.map((p) => ({ point_id: p.point_id, requirement: p.requirement || '', review_status: p.review_status || 'candidate' })),
							affected_cases: affCases.map((c) => ({ case_id: c.case_id, point_id: c.point_id, title: c.title || '', review_status: c.review_status || 'candidate' })),
							untouched_approved_cases: untouchedApproved,
							total_cases: (cases.items || []).length
						}
					});
					return;
				}
				case 'export.templates': {
					sendJson(res, 200, { ok: true, state: { templates: EXPORT_TEMPLATES, columns: CASE_COLUMN_KEYS } });
					return;
				}
				case 'package.freeze': {
					const model = await requireFrozenModel(body.project);
					const [points, cases, review] = await Promise.all(['points', 'cases', 'review'].map((kind) => loadArtifact(root, body.project, kind)));
					const status = await deliveryState(body.project, { points, cases, review }, model);
					const [design, delay, tkrSelection] = await Promise.all(['outline', 'deferrals', 'tkr-selection'].map((kind) => loadArtifact(root, body.project, kind)));
					const outline = design.items[0];
					status.outlineBranchesStale = await branchOutlineStale(body.project, outline);
					if (outline?.tkr?.selection_digest && outline.tkr.selection_digest !== digestOf(tkrSelection.items)) {
						throw new Error('大纲引用的 TKR 选规版本已变化，请用本轮选规重新确认大纲');
					}
					const factIdsForFreeze = new Set(model.inputs.facts.items.map((item) => item.fact_id));
					const allApprovals = approvalAudit(body.project, { points, cases }, factIdsForFreeze);
					const accounting = outline ? outlineCoverage({ ...outline, digest: design.digest }, points, cases, delay.items, {
						quality: allApprovals.quality,
						equivalenceDecisions: loadReviews(root, body.project).equivalence_decisions
					}) : [];
					status.deferralsPending = outline ? waitingDeferrals(delay.items).length : 0;
					const signedCases = deliveryCases(cases, accounting);
					status.approvals = signedCases.items.length === cases.items.length
						? allApprovals
						: approvalAudit(body.project, { points, cases: signedCases }, factIdsForFreeze);
					const blocker = deliveryBlocker({ points, cases: signedCases }, model, design, accounting, status);
					if (blocker) throw new Error(blocker.message);
					const info = await findProject(config, body.project);
					const moduleName = info?.modules?.find((item) => item.id === currentModule())?.name || currentModule();
					const evidenceIds = new Set(model.inputs.facts.items.flatMap((fact) => fact.evidence_refs || []));
					const resolvedMaterials = await resolveMaterials(body.project, currentModule()).catch(() => null);
					const evidence = resolvedMaterials?.evidence || await scopedEvidence(body.project).catch(() => null);
					const evidenceSnapshot = (evidence?.items || []).filter((item) => evidenceIds.has(item.id));
					const materialSnapshot = (resolvedMaterials?.rows || []).filter((row) => row.used)
						.map((row) => ({ path: row.path, content_version: row.content_version, usage: row.usage, tag_scope: row.tag_scope, items: row.items }));
					const record = freezePackage(root, body.project, String(body.note || ''), {
						model, points, cases: signedCases, review: status.reviewStale ? null : review, moduleName,
						materials: materialSnapshot,
						status: 'frozen', bench_verified: false, design_evidence_applicable: designEvidenceApplicable(),
						...(outline?.tkr?.selection_digest ? { tkrSelection } : {}),
						// 冻结包同时保存本轮 UI 关联与索引版本，导出后仍可追溯图文来源。
						uiLinks: loadUiLinks(root, body.project),
						uiIndex: (({ digest, builtAt, sources, version }) => ({ digest, builtAt, sources, version }))(loadUiIndex(root, body.project)),
						...(outline ? { outline, accounting, evidence: evidenceSnapshot } : {}),
						run: listRuns(root, body.project).at(-1) || null,
						approvals: status.approvals,
						project: body.project, module: currentModule()
					});
					sendJson(res, 200, { ok: true, state: record });
					return;
				}
				case 'package.export': {
					const packageId = String(body.package_id || '');
					const snapshot = readSnapshot(root, body.project, packageId);
					if (!snapshot) throw new Error('此交付包没有可导出的历史快照');
					const expOpts = {
						template: body.export_template || currentConfig().export_template || 'standard',
						columns: Array.isArray(body.export_columns) && body.export_columns.length ? body.export_columns : currentConfig().export_columns
					};
					// 冻结包已过交付门（全量裁决通过），这里只回填结论、不改快照行集。
					const caseRows = applyReviewExport(snapshot.cases.items, snapshot.approvals?.decisions || {}, true).items;
					const file = await exportCases(root, body.project, caseRows, snapshot.moduleName, `${snapshot.moduleName}-${currentModule()}-${packageId}`, snapshot.imagesDir, snapshot.cases.version, undefined, snapshot.accounting, expOpts);
					const bundle = body.bundle ? await exportDelivery(root, body.project, snapshot, file) : null;
					const download_url = exportDownloadUrl(bundle?.xlsx || file);
					const downloads = bundle ? [
						{ key: 'xlsx', label: 'Excel 用例', name: path.basename(bundle.xlsx), url: exportDownloadUrl(bundle.xlsx) },
						{ key: 'html', label: '图文 HTML', name: path.basename(bundle.html), url: exportDownloadUrl(bundle.html) },
						{ key: 'md', label: 'Markdown', name: path.basename(bundle.md), url: exportDownloadUrl(bundle.md) },
						{ key: 'json', label: '结构化 JSON', name: path.basename(bundle.json), url: exportDownloadUrl(bundle.json) }
					].filter((d) => d.url) : [{ key: 'xlsx', label: 'Excel 用例', name: path.basename(file), url: download_url }].filter((d) => d.url);
					sendJson(res, 200, { ok: true, state: { file, count: caseRows.length, ...(bundle || {}), download_url, downloads } });
					return;
				}
				case 'package.fork': {
					const record = forkPackage(root, body.project, String(body.note || ''));
					sendJson(res, 200, { ok: true, state: record });
					return;
				}
				case 'package.diff': {
					const packages = listPackages(root, body.project);
					const from = packages.find((item) => item.package_id === body.from);
					const current = currentPackage(root, body.project);
					const to = packages.find((item) => item.package_id === body.to)
						|| (current && current.status === 'draft' ? { ...current, artifacts: snapshotArtifacts(root, body.project) } : null);
					if (!from || !to) throw new Error('需要两个包：from / to');
					const changed = [];
					for (const name of new Set([...Object.keys(from.artifacts || {}), ...Object.keys(to.artifacts || {})])) {
						const before = from.artifacts?.[name];
						const after = to.artifacts?.[name];
						if (!before || !after) changed.push({ name, status: before ? 'removed' : 'added', before: before?.count ?? null, after: after?.count ?? null });
						else if (before.digest !== after.digest) changed.push({ name, status: before.count === after.count ? 'modified' : 'count_changed', before: before.count, after: after.count });
					}
					sendJson(res, 200, { ok: true, state: { from: from.package_id, to: to.package_id, changed } });
					return;
				}
				case 'package.list': {
					sendJson(res, 200, { ok: true, state: { current: currentPackage(root, body.project), packages: listPackages(root, body.project) } });
					return;
				}
				case 'binding.suggest': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					const facts = await loadArtifact(root, body.project, 'facts');
					if (facts.items.length === 0) throw new Error('先生成产品事实');
					const document = suggestBindings(info.dir, body.project, root, facts, { source_facts_digest: digestOf(facts.items), enabledSources: enabledProtocolSources() });
					await refreshQuestions(body.project).catch(() => null);
					sendJson(res, 200, { ok: true, state: { stats: bindingStats(document), version: document.version } });
					return;
				}
				case 'binding.list': {
					const document = loadBindings(root, body.project);
					sendJson(res, 200, { ok: true, state: { document, stats: bindingStats(document) } });
					return;
				}
				case 'binding.confirm': {
					assertWritable(body.project);
					const document = confirmBinding(root, body.project, String(body.binding_id || ''), Number(body.candidate) || 0);
					sendJson(res, 200, { ok: true, state: { stats: bindingStats(document) } });
					return;
				}
				case 'binding.manual': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					const design = designState(info.dir, body.project, root);
					if (!design.available) throw new Error('设计稿还没解析，无法按节点 id 绑定');
					const requested = String(body.node_id || '').trim();
					const [sourceName, nodeId] = requested.includes('/') ? requested.split('/', 2) : [body.source || '', requested];
					if (nodeId === '') throw new Error('需要 node_id');
					const candidates = layerSources(root, body.project)
						.filter((source) => !sourceName || source.id === sourceName || source.name === sourceName)
						.filter((source) => previewNode(source, nodeId));
					if (candidates.length > 1) throw new Error('节点出现在多份设计稿，请输入 设计稿名/GUID');
					const sourceId = candidates[0]?.id || sourceName || design.sources[0].logical_file_id;
					const detail = designNode(design.store, sourceId, nodeId);
					if (!detail || detail.status === 'error' || !detail.node_id) {
						throw new Error(`设计节点不存在：${nodeId}`);
					}
					const document = manualBinding(root, body.project, String(body.binding_id || ''), {
						node_id: detail.node_id || nodeId,
						source_id: sourceId,
						name: detail.name || '',
						page: detail.page_id || '',
						board: detail.board_id || ''
					});
					sendJson(res, 200, { ok: true, state: { stats: bindingStats(document) } });
					return;
				}
				case 'binding.reject': {
					assertWritable(body.project);
					const current = loadBindings(root, body.project);
					const entry = current.items.find((item) => item.binding_id === String(body.binding_id || ''));
					const rejected = body.rejected && typeof body.rejected === 'object' ? body.rejected
						: (body.candidate !== undefined ? entry?.candidates?.[Number(body.candidate)] : null) || null;
					const document = rejectBinding(root, body.project, String(body.binding_id || ''), rejected);
					sendJson(res, 200, { ok: true, state: { stats: bindingStats(document) } });
					return;
				}
				case 'design.openAuthorize': {
					// Network to pixso.cn can be flaky; when registration is impossible but
					// a client already exists, still hand out the authorize URL.
					// The DSH webview blocks window.open for external origins, so the
					// browser is launched from the host process instead.
					const callback = `http://127.0.0.1:${OAUTH_PORT}/callback`;
					let url;
					try {
						url = await startPixsoOAuth(root, callback);
					} catch (error) {
						sendJson(res, 200, { ok: true, state: { opened: false, error: error instanceof Error ? error.message : String(error), url: '' } });
						return;
					}
					const platform = process.platform;
					const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'explorer' : 'xdg-open';
					try {
						await run(command, [url], { timeout: 10000 });
						sendJson(res, 200, { ok: true, state: { url, opened: true, command } });
					} catch (error) {
						sendJson(res, 200, { ok: true, state: { url, opened: false, command, error: error instanceof Error ? error.message : String(error) } });
					}
					return;
				}
				case 'design.oauthStatus': {
					const stored = await loadPixsoToken(root).catch(() => null);
					const listening = oauthListening();
					sendJson(res, 200, {
						ok: true,
						state: {
							hasToken: Boolean(stored?.access_token),
							clientRegistered: Boolean(stored?.client_id),
							redirectUri: stored?.redirect_uri || '',
							pending: Boolean(stored?.pending),
							lastCallback: stored?.last_callback || null,
							callbackListening: listening
						}
					});
					return;
				}
				case 'design.oauthUrl': {
					const redirectUri = `http://127.0.0.1:${OAUTH_PORT}/callback`;
					const url = await startPixsoOAuth(root, redirectUri);
					sendJson(res, 200, { ok: true, state: { url } });
					return;
				}
				case 'ui.build': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					if (info.readonly) throw new Error('请选择可编辑的项目');
					const index = buildUiIndex(info.dir, body.project, root, { sources: await moduleLayerSources(body) });
					sendJson(res, 200, { ok: true, state: { stats: index.stats, digest: index.digest, builtAt: index.builtAt, sources: index.sources } });
					return;
				}
				case 'ui.state': {
					sendJson(res, 200, { ok: true, state: uiState(root, body.project) });
					return;
				}
				case 'ui.objects': {
					const index = loadUiIndex(root, body.project);
					if (!index.digest) throw new Error('还没有 UI 索引');
					sendJson(res, 200, { ok: true, state: queryUi(index, body) });
					return;
				}
				case 'ui.match': {
					const index = loadUiIndex(root, body.project);
					if (!index.digest) throw new Error('还没有 UI 索引');
					sendJson(res, 200, { ok: true, state: matchUi(index, { text: body.text, name: body.name, roleHint: body.role, stateHint: body.state, themeHint: body.theme, source: body.source }, { projectDir: path.join(root, 'projects', body.project), purpose: body.purpose || 'reference', source: body.source, exclude: body.exclude }) });
					return;
				}
				case 'ui.variants': {
					const index = loadUiIndex(root, body.project);
					if (!index.digest) throw new Error('还没有 UI 索引');
					sendJson(res, 200, { ok: true, state: uiVariants(index, String(body.id || '')) });
					return;
				}
				case 'ui.links': {
					sendJson(res, 200, { ok: true, state: loadUiLinks(root, body.project) });
					return;
				}
				case 'ui.links.derive': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					const result = await refreshUiLinks(body.project, { figures: body.figures === true });
					sendJson(res, 200, { ok: true, state: result || { stats: {} } });
					return;
				}
				case 'ui.link.save': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					const [facts, contracts, points, cases] = await Promise.all(['facts', 'contracts', 'points', 'cases'].map((kind) => loadArtifact(root, body.project, kind)));
					validateUiDecision(root, body.project, info.dir, {
						subject: body.subject, purpose: body.purpose, target: body.target || null,
						status: body.status || 'confirmed'
					}, { facts, contracts, points, cases });
					const document = recordUiDecision(root, body.project, {
						subject: body.subject, purpose: body.purpose, target: body.target || null,
						status: body.status || 'confirmed', rejected_ui_id: body.rejected_ui_id
					});
					sendJson(res, 200, { ok: true, state: { items: document.items.length } });
					return;
				}
				case 'ui.propagate': {
					// 一次纠正：预览或应用，只传给有继承证据或真实合同/测试点/用例关系的下游。
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					const priorLink = loadUiLinks(root, body.project).items.find((item) =>
						item.subject.kind === body.subject?.kind && item.subject.id === body.subject?.id && item.purpose === body.purpose);
					if (!priorLink) throw new Error('原关联不存在');
					const [facts, contracts, points, cases] = await Promise.all(['facts', 'contracts', 'points', 'cases'].map((kind) => loadArtifact(root, body.project, kind)));
					if (body.preview !== true && body.status !== 'rejected' && body.target) {
						validateUiDecision(root, body.project, info.dir, {
							subject: body.subject, purpose: body.purpose, target: body.target, status: 'confirmed'
						}, { facts, contracts, points, cases });
					}
					if (body.status !== 'rejected' && body.preview !== true) {
						recordUiDecision(root, body.project, { subject: body.subject, purpose: body.purpose, target: body.target, status: 'confirmed' });
					}
					const document = propagateUi(root, body.project, {
						from_subject: body.subject, purpose: body.purpose, target: body.target,
						old_ui_id: body.old_ui_id || priorLink.ui_id || '',
						documents: { contracts, points, cases },
						preview: body.preview === true, baseline: body.baseline || ''
					});
					const refreshed = body.figures === true && !document.conflict && body.preview !== true
						? await refreshUiLinks(body.project, { figures: true }).catch(() => null) : null;
					sendJson(res, 200, { ok: true, state: {
						items: document.items.length, affected: document.affected || 0,
						preview: document.preview === true || undefined, conflict: document.conflict || undefined,
						baseline: document.baseline || undefined,
						affected_items: (document.affected_items || []).slice(0, 50),
						figures: refreshed?.summary || null
					} });
					return;
				}
				case 'ui.coverage': {
					const [contracts, points, cases] = await Promise.all(['contracts', 'points', 'cases'].map((kind) => loadArtifact(root, body.project, kind)));
					sendJson(res, 200, { ok: true, state: uiCoverage(root, body.project, { contracts, points, cases }) });
					return;
				}
				case 'ui.figures': {
					assertWritable(body.project);
					const info = await findProject(config, body.project);
					if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					const index = loadUiIndex(root, body.project);
					if (!index.digest) throw new Error('还没有 UI 索引');
					const links = loadUiLinks(root, body.project);
					const cases = await loadArtifact(root, body.project, 'cases');
					const targets = body.id ? cases.items.filter((item) => item.case_id === body.id) : cases.items;
					const allowedDesigns = await moduleDesignRevisions(body.project);
					let built = 0;
					for (const item of targets) built += (await attachCaseFigures({ projectDir: info.dir, index, links, caseItem: item, allowedDesigns })).length;
					const { items, version, updatedAt, digest, ...meta } = cases;
					await saveArtifact(root, body.project, 'cases', { version, items, meta });
					sendJson(res, 200, { ok: true, state: { cases: targets.length, figures: built } });
					return;
				}
				case 'ui.boards': {
					const index = loadUiIndex(root, body.project);
					sendJson(res, 200, { ok: true, state: { boards: index?.boards || [], pages: index?.pages || [], selected: currentConfig().design_boards || [] } });
					return;
				}
				case 'ui.visualMatchBoard': {
					const index = loadUiIndex(root, body.project);
					if (!index?.digest) throw new Error('还没有 UI 索引');
					const manifest = buildBoardSoMManifest(index, String(body.board_id || ''));
					const subjects = Array.isArray(body.subjects) ? body.subjects.filter(Boolean) : [];
					let matches = [];
					if (subjects.length && manifest.boxes.length) {
						const model = pickModel(body);
						if (model) {
							const boxLines = manifest.boxes.map((b) => `[${b.num}] name="${b.name}" comp="${b.component}" nearby="${b.nearby_text}" (${b.x},${b.y})`).join('\n');
							const subLines = subjects.map((s, i) => `${i + 1}. ${typeof s === 'string' ? s : (s.name || s.key || '')}`).join('\n');
							const prompt = `你是车载 UI 图标/控件对齐助手。下面是画板「${manifest.board_name}」中已编号的控件清单：\n${boxLines}\n\n请把以下测试对象匹配到最准确的编号：\n${subLines}\n\n输出 JSON：{"matches":[{"key":"测试对象原名","num":1,"reason":"依据"}]}`;
							const parsed = parseJson(await author(model, prompt, 2000).catch(() => ''));
							const byNum = new Map(manifest.boxes.map((b) => [b.num, b]));
							matches = (Array.isArray(parsed?.matches) ? parsed.matches : [])
								.map((m) => ({ ...m, ui_id: byNum.get(Number(m.num))?.ui_id || '' }))
								.filter((m) => m.ui_id);
						}
					}
					sendJson(res, 200, { ok: true, state: { manifest, matches } });
					return;
				}
				case 'design.jsdesign.status': {
					const targetKey = body.scope === 'pool' ? POOL_DESIGN_KEY : String(body.project || '');
					const connected = Boolean(jsDesignBridge.lastSeen && Date.now() - jsDesignBridge.lastSeen < 10000);
					const importedSources = targetKey ? layerSources(root, targetKey).map((source) => ({
						id: source.id, name: source.name, revision: source.revision || '', fileKey: source.fileKey || '', kind: source.kind || '', provider: source.provider || 'pixso'
					})) : [];
					sendJson(res, 200, {
						ok: true,
						state: {
							connected,
							status: connected ? (jsDesignBridge.document ? 'ready' : 'no_document') : 'disconnected',
							url: oauthListening() ? `http://127.0.0.1:${OAUTH_PORT}` : '',
							fixedPort: OAUTH_PORT,
							lastSeen: jsDesignBridge.lastSeen || 0,
							sessionId: jsDesignBridge.sessionId || '',
							document: connected ? jsDesignBridge.document : null,
							importedSources,
							...(!connected ? { hint: '请在即时设计中通过开发者模式加载 cts-agent/jsdesign-plugin，填入本工作台地址并点「连接」。' } : {})
						}
					});
					return;
				}
				case 'design.jsdesign.import': {
					const isPool = body.scope === 'pool';
					const targetKey = isPool ? POOL_DESIGN_KEY : String(body.project || '');
					let info = null;
					if (!isPool) {
						assertWritable(body.project);
						info = await findProject(config, body.project);
						if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					}
					if (!jsDesignBridge.lastSeen || Date.now() - jsDesignBridge.lastSeen >= 10000) {
						throw new Error('即时设计桥接插件未连接，请先在即时设计中运行 cts-agent/jsdesign-plugin');
					}
					const cmdId = `jsd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
					const data = await new Promise((resolve, reject) => {
						const timer = setTimeout(() => {
							jsDesignBridge.waiters.delete(cmdId);
							reject(new Error('等待即时设计插件回传超时（120s），请确认插件窗口保持打开'));
						}, 120000);
						jsDesignBridge.waiters.set(cmdId, {
							resolve: (val) => { clearTimeout(timer); resolve(val); },
							reject: (err) => { clearTimeout(timer); reject(err); }
						});
						jsDesignBridge.pendingCmds.push({ cmd_id: cmdId, op: 'dump_all', includeShots: body.includeShots === true });
					});
					const rawDoc = data?.document || jsDesignBridge.document || { name: '即时设计原型', fileKey: `jsd:${Date.now()}`, pages: [] };
					const selectedSet = Array.isArray(body.pages) && body.pages.length ? new Set(body.pages.map(String)) : null;
					const rawTrees = Array.isArray(data?.pageTrees) ? data.pageTrees : [];
					const pageTrees = selectedSet ? rawTrees.filter((p) => selectedSet.has(String(p.id))) : rawTrees;
					if (!pageTrees.length) throw new Error('即时设计未返回任何页面节点');
					const doc = { ...(selectedSet ? { ...rawDoc, pages: (rawDoc.pages || []).filter((p) => selectedSet.has(String(p.id))) } : rawDoc), provider: 'jsdesign' };
					const sourceId = saveMcpDesign(root, targetKey, doc, pageTrees, null);
					let shotsSaved = 0;
					const shotDir = info ? info.dir : poolDesignDir();
					const srcObj = layerSources(root, targetKey).find((s) => s.id === sourceId) || { id: sourceId, name: doc.name, fileKey: doc.fileKey || '', provider: 'jsdesign', revision: '' };
					const screenshots = data?.screenshots && typeof data.screenshots === 'object' ? data.screenshots : {};
					for (const [nodeId, b64] of Object.entries(screenshots)) {
						if (!b64) continue;
						try {
							const boxNode = previewNode(srcObj, nodeId)?.node;
							const cleanPng = normalizeJsDesignPng(Buffer.from(String(b64), 'base64'), boxNode?.width, boxNode?.height);
							const outFile = previewFile(shotDir, srcObj, nodeId).file;
							await fs.mkdir(path.dirname(outFile), { recursive: true });
							await fs.writeFile(outFile, cleanPng);
							shotsSaved += 1;
						} catch {}
					}
					if (info) {
						await rememberDesignSource(info, body.project, body.module ? resolveModule(info, body.module) : currentModule(), srcObj);
					}
					const uiIdx = info ? buildUiIndex(info.dir, body.project, root) : null;
					const totalNodes = pageTrees.reduce((sum, p) => sum + (p.nodes?.length || 0), 0);
					sendJson(res, 200, {
						ok: true,
						state: {
							sourceId,
							source: doc.name,
							document: doc,
							pages: pageTrees.length,
							nodes: totalNodes,
							shots: shotsSaved,
							objects: uiIdx?.objects?.length || 0
						}
					});
					return;
				}
				case 'design.mcp': {
					const resolved = await pixsoToken(config);
					const wantLocal = body.mode === 'local';
					const customSetting = readPixsoMcpSetting();
					const url = wantLocal
						? (isRemote(customSetting.url) ? DEFAULT_URL : customSetting.url)
						: (customSetting.source !== 'default'
							? customSetting.url
							: (resolved.token ? REMOTE_URL : DEFAULT_URL));
					const token = wantLocal ? '' : resolved.token;
					const client = new PixsoMcp(url, 10000, token);
					const importedSources = layerSources(root, body.project ? String(body.project) : POOL_DESIGN_KEY).map((source) => ({
						id: source.id, name: source.name, revision: source.revision || '', fileKey: source.fileKey || '', kind: source.kind || '', provider: source.provider || 'pixso'
					}));
					try {
						await client.connect();
						let tools = [];
						let document = null;
						try {
							tools = await client.listTools();
						} catch {
							tools = [];
						}
						document = await inspectMcpDocument(client);
						const status = document ? 'ready' : 'no_document';
						sendJson(res, 200, {
							ok: true,
							state: {
								url,
								mode: /^https:/.test(url) ? 'remote' : 'local',
								connected: true,
								status,
								token: token ? resolved.source : 'none',
								oauth: await loadPixsoToken(root).then((value) => ({
									hasToken: Boolean(value?.access_token),
									lastCallback: value?.last_callback || null
								})).catch(() => null),
								server: client.serverInfo,
								tools: tools.map((tool) => tool.name),
								document,
								importedSources,
								...(status === 'no_document' ? {
									hint: 'Pixso 本地 MCP 已连接，但当前未打开设计稿页签；请在 Pixso 客户端打开对应原型文件后点「刷新」'
								} : {})
							}
						});
					} catch (error) {
						sendJson(res, 200, {
							ok: true,
							state: {
								url,
								mode: /^https:/.test(url) ? 'remote' : 'local',
								connected: false,
								status: 'disconnected',
								token: token ? resolved.source : 'none',
								importedSources,
								error: error instanceof Error ? error.message : String(error),
								wwwAuthenticate: error?.wwwAuthenticate || '',
								hint: error?.code === 'PIXSO_UNAUTHORIZED'
									? '云端需 OAuth 2.1 或访问令牌：https://pixso.cn/developer/zh/mcp/remote-mcp.html'
									: '本地需开启 Pixso 桌面端并启用 Local MCP（默认 3667 端口）'
							}
						});
					}
					return;
				}
				case 'design.render': {
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const link = String(body.link || '');
					// A Pixso link carries both the file key and the node id:
					// https://pixso.cn/app/design/<fileKey>?item-id=<guid>
					const linkMatch = link.match(/\/app\/design\/([^/?#]+)/);
					const fileKey = String(body.file_key || body.fileKey || (linkMatch ? linkMatch[1] : ''));
					const itemMatch = link.match(/item-id=([^&]+)/);
					const guid = String(body.guid || body.node_id || (itemMatch ? decodeURIComponent(itemMatch[1]) : ''));
					if (guid === '' && fileKey === '') throw new Error('需要节点 guid 或 Pixso 图层链接');
					const resolved = await pixsoToken(config);
					const customSetting = readPixsoMcpSetting();
					const url = customSetting.source !== 'default'
						? customSetting.url
						: (resolved.token ? REMOTE_URL : DEFAULT_URL);
					const token = resolved.token;
					const client = new PixsoMcp(url, 120000, token);
					await client.connect();
					let shot;
					try {
						shot = await client.screenshot(guid, { fileKey, link, remote: /^https:/.test(url) });
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						if (message.includes('-32008') || message.includes('Access to this design file is denied')) {
							throw new Error('Pixso 拒绝了访问：当前授权账号对这个设计文件没有查看权限。请用同一账号在 Pixso 打开该文件，或把它复制/保存到你的空间后再用新链接。');
						}
						if (message.includes('-32004') || message.includes('file not found')) {
							throw new Error('文件不存在：检查链接里的 fileKey 是否正确，或文件已被删除。');
						}
						throw error;
					}
					const dir = path.join(info.dir, 'design', 'images');
					const file = await savePng(dir, guid.replace(/[^0-9A-Za-z_-]/g, '_'), shot.buffer);
					let dslFile = null;
					if (body.dsl === true) {
						const text = await client.dsl(guid, { fileKey, link });
						dslFile = path.join(dir, `${guid.replace(/[^0-9A-Za-z_-]/g, '_')}.dsl.json`);
						await fs.writeFile(dslFile, text, 'utf8');
					}
					sendJson(res, 200, { ok: true, state: { file, bytes: shot.buffer.length, mimeType: shot.mimeType, dsl: dslFile } });
					return;
				}
				case 'design.layerPages': {
					const targetKey = !body.project || body.project === POOL_DESIGN_KEY ? POOL_DESIGN_KEY : body.project;
					const sources = await moduleLayerSources(body);
					const grouped = sources.map((source) => ({
						id: source.id,
						name: source.name,
						file: source.file,
						provider: source.provider || 'pixso',
						revision: source.revision,
						pages: layerPagesOfFile(source.db, source.id)
					}));
					const flat = grouped.flatMap((group) => group.pages);
					const removed = [...removedDesigns(root, targetKey)].map(([id, name]) => ({ id, name }));
					sendJson(res, 200, { ok: true, state: { sources: grouped, pages: flat, removed } });
					return;
				}
				case 'design.sourceVisibility': {
					const isPool = body.project === POOL_DESIGN_KEY;
					const targetKey = isPool ? POOL_DESIGN_KEY : body.project;
					const info = isPool ? { id: POOL_DESIGN_KEY, dir: poolDesignDir(), readonly: false } : await findProject(config, body.project);
					if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					if (!isPool) assertWritable(body.project);
					if (previewJobs.get(targetKey)?.running) throw new Error('请等待设计稿导入或截图缓存完成');
					const source = layerSources(root, targetKey, true).find((entry) => entry.id === body.source);
					if (!source) throw new Error('设计稿不存在');
					if (body.restore !== true) deletePreviewCache(root, targetKey, info.dir, source);
					setDesignRemoved(root, targetKey, source, body.restore !== true);
					previewJobs.delete(targetKey);
					sendJson(res, 200, { ok: true, state: designState(info.dir, targetKey, root) });
					return;
				}
				case 'design.nodeInfo': {
					const targetKey = !body.project || body.project === POOL_DESIGN_KEY ? POOL_DESIGN_KEY : body.project;
					const info = layerNodeInfo(root, targetKey, String(body.id || ''), String(body.source || ''), await moduleLayerSources(body));
					if (!info) throw new Error('节点不存在');
					sendJson(res, 200, { ok: true, state: info });
					return;
				}
				case 'design.layerChildren': {
					const targetKey = !body.project || body.project === POOL_DESIGN_KEY ? POOL_DESIGN_KEY : body.project;
					const parent = String(body.parent || '');
					if (parent === '') throw new Error('需要 parent');
					sendJson(res, 200, { ok: true, state: { children: layerChildren(root, targetKey, parent, String(body.source || ''), await moduleLayerSources(body)) } });
					return;
				}
				case 'design.importLibrary': {
					// Pull every component of the open file: export PNG + write an index
					// that later becomes design evidence.
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const url = configuredPixsoMcpUrl();
					const client = new PixsoMcp(url, 120000);
					await client.connect();
					const tools = await client.listTools();
					if (!tools.some((tool) => tool.name === 'get_all_components')) throw new Error('当前 MCP 不支持 get_all_components');
					const parseAll = (text) => {
						const values = [];
						let depth = 0; let start = -1; let inStr = false; let esc = false;
						for (let index = 0; index < text.length; index += 1) {
							const ch = text[index];
							if (inStr) {
								if (esc) esc = false;
								else if (ch === '\\') esc = true;
								else if (ch === '"') inStr = false;
								continue;
							}
							if (ch === '"') { inStr = true; continue; }
							if (ch === '[' || ch === '{') { if (depth === 0) start = index; depth += 1; }
							else if (ch === ']' || ch === '}') {
								depth -= 1;
								if (depth === 0 && start >= 0) {
									try { values.push(JSON.parse(text.slice(start, index + 1))); } catch { /* skip */ }
									start = -1;
								}
							}
						}
						return values;
					};
					const listed = await client.callTool('get_all_components', {});
					const text = (listed.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('');
					const components = parseAll(text).flatMap((value) => (Array.isArray(value) ? value : [value]))
						.filter((item) => item && item.node_id && item.name);
					const pageFilter = String(body.page || '');
					const pool = pageFilter ? components.filter((item) => (item.containing_frame?.pageName || '') === pageFilter) : components;
					const limit = Math.min(300, Number(body.limit) || 40);
					const scale = Number(body.scale) || 1;
					const fileKey = components[0]?.file_key || 'unknown';
					const rootDir = path.join(info.dir, 'design', 'library', String(fileKey).replace(/[^0-9A-Za-z_-]/g, '_'));
					await fs.mkdir(rootDir, { recursive: true });
					let index = {};
					try {
						index = JSON.parse(await fs.readFile(path.join(rootDir, 'index.json'), 'utf8'));
					} catch {
						index = { fileKey, at: null, components: {} };
					}
					const rendered = [];
					const failed = [];
					const skipped = [];
					for (const item of pool) {
						// Already-exported entries must not consume the batch budget,
						// otherwise a second run keeps skipping the same first N.
						if (rendered.length + failed.length >= limit) break;
						const nodeId = String(item.node_id);
						const safeName = `${(item.containing_frame?.pageName || 'page')}__${item.name}`.replace(/[\s/\\:*?"<>|]/g, '_').slice(0, 80);
						const file = path.join(rootDir, `${safeName}__${nodeId.replace(/[^0-9A-Za-z_-]/g, '_')}.png`);
						if (fsSync.existsSync(file)) {
							skipped.push(nodeId);
							index.components[nodeId] = { ...(index.components[nodeId] || {}), name: item.name, page: item.containing_frame?.pageName || '', file: toPosix(path.relative(info.dir, file)), width: item.min_node_width, height: item.min_node_height, componentKey: item.component_key };
							continue;
						}
						try {
							const exported = await client.callTool('get_export_image', {
								guid: nodeId,
								exportSettings: { constraint: { type: 1, value: scale }, imageType: 1 }
							});
							const payload = (exported.content || []).find((block) => block.type === 'text')?.text || '';
							const match = payload.match(/https?:\/\/[^\s"']+?\.png/);
							if (!match) throw new Error('导出未返回图片地址');
							const response = await fetch(match[0]);
							if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}`);
							const buffer = Buffer.from(await response.arrayBuffer());
							await fs.mkdir(path.dirname(file), { recursive: true });
							await fs.writeFile(file, buffer);
							index.components[nodeId] = { name: item.name, page: item.containing_frame?.pageName || '', file: toPosix(path.relative(info.dir, file)), width: item.min_node_width, height: item.min_node_height, componentKey: item.component_key, bytes: buffer.length };
							rendered.push({ nodeId, name: item.name, page: item.containing_frame?.pageName || '', bytes: buffer.length });
						} catch (error) {
							failed.push({ nodeId, name: item.name, error: error instanceof Error ? error.message : String(error) });
						}
					}
					index.at = new Date().toISOString();
					index.fileKey = fileKey;
					index.pages = [...new Set(Object.values(index.components).map((entry) => entry.page))].sort();
					await fs.writeFile(path.join(rootDir, 'index.json'), JSON.stringify(index, null, 1), 'utf8');
					const md = ['# 组件库索引', '', `文件：${fileKey}`, `组件数：${Object.keys(index.components).length}`, '', '| 页面 | 组件 | 尺寸 | 文件 |', '| --- | --- | --- | --- |', ...Object.values(index.components).map((entry) => `| ${entry.page} | ${entry.name} | ${Math.round(entry.width || 0)}×${Math.round(entry.height || 0)} | ${entry.file} |`)].join('\n');
					await fs.writeFile(path.join(rootDir, 'components.md'), md, 'utf8');
					sendJson(res, 200, { ok: true, state: { total: components.length, pool: pool.length, rendered: rendered.length, skipped: skipped.length, failed: failed.length, dir: toPosix(path.relative(info.dir, rootDir)), samples: rendered.slice(0, 3), errors: failed.slice(0, 3) } });
					return;
				}
				case 'design.componentDetail': {
					// Fetch one node's DSL, flatten it with absolute coordinates, cache it.
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const nodeId = String(body.nodeId || body.node_id || '');
					if (nodeId === '') throw new Error('需要 nodeId');
					const cacheDir = path.join(info.dir, 'design', 'details');
					const cacheFile = path.join(cacheDir, `${nodeId.replace(/[^0-9A-Za-z_-]/g, '_')}.json`);
					if (body.cache !== false && fsSync.existsSync(cacheFile)) {
						const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
						sendJson(res, 200, { ok: true, state: { ...cached, cached: true } });
						return;
					}
					// Prefer the compiled index: it works offline and for every .pix,
					// not just the file currently open in Pixso.
					if (body.dsl !== true) {
						const local = layerDetailLocal(root, body.project, nodeId);
						if (local) {
							local.engine = 'local';
							await fs.mkdir(cacheDir, { recursive: true });
							await fs.writeFile(cacheFile, JSON.stringify(local, null, 1), 'utf8');
							sendJson(res, 200, { ok: true, state: { ...local, cached: false } });
							return;
						}
					}
					const url = configuredPixsoMcpUrl();
					const client = new PixsoMcp(url, 120000);
					await client.connect();
					const result = await client.callTool('get_node_dsl', { guid: nodeId, simplify: false });
					const text = (result.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('');
					let dsl;
					try {
						dsl = JSON.parse(text);
					} catch {
						throw new Error('DSL 不是合法 JSON');
					}
					const dslRoot = (dsl.pixComponentTreeDslNodes || [])[0] || (dsl.pixTreeNodes || [])[0];
					if (!dslRoot) throw new Error('DSL 里没有节点');
					const nodes = [];
					const colorOf = (node) => {
						const paint = (node.fillPaints || []).find((entry) => entry.visible !== false && entry.type === 'SOLID' && entry.color);
						if (!paint) return '';
						const { r, g, b, a } = paint.color;
						const hex = [r, g, b].map((value) => Math.round(value).toString(16).padStart(2, '0')).join('');
						return `#${hex}${a !== undefined && a < 1 ? Math.round(a * 255).toString(16).padStart(2, '0') : ''}`;
					};
					const walk = (node, parentId, depth, baseX, baseY, parentPath) => {
						const x = baseX + (Number(node.left) || 0);
						const y = baseY + (Number(node.top) || 0);
						const id = String(node.guid || '').replace(/^I/, '');
						const label = node.name || (typeof node.nodeText === 'string' ? node.nodeText : '') || `(${String(node.type || '').toLowerCase()})`;
						const pathText = parentPath ? `${parentPath} / ${label}` : label;
						nodes.push({
							id,
							parent: parentId,
							depth,
							type: node.type || '',
							name: node.name || '',
							layerType: node.layerType || '',
							text: typeof node.nodeText === 'string' ? node.nodeText : '',
							fontSize: Number(node.fontSize) || 0,
							fontFamily: node.fontFamily || '',
							fontStyle: node.fontStyle || '',
							fontWeight: node.fontWeight || '',
							x: Math.round(x * 100) / 100,
							y: Math.round(y * 100) / 100,
							w: Math.round((Number(node.width) || 0) * 100) / 100,
							h: Math.round((Number(node.height) || 0) * 100) / 100,
							angle: Number(node.angle) || 0,
							visible: node.visible !== false,
							mask: node.mask === true,
							color: colorOf(node),
							constraintX: node.horizontalConstraint || '',
							constraintY: node.verticalConstraint || '',
							autoLayout: node.autoLayout ? JSON.stringify(node.autoLayout).slice(0, 120) : '',
							component: node.componentNormName || '',
							isFromComponent: node.isFromComponent === true,
							mainComponent: node.mainComponent || '',
							mainStateGroup: node.mainStateGroup || '',
							props: Array.isArray(node.props) ? node.props.map((entry) => `${entry.name || entry.pathString || ''}=${entry.value || entry.text || ''}`).filter(Boolean).join('; ') : '',
							styleId: node.inheritFillStyleID || '',
							version: node.version || '',
							path: pathText
						});
						for (const child of node.childNode || []) walk(child, id, depth + 1, x, y, pathText);
					};
					walk(dslRoot, '', 0, 0, 0, '');
					// Normalise to the component's own origin so overlays align with its PNG.
					const originX = nodes[0]?.x || 0;
					const originY = nodes[0]?.y || 0;
					for (const node of nodes) {
						node.x = Math.round((node.x - originX) * 100) / 100;
						node.y = Math.round((node.y - originY) * 100) / 100;
					}
					for (const entry of nodes) {
						if (entry.text) entry.text = entry.text;
					}
					const byParent = new Map();
					for (const node of nodes) {
						if (!byParent.has(node.parent)) byParent.set(node.parent, []);
						byParent.get(node.parent).push(node);
					}
					for (const [parentId, group] of byParent) {
						group.forEach((node, index) => {
							node.siblingIndex = index + 1;
							node.siblingCount = group.length;
						});
					}
					const detail = {
						nodeId,
						engine: 'mcp',
						name: dslRoot.name || '',
						w: Math.round((Number(dslRoot.width) || 0) * 100) / 100,
						h: Math.round((Number(dslRoot.height) || 0) * 100) / 100,
						count: nodes.length,
						depth: nodes.reduce((max, node) => Math.max(max, node.depth), 0),
						nodes,
						texts: nodes.filter((node) => node.text !== '').map((node) => ({ id: node.id, text: node.text, fontSize: node.fontSize, x: node.x, y: node.y })),
						fetchedAt: new Date().toISOString()
					};
					await fs.mkdir(cacheDir, { recursive: true });
					await fs.writeFile(cacheFile, JSON.stringify(detail, null, 1), 'utf8');
					sendJson(res, 200, { ok: true, state: { ...detail, cached: false } });
					return;
				}
				case 'design.renderNodes': {
					// Render a set of node ids and hand back their PNG paths.
					const isPool = !body.project || body.project === POOL_DESIGN_KEY;
					const targetKey = isPool ? POOL_DESIGN_KEY : body.project;
					const info = isPool ? { id: POOL_DESIGN_KEY, dir: poolDesignDir() } : await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const ids = Array.isArray(body.nodes) ? body.nodes.map(String).filter(Boolean).slice(0, 40) : [];
					if (ids.length === 0) throw new Error('需要 nodes 列表');
					if (body.source) {
						const sources = await moduleLayerSources(body);
						const source = sources.find((entry) => entry.id === body.source);
						if (!source) throw new Error('设计稿不存在');
						const rendered = {};
						const failed = {};
						let connection;
						for (const id of ids) {
							const cached = previewFile(info.dir, source, id, !source.historical && sources.filter((entry) => previewNode(entry, id)).length === 1);
							if (cached.cached) {
								rendered[id] = toPosix(path.relative(info.dir, cached.file));
								continue;
							}
							if (source.historical) {
								failed[id] = '旧版设计稿缺少该节点截图，请补回旧版缓存或确认采用新版';
								continue;
							}
							if (body.cacheOnly || previewJobs.get(targetKey)?.running) continue;
							if (source.provider === 'jsdesign') {
								if (!jsDesignBridge.lastSeen || Date.now() - jsDesignBridge.lastSeen >= 10000) {
									failed[id] = '即时设计桥接插件未连接（最近 10 秒无心跳），请确认已在即时设计打开桥接插件并连上工作台';
									continue;
								}
								try {
									const cmdId = `jsd-shot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
									const result = await new Promise((resolve, reject) => {
										const timer = setTimeout(() => {
											jsDesignBridge.waiters.delete(cmdId);
											const docHint = jsDesignBridge.document?.name ? `（当前连接原型：${jsDesignBridge.document.name}）` : '';
											reject(new Error(`等待即时设计导出节点截图超时（15s）${docHint}，请关闭并重开一次即时设计桥接插件`));
										}, 15000);
										jsDesignBridge.waiters.set(cmdId, {
											resolve: (val) => { clearTimeout(timer); resolve(val); },
											reject: (err) => { clearTimeout(timer); reject(err); }
										});
										jsDesignBridge.pendingCmds.push({ cmd_id: cmdId, op: 'export_node', node_id: id });
									});
									if (!result?.png) throw new Error('即时设计未返回节点截图数据');
									const targetNode = previewNode(source, id)?.node;
									const cleanPng = normalizeJsDesignPng(Buffer.from(String(result.png), 'base64'), targetNode?.width, targetNode?.height);
									await fs.mkdir(path.dirname(cached.file), { recursive: true });
									await fs.writeFile(cached.file, cleanPng);
								mirrorPreview(targetKey, info.dir, source, cached.file);
									rendered[id] = toPosix(path.relative(info.dir, cached.file));
								} catch (error) {
									failed[id] = error.message;
								}
								continue;
							}
							try {
								const client = await (connection ||= localPixso().connect());
								const pages = layerPagesOfFile(source.db, source.id);
								const verify = async () => {
									if (!sameDocument(await activeDocument(client), source, pages)) throw new Error(`请在 Pixso 打开 ${source.name} 后补图`);
								};
								await verify();
								const file = await cachePreview(client, body.project, info.dir, source, id, verify, previewNode(source, id)?.node);
								rendered[id] = toPosix(path.relative(info.dir, file));
							} catch (error) {
								failed[id] = error.message;
							}
						}
						sendJson(res, 200, { ok: true, state: { rendered, failed, count: Object.keys(rendered).length } });
						return;
					}
					const url = configuredPixsoMcpUrl();
					const client = new PixsoMcp(url, 120000);
					let connection;
					const dir = path.join(info.dir, 'design', 'images');
					await fs.mkdir(dir, { recursive: true });
					const rendered = {};
					const failed = {};
					for (const id of ids) {
						const safe = id.replace(/[^0-9A-Za-z_-]/g, '_');
						const existing = path.join(dir, `${safe}.png`);
						if (fsSync.existsSync(existing)) {
							rendered[id] = toPosix(path.relative(info.dir, existing));
							continue;
						}
						try {
							await (connection ||= client.connect());
							const shot = await client.screenshot(id, { scale: Number(body.scale) || 1 });
							await fs.writeFile(existing, shot.buffer);
							rendered[id] = toPosix(path.relative(info.dir, existing));
						} catch (error) {
							failed[id] = error instanceof Error ? error.message : String(error);
						}
					}
					sendJson(res, 200, { ok: true, state: { rendered, failed, count: Object.keys(rendered).length } });
					return;
				}
				case 'design.renderAll': {
					// Batch-render top-level frames of the open file through the local
					// bridge; each frame becomes design/images/<nodeId>.png.
					const info = await findProject(config, body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const url = configuredPixsoMcpUrl();
					const client = new PixsoMcp(url, 120000);
					await client.connect();
					const tools = await client.listTools();
					const has = (name) => tools.some((tool) => tool.name === name);
					if (!has('list_pages') || !has('list_frames')) throw new Error('当前 MCP 不支持列出页面/画板（需要 Advanced bridge）');
					const parseText = (result) => {
						const text = (result.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('');
						try {
							return JSON.parse(text);
						} catch {
							return text;
						}
					};
					const pages = parseText(await client.callTool('list_pages', {}));
					const pageList = Array.isArray(pages) ? pages : pages?.pages || [];
					const limit = Math.min(200, Number(body.limit) || 40);
					const scale = Number(body.scale) || 1;
					const dir = path.join(info.dir, 'design', 'images');
					await fs.mkdir(dir, { recursive: true });
					const rendered = [];
					const failed = [];
					for (const page of pageList) {
						if (rendered.length >= limit) break;
						const pageId = page.id || page.pageId || page.nodeId;
						let frames;
						try {
							const listed = parseText(await client.callTool('list_frames', pageId ? { pageId } : {}));
							frames = Array.isArray(listed) ? listed : listed?.frames || [];
						} catch (error) {
							failed.push({ page: page.name || pageId, error: error instanceof Error ? error.message : String(error) });
							continue;
						}
						for (const frame of frames) {
							if (rendered.length >= limit) break;
							const nodeId = frame.id || frame.nodeId;
							if (!nodeId) continue;
							try {
								const shot = await client.screenshot(nodeId, { scale });
								const file = await savePng(dir, String(nodeId).replace(/[^0-9A-Za-z_-]/g, '_'), shot.buffer);
								rendered.push({ nodeId, page: page.name || pageId, name: frame.name || '', file: toPosix(path.relative(info.dir, file)), bytes: shot.buffer.length });
							} catch (error) {
								failed.push({ nodeId, name: frame.name || '', error: error instanceof Error ? error.message : String(error) });
							}
						}
					}
					await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ at: new Date().toISOString(), rendered, failed }, null, 1), 'utf8');
					sendJson(res, 200, { ok: true, state: { rendered: rendered.length, failed: failed.length, samples: rendered.slice(0, 5), errors: failed.slice(0, 3) } });
					return;
				}
				case 'design.images': {
					const { info } = await resolveDesignTarget(body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const dir = path.join(info.dir, 'design', 'images');
					const files = await fs.readdir(dir).catch(() => []);
					const images = await Promise.all(files.filter((name) => name.endsWith('.png')).map(async (name) => {
						const stat = await fs.stat(path.join(dir, name));
						return { name, node_id: name.replace(/\.png$/, ''), bytes: stat.size, path: path.join('design/images', name) };
					}));
					sendJson(res, 200, { ok: true, state: { images } });
					return;
				}
				case 'design.state': {
					const { targetKey, info } = await resolveDesignTarget(body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					sendJson(res, 200, { ok: true, state: designState(info.dir, targetKey, root) });
					return;
				}
				case 'design.compile': {
					const { targetKey, info } = await resolveDesignTarget(body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					if (previewJobs.get(targetKey)?.running) throw new Error('设计稿正在解析或缓存截图');
					const result = designCompile(info.dir, targetKey, root, { force: body.force === true });
					sendJson(res, 200, { ok: true, state: { ...result, files: result.sources.length } });
					return;
				}
				case 'design.previewStatus': {
					const targetKey = body.scope === 'pool' || !body.project || body.project === POOL_DESIGN_KEY ? POOL_DESIGN_KEY : body.project;
					const job = previewJobs.get(targetKey);
					sendJson(res, 200, { ok: true, state: job && (targetKey === POOL_DESIGN_KEY || !body.module || job.module === currentModule()) ? job : null });
					return;
				}
				case 'design.cachePreviews': {
					const { targetKey, info } = await resolveDesignTarget(body.project);
					if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					const running = previewJobs.get(targetKey);
					if (running?.running && running.module !== currentModule()) throw new Error('另一模块正在缓存截图，请等待任务完成');
					sendJson(res, 200, { ok: true, state: startPreviews(info, targetKey) });
					return;
				}
				case 'design.importCurrent': {
					const selectedPages = Array.isArray(body.pages) && body.pages.length ? body.pages.map(String) : null;
					if (body.scope === 'pool' || !body.project || body.project === POOL_DESIGN_KEY) {
						const running = previewJobs.get(POOL_DESIGN_KEY);
						if (running?.running) return sendJson(res, 200, { ok: true, state: running });
						sendJson(res, 200, { ok: true, state: startPreviews({ id: POOL_DESIGN_KEY, dir: poolDesignDir() }, POOL_DESIGN_KEY, '', true, '', selectedPages) });
						return;
					}
					const info = await findProject(config, body.project);
					if (!info || info.readonly) throw new Error('请选择可编辑的项目');
					const moduleId = currentModule();
					const running = previewJobs.get(body.project);
					if (running?.running && running.module && running.module !== moduleId) {
						throw new Error(`该项目正在为模块 ${running.module} 导入设计稿，请等待完成或重试`);
					}
					if (running?.running && running.module === moduleId) return sendJson(res, 200, { ok: true, state: running });
					sendJson(res, 200, { ok: true, state: startPreviews(info, body.project, '', true, moduleId, selectedPages) });
					return;
				}
				case 'design.pages': {
					const { targetKey, info } = await resolveDesignTarget(body.project);
					if (!info) throw new Error(`项目不存在：${body.project}`);
					const current = designState(info.dir, targetKey, root);
					if (!current.available) throw new Error('设计稿还没解析');
					sendJson(res, 200, { ok: true, state: designPages(current.store, body.source || current.sources[0].logical_file_id) });
					return;
				}
				case 'design.search': {
					if (body.module) {
						const allowed = await moduleDesignRevisions(body.project);
						let sources = layerSources(root, body.project, false, allowed).filter((source) => allowed.get(source.id) === source.revision);
						if (!sources.length) {
							sources = layerSources(root, body.project).filter((source) => source.store);
						}
						if (sources.length) {
							sendJson(res, 200, { ok: true, state: queryLayers(sources, { action: 'search', source: body.source, text: String(body.query || ''), limit: body.limit }) });
							return;
						}
					}
					const info = await findProject(config, body.project);
					const current = designState(info.dir, body.project, root);
					if (!current.available) throw new Error('设计稿还没解析');
					sendJson(res, 200, { ok: true, state: designSearch(current.store, String(body.query || ''), { source: body.source, limit: body.limit }) });
					return;
				}
				case 'features.assign': {
					const [features, facts] = await Promise.all([
						loadArtifact(root, body.project, 'features'),
						loadArtifact(root, body.project, 'facts')
					]);
					const result = assignUnassigned(features.items, facts.items);
					const saved = await saveArtifact(root, body.project, 'features', { version: features.version, items: features.items });
					// Points and cases inherit through facts, so refresh them too.
					const points = await loadArtifact(root, body.project, 'points');
					const cases = await loadArtifact(root, body.project, 'cases');
					const pointsDigestNow = digestOf(points.items);
					const casesWereStale = Boolean(cases.source_points_digest && cases.source_points_digest !== pointsDigestNow);
					attachFeatures(points.items, facts.items, features.items);
					await saveArtifact(root, body.project, 'points', { version: points.version, items: points.items });
					const byPoint = new Map(points.items.map((point) => [point.point_id, point.feature_id || '']));
					for (const item of cases.items) item.feature_id = byPoint.get(item.point_id) || item.feature_id || '';
					attachReviewCard(points.items);
					const evidence = await loadEvidenceAll(config, body.project, root).catch(() => null);
					const evidenceById = new Map((evidence?.items || []).map((item) => {
						const source = String(item.source || '');
						const kind = /dbc|signal|cnmatrix/i.test(source) ? 'dbc'
							: /pix|design|ui/i.test(source) ? 'design'
							: /history|legacy/i.test(source) ? 'history'
							: 'prd';
						return [item.id, { ...item, kind }];
					}));
					applyAuthority(facts.items, evidenceById);
					await saveArtifact(root, body.project, 'facts', { version: facts.version, items: facts.items });
					await saveArtifact(root, body.project, 'points', { version: points.version, items: points.items, meta: { source_facts_digest: digestOf(facts.items), ...(points.matrix ? { matrix: points.matrix } : {}) } });
					let structured = 0;
					for (const item of cases.items) {
						normalizeCaseStructure(item);
						buildRestore(item);
						item.prepare_detail = item.prepare_detail || `1. 整车电源：${/上电|ON|KL15/i.test(item.precondition || '') ? '按前置条件设置' : '整车上电'}\n2. 页面：${(item.steps || [])[0] ? '按步骤进入' : '未知'}\n3. 初始信号：见前置条件`;
						const rendered = (item.controls || [])
							.map((entry) => path.join(root, 'projects', body.project, 'design', 'images', `${String(entry.node_id).replace(/[^0-9A-Za-z_-]/g, '_')}.png`))
							.filter((file) => fsSync.existsSync(file));
						item.image_ref = rendered.length > 0
							? rendered.map((file) => path.relative(root, file)).join('；')
							: (item.controls || []).length > 0
								? item.controls.map((entry) => `${entry.page || '页面未知'} / ${entry.node_id}`).join('；')
								: '未绑定';
						item.review_conclusion = item.review_conclusion || '待评审';
						item.review_comment = item.review_comment || '';
						item.reviewer = item.reviewer || '';
						item.signals = [...new Set((item.signals || []).map((signal) => String(signal).split('.').pop().split('=')[0]))];
						item.gaps = buildGaps(item);
						structured += 1;
					}
					applyCaseIds(cases.items);
					await saveArtifact(root, body.project, 'cases', { version: cases.version, items: cases.items });
					sendJson(res, 200, { ok: true, state: { ...result, version: saved.version } });
					return;
				}
				case 'features.attach': {
					const features = await loadArtifact(root, body.project, 'features');
					const facts = await loadArtifact(root, body.project, 'facts');
					if (features.items.length === 0) throw new Error('还没有功能点');
					const points = await loadArtifact(root, body.project, 'points');
					attachFeatures(points.items, facts.items, features.items);
					await saveArtifact(root, body.project, 'points', { version: points.version, items: points.items });
					const cases = await loadArtifact(root, body.project, 'cases');
					const byPoint = new Map(points.items.map((point) => [point.point_id, point.feature_id || '']));
					let changed = false;
					for (const item of cases.items) {
						const featureId = byPoint.get(item.point_id) || '';
						if (item.feature_id !== featureId) {
							item.feature_id = featureId;
							changed = true;
						}
					}
					if (changed) await saveArtifact(root, body.project, 'cases', { version: cases.version, items: cases.items });
					sendJson(res, 200, { ok: true, state: { points: points.items.filter((point) => point.feature_id).length, cases: changed } });
					return;
				}
				case 'cases.decorate': {
					const cases = await loadArtifact(root, body.project, 'cases');
					const bindings = loadBindings(root, body.project);
					const casesProj = await findProject(config, body.project);
					const casesSigIdx = casesProj ? buildSignalIndex(casesProj.dir, { enabledSources: enabledProtocolSources() }) : null;
					decorateCases(cases.items, bindings, casesSigIdx);
					const alignedCases = alignObligationsWithSources(cases.items, bindings, casesSigIdx, {
						enabledSources: enabledProtocolSources(),
						sourceVersions: casesSigIdx?.sourceVersions
					});
					for (let ci = 0; ci < cases.items.length; ci += 1) {
						const res = alignedCases[ci];
						if (!res || res.mode === 'pure_ui' || !res.signals?.length) continue;
						const curSigs = Array.isArray(cases.items[ci].signals) ? cases.items[ci].signals : [];
						cases.items[ci].signals = [...new Set([...curSigs, ...res.signals.map((s) => s.name).filter(Boolean)])];
					}
					const facts = await loadArtifact(root, body.project, 'facts');
					const points = await loadArtifact(root, body.project, 'points');
					const errors = lint(cases.items, new Set(points.items.map((point) => point.point_id)), new Set(facts.items.map((fact) => fact.fact_id)));
					await saveArtifact(root, body.project, 'cases', { version: cases.version, items: cases.items });
					const serious = errors.filter((error) => error.severity !== 'warning');
					sendJson(res, 200, {
						ok: true,
						state: {
							decorated: cases.items.filter((item) => (item.controls || []).length > 0).length,
							enriched,
							refilled,
							structured,
							errorCount: serious.length,
							warningCount: errors.length - serious.length
						}
					});
					return;
				}
				case 'artifacts.load': {
					const [features, facts, points, cases, review] = await Promise.all([
						loadArtifact(root, body.project, 'features'),
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'cases'),
						loadArtifact(root, body.project, 'review')
					]);
					const states = loadStates(root, body.project);
					// structureCase 对结构化用例只刷新序号与来源缺口，不会由字符串反推覆盖锚点。
					for (const item of cases.items) structureCase(item);
					if (cases.items.length) {
						const evDoc = await scopedEvidence(body.project).catch(() => ({ items: [] }));
						attachPrdTaxonomy(cases.items, { points, facts, evidenceItems: evDoc?.items || [] });
					}
					const pointQuality = checkPointQuality(points.items, new Set(facts.items.map((item) => item.fact_id)),
						new Set(states.items.flatMap((machine) => (machine.transitions || []).map((entry) => entry.transition_id))));
					const frozen = frozenModel(root, body.project);
					const delivery = await deliveryState(body.project, { points, cases, review }, frozen);
					const outline = await loadArtifact(root, body.project, 'outline');
					const design = outline.items[0];
					let rows = [];
					if (outline.items.length) {
						delivery.outlineBranchesStale = await branchOutlineStale(body.project, design);
						delivery.pointsStale ||= delivery.outlineBranchesStale || points.source_outline_digest !== outline.digest || design.status !== 'approved' || design.source_ecsm_digest !== frozen?.digest;
						delivery.casesStale ||= delivery.pointsStale;
						const deferred = await loadArtifact(root, body.project, 'deferrals');
						delivery.deferralsPending = waitingDeferrals(deferred.items).length;
						rows = outlineCoverage({ ...design, digest: outline.digest }, points, cases, deferred.items, {
							equivalenceDecisions: loadReviews(root, body.project).equivalence_decisions
						});
						delivery.missingCases = rows.filter((row) => row.state === 'case_missing').length;
						delivery.incompleteCases = rows.filter((row) => row.state === 'case_incomplete').length;
						delivery.assertions = rows.reduce((sum, row) => ({ required: sum.required + (row.assertions_required || 0), covered: sum.covered + (row.assertions_covered || 0), deferred: sum.deferred + (row.assertions_deferred || 0) }), { required: 0, covered: 0, deferred: 0 });
					}
					const signedCases = deliveryCases(cases, rows);
					delivery.pendingCaseIds = signedCases.items.filter((item) => item.review_status !== 'approved').map((item) => item.case_id);
					delivery.casesPending = delivery.pendingCaseIds.length;
					delivery.scopedGaps = Object.fromEntries(signedCases.items.filter((item) => delivery.gaps[item.case_id])
						.map((item) => [item.case_id, delivery.gaps[item.case_id]]));
					delivery.approvals = approvalAudit(body.project, { points, cases: signedCases }, new Set(facts.items.map((item) => item.fact_id)));
					delivery.blocker = frozen?.inputs
						? deliveryBlocker({ points, cases: signedCases }, frozen, outline, rows, delivery)
						: { step: 'model', message: '请先在 ECSM 确认需求并冻结产品模型。' };
					const variantOf = new Map(cases.items.map((item) => [item.case_id, caseVariant(item)]));
					const caseReviewsDoc = loadReviews(root, body.project);
					const firstReview = firstReviewStats(caseReviewsDoc, variantOf, new Set(variantOf.values()));
					delivery.first_review = { denominator: firstReview.denominator, reviewed: firstReview.reviewed,
						passed: firstReview.passed, returned: firstReview.returned, anchor: 'variant' };
					delivery.runs = listRuns(root, body.project).slice(-5).map(({ run_id, started_at, finished_at, baseline_digest, completed_ids, failed_ids, pending_ids, stopped }) =>
						({ run_id, started_at, finished_at, baseline_digest, completed: completed_ids.length, failed: failed_ids.length, pending: pending_ids.length, stopped }));
					const outlineStatus = summarizeOutline(design, Boolean(delivery.outlineBranchesStale));
					const [agentReviewCases, contractsDoc, conflictsDoc] = await Promise.all([
						loadArtifact(root, body.project, 'agent-review-cases'),
						loadArtifact(root, body.project, 'contracts'),
						loadArtifact(root, body.project, 'conflicts')
					]);
					const triageBindings = loadBindings(root, body.project);
					const activeContracts = await modelContracts(body.project, facts.items, features.items);
					const staleContractIds = new Set(activeContracts.filter((item) => item.status === 'stale').map((item) => item.contract_id));
					const triagePointIds = new Set(points.items.map((p) => p.point_id));
					const triageFactIds = new Set(facts.items.map((f) => f.fact_id));
					const triagePointById = new Map(points.items.map((p) => [p.point_id, p]));
					const lintErrorsByCase = new Map();
					for (const c of cases.items) {
						const errs = lint([c], triagePointIds, triageFactIds, triagePointById).filter((e) => e.severity !== 'warning');
						if (errs.length) lintErrorsByCase.set(c.case_id, errs);
					}
					const dbcErrorsByCaseLoad = new Map();
					const dbcRelLoad = declaredSource('dbc');
					if (hasCapability('protocol') && dbcRelLoad) {
						const dbcPathLoad = path.join(root, 'projects', body.project, dbcRelLoad);
						if (fsSync.existsSync(dbcPathLoad)) {
							const hardDbc = new Set(['unknown_signal', 'unknown_message', 'ambiguous_message', 'value_out_of_range']);
							for (const row of auditCases(cases.items, parseDbc(dbcPathLoad))) {
								if (row.field === 'deferred' || !hardDbc.has(row.status)) continue;
								if (!dbcErrorsByCaseLoad.has(row.case_id)) dbcErrorsByCaseLoad.set(row.case_id, []);
								const list = dbcErrorsByCaseLoad.get(row.case_id);
								if (list.length < 4) list.push(`${row.status}: ${row.detail}`);
							}
						}
					}
					const mutLoad = auditMutationSensitivity(cases.items);
					const mutationWarningsByCaseLoad = new Map(Object.entries(mutLoad.byCase || {}).filter(([, v]) => v?.weak));
					const triage = {
						contracts: classifyApprovalBuckets('contracts', contractsDoc.items, { conflicts: conflictsDoc, bindings: triageBindings,
							factIds: triageFactIds, staleContractIds, contractConflicts: contractConflicts(contractsDoc.items) }),
						points: classifyApprovalBuckets('points', points.items, { pointQuality, bindings: triageBindings }),
						cases: classifyApprovalBuckets('cases', cases.items, { reviews: caseReviewsDoc, agentReview: agentReviewCases, pointById: triagePointById, lintErrorsByCase, bindings: triageBindings, dbcErrorsByCase: dbcErrorsByCaseLoad, mutationWarningsByCase: mutationWarningsByCaseLoad })
					};
					sendJson(res, 200, { ok: true, state: { features, facts, points, cases, review, states, pointQuality, delivery, outlineStatus, triage } });
					return;
				}
				case 'branches.save': {
					assertWritable(body.project);
					if (!Array.isArray(body.items) || !body.items.length) throw new Error('分支清单为空');
					const current = await loadArtifact(root, body.project, 'branches');
					if ((body.version != null && body.version !== current.version) || (body.digest != null && body.digest !== current.digest)) {
						throw new Error('分支清单已变化，请刷新后重新提交');
					}
					await archiveArtifact(root, body.project, 'branches');
					const saved = await saveArtifact(root, body.project, 'branches', {
						version: current.version, items: body.items,
						meta: { prd: body.prd || null, dbc: body.dbc || null, counts: body.counts || null }
					});
					sendJson(res, 200, { ok: true, state: { version: saved.version, digest: saved.digest, count: saved.items.length } });
					return;
				}
				case 'cases.runs': {
					const runs = listRuns(root, body.project);
					const run = body.run_id ? loadRun(root, body.project, String(body.run_id)) : runs.at(-1) || null;
					sendJson(res, 200, { ok: true, state: { run, runs: runs.map(({ run_id, started_at, finished_at, stopped }) => ({ run_id, started_at, finished_at, stopped })) } });
					return;
				}
				case 'artifacts.export':
				case 'artifacts.exportBundle': {
					const resolveExportMode = (reqBody) => {
						if (reqBody.mode !== undefined && reqBody.export_mode === undefined) {
							throw new Error(`无效导出参数 mode="${reqBody.mode}"，请使用 export_mode（candidate / strict_gate / approved_execution）`);
						}
						if (reqBody.export_mode !== undefined && reqBody.export_mode !== '') {
							const allowed = new Set(['candidate', 'strict_gate', 'approved_execution']);
							if (!allowed.has(reqBody.export_mode)) {
								throw new Error(`未知导出模式 export_mode="${reqBody.export_mode}"，仅支持 candidate / strict_gate / approved_execution`);
							}
							return reqBody.export_mode;
						}
						if (reqBody.approved_only === true) return 'approved_execution';
						if (reqBody.strict_gate === true) return 'strict_gate';
						return 'candidate';
					};

					const exportMode = resolveExportMode(body);
					const approvedExecutionOnly = exportMode === 'approved_execution';
					const isBundle = body.action === 'artifacts.exportBundle';

					const [cases, pointsDoc, factsDoc, featuresDoc, review, outline, deferrals] = await Promise.all([
						loadArtifact(root, body.project, 'cases'),
						loadArtifact(root, body.project, 'points'),
						loadArtifact(root, body.project, 'facts'),
						loadArtifact(root, body.project, 'features'),
						loadArtifact(root, body.project, 'review'),
						loadArtifact(root, body.project, 'outline'),
						loadArtifact(root, body.project, 'deferrals')
					]);
					if (cases.items.length === 0) throw new Error('还没有用例可导出');
					if (approvedExecutionOnly && pointsDoc.source_ecsm_digest) {
						const model = await requireFrozenModel(body.project);
						if (pointsDoc.source_ecsm_digest !== model.digest) throw new Error('测试点的来源模型已变化，请重新确认后再导出执行清单');
					}
					const selected = isBundle && Array.isArray(body.case_ids) && body.case_ids.length
						? cases.items.filter((item) => body.case_ids.includes(item.case_id)) : cases.items;
					if (!selected.length) throw new Error('筛选后没有可导出的用例');

					// 严禁在 approvalAudit 之前原地修改用例字段（R01），确保单表与交付包共享同一份只读质量与摘要判定。
					const docForAudit = { ...cases, items: selected };
					const factIds = new Set(factsDoc.items.map((item) => item.fact_id));
					const approvals = approvalAudit(body.project, { points: pointsDoc, cases: docForAudit }, factIds);
					const quality = approvals.quality;
					const lintHardIds = new Set(
						quality.results.filter((r) => r.hardDefects.some((d) => !String(d.code || '').startsWith('DBC_')))
							.map((r) => r.case_id || r.candidate_id).filter(Boolean)
					);
					const executableApprovedIds = new Set(
						quality.results.filter((r) => r.executableReady).map((r) => r.case_id).filter(Boolean)
					);

					const { items: exportable, excluded } = applyReviewExport(
						docForAudit.items,
						approvals.decisions,
						approvedExecutionOnly ? false : (isBundle ? !approvedExecutionOnly : Boolean(body.include_all))
					);
					const hasPendingOrEmpty = (item) => Boolean(item.needs_clarification || item.deferred_items?.length
						|| (item.expected_items || []).some((entry) => entry.unresolved || entry.blocking)
						|| (Array.isArray(item.expected_items) && item.expected_items.length > 0
							&& !item.expected_items.some((entry) => entry && !entry.unresolved && !entry.blocking))
						|| !String(item.expected || '').trim());
					const filteredRaw = approvedExecutionOnly
						? exportable.filter((item) => executableApprovedIds.has(item.case_id) && !hasPendingOrEmpty(item))
						: (exportMode === 'strict_gate' ? exportable.filter((item) => !lintHardIds.has(item.case_id) && !hasPendingOrEmpty(item)) : exportable);

					// 对最终导出的克隆行补充展示用 feature_id 与结构化权威渲染（R01 + R02），绝不修改内存源数据
					const factFeature = new Map();
					for (const feature of featuresDoc.items) for (const ref of feature.fact_refs || []) factFeature.set(ref, feature.feature_id);
					const pointMap = new Map(pointsDoc.items.map((point) => [point.point_id, point]));
					const filtered = filteredRaw.map((orig) => {
						const item = structuredClone(orig);
						if (!item.feature_id) {
							const point = pointMap.get(item.point_id);
							item.feature_id = (point?.fact_refs || []).map((ref) => factFeature.get(ref)).find(Boolean) || point?.feature_id || '';
						}
						if (Array.isArray(item.expected_items) && item.expected_items.length) {
							item.expected = renderAuthoritativeExpected(item);
						}
						if (Array.isArray(item.step_items) && item.step_items.length) {
							item.steps = renderAuthoritativeSteps(item);
						}
						if (Array.isArray(item.restore_items) && item.restore_items.length) {
							item.restore_steps = renderAuthoritativeRestore(item);
						}
						return item;
					});

					const info = await findProject(config, body.project);
					const moduleName = info?.modules?.[0]?.name || '';
					const moduleLabel = info?.modules?.find((item) => item.id === currentModule())?.name || currentModule();
					const expOpts = {
						template: body.export_template || currentConfig().export_template || 'standard',
						columns: Array.isArray(body.export_columns) && body.export_columns.length ? body.export_columns : currentConfig().export_columns
					};

					if (!isBundle) {
						const stale = Boolean(cases.source_points_digest && cases.source_points_digest !== digestOf(pointsDoc.items));
						let quoteWarnCount = 0;
						const evScoped = await scopedEvidence(body.project).catch(() => null);
						if (evScoped?.items?.length) quoteWarnCount = auditQuotes(docForAudit.items, evScoped.items).length;
						const dbcErrCount = quality.defects.filter((d) => d.severity === 'error' && String(d.code || '').startsWith('DBC_')).length;
						const mutSummary = auditMutationSensitivity(docForAudit.items).summary;
						const file = await exportCases(root, body.project, filtered, moduleLabel || moduleName, `${moduleLabel}-${currentModule()}-${approvedExecutionOnly ? 'approved' : 'draft'}`, '', cases.version, cases.digest, [], expOpts);
						const download_url = exportDownloadUrl(file);
						const selfCheckNotes = [
							lintHardIds.size ? `结构硬错 ${lintHardIds.size} 条` : null,
							dbcErrCount ? `DBC 硬缺陷 ${dbcErrCount} 项` : null,
							quoteWarnCount ? `引号原文待核 ${quoteWarnCount} 条` : null,
							mutSummary.weak_cases ? `变异敏感度偏弱 ${mutSummary.weak_cases} 条（平均杀伤率 ${mutSummary.avg_kill_rate}）` : null
						].filter(Boolean);
						sendJson(res, 200, { ok: true, state: { file, download_url, name: path.basename(file), count: filtered.length, export_mode: exportMode, stale, excluded, self_check: { lint_hard: lintHardIds.size, dbc_errors: dbcErrCount, quote_warnings: quoteWarnCount, mutation: mutSummary, quality_stats: quality.stats }, warning: [stale ? '用例基于旧版测试点，建议重跑用例后再导出' : null, excluded ? `已拦截 ${excluded} 条评审未通过的用例，请先在评审台处理` : null, selfCheckNotes.length ? `导出自检：${selfCheckNotes.join('，')}` : null].filter(Boolean).join('；') || null } });
						return;
					}

					const bundleDoc = { ...docForAudit, items: filtered };
					const model = frozenModel(root, body.project);
					const accounting = outline.items[0] ? outlineCoverage({ ...outline.items[0], digest: outline.digest }, pointsDoc, bundleDoc, deferrals.items, {
						quality,
						equivalenceDecisions: loadReviews(root, body.project).equivalence_decisions
					}) : [];
					const file = await exportCases(root, body.project, filtered, moduleLabel, `${moduleLabel}-${currentModule()}-${body.label || (approvedExecutionOnly ? 'approved' : 'draft')}`, '', bundleDoc.version, bundleDoc.digest, [], expOpts);
					const snapshot = {
						project: body.project, module: currentModule(), moduleName: moduleLabel,
						cases: bundleDoc, points: pointsDoc, review, outline: outline.items[0] || null, accounting,
						run: listRuns(root, body.project).at(-1) || null,
						approvals,
						ecsm: model ? { version: model.version, digest: model.digest } : null,
						status: approvedExecutionOnly ? 'approved_execution' : 'candidate', bench_verified: false, design_evidence_applicable: designEvidenceApplicable(),
						imagesDir: path.join(info.dir, 'design', 'case-images')
					};
					const bundle = await exportDelivery(root, body.project, snapshot, file);
					const download_url = exportDownloadUrl(bundle.xlsx);
					const downloads = [
						{ key: 'xlsx', label: 'Excel 用例', name: path.basename(bundle.xlsx), url: exportDownloadUrl(bundle.xlsx) },
						{ key: 'html', label: '图文 HTML', name: path.basename(bundle.html), url: exportDownloadUrl(bundle.html) },
						{ key: 'md', label: 'Markdown', name: path.basename(bundle.md), url: exportDownloadUrl(bundle.md) },
						{ key: 'json', label: '结构化 JSON', name: path.basename(bundle.json), url: exportDownloadUrl(bundle.json) }
					].filter((d) => d.url);
					sendJson(res, 200, { ok: true, state: { ...bundle, download_url, downloads, count: filtered.length, export_mode: exportMode, status: snapshot.status, bench_verified: false } });
					return;
				}
				case 'evidence.build': {
					const item = await findProject(config, body.project);
					if (!item) throw new Error(`项目不存在：${body.project}`);
					const { document } = await buildEvidence(config, item, root);
					sendJson(res, 200, { ok: true, state: { stats: document.stats, builtAt: document.builtAt } });
					return;
				}
				case 'evidence.index': {
					const evidence = body.module ? await scopedEvidence(body.project) : null;
					const index = evidence ? { ...evidence, items: evidence.items.map(({ text, ...item }) => item) } : await loadEvidence(config, body.project, root);
					sendJson(res, 200, { ok: true, state: { index } });
					return;
				}
				case 'evidence.search': {
					const result = await searchEvidence(config, body.project, root, String(body.query || ''), { limit: body.limit,
						document: body.module ? await scopedEvidence(body.project) : undefined });
					sendJson(res, 200, { ok: true, state: result });
					return;
				}
				case 'evidence.read': {
					const item = await readEvidence(config, body.project, root, String(body.id || ''), { offset: body.offset, limit: body.limit });
					sendJson(res, 200, { ok: true, state: item });
					return;
				}
				case 'generate.steer': {
					const runId = String(body.run_id || '');
					const clean = String(body.note || '').trim();
					if (!runId || !clean) throw new Error('需要 run_id 与纠偏指令 note');
					const runState = activeGenRuns.get(runId);
					if (runState) {
						runState.steering_notes.push({ text: clean, at: new Date().toISOString() });
						sendJson(res, 200, { ok: true, state: { run_id: runId, notes: runState.steering_notes } });
						return;
					}
					const job = body.project ? steerJob(root, body.project, runId, clean) : null;
					sendJson(res, 200, { ok: true, state: { run_id: runId, notes: job?.steering_notes || [] } });
					return;
				}
				case 'generate.pause': {
					const runId = String(body.run_id || '');
					const runState = activeGenRuns.get(runId);
					if (runState) runState.pauseRequested = true;
					if (body.project && getJob(root, body.project, runId)) {
						pauseJob(root, body.project, runId);
					}
					sendJson(res, 200, { ok: true, state: { run_id: runId, paused: true } });
					return;
				}
				case 'domainSkills.list': {
					sendJson(res, 200, { ok: true, state: { skills: listDomainSkills(root) } });
					return;
				}
				case 'domainSkills.test': {
					let dbc = null;
					if (typeof body.project === 'string' && body.project) {
						const info = await findProject(config, body.project);
						const dbcRel = info?.quality?.sources?.dbc || declaredSource('dbc');
						if (dbcRel) {
							const dbcFile = path.join(root, 'projects', body.project, dbcRel);
							if (fsSync.existsSync(dbcFile)) dbc = parseDbc(dbcFile);
						}
					}
					const validation = validateDomainSkill(body.skill, { dbc });
					sendJson(res, 200, { ok: true, state: validation });
					return;
				}
				case 'domainSkills.toggle': {
					const updated = toggleDomainSkill(root, body.id, { status: body.status, gray_projects: body.gray_projects });
					sendJson(res, 200, { ok: true, state: { skill: updated } });
					return;
				}
				case 'domainSkills.previewMatch': {
					const factsDoc = body.project ? await loadArtifact(root, body.project, 'facts').catch(() => ({ items: [] })) : { items: [] };
					const corpus = (factsDoc.items || []).map((f) => f.statement || '').join('\n');
					const matched = matchDomainSkills(root, corpus, { projectId: String(body.project || '') });
					sendJson(res, 200, { ok: true, state: { matched } });
					return;
				}
				case 'domainSkills.import': {
					let dbc = null;
					if (typeof body.project === 'string' && body.project) {
						const info = await findProject(config, body.project);
						const dbcRel = info?.quality?.sources?.dbc || declaredSource('dbc');
						if (dbcRel) {
							const dbcFile = path.join(root, 'projects', body.project, dbcRel);
							if (fsSync.existsSync(dbcFile)) dbc = parseDbc(dbcFile);
						}
					}
					const result = importDomainSkill(root, body.skill, { dbc });
					sendJson(res, 200, { ok: true, state: result });
					return;
				}
				case 'domainSkills.rollback': {
					const restored = rollbackDomainSkill(root, body.id, String(body.target_version || ''));
					sendJson(res, 200, { ok: true, state: { skill: restored } });
					return;
				}
				case 'jobs.enqueue': {
					const params = { draft: body.draft ?? false, replace: body.replace ?? false, ...(body.params || {}) };
					const job = enqueueJob(root, body.project, { module: currentModule(), kind: body.kind || 'cases', params }, jobExecutor);
					sendJson(res, 200, { ok: true, state: { job } });
					return;
				}
				case 'jobs.status': {
					const job = body.job_id ? getJob(root, body.project, String(body.job_id)) : null;
					sendJson(res, 200, { ok: true, state: { job, jobs: listJobs(root, body.project) } });
					return;
				}
				case 'jobs.pause': {
					sendJson(res, 200, { ok: true, state: { job: pauseJob(root, body.project, String(body.job_id || '')) } });
					return;
				}
				case 'jobs.cancel': {
					sendJson(res, 200, { ok: true, state: { job: cancelJob(root, body.project, String(body.job_id || '')) } });
					return;
				}
				case 'jobs.steer': {
					const jobId = String(body.job_id || '');
					const job = steerJob(root, body.project, jobId, body.note);
					const runState = activeGenRuns.get(jobId);
					if (runState) runState.steering_notes = job.steering_notes || [];
					sendJson(res, 200, { ok: true, state: { job } });
					return;
				}
				case 'jobs.resume':
				case 'jobs.retryFailed': {
					const orig = getJob(root, body.project, String(body.job_id || ''));
					if (!orig) throw new Error('任务不存在');
					const pending = [...new Set([...(orig.result?.failed_ids || []), ...(orig.result?.pending_ids || [])])];
					const job = body.action === 'jobs.retryFailed' && orig.status === 'completed'
						? enqueueJob(root, body.project, { module: orig.module_id, kind: orig.kind,
							params: { ...(pending.length ? { point_ids: pending } : {}), ...(orig.params || {}), only_failed: true, replace: false } }, jobExecutor)
						: resumeJob(root, body.project, orig.job_id, jobExecutor);
					sendJson(res, 200, { ok: true, state: { job } });
					return;
				}
				default:
					sendJson(res, 400, { ok: false, error: `未知操作：${String(body.action)}` });
			}
		} catch (error) {
			sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
		} finally {
			if (release) await release();
		}
	};

	// Jobs are created by the authenticated API. Replaying its persisted request does not need session headers.
	const jobExecutor = async (job, ctrl) => {
		const payload = {
			draft: false, replace: false, ...job.params,
			project: job.project_id, module: job.module_id, kind: job.kind, _job_id: job.job_id
		};
		if (job.resume_pending && job.kind === 'cases') {
			payload._resume_job = true;
			payload.only_failed = false;
		}
		let progress = { label: job.resume_pending ? '从断点续跑中…' : '准备中…', batchDone: 0, batchTotal: 0, produced: job.progress?.produced || 0, failedCount: 0 };
		const events = await callInternalStream((req, res) => runGenerate(req, res, true), payload, {}, (ev, data) => {
			if (ev === 'phase' && data?.label) {
				progress = { ...progress, label: data.label, batchDone: data.step ?? progress.batchDone, batchTotal: data.total ?? progress.batchTotal };
			} else if (ev === 'artifact.updated' && typeof data?.count === 'number') {
				progress = { ...progress, produced: data.count };
			} else if (ev === 'batch.failed') {
				progress = { ...progress, failedCount: progress.failedCount + (data?.point_ids?.length || 1) };
			} else return;
			ctrl.updateProgress(progress);
		});
		const result = events.findLast((entry) => entry.event === 'run.end')?.data;
		if (!result && !ctrl.isPaused()) throw new Error('后台生成缺少结束回执');
		if (result?.stopped && !ctrl.isPaused()) throw new Error(String(result.stopped));
		return result;
	};

	ctx.effect(() => recoverJobs(root, jobExecutor, (project, error) =>
		console.warn(`cts-agent: 无法恢复 ${project} 的后台任务：${error.message}`)), 'cts-agent: recover jobs');
	ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: API, handler: (req, res) => isolateScope(() => handle(req, res)) }), `cts-agent: POST ${API}`);
	ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: CHAT, handler: (req, res) => isolateScope(() => runChat(req, res)) }), `cts-agent: POST ${CHAT}`);
	ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: GENERATE, handler: (req, res) => isolateScope(() => runGenerate(req, res)) }), `cts-agent: POST ${GENERATE}`);
	ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: REVIEW, handler: (req, res) => isolateScope(() => runReview(req, res)) }), `cts-agent: POST ${REVIEW}`);
		ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: UPLOAD, handler: runUpload }), `cts-agent: POST ${UPLOAD}`);

		const exportsRoot = path.resolve(path.join(root, 'exports'));
		const exportDownloadUrl = (absFile) => {
			if (!absFile) return '';
			const resolved = path.resolve(absFile);
			if (!resolved.startsWith(exportsRoot + path.sep)) return '';
			const rel = path.relative(exportsRoot, resolved).split(path.sep).join('/');
			return `${DOWNLOAD}?path=${encodeURIComponent(rel)}`;
		};
		const runDownload = async (req, res) => {
			const rejection = ctx.connection?.requestRejection?.(req);
			if (rejection !== undefined) {
				res.statusCode = rejection;
				res.end();
				return;
			}
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			const relative = url.searchParams.get('path') || '';
			if (!relative || relative.includes('..') || relative.includes('\0')) {
				res.statusCode = 400;
				res.end('bad path');
				return;
			}
			const resolved = path.resolve(exportsRoot, relative);
			if (!resolved.startsWith(exportsRoot + path.sep)) {
				res.statusCode = 403;
				res.end('forbidden');
				return;
			}
			const ext = path.extname(resolved).toLowerCase();
			const mime = ext === '.xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
				: ext === '.html' ? 'text/html; charset=utf-8'
					: ext === '.json' ? 'application/json; charset=utf-8'
						: ext === '.md' ? 'text/markdown; charset=utf-8'
							: ext === '.png' ? 'image/png'
								: 'application/octet-stream';
			try {
				const buffer = await fs.readFile(resolved);
				const filename = path.basename(resolved);
				res.statusCode = 200;
				res.setHeader('content-type', mime);
				if (url.searchParams.get('inline') !== '1') {
					const extName = path.extname(filename);
					const stem = extName ? filename.slice(0, -extName.length) : filename;
					const asciiStem = stem.replace(/[^\x20-\x7E]+/g, '_').replace(/^_+|_+$/g, '') || 'cts-export';
					const fallback = `${asciiStem}${extName}`;
					res.setHeader('content-disposition', `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
				}
				res.setHeader('cache-control', 'no-store');
				res.end(buffer);
			} catch {
				res.statusCode = 404;
				res.end('not found');
			}
		};
		ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: DOWNLOAD, handler: runDownload }), `cts-agent: GET ${DOWNLOAD}`);

		const runFile = async (req, res) => {
			const rejection = ctx.connection?.requestRejection?.(req);
			if (rejection !== undefined) {
				res.statusCode = rejection;
				res.end();
				return;
			}
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			const relative = url.searchParams.get('path') || '';
			const fileScope = url.searchParams.get('scope') || 'projects';
			const projectParam = url.searchParams.get('project') || '';
			if (relative === '' || relative.includes('..')) {
				res.statusCode = 400;
				res.end('bad path');
				return;
			}
			let rootDir = fileScope === 'pool'
				? path.join(root, 'assets', 'inbox')
				: (!projectParam && relative.startsWith(POOL_DESIGN_KEY + '/') ? path.join(root, 'design') : path.join(root, 'projects'));
			if (projectParam) {
				const info = await findProject(config, projectParam);
				if (!info) {
					res.statusCode = 404;
					res.end('not found');
					return;
				}
				rootDir = info.dir;
			}
			const absolute = path.join(rootDir, relative);
			const resolved = path.resolve(absolute);
			const allowedRoot = path.resolve(rootDir);
			if (!resolved.startsWith(allowedRoot + path.sep) && resolved !== allowedRoot) {
				res.statusCode = 403;
				res.end('forbidden');
				return;
			}
			const type = /\.pdf$/i.test(resolved) ? 'application/pdf'
				: /\.png$/i.test(resolved) ? 'image/png'
					: /\.jpe?g$/i.test(resolved) ? 'image/jpeg'
						: /\.webp$/i.test(resolved) ? 'image/webp'
							: /\.svg$/i.test(resolved) ? 'image/svg+xml'
								: 'application/octet-stream';
			try {
				const buffer = await fs.readFile(resolved);
				res.statusCode = 200;
				res.setHeader('content-type', type);
				if (/\.pdf$/i.test(resolved)) res.setHeader('content-disposition', 'inline');
				res.setHeader('cache-control', 'max-age=300');
				res.end(buffer);
			} catch {
				res.statusCode = 404;
				res.end('not found');
			}
		};

		const runOAuthStart = async (req, res) => {
			const rejection = ctx.connection?.requestRejection?.(req);
			if (rejection !== undefined) {
				res.statusCode = rejection;
				res.end();
				return;
			}
			try {
				const redirectUri = `${originOf(req)}${OAUTH_CALLBACK}`;
				const url = await startPixsoOAuth(root, redirectUri);
				res.statusCode = 302;
				res.setHeader('location', url);
				res.end();
			} catch (error) {
				res.statusCode = 500;
				res.setHeader('content-type', 'text/plain; charset=utf-8');
				res.end(`授权启动失败：${error instanceof Error ? error.message : String(error)}`);
			}
		};

		const runOAuthCallback = async (req, res) => {
			const url = new URL(req.url, 'http://127.0.0.1');
			const code = url.searchParams.get('code') || '';
			const state = url.searchParams.get('state') || '';
			const failed = url.searchParams.get('error') || '';
			res.setHeader('content-type', 'text/html; charset=utf-8');
			if (failed !== '' || code === '') {
				res.statusCode = 400;
				res.end(`<h3>授权失败</h3><p>${failed || '缺少 code'}</p>`);
				return;
			}
			try {
				await finishPixsoOAuth(root, { code, state });
				res.statusCode = 200;
				res.end(`<meta charset="utf-8"><h3>Pixso 授权成功</h3><p>可以回到测试 Agent，点「检测连接」。</p><p><a href="/">返回</a></p>`);
			} catch (error) {
				res.statusCode = 400;
				res.end(`<h3>授权失败</h3><p>${error instanceof Error ? error.message : String(error)}</p>`);
			}
		};

		// A fixed local port keeps redirect_uri stable across DSH restarts (the GUI
		// port changes every launch, which would otherwise force a re-registration).
		let oauthServer = null;
		const oauthListening = () => Boolean(oauthServer && oauthServer.listening);
		try {
			oauthServer = http.createServer(async (req, res) => {
				const url = new URL(req.url || '/', `http://127.0.0.1:${OAUTH_PORT}`);
				if (url.pathname === JSDESIGN_BRIDGE) {
					await runJsDesignBridge(req, res);
					return;
				}
				if (!url.pathname.startsWith('/callback')) {
					res.writeHead(404).end('not found');
					return;
				}
				res.setHeader('content-type', 'text/html; charset=utf-8');
				const code = url.searchParams.get('code') || '';
				const state = url.searchParams.get('state') || '';
				const failed = url.searchParams.get('error') || '';
				if (failed || !code) {
					await recordCallback(root, { ok: false, error: failed || 'missing code', port: OAUTH_PORT }).catch(() => {});
					res.statusCode = 400;
					res.end(`<meta charset="utf-8"><h3>Pixso 授权失败</h3><p>${failed || '缺少 code'}</p>`);
					return;
				}
				try {
					await finishPixsoOAuth(root, { code, state });
					await recordCallback(root, { ok: true, port: OAUTH_PORT }).catch(() => {});
					res.end('<meta charset="utf-8"><h3>Pixso 授权成功</h3><p>可以回到测试 Agent，点「检测连接」。</p>');
				} catch (error) {
					await recordCallback(root, { ok: false, error: error instanceof Error ? error.message : String(error), port: OAUTH_PORT }).catch(() => {});
					res.statusCode = 400;
					res.end(`<meta charset="utf-8"><h3>授权失败</h3><p>${error instanceof Error ? error.message : String(error)}</p>`);
				}
			});
			oauthServer.on('error', () => { oauthServer = null; });
			oauthServer.listen(OAUTH_PORT, '127.0.0.1');
			oauthServer.unref?.();
		} catch {
			oauthServer = null;
		}
		ctx.effect(() => () => oauthServer?.close(), 'cts-agent: oauth callback server');

		const jsDesignBridge = { sessionId: '', lastSeen: 0, document: null, pendingCmds: [], waiters: new Map() };
		const runJsDesignBridge = async (req, res) => {
			res.setHeader('access-control-allow-origin', '*');
			res.setHeader('access-control-allow-methods', 'POST, OPTIONS');
			res.setHeader('access-control-allow-headers', 'content-type');
			res.setHeader('access-control-allow-private-network', 'true');
			if (req.method === 'OPTIONS') {
				res.statusCode = 204;
				res.end();
				return;
			}
			const chunks = [];
			let total = 0;
			const limit = 32 * 1024 * 1024;
			for await (const chunk of req) {
				total += chunk.length;
				if (total > limit) { sendJson(res, 413, { ok: false, error: '请求体过大' }); return; }
				chunks.push(chunk);
			}
			let payload = {};
			try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
			catch { sendJson(res, 400, { ok: false, error: 'JSON 无效' }); return; }
			if (payload.op === 'poll') {
				jsDesignBridge.lastSeen = Date.now();
				if (payload.session_id) jsDesignBridge.sessionId = String(payload.session_id);
				if (payload.document) jsDesignBridge.document = payload.document;
				const cmd = jsDesignBridge.pendingCmds.shift() || null;
				sendJson(res, 200, { ok: true, cmd });
				return;
			}
			if (payload.op === 'result' && payload.cmd_id) {
				const waiter = jsDesignBridge.waiters.get(String(payload.cmd_id));
				if (waiter) {
					jsDesignBridge.waiters.delete(String(payload.cmd_id));
					if (payload.ok) waiter.resolve(payload.data);
					else waiter.reject(new Error(String(payload.error || '即时设计插件导出失败')));
				}
				sendJson(res, 200, { ok: true });
				return;
			}
			sendJson(res, 400, { ok: false, error: '未知桥接操作' });
		};
		ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: JSDESIGN_BRIDGE, handler: runJsDesignBridge }), `cts-agent: POST ${JSDESIGN_BRIDGE}`);
		ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: FILE, handler: runFile }), `cts-agent: GET ${FILE}`);
		ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: OAUTH_START, handler: runOAuthStart }), `cts-agent: GET ${OAUTH_START}`);
		ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: OAUTH_CALLBACK, handler: runOAuthCallback }), `cts-agent: GET ${OAUTH_CALLBACK}`);

	try {
		ctx.tools.register({
			name: 'cts_projects',
			description: 'List cockpit test projects and, for one project, its PRD / signal / design inventory. Read-only.',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['action'],
				properties: {
					action: { type: 'string', enum: ['list', 'summary'] },
					project: { type: 'string', description: 'Project id from action "list".' }
				}
			},
			execute: async (input) => {
				if (input.action === 'list') return JSON.stringify(await listProjects(config));
				if (!input.project) throw new Error('action "summary" 需要 project');
				return JSON.stringify(await summary(config, input.project));
			}
		});
		ctx.tools.register({
			name: 'cts_check',
			description: 'Run the deterministic case linter: missing expected/steps, unresolved references, unbound controls and signals.',
			parameters: { type: 'object', additionalProperties: false, required: ['project'], properties: { project: { type: 'string' } } },
			execute: async (input) => {
				const cases = await loadArtifact(root, input.project, 'cases');
				const points = await loadArtifact(root, input.project, 'points');
				const facts = await loadArtifact(root, input.project, 'facts');
				const issues = lint(cases.items, new Set(points.items.map((point) => point.point_id)), new Set(facts.items.map((fact) => fact.fact_id)));
				return JSON.stringify({ errorCount: issues.filter((issue) => issue.severity !== 'warning').length, issues: issues.slice(0, 30) });
			}
		});
		ctx.tools.register({
			name: 'cts_history',
			description: 'Search the legacy workbench history: how a similar requirement was defined or tested before.',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['query'],
				properties: { query: { type: 'string' }, limit: { type: 'number' } }
			},
			execute: async (input) => JSON.stringify(searchHistory(root, String(input.query || ''), input.limit))
		});
		ctx.tools.register({
			name: 'cts_evidence',
			description: 'Cockpit test evidence: build the evidence index for a project, then search or read citable chunks (E-xxxx).',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['action', 'project'],
				properties: {
					action: { type: 'string', enum: ['build', 'search', 'read'] },
					project: { type: 'string' },
					query: { type: 'string' },
					id: { type: 'string' },
					limit: { type: 'number' }
				}
			},
			execute: async (input) => {
				if (input.action === 'build') {
					const item = await findProject(config, input.project);
					const { document } = await buildEvidence(config, item, root);
					return JSON.stringify(document.stats);
				}
				if (input.action === 'search') return JSON.stringify(await searchEvidence(config, input.project, root, String(input.query || ''), { limit: input.limit }));
				if (input.action === 'read') return JSON.stringify(await readEvidence(config, input.project, root, String(input.id || '')));
				throw new Error(`未知操作：${input.action}`);
			}
		});
	} catch (error) {
		ctx.logger?.warn?.(`cts-agent: 注册工具失败: ${error instanceof Error ? error.message : String(error)}`);
	}
}
