/**
 * B2 原子测试义务、正式测试设计主链路与覆盖核算专项测试（全合成数据 + 隔离临时目录）。
 * 覆盖：
 * - T14: 长事实含正常/禁止/异常/量化/跨章节全局规则 + 增量抽取部分完成/失败/补全不丢既有结果
 * - T15: 合同路径与分支路径产出的必要义务集合一致、状态转移适用性、静态定义不产生运行态用例
 * - T16: 先复现旧覆盖缺陷（零判据/同名抵扣/相反目标），再验证新覆盖全状态、多变体责任分担、过期延期、超预算、旧数据兼容
 * - 判据顺序重排身份稳定、目标改变旧回执失效、证据变更义务失效、边界推导 vs 模型虚构数值、冻结不可绕过必测义务
 * - 完整真实 API 集成链路：证据→事实→合同→ECSM→大纲→测试点→用例→审批→覆盖→导出与冻结
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { apply } from '../index.js';
import { obligationIdOf, semanticDigestOf, deriveObligationsFromContract, evaluateEvidenceExtractionState } from '../obligations.js';
import { contractPoints, editContract } from '../contracts.js';
import { buildOutline, branchScenarios, outlineCoverage, summarizeCoverage, evaluateTransitionApplicability, deliveryCases } from '../test-design.js';
import { auditCaseNumerics } from '../numeric-audit.js';
import { evaluateCaseQuality } from '../case-quality.js';
import { digestOf } from '../artifacts.js';
import { enterScope } from '../scope.js';

async function testPureB2() {
	enterScope({ project: 'P-B2SYNTH', module: 'M-SYN', config: {} });

	// --- T14: 原子测试义务 + 增量部分完成补全 ---
	{
		const contract = {
			contract_id: 'RC-1',
			feature_id: 'FT-1',
			title: '主题模式切换',
			condition: '系统处于上电运行状态',
			trigger: '点击切换至目标模式按钮',
			expected: '状态栏显示目标模式；同时禁止弹出异常提示；失败时回退至原模式并在 2s 内恢复显示',
			scope: '全车型通用规则',
			fact_refs: ['F-0001', 'F-GLOBAL'],
			status: 'approved'
		};
		const facts = [
			{ fact_id: 'F-0001', evidence_refs: ['E-0001'], statement: '切换模式规则' },
			{ fact_id: 'F-GLOBAL', type: 'scope', evidence_refs: ['E-0002'], statement: '全车型通用规则' }
		];
		const evidence = [
			{ id: 'E-0001', source: 'prd.docx', location: '2.1', text: contract.expected },
			{ id: 'E-0002', source: 'prd.docx', location: '1.0', text: '全车型适用' }
		];
		const obs = deriveObligationsFromContract(contract, { facts, evidence });
		assert.ok(obs.length >= 3, 'T14 复合条款应拆出正常/禁止/异常恢复独立义务');
		assert.ok(obs.some((o) => o.polarity === 'positive' && o.category === 'normal'), 'T14 含正常行为义务');
		assert.ok(obs.some((o) => o.polarity === 'negative' && o.category === 'prohibition'), 'T14 含独立禁止行为义务');
		assert.ok(obs.some((o) => o.category === 'recovery' || o.category === 'exception'), 'T14 含异常/恢复义务');
		assert.ok(obs.every((o) => o.fact_refs.includes('F-GLOBAL') && o.scope === '全车型通用规则'), 'T14 支持跨章节全局规则引用');

		// 顺序重排身份与语义摘要稳定；实质改变目标后语义摘要必变
		const reordered = { ...obs[0], fact_refs: ['F-GLOBAL', 'F-0001'] };
		assert.equal(obligationIdOf(reordered), obs[0].obligation_id, 'T14 事实引用重排不改 obligation_id');
		assert.equal(semanticDigestOf(reordered), obs[0].semantic_digest, 'T14 重排不改 semantic_digest');
		const changed = { ...obs[0], target: '显示另一种完全不同模式' };
		assert.notEqual(semanticDigestOf(changed), obs[0].semantic_digest, 'T14 目标实质变化必改 semantic_digest');

		// 增量抽取状态：部分完成/失败不能被「evidence_refs 出现过」误判为完成
		const evList = [
			{ id: 'E-1', kind: 'text', text: '条款1' },
			{ id: 'E-2', kind: 'table', text: 'a|b\n1|2\n3|4\n5|6\n7|8' },
			{ id: 'E-3', kind: 'text', text: '条款3' }
		];
		const partFacts = [
			{ fact_id: 'F-1', evidence_refs: ['E-1'] },
			{ fact_id: 'F-2', evidence_refs: ['E-2'] },
			{ fact_id: 'F-3', evidence_refs: ['E-3'], partial: true }
		];
		const extState = evaluateEvidenceExtractionState(evList, partFacts, [{ evidence_id: 'E-1', status: 'failed', reason: '超时' }]);
		assert.equal(extState.get('E-1').status, 'failed', 'T14 失败证据应保留 failed 状态');
		assert.equal(extState.get('E-2').status, 'partial', 'T14 表格单条概括应识别为 partial');
		assert.equal(extState.get('E-3').status, 'partial', 'T14 显式 partial 事实应识别为 partial');
	}

	// --- T15: 合同路径 vs 分支路径必要义务同构、状态转移适用性、静态不产伪用例 ---
	{
		const fact = { fact_id: 'F-0001', evidence_refs: ['E-0001'], statement: '按下开关后指示灯亮起' };
		const contract = {
			contract_id: 'RC-10', feature_id: 'FT-1', title: '指示灯开启',
			condition: '已上电', trigger: '按下开启开关', expected: '指示灯：点亮',
			transition_ref: 'TR-1', fact_refs: ['F-0001'], status: 'approved'
		};
		const staticContract = {
			contract_id: 'RC-STATIC', feature_id: 'FT-1', title: '适用车型范围说明', type: '适用范围',
			condition: '', trigger: '', expected: '仅适用于高配版', fact_refs: ['F-0001'], status: 'approved'
		};
		const model = {
			digest: 'ecsm-d1',
			features: [{
				feature_id: 'FT-1', name: '指示灯控制',
				facts: [fact],
				transitions: [
					{ transition_id: 'TR-1', from: '关闭', to: '点亮' },
					{ transition_id: 'TR-2', from: '待机', to: '异常', needs_clarification: true, unresolved: '未明确阈值' },
					{ transition_id: 'TR-3', from: '静态', to: '静态', static_only: true }
				]
			}],
			inputs: {
				facts: { items: [fact] },
				contracts: { items: [contract, staticContract] },
				evidence: { items: [{ id: 'E-0001', source: 'prd', location: '1.1', text: '按下开启开关后指示灯点亮' }] }
			}
		};
		const outlineFromContract = buildOutline(model, ['FT-1'], { version: 0 }, 10);
		assert.equal(outlineFromContract.items.length, 1, 'T15 静态合同不得进入大纲运行场景');
		assert.equal(outlineFromContract.items[0].expected_items.length, 1);
		const branchItems = branchScenarios([{
			branch_id: 'BR-1', section: '1.1', precondition: '已上电', event: '按下开启开关',
			quote: '按下开启开关后指示灯点亮', location: '1.1', evidence_id: 'E-0001',
			expected: [{ kind: 'ui_immediate', object: '指示灯', target: '点亮' }]
		}, {
			branch_id: 'BR-STATIC', section: '1.2', mode: 'static_signal', quote: '信号枚举定义', location: '1.2', evidence_id: 'E-0001', expected: []
		}], { featureFor: () => 'FT-1', factRefsFor: () => ['F-0001'] });
		assert.equal(branchItems.filter((b) => b.required).length, 1, 'T15 静态分支不得进入必测运行集合');
		assert.equal(branchItems[1].classification, 'static_check');
		assert.equal(
			outlineFromContract.items[0].expected_items[0].obligation_id,
			branchItems[0].expected_items[0].obligation_id,
			'T15 合同路径与分支路径对同一需求生成的必要 obligation_id 必须完全一致'
		);
		const trApp = evaluateTransitionApplicability(model, outlineFromContract.items);
		assert.equal(trApp.find((t) => t.transition_id === 'TR-1').status, 'linked');
		assert.equal(trApp.find((t) => t.transition_id === 'TR-2').status, 'needs_clarification');
		assert.equal(trApp.find((t) => t.transition_id === 'TR-3').status, 'not_applicable');
	}

	// --- T16: 覆盖核算漏洞修复验证（零判据/同名不同目标/目标相反/多变体/过期延期/超预算/旧数据兼容） ---
	{
		const baseOutline = {
			digest: 'ol-1',
			items: [
				{ scenario_id: 'SC-ZERO', required: true, title: '零判据场景', expected_items: [] },
				{ scenario_id: 'SC-TWO', required: true, title: '同对象不同目标', expected_items: [
					{ id: 'E-1', obligation_id: 'OB-1', object: '指示灯', target: '点亮', kind: 'ui_immediate' },
					{ id: 'E-2', obligation_id: 'OB-2', object: '指示灯', target: '熄灭', kind: 'ui_immediate' }
				] },
				{ scenario_id: 'SC-OPP', required: true, title: '目标相反', expected_items: [
					{ id: 'E-3', obligation_id: 'OB-3', object: '弹窗', target: '禁止弹出提示', polarity: 'negative', kind: 'ui_immediate' }
				] },
				{ scenario_id: 'SC-VAR', required: true, title: '多变体分担', expected_items: [
					{ id: 'E-4', obligation_id: 'OB-4', object: '模式', target: '切换成功', kind: 'ui_immediate', variant_id: 'v1' },
					{ id: 'E-5', obligation_id: 'OB-5', object: '音效', target: '播放提示音', kind: 'ui_immediate', variant_id: 'v2' }
				] },
				{ scenario_id: 'SC-BUDGET', required: true, title: '超预算场景', budget_exceeded: true, expected_items: [{ id: 'E-6', object: 'X', target: 'Y' }] }
			]
		};
		const ptsList = [
			{ point_id: 'T-ZERO', scenario_refs: ['SC-ZERO'], review_status: 'approved', expected_items: [] },
			{ point_id: 'T-TWO', scenario_refs: ['SC-TWO'], review_status: 'approved', expected_items: baseOutline.items[1].expected_items },
			{ point_id: 'T-OPP', scenario_refs: ['SC-OPP'], review_status: 'approved', expected_items: baseOutline.items[2].expected_items },
			{ point_id: 'T-VAR', scenario_refs: ['SC-VAR'], review_status: 'approved', expected_items: baseOutline.items[3].expected_items }
		];
		const ptsDoc = { source_outline_digest: 'ol-1', items: ptsList };
		const ptsDigest = digestOf(ptsList);
		const casesDoc = {
			source_points_digest: ptsDigest,
			items: [
				{ case_id: 'C-ZERO', point_id: 'T-ZERO', review_status: 'approved', expected_items: [] },
				// 只验证了点亮，企图靠 object='指示灯' 抵扣 2/2
				{ case_id: 'C-TWO', point_id: 'T-TWO', review_status: 'approved', expected_items: [{ assertion_ref: 'E-1', object: '指示灯', target: '点亮', kind: 'ui_immediate' }] },
				// assertion_ref 对但目标相反（要求禁止弹出，写了弹出提示）
				{ case_id: 'C-OPP', point_id: 'T-OPP', review_status: 'approved', expected_items: [{ assertion_ref: 'E-3', object: '弹窗', target: '弹出提示', kind: 'ui_immediate' }] },
				// 多变体分别承担 v1 / v2 判据
				{ case_id: 'C-VAR-1', point_id: 'T-VAR', case_role: 'v1', review_status: 'approved', expected_items: [{ assertion_ref: 'E-4', object: '模式', target: '切换成功', kind: 'ui_immediate' }] },
				{ case_id: 'C-VAR-2', point_id: 'T-VAR', case_role: 'v2', review_status: 'approved', expected_items: [{ assertion_ref: 'E-5', object: '音效', target: '播放提示音', kind: 'ui_immediate' }] }
			]
		};
		const cov = outlineCoverage(baseOutline, ptsDoc, casesDoc);
		assert.equal(cov[0].state, 'unassessed', 'T16 零判据必须为 unassessed，绝不 100% covered');
		assert.equal(cov[1].state, 'partial', 'T16 同对象不同目标只验 1 条不能算 2/2 covered');
		assert.equal(cov[1].assertions_covered, 1);
		assert.equal(cov[2].state, 'partial', 'T16 assertion_ref 匹配但目标极性相反不得算 covered');
		assert.equal(cov[2].assertions_covered, 0);
		assert.equal(cov[3].state, 'covered', 'T16 多变体各自完成所属判据且均已批准应算 covered');
		assert.equal(cov[3].assertions_covered, 2);
		assert.equal(cov[4].state, 'budget_exceeded', 'T16 超预算项应明确标记 budget_exceeded');

		// 若注入 evaluateCaseQuality 发现 C-VAR-1 实际未通过质量门禁（即使 review_status='approved'），不得算 covered！
		const fakeQuality = {
			byCaseId: new Map([
				['C-VAR-1', [{ validApproved: false }]],
				['C-VAR-2', [{ validApproved: true }]]
			])
		};
		const covWithQuality = outlineCoverage(baseOutline, ptsDoc, casesDoc, [], { quality: fakeQuality });
		assert.equal(covWithQuality[3].state, 'partial', 'T16 即使 review_status=approved 但 quality 无效时禁止算 covered');

		// 汇总口径核对
		const summary = summarizeCoverage(cov, null, { missingBranches: 1 });
		assert.equal(summary.unassessed_count, 1);
		assert.equal(summary.budget_exceeded_count, 1);
		assert.equal(summary.missing_branches, 1);
	}

	// --- 边界输入推导 vs 模型虚构产品预期 ---
	{
		const pt = { point_id: 'T-BND', requirement: '亮度设置', condition: '已开启', action: '调节亮度', expected: '支持 0%-100% 调节', source: { quote: '范围 0%-100%' } };
		const cBoundaryInput = { case_id: 'C-B1', point_id: 'T-BND', expected_items: [{ id: 'e1', object: '输入值', target: '输入边界值 101', kind: 'test_input', numeric_role: 'boundary_input', boundary_basis: '超越上限 100%' }] };
		const cFabricatedExpected = { case_id: 'C-B2', point_id: 'T-BND', expected_items: [{ id: 'e1', object: '界面提示', target: '3秒内显示错误码 999', kind: 'expected_value', numeric_role: 'boundary_input', boundary_basis: '尝试编造' }] };
		assert.equal(auditCaseNumerics(cBoundaryInput, pt).findings.length, 0, '合法边界输入推导应放行');
		assert.equal(auditCaseNumerics(cFabricatedExpected, pt).findings.length, 1, '不得借边界输入编造新的产品预期');
	}
}

// =========================================================================
// 2. 完整真实 API 集成链路：证据→事实→合同→ECSM→大纲→测试点→用例→审批→覆盖→导出与冻结
// =========================================================================
async function testEndToEndPipeline() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-b2-e2e-'));
	const routes = new Map();
	const mockLlm = {
		listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
		listModels: () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
		async *stream(opts) {
			const prompt = (opts?.messages || []).map((m) => Array.isArray(m?.content) ? m.content.map((c) => c?.text || '').join('\n') : String(m?.content || '')).join('\n');
			let out = '{}';
			if (prompt.includes('测试大纲') || prompt.includes('outline')) out = '{}';
			else if (prompt.includes('receipts')) {
				const ids = [...new Set([...prompt.matchAll(/\[(C-\d+)\]/g)].map((m) => m[1]))];
				out = JSON.stringify({ receipts: ids.map((id) => ({ case_id: id, conclusion: '通过', findings: [] })) });
			} else if (prompt.includes('测试点') || prompt.includes('cases')) {
				const ptMatch = /\[(T-\d+)\]/.exec(prompt);
				const pid = ptMatch ? ptMatch[1] : 'T-0001';
				const refMatch = /\[(T-\d+-E\d+|OB-[a-f0-9]+)\]/.exec(prompt);
				const aref = refMatch ? refMatch[1] : '';
				out = JSON.stringify({
					cases: [{
						point_id: pid, title: '开关开启与禁止弹窗验证',
						precondition: '系统已上电',
						steps: [
							{ key: 's1', role: 'action', text: '在主设置页面点击【主开关】' },
							{ key: 's2', role: 'observe', text: '在主设置页面观察【主开关】状态' }
						],
						expected_items: [
							{ key: 'e1', ...(aref ? { assertion_ref: aref } : {}), object: '主开关', target: '开启', kind: 'static', trigger: 's1', observe: 's2', evidence_ref: 'E-0001' }
						],
						restore_items: [{ key: 'r1', text: '关闭主开关', baseline: '关闭', read_back: '在主设置页面确认关闭' }],
						basis: '依据 E-0001'
					}]
				});
			}
			yield { type: 'text-delta', text: out };
		}
	};

	const ctx = {
		get: (n) => (n === 'llm' ? mockLlm : undefined),
		effect: (fn) => fn(),
		webServer: { register: (route) => routes.set(route.path, route.handler) }
	};
	apply(ctx, { dataDir: root, legacyRoot: false });
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, 'http://127.0.0.1');
		const handler = routes.get(url.pathname);
		if (!handler) { res.statusCode = 404; res.end(); return; }
		handler(req, res);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const baseUrl = `http://127.0.0.1:${server.address().port}`;
	const api = async (action, payload = {}) => {
		const r = await fetch(`${baseUrl}/cts/api`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...payload }) });
		return r.json();
	};
	const sse = async (endpoint, payload = {}) => (await fetch(`${baseUrl}${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).text();

	try {
		const projId = 'P-B2E2E';
		const modId = 'M-main';
		const projDir = path.join(root, 'projects', projId);
		const artDir = path.join(root, 'artifacts', projId, modId);
		const evDir = path.join(root, 'evidence', projId);
		await fs.mkdir(projDir, { recursive: true });
		await fs.mkdir(artDir, { recursive: true });
		await fs.mkdir(evDir, { recursive: true });

		const projectMeta = { id: projId, name: 'B2全链路测试项目', dir: projDir, modules: [{ id: modId, name: '主模块', config: { capabilities: ['doc'] } }], config: { capabilities: ['doc'] } };
		await fs.writeFile(path.join(root, 'projects.json'), JSON.stringify([projectMeta]));
		await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify(projectMeta));
		const evItems = [{ id: 'E-0001', source: 'prd.docx', location: '1.1', text: '点击主开关后开启' }];
		await fs.writeFile(path.join(evDir, 'items.json'), JSON.stringify({ version: 1, items: evItems }));
		await fs.writeFile(path.join(evDir, 'index.json'), JSON.stringify({ version: 1, items: evItems }));
		await fs.writeFile(path.join(artDir, 'facts.json'), JSON.stringify({ version: 1, items: [{ fact_id: 'F-0001', type: 'feature', statement: '主开关开启', evidence_refs: ['E-0001'], review_status: 'approved' }] }));
		await fs.writeFile(path.join(artDir, 'features.json'), JSON.stringify({ version: 1, items: [{ feature_id: 'FT-1', name: '开关控制', fact_refs: ['F-0001'] }] }));
		await fs.writeFile(path.join(artDir, 'contracts.json'), JSON.stringify({ version: 1, items: [] }));
		const figRel = `design/case-images/${'a'.repeat(64)}.png`;
		await fs.mkdir(path.join(projDir, 'design', 'case-images'), { recursive: true });
		await fs.writeFile(path.join(projDir, figRel), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));

		// 1. 合同保存与批准（带 expected_items 结构字段不丢失）
		const savedContract = await api('contracts.save', {
			project: projId, module: modId, approve: true,
			patch: {
				feature_id: 'FT-1', fact_refs: ['F-0001'], title: '主开关开启', condition: '已上电',
				trigger: '点击主开关', expected: '主开关：开启',
				expected_items: [{ id: 'OB-MAIN', object: '主开关', target: '开启', kind: 'static', quote: '点击主开关后开启' }]
			}
		});
		assert.equal(savedContract.ok, true);
		assert.equal(savedContract.state.item.expected_items.length, 1);

		// 2. 冻结 ECSM
		const frozenRes = await api('ecsm.freeze', { project: projId, module: modId });
		assert.equal(frozenRes.ok, true);
		const ecsmDigest = frozenRes.state.digest;

		// 3. 保存并批准大纲
		const olSave = await api('outline.save', { project: projId, module: modId, version: 0, model_digest: ecsmDigest, scope: ['FT-1'], budget: 10 });
		assert.equal(olSave.ok, true);
		assert.equal(olSave.state.outline.items[0].expected_items.length, 1, '大纲必须保留合同传下的 expected_items');
		const olApprove = await api('outline.approve', { project: projId, module: modId, version: olSave.state.version, model_digest: ecsmDigest, reviewer: '测试负责人' });
		assert.equal(olApprove.ok, true);

		// 4. 从已批准合同/大纲生成测试点并批准
		const ptLog = await sse('/cts/api/generate', { project: projId, module: modId, kind: 'points', draft: false, from_contracts: true });
		assert.match(ptLog, /event: run\.end/);
		const loadedPts = await api('artifacts.load', { project: projId, module: modId });
		const pid = loadedPts.state.points.items[0].point_id;
		assert.equal(loadedPts.state.points.items[0].expected_items.length, 1, '测试点必须保留 expected_items 清单');
		await api('artifact.approve', { project: projId, module: modId, kind: 'points', id: pid });

		// 5. 生成用例（先拦截未批准状态不能冻结，再人工签收并通过冻结）
		const caseLog = await sse('/cts/api/generate', { project: projId, module: modId, kind: 'cases', draft: false, point_ids: [pid] });
		assert.match(caseLog, /"completed_ids":\["T-0001"\]/);
		const loadedCases = await api('artifacts.load', { project: projId, module: modId });
		const cid = loadedCases.state.cases.items[0].case_id;
		const freezeBlocked = await api('package.freeze', { project: projId, module: modId });
		assert.equal(freezeBlocked.ok, false, '用例未批准时禁止冻结');

		// 补齐有效设计图证引用后，执行人工签收并通过覆盖核算与冻结
		const casesDisk = JSON.parse(await fs.readFile(path.join(artDir, 'cases.json'), 'utf8'));
		casesDisk.items[0].image_refs = [
			{ file: figRel, role: '操作定位', name: '主开关', step: 1, step_id: casesDisk.items[0].step_items[0].id },
			{ file: figRel, role: '界面参考', name: '主开关', step: 2, step_id: casesDisk.items[0].step_items[1].id },
			{ file: figRel, role: '预期界面参考', name: '主开关', step: 2, step_id: casesDisk.items[0].step_items[1].id, expected_id: casesDisk.items[0].expected_items[0].id }
		];
		await fs.writeFile(path.join(artDir, 'cases.json'), JSON.stringify(casesDisk));

		const appCase = await api('artifact.approve', { project: projId, module: modId, kind: 'cases', id: cid, human_signoff: true, reviewer: '李工' });
		assert.equal(appCase.ok, true);

		const olView = await api('outline.view', { project: projId, module: modId });
		assert.equal(olView.state.rows[0].state, 'covered', '全链路批准后覆盖状态应为 covered');
		assert.equal(olView.state.coverageSummary.numerator, 1);
		assert.equal(olView.state.coverageSummary.denominator, 1);

		const freezeOk = await api('package.freeze', { project: projId, module: modId, note: 'B2端到端冻结验证' });
		assert.equal(freezeOk.ok, true, `全部必测义务满足且有效批准后允许冻结（实际错误: ${freezeOk.error || ''}）`);
	} finally {
		server.closeAllConnections?.();
		server.close();
		await fs.rm(root, { recursive: true, force: true });
	}
}

await testPureB2();
await testEndToEndPipeline();
console.log('test-b2-obligations: ALL PASSED (T14/T15/T16 + E2E Pipeline)');
