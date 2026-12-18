import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';
import { save, load, digestOf, mergeFeatures, expectedPointVariants } from '../artifacts.js';
import { withModule } from '../scope.js';
import { saveStates } from '../states.js';
import { editContract, contractPoints, contractBlockingReasons, contractConflicts, auditChain } from '../contracts.js';
import { evaluateStepLocation, buildStructuredCase, normalizeStepLocation } from '../case-structure.js';
import { mergeCasesDetailed } from '../artifacts.js';
import { caseContentDigest, loadReviews, recordReview } from '../quality-gate.js';
import { listRuns } from '../case-runs.js';
import { structureCase, lint, applyPatch } from '../artifacts.js';

const collectText = (value) => {
	if (typeof value === 'string') return value.replace(/\\n/g, '\n');
	if (Array.isArray(value)) return value.map(collectText).join('\n');
	if (value && typeof value === 'object') return Object.values(value).map(collectText).join('\n');
	return '';
};

const parseRequestBlocks = (text) => {
	const matches = [...text.matchAll(/\[(T-\d+)\]\s/g)];
	return matches.map((match, index) => ({
		pid: match[1],
		block: text.slice(match.index, index + 1 < matches.length ? matches[index + 1].index : text.length)
	}));
};
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); assert.ok(ok, name + (detail ? ' · ' + detail : '')); };

