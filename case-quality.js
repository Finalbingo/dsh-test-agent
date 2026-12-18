/**
 * 统一质量计算入口（B1-Q02）：
 * 只读、纯函数、可测试，供生成、批内回炉、缺陷补跑、单条/批量审批、
 * 人工分流签收、评审回流、导出与正式冻结共用，消除多入口口径分裂。
 */
import { lint, caseVariant, digestOf, isPointCopy } from './artifacts.js';
import { auditCases, suggestSignals } from './signal-audit.js';
import { approvalGate, caseContentDigest, PASS } from './quality-gate.js';

export { classifySceneType, evaluateContractEligibility, evaluatePointEligibility } from './scene-eligibility.js';

export const QUALITY_RULE_VERSION = 'b1-2026-12-17';

/** 统一协议硬缺陷状态集合（含报文歧义） */
export const HARD_DBC_STATUSES = new Set([
	'unknown_signal',
	'unknown_message',
	'ambiguous_message',
	'value_out_of_range'
]);

/** 统一协议状态映射与处置策略（覆盖 signal-audit.js 全部状态） */
export const DBC_STATUS_POLICY = {
	unknown_signal: {
		code: 'DBC_SIGNAL_MISSING',
		severity: 'error',
		disposition: 'repair'
	},
	unknown_message: {
		code: 'DBC_MESSAGE_MISSING',
		severity: 'error',
		disposition: 'repair'
	},
	ambiguous_message: {
		code: 'DBC_MESSAGE_AMBIGUOUS',
		severity: 'error',
		disposition: 'clarify_protocol'
	},
	value_out_of_range: {
		code: 'DBC_VALUE_OUT_OF_RANGE',
		severity: 'error',
		disposition: 'repair'
	},
	name_format_differs: {
		code: 'DBC_NAME_FORMAT_DIFFERS',
		severity: 'warning',
		disposition: 'clarify_protocol'
	},
	message_only: {
		code: 'DBC_MESSAGE_ONLY',
		severity: 'warning',
		disposition: 'clarify_protocol'
	},
	value_undefined: {
		code: 'DBC_VALUE_UNDEFINED',
		severity: 'warning',
		disposition: 'clarify_protocol'
	}
};

function mapLintDisposition(err) {
	if (err.severity === 'warning') return 'warn';
	if (err.disposition) return err.disposition;
	if (err.code === 'ALL_ASSERTIONS_DEFERRED' || err.code === 'EXPECTED_EMPTY') {
		return err.code === 'ALL_ASSERTIONS_DEFERRED' ? 'clarify_requirement' : 'repair';
	}
	if (err.code === 'STEP_PLACE_AMBIGUOUS') return 'human_review';
	if (err.code === 'DUPLICATE_CASE_ID' || err.code === 'DUPLICATE_CANDIDATE_ID') return 'repair';
	return 'repair';
}

function extractSourceRefs(item, point) {
	const refs = new Set();
	for (const m of `${item?.basis || ''} ${item?.source_reference || ''}`.match(/[FE]-\d{4}/g) || []) refs.add(m);
	if (point?.source?.evidence_id) refs.add(point.source.evidence_id);
	for (const r of point?.fact_refs || []) refs.add(r);
	return [...refs];
}

function identityKeyOf(item, index) {
	const cid = String(item?.case_id || '').trim();
	const cand = String(item?.candidate_id || '').trim();
	if (cid) return `case:${cid}#${index}`;
	if (cand) return `cand:${cand}#${index}`;
	return `idx:${index}`;
}

/**
 * 统一质量计算纯函数：不修改输入，不写磁盘，不调用模型。
 * @param {object[]} cases 待评估的用例或候选数组
 * @param {object} context 上下文：allCases, points, pointById, factIds, dbc, protocolRequired, dbcError, reviews, casesDoc
 */
