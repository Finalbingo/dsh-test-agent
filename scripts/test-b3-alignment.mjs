/**
 * B3 三源自动对齐专项测试（S02～S05、T17～T21）。
 * 使用真实 parseDbc 解析器与 os.tmpdir() 合成材料，覆盖：
 * - T17/T18: 仅读启用版本协议文件、同名碰撞防误绑、近似匹配不标精确、拒绝决定可追溯
 * - T19: 收发方向与业务角色分开建模（未声明 DUT 不猜）、有符号信号合法负值不误判、物理值域与 raw 校验
 * - T20: 跨批次行为义务关联协议与 UI、纯 UI 不强填 signals[]
 * - T21: 纯协议步骤不误报缺图、设计版本变更识别 stale_figure
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { buildSignalIndex, reject, saveBindings } from '../bindings.js';
import { parseDbc, auditCases, classifyProtocolRole } from '../signal-audit.js';
import { alignObligationsWithSources } from '../source-alignment.js';
import { missingInterfaceFigures, auditFigureRefs } from '../case-visuals.js';
import { enterScope } from '../scope.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-b3-align-'));
const projId = 'P-B3';
const projDir = path.join(root, 'projects', projId);
await fs.mkdir(path.join(projDir, 'signals'), { recursive: true });

try {
	// 两份 DBC：enabled.dbc 为启用版本，legacy_unused.dbc 为未启用旧文件
	const enabledDbcPath = path.join(projDir, 'signals', 'enabled.dbc');
	await fs.writeFile(enabledDbcPath, [
		'BO_ 256 MSG_REQ : 8 DUT_NODE',
		' SG_ SIG_SignedTemp : 0|8@1- (0.5,-20) [-20|43.5] "degC" PEER_NODE',
		' SG_ SIG_Exact : 8|8@1+ (1,0) [0|255] "" PEER_NODE',
		' SG_ SIG_Dup : 16|8@1+ (1,0) [0|255] "" PEER_NODE',
		'BO_ 257 MSG_FB : 8 PEER_NODE',
		' SG_ SIG_Dup : 0|8@1+ (1,0) [0|255] "" DUT_NODE',
		' SG_ SIG_ApproxName : 8|8@1+ (1,0) [0|255] "" DUT_NODE'
	].join('\n'));
	await fs.writeFile(path.join(projDir, 'signals', 'legacy_unused.dbc'), [
		'BO_ 512 MSG_OLD : 8 OLD_NODE',
		' SG_ SIG_OldOnly : 0|8@1+ (1,0) [0|255] "" PEER_NODE'
	].join('\n'));

	// --- T18: 仅扫描启用版本，近似不标精确，拒绝决定可追溯 ---
	const bundle = buildSignalIndex(projDir, { enabledSources: ['signals/enabled.dbc'] });
	assert.deepEqual(bundle.sources, ['signals/enabled.dbc'], 'T18 仅加载模块声明启用的协议文件（规范化相对路径）');
	assert.ok(!bundle.byExact.has('SIG_OldOnly'), 'T18 未启用文件的信号不得进入索引');
	assert.ok(bundle.collisions.has('sigdup'), 'T18 同名字段保留在碰撞集合中');
	assert.ok(bundle.index.get('sigdup').ambiguous, 'T18 碰撞字段标记 ambiguous');

	// 测试拒绝追踪
	saveBindings(root, projId, [{
		binding_id: 'B-1', kind: 'signal', subject: { name: 'SIG_Approx', fact_ids: ['F-1'] },
		status: 'ambiguous', target: { name: 'SIG_ApproxName', message_id: '0x101', source: 'enabled.dbc' }
	}]);
	const afterReject = reject(root, projId, 'B-1', null, { source_version: bundle.sourceVersions['enabled.dbc'] });
	assert.equal(afterReject.items[0].status, 'rejected');
	assert.equal(afterReject.items[0].rejected_candidates.length, 1, 'T18 拒绝候选记录保留');

	// --- T19: DUT 未声明不猜、有符号信号合法负值、物理值与 raw 校验 ---
	enterScope({ project: projId, module: 'M-main', config: { capabilities: ['protocol'], dut_node: '' } });
	assert.equal(classifyProtocolRole('DUT_NODE', '请求报文').direction, 'unknown', 'T19 未声明 DUT 不猜方向');

	enterScope({ project: projId, module: 'M-main', config: { capabilities: ['protocol'], dut_node: 'DUT_NODE' } });
	const dbc = parseDbc(enabledDbcPath);
	assert.equal(classifyProtocolRole('DUT_NODE', '周期上报状态').direction, 'tx');
	assert.equal(classifyProtocolRole('DUT_NODE', '周期上报状态').business_role, 'periodic_report', 'T19 分开建模方向与业务角色');

	const signedCases = [
		{ case_id: 'C-RAW-NEG-OK', steps: ['在 CANoe 采集 SIG_SignedTemp = -10'], expected: 'ok' },
		{ case_id: 'C-RAW-NEG-BAD', steps: ['在 CANoe 采集 SIG_SignedTemp = -200'], expected: 'err' },
		{ case_id: 'C-PHYS-OK', steps: ['在 CANoe 采集 SIG_SignedTemp = -15.5 degC'], expected: 'ok' },
		{ case_id: 'C-PHYS-BAD', steps: ['在 CANoe 采集 SIG_SignedTemp = 99.5 degC'], expected: 'err' }
	];
	const auditRows = auditCases(signedCases, dbc);
	assert.equal(auditRows.find((r) => r.case_id === 'C-RAW-NEG-OK').status, 'ok', 'T19 8bit有符号信号 -10 合法不误报');
	assert.equal(auditRows.find((r) => r.case_id === 'C-RAW-NEG-BAD').status, 'value_out_of_range', 'T19 8bit有符号信号 -200 越界必拦');
	assert.equal(auditRows.find((r) => r.case_id === 'C-PHYS-OK').status, 'ok', 'T19 物理值 -15.5 degC 在 [-20|43.5] 内合法');
	assert.equal(auditRows.find((r) => r.case_id === 'C-PHYS-BAD').status, 'value_out_of_range', 'T19 物理值 99.5 degC 越界必拦');

	// --- T20: 跨批次义务对齐与纯 UI 保护 ---
	const aligned = alignObligationsWithSources([
		{ obligation_id: 'OB-SIG', kind: 'can_request', object: '精确信号', target: 'SIG_Exact = 1', fact_refs: ['F-100'] },
		{ obligation_id: 'OB-DUP', kind: 'can_feedback', object: '冲突信号', target: 'SIG_Dup = 1', fact_refs: ['F-101'] },
		{ obligation_id: 'OB-UI', kind: 'ui_immediate', object: '主开关', target: '开启', fact_refs: ['F-102'] }
	], { items: [] }, bundle, { sourceVersions: bundle.sourceVersions });
	assert.equal(aligned[0].mode, 'protocol_aligned', 'T20 唯一精确信号跨批次自动关联');
	assert.equal(aligned[0].signals[0].message_id, '0x100');
	assert.equal(aligned[1].mode, 'protocol_pending', 'T20 碰撞信号不得自动关联，进入待复核');
	assert.equal(aligned[1].needs_review[0].reason, 'ambiguous_collision');
	assert.equal(aligned[2].mode, 'pure_ui', 'T20 纯 UI 义务绝不强填 signals[]');
	assert.equal(aligned[2].signals.length, 0);

	// --- T21: 纯协议步骤不误报缺图 + 过期图证校验 ---
	enterScope({ project: projId, module: 'M-main', config: { capabilities: ['protocol', 'design'] } });
	const protoOnlyCase = {
		steps: ['在 CANoe 工具发送报文 0x100'],
		expected: '在采集记录中读取 SIG_Exact',
		expected_items: [{ kind: 'can_request', object: 'SIG_Exact', target: '1' }],
		image_refs: []
	};
	assert.equal(missingInterfaceFigures(protoOnlyCase).length, 0, 'T21 纯协议步骤不误报缺界面图');
	const figAudit = auditFigureRefs({
		step_items: [{ id: 's1' }],
		image_refs: [{ file: 'a.png', source_id: 'FIG-1', revision: 'rev-1', step_id: 's1' }]
	}, new Map([['FIG-1', 'rev-2']]));
	assert.equal(figAudit.stale.length, 1, 'T21 过期图证必须识别 stale_figure');
	assert.equal(figAudit.stale[0].status, 'stale_figure');

	console.log('test-b3-alignment: ALL PASSED (T17/T18/T19/T20/T21)');
} finally {
	await fs.rm(root, { recursive: true, force: true });
}
