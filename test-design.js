import { contractPoints } from './contracts.js';
import { digestOf } from './artifacts.js';
import { defaultSurface } from './scope.js';
import { detectPolarity, normalizeObligation, obligationIdOf, semanticDigestOf } from './obligations.js';
import { extractNumericTokens, targetsSemanticallyEquivalent } from './numeric-audit.js';

export const methods = {
	baseline: '需求行为', boundary: '边界值', transition: '状态迁移', combination: '组合条件',
	exception: '异常处理', timeout: '时序与超时', recovery: '恢复', permission: '权限', interaction: '联动'
};

const signals = {
	boundary: /边界|上限|下限|最大值|最小值|boundary/i,
	exception: /失败|无效|异常|拒绝|错误|invalid|failure/i,
	timeout: /超时|时限|timeout|deadline/i,
	recovery: /恢复|回退|重试|recover|retry/i,
	permission: /权限|授权|角色|permission|unauthorized/i,
	interaction: /联动|仲裁|互斥|抢占|priority|interlock/i
};

export function outlineFeatures(model) {
	const approved = new Set((model.inputs.contracts?.items || [])
		.filter((item) => item.status === 'approved').map((item) => item.feature_id));
	return model.features.filter((item) => approved.has(item.feature_id));
}

export const COVERAGE_STATE_LABELS = {
	covered: '已覆盖',
	partial: '部分覆盖',
	uncovered: '未覆盖',
	unassessed: '未评估',
	needs_evidence: '待证据',
	deferred: '已批准延期',
	deferral_expired: '延期已失效',
	budget_exceeded: '超预算',
	out_of_scope: '范围外',
	static_check: '静态核对',
	excluded: '已排除',
	optional: '可选分支'
};

/**
 * 评估 ECSM 模型中所有状态转移的测试设计适用性结论（D07）。
 * 结论枚举：linked（已关联）| pending_design（待设计）| not_applicable（不适用）| needs_clarification（待确认）| excluded（已排除）
 */
export function evaluateTransitionApplicability(model, scenarios = []) {
	const linkedRefs = new Set(scenarios.map((s) => s.transition_ref).filter(Boolean));
	const results = [];
	for (const feature of model?.features || []) {
		for (const tr of feature.transitions || []) {
			const tid = tr.transition_id || '';
			if (!tid) continue;
			if (linkedRefs.has(tid)) {
				results.push({ feature_id: feature.feature_id, transition_id: tid, status: 'linked', reason: '已关联正式测试场景' });
			} else if (tr.excluded || tr.classification === 'excluded') {
				results.push({ feature_id: feature.feature_id, transition_id: tid, status: 'excluded', reason: tr.reason || '已显式排除' });
			} else if (tr.not_applicable || tr.static_only) {
				results.push({ feature_id: feature.feature_id, transition_id: tid, status: 'not_applicable', reason: tr.reason || '纯静态或非运行态转移，不适用动态用例' });
			} else if (tr.needs_clarification || tr.unresolved) {
				results.push({ feature_id: feature.feature_id, transition_id: tid, status: 'needs_clarification', reason: tr.unresolved || '触发或目标状态待确认' });
			} else {
				results.push({ feature_id: feature.feature_id, transition_id: tid, status: 'pending_design', reason: '当前范围尚未关联测试场景，待补充设计' });
			}
		}
	}
	return results;
}