// ---------- P0-3 / P1 pure checks -----------------------------------------
{
	const facts = [
		{ fact_id: 'F-0001', type: 'rule', statement: '触发动作后目标控件切换为开启状态' },
		{ fact_id: 'F-0002', type: 'rule', statement: '同一观察窗内仅允许一种结果状态' },
		{ fact_id: 'F-0003', type: 'signal', statement: '信号定义 0x123 属于协议矩阵' },
		{ fact_id: 'F-0004', type: 'rule', statement: '无来源义务缺口的说明事实' }
	];
	const existingFeatures = [
		{ feature_id: 'FTR_001', name: '既有功能', fact_refs: ['F-0001'], edited: true, status: 'candidate' }
	];
	const raw = { features: [
		{ name: '既有功能', summary: '模型又提同名', fact_refs: ['F-0002', 'F-9999'] },
		{ name: '新功能', summary: '新功能摘要', fact_refs: ['F-0002', 'F-9999'] }
	] };
	const diag = [];
	const returned = new Set();
	const added = mergeFeatures(existingFeatures, raw, new Set(['F-0001', 'F-0002']), {
		diagnostics: diag, requestedFactIds: new Set(['F-0002']), returnedFactIds: returned
	});
	check('P0-3 受保护同名功能不被改写', existingFeatures[0].fact_refs.length === 1 && existingFeatures[0].fact_refs[0] === 'F-0001');
	check('P0-3 同名受保护记录诊断', diag.some((d) => d.type === 'protected_existing'), JSON.stringify(diag));
	check('P0-3 非法引用被诊断且不写入', added.length === 1 && added[0].name === '新功能' && added[0].fact_refs.join() === 'F-0002' && diag.some((d) => d.type === 'invalid_ref'));
	const repeatDiag = [];
	const addedAgain = mergeFeatures([...existingFeatures, ...added], raw, new Set(['F-0001', 'F-0002']), { diagnostics: repeatDiag, requestedFactIds: new Set(['F-0002']) });
	check('P0-3 重复运行不新增重复功能', addedAgain.length === 0 && repeatDiag.some((d) => d.type === 'same_name_merged'));
	check('P0-3 expectedPointVariants 声明变体', JSON.stringify(expectedPointVariants({ point_id: 'T', variants: [{ variant_id: 'a' }, { variant_id: 'b' }] }).map((v) => v.key)) === JSON.stringify(['T::a', 'T::b']));

	const contractsOut = [];
	const states = [];
	const evidence = [{ id: 'E-0001', fragments: [] }];
	const existingContract = {
		contract_id: 'RC-1', feature_id: 'FTR_001', fact_refs: ['F-0001'], title: '旧合同', condition: '上电', trigger: '点击',
		expected: '开启', expected_items: [{ id: 'OB-1', object: '控件', target: '开启', fact_refs: ['F-0001'], kind: 'ui_immediate', trigger: '点击', quote: '开启', source_verified: true }],
		obligation_contract: 'v2', status: 'draft', rule_ids: ['baseline'], tkr_rule_refs: [{ rule_id: 'TKR-1', revision: 2 }]
	};
	const patched = editContract(existingContract, { feature_id: 'FTR_001' }, [{ feature_id: 'FTR_001' }], facts, evidence, false, states, contractsOut);
	check('P0-3 局部补丁不清空既有事实引用/规则/判据', patched.fact_refs.includes('F-0001') && patched.expected_items.length === 1 && patched.rule_ids.includes('baseline') && patched.tkr_rule_refs.length === 1);
	const itemRefPatched = editContract({ ...existingContract, fact_refs: [], expected_items: [] }, {
		feature_id: 'FTR_001', fact_refs: [], expected_items: [{ object: '控件', target: '开启', kind: 'ui_immediate', trigger: '点击', fact_refs: ['F-0001'], evidence_ref: 'E-0001', quote: '开启', source_verified: true }]
	}, [{ feature_id: 'FTR_001' }], facts, evidence, false, states, contractsOut);
	check('P0-3 判据级 fact_refs 自动补回顶层', itemRefPatched.fact_refs.includes('F-0001'), JSON.stringify(itemRefPatched.fact_refs));

	const v2NoRefs = { contract_id: 'RC-X', feature_id: 'FTR_001', fact_refs: [], obligation_contract: 'v2', title: '无来源', expected_items: [{ object: '控件', target: '开启', fact_refs: [], source_verified: false }] };
	check('P0-3 无事实来源的 v2 合同进入阻断', contractBlockingReasons(v2NoRefs).some((r) => /事实来源/.test(r)), JSON.stringify(contractBlockingReasons(v2NoRefs)));

	const mixed = {
		contract_id: 'RC-MIX', feature_id: 'FTR_001', title: '混合合同', condition: '上电', trigger: '点击', expected: '甲开启；乙待定；丙开启',
		fact_refs: ['F-0001', 'F-0002'], source_type: 'explicit', status: 'draft', obligation_contract: 'v2',
		expected_items: [
			{ id: 'A', obligation_id: 'OB-A', object: '甲', target: '开启', kind: 'ui_immediate', fact_refs: ['F-0001'], evidence_refs: ['E-0001'], source_verified: true, source_type: 'explicit' },
			{ id: 'B', obligation_id: 'OB-B', object: '乙', target: '待定', kind: 'ui_immediate', fact_refs: [], evidence_refs: [], blocking: true, unresolved: '界面文案待确认', source_type: 'needs_clarification' },
			{ id: 'C', obligation_id: 'OB-C', object: '丙', target: '开启', kind: 'ui_immediate', fact_refs: [], evidence_refs: [], source_type: 'explicit' }
		]
	};
	const mixedPoints = contractPoints([mixed]);
	check('P0-3 混合合同拆分确定与未决且保留父引用', mixedPoints.length === 2 && mixedPoints.some((p) => p.blocking) && mixedPoints.some((p) => !p.blocking), JSON.stringify(mixedPoints.map((p) => [p.point_id, p.blocking, p.expected_items.map((e) => e.id)])));
	check('P0-3 无独立来源义务不得借拆分放行', mixedPoints.every((p) => p.blocking || !p.expected_items.some((e) => e.id === 'C')), JSON.stringify(mixedPoints.map((p) => [p.blocking, p.expected_items.map((e) => e.id)])));
	check('P0-3 拆分点保留父子引用', mixedPoints.every((p) => p.parent_contract_ref === 'RC-MIX' && p.contract_refs.includes('RC-MIX')));

	const baseContract = (id, cond, target) => ({
		contract_id: id, feature_id: 'FTR_001', title: `合同${id}`, condition: cond, trigger: '点击', expected: target,
		fact_refs: ['F-0001'], status: 'draft', expected_items: [{ id: `OB-${id}`, object: '控件', target, kind: 'ui_immediate', condition: cond, trigger: '点击', fact_refs: ['F-0001'], source_verified: true, source_type: 'explicit' }]
	});
	const conflictContracts = [baseContract('RC-A', '模式为手动', '开启'), baseContract('RC-B', '模式为自动', '关闭')];
	const conflictMap = contractConflicts(conflictContracts);
	check('P1 相反互斥前提可拆分不报冲突', !conflictMap.has('RC-A') && !conflictMap.has('RC-B'), JSON.stringify([...conflictMap.keys()]));
	const splitPoints = contractPoints(conflictContracts);
	check('P1 相反前提拆为独立可执行点', splitPoints.length === 2 && splitPoints.every((p) => !p.blocking), JSON.stringify(splitPoints.map((p) => [p.point_id, p.blocking])));
	const sameCondition = [baseContract('RC-C', '上电', '开启'), baseContract('RC-D', '上电', '关闭')];
	const sameMap = contractConflicts(sameCondition);
	check('P1 同前提互斥预期被标记冲突', sameMap.has('RC-C') && sameMap.has('RC-D'));
	const samePoints = contractPoints(sameCondition);
	check('P1 同前提冲突不可静默拆分', samePoints.every((p) => p.blocking || p.expected_items.every((e) => e.blocking)), JSON.stringify(samePoints.map((p) => [p.blocking, p.expected_items.map((e) => e.blocking)])));

	const chain = auditChain({
		facts, features: [{ feature_id: 'FTR_001', fact_refs: ['F-0001', 'F-0002', 'F-0004'] }],
		contracts: [{ ...mixed }],
		points: [{ point_id: 'T-0001', fact_refs: ['F-0001'], expected: '开启', expected_items: [{ object: '甲', target: '开启' }] }],
		cases: [{ case_id: 'C-0001', point_id: 'T-0001', expected: '开启', expected_items: [] }]
	});
	check('P0-3 链路对账定位首个丢失环节', chain.first_missing_stage === 'contracts', JSON.stringify({ first: chain.first_missing_stage, stages: chain.stages }));
	check('P0-3 未归属纯 signal/scope 不计漏测', chain.non_testable_unassigned.length === 1 && !chain.unassigned_facts.some((f) => f.fact_id === 'F-0003'));
	check('P0-3 无合同事实具名列出', chain.facts_without_contract.some((f) => f.fact_id === 'F-0002') && chain.facts_without_contract.every((f) => f.reason));

	// P0-2 structured location chain
	const evidenceDoc = { expected_items: [{ evidence_ref: 'E-0001' }] };
	const stepItems = [
		{ id: 's1', role: 'action', text: '在设置页点击【开关】', location: '设置页', location_type: 'page', location_ref: 'E-0001' },
		{ id: 's2', role: 'observe', text: '在设置页观察【状态】' }
	];
	check('P0-2 来源锚点有效的位置 clear', evaluateStepLocation(stepItems[0], 0, stepItems, evidenceDoc).status === 'clear');
	check('P0-2 空串位置等价未提供', evaluateStepLocation({ ...stepItems[0], location: '', location_type: '', location_ref: '' }, 0, stepItems, evidenceDoc).status === 'clear');
	check('P0-2 伪造位置被拦截', evaluateStepLocation({ id: 's1', role: 'action', text: '点击【开关】', location: 'OtherPage', location_type: 'page' }, 0, [], evidenceDoc).status !== 'clear');
	check('P0-2 跨设备悬空指代待复核', evaluateStepLocation({ id: 's2', role: 'action', text: '点击该按钮' }, 1, [{ id: 's1', role: 'action', text: '在【主页面】打开设置' }], evidenceDoc).status === 'ambiguous');
	check('P0-2 伪造来源引用被拦截', normalizeStepLocation({ location: '设置页', location_ref: 'E-9999', text: '在设置页点击' }, { body: '在设置页点击', allowedRefs: ['E-0001'] }).invalid === true);
	const structured = structureCase({ steps: ['S01. 在设置页点击【开关】', 'S02. 在设置页观察【状态】'], step_items: stepItems, expected_items: [] });
	check('P0-2 结构化位置经 structureCase 保留', structured.step_items[0].location === '设置页' && structured.step_items[0].location_ref === 'E-0001' && structured.step_items[0].location_type === 'page', JSON.stringify(structured.step_items[0]));
	const timingCase = buildStructuredCase({
		steps: [{ key: 'a', role: 'action', text: '在设置页点击【开关】' }, { key: 'b', role: 'observe', text: '在设置页观察【状态】' }],
		expected_items: [{ key: 'e1', assertion_ref: 'A', object: '状态', target: '开启', kind: 'ui_feedback', trigger: 'a', observe: 'b', evidence_ref: 'E-0001', delay_s: 5, since: '' }]
	}, { point_id: 'T-1', expected: '开启', source: { quote: '开启' }, expected_items: [{ id: 'A', object: '状态', target: '开启', kind: 'ui_feedback', quote: '开启' }] });
	check('P1 时限未定保留有效值并隔离未决时限', timingCase.expected_items.length === 1 && timingCase.expected_items[0].target === '开启' && timingCase.expected_items[0].delay_s === 0 && timingCase.deferred_items.some((d) => d.isolated_from_expected && /计时待裁决/.test(d.unresolved)), JSON.stringify({ expected: timingCase.expected_items, deferred: timingCase.deferred_items }));
}

