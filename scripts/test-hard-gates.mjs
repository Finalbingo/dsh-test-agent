import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDbc, auditCase, auditQuotes, suggestSignals } from '../signal-audit.js';
import { validateAnchors } from '../case-structure.js';
import { structureCase, attachPrdTaxonomy, exportCases } from '../artifacts.js';
import { applyReviewExport } from '../quality-gate.js';
import { parseXlsx } from '../parsers/xlsx.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-hard-gates-'));

try {
	// 1. 位宽越界校验：2-bit 信号写 =0x10 (16 > 3) 必拦；=0x3 放行
	const dbcPath = path.join(tmp, 'sample.dbc');
	fs.writeFileSync(dbcPath, [
		'BO_ 256 MSG_DEMO: 8 ECU_A',
		' SG_ Sig_TwoBit : 0|2@1+ (1,0) [0|3] "" ECU_B',
		'VAL_ 256 Sig_TwoBit 0 "Off" 1 "On" 2 "Warn" 3 "Err" ;'
	].join('\n'));
	const dbc = parseDbc(dbcPath);

	const badBitCase = {
		case_id: 'C-1',
		steps: ['1. 在总线工具中注入 MSG_DEMO(0x100).Sig_TwoBit=0x10'],
		expected: '1. 状态切换'
	};
	const badAudit = auditCase(badBitCase, dbc);
	assert.equal(badAudit[0]?.status, 'value_out_of_range', '2-bit 信号赋值 0x10 必须报 value_out_of_range');

	const okBitCase = {
		case_id: 'C-2',
		steps: ['1. 在总线工具中注入 MSG_DEMO(0x100).Sig_TwoBit=0x3'],
		expected: '1. 状态切换'
	};
	const okAudit = auditCase(okBitCase, dbc);
	assert.equal(okAudit[0]?.status, 'ok', '2-bit 信号赋值 0x3 应放行');

	// 2. 引号原文逐字核对
	const evidence = [
		{ id: 'E-1', kind: 'text', location: '3.1 提示规则', text: '电量过低，请及时充电' },
		{ id: 'E-2', kind: 'text', location: '修订记录', text: '已删除“历史废弃提示语”' }
	];
	const quoteFindings = auditQuotes([
		{ case_id: 'C-OK', expected: '弹窗显示“电量过低，请及时充电”' },
		{ case_id: 'C-ROT', expected: '弹窗显示“请及时充电电量过低”' },
		{ case_id: 'C-DEL', expected: '弹窗显示“历史废弃提示语”' }
	], evidence);
	assert.deepEqual(quoteFindings.map((f) => f.case_id), ['C-ROT', 'C-DEL'], '错位文案与修订记录中已删除文案不得算现行命中');

	// 3. 预期硬度与 Tab 通用容器地点识别
	const tabCase = structureCase({
		case_id: 'C-TAB',
		steps: ['1. 在设置屏-系统Tab中单击【版本项】', '2. 在设置屏-系统Tab观察【版本项】'],
		step_items: [
			{ id: 'S01', role: 'action', text: '在设置屏-系统Tab中单击【版本项】' },
			{ id: 'S02', role: 'observe', text: '在设置屏-系统Tab观察【版本项】' }
		],
		expected_items: [
			{ id: 'E01', trigger_step_id: 'S01', step_id: 'S02', kind: 'ui_immediate', object: '版本项', target: '展示版本号', evidence_ref: 'F-1' }
		]
	});
	assert.equal(validateAnchors(tabCase).some((e) => e.code === 'STEP_NO_PLACE'), false, '含 Tab/屏 的步骤不应误报 STEP_NO_PLACE');

	const softAndSelfCase = structureCase({
		case_id: 'C-BAD',
		steps: ['1. 在采集工具中注入 Sig_TwoBit=0x1', '2. 在采集工具中读取 Sig_TwoBit'],
		step_items: [
			{ id: 'S01', role: 'action', text: '在采集工具中注入 Sig_TwoBit=0x1' },
			{ id: 'S02', role: 'observe', text: '在采集工具中读取 Sig_TwoBit' }
		],
		expected_items: [
			{ id: 'E01', trigger_step_id: 'S01', step_id: 'S02', kind: 'can_feedback', object: 'Sig_TwoBit', target: '按修改后定义显示', evidence_ref: 'F-1' }
		]
	});
	const badCodes = validateAnchors(softAndSelfCase).map((e) => e.code);
	assert.ok(badCodes.includes('SOFT_EXPECTATION'), '必须拦截软预期');
	assert.ok(badCodes.includes('SELF_INJECT_ONLY'), '必须拦截只断言自行注入信号的伪闭环');

	// 4. 导出待完善项（deferred_items）与依据说明回填 PRD 章节
	const sampleCases = [{
		case_id: 'C-EXP',
		point_id: 'T-0001',
		title: '存储查看',
		type: '界面显示',
		priority: 'P1',
		steps: ['1. 在设置屏观察【容量】'],
		expected: '1. 显示容量',
		deferred_items: [{ field: 'expected_items[0]', reason: 'PRD 未给出单位' }],
		basis: '依据测试点 T-0001、事实 F-0001'
	}];
	attachPrdTaxonomy(sampleCases, {
		points: { items: [{ point_id: 'T-0001', fact_refs: ['F-0001'] }] },
		facts: { items: [{ fact_id: 'F-0001', evidence_refs: ['E-10'] }] },
		evidenceItems: [
			{ id: 'E-10', source: 'prd/spec.pdf', location: '5. 系统设置 / 5.1 存储空间', text: '查看存储容量' }
		]
	});
	assert.equal(sampleCases[0].prd_clause, '5.1');
	assert.ok(sampleCases[0].prd_location.includes('5.1 存储空间'));
	const xlsxFile = await exportCases(tmp, 'P-TEST', sampleCases, '系统设置', 'test-hard', '', 1);
	assert.ok(fs.existsSync(xlsxFile), '必须成功导出 Excel');

	// 5. 文档编号不误报为 unknown_signal；suggestSignals 只读候选；通用场所词不报 STEP_NO_PLACE；deferred 隔离
	const docIdCase = {
		case_id: 'C-DOC',
		steps: ['1. 在测试环境中确认 FTR_812 与 REQ_001 需求状态正常', '2. 在系统电源处执行上电启动'],
		expected: '1. 状态正常',
		deferred_items: [{ id: 'd1', object: 'Missing_SigName', target: '待确认', unresolved: 'DBC 缺失' }]
	};
	const docAudit = auditCase(docIdCase, dbc);
	assert.ok(!docAudit.some((r) => r.signal === 'FTR_812' || r.signal === 'REQ_001'), '全大写前缀+数字文档编号不得误报为 unknown_signal');
	assert.ok(docAudit.some((r) => r.field === 'deferred' && r.status === 'unknown_signal'), 'deferred 字段仍可审计但应标记为 deferred 供下游豁免');
	const cands = suggestSignals(dbc, 'vSig_TwoBit', 3);
	assert.ok(cands.some((c) => c.includes('Sig_TwoBit@MSG_DEMO')), 'suggestSignals 应返回去前缀后的只读候选');
	const placeCase = structureCase({
		case_id: 'C-PLACE',
		steps: ['在系统电源处执行上电启动', '在测试环境中恢复连接'],
		expected_items: []
	});
	assert.ok(!validateAnchors(placeCase).some((e) => e.code === 'STEP_NO_PLACE'), '通用测试场所词不应误报 STEP_NO_PLACE');

	// 6. DBC_SIGNAL_MISSING finding 同步写入 逐条发现 与 待完善项（同一信号不重复堆叠）
	const syncCases = [
		{ case_id: 'C-SYNC-1', point_id: 'T-1', title: '缺失信号', steps: ['1. 观察'], expected: '1. 正常', deferred_items: [] },
		{ case_id: 'C-SYNC-2', point_id: 'T-2', title: '已有说明', steps: ['1. 观察'], expected: '1. 正常', gaps: ['已有记录 CCM_usagemode 待确认'] }
	];
	const decisions = {
		'C-SYNC-1': { conclusion: '待评审', comment: '', reviewer: '', findings: [{ code: 'DBC_SIGNAL_MISSING', field: 'step', message: '当前 DBC 没有信号 CCM_usagemode（PRD 提及但当前 DBC 未定义，需与通信确认）' }] },
		'C-SYNC-2': { conclusion: '待评审', comment: '', reviewer: '', findings: [{ code: 'DBC_SIGNAL_MISSING', field: 'step', message: '当前 DBC 没有信号 CCM_usagemode（PRD 提及但当前 DBC 未定义，需与通信确认）' }] }
	};
	const exportedSync = applyReviewExport(syncCases, decisions, true).items;
	const syncXlsx = await exportCases(tmp, 'P-SYNC', exportedSync, '仪表', 'test-sync', '', 1);
	const wbSync = parseXlsx(fs.readFileSync(syncXlsx));
	const [syncHdr, ...syncRows] = wbSync[0].rows;
	const findIdx = syncHdr.indexOf('逐条发现');
	const gapIdx = syncHdr.indexOf('待完善项');
	assert.ok(String(syncRows[0][findIdx]).includes('DBC_SIGNAL_MISSING') && String(syncRows[0][gapIdx]).includes('CCM_usagemode'), '逐条发现与待完善项须同步包含 DBC_SIGNAL_MISSING');
	assert.equal(String(syncRows[1][gapIdx]).match(/CCM_usagemode/g)?.length, 1, '待完善项已包含同信号时不得重复堆叠');

	console.log('test-hard-gates ok');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
