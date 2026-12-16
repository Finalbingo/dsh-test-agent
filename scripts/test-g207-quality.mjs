import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { contractPoints, derivePriority, contractDedupeKey } from '../contracts.js';
import {
	normalizeCaseType,
	formatExportPriority,
	lint,
	mergeFacts,
	mergeCasesDetailed,
	normalizeCaseStructure,
	structureCase,
	decorateCases,
	findCollapsedTableFacts
} from '../artifacts.js';
import { applyReviewExport } from '../quality-gate.js';
import { buildSignalIndex, extractSignals, suggest as suggestBindings } from '../bindings.js';

// 1. derivePriority & contractPoints priority + deduplication
{
	assert.equal(derivePriority({ priority: 'P0', rule_ids: ['boundary'] }), 'P0');
	assert.equal(derivePriority({ rule_ids: ['boundary'] }), 'P2');
	assert.equal(derivePriority({ rule_ids: ['interaction'] }), 'P1');
	assert.equal(derivePriority({ rule_ids: ['baseline'] }), 'P0');

	const pts = contractPoints([
		{
			contract_id: 'RC-1',
			feature_id: 'FT-1',
			title: '状态切换至目标档位',
			condition: '自动模式开启',
			trigger: '触发事件A',
			expected: '输出变为 20%',
			fact_refs: ['F-1'],
			priority: 'P1'
		},
		{
			contract_id: 'RC-1b',
			feature_id: 'FT-1',
			title: '状态切换至目标档位！',
			condition: '自动模式开启',
			trigger: '触发事件A',
			expected: '输出变为20%',
			fact_refs: ['F-2'],
			priority: 'P0'
		},
		{
			contract_id: 'RC-2',
			feature_id: 'FT-1',
			title: '状态切换至目标档位',
			condition: '自动模式关闭',
			trigger: '触发事件A',
			expected: '保持原状态不变',
			fact_refs: ['F-2b'],
			priority: 'P1'
		},
		{
			contract_id: 'RC-3',
			feature_id: 'FT-1',
			title: '数值超限边界验证',
			condition: '开关开启',
			trigger: '输入达到15',
			expected: '触发限制',
			fact_refs: ['F-3'],
			rule_ids: ['boundary']
		}
	]);
	assert.equal(pts.length, 3);
	assert.equal(pts[0].priority, 'P0');
	assert.deepEqual(pts[0].fact_refs, ['F-1', 'F-2']);
	assert.deepEqual(pts[0].contract_refs, ['RC-1', 'RC-1b']);
	assert.equal(pts[1].condition, '自动模式关闭');
	assert.equal(pts[2].priority, 'P2');

	const k1 = contractDedupeKey({ feature_id: 'FT-1', title: '自动调节（开启）' });
	const k2 = contractDedupeKey({ feature_id: 'FT-1', title: '自动调节开启' });
	assert.equal(k1.titleKey, k2.titleKey);
}

// 2. normalizeCaseType & formatExportPriority
{
	assert.equal(normalizeCaseType({ type: '状态显示', title: '开启显示模式' }), '功能');
	assert.equal(normalizeCaseType({ type: '边界', title: '33字节超限' }, { rule_ids: ['boundary'] }), '健壮性');
	assert.equal(normalizeCaseType({ type: '状态记忆', title: '重启后记忆保持' }, { rule_ids: ['recovery'] }), '可靠性');
	assert.equal(normalizeCaseType({ type: '性能验证', title: '响应时间测试' }), '性能');

	assert.equal(formatExportPriority('P0'), '高');
	assert.equal(formatExportPriority('P1'), '高');
	assert.equal(formatExportPriority('P2'), '中');
	assert.equal(formatExportPriority('P3'), '低');
	assert.equal(formatExportPriority('高'), '高');
}

