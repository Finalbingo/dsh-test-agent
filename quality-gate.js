import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { currentModule } from './scope.js';
import { digestOf, isPointCopy, readJsonSafeSync } from './artifacts.js';
import { evaluateContractEligibility, evaluatePointEligibility } from './scene-eligibility.js';
import { computeEquivalenceDigest } from './numeric-audit.js';

/**
 * One gate for every path that can turn a candidate into an approval:
 * artifact.approve, the Excel review reflow and package.freeze. A structural
 * lint pass is recorded as lint_passed and leaves the case a candidate; only a
 * review record written against this exact content can approve it.
 */
export const REVIEW_FIELDS = ['review_status', 'reviewed_at', 'review_conclusion', 'review_comment', 'reviewer', 'lint_passed', 'review_digest', 'review_kind'];
const DERIVED_DISPLAY_FIELDS = ['prd_clause', 'prd_l2', 'prd_l3', 'prd_l4', 'prd_l5', 'prd_location', 'prd_page'];

export function caseContentDigest(item) {
	const content = { ...item };
	for (const key of REVIEW_FIELDS) delete content[key];
	for (const key of DERIVED_DISPLAY_FIELDS) delete content[key];
	return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

export function reviewsPath(dataRoot, projectId) {
	return path.join(dataRoot, 'artifacts', projectId, currentModule(), 'case-reviews.json');
}

export function loadReviews(dataRoot, projectId) {
	const doc = readJsonSafeSync(reviewsPath(dataRoot, projectId), () => ({ version: 0, updatedAt: null, items: [], equivalence_decisions: [] }), { artifact: 'case-reviews' });
	if (!Array.isArray(doc.equivalence_decisions)) doc.equivalence_decisions = [];
	return doc;
}

export function saveReviews(dataRoot, projectId, document) {
	const file = reviewsPath(dataRoot, projectId);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const next = {
		version: (document.version || 0) + 1,
		updatedAt: new Date().toISOString(),
		items: document.items || [],
		equivalence_decisions: Array.isArray(document.equivalence_decisions) ? document.equivalence_decisions : []
	};
	fs.writeFileSync(file + '.tmp', JSON.stringify(next, null, 1));
	fs.renameSync(file + '.tmp', file);
	return next;
}

/** 录入人工等价裁决（R06 / R1.1-03）：由服务端确定性计算 content_digest，严禁模型代签或信任客户端伪造摘要。 */
export function recordEquivalenceDecision(dataRoot, projectId, decision) {
	if (!decision || typeof decision !== 'object') throw new Error('等价裁决内容不能为空');
	if (decision.decided_by !== undefined && String(decision.decided_by).trim() !== '' && String(decision.decided_by).trim() !== 'human') {
		throw new Error(`严禁非人工身份签发等价裁决：decided_by=${decision.decided_by}`);
	}
	const required = [
		['obligation_id', '义务ID'],
		['expected_target', '原始目标'],
		['actual_target', '被裁决目标'],
		['evidence_version', '来源版本'],
		['reviewer', '裁决人'],
		['basis', '裁决依据']
	];
	for (const [k, label] of required) {
		if (!String(decision[k] || '').trim()) {
			throw new Error(`人工等价裁决缺少必填字段：${label}（${k}）`);
		}
	}
	if (decision.approved !== true) throw new Error('等价裁决必须明确 approved: true');
	const serverDigest = computeEquivalenceDigest({
		obligation_id: decision.obligation_id,
		evidence_version: decision.evidence_version,
		expected_target: decision.expected_target,
		actual_target: decision.actual_target,
		object: decision.object || '',
		kind: decision.kind || '',
		delay_s: decision.delay_s ?? '',
		since: decision.since || '',
		signal: decision.signal || '',
		direction: decision.direction || ''
	});
	if (decision.content_digest !== undefined && String(decision.content_digest).trim() !== '' && String(decision.content_digest).trim() !== serverDigest) {
		throw new Error(`人工等价裁决摘要不匹配：服务端计算为 ${serverDigest}，收到 ${decision.content_digest}`);
	}
	const document = loadReviews(dataRoot, projectId);
	const list = Array.isArray(document.equivalence_decisions) ? document.equivalence_decisions.slice() : [];
	const entry = {
		obligation_id: String(decision.obligation_id).trim(),
		expected_target: String(decision.expected_target).trim(),
		actual_target: String(decision.actual_target).trim(),
		evidence_version: String(decision.evidence_version).trim(),
		object: String(decision.object || '').trim(),
		kind: String(decision.kind || '').trim(),
		delay_s: decision.delay_s ?? '',
		since: String(decision.since || '').trim(),
		signal: String(decision.signal || '').trim(),
		direction: String(decision.direction || '').trim(),
		content_digest: serverDigest,
		reviewer: String(decision.reviewer).trim(),
		basis: String(decision.basis).trim(),
		approved: true,
		decided_by: 'human',
		decided_at: new Date().toISOString()
	};
	const idx = list.findIndex((d) => d.obligation_id === entry.obligation_id && d.content_digest === entry.content_digest);
	if (idx >= 0) list[idx] = entry;
	else list.push(entry);
	document.equivalence_decisions = list;
	return saveReviews(dataRoot, projectId, document);
}

/** Keep the first decision: a later pass must not erase a first-round rejection. */
export function recordReview(dataRoot, projectId, entry) {
	return recordReviews(dataRoot, projectId, [entry]).items.find((item) => item.case_id === entry.case_id);
}

export function recordReviews(dataRoot, projectId, entries) {
	const document = loadReviews(dataRoot, projectId);
	for (const entry of entries) {
		const index = document.items.findIndex((item) => item.case_id === entry.case_id);
		const previous = index >= 0 ? document.items[index] : null;
		const history = [...(previous?.history || [])];
		if (previous) history.push({ case_digest: previous.case_digest, review_kind: previous.review_kind, conclusion: previous.conclusion, reviewer: previous.reviewer, at: previous.at, fields: previous.fields, findings: previous.findings });
		const next = {
			case_id: entry.case_id,
			// 变体锚：重生成会换 case_id，首审必须按变体（测试点）保留，否则首审率被抬高。
			variant_id: entry.variant_id || previous?.variant_id || null,
			case_digest: entry.case_digest,
			review_kind: entry.review_kind,
			conclusion: entry.conclusion,
			reviewer: entry.reviewer,
			fields: entry.fields || {},
			// 同码多项必须逐条留档：按错误码做键会把 3 条同类发现压成 1 条。
			findings: entry.findings || [],
			basis: entry.basis || '',
			at: new Date().toISOString(),
			first_result: previous?.first_result || entry.conclusion,
			first_at: previous?.first_at || new Date().toISOString(),
			history
		};
		if (index >= 0) document.items[index] = next;
		else document.items.push(next);
	}
	return saveReviews(dataRoot, projectId, document);
}

// 结构检查通过 is deliberately absent: a lint pass is not a content approval.
export const PASS = new Set(['通过', 'approved', 'pass']);

/**
 * 逐 ID 回执校验：漏答、外来编号、重复编号都让整页失败，绝不把「模型没答」当成通过。
 * @param {object} parsed 模型返回的 JSON
 * @param {string[]} ids 本页请求的用例编号，顺序即请求顺序
 */
export function validateReceipts(parsed, ids) {
	if (!Array.isArray(parsed?.receipts)) throw new Error('独立审查未返回逐 ID 回执（receipts），请重试');
	const wanted = new Set(ids);
	const seen = new Set();
	const rows = [];
	for (const row of parsed.receipts) {
		const id = String(row?.case_id || '');
		if (!wanted.has(id)) throw new Error(`回执包含未请求的用例编号：${id || '空'}`);
		if (seen.has(id)) throw new Error(`回执重复返回用例编号：${id}`);
		seen.add(id);
		const findings = (Array.isArray(row.findings) ? row.findings : [])
			.filter((entry) => entry && typeof entry.message === 'string' && entry.message.trim())
			.map((entry) => ({ code: String(entry.code || 'REVIEW'), field: String(entry.field || ''), message: entry.message,
				...(typeof entry.evidence_ref === 'string' && entry.evidence_ref ? { evidence_ref: entry.evidence_ref } : {}),
				...(typeof entry.quote === 'string' && entry.quote ? { quote: entry.quote } : {}),
				...(typeof entry.suggestion === 'string' && entry.suggestion ? { suggestion: entry.suggestion } : {}) }));
		const conclusion = String(row.conclusion || '');
		if (!['通过', '待修改', '待证据'].includes(conclusion)) throw new Error(`用例 ${id} 的回执结论无效：${conclusion || '空'}`);
		if ((conclusion === '通过') !== (findings.length === 0)) throw new Error(`用例 ${id} 的回执结论与发现条数不一致`);
		rows.push({ case_id: id, conclusion, findings });
	}
	const missing = ids.filter((id) => !seen.has(id));
	if (missing.length) throw new Error(`回执缺少用例编号：${missing.join('、')}`);
	return rows;
}

export function reviewPagesPath(dataRoot, projectId, stage = 'cases') {
	return path.join(dataRoot, 'artifacts', projectId, currentModule(), stage === 'cases' ? 'review-pages.json' : `review-pages-${stage}.json`);
}

export function loadReviewPages(dataRoot, projectId, stage) {
	return readJsonSafeSync(reviewPagesPath(dataRoot, projectId, stage), () => ({ baseline: null, config: null, pages: {} }), { artifact: 'review-pages' });
}

/**
 * 评审配置键必须覆盖全部有效输入：换模型、换提示/Skill、换参数或换证据版本都要重审，
 * 否则旧回执会冒充新配置下的独立评审。prompt 传空页提示骨架（已含 Skill 正文）。
 */
export function reviewConfigKey({ reviewer, pageSize, skill, provider, model, prompt, params, evidence, stage = '', qualityRuleVersion = '' }) {
	return digestOf({ reviewer, page_size: pageSize, skill: skill || '', provider, model,
		prompt: digestOf(prompt), params, evidence: evidence || '', stage: stage || '', quality_rule_version: qualityRuleVersion || '' });
}

/** 成功页按「内容基线 + 评审配置 + 页内 ID」留档；基线或配置一变，旧回执一律不再复用。 */
export function saveReviewPage(dataRoot, projectId, { baseline, config, ids, receipts }, stage) {
	const document = loadReviewPages(dataRoot, projectId, stage);
	const next = document.baseline === baseline && document.config === config ? document : { baseline, config, pages: {} };
	next.pages[digestOf(ids)] = { ids, receipts, at: new Date().toISOString() };
	const file = reviewPagesPath(dataRoot, projectId, stage);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file + '.tmp', JSON.stringify(next, null, 1));
	fs.renameSync(file + '.tmp', file);
	return next;
}

