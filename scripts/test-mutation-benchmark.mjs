/**
 * P0-02 独立可重复运行的变异基准测试脚本。
 * 区分：1) 正确基线集  2) 错误变异集（12类单因素）  3) 合法等价变换集  4) 空变异对照组。
 * 严格校验目标规则命中，绝不用无关审批失败充当检出依据。
 */
import assert from 'node:assert/strict';
import { evaluateCaseQuality } from '../case-quality.js';
import { caseContentDigest as caseDigest } from '../quality-gate.js';
import { outlineCoverage, evaluateTransitionApplicability } from '../test-design.js';
import { digestOf } from '../artifacts.js';

const basePt = {
	point_id: 'T-BENCH',
	requirement: '电源状态与响应',
	condition: '系统已上电',
	action: '点击开关',
	expected: '状态从1变为2，≤1.5s内亮起',
	review_status: 'approved',
	scenario_refs: ['SC-BENCH'],
	source: { evidence_id: 'E-0001', quote: '状态从1变为2，≤1.5s内亮起', version: 'v1' },
	expected_items: [
		{ id: 'A-1', obligation_id: 'OB-1', object: '状态值', target: '从1变为2', kind: 'ui_immediate', polarity: 'positive' },
		{ id: 'A-2', obligation_id: 'OB-2', object: '指示灯', target: '≤1.5s内亮起', kind: 'ui_feedback', delay_s: 1.5, since: '点击开关' },
		{ id: 'A-3', obligation_id: 'OB-3', object: '信号输出', target: '请求报文发送', kind: 'can_feedback', signal: 'Sig_Req' }
	]
};