// 3. lint: DOC_REVIEW_CASE and EXPECTED_VAGUE
{
	const pointIds = new Set(['T-0001', 'T-0002', 'T-0003']);
	const factIds = new Set(['F-0001']);
	const docPseudoCase = {
		case_id: 'C-0001',
		point_id: 'T-0001',
		title: '核对蓝牙功能支持范围',
		steps: ['1. 在本版原文文档中读取蓝牙音乐功能范围条目，记录所列支持项'],
		expected: 'S01-1. 蓝牙音乐功能范围：原文列出支持项为蓝牙连接',
		basis: 'F-0001'
	};
	const vagueCase = {
		case_id: 'C-0002',
		point_id: 'T-0002',
		title: '自动调节状态下大灯开启时调节亮度',
		steps: ['1. 在车辆大灯控制处将大灯开启', '2. 在页面观察【亮度】'],
		expected: 'S02-1. 亮度：根据大灯开启调节亮度',
		basis: 'F-0001'
	};
	const goodCase = {
		case_id: 'C-0003',
		point_id: 'T-0003',
		title: '通话浮窗内容切换到通话中后15S倒计时结束自动转灵动岛',
		steps: ['1. 在座舱页面将【通话浮窗】内容切换到通话中状态', '2. 在15S后观察【灵动岛】'],
		expected: 'S02-1. 灵动岛：倒计时结束后自动切换到灵动岛显示',
		basis: 'F-0001'
	};
	const errs1 = lint([docPseudoCase], pointIds, factIds);
	assert.ok(errs1.some((e) => e.code === 'DOC_REVIEW_CASE' && e.severity === 'error'));
	const errs2 = lint([vagueCase], pointIds, factIds);
	assert.ok(errs2.some((e) => e.code === 'EXPECTED_VAGUE' && e.severity === 'error'));
	const errs3 = lint([goodCase], pointIds, factIds);
	assert.equal(errs3.filter((e) => e.severity === 'error').length, 0);
}

// 4. decorateCases without bindings using signalIndex
{
	const sigIdx = new Map([
		['VCU_VehSpd', { name: 'VCU_VehSpd', message: 'VCU_VehSts', message_id: '0x18F60127' }],
		['BCM_LowbeamLghtDrvSts', { name: 'BCM_LowbeamLghtDrvSts', message: 'BCM_Sts', message_id: '0x18FFDA21' }]
	]);
	const cases = [{
		case_id: 'C-0010',
		steps: ['1. 注入 VCU_VehSpd=350'],
		expected: '1. 车速按 VCU_VehSpd 生效',
		precondition: '',
		basis: 'F-0001'
	}];
	decorateCases(cases, { items: [] }, sigIdx);
	assert.deepEqual(cases[0].signals, ['VCU_VehSpd']);
}

// 5. findCollapsedTableFacts
{
	const res = findCollapsedTableFacts(
		[
			{ fact_id: 'F-0214', statement: '各档适用阈值见表', evidence_refs: ['E-0100'] },
			{ fact_id: 'F-0001', statement: '普通功能描述', evidence_refs: ['E-0001'] }
		],
		[
			{ id: 'E-0100', text: '低 | 35\n中 | 74\n高 | 100' },
			{ id: 'E-0001', text: '普通正文文本' }
		]
	);
	assert.deepEqual(res.factIds, ['F-0214']);
	assert.equal(res.evidenceItems.length, 1);
}

// 6. Deferred legacy cases remain review drafts without executable assertions.
{
	const pointIds = new Set(['T-1']);
	const pending = {
		point_id: 'T-1',
		title: '触发任务后核对提示',
		steps: [{ role: 'action', text: '在工作台点击【启动】' }],
		expected_items: [],
		deferred_items: [{ object: '提示内容', unresolved: '原文未定义提示内容', evidence_ref: 'E-1' }]
	};
	const { added, dropped } = mergeCasesDetailed([], { cases: [pending] }, pointIds);
	assert.deepEqual(dropped, []);
	const item = structureCase(normalizeCaseStructure(added[0]));
	assert.equal(item.review_status, '待确认');
	assert.equal(item.needs_clarification, true);
	assert.match(item.expected, /^待确认.*原文未定义提示内容/);
	assert.deepEqual(item.expected_items, []);
	assert.equal(item.deferred_items[0].evidence_ref, 'E-1');
	assert.ok(lint([item], pointIds, new Set()).some((issue) => issue.code === 'ALL_ASSERTIONS_DEFERRED' && issue.disposition === 'clarify' && issue.candidate_id === 'idx-0'));
	const exported = applyReviewExport([structuredClone(item)], {}, true);
	assert.equal(exported.items[0].review_conclusion, '待确认');
	const noAction = { ...pending, steps: [{ role: 'observe', text: '在工作台查看提示' }] };
	assert.equal(mergeCasesDetailed([], { cases: [noAction] }, pointIds).added.length, 0);
}

