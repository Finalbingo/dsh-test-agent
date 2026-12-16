/**
 * B2.5 专项测试：错误覆盖与错误冻结拦截（1.1～1.4）。
 * 覆盖：
 * - 1.1 成对冻结反例与正例（挑战生成、审批、签收、导出、冻结）
 * - 1.2 全部 7 类覆盖反例与分母保护
 * - 1.3 时刻/比例冒号拆分、条件否定绑定、多条款漏抽自动识别 partial + 从原始文本开始的真实 E2E
 * - 1.4 boundary_input 严格限定 test_input + 10 类系统变异测试
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { apply } from '../index.js';
import { deriveObligationsFromContract, evaluateEvidenceExtractionState } from '../obligations.js';
import { outlineCoverage } from '../test-design.js';
import { auditCaseNumerics, targetsSemanticallyEquivalent } from '../numeric-audit.js';
import { auditMutationSensitivity } from '../mutation-audit.js';
import { evaluateCaseQuality } from '../case-quality.js';
import { caseContentDigest as caseDigest } from '../quality-gate.js';
import { digestOf } from '../artifacts.js';
import { enterScope } from '../scope.js';

// =========================================================================
// 1. 纯函数级验证：1.2 7 类覆盖反例 + 1.3 冒号/否定/漏抽 + 1.4 边界与 10 类变异
// =========================================================================
async function testPureB25() {
	enterScope({ project: 'P-B25', module: 'M-main', config: {} });

	// --- 1.2 全部 7 类覆盖反例 ---
	{
		const outline = {
			digest: 'ol-b25',
			items: [
				{ scenario_id: 'SC-1', required: true, expected_items: [] },
				{ scenario_id: 'SC-2', required: true, expected_items: [{ id: 'E-2', obligation_id: 'OB-2', object: '状态灯', target: '已激活', kind: 'ui_immediate' }] },
				{ scenario_id: 'SC-3', required: true, expected_items: [{ id: 'E-3', obligation_id: 'OB-3', object: '响应', target: '≤5s内响应', kind: 'ui_feedback', delay_s: 5 }] },
				{ scenario_id: 'SC-4', required: true, expected_items: [
					{ id: 'E-4A', obligation_id: 'OB-4A', object: '图标', target: '高亮', kind: 'ui_immediate' },
					{ id: 'E-4B', obligation_id: 'OB-4B', object: '图标', target: '闪烁', kind: 'ui_immediate' }
				] },
				{ scenario_id: 'SC-5', required: true, expected_items: [
					{ id: 'E-5A', obligation_id: 'OB-5A', object: 'A', target: '显示', kind: 'ui_immediate' },
					{ id: 'E-5B', obligation_id: 'OB-5B', object: 'B', target: '显示', kind: 'ui_immediate' }
				] },
				{ scenario_id: 'SC-6', required: true, expected_items: [{ id: 'E-6', obligation_id: 'OB-6', object: '通道', target: '开启', derived_from_text: true, kind: 'ui_immediate' }] },
				{ scenario_id: 'SC-7', required: true, expected_items: [
					{ id: 'E-7A', obligation_id: 'OB-7A', object: '主路径', target: '成功', kind: 'ui_immediate', variant_id: 'v1' },
					{ id: 'E-7B', obligation_id: 'OB-7B', object: '专属路径', target: '生效', kind: 'ui_immediate', variant_id: 'v2' }
				] }
			]
		};
		const pts = [
			{ point_id: 'T-1', scenario_refs: ['SC-1'], review_status: 'approved', expected_items: [] },
			{ point_id: 'T-2', scenario_refs: ['SC-2'], review_status: 'approved', expected_items: outline.items[1].expected_items },
			{ point_id: 'T-3', scenario_refs: ['SC-3'], review_status: 'approved', expected_items: outline.items[2].expected_items },
			{ point_id: 'T-4', scenario_refs: ['SC-4'], review_status: 'approved', expected_items: outline.items[3].expected_items },
			// SC-5 测试点故意遗漏 E-5B（下游删项不能缩小分母！）
			{ point_id: 'T-5', scenario_refs: ['SC-5'], review_status: 'approved', expected_items: [outline.items[4].expected_items[0]] },
			{ point_id: 'T-6', scenario_refs: ['SC-6'], review_status: 'approved', expected_items: outline.items[5].expected_items },
			{ point_id: 'T-7', scenario_refs: ['SC-7'], review_status: 'approved', expected_items: outline.items[6].expected_items }
		];
		const ptsDoc = { source_outline_digest: 'ol-b25', items: pts };
		const ptsDigest = digestOf(pts);
		const casesDoc = {
			source_points_digest: ptsDigest,
			items: [
				{ case_id: 'C-1', point_id: 'T-1', review_status: 'approved', expected_items: [] },
				// 引用正确但目标相反（已激活 → 未激活）
				{ case_id: 'C-2', point_id: 'T-2', review_status: 'approved', expected_items: [{ assertion_ref: 'E-2', object: '状态灯', target: '未激活', kind: 'ui_immediate' }] },
				// ≤5s 写成 ≥5s
				{ case_id: 'C-3', point_id: 'T-3', review_status: 'approved', expected_items: [{ assertion_ref: 'E-3', object: '响应', target: '≥5s内响应', kind: 'ui_feedback' }] },
				// 仅一条无引用判据，企图抵扣 2/2
				{ case_id: 'C-4', point_id: 'T-4', review_status: 'approved', expected_items: [{ object: '图标', target: '高亮', kind: 'ui_immediate' }] },
				{ case_id: 'C-5', point_id: 'T-5', review_status: 'approved', expected_items: [{ assertion_ref: 'E-5A', object: 'A', target: '显示', kind: 'ui_immediate' }] },
				// 纯文本推导目标「开启」，用例写「禁止开启」
				{ case_id: 'C-6', point_id: 'T-6', review_status: 'approved', expected_items: [{ assertion_ref: 'E-6', object: '通道', target: '禁止开启', kind: 'ui_immediate' }], expected: '禁止开启' },
				// 多变体：v1 批准，v2 未批准
				{ case_id: 'C-7A', point_id: 'T-7', case_role: 'v1', review_status: 'approved', expected_items: [{ assertion_ref: 'E-7A', object: '主路径', target: '成功', kind: 'ui_immediate' }] },
				{ case_id: 'C-7B', point_id: 'T-7', case_role: 'v2', review_status: 'candidate', expected_items: [{ assertion_ref: 'E-7B', object: '专属路径', target: '生效', kind: 'ui_immediate' }] }
			]
		};
		const cov = outlineCoverage(outline, ptsDoc, casesDoc);
		assert.equal(cov[0].state, 'unassessed', '反例1: 空清单保持 unassessed');
		assert.equal(cov[1].state, 'partial', '反例2: 引用对但目标相反不得计入');
		assert.equal(cov[1].assertions_covered, 0);
		assert.equal(cov[2].state, 'partial', '反例3: ≤5s vs ≥5s 比较符冲突不得计入');
		assert.equal(cov[2].assertions_covered, 0);
		assert.equal(cov[3].state, 'partial', '反例4: 单条无引用判据不可抵扣 2/2');
		assert.equal(cov[3].assertions_covered, 1);
		assert.equal(cov[4].assertions_required, 2, '反例5: 下游删项分母仍为 2');
		assert.equal(cov[4].assertions_covered, 1);
		assert.deepEqual(cov[4].missing_obligations, ['OB-5B'], '反例5: 明确列出缺失的义务 OB-5B');
		assert.equal(cov[5].state, 'partial', '反例6: 禁止字符串包含放行（开启 vs 禁止开启）');
		assert.equal(cov[5].assertions_covered, 0);
		assert.equal(cov[6].state, 'partial', '反例7: 专属变体未批准不可抵扣');
		assert.equal(cov[6].assertions_covered, 1);
	}

	// --- 1.3 原子义务时刻/比例冒号拆分、条件否定绑定与无显式标记漏抽 ---
	{
		const cTime = {
			contract_id: 'RC-TIME', feature_id: 'FT-T', title: '定时模式切换',
			condition: '自动模式', trigger: '到达设定时间',
			expected: '06:30切换为白天模式；18:30切换为黑夜模式',
			fact_refs: ['F-1'], status: 'approved'
		};
		const obsTime = deriveObligationsFromContract(cTime, { facts: [{ fact_id: 'F-1', evidence_refs: ['E-1'] }] });
		assert.equal(obsTime.length, 2);
		assert.ok(!obsTime.some((o) => o.object === '06' || o.object === '18'), '1.3 时刻冒号绝不能把 06/18 拆成观察对象');
		assert.ok(obsTime.some((o) => o.target.includes('06:30')), '1.3 时刻完整保留');

		const cCondNeg = {
			contract_id: 'RC-NEG', feature_id: 'FT-T', title: '发送重传控制',
			condition: '已触发请求', trigger: '通信发送',
			expected: '失败时不得重复发送',
			fact_refs: ['F-1'], status: 'approved'
		};
		const obsNeg = deriveObligationsFromContract(cCondNeg, { facts: [{ fact_id: 'F-1', evidence_refs: ['E-1'] }] });
		assert.equal(obsNeg.length, 1, '1.3 「失败时不得重复发送」不得拆成孤立条件和否定');
		assert.equal(obsNeg[0].polarity, 'negative');
		assert.ok(obsNeg[0].target.includes('失败时'), '1.3 条件与禁止结果保持绑定');

		const evPartial = [{ id: 'E-MULTI', kind: 'text', text: '提交成功后显示结果；失败时保留原值；禁止重复发送' }];
		const factsPartial = [{ fact_id: 'F-ONLY1', evidence_refs: ['E-MULTI'], statement: '提交成功后显示结果' }];
		const stMap = evaluateEvidenceExtractionState(evPartial, factsPartial);
		assert.equal(stMap.get('E-MULTI').status, 'partial', '1.3 无显式 partial 标记时漏抽否定条款仍须识别为 partial');
	}

	// --- 1.4 boundary_input 漏洞修复 + 10 类系统变异测试 ---
	{
		const pt = { point_id: 'T-NUM', requirement: '亮度设置', condition: '已开启', action: '调节', expected: '范围 0%-100%', source: { quote: '范围 0%-100%' } };
		const badExpectedWithRole = {
			case_id: 'C-BAD', point_id: 'T-NUM',
			expected_items: [{ id: 'e1', object: '界面提示', target: '3秒内显示错误码999', kind: 'ui_immediate', numeric_role: 'boundary_input', boundary_basis: '伪造依据' }]
		};
		assert.equal(auditCaseNumerics(badExpectedWithRole, pt).findings.length, 1, '1.4 ui_immediate 预期不得借 boundary_input 放行虚构数值');
		const okInput = {
			case_id: 'C-OK', point_id: 'T-NUM',
			expected_items: [{ id: 'e1', object: '输入亮度', target: '输入边界值 101%', kind: 'test_input', numeric_role: 'boundary_input', boundary_basis: '超过上限100%' }]
		};
		assert.equal(auditCaseNumerics(okInput, pt).findings.length, 0, '1.4 合法 test_input 边界输入应放行');

		// 10 类系统变异测试
		const basePt = {
			point_id: 'T-MUT', requirement: '开关与计时', condition: '已上电', action: '点击开关',
			expected: '状态灯：已开启；响应：≤5s内亮起',
			source: { evidence_id: 'E-0001', quote: '已开启，≤5s内亮起', version: 'v1' },
			expected_items: [
				{ id: 'A-1', obligation_id: 'OB-M1', object: '状态灯', target: '已开启', kind: 'ui_immediate', polarity: 'positive' },
				{ id: 'A-2', obligation_id: 'OB-M2', object: '响应', target: '≤5s内亮起', kind: 'ui_feedback', delay_s: 5, since: '点击开关' }
			]
		};
		const validCase = {
			case_id: 'C-MUT', point_id: 'T-MUT', structured: true, review_status: 'approved',
			basis: '依据 E-0001',
			step_items: [
				{ id: 's1', role: 'action', text: '在主页面点击【开关】' },
				{ id: 's2', role: 'observe', text: '在主页面观察【状态灯】' },
				{ id: 's3', role: 'observe', text: '在主页面观察【响应】' }
			],
			steps: ['S01. 在主页面点击【开关】', 'S02. 在主页面观察【状态灯】', 'S03. 在主页面观察【响应】'],
			expected: 'S02-1. 状态灯：已开启\nS03-1. 响应：≤5s内亮起',
			expected_items: [
				{ id: 'e1', assertion_ref: 'A-1', object: '状态灯', target: '已开启', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' },
				{ id: 'e2', assertion_ref: 'A-2', object: '响应', target: '≤5s内亮起', kind: 'ui_feedback', delay_s: 5, since: '点击开关', trigger_step_id: 's1', step_id: 's3', evidence_ref: 'E-0001' }
			],
			restore_items: [{ id: 'r1', text: '关闭开关', baseline: '关闭', read_back: '确认关闭' }]
		};
		const basePtsMap = new Map([['T-MUT', { ...basePt, review_status: 'approved' }]]);
		const baseReviews = { items: [{ case_id: validCase.case_id, case_digest: caseDigest(validCase), conclusion: '通过', reviewer: 'qa-base', basis: '依据 E-0001' }] };
		const mutOutline = { digest: 'ol-mut', items: [{ scenario_id: 'SC-MUT', required: true, expected_items: basePt.expected_items }] };
		const mutPtsList = [{ ...basePt, scenario_refs: ['SC-MUT'], review_status: 'approved' }];
		const baseQuality = evaluateCaseQuality([validCase], { points: mutPtsList, pointById: basePtsMap, factIds: new Set(), reviews: baseReviews });
		const baseCov = outlineCoverage(mutOutline, { source_outline_digest: 'ol-mut', items: mutPtsList }, { source_points_digest: digestOf(mutPtsList), items: [validCase] }, [], { quality: baseQuality });
		assert.equal(baseQuality.results[0].hardDefects.length, 0, `变异基线正例必须零误拦: ${JSON.stringify(baseQuality.results[0].hardDefects)}`);
		assert.equal(baseQuality.results[0].approvalEligible, true, '变异基线正例必须具备有效审批资格');
		assert.equal(baseCov[0].state, 'covered', '变异基线正例必须为 covered');

		// 空变异对照组：完全不修改内容，必须 100% 通过（0 误拦）
		const noopCase = structuredClone(validCase);
		const noopQ = evaluateCaseQuality([noopCase], { points: mutPtsList, pointById: basePtsMap, factIds: new Set(), reviews: baseReviews });
		const noopCov = outlineCoverage(mutOutline, { source_outline_digest: 'ol-mut', items: mutPtsList }, { source_points_digest: digestOf(mutPtsList), items: [noopCase] }, [], { quality: noopQ });
		assert.equal(noopQ.results[0].hardDefects.length, 0, '空变异对照组不得报错');
		assert.equal(noopQ.results[0].approvalEligible, true, '空变异对照组必须保持审批合格');
		assert.equal(noopCov[0].state, 'covered', '空变异对照组必须保持 covered');

		const mutations = [
			{ name: '1.反向目标', expectedCode: 'ASSERTION_TARGET_CONFLICT', mutate: (c) => { c.expected_items[0].target = '未开启'; } },
			{ name: '2.比较符篡改', expectedCode: 'NUMBER_UNSUPPORTED', mutate: (c) => { c.expected_items[1].target = '≥5s内亮起'; } },
			{ name: '3.否定极性翻转', expectedCode: 'ASSERTION_TARGET_CONFLICT', mutate: (c) => { c.expected_items[0].target = '禁止已开启'; } },
			{ name: '4.缺判据', expectedState: 'partial', mutate: (c) => { c.expected_items = [c.expected_items[0]]; } },
			{ name: '5.错引用', expectedState: 'uncovered', mutate: (c) => { c.expected_items[0].assertion_ref = 'A-999'; } },
			{ name: '6.时限起点篡改', expectedCode: 'NUMBER_UNSUPPORTED', mutate: (c) => { c.expected_items[1].since = '系统休眠'; } },
			{ name: '7.单位错换', expectedCode: 'NUMBER_UNSUPPORTED', mutate: (c) => { c.expected_items[1].target = '≤5ms内亮起'; } },
			{ name: '8.自填帧数', expectedCode: 'NUMBER_UNSUPPORTED', mutate: (c) => { c.expected_items[0].frames = 3; } },
			{ name: '9.分支锚点前移', expectedCode: 'NO_OBSERVATION_STEP', mutate: (c) => { c.expected_items[0].step_id = 's1'; } },
			{ name: '10.依赖过期(测试点删除)', expectedState: 'uncovered', dropPoint: true, mutate: () => {} }
		];
		let caught = 0;
		for (const m of mutations) {
			const mc = structuredClone(validCase);
			m.mutate(mc);
			const ptMap = m.dropPoint ? new Map() : basePtsMap;
			const ptsForRun = m.dropPoint ? [] : mutPtsList;
			// 为内容变异签发匹配新摘要的回执，防止仅因摘要变化导致“假检出”
			const mutReviews = m.dropPoint
				? baseReviews
				: { items: [{ case_id: mc.case_id, case_digest: caseDigest(mc), conclusion: '通过', reviewer: 'qa-mut', basis: '依据 E-0001' }] };
			const q = evaluateCaseQuality([mc], { points: ptsForRun, pointById: ptMap, factIds: new Set(), reviews: mutReviews });
			const cov = outlineCoverage(mutOutline, { source_outline_digest: 'ol-mut', items: mutPtsList }, { source_points_digest: digestOf(mutPtsList), items: [mc] }, [], { quality: q });
			const codes = new Set(q.results[0].hardDefects.map((d) => d.code));
			const matchedRule = m.expectedCode ? codes.has(m.expectedCode) : cov[0].state === m.expectedState || !q.results[0].approvalEligible;
			if (matchedRule) caught += 1;
		}
		assert.equal(caught, 10, `1.4 10 类系统变异必须全部精准命中目标规则（实测 ${caught}/10）`);
		// 同时核对自带等价变异审计
		assert.ok(auditMutationSensitivity([validCase]).summary);
	}
}

// =========================================================================
// 2. 1.1 成对冻结反例/正例 + 1.3 从原始文本开始的真 E2E 集成测试
// =========================================================================
async function testFrozenCounterexampleAndRealE2E() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-b25-e2e-'));
	const routes = new Map();
	let mode = 'good';
	const mockLlm = {
		listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
		listModels: () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
		async *stream(opts) {
			const prompt = (opts?.messages || []).map((m) => Array.isArray(m?.content) ? m.content.map((c) => c?.text || '').join('\n') : String(m?.content || '')).join('\n');
			let out = '{}';
			if (prompt.includes('归并成功能点')) {
				out = JSON.stringify({ features: [{ name: '开关控制', fact_refs: ['F-0001'] }] });
			} else if (prompt.includes('每条测试点生成一条用例')) {
				const ptMatch = /\[(T-\d+)\]/.exec(prompt);
				const pid = ptMatch ? ptMatch[1] : 'T-0001';
				const refMatch = /\[(OB-[a-f0-9]+|T-\d+-E\d+)\]/.exec(prompt);
				const aref = refMatch ? refMatch[1] : '';
				const targetVal = mode === 'bad' ? '关闭' : '开启';
				out = JSON.stringify({
					cases: [{
						point_id: pid, title: `主开关${targetVal}`, precondition: '已上电',
						steps: [{ key: 's1', role: 'action', text: '在设置页面点击【主开关】' }, { key: 's2', role: 'observe', text: '在设置页面观察【主开关】' }],
						expected_items: [{ key: 'e1', ...(aref ? { assertion_ref: aref } : {}), object: '主开关', target: targetVal, kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0001' }],
						restore_items: [{ key: 'r1', text: '复位主开关', baseline: '关闭', read_back: '在设置页面确认关闭' }],
						basis: '依据 E-0001'
					}]
				});
			} else if (prompt.includes('事实拆成独立')) {
				out = JSON.stringify({ contracts: [{ title: '主开关控制', condition: '已上电', trigger: '点击主开关', expected: '主开关：开启', fact_refs: ['F-0001'] }] });
			} else if (prompt.includes('E-0001')) {
				out = JSON.stringify({ facts: [{ type: 'feature', statement: '点击主开关后主开关开启', evidence_refs: ['E-0001'] }] });
			}
			yield { type: 'text-delta', text: out };
		}
	};
	const ctx = { get: (n) => (n === 'llm' ? mockLlm : undefined), effect: (fn) => fn(), webServer: { register: (r) => routes.set(r.path, r.handler) } };
	apply(ctx, { dataDir: root, legacyRoot: false });
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, 'http://127.0.0.1');
		const h = routes.get(url.pathname);
		if (!h) { res.statusCode = 404; res.end(); return; }
		h(req, res);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const baseUrl = `http://127.0.0.1:${server.address().port}`;
	const api = async (action, payload = {}) => (await fetch(`${baseUrl}/cts/api`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...payload }) })).json();
	const sse = async (ep, payload = {}) => (await fetch(`${baseUrl}${ep}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).text();

	try {
		// 从原始文本开始全流程（不预填 facts/features/contracts）
		const projId = 'P-B25E2E';
		const modId = 'M-main';
		const projDir = path.join(root, 'projects', projId);
		const artDir = path.join(root, 'artifacts', projId, modId);
		const evDir = path.join(root, 'evidence', projId);
		await fs.mkdir(projDir, { recursive: true });
		await fs.mkdir(artDir, { recursive: true });
		await fs.mkdir(evDir, { recursive: true });
		const figRel = `design/case-images/${'b'.repeat(64)}.png`;
		await fs.mkdir(path.join(projDir, 'design', 'case-images'), { recursive: true });
		await fs.writeFile(path.join(projDir, figRel), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
		const meta = { id: projId, name: 'B25真E2E', dir: projDir, modules: [{ id: modId, name: '主模块' }], config: { capabilities: [] } };
		await fs.writeFile(path.join(root, 'projects.json'), JSON.stringify([meta]));
		await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify(meta));
		const evItems = [{ id: 'E-0001', source: 'prd.docx', location: '1.1', text: '点击主开关后开启' }];
		await fs.writeFile(path.join(evDir, 'items.json'), JSON.stringify({ version: 1, items: evItems }));
		await fs.writeFile(path.join(evDir, 'index.json'), JSON.stringify({ version: 1, items: evItems }));

		// 1. 事实抽取（从原始证据自动抽取并持久化 extraction-state.json）
		const factLog = await sse('/cts/api/generate', { project: projId, module: modId, kind: 'facts', draft: false });
		const extState = JSON.parse(await fs.readFile(path.join(artDir, 'extraction-state.json'), 'utf8'));
		assert.equal(extState.items[0].status, 'completed', `1.3 持久化 extraction-state.json (tail=${factLog.slice(-400)})`);

		// 2. 功能点 + 合同批准 + ECSM 冻结 + 大纲保存批准 + 测试点生成批准
		await sse('/cts/api/generate', { project: projId, module: modId, kind: 'features', draft: false });
		const loadedF = await api('artifacts.load', { project: projId, module: modId });
		const fid = loadedF.state.features.items[0].feature_id;
		await api('contracts.save', {
			project: projId, module: modId, approve: true,
			patch: {
				feature_id: fid, fact_refs: ['F-0001'], title: '主开关控制', condition: '已上电',
				trigger: '点击主开关', expected: '主开关：开启',
				expected_items: [{ id: 'OB-B25', object: '主开关', target: '开启', kind: 'ui_immediate', quote: '点击主开关后开启' }]
			}
		});
		const frozen = await api('ecsm.freeze', { project: projId, module: modId });
		const olSave = await api('outline.save', { project: projId, module: modId, version: 0, model_digest: frozen.state.digest, scope: [fid], budget: 10 });
		await api('outline.approve', { project: projId, module: modId, version: olSave.state.version, model_digest: frozen.state.digest, reviewer: '评审人' });
		await sse('/cts/api/generate', { project: projId, module: modId, kind: 'points', draft: false, from_contracts: true });
		await api('artifact.approve', { project: projId, module: modId, kind: 'points', id: 'T-0001' });

		// 3. 反例挑战：目标「开启」被写成「关闭」→ 生成阶段即应被 ASSERTION_TARGET_CONFLICT 拦截！
		mode = 'bad';
		const badGen = await sse('/cts/api/generate', { project: projId, module: modId, kind: 'cases', draft: false, point_ids: ['T-0001'] });
		assert.match(badGen, /ASSERTION_TARGET_CONFLICT/, '1.1 反例在生成与回炉阶段即须被 ASSERTION_TARGET_CONFLICT 拦截');

		// 4. 再用历史错误工件直接挑战下游（审批、签收、导出、冻结）！
		const badCase = {
			case_id: 'C-0001', point_id: 'T-0001', feature_id: fid, title: '错误目标关闭', structured: true,
			precondition: '已上电',
			step_items: [
				{ id: 's1', role: 'action', text: '在设置页面点击【主开关】' },
				{ id: 's2', role: 'observe', text: '在设置页面观察【主开关】' }
			],
			steps: ['S01. 在设置页面点击【主开关】', 'S02. 在设置页面观察【主开关】'],
			expected_items: [{ id: 'e1', assertion_ref: 'OB-B25', object: '主开关', target: '关闭', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }],
			expected: 'S02-1. 主开关：关闭',
			restore_items: [{ id: 'r1', text: '复位', baseline: '关闭', read_back: '确认关闭' }],
			image_refs: [
				{ file: figRel, role: '操作定位', name: '主开关', step: 1, step_id: 's1' },
				{ file: figRel, role: '界面参考', name: '主开关', step: 2, step_id: 's2' },
				{ file: figRel, role: '预期界面参考', name: '主开关', step: 2, step_id: 's2', expected_id: 'e1' }
			],
			basis: '依据 E-0001', review_status: 'candidate'
		};
		const ptsDisk = JSON.parse(await fs.readFile(path.join(artDir, 'points.json'), 'utf8'));
		await fs.writeFile(path.join(artDir, 'cases.json'), JSON.stringify({
			version: 5, items: [badCase], source_points_digest: digestOf(ptsDisk.items), source_ecsm_digest: frozen.state.digest
		}));

		// 4a. human_signoff 审批必须失败且不留有效通过回执
		const signBad = await api('artifact.approve', { project: projId, module: modId, kind: 'cases', id: 'C-0001', human_signoff: true, reviewer: '王工' });
		assert.equal(signBad.ok, false, '1.1 错误目标用例审批必须失败');
		assert.match(signBad.error, /ASSERTION_TARGET_CONFLICT/, '1.1 明确报告 ASSERTION_TARGET_CONFLICT');
		// 4b. approved_execution 导出必须排除
		const expBad = await api('artifacts.export', { project: projId, module: modId, export_mode: 'approved_execution', include_all: true });
		assert.equal(expBad.state.count, 0, '1.1 approved_execution 必须排除错误目标用例');
		// 4c. outline.view 不得为 covered，且 package.freeze 必须失败
		const olViewBad = await api('outline.view', { project: projId, module: modId });
		assert.notEqual(olViewBad.state.rows[0].state, 'covered');
		const frzBad = await api('package.freeze', { project: projId, module: modId });
		assert.equal(frzBad.ok, false, '1.1 错误目标用例必须阻断冻结');

		// 5. 成对正例：改为正确目标「开启」→ 全部通过并成功冻结！
		mode = 'good';
		await sse('/cts/api/generate', { project: projId, module: modId, kind: 'cases', draft: false, replace: true, point_ids: ['T-0001'] });
		const casesGood = JSON.parse(await fs.readFile(path.join(artDir, 'cases.json'), 'utf8'));
		casesGood.items[0].image_refs = [
			{ file: figRel, role: '操作定位', name: '主开关', step: 1, step_id: casesGood.items[0].step_items[0].id },
			{ file: figRel, role: '界面参考', name: '主开关', step: 2, step_id: casesGood.items[0].step_items[1].id },
			{ file: figRel, role: '预期界面参考', name: '主开关', step: 2, step_id: casesGood.items[0].step_items[1].id, expected_id: casesGood.items[0].expected_items[0].id }
		];
		await fs.writeFile(path.join(artDir, 'cases.json'), JSON.stringify(casesGood));
		const signGood = await api('artifact.approve', { project: projId, module: modId, kind: 'cases', id: casesGood.items[0].case_id, human_signoff: true, reviewer: '王工' });
		assert.equal(signGood.ok, true, '1.1 正例人工签收必须通过');
		const olViewGood = await api('outline.view', { project: projId, module: modId });
		assert.equal(olViewGood.state.rows[0].state, 'covered', '1.1 正例覆盖状态应为 covered');
		const expGood = await api('artifacts.export', { project: projId, module: modId, export_mode: 'approved_execution' });
		assert.equal(expGood.state.count, 1, '1.1 正例应进入正式执行清单');
		const frzGood = await api('package.freeze', { project: projId, module: modId, note: 'B2.5成对正例冻结' });
		assert.equal(frzGood.ok, true, `1.1 正例必须成功冻结（实际: ${frzGood.error || ''}）`);
	} finally {
		server.closeAllConnections?.();
		server.close();
		await fs.rm(root, { recursive: true, force: true });
	}
}

await testPureB25();
await testFrozenCounterexampleAndRealE2E();
console.log('test-b2.5-gates: ALL PASSED (1.1 Paired Freeze + 1.2 7-Counterexamples + 1.3 Obligations + 1.4 10-Mutations)');