/**
 * 首审按变体统计：同一变体在旧编号下的首次退回不能被新编号的通过掩盖。
 * @param {object} document case-reviews 文档
 * @param {Map<string,string>} variantOf case_id → variant_id（缺失时由调用方按测试点补齐）
 */
export function firstReviewStats(document, variantOf = new Map(), scope = null) {
	const earliest = new Map();
	for (const entry of document.items || []) {
		const variant = entry.variant_id || variantOf.get(entry.case_id) || entry.case_id;
		if (scope && !scope.has(variant)) continue;
		const events = [...(entry.history || []), entry.at ? entry : {
			at: entry.first_at, conclusion: entry.first_result || entry.conclusion, review_kind: entry.review_kind
		}];
		for (const event of events) {
			if (!event.at || ['model', 'lint'].includes(event.review_kind)) continue;
			const prior = earliest.get(variant);
			if (!prior || event.at < prior.at) earliest.set(variant, {
				at: event.at, conclusion: event.conclusion, variant_id: variant, case_id: entry.case_id
			});
		}
	}
	const rows = [...earliest.values()];
	const passed = rows.filter((row) => PASS.has(row.conclusion)).length;
	return { denominator: scope?.size ?? rows.length, reviewed: rows.length, passed, returned: rows.length - passed, rows };
}