export function evaluateCaseQuality(cases = [], context = {}) {
	const items = Array.isArray(cases) ? cases : [];
	const allCases = Array.isArray(context.allCases) && context.allCases.length ? context.allCases : items;
	const points = Array.isArray(context.points) ? context.points : [];
	const pointById = context.pointById instanceof Map
		? context.pointById
		: new Map(points.map((p) => [p.point_id, p]));
	const pointIds = context.pointIds instanceof Set
		? context.pointIds
		: new Set(pointById.keys());
	const factIds = context.factIds instanceof Set
		? context.factIds
		: new Set(Array.isArray(context.facts) ? context.facts.map((f) => f.fact_id) : []);
	const reviews = context.reviews || { items: [] };
	const casesDoc = context.casesDoc || null;
	const pointsDoc = context.pointsDoc || (points.length ? { items: points } : null);

	// 1. 构造全集合重复 ID 统计（支持单条审批时也能发现全量重复 case_id）
	const globalIdCount = new Map();
	for (const c of allCases) {
		const cid = String(c?.case_id || '').trim();
		if (cid) globalIdCount.set(cid, (globalIdCount.get(cid) || 0) + 1);
	}

	// 2. 运行结构与语义 lint
	const equivalenceDecisions = Array.isArray(context.equivalenceDecisions)
		? context.equivalenceDecisions
		: (Array.isArray(context.reviews?.equivalence_decisions) ? context.reviews.equivalence_decisions : []);
	const evidenceIds = context.evidenceIds instanceof Set ? context.evidenceIds : new Set(context.evidenceIds || []);
	const rawLintErrors = lint(items, pointIds, factIds, pointById, { equivalenceDecisions, evidenceIds });
	// 补充全集合 DUPLICATE_CASE_ID（当 items 只是 allCases 的子集时，lint 自身只看到 items）
	if (allCases !== items) {
		const alreadyDup = new Set(rawLintErrors.filter((e) => e.code === 'DUPLICATE_CASE_ID').map((e) => e.case_id));
		items.forEach((item, index) => {
			const cid = String(item?.case_id || '').trim();
			if (cid && (globalIdCount.get(cid) || 0) > 1 && !alreadyDup.has(cid)) {
				rawLintErrors.push({
					case_id: cid,
					candidate_id: item?.candidate_id || cid,
					point_id: item?.point_id || '',
					variant_id: item?.case_role || 'primary',
					disposition: 'repair',
					at: `cases[${index}]`,
					code: 'DUPLICATE_CASE_ID',
					message: `用例编号重复：${cid}`,
					severity: 'error'
				});
			}
		});
	}

	// 按索引精准归属，避免同 ID Map 覆盖丢失
	const defectsByIndex = items.map(() => []);
	const systemDefects = [];
	const indexByCaseId = new Map();
	const indexByCandidateId = new Map();
	items.forEach((item, index) => {
		const cid = String(item?.case_id || '').trim();
		const candId = String(item?.candidate_id || '').trim();
		if (cid) {
			if (!indexByCaseId.has(cid)) indexByCaseId.set(cid, []);
			indexByCaseId.get(cid).push(index);
		}
		if (candId) {
			if (!indexByCandidateId.has(candId)) indexByCandidateId.set(candId, []);
			indexByCandidateId.get(candId).push(index);
		}
	});

	for (const err of rawLintErrors) {
		const idxMatch = /^cases\[(\d+)\]/.exec(String(err.at || ''));
		const caseMatches = indexByCaseId.get(err.case_id) || [];
		const candidateMatches = indexByCandidateId.get(err.candidate_id) || [];
		const byIdentity = caseMatches.length ? caseMatches : candidateMatches;
		const index = err.case_index ?? (idxMatch ? Number(idxMatch[1]) : (byIdentity.length === 1 ? byIdentity[0] : -1));
		const matched = items[index];
		const targetIdx = matched && (!idxMatch || index === Number(idxMatch[1]))
			&& (!err.case_id || matched.case_id === err.case_id)
			&& (!candidateMatches.length || candidateMatches.includes(index)) ? index : -1;
		const item = targetIdx >= 0 && targetIdx < items.length ? items[targetIdx] : null;
		const point = item ? pointById.get(item.point_id) : null;
		const defect = {
			code: err.code || 'LINT_ERROR',
			case_id: err.case_id || item?.case_id || '',
			candidate_id: err.candidate_id || item?.candidate_id || '',
			point_id: err.point_id || item?.point_id || '',
			variant_id: err.variant_id || item?.case_role || 'primary',
			assertion_ref: err.assertion_ref || '',
			field: err.field || err.at || '',
			at: err.at || '',
			severity: err.severity || 'error',
			disposition: mapLintDisposition(err),
			source_refs: extractSourceRefs(item, point),
			message: err.message || ''
		};
		if (targetIdx >= 0 && targetIdx < items.length) {
			defectsByIndex[targetIdx].push(defect);
		} else {
			// 无归属缺陷升级为系统级阻断错误，禁止静默跳过
			systemDefects.push({
				...defect,
				code: defect.code || 'UNATTRIBUTED_DEFECT',
				severity: 'error',
				disposition: 'system_block'
			});
		}
	}

	// 3. 协议依赖检查（DBC）
	if (context.protocolRequired && context.dbcError) {
		systemDefects.push({
			code: 'PROTOCOL_SOURCE_UNAVAILABLE',
			case_id: '',
			candidate_id: '',
			point_id: '',
			variant_id: '',
			assertion_ref: '',
			field: 'dbc',
			at: 'protocol',
			severity: 'error',
			disposition: 'system_block',
			source_refs: [],
			message: `项目声明了协议能力，但协议文件不可用：${context.dbcError}`
		});
	} else if (context.dbc) {
		// 为可能无正式 case_id 的临时候选注入临时查询键（不改变输入对象）
		const taggedForDbc = items.map((item, index) => ({
			...item,
			case_id: String(item?.case_id || '').trim() || String(item?.candidate_id || '').trim() || `__IDX_${index}__`
		}));
		const lookupKeyToIndices = new Map();
		taggedForDbc.forEach((c, idx) => {
			if (!lookupKeyToIndices.has(c.case_id)) lookupKeyToIndices.set(c.case_id, []);
			lookupKeyToIndices.get(c.case_id).push(idx);
		});
		const seenDbcPerIndex = items.map(() => new Set());
		for (const row of auditCases(taggedForDbc, context.dbc)) {
			const policy = DBC_STATUS_POLICY[row.status];
			if (!policy) continue;
			const indices = lookupKeyToIndices.get(row.case_id) || [];
			if (!indices.length) {
				systemDefects.push({
					code: 'UNATTRIBUTED_DEFECT',
					case_id: '',
					candidate_id: '',
					point_id: '',
					variant_id: '',
					assertion_ref: '',
					field: row.field || 'signal',
					at: 'protocol',
					severity: 'error',
					disposition: 'system_block',
					source_refs: [],
					message: `无法归属的协议缺陷（${row.status}）：${row.detail}`
				});
				continue;
			}
			const isDeferred = row.field === 'deferred';
			const effectiveSeverity = isDeferred ? 'warning' : policy.severity;
			const effectiveDisposition = isDeferred ? 'clarify_protocol' : policy.disposition;
			const cands = row.status === 'unknown_signal' && !row.available
				? suggestSignals(context.dbc, row.signal, 3).join('、')
				: row.available;
			const msg = `${row.detail}${cands ? `（DBC候选：${cands}）` : '（当前 DBC 未定义该字段，须核对或移入 deferred_items）'}`;
			for (const idx of indices) {
				const dedupeKey = `${row.status}|${row.field}|${row.signal || row.message_token || row.detail}`;
				if (seenDbcPerIndex[idx].has(dedupeKey)) continue;
				seenDbcPerIndex[idx].add(dedupeKey);
				const item = items[idx];
				const point = pointById.get(item.point_id);
				defectsByIndex[idx].push({
					code: policy.code,
					dbc_status: row.status,
					case_id: item?.case_id || '',
					candidate_id: item?.candidate_id || '',
					point_id: item?.point_id || '',
					variant_id: item?.case_role || 'primary',
					assertion_ref: row.ref_id || '',
					field: row.field || 'signal',
					at: `cases[${idx}].${row.field || 'signal'}`,
					severity: effectiveSeverity,
					disposition: effectiveDisposition,
					source_refs: extractSourceRefs(item, point),
					message: msg
				});
			}
		}
	}

	// 4. 逐条汇总状态、可修复性、待确认性、审批资格与执行资格
	const results = items.map((item, index) => {
		const defects = defectsByIndex[index];
		const hardDefects = defects.filter((d) => d.severity === 'error');
		const warnings = defects.filter((d) => d.severity === 'warning');
		const point = pointById.get(item.point_id);
		const allDeferred = Boolean(item.needs_clarification)
			|| hardDefects.some((d) => d.code === 'ALL_ASSERTIONS_DEFERRED');
		const hasHumanReview = hardDefects.some((d) => d.disposition === 'human_review');
		const hasPending = Boolean(item.deferred_items?.length || item.expected_items?.some((entry) => entry.unresolved));
		const hasClarify = allDeferred || hasPending || hardDefects.some((d) => String(d.disposition || '').startsWith('clarify'));
		const blockingForExecution = hardDefects.filter((d) => d.disposition !== 'clarify_requirement' && d.code !== 'ALL_ASSERTIONS_DEFERRED');
		const repairableDefects = hardDefects.filter((d) => d.disposition === 'repair');

		// 构造传入 approvalGate 的兼容 errors（含 DBC 与地点疑义）
		const gateErrors = defects.map((d) => ({
			code: d.code,
			message: d.message,
			severity: d.severity,
			at: d.at
		}));
		const gate = approvalGate(item, {
			reviews,
			errors: gateErrors,
			point,
			points: pointsDoc,
			cases: casesDoc
		});

		// 明确分离 B1 三套导出/统计口径（避免与结构通过/正式执行混淆）：
		// 1) strictGatePass: 与 index.js strict_gate:true 严格一致（排除全部非 DBC 的 severity==='error'）
		// 2) structuralPass: 排除可修复/人工复核/非全延期阻断，保留待需求确认草稿
		// 3) executableReady: 有效批准且零阻断，可进入正式执行清单
		const nonDbcHard = hardDefects.filter((d) => !String(d.code || '').startsWith('DBC_'));
		const strictGatePass = nonDbcHard.length === 0;
		const structuralPass = blockingForExecution.length === 0 && !allDeferred && !hasHumanReview;
		const approvalEligible = gate.ok && !hasPending && !allDeferred && !hasHumanReview && !systemDefects.length;
		const validApproved = item.review_status === 'approved' && approvalEligible;
		const executableReady = validApproved;

		return {
			index,
			identity: identityKeyOf(item, index),
			case_id: item?.case_id || '',
			candidate_id: item?.candidate_id || '',
			point_id: item?.point_id || '',
			variant_id: item?.case_role || 'primary',
			variant_key: caseVariant(item),
			defects,
			hardDefects,
			warnings,
			strictGatePass,
			structuralPass,
			allDeferred,
			hasClarify,
			hasHumanReview,
			repairable: repairableDefects.length > 0,
			approvalEligible,
			validApproved,
			executableReady,
			gate
		};
	});

	const allDefects = [...results.flatMap((r) => r.defects), ...systemDefects];
	const errorDefects = allDefects.filter((d) => d.severity === 'error');
	const warningDefects = allDefects.filter((d) => d.severity === 'warning');

	const stats = {
		total_cases: items.length,
		error_count: errorDefects.length,
		warning_count: warningDefects.length,
		affected_cases: results.filter((r) => r.hardDefects.length > 0).length,
		clarification_cases: results.filter((r) => r.hasClarify).length,
		repairable_cases: results.filter((r) => r.repairable).length,
		human_review_cases: results.filter((r) => r.hasHumanReview).length,
		strict_gate_exportable_cases: results.filter((r) => r.strictGatePass).length,
		structural_pass_cases: results.filter((r) => r.structuralPass).length,
		approval_eligible_cases: results.filter((r) => r.approvalEligible).length,
		valid_approved_cases: results.filter((r) => r.validApproved).length,
		executable_list_cases: results.filter((r) => r.executableReady).length,
		freeze_blockers: systemDefects.length + results.filter((r) => !r.validApproved).length
	};

	const byCaseId = new Map();
	for (const r of results) {
		if (!r.case_id) continue;
		if (!byCaseId.has(r.case_id)) byCaseId.set(r.case_id, []);
		byCaseId.get(r.case_id).push(r);
	}

	return {
		ruleVersion: QUALITY_RULE_VERSION,
		results,
		byIndex: results,
		byCaseId,
		defects: allDefects,
		systemDefects,
		stats
	};
}