// 7. A1/A2/A3: structured lint identity, numeric fact dedupe, real DBC collision & fuzzy protection
{
	// T01: lint always carries candidate_id, point_id, variant_id, disposition
	const errs = lint([{ point_id: 'T-9', case_role: 'alt', steps: [], expected: '' }], new Set(['T-9']), new Set());
	assert.ok(errs.length >= 2);
	for (const err of errs) {
		assert.equal(err.candidate_id, 'idx-0');
		assert.equal(err.point_id, 'T-9');
		assert.equal(err.variant_id, 'alt');
		assert.equal(err.disposition, 'repair');
	}

	// T10: mergeFacts preserves decimals & signs (1.5s vs 15s, -5 vs 5)
	const mergedFacts = mergeFacts([], {
		facts: [
			{ type: 'criterion', statement: '延时 1.5 秒后刷新', evidence_refs: ['E-1'] },
			{ type: 'criterion', statement: '延时 15 秒后刷新', evidence_refs: ['E-1'] },
			{ type: 'criterion', statement: '温度 -5 度报警', evidence_refs: ['E-1'] },
			{ type: 'criterion', statement: '温度 5 度报警', evidence_refs: ['E-1'] },
			{ type: 'criterion', statement: '延时  1.5  秒后刷新！', evidence_refs: ['E-1'] }
		]
	}, new Set(['E-1']));
	assert.equal(mergedFacts.length, 4);

	// T17/T18: real buildSignalIndex on synthetic DBC with colliding normalized names & fuzzy input
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-a3-'));
	const projDir = path.join(tmpRoot, 'proj');
	fs.mkdirSync(path.join(projDir, 'signals'), { recursive: true });
	fs.writeFileSync(path.join(projDir, 'signals', 'sample.dbc'), [
		'BO_ 100 MSG_A : 8 NODE_A',
		' SG_ Sig_Alpha : 0|16@1+ (0.1,0) [0|250] "unit" NODE_B',
		'BO_ 200 MSG_B : 8 NODE_C',
		' SG_ SigAlpha : 0|16@1+ (0.0039,0) [0|250] "unit" NODE_B',
		'BO_ 300 MSG_C : 8 NODE_A',
		' SG_ Unique_Flag : 0|2@1+ (1,0) [0|3] "" NODE_B',
		' SG_ FuzzyTarget_Sig : 2|2@1+ (1,0) [0|3] "" NODE_B'
	].join('\n'), 'utf8');

	const bundle = buildSignalIndex(projDir);
	assert.equal(bundle.collisions.size, 1);
	assert.equal(bundle.byExact.get('Sig_Alpha')[0].scale, 0.1);
	assert.equal(bundle.byExact.get('SigAlpha')[0].scale, 0.0039);

	const extracted = extractSignals([
		{ fact_id: 'F-1', statement: '读取 Sig_Alpha 与 Unique_Flag 以及 FuzzyTarget_Sig1' }
	], bundle);
	const sigAlpha = extracted.find((s) => s.name === 'Sig_Alpha');
	const uniqueSig = extracted.find((s) => s.name === 'Unique_Flag');
	const fuzzySig = extracted.find((s) => s.match_type === 'fuzzy_prefix');
	assert.equal(sigAlpha.ambiguous, true);
	assert.equal(sigAlpha.match_type, 'normalized_collision');
	assert.equal(uniqueSig.ambiguous, false);
	assert.equal(uniqueSig.match_type, 'exact');
	assert.ok(fuzzySig && fuzzySig.ambiguous === true);

	const suggested = suggestBindings(projDir, 'P-TEST', tmpRoot, {
		items: [{ fact_id: 'F-1', type: 'rule', statement: '读取 Sig_Alpha 与 Unique_Flag 以及 FuzzyTarget_Sig1' }]
	});
	const sigBindings = suggested.items.filter((i) => i.kind === 'signal');
	assert.equal(sigBindings.find((b) => b.subject.name === 'Unique_Flag').status, 'bound');
	assert.equal(sigBindings.find((b) => b.subject.name === 'Sig_Alpha').status, 'ambiguous');
	assert.equal(sigBindings.find((b) => b.method === 'fuzzy_prefix').status, 'ambiguous');

	const testCases = [{
		case_id: 'C-1',
		steps: ['1. 读取 Sig_Alpha、Unique_Flag 与 Ready 状态'],
		expected: '1. Unique_Flag 为 1',
		precondition: '',
		basis: 'F-1'
	}];
	decorateCases(testCases, { items: [] }, bundle);
	assert.deepEqual(testCases[0].signals, ['Unique_Flag']);
	fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('test-g207-quality: all assertions passed');