/**
 * @returns {{ok: boolean, reasons: string[], lint_passed: boolean}}
 */
export function approvalGate(item, { reviews, errors = [], point, points, cases }) {
	const reasons = [];
	const blocking = errors.filter((entry) => entry.severity !== 'warning');
	const lintPassed = blocking.length === 0;
	if (!lintPassed) reasons.push(...blocking.map((entry) => `${entry.code}: ${entry.message}`));
	if (!String(item?.case_id || '').trim()) reasons.push('缺少正式用例编号（case_id）');
	if (!point) reasons.push(`来源测试点不存在：${item.point_id}`);
	else if (point.review_status !== 'approved') reasons.push(`来源测试点未批准：${item.point_id}`);
	if (item.deferred_items?.length || item.expected_items?.some((entry) => entry.unresolved || entry.blocking)) reasons.push('存在待裁决判据，请先补足可执行条件或完成裁决');
	if (points && cases && cases.source_points_digest !== digestOf(points.items)) reasons.push('用例基线与当前测试点不一致，请重新生成');
	if (isPointCopy(item, point)) reasons.push('用例只是把测试点动作复制成唯一步骤，未经展开，不能批准');
	const record = (reviews?.items || []).find((entry) => entry.case_id === item.case_id);
	const digest = caseContentDigest(item);
	if (!record) reasons.push('缺少本版本的逐例评审记录');
	else if (record.case_digest !== digest) reasons.push(`评审记录对应旧内容（${record.case_digest.slice(0, 12)}…），当前内容为 ${digest.slice(0, 12)}…，请重新评审`);
	else if (record.review_kind === 'lint') reasons.push('只有结构检查记录，缺少独立内容评审');
	else if (record.review_kind === 'model') reasons.push('只有模型原始回执，未经独立裁决，不能批准');
	else if (!PASS.has(record.conclusion)) reasons.push(`评审结论未通过：${record.conclusion}`);
	return { ok: reasons.length === 0, reasons, lint_passed: lintPassed, case_digest: digest };
}