export function buildOutline(model, featureIds, previous, budget) {
	const scope = [...new Set(Array.isArray(featureIds) ? featureIds : [])];
	const eligible = new Set(outlineFeatures(model).map((item) => item.feature_id));
	if (!scope.length || scope.some((id) => !eligible.has(id))) {
		throw new Error('请选择至少一项已有已确认需求合同的功能');
	}
	if (!Number.isInteger(budget) || budget < 0 || budget > 10000) throw new Error('组合预算应为 0 到 10000 的整数');
	const contracts = (model.inputs.contracts?.items || []).filter((item) => item.status === 'approved' && scope.includes(item.feature_id));
	const prevByScenario = new Map((previous?.items?.[0]?.items || previous?.items || []).map((s) => [s.scenario_id, s]));
	const items = contractPoints(contracts, {
		facts: model.inputs.facts?.items || [],
		evidence: model.inputs.evidence?.items || []
	}).map((point) => {
		const related = contracts.filter((item) => point.contract_refs.includes(item.contract_id));
		const rule_ids = [...new Set(related.flatMap((item) => {
			if (item.rule_ids?.length) return item.rule_ids;
			const evidence = [item.title, item.condition, item.trigger, item.expected].join(' ');
			return ['baseline', ...(item.transition_ref ? ['transition'] : []),
				...Object.entries(signals).filter(([, pattern]) => pattern.test(evidence)).map(([id]) => id)];
		}))];
		const scenarioId = 'SC-' + digestOf([...point.contract_refs].sort());
		const prior = prevByScenario.get(scenarioId);
		const priorMap = new Map((prior?.expected_items || []).map((e) => [e.obligation_id || e.id, e]));
		const expectedItems = (point.expected_items || []).map((entry) => {
			const hit = priorMap.get(entry.obligation_id || entry.id);
			return hit ? { ...entry, id: hit.id } : entry;
		});
		const semSig = digestOf(expectedItems.map((e) => e.semantic_digest || e.id));
		const priorSemSig = prior ? digestOf((prior.expected_items || []).map((e) => e.semantic_digest || e.id)) : '';
		return {
			...point,
			expected_items: expectedItems,
			scenario_id: scenarioId,
			rule_ids,
			required: true,
			classification: 'required',
			unchanged: Boolean(prior && priorSemSig === semSig),
			changed: Boolean(prior && priorSemSig !== semSig),
			rule_reason: '基于已确认需求：' + related.map((item) => item.title).join('、'),
			verification: related.map((item) => item.verification).filter(Boolean).join('；'),
			recovery: related.map((item) => item.recovery).filter(Boolean).join('；')
		};
	});
	const combinations = items.filter((item) => item.rule_ids.includes('combination'));
	for (const item of combinations.slice(budget)) item.budget_exceeded = true;
	const transition_applicability = evaluateTransitionApplicability(model, items);
	return {
		version: previous.version + 1, source_ecsm_digest: model.digest, status: 'draft', scope, budget,
		rule_version: 2, feature_names: Object.fromEntries(model.features.map((item) => [item.feature_id, item.name])), pending: [], empty: [], items,
		transition_applicability,
		outside: model.features.filter((item) => !scope.includes(item.feature_id)).map((item) => ({ id: item.feature_id, name: item.name }))
	};
}

