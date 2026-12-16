/**
 * 合同与测试点场景语义分类与统一资格判断（B1-Q04）。
 * 供 contracts.js、quality-gate.js、case-quality.js 与审批入口共享，
 * 保证同一合同/测试点在编辑、分流、单条审批与批量审批下结论完全一致。
 */

const STATIC_OR_SCOPE_RE = /(?:适用范围|适用车型|范围说明|范围约束|配置说明|术语定义|缩写说明|文档说明|版本变更)/;
const READONLY_OBSERVE_RE = /(?:只读|状态观察|保持(?:显示|状态|不变)|默认(?:显示|状态)|上电后显示|开机显示|页面展示|静态展示|可见性|图标显示为|提示显示为)/;
const EXTERNAL_EVENT_RE = /(?:收到|接收到|上报|总线|网络|电压|电源模式|点火|熄火|上电|下电|断电|重启|超时|连接断开|蓝牙断开|拔出|插入|来电|外部事件|环境变化|状态变化|触发条件满足)/;
const TBD_RE = /\bTBD\b|待确认|待定|原文未明确|PRD未明确/i;

/**
 * 识别合同或测试点的场景语义类型：
 * - static_or_scope: 静态说明/范围约束，不可直接批准为运行态测试
 * - readonly_observation: 只读状态观察，允许无独立触发动作
 * - external_event: 外部事件/条件驱动
 * - active_action: 主动操作（缺触发动作则阻断）
 */
export function classifySceneType(item = {}) {
	const typeText = String(item.type || item.classification || '').trim();
	const title = String(item.title || item.requirement || '').trim();
	const trigger = String(item.trigger || item.action || '').trim();
	const condition = String(item.condition || '').trim();
	const expected = String(item.expected || '').trim();
	const combined = `${title} ${condition} ${expected}`;

	if (item.fact_type === 'scope' || typeText === 'scope' || STATIC_OR_SCOPE_RE.test(typeText) || STATIC_OR_SCOPE_RE.test(title)) {
		return 'static_or_scope';
	}
	if (typeText === '状态显示' && !trigger && (expected || READONLY_OBSERVE_RE.test(combined))) {
		return 'readonly_observation';
	}
	if (!trigger && (READONLY_OBSERVE_RE.test(combined) || (Array.isArray(item.expected_items) && item.expected_items.length > 0 && item.expected_items.every((e) => e.kind === 'state_observation' || e.kind === 'static')))) {
		return 'readonly_observation';
	}
	if (!trigger && condition && EXTERNAL_EVENT_RE.test(condition)) {
		return 'external_event';
	}
	return 'active_action';
}

/**
 * 评估单条需求合同的审批资格（供 editContract 与 classifyApprovalBuckets 共享）。
 * 注意：允许无额外前置条件时 condition 为空；只读观察允许 trigger 为空；
 * 禁止静态/范围项直接批准；已有 approved 状态但来源失效或阻塞时必须识别失效。
 */
export function evaluateContractEligibility(item = {}, context = {}) {
	const sceneType = classifySceneType(item);
	const redReasons = [];
	const yellowReasons = [];
	const missingFields = [];

	if (!String(item.title || '').trim()) {
		missingFields.push('合同名称');
		redReasons.push('缺字段：合同名称');
	}
	if (!String(item.expected || '').trim()) {
		missingFields.push('可观察预期');
		redReasons.push('缺字段：可观察预期');
	}

	if (sceneType === 'static_or_scope') {
		redReasons.push('静态说明或适用范围描述不能直接批准为运行态测试合同');
	} else if (sceneType === 'active_action' && !String(item.trigger || '').trim()) {
		missingFields.push('触发动作');
		redReasons.push('主动操作场景缺少触发动作');
	} else if (sceneType === 'external_event' && !String(item.condition || '').trim() && !String(item.trigger || '').trim()) {
		missingFields.push('事件或条件');
		redReasons.push('外部事件场景缺少触发事件或适用条件');
	}

	const factIds = context.factIds instanceof Set ? context.factIds : null;
	if (!Array.isArray(item.fact_refs) || item.fact_refs.length === 0) {
		redReasons.push('缺少来源事实');
	} else if (factIds && item.fact_refs.some((ref) => !factIds.has(ref))) {
		redReasons.push('引用事实已失效');
	}

	const openConflicts = context.openConflicts instanceof Set ? context.openConflicts : new Set();
	if (item.contract_id && openConflicts.has(item.contract_id)) {
		yellowReasons.push('存在待裁决冲突');
	}
	const joined = `${item.condition || ''} ${item.trigger || ''} ${item.expected || ''}`;
	if (TBD_RE.test(joined)) yellowReasons.push('含待确认/TBD条款');
	if (typeof context.hasUnresolvedBinding === 'function' && context.hasUnresolvedBinding(joined)) {
		yellowReasons.push('关联未确认信号/控件');
	}

	return {
		ok: redReasons.length === 0,
		sceneType,
		missingFields,
		redReasons,
		yellowReasons
	};
}

/**
 * 评估单条测试点的审批资格（供 classifyApprovalBuckets、单条审批、批量审批共享）。
 */
export function evaluatePointEligibility(item = {}, context = {}) {
	const sceneType = classifySceneType(item);
	const redReasons = [];
	const yellowReasons = [];

	if (item.classification && item.classification !== 'required') {
		redReasons.push(`非必测分支（${item.classification}）`);
	}
	if (!String(item.expected || '').trim()) {
		redReasons.push('缺字段：预期结果');
	}
	if (sceneType === 'static_or_scope') {
		redReasons.push('静态范围描述不能批准为运行态测试点');
	} else if (sceneType === 'active_action' && !String(item.action || '').trim()) {
		redReasons.push('主动操作场景缺少操作步骤');
	} else if (sceneType === 'external_event' && !String(item.condition || '').trim() && !String(item.action || '').trim()) {
		redReasons.push('外部事件场景缺少触发条件或操作');
	}

	const factIds = context.factIds instanceof Set ? context.factIds : null;
	if (!item.fact_refs?.length && !item.contract_id) {
		redReasons.push('缺少来源依据');
	} else if (factIds && Array.isArray(item.fact_refs) && item.fact_refs.some((ref) => !factIds.has(ref))) {
		redReasons.push('引用事实已失效');
	}

	const qIssues = context.pointQuality?.[item.point_id] || [];
	if (qIssues.length) redReasons.push(...qIssues.slice(0, 2));

	if (item.priority === 'P0') yellowReasons.push('★ P0 核心主流程/高危项');
	const joined = `${item.condition || ''} ${item.action || ''} ${item.expected || ''}`;
	if (TBD_RE.test(joined)) yellowReasons.push('含待确认/TBD表述');
	if (typeof context.hasUnresolvedBinding === 'function' && context.hasUnresolvedBinding(joined)) {
		yellowReasons.push('关联未确认信号/控件');
	}

	return {
		ok: redReasons.length === 0,
		sceneType,
		redReasons,
		yellowReasons
	};
}