/** Structural pass is recorded, never promoted to approved. */
export function markLintPassed(item, errors) {
	const blocking = errors.filter((entry) => entry.severity !== 'warning');
	item.lint_passed = blocking.length === 0;
	if (item.review_status === 'approved' && !item.lint_passed) item.review_status = 'candidate';
	return item;
}

/**
 * 导出放行：已裁决但未通过的行不得进入交付；未评审的行照常带出并标注“待评审”，
 * 这样早期草稿仍可导出，接收方也看得见真实结论。
 * @param {object[]} items 用例行（就地标注，调用方传入的应是内存副本）
 * @param {object} decisions case_id → {rejected, conclusion, comment, findings, reviewer}
 * @param {boolean} includeAll 显式全量导出
 */
export function applyReviewExport(items, decisions, includeAll = false) {
	const rows = items.filter((item) => includeAll || !decisions[item.case_id]?.rejected);
	for (const item of rows) {
		const defaultConclusion = (item.needs_clarification || item.review_status === '待确认') ? '待确认' : '待评审';
		const decision = decisions[item.case_id] || { conclusion: defaultConclusion, comment: '', findings: [], reviewer: '' };
		item.review_conclusion = decision.conclusion;
		item.review_comment = decision.comment;
		item.review_findings = decision.findings?.length ? JSON.stringify(decision.findings) : '';
		item.reviewer = decision.reviewer || '';
		const dbcGapNotes = (decision.findings || [])
			.filter((f) => f && (f.code === 'DBC_SIGNAL_MISSING' || f.code === 'DBC_MESSAGE_MISSING') && f.message)
			.map((f) => String(f.message));
		if (dbcGapNotes.length) item._dbc_gap_notes = [...new Set(dbcGapNotes)];
	}
	return { items: rows, excluded: items.length - rows.length };
}

/**
 * 确定性三色异常分流引擎（Review-by-Exception，零大模型开销）：
 * - approved：已正式批准
 * - red：红灯阻断（缺必填/结构错误/AI审查打回/非必测分支），禁止批量放行
 * - yellow：黄灯重点裁决（P0 核心项/含延期或待确认缺口/信号绑定歧义/尚未独立审查），需人工重点看
 * - green：绿灯常规项（证据齐全、零阻塞错误、AI审查已判通过），支持一键人工签收
 */