function normTxt(v) {
	return String(v || '').normalize('NFKC').replace(/[\s，,。；;：:、()（）【】[\]「」“”"'！!？?]/g, '').toLowerCase();
}

/** 核对单条用例判据是否真实满足需求义务（B2.5：禁止仅凭 object 抵扣、禁止子串包含放行、严查目标/极性/比较符/数值） */
function assertionSatisfiesObligation(entry, candidate, options = {}) {
	if (!candidate) return false;
	if (candidate.assertion_ref && entry.id && candidate.assertion_ref !== entry.id && candidate.obligation_id !== entry.obligation_id) {
		return false;
	}
	if (!candidate.assertion_ref && normTxt(candidate.object) !== normTxt(entry.object)) {
		return false;
	}
	const objA = normTxt(entry.object);
	const objB = normTxt(candidate.object);
	if (objA && objB && objA !== objB && !objB.includes(objA) && !objA.includes(objB)) {
		return false;
	}
	if (entry.kind && candidate.kind && entry.kind !== candidate.kind) {
		return false;
	}
	const expPolarity = entry.polarity || detectPolarity(entry.target);
	const candPolarity = candidate.polarity || detectPolarity(candidate.target);
	if (expPolarity !== candPolarity) {
		return false;
	}
	// 帧数与计时起点一致性校验
	if ((Number(entry.frames) || 0) > 0 && (Number(candidate.frames) || 0) > 0 && Number(entry.frames) !== Number(candidate.frames)) {
		return false;
	}
	if (entry.since && candidate.since && normTxt(entry.since) !== normTxt(candidate.since)) {
		return false;
	}
	const eq = targetsSemanticallyEquivalent(entry.target, candidate.target, {
		obligationId: entry.obligation_id || entry.id,
		evidenceVersion: entry.evidence_version || entry.source?.version || '',
		object: candidate.object || entry.object || '',
		kind: candidate.kind || entry.kind || '',
		delay_s: candidate.delay_s ?? entry.delay_s ?? '',
		since: candidate.since || entry.since || '',
		signal: candidate.signal || entry.signal || '',
		direction: candidate.direction || entry.direction || '',
		contentDigest: candidate.content_digest ?? entry.content_digest,
		equivalenceDecisions: options.equivalenceDecisions
	});
	return eq.ok;
}

export function outlineCoverage(outline, points, cases, deferrals = [], options = {}) {
	const pointsDigest = digestOf(points.items);
	const inVersion = points.source_outline_digest === outline.digest;
	// 同场景多测试点不得因 Map 覆盖丢失
	const byScenario = new Map();
	for (const pt of (inVersion ? points.items : [])) {
		for (const id of pt.scenario_refs || []) {
			if (!byScenario.has(id)) byScenario.set(id, []);
			byScenario.get(id).push(pt);
		}
	}
	const casesByPoint = Map.groupBy(cases.source_points_digest === pointsDigest ? cases.items : [], (item) => item.point_id);
	const qualityByCaseId = options.quality?.byCaseId instanceof Map ? options.quality.byCaseId : null;
	const validApprovedOf = (item) => {
		if (qualityByCaseId && item?.case_id) {
			const qList = qualityByCaseId.get(item.case_id);
			if (qList && qList.length > 0) return qList.every((q) => q.validApproved);
		}
		return item.review_status === 'approved';
	};
	const allDeferralsByTarget = new Map();
	const validDelayed = new Map();
	for (const d of deferrals || []) {
		const targetKey = d.scenario_id || d.point_id;
		if (!targetKey) continue;
		allDeferralsByTarget.set(targetKey, d);
		const isCurrent = d.outline_digest === outline.digest && d.points_digest === pointsDigest
			&& d.reviewed_at && d.reviewer && d.owner && d.reason;
		if (isCurrent) validDelayed.set(targetKey, d);
	}

	return outline.items.map((scenario) => {
		const matchedPoints = byScenario.get(scenario.scenario_id) || [];
		const primaryPoint = matchedPoints[0] || null;
		const deferral = validDelayed.get(scenario.scenario_id) || (primaryPoint ? validDelayed.get(primaryPoint.point_id) : null) || null;
		const rawDeferral = allDeferralsByTarget.get(scenario.scenario_id) || (primaryPoint ? allDeferralsByTarget.get(primaryPoint.point_id) : null) || null;
		const deferralExpired = Boolean(!deferral && rawDeferral);

		if (scenario.budget_exceeded) {
			return {
				...scenario, point_id: primaryPoint?.point_id,
				assertions_required: (scenario.expected_items || []).filter((e) => e.blocking !== true).length,
				assertions_covered: 0, assertions_deferred: 0,
				state: 'budget_exceeded', state_label: COVERAGE_STATE_LABELS.budget_exceeded, deferral: null
			};
		}
		if (scenario.omitted || scenario.classification === 'out_of_scope') {
			return {
				...scenario, point_id: primaryPoint?.point_id,
				assertions_required: 0, assertions_covered: 0, assertions_deferred: 0,
				state: 'out_of_scope', state_label: COVERAGE_STATE_LABELS.out_of_scope, deferral: null
			};
		}
		if (scenario.classification === 'static_check' || scenario.classification === 'excluded') {
			return {
				...scenario, point_id: primaryPoint?.point_id,
				assertions_required: 0, assertions_covered: 0, assertions_deferred: 0,
				state: scenario.classification, state_label: COVERAGE_STATE_LABELS[scenario.classification] || scenario.classification, deferral: null
			};
		}
		if (scenario.classification === 'needs_evidence') {
			return {
				...scenario, point_id: primaryPoint?.point_id,
				assertions_required: (scenario.expected_items || []).filter((e) => e.blocking !== true).length,
				assertions_covered: 0, assertions_deferred: 0,
				state: deferral ? 'deferred' : 'needs_evidence',
				state_label: deferral ? COVERAGE_STATE_LABELS.deferred : COVERAGE_STATE_LABELS.needs_evidence,
				deferral
			};
		}
		if (!scenario.required && !scenario.included && !matchedPoints.length) {
			return {
				...scenario, point_id: undefined,
				assertions_required: 0, assertions_covered: 0, assertions_deferred: 0,
				state: scenario.classification || 'optional',
				state_label: COVERAGE_STATE_LABELS[scenario.classification || 'optional'] || '可选分支',
				deferral: null
			};
		}

		// 以获批大纲场景义务为基准并集，下游测试点删项不得缩小分母；同时显式列出测试点遗漏的大纲义务
		const outlineNeeded = (scenario.expected_items || []).filter((e) => e.blocking !== true);
		const pointNeeded = matchedPoints.flatMap((pt) => pt.expected_items || []);
		const rawNeeded = [...outlineNeeded, ...pointNeeded];
		const neededMap = new Map();
		const pointObKeys = new Set(pointNeeded.map((e) => e.obligation_id || e.id || `${e.object}:${e.target}`));
		const blockingMap = new Map();
		for (const e of [...(scenario.expected_items || []), ...pointNeeded]) {
			if (e.blocking !== true) continue;
			const k = e.obligation_id || e.id || `${e.object}:${e.target}`;
			if (!blockingMap.has(k)) blockingMap.set(k, e);
		}
		const blockingCount = blockingMap.size;
		for (const e of rawNeeded) {
			if (e.blocking === true) continue;
			const k = e.obligation_id || e.id || `${e.object}:${e.target}`;
			if (!neededMap.has(k)) neededMap.set(k, e);
		}
		const needed = [...neededMap.values()];
		const missingObligations = outlineNeeded
			.filter((e) => !pointObKeys.has(e.obligation_id || e.id || `${e.object}:${e.target}`))
			.map((e) => e.obligation_id || e.id);

		if (deferral) {
			return {
				...scenario, point_id: primaryPoint?.point_id,
				assertions_required: needed.length, assertions_covered: 0,
				assertions_deferred: needed.length + blockingCount,
				state: 'deferred', state_label: COVERAGE_STATE_LABELS.deferred, deferral
			};
		}
		if (deferralExpired) {
			return {
				...scenario, point_id: primaryPoint?.point_id,
				assertions_required: needed.length, assertions_covered: 0, assertions_deferred: 0,
				state: 'deferral_expired', legacy_state: 'case_incomplete', state_label: COVERAGE_STATE_LABELS.deferral_expired, deferral: rawDeferral
			};
		}
		if (!matchedPoints.length) {
			return {
				...scenario, point_id: undefined,
				assertions_required: needed.length, assertions_covered: 0, assertions_deferred: blockingCount,
				state: 'uncovered', legacy_state: 'missing', state_label: COVERAGE_STATE_LABELS.uncovered, deferral: null
			};
		}
		// 零判据显示「未评估」（unassessed），绝不判 100% covered
		if (needed.length === 0) {
			return {
				...scenario, point_id: primaryPoint?.point_id,
				point_ids: matchedPoints.map((p) => p.point_id),
				assertions_required: 0, assertions_covered: 0, assertions_deferred: blockingCount,
				state: 'unassessed', state_label: COVERAGE_STATE_LABELS.unassessed, deferral: null
			};
		}

		const variants = matchedPoints.flatMap((pt) => casesByPoint.get(pt.point_id) || []);
		const approvedVariants = variants.filter(validApprovedOf);
		// 多变体判据责任分担 + 一对一判据消耗（严禁一条执行断言重复抵扣多条义务，彻底禁用字符串包含放行）：
		const coveredObligations = new Set();
		const usedAssertions = new WeakSet();
		for (const entry of needed) {
			const ownerRole = entry.variant_id || entry.case_role || '';
			const eligibleVars = ownerRole
				? approvedVariants.filter((v) => (v.case_role || 'primary') === ownerRole)
				: approvedVariants;
			let matched = false;
			for (const v of eligibleVars) {
				const cand = (v.expected_items || []).find((c) => !usedAssertions.has(c) && assertionSatisfiesObligation(entry, c, options));
				if (cand) {
					usedAssertions.add(cand);
					matched = true;
					break;
				}
			}
			if (matched) coveredObligations.add(entry.obligation_id || entry.id);
		}
		const hit = coveredObligations.size;
		const allPointsApproved = matchedPoints.every((pt) => pt.review_status === 'approved');
		const allVariantsValidApproved = variants.length > 0 && variants.every(validApprovedOf);
		const complete = allPointsApproved && allVariantsValidApproved && hit === needed.length;

		let state;
		let legacyState;
		if (!allPointsApproved || variants.length === 0) {
			state = 'uncovered';
			legacyState = !allPointsApproved ? 'review' : 'case_missing';
		} else if (complete) {
			state = 'covered';
			legacyState = 'covered';
		} else {
			state = 'partial';
			legacyState = 'case_incomplete';
		}

		return {
			...scenario,
			point_id: primaryPoint?.point_id,
			point_ids: matchedPoints.map((p) => p.point_id),
			assertions_required: needed.length,
			assertions_covered: hit,
			assertions_deferred: blockingCount,
			missing_obligations: missingObligations,
			state,
			legacy_state: legacyState,
			state_label: COVERAGE_STATE_LABELS[state] || state,
			deferral: null
		};
	});
}

/**
 * 汇总覆盖率分母、分子、不可评估及各类可见缺口（D08）。
 */
export function summarizeCoverage(accounting = [], model = null, extra = {}) {
	const requiredRows = accounting.filter((r) => r.required || r.included);
	const assessable = requiredRows.filter((r) => !['unassessed', 'deferred', 'out_of_scope', 'static_check', 'excluded'].includes(r.state));
	const coveredCount = assessable.filter((r) => r.state === 'covered').length;
	const assertionsRequired = assessable.reduce((s, r) => s + (r.assertions_required || 0), 0);
	const assertionsCovered = assessable.reduce((s, r) => s + (r.assertions_covered || 0), 0);

	const unapprovedContracts = (model?.inputs?.contracts?.items || []).filter((c) => c.status !== 'approved').length;
	const assignedFacts = new Set((model?.features || []).flatMap((f) => (f.facts || []).map((x) => x.fact_id)));
	const unassignedFacts = (model?.inputs?.facts?.items || []).filter((f) => !assignedFacts.has(f.fact_id)).length;

	return {
		denominator: assessable.length,
		numerator: coveredCount,
		coverage_rate: assessable.length ? Math.round((coveredCount / assessable.length) * 1000) / 10 : 0,
		assertions_required: assertionsRequired,
		assertions_covered: assertionsCovered,
		unassessed_count: requiredRows.filter((r) => r.state === 'unassessed').length,
		partial_count: requiredRows.filter((r) => r.state === 'partial').length,
		uncovered_count: requiredRows.filter((r) => r.state === 'uncovered').length,
		needs_evidence_count: accounting.filter((r) => r.state === 'needs_evidence').length,
		deferred_count: accounting.filter((r) => r.state === 'deferred').length,
		deferral_expired_count: accounting.filter((r) => r.state === 'deferral_expired').length,
		budget_exceeded_count: accounting.filter((r) => r.state === 'budget_exceeded').length,
		out_of_scope_count: accounting.filter((r) => r.state === 'out_of_scope').length,
		unapproved_contracts: unapprovedContracts,
		unassigned_facts: unassignedFacts,
		missing_branches: Number(extra.missingBranches || 0)
	};
}

export function deliveryCases(cases, accounting) {
	const deferred = new Set(accounting.filter((row) => row.state === 'deferred').map((row) => row.point_id).filter(Boolean));
	if (accounting.length && accounting.every((row) => row.state === 'deferred')) return { ...cases, items: [] };
	return deferred.size ? { ...cases, items: cases.items.filter((item) => !deferred.has(item.point_id)) } : cases;
}

export function generatableScenario(item) {
	return !item.budget_exceeded && !item.omitted && item.classification !== 'needs_evidence' && (item.required || item.included);
}

/**
 * Scenarios straight from the source branches. A clause that only states a
 * display becomes a state observation with an explicit read-back action, never
 * an invented click; a trigger clause keeps the initial state it inherits.
 * Branches whose threshold or result is still TBD stay needs_evidence so they
 * cannot be counted as coverage.
 */
export function branchScenarios(branches, { featureFor = () => '', factRefsFor = () => [] } = {}) {
	return branches.map((branch) => {
		const assertions = branch.expected || [];
		const observation = branch.mode === 'state_observation';
		const condition = [branch.precondition, branch.initial].filter(Boolean).join('；');
		const action = observation
			? `只读观察：在${defaultSurface()}读取${assertions.map((a) => a.object).filter(Boolean).join('、') || '目标控件'}的当前显示，不做任何操作`
			: branch.event || '';
		const expected = assertions.map((assertion, index) => `${index + 1}. ${assertion.object}：${assertion.target}`).join('\n');
		const blocked = branch.status === 'needs_decision' || branch.status === 'needs_design' || !action || !assertions.length;
		// 静态定义核对与资料引用不是运行用例；版本/文档说明行整体排除。
		const staticCheck = branch.mode === 'static_signal' || branch.mode === 'reference';
		const excluded = branch.mode === 'meta' || branch.status === 'excluded';
		const classification = excluded ? 'excluded' : staticCheck ? 'static_check' : blocked ? 'needs_evidence' : 'required';
		return {
			scenario_id: branch.branch_id,
			branch_id: branch.branch_id,
			requirement: `${branch.section} · ${branch.initial || branch.event || branch.quote.slice(0, 30)}`.slice(0, 120),
			feature_id: featureFor(branch),
			condition,
			action,
			expected,
			expected_items: assertions.map((assertion, index) => {
				const ob = normalizeObligation({
					...assertion,
					id: `${branch.branch_id}-E${index + 1}`,
					condition,
					trigger: action,
					fact_refs: factRefsFor(branch),
					evidence_refs: [branch.evidence_id].filter(Boolean),
					source: { quote: assertion.quote || branch.quote || '', location: branch.location || '' },
					source_type: assertion.blocking || branch.status === 'needs_design' ? 'needs_clarification' : 'explicit'
				});
				return {
					id: ob.id,
					obligation_id: ob.obligation_id,
					semantic_digest: ob.semantic_digest,
					kind: ob.kind, object: ob.object, target: ob.target, polarity: ob.polarity,
					source_type: ob.source_type,
					condition: ob.condition || condition,
					trigger: ob.trigger || action,
					scope: assertion.scope || branch.scope || '',
					variant_id: assertion.variant_id || branch.variant_id || '',
					quote: assertion.quote || '', frames: ob.frames || 0,
					signal: assertion.signal || '', since: ob.since || '', delay_s: ob.delay_s || 0,
					...(assertion.signals?.length ? { signals: assertion.signals } : {}),
					unresolved: ob.unresolved || '', blocking: Boolean(ob.blocking)
				};
			}),
			fact_refs: factRefsFor(branch),
			contract_refs: [],
			transition_ref: '',
			priority: branch.mode === 'boundary' || branch.tbd ? 'P0' : 'P1',
			review_status: 'candidate',
			rule_ids: [branch.mode === 'boundary' ? 'boundary' : branch.tbd ? 'exception' : observation ? 'baseline' : 'transition'],
			required: !blocked && !staticCheck && !excluded,
			classification,
			rule_reason: branch.open_question || (branch.tbd ? '原文含 TBD，待裁决'
				: excluded ? '版本/文档说明，不构成测试分支'
				: staticCheck ? '静态定义核对，不计运行覆盖'
				: branch.status === 'needs_design' ? '原文未给出可逐项判定的预期表述，需人工设计判据后才能运行'
				: !action ? '原文未点名可执行的操作'
				: `来源：${branch.location}`),
			verification: branch.mode === 'static_signal' ? '静态信号定义核对，不计运行覆盖'
				: observation ? '界面状态只读观察，无需恢复'
				: '运行验证：按判据逐项观察界面与报文',
			recovery: observation ? '只读，无需恢复' : '',
			source: { quote: branch.quote, location: branch.location, evidence_id: branch.evidence_id, version: branch.version, source_id: branch.source_id, prd_sha256: branch.prd_sha256 },
			mode: branch.mode,
			branch_status: branch.status,
			open_question: branch.open_question || ''
		};
	});
}

/** Branch → feature/fact resolution, shared by the outline entry and the point entry. */
export function branchResolvers(facts, factToFeature) {
	const tokens = (value) => new Set(String(value || '').match(/[一-龥]{2,}|[A-Za-z][A-Za-z0-9_]{3,}/g) || []);
	return {
		featureFor: (branch) => {
			const refs = facts.filter((fact) => (fact.evidence_refs || []).includes(branch.evidence_id)).flatMap((fact) => factToFeature.get(fact.fact_id)).filter(Boolean);
			return refs[0] || '';
		},
		factRefsFor: (branch) => {
			const quoteTokens = tokens(branch.quote);
			const candidates = facts.filter((fact) => (fact.evidence_refs || []).includes(branch.evidence_id));
			const scored = candidates.map((fact) => {
				const factTokens = tokens(fact.statement);
				let hit = 0;
				for (const token of factTokens) if (quoteTokens.has(token)) hit += 1;
				return { fact, score: hit / Math.max(1, factTokens.size) };
			}).filter((entry) => entry.score > 0.2).sort((a, b) => b.score - a.score);
			return (scored.length ? scored.slice(0, 3) : candidates.slice(0, 1).map((fact) => ({ fact }))).map((entry) => entry.fact.fact_id);
		}
	};
}

/**
 * The frozen branch list is the scope. Both generation entries read this one
 * outline, so the coverage denominator cannot differ between them.
 */
export function buildOutlineFromBranches(model, branches, previous, opts = {}) {
	if (!branches.length) throw new Error('还没有冻结的需求分支，请先生成分支清单');
	const items = branchScenarios(branches, opts);
	const previousByBranch = new Map((previous.items?.[0]?.items || []).map((item) => [item.branch_id, item]));
	for (const item of items) {
		const prior = previousByBranch.get(item.branch_id)?.expected_items || [];
		if (!prior.length) continue;
		const key = (entry) => `${entry.kind}:${String(entry.object).replace(/[【】/\s]/g, '')}`;
		const used = new Set(prior.map((entry) => entry.id));
		const remaining = [...prior];
		let next = prior.length + 1;
		for (const entry of item.expected_items) {
			const index = remaining.findIndex((candidate) => key(candidate) === key(entry));
			if (index >= 0) {
				entry.id = remaining.splice(index, 1)[0].id;
				continue;
			}
			do { entry.id = `${item.branch_id}-E${next++}`; } while (used.has(entry.id));
			used.add(entry.id);
		}
	}
	const scope = [...new Set(items.map((item) => item.feature_id).filter(Boolean))];
	const tkr = opts.tkr || null;
	if (tkr) {
		for (const item of items) {
			const targets = tkr.byBranch.get(item.branch_id) || [];
			item.coverage_targets = targets;
			item.tkr_rule_refs = [...new Map(targets.map((t) => [t.rule_id, { rule_id: t.rule_id, revision: t.rule_revision }])).values()];
		}
	}
	return {
		version: previous.version + 1, source_ecsm_digest: model.digest, status: 'draft',
		source_kind: 'branches', source_branches_digest: digestOf(branches),
		scope, budget: 0, rule_version: 1,
		feature_names: Object.fromEntries(model.features.map((item) => [item.feature_id, item.name])),
		pending: [], empty: [], items, outside: [],
		...(tkr ? { tkr: { selection_digest: tkr.selection_digest, bundle_ref: tkr.bundle_ref, bundle_digest: tkr.bundle_digest, pack_status: tkr.pack_status, capabilities: tkr.capabilities } } : {})
	};
}

export function reviewChanges(document, rows) {
	const byId = new Map(document.items.map((item) => [item.case_id, item]));
	const seen = new Set();
	return rows.flatMap((row) => {
		const item = byId.get(row.case_id);
		if (!item || seen.has(row.case_id)) throw new Error('评审文件含未知或重复的用例编号');
		seen.add(row.case_id);
		const patch = {};
		for (const key of ['review_conclusion', 'review_comment', 'reviewer']) {
			const value = String(row[key] || '').trim();
			if (value && value !== (item[key] || (key === 'review_conclusion' ? '待评审' : ''))) patch[key] = value;
		}
		return Object.keys(patch).length ? [{ case_id: item.case_id, patch }] : [];
	});
}
