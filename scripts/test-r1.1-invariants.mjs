/**
 * CTS-Agent R1.1 五大不变量、真实子进程崩溃恢复与有限自主挑战专项测试。
 * 严格使用独立正确答案（禁止调用生产渲染函数计算期望值），全部在 os.tmpdir() 运行。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { apply } from '../index.js';
import { save as saveArtifact, load as loadArtifact, archive as archiveArtifact, lint, digestOf } from '../artifacts.js';
import { auditCaseNumerics, computeEquivalenceDigest, targetsSemanticallyEquivalent } from '../numeric-audit.js';
import { auditStructuredDisplayDrift, renderAuthoritativeExpected } from '../case-structure.js';
import { parseXlsx } from '../parsers/xlsx.js';
import { withModule } from '../scope.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-r11-inv-'));

try {
	// =====================================================================
	// 1. R1.1-01：权威预期数据与实际交付一致性（含 4 格式独立正确答案比对）
	// =====================================================================
	console.log('=== [R1.1-01] 权威预期数据与 4 格式独立正确答案一致性 ===');
	{
		const pt = {
			point_id: 'T-01', requirement: '开关与指示灯', condition: '已上电', action: '点击开关',
			expected: '主开关：开启；指示灯：常亮',
			source: { evidence_id: 'E-0001', quote: '主开关：开启；指示灯：常亮', version: 'v1' },
			expected_items: [
				{ id: 'A-1', obligation_id: 'OB-1', object: '主开关', target: '开启', kind: 'ui_immediate' },
				{ id: 'A-2', obligation_id: 'OB-2', object: '指示灯', target: '常亮', kind: 'ui_immediate' }
			]
		};
		const ptMap = new Map([['T-01', pt]]);
		const validCase = {
			case_id: 'C-01', point_id: 'T-01', structured: true, basis: '依据 E-0001',
			step_items: [
				{ id: 's1', role: 'action', text: '在主页面点击【开关】' },
				{ id: 's2', role: 'observe', text: '在主页面观察【主开关】及指示灯' }
			],
			steps: ['S01. 在主页面点击【开关】', 'S02. 在主页面观察【主开关】及指示灯'],
			expected: 'S02-1. 主开关：开启\nS02-2. 指示灯：常亮',
			expected_items: [
				{ id: 'e1', assertion_ref: 'A-1', object: '主开关', target: '开启', text: '主开关：开启', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' },
				{ id: 'e2', assertion_ref: 'A-2', object: '指示灯', target: '常亮', text: '指示灯：常亮', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }
			],
			restore_items: [{ id: 'r1', text: '关闭开关', baseline: '关闭', read_back: '确认关闭' }],
			restore_steps: ['关闭开关']
		};
		assert.equal(lint([validCase], new Set(['T-01']), new Set(), ptMap).filter((e) => e.severity !== 'warning').length, 0);

		// 1) 仅修改 entry.text（独立复验核心反例）
		const badTextOnly = structuredClone(validCase);
		badTextOnly.expected_items[0].text = '主开关：关闭';
		assert.ok(lint([badTextOnly], new Set(['T-01']), new Set(), ptMap).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED_TEXT'), '仅改 entry.text 必须拦截');

		// 2) 同时修改 entry.text 与 expected
		const badTextAndExp = structuredClone(validCase);
		badTextAndExp.expected_items[0].text = '主开关：关闭';
		badTextAndExp.expected = 'S02-1. 主开关：关闭\nS02-2. 指示灯：常亮';
		assert.ok(lint([badTextAndExp], new Set(['T-01']), new Set(), ptMap).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED_TEXT'), '同改 entry.text 与 expected 必须拦截');

		// 3) 仅修改 expected
		const badExpOnly = structuredClone(validCase);
		badExpOnly.expected = 'S02-1. 主开关：关闭\nS02-2. 指示灯：常亮';
		assert.ok(lint([badExpOnly], new Set(['T-01']), new Set(), ptMap).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED'), '仅改 expected 必须拦截');

		// 4) 仅修改 target
		const badTargetOnly = structuredClone(validCase);
		badTargetOnly.expected_items[0].target = '关闭';
		assert.ok(lint([badTargetOnly], new Set(['T-01']), new Set(), ptMap).some((e) => e.code === 'ASSERTION_TARGET_CONFLICT'), '仅改 target 必须拦截');

		// 5) 多判据顺序交换
		const swapped = structuredClone(validCase);
		swapped.expected = 'S02-1. 指示灯：常亮\nS02-2. 主开关：开启';
		assert.ok(auditStructuredDisplayDrift(swapped).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED'), '多判据顺序交换必须拦截');

		// 6) 同对象多判据禁止重复消费同一行（自主挑战 #2）
		const sameObjCase = structuredClone(validCase);
		sameObjCase.expected_items = [
			{ id: 'e1', assertion_ref: 'A-1', object: '主开关', target: '开启', text: '主开关：开启', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2' },
			{ id: 'e2', assertion_ref: 'A-2', object: '主开关', target: '关闭', text: '主开关：关闭', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2' }
		];
		sameObjCase.expected = 'S02-1. 主开关：开启\nS02-2. 主开关：开启'; // 第2行偷写开启，若重复消费第1行会漏放
		assert.ok(auditStructuredDisplayDrift(sameObjCase).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED'), '同对象多判据第2行冲突必须被拦截');

		// 7) 严禁括号补充说明夹带相反状态或虚构时间绕过；合法补充说明使用独立 note 字段，缺失派生 expected 确定性渲染
		const parenOpposite = structuredClone(validCase);
		parenOpposite.expected_items[0].text = '主开关：开启（验收时必须保持关闭）';
		parenOpposite.expected = 'S02-1. 主开关：开启（验收时必须保持关闭）\nS02-2. 指示灯：常亮';
		assert.ok(auditStructuredDisplayDrift(parenOpposite).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED_TEXT'), '括号夹带相反状态必须拦截');

		const parenFakeTime = structuredClone(validCase);
		parenFakeTime.expected_items[0].text = '主开关：开启（等待9999秒后判定）';
		parenFakeTime.expected = 'S02-1. 主开关：开启（等待9999秒后判定）\nS02-2. 指示灯：常亮';
		assert.ok(auditStructuredDisplayDrift(parenFakeTime).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED_TEXT'), '括号夹带虚构时间必须拦截');

		const noteCase = structuredClone(validCase);
		noteCase.expected_items[0].note = '图标高亮';
		assert.equal(auditStructuredDisplayDrift(noteCase).length, 0, '独立 note 字段补充说明应放行');
		assert.equal(renderAuthoritativeExpected(noteCase), 'S02-1. 主开关：开启\nS02-2. 指示灯：常亮', '独立 note 字段不得污染正式权威预期');

		const missingDerived = structuredClone(validCase);
		delete missingDerived.expected;
		assert.equal(auditStructuredDisplayDrift(missingDerived).length, 0, '缺失派生展示字段时校验通过');
		const rendered = renderAuthoritativeExpected(missingDerived);
		assert.equal(rendered, 'S02-1. 主开关：开启\nS02-2. 指示灯：常亮', '同步骤多判据必须生成递增序号 S02-1 / S02-2');

		// 8) 历史非结构化样本兼容
		const legacy = { case_id: 'C-LEG', point_id: 'T-01', structured: false, expected: '主开关开启', steps: ['点击开关'] };
		assert.equal(auditStructuredDisplayDrift(legacy).length, 0, '历史非结构化样本安全兼容');
	}

	// =====================================================================
	// 2. R1.1-02：正式测试义务双向完整性（12 场景）
	// =====================================================================
	console.log('=== [R1.1-02] 正式测试义务双向完整性 ===');
	{
		const pt = {
			point_id: 'T-02', requirement: '锁车', expected: '主开关：开启',
			source: { evidence_id: 'E-0001', quote: '主开关：开启', version: 'v1' },
			expected_items: [
				{ id: 'A-1', obligation_id: 'OB-1', object: '主开关', target: '开启', kind: 'ui_immediate' },
				{ id: 'A-2', obligation_id: 'OB-2', object: '状态灯', target: '常亮', kind: 'ui_immediate' }
			]
		};
		const ptMap = new Map([['T-02', pt]]);
		const base = {
			case_id: 'C-02', point_id: 'T-02', structured: true, basis: '依据 E-0001',
			step_items: [{ id: 's1', role: 'action', text: '在主页面点击【开关】' }, { id: 's2', role: 'observe', text: '在主页面观察【主开关】' }, { id: 's3', role: 'observe', text: '在主页面观察【状态灯】' }],
			steps: ['S01. 在主页面点击【开关】', 'S02. 在主页面观察【主开关】', 'S03. 在主页面观察【状态灯】'],
			expected: 'S02-1. 主开关：开启\nS03-1. 状态灯：常亮',
			expected_items: [
				{ id: 'e1', assertion_ref: 'A-1', object: '主开关', target: '开启', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' },
				{ id: 'e2', assertion_ref: 'A-2', object: '状态灯', target: '常亮', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's3', evidence_ref: 'E-0001' }
			],
			restore_items: [{ id: 'r1', text: '复位' }]
		};

		// A. 空 expected_items
		const cEmpty = structuredClone(base);
		cEmpty.expected_items = [];
		cEmpty.expected = 'S02-1. 主开关：关闭';
		assert.ok(lint([cEmpty], new Set(['T-02']), new Set(), ptMap).some((e) => e.code === 'OBLIGATION_COVERAGE_MISSING'), '空 expected_items 必须报 OBLIGATION_COVERAGE_MISSING');

		// B. 完全删除 expected_items 且删除 structured 标记
		const cDeleted = structuredClone(base);
		delete cDeleted.expected_items;
		delete cDeleted.structured;
		cDeleted.expected = 'S02-1. 主开关：关闭';
		assert.ok(lint([cDeleted], new Set(['T-02']), new Set(), ptMap).some((e) => e.code === 'OBLIGATION_COVERAGE_MISSING'), '删除 expected_items 与 structured 仍必须报 OBLIGATION_COVERAGE_MISSING');

		// C. 删除正式判据，仅保留伪造的 auxiliary 项且制造相反目标
		const cFakeAux = structuredClone(base);
		cFakeAux.expected_items = [{ id: 'e1', auxiliary: true, object: '主开关', target: '关闭', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2' }];
		cFakeAux.expected = 'S02-1. 主开关：关闭';
		const fakeAuxErrs = lint([cFakeAux], new Set(['T-02']), new Set(), ptMap);
		assert.ok(fakeAuxErrs.some((e) => e.code === 'ASSERTION_AUXILIARY_CONFLICT'), '伪造 auxiliary 相反目标必报 ASSERTION_AUXILIARY_CONFLICT');
		assert.ok(fakeAuxErrs.some((e) => e.code === 'OBLIGATION_COVERAGE_MISSING'), '仅剩 auxiliary 未承接正式义务必报 OBLIGATION_COVERAGE_MISSING');

		// D. 重复引用同一 assertion_ref
		const cDup = structuredClone(base);
		cDup.expected_items[1].assertion_ref = 'A-1';
		assert.ok(lint([cDup], new Set(['T-02']), new Set(), ptMap).some((e) => e.code === 'ASSERTION_REF_DUPLICATE'), '重复引用必报 ASSERTION_REF_DUPLICATE');

		// E. 合法多变体分摊（两条用例各承接 1 条义务）
		const v1 = structuredClone(base);
		v1.case_id = 'C-02-V1'; v1.variant_id = 'v1'; v1.expected_items = [base.expected_items[0]]; v1.expected = 'S02-1. 主开关：开启';
		const v2 = structuredClone(base);
		v2.case_id = 'C-02-V2'; v2.variant_id = 'v2'; v2.expected_items = [base.expected_items[1]]; v2.expected = 'S03-1. 状态灯：常亮';
		const varErrs = lint([v1, v2], new Set(['T-02']), new Set(), ptMap).filter((e) => e.severity !== 'warning');
		assert.equal(varErrs.length, 0, `合法多变体分摊不应误报: ${JSON.stringify(varErrs)}`);

		// F. 历史无正式来源义务场景兼容
		const legacyPt = { point_id: 'T-LEG', requirement: '老需求', expected: '正常' };
		const legacyCase = { case_id: 'C-LEG', point_id: 'T-LEG', basis: '依据 E-0001', steps: ['在主页面点击【开关】'], expected: '正常' };
		assert.equal(lint([legacyCase], new Set(['T-LEG']), new Set(), new Map([['T-LEG', legacyPt]])).filter((e) => e.severity !== 'warning').length, 0, '历史无正式义务应兼容');
	}

	// =====================================================================
	// 3. R1.1-03 & R1.1-05：等价裁决服务端摘要 + 鲁棒性依据真实性
	// =====================================================================
	console.log('=== [R1.1-03 & R1.1-05] 服务端确定性摘要与鲁棒性依据真实性 ===');
	{
		const digest = computeEquivalenceDigest({
			obligation_id: 'OB-1', evidence_version: 'v1', expected_target: '激活态', actual_target: '已激活',
			object: '主开关', kind: 'ui_immediate', delay_s: 2, since: '点击开关', signal: '', direction: ''
		});
		const validDec = [{
			obligation_id: 'OB-1', evidence_version: 'v1', expected_target: '激活态', actual_target: '已激活',
			object: '主开关', kind: 'ui_immediate', delay_s: 2, since: '点击开关',
			content_digest: digest, reviewer: 'qa', basis: '同义确认', approved: true, decided_by: 'human'
		}];
		const baseOpts = {
			obligationId: 'OB-1', evidenceVersion: 'v1', object: '主开关', kind: 'ui_immediate',
			delay_s: 2, since: '点击开关', equivalenceDecisions: validDec
		};
		assert.equal(targetsSemanticallyEquivalent('激活态', '已激活', baseOpts).ok, true, '有效服务端摘要应放行');
		assert.equal(targetsSemanticallyEquivalent('激活态', '已激活', { ...baseOpts, contentDigest: '' }).ok, false, '空字符串 contentDigest 不得放行');
		assert.equal(targetsSemanticallyEquivalent('激活态', '已激活', { ...baseOpts, contentDigest: 'fake-123' }).ok, false, '伪造摘要不得放行');
		assert.equal(targetsSemanticallyEquivalent('激活态', '已激活', { ...baseOpts, delay_s: 5 }).ok, false, '关键时序变更后旧裁决失效');
		assert.equal(targetsSemanticallyEquivalent('激活态', '已激活', { ...baseOpts, kind: 'can_feedback' }).ok, false, '通信类型变更后旧裁决失效');
		assert.equal(targetsSemanticallyEquivalent('激活态', '已激活', { ...baseOpts, obligationId: 'OB-OTHER' }).ok, false, '跨不同义务不得复用裁决');
		assert.equal(targetsSemanticallyEquivalent('激活态', '已激活', {
			...baseOpts,
			equivalenceDecisions: [{ ...validDec[0], decided_by: 'model' }]
		}).ok, false, 'decided_by=model 不得放行');

		// R1.1-05：鲁棒性输入仅信任显式声明的 robustness_rules / robustnessPolicies，禁止普通 factId / evidenceId 放行
		const ptRob = {
			point_id: 'T-ROB', expected: '支持 0%～100%', fact_refs: ['F-0001'],
			source: { evidence_id: 'E-0001', quote: '支持 0%～100%' },
			robustness_rules: [{ id: 'ROB-PCT-OVERFLOW', dimension: 'percent' }, { id: 'ROB-CROSS-DIM', allow_cross_dimension: true }]
		};
		const badRobX = { case_id: 'cr1', point_id: 'T-ROB', expected_items: [{ id: 'e1', object: '输入', target: '输入 9999秒', kind: 'test_input', numeric_role: 'robustness_input', robustness_source_ref: 'X' }] };
		const badRobFake = { case_id: 'cr2', point_id: 'T-ROB', expected_items: [{ id: 'e1', object: '输入', target: '输入 9999%', kind: 'test_input', numeric_role: 'robustness_input', robustness_source_ref: '不存在的规范' }] };
		const badRobEv = { case_id: 'cr3', point_id: 'T-ROB', expected_items: [{ id: 'e1', object: '输入', target: '输入 9999秒', kind: 'test_input', numeric_role: 'robustness_input', robustness_source_ref: 'E-0001' }] };
		const badRobFact = { case_id: 'cr4', point_id: 'T-ROB', expected_items: [{ id: 'e1', object: '输入', target: '输入 9999秒', kind: 'test_input', numeric_role: 'robustness_input', robustness_source_ref: 'F-0001' }] };
		const badRobDim = { case_id: 'cr5', point_id: 'T-ROB', expected_items: [{ id: 'e1', object: '输入', target: '输入 9999秒', kind: 'test_input', numeric_role: 'robustness_input', robustness_source_ref: 'ROB-PCT-OVERFLOW' }] };
		const okRob = { case_id: 'cr6', point_id: 'T-ROB', expected_items: [{ id: 'e1', object: '输入', target: '输入 9999%', kind: 'test_input', numeric_role: 'robustness_input', robustness_source_ref: 'ROB-PCT-OVERFLOW' }] };
		const okRobCross = { case_id: 'cr7', point_id: 'T-ROB', expected_items: [{ id: 'e1', object: '输入', target: '输入 9999秒', kind: 'test_input', numeric_role: 'robustness_input', robustness_source_ref: 'ROB-CROSS-DIM' }] };
		assert.ok(auditCaseNumerics(badRobX, ptRob, { factIds: new Set(['F-0001']), evidenceIds: new Set(['E-0001']) }).findings.some((f) => f.code === 'NUMBER_UNSUPPORTED'), 'R1.1-05: 假引用 X 必须拦截');
		assert.ok(auditCaseNumerics(badRobFake, ptRob, { factIds: new Set(['F-0001']), evidenceIds: new Set(['E-0001']) }).findings.some((f) => f.code === 'NUMBER_UNSUPPORTED'), 'R1.1-05: 不存在的规范必须拦截');
		assert.ok(auditCaseNumerics(badRobEv, ptRob, { factIds: new Set(['F-0001']), evidenceIds: new Set(['E-0001']) }).findings.some((f) => f.code === 'NUMBER_UNSUPPORTED'), 'R1.1-05: 普通证据ID E-0001 不得放行 9999秒');
		assert.ok(auditCaseNumerics(badRobFact, ptRob, { factIds: new Set(['F-0001']), evidenceIds: new Set(['E-0001']) }).findings.some((f) => f.code === 'NUMBER_UNSUPPORTED'), 'R1.1-05: 无关事实ID F-0001 不得放行 9999秒');
		assert.ok(auditCaseNumerics(badRobDim, ptRob, { factIds: new Set(['F-0001']), evidenceIds: new Set(['E-0001']) }).findings.some((f) => f.code === 'NUMBER_UNSUPPORTED'), 'R1.1-05: 量纲冲突的鲁棒性规范必须拦截');
		assert.equal(auditCaseNumerics(okRob, ptRob, { factIds: new Set(['F-0001']), evidenceIds: new Set(['E-0001']) }).findings.length, 0, 'R1.1-05: 同量纲显式鲁棒性规范应放行');
		assert.equal(auditCaseNumerics(okRobCross, ptRob, { factIds: new Set(['F-0001']), evidenceIds: new Set(['E-0001']) }).findings.length, 0, 'R1.1-05: 显式允许跨量纲故障注入规范应放行');
	}

	// =====================================================================
	// 4. R1.1-04：并发提交安全与失败可恢复性（含 EIO 注入与真实子进程崩溃）
	// =====================================================================
	console.log('=== [R1.1-04] EIO 失败恢复与真实子进程崩溃提交槽恢复 ===');
	{
		const pId = 'P-r11-rec';
		await withModule('M-main', async () => {
			// 4a. 第一次 rename 抛 EIO，第二次正常写入必须恢复成功
			let injected = false;
			await assert.rejects(
				() => saveArtifact(root, pId, 'cases', { version: 0, items: [{ case_id: 'C-FAIL-EIO' }] }, {
					expectedVersion: 0,
					_testRename: async () => {
						if (!injected) {
							injected = true;
							const e = new Error('Simulated EIO'); e.code = 'EIO'; throw e;
						}
					}
				}),
				(err) => err?.code === 'EIO'
			);
			const rec1 = await saveArtifact(root, pId, 'cases', { version: 0, items: [{ case_id: 'C-RECOVER-1' }] }, { expectedVersion: 0 });
			assert.equal(rec1.version, 1, 'EIO 后第二次提交必须正常恢复并生成 v1');
			const disk1 = await loadArtifact(root, pId, 'cases');
			assert.deepEqual(disk1.items, [{ case_id: 'C-RECOVER-1' }]);

			// 4b. 已有 v1 时，v2 提交失败（EIO），后续 v2 重试必须恢复成功
			await assert.rejects(
				() => saveArtifact(root, pId, 'cases', { version: 1, items: [{ case_id: 'C-V2-EIO' }] }, {
					expectedVersion: 1,
					_testRename: async () => { const e = new Error('EIO v2'); e.code = 'EIO'; throw e; }
				}),
				(err) => err?.code === 'EIO'
			);
			const rec2 = await saveArtifact(root, pId, 'cases', { version: 1, items: [{ case_id: 'C-V2-OK' }] }, { expectedVersion: 1 });
			assert.equal(rec2.version, 2);
			assert.deepEqual((await loadArtifact(root, pId, 'cases')).items, [{ case_id: 'C-V2-OK' }]);

			// 4c. 真实子进程创建提交槽后 SIGKILL 崩溃，父进程必须能安全恢复继续写入 v3
			const childScript = path.join(root, 'crash-writer.mjs');
			await fs.writeFile(childScript, `
				import { save } from ${JSON.stringify(path.resolve('artifacts.js'))};
				import { withModule } from ${JSON.stringify(path.resolve('scope.js'))};
				await withModule('M-main', () => save(${JSON.stringify(root)}, ${JSON.stringify(pId)}, 'cases', { version: 2, items: [{ case_id: 'C-CRASH' }] }, {
					expectedVersion: 2,
					_testBeforeRename: async () => {
						process.stdout.write('SLOT_CREATED\\n');
						await new Promise(() => {});
					}
				}));
			`, 'utf8');
			await new Promise((resolve, reject) => {
				const child = spawn(process.execPath, [childScript], { stdio: ['ignore', 'pipe', 'pipe'] });
				child.stdout.on('data', (d) => {
					if (String(d).includes('SLOT_CREATED')) child.kill('SIGKILL');
				});
				child.on('exit', () => resolve());
				child.on('error', reject);
			});
			const rec3 = await saveArtifact(root, pId, 'cases', { version: 2, items: [{ case_id: 'C-AFTER-SIGKILL' }] }, { expectedVersion: 2 });
			assert.equal(rec3.version, 3, '真实子进程 SIGKILL 崩溃后，父进程必须能清理失效槽并成功提交 v3');
			assert.deepEqual((await loadArtifact(root, pId, 'cases')).items, [{ case_id: 'C-AFTER-SIGKILL' }]);

			// 4d. archive() 清理提交槽；旧工件缺失时也要清理残留槽，且归档后必须按磁盘当前版本递增
			const artDir = path.join(root, 'artifacts', pId, 'M-main');
			await archiveArtifact(root, pId, 'cases');
			assert.equal((await fs.readdir(artDir)).filter((n) => n.startsWith('.cases.v') && n.endsWith('.commit')).length, 0, 'archive 后提交槽必须清空');
			await fs.writeFile(path.join(artDir, '.review.v1.commit'), JSON.stringify({ ownerId: 'stale', pid: 999999, status: 'committed', at: 1 }), 'utf8');
			await archiveArtifact(root, pId, 'review');
			assert.equal(fsSync.existsSync(path.join(artDir, '.review.v1.commit')), false, '旧工件缺失时 archive 也必须清理失效提交槽');
			const reviewV1 = await saveArtifact(root, pId, 'review', { version: 0, items: [] });
			assert.equal(reviewV1.version, 1, '清理旧槽后允许从 v1 重建');
			const priorReview = await loadArtifact(root, pId, 'review');
			await archiveArtifact(root, pId, 'review');
			const reviewV2 = await saveArtifact(root, pId, 'review', { version: priorReview.version, items: [] });
			assert.equal(reviewV2.version, 2, '归档后按磁盘当前版本递增提交，不得复写旧版本');
			await assert.rejects(() => saveArtifact(root, pId, 'review', { version: 0, items: [] }), (err) => err?.code === 'VERSION_CONFLICT', '版本回退保护不得放松');
		});
	}

	// =====================================================================
	// 5. 真实 HTTP API 端到端四格式独立正确答案验证（R1.1-01/02/03 闭环）
	// =====================================================================
	console.log('=== [API] 真实导出 4 格式独立正确答案比对与 R1.1-02 全链路拦截 ===');
	{
		const routes = new Map();
		const mockLlm = { listProviders: () => [], listModels: () => [], async *stream() { yield { type: 'text-delta', text: '{}' }; } };
		apply({ get: (n) => (n === 'llm' ? mockLlm : undefined), effect: (fn) => fn(), webServer: { register: (r) => routes.set(r.path, r.handler) } }, { dataDir: root, legacyRoot: false });
		const srv = http.createServer((req, res) => {
			const h = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
			if (!h) { res.statusCode = 404; res.end(); return; }
			h(req, res);
		});
		await new Promise((r) => srv.listen(0, '127.0.0.1', r));
		const base = `http://127.0.0.1:${srv.address().port}`;
		const api = async (action, payload = {}) => (await fetch(`${base}/cts/api`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...payload }) })).json();

		try {
			const projId = 'P-r11-api';
			const mod = 'M-main';
			const projDir = path.join(root, 'projects', projId);
			await fs.mkdir(path.join(projDir, 'design', 'case-images'), { recursive: true });
			await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify({ id: projId, name: 'R11集成', modules: [{ id: mod, name: '主模块' }, { id: 'M-defects', name: '缺陷验证模块' }] }), 'utf8');
			const pngHex = 'd'.repeat(64);
			const pngRel = `design/case-images/${pngHex}.png`;
			await fs.writeFile(path.join(projDir, pngRel), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=', 'base64'));

			await withModule(mod, async () => {
				await fs.mkdir(path.join(root, 'evidence', projId), { recursive: true });
				await fs.writeFile(path.join(root, 'evidence', projId, 'index.json'), JSON.stringify({ version: 1, items: [{ id: 'E-0001', kind: 'prd', source: 'PRD.md', location: '1.1', text: '主开关开启，指示灯常亮' }] }), 'utf8');
				const fDoc = await saveArtifact(root, projId, 'facts', { version: 0, items: [{ fact_id: 'F-01', type: 'criterion', statement: '主开关开启，指示灯常亮', evidence_refs: ['E-0001'] }] });
				await saveArtifact(root, projId, 'features', { version: 0, items: [{ feature_id: 'FEAT-1', name: '主开关', fact_refs: ['F-01'] }] });
				await saveArtifact(root, projId, 'contracts', { version: 0, items: [{ contract_id: 'CT-1', feature_id: 'FEAT-1', title: '主开关', status: 'approved', condition: '已上电', trigger: '点击开关', expected: '主开关开启，指示灯常亮', fact_refs: ['F-01'], evidence_refs: ['E-0001'] }] });
				const ecsm = await api('ecsm.freeze', { project: projId, module: mod });
				const ol = await saveArtifact(root, projId, 'outline', {
					version: 0, items: [{ status: 'approved', source_ecsm_digest: ecsm.state.digest, items: [{ scenario_id: 'SC-1', required: true, expected_items: [{ id: 'A-1', obligation_id: 'OB-1', object: '主开关', target: '开启', kind: 'ui_immediate' }, { id: 'A-2', obligation_id: 'OB-2', object: '指示灯', target: '常亮', kind: 'ui_immediate' }] }] }]
				});
				const pts = await saveArtifact(root, projId, 'points', {
					version: 0, meta: { source_outline_digest: ol.digest, source_ecsm_digest: ecsm.state.digest, source_facts_digest: fDoc.digest },
					items: [{ point_id: 'T-1', requirement: '双判据', condition: '已上电', action: '点击开关', expected: '主开关开启，指示灯常亮', fact_refs: ['F-01'], scenario_refs: ['SC-1'], classification: 'required', review_status: 'approved', source: { evidence_id: 'E-0001', quote: '主开关开启，指示灯常亮', version: 'v1' }, expected_items: [{ id: 'A-1', obligation_id: 'OB-1', object: '主开关', target: '开启', kind: 'ui_immediate' }, { id: 'A-2', obligation_id: 'OB-2', object: '指示灯', target: '常亮', kind: 'ui_immediate' }] }]
				});

				// 注入反例：expected_items 设为空、expected 写关闭 -> 必须无法批准、无法正式导出、无法冻结
				await saveArtifact(root, projId, 'cases', {
					version: 0, meta: { source_points_digest: digestOf(pts.items), source_ecsm_digest: ecsm.state.digest },
					items: [{ case_id: 'C-1', point_id: 'T-1', title: '空判据反例', precondition: '已上电', basis: '依据 E-0001', steps: ['S01. 点击【开关】'], expected: 'S02-1. 主开关：关闭', expected_items: [], restore_items: [{ id: 'r1', text: '关闭开关' }] }]
				});
			});

			const badSign = await api('review.humanSignoff', { project: projId, module: mod, kind: 'cases', scope: 'ids', ids: ['C-1'], reviewer: 'qa' });
			assert.equal(badSign.state.approved.length, 0, 'R1.1-02: 空 expected_items 不得批准');
			const badExp = await api('artifacts.export', { project: projId, module: mod, export_mode: 'approved_execution' });
			assert.equal(badExp.state.count, 0, 'R1.1-02: 空 expected_items 不得进入正式导出');

			// 替换为完整合法双判据正例 -> 批准 -> 导出 4 格式并逐字段核对独立正确答案
			await withModule(mod, async () => {
				const pts = await loadArtifact(root, projId, 'points');
				const cur = await loadArtifact(root, projId, 'cases');
				await saveArtifact(root, projId, 'cases', {
					version: cur.version,
					meta: { source_points_digest: digestOf(pts.items), source_ecsm_digest: cur.source_ecsm_digest },
					items: [{
						case_id: 'C-1', point_id: 'T-1', title: '双判据权威正例', precondition: '已上电', structured: true, basis: '依据 E-0001',
						step_items: [{ id: 's1', role: 'action', text: '在主页面点击【开关】' }, { id: 's2', role: 'observe', text: '在主页面观察【主开关】及指示灯' }],
						steps: ['S01. 在主页面点击【开关】', 'S02. 在主页面观察【主开关】及指示灯'],
						expected: 'S02-1. 主开关：开启\nS02-2. 指示灯：常亮',
						expected_items: [
							{ id: 'e1', assertion_ref: 'A-1', object: '主开关', target: '开启', text: '主开关：开启', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' },
							{ id: 'e2', assertion_ref: 'A-2', object: '指示灯', target: '常亮', text: '指示灯：常亮', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }
						],
						restore_items: [{ id: 'r1', text: '关闭开关', baseline: '关闭', read_back: '确认关闭' }],
						restore_steps: ['关闭开关'],
						image_refs: [
							{ role: '操作定位', step_id: 's1', file: pngRel },
							{ role: '操作定位', step_id: 's2', file: pngRel },
							{ role: '预期界面参考', step_id: 's2', file: pngRel }
						]
					}]
				});
			});

			const okSign = await api('review.humanSignoff', { project: projId, module: mod, kind: 'cases', scope: 'ids', ids: ['C-1'], reviewer: 'qa' });
			assert.deepEqual(okSign.state.approved, ['C-1']);
			const exp = await api('artifacts.export', { project: projId, module: mod, export_mode: 'approved_execution' });
			const bun = await api('artifacts.exportBundle', { project: projId, module: mod, export_mode: 'approved_execution' });
			const frz = await api('package.freeze', { project: projId, module: mod });
			assert.equal(exp.state.count, 1);
			assert.equal(bun.state.count, 1);
			assert.equal(frz.ok, true);

			// 独立正确答案核对 4 格式实际文件
			const xlsxSheet = parseXlsx(fsSync.readFileSync(bun.state.xlsx)).find((s) => s.name === '测试用例');
			const headers = xlsxSheet.rows[0];
			const row = xlsxSheet.rows[1];
			const expectedCell = row[headers.indexOf('预期结果')];
			assert.equal(expectedCell, 'S02-1. 主开关：开启 S02-2. 指示灯：常亮', 'XLSX 必须输出递增序号 S02-1 / S02-2 且与权威语义一致');
			assert.equal(row[headers.indexOf('用例标题')], '双判据权威正例');
			assert.equal(row[headers.indexOf('前置条件')], '已上电');

			const jsonDoc = JSON.parse(await fs.readFile(bun.state.json, 'utf8'));
			assert.equal(jsonDoc.cases.items[0].expected, 'S02-1. 主开关：开启\nS02-2. 指示灯：常亮');
			const htmlText = await fs.readFile(bun.state.html, 'utf8');
			assert.ok(htmlText.includes('主开关：开启') && htmlText.includes('指示灯：常亮'));
			const mdText = await fs.readFile(bun.state.md, 'utf8');
			assert.ok(mdText.includes('主开关：开启') && mdText.includes('指示灯：常亮'));

			// 6. 独立复验遗留缺陷 01/02/03 端到端回归（HTTP API 实测，使用独立未冻结模块 M-defects）
			const mod2 = 'M-defects';
			await withModule(mod2, async () => {
				await fs.mkdir(path.join(root, 'evidence', projId), { recursive: true });
				const fDoc = await saveArtifact(root, projId, 'facts', { version: 0, items: [{ fact_id: 'F-01', type: 'criterion', statement: '主开关开启，指示灯常亮', evidence_refs: ['E-0001'] }] });
				await saveArtifact(root, projId, 'features', { version: 0, items: [{ feature_id: 'FEAT-1', name: '主开关', fact_refs: ['F-01'] }] });
				await saveArtifact(root, projId, 'contracts', { version: 0, items: [{ contract_id: 'CT-1', feature_id: 'FEAT-1', title: '主开关', status: 'approved', condition: '已上电', trigger: '点击开关', expected: '主开关开启，指示灯常亮', fact_refs: ['F-01'], evidence_refs: ['E-0001'] }] });
				const ecsm2 = await api('ecsm.freeze', { project: projId, module: mod2 });
				const ol2 = await saveArtifact(root, projId, 'outline', {
					version: 0, items: [{ status: 'approved', source_ecsm_digest: ecsm2.state.digest, items: [{ scenario_id: 'SC-1', required: true, expected_items: [{ id: 'A-1', obligation_id: 'OB-1', object: '主开关', target: '开启', kind: 'ui_immediate' }, { id: 'A-2', obligation_id: 'OB-2', object: '指示灯', target: '常亮', kind: 'ui_immediate' }] }] }]
				});
				await saveArtifact(root, projId, 'points', {
					version: 0, meta: { source_outline_digest: ol2.digest, source_ecsm_digest: ecsm2.state.digest, source_facts_digest: fDoc.digest },
					items: [{ point_id: 'T-1', requirement: '双判据', condition: '已上电', action: '点击开关', expected: '主开关开启，指示灯常亮', fact_refs: ['F-01'], scenario_refs: ['SC-1'], classification: 'required', review_status: 'approved', source: { evidence_id: 'E-0001', quote: '主开关开启，指示灯常亮', version: 'v1' }, expected_items: [{ id: 'A-1', obligation_id: 'OB-1', object: '主开关', target: '开启', kind: 'ui_immediate' }, { id: 'A-2', obligation_id: 'OB-2', object: '指示灯', target: '常亮', kind: 'ui_immediate' }] }]
				});
				await saveArtifact(root, projId, 'cases', { version: 0, items: [] });
			});

			// 6a) 缺陷 03：review.equivalence 严禁伪造目标/版本与非人工身份
			const fakeAutoEq = await api('review.equivalence', {
				project: projId, module: mod2,
				decision: { obligation_id: 'OB-1', expected_target: '开启', actual_target: '开启', evidence_version: 'v1', object: '主开关', kind: 'ui_immediate', reviewer: 'qa', basis: 'test', approved: true, decided_by: 'automated' }
			});
			assert.equal(fakeAutoEq.ok, false, '缺陷03: decided_by=automated 必须拒绝');
			const fakeTargetEq = await api('review.equivalence', {
				project: projId, module: mod2,
				decision: { obligation_id: 'OB-1', expected_target: '从未定义的目标', actual_target: '未生成的结果', evidence_version: 'v999', object: '未定义对象', kind: 'ui_immediate', reviewer: 'qa', basis: 'test', approved: true }
			});
			assert.equal(fakeTargetEq.ok, false, '缺陷03: 不存在于当前业务的伪造目标与版本必须拒绝');

			// 6b) 缺陷 01：括号夹带相反状态与虚构时间，必须拦截批准、导出与冻结
			for (const badNoteText of ['主开关：开启（验收时必须保持关闭）', '主开关：开启（等待9999秒后判定）']) {
				await withModule(mod2, async () => {
					const pts = await loadArtifact(root, projId, 'points');
					const cur = await loadArtifact(root, projId, 'cases');
					const ecsm2 = await api('ecsm.freeze', { project: projId, module: mod2 });
					await saveArtifact(root, projId, 'cases', {
						version: cur.version,
						meta: { source_points_digest: digestOf(pts.items), source_ecsm_digest: ecsm2.state.digest },
						items: [{
							case_id: 'C-PAREN', point_id: 'T-1', title: '括号绕过反例', precondition: '已上电', structured: true, basis: '依据 E-0001',
							step_items: [{ id: 's1', role: 'action', text: '在主页面点击【开关】' }, { id: 's2', role: 'observe', text: '在主页面观察【主开关】及指示灯' }],
							steps: ['S01. 在主页面点击【开关】', 'S02. 在主页面观察【主开关】及指示灯'],
							expected: `S02-1. ${badNoteText}\nS02-2. 指示灯：常亮`,
							expected_items: [
								{ id: 'e1', assertion_ref: 'A-1', object: '主开关', target: '开启', text: badNoteText, kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' },
								{ id: 'e2', assertion_ref: 'A-2', object: '指示灯', target: '常亮', text: '指示灯：常亮', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }
							],
							restore_items: [{ id: 'r1', text: '关闭开关' }],
							image_refs: [{ role: '操作定位', step_id: 's1', file: pngRel }, { role: '预期界面参考', step_id: 's2', file: pngRel }]
						}]
					});
				});
				const pSign = await api('review.humanSignoff', { project: projId, module: mod2, kind: 'cases', scope: 'ids', ids: ['C-PAREN'], reviewer: 'qa' });
				assert.equal(pSign.state.approved.length, 0, `缺陷01: ${badNoteText} 不得批准`);
				const pExp = await api('artifacts.export', { project: projId, module: mod2, export_mode: 'approved_execution' });
				assert.equal(pExp.state.count, 0, `缺陷01: ${badNoteText} 不得进入正式导出`);
				const pFrz = await api('package.freeze', { project: projId, module: mod2 });
				assert.equal(pFrz.ok, false, `缺陷01: ${badNoteText} 不得冻结`);
			}

			// 6c) 缺陷 02：两条重复漏测 {A}∪{A} 拦截，合法分摊 {A}∪{B} 放行
			const makeVarCase = (cid, ref, obj, tgt) => ({
				case_id: cid, point_id: 'T-1', title: `变体-${cid}`, precondition: '已上电', structured: true, basis: '依据 E-0001',
				step_items: [{ id: 's1', role: 'action', text: '在主页面点击【开关】' }, { id: 's2', role: 'observe', text: `观察【${obj}】` }],
				steps: ['S01. 在主页面点击【开关】', `S02. 观察【${obj}】`],
				expected: `S02-1. ${obj}：${tgt}`,
				expected_items: [{ id: 'e1', assertion_ref: ref, object: obj, target: tgt, text: `${obj}：${tgt}`, kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }],
				restore_items: [{ id: 'r1', text: '关闭开关' }],
				image_refs: [{ role: '操作定位', step_id: 's1', file: pngRel }, { role: '预期界面参考', step_id: 's2', file: pngRel }]
			});
			await withModule(mod2, async () => {
				const pts = await loadArtifact(root, projId, 'points');
				const cur = await loadArtifact(root, projId, 'cases');
				const ecsm2 = await api('ecsm.freeze', { project: projId, module: mod2 });
				await saveArtifact(root, projId, 'cases', {
					version: cur.version,
					meta: { source_points_digest: digestOf(pts.items), source_ecsm_digest: ecsm2.state.digest },
					items: [makeVarCase('C-DUP-1', 'A-1', '主开关', '开启'), makeVarCase('C-DUP-2', 'A-1', '主开关', '开启')]
				});
			});
			const dupSign = await api('review.humanSignoff', { project: projId, module: mod2, kind: 'cases', scope: 'ids', ids: ['C-DUP-1', 'C-DUP-2'], reviewer: 'qa' });
			assert.equal(dupSign.state.approved.length, 0, '缺陷02: {A}∪{A} 重复漏测不得批准');
			const dupExp = await api('artifacts.export', { project: projId, module: mod2, export_mode: 'approved_execution' });
			assert.equal(dupExp.state.count, 0, '缺陷02: {A}∪{A} 重复漏测不得进入正式导出');

			await withModule(mod2, async () => {
				const pts = await loadArtifact(root, projId, 'points');
				const cur = await loadArtifact(root, projId, 'cases');
				const ecsm2 = await api('ecsm.freeze', { project: projId, module: mod2 });
				await saveArtifact(root, projId, 'cases', {
					version: cur.version,
					meta: { source_points_digest: digestOf(pts.items), source_ecsm_digest: ecsm2.state.digest },
					items: [makeVarCase('C-SPLIT-1', 'A-1', '主开关', '开启'), makeVarCase('C-SPLIT-2', 'A-2', '指示灯', '常亮')]
				});
			});
			const splitSign = await api('review.humanSignoff', { project: projId, module: mod2, kind: 'cases', scope: 'ids', ids: ['C-SPLIT-1', 'C-SPLIT-2'], reviewer: 'qa' });
			assert.deepEqual(splitSign.state.approved, ['C-SPLIT-1', 'C-SPLIT-2'], '缺陷02: {A}∪{B} 合法多变体分摊应全部批准');
			const splitExp = await api('artifacts.export', { project: projId, module: mod2, export_mode: 'approved_execution' });
			assert.equal(splitExp.state.count, 2, '缺陷02: {A}∪{B} 合法分摊正式导出应为 2 条');
			const splitFrz = await api('package.freeze', { project: projId, module: mod2 });
			assert.equal(splitFrz.ok, true, '缺陷02: {A}∪{B} 合法分摊冻结应成功');
		} finally {
			await new Promise((r) => srv.close(r));
		}
	}

	console.log('ALL R1.1 INVARIANTS & CHALLENGES PASSED');
} finally {
	await fs.rm(root, { recursive: true, force: true });
}