export function classifyApprovalBuckets(kind, items = [], context = {}) {
	const byId = {};
	const counts = { approved: 0, red: 0, yellow: 0, green: 0, total: items.length };
	const pendingBindings = new Set(
		(context.bindings?.items || [])
			.filter((b) => b.status === 'ambiguous' || b.status === 'unmatched')
			.map((b) => b.subject?.name)
			.filter(Boolean)
	);
	const hasUnresolvedBinding = (text) => {
		if (!pendingBindings.size || !text) return false;
		for (const name of pendingBindings) {
			if (name.length >= 2 && text.includes(name)) return true;
		}
		return false;
	};
	const TBD_RE = /\bTBD\b|待确认|待定|原文未明确|PRD未明确/i;

	if (kind === 'contracts') {
		const openConflicts = new Set((context.conflicts?.items || []).filter((c) => c.status === 'open')
			.flatMap((c) => [c.contract_id, c.related?.id]).filter(Boolean));
		const factIds = context.factIds instanceof Set ? context.factIds : null;
		for (const item of items) {
			const id = item.contract_id;
			if (!id) continue;
			const overlap = context.contractConflicts?.get(id);
			if (overlap?.size || context.staleContractIds?.has(id)) {
				byId[id] = { bucket: 'red', reasons: overlap?.size ? [...overlap] : ['当前来源或裁决已变化，需要重新确认'] };
				counts.red += 1;
				continue;
			}
			const elig = evaluateContractEligibility(item, { factIds, openConflicts, hasUnresolvedBinding });
			if (item.status === 'approved') {
				if (elig.ok) {
					byId[id] = { bucket: 'approved', reasons: [], sceneType: elig.sceneType };
					counts.approved += 1;
				} else {
					byId[id] = { bucket: 'red', reasons: [`已批准但当前资格失效：${elig.redReasons.join('；')}`], sceneType: elig.sceneType };
					counts.red += 1;
				}
				continue;
			}
			if (!elig.ok) {
				byId[id] = { bucket: 'red', reasons: elig.redReasons, sceneType: elig.sceneType };
				counts.red += 1;
				continue;
			}
			if (elig.yellowReasons.length) {
				byId[id] = { bucket: 'yellow', reasons: elig.yellowReasons, sceneType: elig.sceneType };
				counts.yellow += 1;
			} else {
				byId[id] = { bucket: 'green', reasons: ['要素齐全且无冲突'], sceneType: elig.sceneType };
				counts.green += 1;
			}
		}
		return { byId, counts };
	}

	if (kind === 'points') {
		const pointQuality = context.pointQuality || {};
		const factIds = context.factIds instanceof Set ? context.factIds : null;
		for (const item of items) {
			const id = item.point_id;
			if (!id) continue;
			const elig = evaluatePointEligibility(item, { factIds, pointQuality, hasUnresolvedBinding });
			if (item.review_status === 'approved') {
				if (elig.ok) {
					byId[id] = { bucket: 'approved', reasons: [], p0: item.priority === 'P0', sceneType: elig.sceneType };
					counts.approved += 1;
				} else {
					byId[id] = { bucket: 'red', reasons: [`已批准但当前资格失效：${elig.redReasons.join('；')}`], p0: item.priority === 'P0', sceneType: elig.sceneType };
					counts.red += 1;
				}
				continue;
			}
			if (!elig.ok) {
				byId[id] = { bucket: 'red', reasons: elig.redReasons, p0: item.priority === 'P0', sceneType: elig.sceneType };
				counts.red += 1;
				continue;
			}
			if (elig.yellowReasons.length) {
				byId[id] = { bucket: 'yellow', reasons: elig.yellowReasons, p0: item.priority === 'P0', sceneType: elig.sceneType };
				counts.yellow += 1;
			} else {
				byId[id] = { bucket: 'green', reasons: ['来源齐全且零质量告警'], p0: false, sceneType: elig.sceneType };
				counts.green += 1;
			}
		}
		return { byId, counts };
	}

	// kind === 'cases'
	const reviewByCase = new Map((context.reviews?.items || []).map((r) => [r.case_id, r]));
	const agentReviewByCase = new Map((context.agentReview?.items || []).map((r) => [r.object_id || r.case_id, r]));
	const pointById = context.pointById instanceof Map
		? context.pointById
		: new Map((context.points || []).map((p) => [p.point_id, p]));
	const lintErrorsByCase = context.lintErrorsByCase instanceof Map ? context.lintErrorsByCase : new Map();
	const dbcErrorsByCase = context.dbcErrorsByCase instanceof Map ? context.dbcErrorsByCase : new Map();
	const quoteWarningsByCase = context.quoteWarningsByCase instanceof Map ? context.quoteWarningsByCase : new Map();
	const mutationWarningsByCase = context.mutationWarningsByCase instanceof Map ? context.mutationWarningsByCase : new Map();
	// 判据集合与信号完全相同的用例＝重复劳动；步骤可能仍有差异，所以只提示合并、不自动删。
	const flatText = (value) => String(value ?? '').replace(/[\s，,。；;：:、()（）【】[\]"'“”‘’_\-/]+/g, '').toLowerCase();
	const assertionKey = (item) => {
		const checks = (item.expected_items || []).length
			? (item.expected_items || []).map((entry) => `${flatText(entry.object)}${flatText(entry.target)}`).sort().join('|')
			: flatText(item.expected);
		if (checks === '') return '';
		const sigs = (item.signals || []).map((entry) => flatText(entry?.name || entry?.target || entry)).sort().join(',');
		return `${checks}#${sigs}`;
	};
	const dupCount = new Map();
	for (const item of items) {
		const key = assertionKey(item);
		if (key !== '') dupCount.set(key, (dupCount.get(key) || 0) + 1);
	}

	for (const item of items) {
		const id = item.case_id;
		if (!id) continue;
		const isP0 = item.priority === 'P0';
		const digest = caseContentDigest(item);
		const rec = reviewByCase.get(id);
		const agentRec = agentReviewByCase.get(id);
		const freshRec = rec && rec.case_digest === digest ? rec : null;
		const freshConclusion = freshRec?.conclusion || (agentRec && (!agentRec.case_digest || agentRec.case_digest === digest) ? agentRec.conclusion : '');
		const modelPassed = Boolean(freshConclusion && PASS.has(freshConclusion));

		const redReasons = [];
		const pendingCount = (item.deferred_items || []).length + (item.expected_items || []).filter((entry) => entry.unresolved).length;
		const lintErrs = lintErrorsByCase.get(id) || [];
		const dbcErrs = dbcErrorsByCase.get(id) || [];
		if (lintErrs.length) redReasons.push(`结构校验未通过（${lintErrs[0].code || 'LINT'}）`);
		else if (!(item.steps?.length) || !(item.expected_items?.length)) redReasons.push('缺少执行步骤或预期结果');
		if (dbcErrs.length) redReasons.push(`通信校验未通过（${dbcErrs[0].code || dbcErrs[0].status || 'DBC'}）`);
		const pt = pointById.get(item.point_id);
		if (!pt) redReasons.push('来源测试点缺失');
		else if (pt.review_status !== 'approved') redReasons.push('来源测试点尚未批准');
		if (freshConclusion === '待修改') {
			const fCount = (freshRec?.findings || agentRec?.findings || []).length;
			redReasons.push(`AI 审查打回（${fCount || 1} 处待修改）`);
		}
		if (item.review_status === 'approved') {
			const approvedInvalid = [...redReasons];
			if (pendingCount) approvedInvalid.push('仍有待裁决判据');
			if (!freshRec || freshRec.review_kind === 'lint' || freshRec.review_kind === 'model' || !PASS.has(freshRec.conclusion)) {
				approvedInvalid.push('缺少本版本有效人工/独立裁决回执');
			}
			if (approvedInvalid.length) {
				byId[id] = { bucket: 'red', reasons: [`已批准但当前资格失效：${approvedInvalid.join('；')}`], p0: isP0, modelPassed: false };
				counts.red += 1;
			} else {
				byId[id] = { bucket: 'approved', reasons: [], p0: isP0, modelPassed: true };
				counts.approved += 1;
			}
			continue;
		}
		if (redReasons.length) {
			byId[id] = { bucket: 'red', reasons: redReasons, p0: isP0, modelPassed: false };
			counts.red += 1;
			continue;
		}

		const yellowReasons = [];
		if (pendingCount) yellowReasons.push(`含 ${pendingCount} 项待裁决判据`);
		if (freshConclusion === '待证据') yellowReasons.push('AI 审查标记待补充证据');
		if (!modelPassed) yellowReasons.push('尚未完成独立审查');
		if (isP0) yellowReasons.push('★ P0 核心主流程/高危项');
		const joined = `${item.title || ''} ${item.expected || ''}`;
		if (TBD_RE.test(joined)) yellowReasons.push('含待确认/TBD条款');
		const twins = (dupCount.get(assertionKey(item)) || 1) - 1;
		if (twins > 0) yellowReasons.push(`另有 ${twins} 条用例判据与信号完全相同（疑重复，合并或写出差异）`);
		if ((quoteWarningsByCase.get(id) || []).length) yellowReasons.push('引号文案未在现行 PRD 原样命中，请人工核对');
		if ((mutationWarningsByCase.get(id) || []).length) yellowReasons.push('变异验证提示预期可能过软，建议复核');

		if (yellowReasons.length) {
			byId[id] = { bucket: 'yellow', reasons: yellowReasons, p0: isP0, modelPassed };
			counts.yellow += 1;
		} else {
			byId[id] = { bucket: 'green', reasons: ['结构零错误 · AI 审查已通过'], p0: false, modelPassed: true };
			counts.green += 1;
		}
	}
	return { byId, counts };
}