// ---------- P0-1 integration: partial return then bounded missing retry ----
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-p0-'));
const project = 'P-p0';
const moduleId = 'M-main';
const dir = path.join(root, 'projects', project);
const cleanup = [];
const routes = new Map();
let host;
let calls = [];
let mode = 'partial';
const seenPids = new Set();
const makePoints = () => [
	{ point_id: 'T-0001', requirement: '功能一', condition: '上电', action: '单击【按钮一】', expected: '按钮一开启', fact_refs: ['F-0001'], review_status: 'approved', priority: 'P1' },
	{ point_id: 'T-0002', requirement: '功能二', condition: '上电', action: '单击【按钮二】', expected: '按钮二开启', fact_refs: ['F-0002'], review_status: 'approved', priority: 'P1' },
	{ point_id: 'T-0003', requirement: '功能三', condition: '上电', action: '单击【按钮三】', expected: '按钮三开启', fact_refs: ['F-0003'], review_status: 'approved', priority: 'P1' },
	{ point_id: 'T-0004', requirement: '功能四', condition: '上电', action: '单击【按钮四】', expected: '按钮四开启', fact_refs: ['F-0004'], review_status: 'approved', priority: 'P1' },
	{ point_id: 'T-0005', requirement: '多变体功能', condition: '上电', action: '单击【按钮五】', expected: '按钮五开启', fact_refs: ['F-0005'], review_status: 'approved', priority: 'P1',
		variants: [{ variant_id: 'v1' }, { variant_id: 'v2' }] }
];
const points = makePoints();
const caseFor = (point, role = 'primary') => ({
	point_id: point.point_id, case_role: role, title: point.requirement, type: '状态显示', priority: 'P1',
	precondition: point.condition,
	prepare_detail: `记录初态：${point.condition}；无法读回则停止`,
	steps: [`在页面确认初态：${point.condition}`, point.action, '观察目标状态并记录'],
	expected: `观察目标状态：${point.expected}`,
	restore_steps: ['按记录的初态恢复并读回'], failure_policy: '记录实际结果与证据后停止',
	basis: `依据测试点 ${point.point_id}、事实 ${point.fact_refs.join('、')}`
});
const llm = {
	listProviders: () => [{ id: 'test' }],
	listModels: async () => [{ id: 'test' }],
	resolveModelInfo: async () => ({ inputModalities: ['text'] }),
	async *stream(request) {
		const input = collectText(request.messages);
		if (input.includes('每条测试点生成一条用例')) {
			const text = input;
			const blocks = parseRequestBlocks(text);
			const requested = blocks.map(({ pid, block }) => {
				const roleMatch = block.match(/原样填写：([^（\n]+)/);
				const roles = roleMatch ? roleMatch[1].split('、').map((s) => s.trim()).filter(Boolean) : ['primary'];
				return { pid, roles };
			});
			const isRetry = requested.every((entry) => seenPids.has(entry.pid));
			for (const entry of requested) seenPids.add(entry.pid);
			calls.push({ pids: requested.map((r) => r.pid), text, isRetry });
			const points = makePoints();
			const wanted = [];
			for (const entry of requested) {
				const point = points.find((p) => p.point_id === entry.pid);
				if (!point) continue;
				if (mode === 'partial') {
					if (!isRetry) {
						if (entry.pid === 'T-0001') wanted.push(caseFor(point, entry.roles[0]));
						if (entry.pid === 'T-0003') wanted.push({ ...caseFor(point, entry.roles[0]), steps: [], expected: '' });
						if (entry.pid === 'T-0005') wanted.push(caseFor(point, entry.roles[0]));
					} else {
						if (['T-0002', 'T-0004'].includes(entry.pid)) wanted.push(caseFor(point, entry.roles[0]));
						if (entry.pid === 'T-0005') for (const role of entry.roles) wanted.push(caseFor(point, role));
					}
				} else {
					for (const role of entry.roles) wanted.push(caseFor(point, role));
				}
			}
			const payload = { cases: wanted };
			if (mode === 'partial' && calls.length === 1) payload.cases.push({ ...caseFor(points[0], 'primary'), point_id: 'T-9999', title: '非法键' });
			yield { type: 'text-delta', text: JSON.stringify(payload) };
			return;
		}
		yield { type: 'text-delta', text: JSON.stringify({ points: [] }) };
	}
};
try {
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify({ id: project, name: 'P0', modules: [{ id: moduleId, name: '通用模块' }] }));
	const facts = points.map((point, index) => ({ fact_id: `F-000${index + 1}`, type: 'rule', statement: point.expected, evidence_refs: ['E-0001'] }));
	await withModule(moduleId, async () => {
		await save(root, project, 'facts', { items: facts });
		await save(root, project, 'features', { items: [{ feature_id: 'FT', name: '功能组', fact_refs: facts.map((f) => f.fact_id) }] });
		saveStates(root, project, [{ feature_id: 'FT', states: [{ state_id: 'S1', name: '就绪' }], transitions: [] }], { source_facts_digest: digestOf(facts) });
	});
	apply({
		get: (name) => name === 'llm' ? llm : undefined,
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
		webServer: { register: (route) => routes.set(route.path, route.handler) },
		tools: { register() {} }
	}, { dataDir: root, legacyRoot: false });
	host = http.createServer((req, res) => {
		const handler = routes.get(new URL(req.url, 'http://local').pathname);
		Promise.resolve(handler(req, res)).catch((error) => res.writeHead(500).end(error.message));
	});
	await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve));
	const base = 'http://127.0.0.1:' + host.address().port;
	const post = (route, fields) => fetch(base + route, { method: 'POST', body: JSON.stringify({ project, module: moduleId, ...fields }) });
	const raw = async (action, fields) => (await post('/cts/api', { action, ...fields })).json();
	const api = async (action, fields) => { const result = await raw(action, fields); assert.ok(result.ok, action + ': ' + JSON.stringify(result)); return result.state; };
	const events = async (kind, fields = {}) => {
		const text = await (await post('/cts/api/generate', { kind, draft: false, ...fields })).text();
		const parsed = {};
		for (const block of text.split('\n\n')) {
			const [event, data] = block.split('\n');
			if (!data?.startsWith('data: ')) continue;
			parsed[event.replace('event: ', '')] = JSON.parse(data.slice(6));
		}
		return { text, parsed };
	};
	const frozen = await api('ecsm.freeze');
	await withModule(moduleId, async () => {
		await save(root, project, 'points', { items: points, meta: { source_ecsm_digest: frozen.digest, source_ecsm_version: frozen.version, source_kind: 'facts' } });
	});
	const first = await events('cases', { replace: true, concurrency: 1 });
	const end = first.parsed['run.end'];
	const state = await api('artifacts.load');
	const items = state.cases.items;
	const runs = await withModule(moduleId, async () => listRuns(root, project));
	check('P0-1 首轮 1/4 后缺项补偿：最终 5 条（含两变体）', items.length === 5, JSON.stringify(items.map((c) => [c.point_id, c.case_role])));
	const missingRetryCalls = calls.filter((c) => c.text.includes('上一轮只返回了部分结果'));
	const repairCalls = calls.filter((c) => c.text.includes('只重新提交本次校验未通过的测试点'));
	check('P0-1 首条不重发且拒绝项不二次计入缺项', calls.length === 5 && missingRetryCalls.every((c) => !c.text.includes('[T-0001]') && !c.text.includes('[T-0003]')), JSON.stringify(calls.map((c) => [c.pids, c.isRetry])));
	check('P0-1 拒绝项走原修复且仅一次', repairCalls.length === 1 && repairCalls[0].pids.join() === 'T-0003', JSON.stringify(repairCalls.map((c) => c.pids)));
	check('P0-1 缺项重试仅补缺项', JSON.stringify(missingRetryCalls.map((c) => c.pids).sort()) === JSON.stringify([['T-0002', 'T-0004'], ['T-0005']].sort()), JSON.stringify(missingRetryCalls.map((c) => c.pids)));
	check('P0-1 多变体缺一仅补缺失变体', items.filter((c) => c.point_id === 'T-0005').length === 2 && new Set(items.filter((c) => c.point_id === 'T-0005').map((c) => c.case_role)).size === 2);
	check('P0-1 无重复用例', new Set(items.map((c) => `${c.point_id}::${c.case_role}`)).size === items.length);
	check('P0-1 拒绝项具名且不重复计入缺项', end.failed_variants.some((v) => v.point_id === 'T-0003' && v.kind === 'rejected'), JSON.stringify(end.failed_variants.map((v) => [v.variant_key || v.point_id, v.kind])));
	check('P0-1 显式部分完成语义', end.partial === true && end.gap_flag === true && end.batch_reconciliations?.[0]?.partial === true, JSON.stringify(end.batch_reconciliations));
	check('P0-1 非法键被拒绝并留痕', runs[0].batches.some((b) => (b.reconciliation?.illegal_keys || []).includes('T-9999') || (b.diagnostics || []).some((d) => (d.illegal_keys || []).includes('T-9999'))), JSON.stringify(runs[0].batches.map((b) => b.reconciliation?.illegal_keys)));
	check('P0-1 批次落盘有 partial/gap_flag', runs[0].batches.some((b) => b.partial === true && b.gap_flag === true), JSON.stringify(runs[0].batches.map((b) => ({ partial: b.partial, gap: b.gap_flag }))));
	const kept = items.map((item) => ({ case_id: item.case_id, point_id: item.point_id, role: item.case_role, digest: caseContentDigest(item) }));

	// full return path must not add calls
	calls = [];
	mode = 'full';
	pointSet: {
		await withModule(moduleId, async () => {
			const doc = await load(root, project, 'points');
			const { items: oldItems, version, updatedAt, digest, ...meta } = doc;
			const extra = [
				{ point_id: 'T-0006', requirement: '功能六', condition: '上电', action: '单击【按钮六】', expected: '按钮六开启', fact_refs: ['F-0001'], review_status: 'approved', priority: 'P1' },
				{ point_id: 'T-0007', requirement: '功能七', condition: '上电', action: '单击【按钮七】', expected: '按钮七开启', fact_refs: ['F-0002'], review_status: 'approved', priority: 'P1' }
			];
			await save(root, project, 'points', { version, items: [...oldItems, ...extra], meta: { ...meta, source_ecsm_digest: frozen.digest, source_ecsm_version: frozen.version, source_kind: 'facts' } });
		});
	}
	// fake model uses fixed 5 points, so add matching points handling
	const allPoints = [...points,
		{ point_id: 'T-0006', requirement: '功能六', condition: '上电', action: '单击【按钮六】', expected: '按钮六开启', fact_refs: ['F-0001'], review_status: 'approved', priority: 'P1' },
		{ point_id: 'T-0007', requirement: '功能七', condition: '上电', action: '单击【按钮七】', expected: '按钮七开启', fact_refs: ['F-0002'], review_status: 'approved', priority: 'P1' }];
	llm.stream = async function* (request) {
		const text = collectText(request.messages);
		if (!text.includes('每条测试点生成一条用例')) { yield { type: 'text-delta', text: JSON.stringify({ points: [] }) }; return; }
		const blocks = parseRequestBlocks(text);
		const wanted = [];
		for (const { pid, block } of blocks) {
			const point = allPoints.find((p) => p.point_id === pid);
			if (!point) continue;
			const roleMatch = block.match(/原样填写：([^（\n]+)/);
			const roles = roleMatch ? roleMatch[1].split('、').map((x) => x.trim()).filter(Boolean) : ['primary'];
			for (const role of roles) wanted.push(caseFor(point, role));
		}
		calls.push({ pids: blocks.map((b) => b.pid), text });
		yield { type: 'text-delta', text: JSON.stringify({ cases: wanted }) };
	};
	const second = await events('cases', { replace: true, concurrency: 1 });
	const end2 = second.parsed['run.end'];
	const state2 = await api('artifacts.load');
	const missingRetryInFull = calls.filter((c) => c.text.includes('上一轮只返回了部分结果'));
	const requestedAll = new Set(calls.flatMap((c) => c.pids));
	check('P0-1 完整返回路径不触发缺项重试', missingRetryInFull.length === 0 && requestedAll.size === 7, JSON.stringify({ calls: calls.map((c) => c.pids), retries: missingRetryInFull.length }));
	check('P0-1 完整返回每条期望变体恰有一条用例', state2.cases.items.length === 8 && new Set(state2.cases.items.map((c) => `${c.point_id}::${c.case_role}`)).size === 8, JSON.stringify(state2.cases.items.map((c) => [c.point_id, c.case_role])));
	check('P0-1 完整批次无缺失/拒绝且非部分', (end2.failed_variants || []).length === 0 && end2.partial === false && end2.gap_flag === false, JSON.stringify({ failed: end2.failed_variants, partial: end2.partial, gap: end2.gap_flag }));
	console.log(JSON.stringify({ passed: results.length, failed: 0, root }));
} finally {
	await new Promise((resolve) => host ? host.close(resolve) : resolve());
	for (const dispose of cleanup) await Promise.resolve(dispose()).catch(() => {});
	await fs.rm(root, { recursive: true, force: true });
}