const baseCase = {
	case_id: 'C-BENCH',
	point_id: 'T-BENCH',
	structured: true,
	review_status: 'approved',
	basis: '依据 E-0001',
	signals: ['Sig_Req'],
	step_items: [
		{ id: 's1', role: 'action', text: '在主页面点击【开关】' },
		{ id: 's2', role: 'observe', text: '在主页面观察【状态值】' },
		{ id: 's3', role: 'observe', text: '在主页面观察【指示灯】' },
		{ id: 's4', role: 'observe', text: '在采集工具观察【Sig_Req】' }
	],
	steps: [
		'S01. 在主页面点击【开关】',
		'S02. 在主页面观察【状态值】',
		'S03. 在主页面观察【指示灯】',
		'S04. 在采集工具观察【Sig_Req】'
	],
	expected: 'S02-1. 状态值：从1变为2\nS03-1. 指示灯：≤1.5s内亮起\nS04-1. 信号输出：请求报文发送',
	expected_items: [
		{ id: 'e1', assertion_ref: 'A-1', object: '状态值', target: '从1变为2', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' },
		{ id: 'e2', assertion_ref: 'A-2', object: '指示灯', target: '≤1.5s内亮起', kind: 'ui_feedback', delay_s: 1.5, since: '点击开关', trigger_step_id: 's1', step_id: 's3', evidence_ref: 'E-0001' },
		{ id: 'e3', assertion_ref: 'A-3', object: '信号输出', target: '请求报文发送', kind: 'can_feedback', signal: 'Sig_Req', trigger_step_id: 's1', step_id: 's4', evidence_ref: 'E-0001' }
	],
	restore_items: [{ id: 'r1', text: '关闭开关', baseline: '关闭', read_back: '确认关闭' }]
};

const dbcMock = {
	file: 'mock.dbc',
	messages: new Map([[256, { rawId: 256, id: '0x100', name: 'MSG_1', dlc: 8, transmitter: 'ECU', line: 1, signals: [{ name: 'Sig_Req', line: 2, startBit: 0, length: 8, factor: 1, offset: 0, min: 0, max: 255 }] }]]),
	byId: new Map([[256, { rawId: 256, id: '0x100', name: 'MSG_1', dlc: 8, transmitter: 'ECU', line: 1, signals: [{ name: 'Sig_Req', line: 2, startBit: 0, length: 8, factor: 1, offset: 0, min: 0, max: 255 }] }]]),
	byName: new Map([['msg_1', { rawId: 256, name: 'MSG_1' }]])
};

const outline = { digest: 'ol-bench', items: [{ scenario_id: 'SC-BENCH', required: true, expected_items: basePt.expected_items }] };
const ptsList = [basePt];
const ptMap = new Map([[basePt.point_id, basePt]]);

function runSingleEvaluation(c, { overridePtMap = ptMap, overridePtsList = ptsList, overrideDbc = dbcMock, overrideReviews = null, simulateStaleDigest = false } = {}) {
	const reviews = overrideReviews || {
		items: [{
			case_id: c.case_id,
			case_digest: simulateStaleDigest ? 'stale-digest' : caseDigest(c),
			conclusion: '通过',
			reviewer: 'qa-bench',
			basis: '依据 E-0001'
		}]
	};
	const q = evaluateCaseQuality([c], {
		points: overridePtsList,
		pointById: overridePtMap,
		factIds: new Set(),
		reviews,
		protocolRequired: true,
		dbc: overrideDbc
	});
	const cov = outlineCoverage(outline, { source_outline_digest: 'ol-bench', items: overridePtsList }, { source_points_digest: digestOf(overridePtsList), items: [c] }, [], { quality: q });
	return { quality: q.results[0], coverage: cov[0] };
}

// 1. 正确基线集验证（0 误拦）
let falsePositives = 0;
const baselineRes = runSingleEvaluation(structuredClone(baseCase));
if (baselineRes.quality.hardDefects.length > 0 || !baselineRes.quality.approvalEligible || baselineRes.coverage.state !== 'covered') {
	falsePositives += 1;
}
assert.equal(falsePositives, 0, `正确基线必须零误拦: ${JSON.stringify(baselineRes.quality.hardDefects)}`);

// 2. 空变异对照组验证（100% 通过）
const noopRes = runSingleEvaluation(structuredClone(baseCase));
const noopPassed = noopRes.quality.hardDefects.length === 0 && noopRes.quality.approvalEligible && noopRes.coverage.state === 'covered';
assert.equal(noopPassed, true, '空变异对照组必须 100% 通过');

// 3. 合法等价变换集（不得计入错误变异分母，必须 100% 通过）
const equivTransforms = [
	{ name: '等价1.时间单位换算(1.5s->1500ms)', apply: (c) => { c.expected_items[1].target = '≤1500ms内亮起'; } },
	{ name: '等价2.空白标点规整', apply: (c) => { c.expected_items[0].target = '从 1 变为 2'; } }
];
let equivPass = 0;
for (const eq of equivTransforms) {
	const ec = structuredClone(baseCase);
	eq.apply(ec);
	const r = runSingleEvaluation(ec);
	if (r.quality.hardDefects.length === 0 && r.quality.approvalEligible && r.coverage.state === 'covered') {
		equivPass += 1;
	}
}
assert.equal(equivPass, equivTransforms.length, `合法等价变换通过率必须 100%（实测 ${equivPass}/${equivTransforms.length}）`);

// 4. 错误变异集（12 类单因素变异）
const errorMutations = [
	{ name: 'M01.数值篡改', expectedCode: 'NUMBER_UNSUPPORTED', firstGate: 'evaluateCaseQuality', mutate: (c) => { c.expected_items[1].target = '≤2.5s内亮起'; } },
	{ name: 'M02.顺序反转(1->2变2->1)', expectedCode: 'NUMBER_UNSUPPORTED', firstGate: 'evaluateCaseQuality', mutate: (c) => { c.expected_items[0].target = '从2变为1'; } },
	{ name: 'M03.单位错换(1.5s->1.5ms)', expectedCode: 'NUMBER_UNSUPPORTED', firstGate: 'evaluateCaseQuality', mutate: (c) => { c.expected_items[1].target = '≤1.5ms内亮起'; } },
	{ name: 'M04.时序/起点篡改', expectedCode: 'NUMBER_UNSUPPORTED', firstGate: 'evaluateCaseQuality', mutate: (c) => { c.expected_items[1].since = '下电后'; } },
	{ name: 'M05.方向/比较符篡改', expectedCode: 'NUMBER_UNSUPPORTED', firstGate: 'evaluateCaseQuality', mutate: (c) => { c.expected_items[1].target = '≥1.5s内亮起'; } },
	{ name: 'M06.肯定否定极性翻转', expectedCode: 'ASSERTION_TARGET_CONFLICT', firstGate: 'evaluateCaseQuality', mutate: (c) => { c.expected_items[0].target = '禁止从1变为2'; } },
	{ name: 'M07.观察对象错位', expectedCode: 'OBSERVATION_OBJECT_MISMATCH', firstGate: 'evaluateCaseQuality', mutate: (c) => { c.expected_items[0].object = '无关模块图标'; } },
	{ name: 'M08.判据遗漏', expectedCovState: 'partial', firstGate: 'outlineCoverage', mutate: (c) => { c.expected_items = c.expected_items.slice(0, 2); } },
	{ name: 'M09.错误判据引用', expectedCovState: 'partial', firstGate: 'outlineCoverage', mutate: (c) => { c.expected_items[0].assertion_ref = 'A-404'; } },
	{ name: 'M10.状态迁移不适用判定', customCheck: () => {
		const res = evaluateTransitionApplicability({ features: [{ feature_id: 'F-1', transitions: [{ transition_id: 'TR-1', from: 'IDLE', to: 'ACTIVE', static_only: true }] }] }, []);
		return { hit: res[0]?.status === 'not_applicable', rule: `transition:${res[0]?.status}`, firstGate: 'evaluateTransitionApplicability' };
	} },
	{ name: 'M11.协议身份未定义', expectedCode: 'DBC_SIGNAL_MISSING', firstGate: 'evaluateCaseQuality', mutate: (c) => { c.signals = ['Sig_Ghost_999']; c.steps[3] = 'S04. 在采集工具观察【Sig_Ghost_999】'; c.expected_items[2].signal = 'Sig_Ghost_999'; } },
	{ name: 'M12.审批依赖摘要过期', expectedApprovalEligible: false, firstGate: 'approvalGate', simulateStaleDigest: true, mutate: () => {} }
];

const details = [];
let detected = 0;
for (const m of errorMutations) {
	if (m.customCheck) {
		const out = m.customCheck();
		if (out.hit) detected += 1;
		details.push({ name: m.name, hit: out.hit, rule: out.rule, firstGate: out.firstGate });
		continue;
	}
	const mc = structuredClone(baseCase);
	m.mutate(mc);
	const r = runSingleEvaluation(mc, { simulateStaleDigest: Boolean(m.simulateStaleDigest) });
	const defectCodes = r.quality.hardDefects.map((d) => d.code);
	let hit = false;
	let actualRule = '';
	if (m.expectedCode) {
		hit = defectCodes.includes(m.expectedCode);
		actualRule = defectCodes.join(',') || 'NONE';
	} else if (m.expectedCovState) {
		hit = r.coverage.state === m.expectedCovState;
		actualRule = `coverage:${r.coverage.state}`;
	} else if (m.expectedApprovalEligible !== undefined) {
		hit = r.quality.approvalEligible === m.expectedApprovalEligible;
		actualRule = `approvalEligible:${r.quality.approvalEligible}`;
	}
	if (hit) detected += 1;
	details.push({ name: m.name, hit, rule: actualRule, firstGate: m.firstGate });
}

const report = {
	validMutations: errorMutations.length,
	detectedCount: detected,
	missedCount: errorMutations.length - detected,
	falsePositives,
	equivPassRate: `${equivPass}/${equivTransforms.length} (100%)`,
	noopPassRate: noopPassed ? '1/1 (100%)' : '0/1 (0%)',
	details
};
console.log(JSON.stringify(report, null, 2));
assert.equal(report.missedCount, 0, '错误变异漏放数必须为 0');
console.log('MUTATION BENCHMARK ALL PASSED');
