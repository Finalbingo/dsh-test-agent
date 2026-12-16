/**
 * B2.5～B6 遗留缺陷与生产主链路综合集成验收测试（P0-01～P0-06 + P1-8.1～8.3 + 额外自审新样本）。
 * 全部基于 os.tmpdir() 临时隔离目录 + Mock LLM + 真实 index.js HTTP 服务运行，绝不触碰真实 G207 数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { apply } from '../index.js';
import { targetsSemanticallyEquivalent, auditCaseNumerics, computeEquivalenceDigest } from '../numeric-audit.js';
import { buildSignalIndex, suggest as suggestBindings, reject as rejectBinding, loadBindings } from '../bindings.js';
import { acquire, verifyLockOwner } from '../lock.js';
import { commitWithLockGuard } from '../artifact-commit.js';
import { save as saveArtifact, load as loadArtifact, digestOf } from '../artifacts.js';
import { parseXlsx } from '../parsers/xlsx.js';
import { withModule } from '../scope.js';
import { frozenModel } from '../ecsm.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-prod-p0-'));

// =========================================================================
// 1. P0-01 & P1-8.1/8.2 成对纯函数与边界测试
// =========================================================================
console.log('=== [1] P0-01 数值位置顺序、时间点、量纲与 P1-8.1/8.2 校验 ===');
{
	assert.equal(targetsSemanticallyEquivalent('从1变为2', '从2变为1').ok, false, '从1变为2 与 从2变为1 必须拦截');
	assert.equal(targetsSemanticallyEquivalent('先显示1秒再显示2秒', '先显示2秒再显示1秒').ok, false, '时间顺序反转必须拦截');
	assert.equal(targetsSemanticallyEquivalent('保持3秒后显示5秒', '保持5秒后显示3秒').ok, false, '时序角色反转必须拦截');
	assert.equal(targetsSemanticallyEquivalent('06:30切换', '30:06切换').ok, false, '时间点 06:30 vs 30:06 必须拦截');
	assert.equal(targetsSemanticallyEquivalent('≤5秒', '≤5').ok, false, '量纲丢失 ≤5秒 vs ≤5 必须拦截');
	assert.equal(targetsSemanticallyEquivalent('1.5秒', '1500毫秒').ok, true, '对应位置同量纲合法换算 1.5秒 vs 1500毫秒 必须放行');
	assert.equal(targetsSemanticallyEquivalent('闪1次后闪1次', '闪1次').ok, false, '重复数值删减必须拦截');
	assert.equal(targetsSemanticallyEquivalent('先1再2再1', '先1再1再2').ok, false, '重复数值位置变化必须拦截');
	// 额外自审新样本：中文区间翻转
	assert.equal(targetsSemanticallyEquivalent('从20%调至80%', '从80%调至20%').ok, false, '中文百分比区间翻转必须拦截');

	// P1-8.1：0%~100% 拒绝任意文字 9999%，允许合法步长 101%
	const ptRange = { point_id: 'T-RNG', expected: '支持 0%~100%', source: { quote: '支持 0%~100%' } };
	const bad9999 = {
		case_id: 'C-9999', point_id: 'T-RNG',
		expected_items: [{ id: 'e1', object: '输入', target: '输入 9999%', kind: 'test_input', numeric_role: 'boundary_input', boundary_basis: '任意越界输入测试' }]
	};
	assert.ok(auditCaseNumerics(bad9999, ptRange).findings.some((f) => f.code === 'NUMBER_UNSUPPORTED'), 'P1-8.1: 0%~100% 填 9999% + 任意文字必须拦截');
	const ok101 = {
		case_id: 'C-101', point_id: 'T-RNG',
		expected_items: [{ id: 'e1', object: '输入', target: '输入 101%', kind: 'test_input', numeric_role: 'boundary_input', boundary_basis: '上限+1%' }]
	};
	assert.equal(auditCaseNumerics(ok101, ptRange).findings.length, 0, 'P1-8.1: 合法步长 101% 应放行');

	// P1-8.2：人工等价裁决缺版本/改目标拦截，完整有效裁决放行
	const decMissingVer = [{ obligation_id: 'OB-1', expected_target: '原目标', actual_target: '同义目标', approved: true, reviewer: 'qa', basis: '人工确认' }];
	assert.equal(targetsSemanticallyEquivalent('原目标', '同义目标', {
		obligationId: 'OB-1', evidenceVersion: 'v1', equivalenceDecisions: decMissingVer
	}).ok, false, 'P1-8.2: 缺 evidence_version 的人工等价裁决不得放行');

	const decTargetMismatch = [{ obligation_id: 'OB-1', expected_target: '原目标', actual_target: '旧目标', evidence_version: 'v1', approved: true, reviewer: 'qa', basis: '人工确认' }];
	assert.equal(targetsSemanticallyEquivalent('原目标', '新目标', {
		obligationId: 'OB-1', evidenceVersion: 'v1', equivalenceDecisions: decTargetMismatch
	}).ok, false, 'P1-8.2: 目标变更后旧裁决不得放行');

	const decValid = [{
		obligation_id: 'OB-1', expected_target: '原目标', actual_target: '同义目标',
		evidence_version: 'v1', approved: true, decided_by: 'human', reviewer: 'qa', basis: '语义等价确认',
		content_digest: computeEquivalenceDigest({ obligation_id: 'OB-1', evidence_version: 'v1', expected_target: '原目标', actual_target: '同义目标' })
	}];
	assert.equal(targetsSemanticallyEquivalent('原目标', '同义目标', {
		obligationId: 'OB-1', evidenceVersion: 'v1', equivalenceDecisions: decValid
	}).ok, true, 'P1-8.2: 完整绑定版本与裁决依据的等价裁决应放行');
}

// =========================================================================
// 2. P0-04 协议来源隔离与人工拒绝幂等
// =========================================================================
console.log('=== [2] P0-04 跨目录同名协议隔离与人工拒绝幂等 ===');
{
	const pDir = path.join(root, 'projects', 'P-dbc-iso');
	await fs.mkdir(path.join(pDir, 'enabled'), { recursive: true });
	await fs.mkdir(path.join(pDir, 'disabled'), { recursive: true });
	await fs.writeFile(path.join(pDir, 'enabled', 'main.dbc'), 'BO_ 256 MSG_EN: 8 ECU\n SG_ Sig_Enabled : 0|8@1+ (1,0) [0|10] "" Vector__XXX\n', 'utf8');
	await fs.writeFile(path.join(pDir, 'disabled', 'main.dbc'), 'BO_ 512 MSG_DIS: 8 ECU\n SG_ Sig_Disabled : 0|8@1+ (1,0) [0|10] "" Vector__XXX\n', 'utf8');

	const idxOnlyEn = buildSignalIndex(pDir, { enabledSources: ['enabled/main.dbc'] });
	assert.ok(idxOnlyEn.index.has('sigenabled'), '已启用目录的信号必须入索引');
	assert.equal(idxOnlyEn.index.has('sigdisabled'), false, '未启用同名目录信号绝不得污染索引');

	const idxEmpty = buildSignalIndex(pDir, { enabledSources: [] });
	assert.equal(idxEmpty.index.size, 0, '显式空数组 enabledSources: [] 必须返回空索引');

	// 人工拒绝后重跑 suggest 幂等不复绑；DBC 内容变更后标记 version_changed
	const factsDoc = {
		items: [{ fact_id: 'F-01', type: 'signal', statement: '控制信号 Sig_Enabled 状态', signals: ['Sig_Enabled'] }]
	};
	await withModule('M-main', async () => {
		const b1 = suggestBindings(pDir, 'P-dbc-iso', root, factsDoc, { enabledSources: ['enabled/main.dbc'] });
		const sigItem1 = b1.items.find((i) => i.kind === 'signal' && i.subject.name === 'Sig_Enabled');
		assert.equal(sigItem1?.status, 'bound', '首次唯一匹配应 bound');

		rejectBinding(root, 'P-dbc-iso', sigItem1.binding_id);
		const b2 = suggestBindings(pDir, 'P-dbc-iso', root, factsDoc, { enabledSources: ['enabled/main.dbc'] });
		const sigItem2 = b2.items.find((i) => i.kind === 'signal' && i.subject.name === 'Sig_Enabled');
		assert.equal(sigItem2?.status, 'rejected', '同一版本人工拒绝后重跑 suggest 必须保持 rejected');
		assert.equal(sigItem2?.target, null);

		const b3 = suggestBindings(pDir, 'P-dbc-iso', root, factsDoc, { enabledSources: ['enabled/main.dbc'] });
		const sigItem3 = b3.items.find((i) => i.kind === 'signal' && i.subject.name === 'Sig_Enabled');
		assert.equal(sigItem3?.status, 'rejected', '多次重跑 suggest 结果必须幂等保持 rejected');

		// 变更 DBC 内容使版本改变
		await fs.writeFile(path.join(pDir, 'enabled', 'main.dbc'), 'BO_ 256 MSG_EN: 8 ECU\n SG_ Sig_Enabled : 0|8@1+ (1,0) [0|20] "" Vector__XXX\n', 'utf8');
		const b4 = suggestBindings(pDir, 'P-dbc-iso', root, factsDoc, { enabledSources: ['enabled/main.dbc'] });
		const sigItem4 = b4.items.find((i) => i.kind === 'signal' && i.subject.name === 'Sig_Enabled');
		assert.equal(sigItem4?.version_changed, true, '来源版本变更后必须标记 version_changed');
		assert.equal(sigItem4?.needs_review, true, '来源版本变更后必须标记 needs_review');
		assert.notEqual(sigItem4?.status, 'bound', '版本变更后不得静默自动 bound');
	});
}

// =========================================================================
// 3. P0-06 7 种并发与故障注入测试
// =========================================================================
console.log('=== [3] P0-06 锁过期/暂停恢复/并发写入 7 种故障注入验证 ===');
{
	const pId = 'P-lock-p06';
	await withModule('M-main', async () => {
		// 场景 1：同一版本两个提交者 -> 后者抛 VERSION_CONFLICT
		const v1 = await saveArtifact(root, pId, 'cases', { version: 0, items: [{ case_id: 'C-1' }] });
		assert.equal(v1.version, 1);
		const v2 = await saveArtifact(root, pId, 'cases', { version: 1, items: [{ case_id: 'C-1' }, { case_id: 'C-2' }] });
		assert.equal(v2.version, 2);
		await assert.rejects(
			() => saveArtifact(root, pId, 'cases', { version: 1, items: [{ case_id: 'C-OLD' }] }),
			(err) => err?.code === 'VERSION_CONFLICT'
		);

		// 场景 2 & 3 & 4：A 获锁并过 verifyLockOwner 后暂停；模拟锁过期后 B 接管写盘；A 恢复写入被 LOCK_LOST 拦下，磁盘保持 B 的新版
		const lockKey = 'P-lock-p06__M-main';
		const relA = await acquire(root, lockKey, { staleMs: 80, disableHeartbeat: true });
		await verifyLockOwner(root, lockKey, relA.ownerId);
		await new Promise((r) => setTimeout(r, 120)); // A 暂停导致锁过期
		const relB = await acquire(root, lockKey, { staleMs: 80, disableHeartbeat: true });
		const v3 = await commitWithLockGuard({
			dataRoot: root,
			lockKey,
			ownerId: relB.ownerId,
			commit: (lockCheck) => saveArtifact(root, pId, 'cases', { version: 2, items: [{ case_id: 'C-NEW-B' }] }, { lockCheck })
		});
		assert.equal(v3.version, 3);
		await relB();

		// A 恢复提交（即使绕过外层或直接传 lockCheck，均被拦截，且不会覆盖 v3）
		await assert.rejects(
			() => commitWithLockGuard({
				dataRoot: root,
				lockKey,
				ownerId: relA.ownerId,
				commit: (lockCheck) => saveArtifact(root, pId, 'cases', { version: 2, items: [{ case_id: 'C-STALE-A' }] }, { lockCheck })
			}),
			(err) => err?.code === 'LOCK_LOST'
		);
		await relA(); // A 释放不得影响任何新状态
		const diskAfter = await loadArtifact(root, pId, 'cases');
		assert.equal(diskAfter.version, 3);
		assert.deepEqual(diskAfter.items, [{ case_id: 'C-NEW-B' }], '磁盘必须完整保留 B 的新版数据');

		// 场景 4b：心跳续期保护（staleMs=120, heartbeatMs=40，持有 200ms 不应被抢占）
		const relAlive = await acquire(root, lockKey, { staleMs: 120, heartbeatMs: 40 });
		await new Promise((r) => setTimeout(r, 180));
		assert.equal(await verifyLockOwner(root, lockKey, relAlive.ownerId), true, '存活心跳续期应保持锁有效');
		await relAlive();

		// 场景 5：模拟进程异常退出残留锁（不存在的 PID）能被安全接管
		const lockPath = path.join(root, 'locks', `${lockKey}.lock`);
		await fs.mkdir(path.dirname(lockPath), { recursive: true });
		await fs.writeFile(lockPath, JSON.stringify({ pid: 999999, ownerId: 'dead-proc', at: Date.now() }), 'utf8');
		const relTakeover = await acquire(root, lockKey);
		assert.equal(await verifyLockOwner(root, lockKey, relTakeover.ownerId), true);
		await relTakeover();
	});

	// 场景 6：不同模块并发写入互不干扰
	await Promise.all([
		withModule('M-mod1', () => saveArtifact(root, pId, 'points', { version: 0, items: [{ point_id: 'T-M1' }] })),
		withModule('M-mod2', () => saveArtifact(root, pId, 'points', { version: 0, items: [{ point_id: 'T-M2' }] }))
	]);
	const m1Pts = await withModule('M-mod1', () => loadArtifact(root, pId, 'points'));
	const m2Pts = await withModule('M-mod2', () => loadArtifact(root, pId, 'points'));
	assert.equal(m1Pts.items[0].point_id, 'T-M1');
	assert.equal(m2Pts.items[0].point_id, 'T-M2');
}

// =========================================================================
// 4. 真实 HTTP API 全链路集成验证（P0-01 / P0-03 / P0-05 / P1-8.3）
// =========================================================================
console.log('=== [4] 真实服务端 API 全链路验证（P0-01/P0-03/P0-05/P1-8.3） ===');
{
	let llmMode = 'good_order';
	let varMode = 'only_primary';
	const mockLlm = {
		listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
		listModels: () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
		async *stream({ messages }) {
			const text = messages?.[0]?.content?.[0]?.text || '';
			if (text.includes('T-VAR')) {
				const out = varMode === 'only_primary'
					? [{
						point_id: 'T-VAR', variant_id: 'primary', case_role: 'primary',
						title: '变体主路径', precondition: '已上电', basis: '依据 E-0001',
						steps: [{ key: 's1', role: 'action', text: '在【主页面】点击【开关】' }, { key: 's2', role: 'observe', text: '在主页面观察【状态灯】' }],
						expected_items: [{ key: 'e1', assertion_ref: 'A-V1', object: '状态灯', target: '已开启', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0001' }],
						restore_items: [{ id: 'r1', text: '关闭开关', baseline: '关闭', read_back: '确认关闭' }]
					}]
					: [{
						point_id: 'T-VAR', variant_id: 'fallback', case_role: 'fallback',
						title: '变体异常路径', precondition: '已上电', basis: '依据 E-0001',
						steps: [{ key: 's1', role: 'action', text: '在【主页面】点击【开关】' }, { key: 's2', role: 'observe', text: '在主页面观察【告警】' }],
						expected_items: [{ key: 'e1', assertion_ref: 'A-V2', object: '告警', target: '未开启', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0001' }],
						restore_items: [{ id: 'r1', text: '关闭开关', baseline: '关闭', read_back: '确认关闭' }]
					}];
				yield { type: 'text-delta', text: JSON.stringify({ cases: out }) };
				yield { type: 'finish', reason: { kind: 'stop' } };
				return;
			}
			const targetText = llmMode === 'good_order' ? '从1变为2' : '从2变为1';
			const out = [{
				point_id: 'T-ORD',
				title: '数值顺序验证用例',
				precondition: '系统就绪',
				steps: [{ key: 's1', role: 'action', text: '在【主页面】点击【切换按钮】' }, { key: 's2', role: 'observe', text: '在主页面观察【计数器】' }],
				expected_items: [{ key: 'e1', assertion_ref: 'A-ORD', object: '计数器', target: targetText, kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0001' }],
				restore_items: [{ id: 'r1', text: '复位计数器', baseline: '1', read_back: '确认归1' }]
			}];
			yield { type: 'text-delta', text: JSON.stringify({ cases: out }) };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};

	const routes = new Map();
	const ctx = {
		get: (n) => (n === 'llm' ? mockLlm : undefined),
		effect: (fn) => fn(),
		webServer: { register: (r) => routes.set(r.path, r.handler) }
	};
	apply(ctx, { dataDir: root, legacyRoot: false });
	const srv = http.createServer(async (req, res) => {
		const url = new URL(req.url, 'http://127.0.0.1');
		const handler = routes.get(url.pathname);
		if (!handler) { res.statusCode = 404; res.end(); return; }
		await handler(req, res);
	});
	await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
	const port = srv.address().port;
	const base = `http://127.0.0.1:${port}`;
	const api = async (action, payload = {}) => {
		const resp = await fetch(`${base}/cts/api`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ action, ...payload })
		});
		return await resp.json();
	};
	const runChat = async (payload) => {
		const resp = await fetch(`${base}/cts/api/generate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload)
		});
		return await resp.text();
	};

	try {
		const projId = 'P-api-p0';
		const mod = 'M-main';
		const projDir = path.join(root, 'projects', projId);
		await fs.mkdir(path.join(projDir, 'enabled'), { recursive: true });
		await fs.writeFile(path.join(projDir, 'enabled', 'bus.dbc'), 'BO_ 256 MSG_A: 8 ECU\n SG_ Sig_Status : 0|8@1+ (1,0) [0|10] "" Vector__XXX\n', 'utf8');
		await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify({
			id: projId, name: '真实API集成',
			modules: [{ id: mod, name: '主模块' }],
			quality: { capabilities: ['protocol'], sources: { dbc: 'enabled/bus.dbc' }, export_template: 'standard' }
		}), 'utf8');

		// P1-8.3：测试 project.update 配置 execution 模板（纯文本+协议项目先关闭设计图证要求以便验证完整冻结）
		const upRes = await api('project.update', { project: projId, quality: { export_template: 'execution', design_evidence_applicable: false } });
		assert.equal(upRes.ok, true, `project.update 必须允许 export_template: execution，实际：${JSON.stringify(upRes)}`);

		// 准备基线产物：evidence / facts / outline / points
		await withModule(mod, async () => {
			await fs.mkdir(path.join(root, 'evidence', projId), { recursive: true });
			await fs.writeFile(path.join(root, 'evidence', projId, 'index.json'), JSON.stringify({
				version: 1,
				items: [{ id: 'E-0001', kind: 'prd', source: 'PRD.md', location: '1.1', text: '计数器从1变为2' }]
			}), 'utf8');
			const factsSaved = await saveArtifact(root, projId, 'facts', { version: 0, items: [{ fact_id: 'F-01', type: 'criterion', statement: '计数器从1变为2', evidence_refs: ['E-0001'] }] });
			await saveArtifact(root, projId, 'features', { version: 0, items: [{ feature_id: 'FEAT-1', name: '计数器', fact_refs: ['F-01'] }] });
			await saveArtifact(root, projId, 'contracts', {
				version: 0,
				items: [{
					contract_id: 'CT-1', feature_id: 'FEAT-1', title: '计数器跳变', status: 'approved',
					condition: '系统就绪', trigger: '点击切换按钮', expected: '计数器从1变为2',
					fact_refs: ['F-01'], evidence_refs: ['E-0001']
				}]
			});
			const ecsmRes = await api('ecsm.freeze', { project: projId, module: mod });
			assert.equal(ecsmRes.ok, true, `ecsm.freeze 必须成功: ${JSON.stringify(ecsmRes)}`);
			const ecsmDigest = frozenModel(root, projId)?.digest || ecsmRes?.state?.digest || null;
			assert.ok(ecsmDigest, 'ecsmDigest 不能为空');
			const ol = await saveArtifact(root, projId, 'outline', {
				version: 0,
				items: [{
					status: 'approved',
					source_ecsm_digest: ecsmDigest,
					items: [{
						scenario_id: 'SC-ORD', required: true,
						expected_items: [{ id: 'A-ORD', obligation_id: 'OB-ORD', object: '计数器', target: '从1变为2', kind: 'ui_immediate' }]
					}]
				}]
			});
			await saveArtifact(root, projId, 'points', {
				version: 0,
				meta: { source_outline_digest: ol.digest, source_ecsm_digest: ecsmDigest, source_facts_digest: factsSaved.digest },
				items: [{
					point_id: 'T-ORD', requirement: '计数器跳变', condition: '系统就绪', action: '点击切换按钮',
					expected: '计数器从1变为2', fact_refs: ['F-01'], scenario_refs: ['SC-ORD'],
					classification: 'required', review_status: 'approved',
					source: { evidence_id: 'E-0001', quote: '计数器从1变为2', version: 'v1' },
					expected_items: [{ id: 'A-ORD', obligation_id: 'OB-ORD', object: '计数器', target: '从1变为2', kind: 'ui_immediate' }]
				}]
			});
		});

		// A. P0-01 反例链路：「从2变为1」-> 生成阶段拦截 + 独立存量注入确保审批/导出/冻结必拦（禁止跳过断言）
		llmMode = 'bad_order';
		await runChat({ project: projId, module: mod, kind: 'cases', draft: false, replace: true });
		const badLoad = await api('artifacts.load', { project: projId, module: mod });
		const badCasesGen = badLoad.state?.cases?.items || badLoad.cases?.items || [];
		assert.equal(badCasesGen.length, 0, '生成阶段应已拦截「从2变为1」');

		// 独立存量注入错误用例，强制验证审批、正式导出、交付包与冻结全链路必拦
		await withModule(mod, async () => {
			const curPts = await loadArtifact(root, projId, 'points');
			const curCases = await loadArtifact(root, projId, 'cases');
			await saveArtifact(root, projId, 'cases', {
				version: curCases.version,
				meta: { source_points_digest: digestOf(curPts.items), source_ecsm_digest: frozenModel(root, projId)?.digest || null },
				items: [{
					case_id: 'C-BAD-INJ', point_id: 'T-ORD', title: '存量数值反转反例', precondition: '系统就绪', structured: true,
					basis: '依据 E-0001',
					step_items: [{ id: 's1', role: 'action', text: '在【主页面】点击【切换按钮】' }, { id: 's2', role: 'observe', text: '在主页面观察【计数器】' }],
					steps: ['S01. 在【主页面】点击【切换按钮】', 'S02. 在主页面观察【计数器】'],
					expected: 'S02-1. 计数器：从2变为1',
					expected_items: [{ id: 'e1', assertion_ref: 'A-ORD', object: '计数器', target: '从2变为1', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }],
					restore_items: [{ id: 'r1', text: '复位计数器', baseline: '1', read_back: '确认归1' }]
				}]
			});
		});
		const appBad = await api('artifact.approve', { project: projId, module: mod, kind: 'cases', id: 'C-BAD-INJ' });
		assert.equal(appBad.ok, false, 'P0-01: 从2变为1 绝不允许通过单条审批');
		const batchBad = await api('artifact.approveBatch', { project: projId, module: mod, kind: 'cases', scope: 'all_pending' });
		assert.equal(batchBad.state?.approved?.includes('C-BAD-INJ'), false, 'P0-01: 从2变为1 绝不允许通过批量审批');
		const expExecBad = await api('artifacts.export', { project: projId, module: mod, export_mode: 'approved_execution' });
		assert.equal(expExecBad.state?.export_mode, 'approved_execution');
		assert.equal(expExecBad.state?.count, 0, 'P0-01: 从2变为1 不得进入 approved_execution 单表导出');
		const bundleExecBad = await api('artifacts.exportBundle', { project: projId, module: mod, export_mode: 'approved_execution' });
		assert.equal(bundleExecBad.state?.export_mode, 'approved_execution');
		assert.equal(bundleExecBad.state?.count, 0, 'P0-01: 从2变为1 不得进入 approved_execution 交付包');
		const freezeBad = await api('package.freeze', { project: projId, module: mod });
		assert.equal(freezeBad.ok, false, 'P0-01: 从2变为1 绝不允许通过 package.freeze');

		// B. P0-01 正例链路：「从1变为2」-> 生成 -> 人工签收 -> approved_execution -> package.freeze -> exportBundle -> 冻结后复导一致
		llmMode = 'good_order';
		const goodSse = await runChat({ project: projId, module: mod, kind: 'cases', draft: false, replace: true });
		const goodLoad = await api('artifacts.load', { project: projId, module: mod });
		const goodCase = (goodLoad.state?.cases?.items || goodLoad.cases?.items || [])[0];
		assert.ok(goodCase, `正例应生成用例，goodLoad=${JSON.stringify(goodLoad).slice(0, 300)}`);
		// 为正例挂上合法 PNG 图证，验证完整图文冻结与交付包导出
		const pngHex = 'b'.repeat(64);
		const pngRel = `design/case-images/${pngHex}.png`;
		await fs.mkdir(path.join(projDir, 'design', 'case-images'), { recursive: true });
		await fs.writeFile(path.join(projDir, pngRel), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=', 'base64'));
		await withModule(mod, async () => {
			const cDoc = await loadArtifact(root, projId, 'cases');
			const target = cDoc.items[0];
			target.image_refs = [
				{ role: '操作定位', step_id: target.step_items[0].id, file: pngRel },
				{ role: '操作定位', step_id: target.step_items[1].id, file: pngRel },
				{ role: '预期界面参考', step_id: target.step_items[1].id, file: pngRel }
			];
			const { items, version, updatedAt, digest, ...meta } = cDoc;
			await saveArtifact(root, projId, 'cases', { version, items, meta });
		});
		const signoff = await api('review.humanSignoff', {
			project: projId, module: mod, kind: 'cases',
			scope: 'ids', ids: [goodCase.case_id],
			reviewer: 'qa-lead', comment: '依据 E-0001 人工复核通过'
		});
		assert.equal(signoff.ok, true, `正例人工签收应成功: ${JSON.stringify(signoff)}`);
		assert.ok(signoff.state?.approved?.includes(goodCase.case_id), `正例必须签收批准: ${JSON.stringify(signoff)}`);
		const expExecGood = await api('artifacts.export', { project: projId, module: mod, export_mode: 'approved_execution' });
		assert.equal(expExecGood.ok, true, `正例 approved_execution 导出应成功: ${JSON.stringify(expExecGood)}`);
		assert.equal(expExecGood.state.export_mode, 'approved_execution');
		assert.equal(expExecGood.state.count, 1, '正例单表正式导出必须为 1 条');
		const expParsed = parseXlsx(fsSync.readFileSync(expExecGood.state.file));
		assert.equal(expParsed.find((s) => s.name === '测试用例').rows.length - 1, 1);

		const freezeGood = await api('package.freeze', { project: projId, module: mod });
		assert.equal(freezeGood.ok, true, `正例 package.freeze 必须成功: ${JSON.stringify(freezeGood)}`);
		const bundleGood = await api('artifacts.exportBundle', { project: projId, module: mod, export_mode: 'approved_execution' });
		assert.equal(bundleGood.ok, true, `正例 exportBundle 必须成功: ${JSON.stringify(bundleGood)}`);
		assert.equal(bundleGood.state.export_mode, 'approved_execution');
		assert.equal(bundleGood.state.count, 1, '正例正式交付包必须为 1 条');
		// 验证冻结后再次导出单表仍为 1 条且内容一致
		const expAfterFreeze = await api('artifacts.export', { project: projId, module: mod, export_mode: 'approved_execution' });
		assert.equal(expAfterFreeze.state.count, 1, '冻结后再次导出正式单表仍必须为 1 条');
		const bundleJson = JSON.parse(await fs.readFile(bundleGood.state.json, 'utf8'));
		const bundleHtml = await fs.readFile(bundleGood.state.html, 'utf8');
		const bundleMd = await fs.readFile(bundleGood.state.md, 'utf8');
		const bundleXlsx = parseXlsx(fsSync.readFileSync(bundleGood.state.xlsx)).find((s) => s.name === '测试用例');
		assert.deepEqual(bundleJson.cases.items.map((c) => c.case_id), [goodCase.case_id]);
		// 独立正确答案核对四种实际文件业务内容（标题、前置、步骤、预期、恢复）
		const bRow = bundleXlsx.rows[1];
		const bHeaders = bundleXlsx.rows[0];
		const colVal = (...names) => {
			for (const n of names) {
				const idx = bHeaders.indexOf(n);
				if (idx >= 0) return bRow[idx];
			}
			return '';
		};
		assert.equal(colVal('用例标题'), '数值顺序验证用例');
		assert.equal(colVal('前置条件'), '系统就绪');
		assert.ok(colVal('执行步骤', '操作步骤').includes('点击【切换按钮】') && colVal('执行步骤', '操作步骤').includes('观察【计数器】'));
		assert.ok(colVal('预期结果').includes('计数器：从1变为2'));
		assert.ok(colVal('恢复步骤').includes('复位计数器'));
		assert.equal(bundleJson.cases.items[0].title, '数值顺序验证用例');
		assert.ok(bundleJson.cases.items[0].expected.includes('计数器：从1变为2'));
		assert.ok(bundleHtml.includes('数值顺序验证用例') && bundleHtml.includes('计数器：从1变为2') && bundleHtml.includes('复位计数器'));
		assert.ok(bundleMd.includes('数值顺序验证用例') && bundleMd.includes('计数器：从1变为2') && bundleMd.includes('复位计数器'));

		// C. P0-03 真实 API：cases.decorate 中 alignObligationsWithSources 补入信号且纯 UI 保留空；auditFigureRefs 过滤过期图证
		await api('project.update', { project: projId, quality: { design_evidence_applicable: true } });
		await withModule(mod, async () => {
			await saveArtifact(root, projId, 'bindings', {
				version: 0,
				items: [{
					binding_id: 'B-01', kind: 'signal', status: 'bound', decided_by: 'human',
					subject: { name: 'Sig_Status', fact_ids: ['F-SIG'] },
					target: { name: 'Sig_Status', message: 'MSG_A', message_id: '0x100', transmitter: 'ECU', source: 'bus.dbc', source_rel: 'enabled/bus.dbc' }
				}]
			});
			const curCases = await loadArtifact(root, projId, 'cases');
			await saveArtifact(root, projId, 'cases', {
				version: curCases.version,
				items: [
					{ ...goodCase, case_id: 'C-SIG', expected_items: [{ id: 'e1', kind: 'can_feedback', signal: 'Sig_Status', object: 'Sig_Status', target: '1' }], signals: [] },
					{ ...goodCase, case_id: 'C-UI-ONLY', signals: [], image_refs: [{ role: '预期界面参考', step_id: 's-deleted', file: 'design/case-images/' + 'a'.repeat(64) + '.png' }] }
				]
			});
		});
		await api('cases.decorate', { project: projId, module: mod });
		const decLoad = await api('artifacts.load', { project: projId, module: mod });
		const decState = decLoad.state || decLoad;
		const decSig = decState.cases.items.find((c) => c.case_id === 'C-SIG');
		const decUi = decState.cases.items.find((c) => c.case_id === 'C-UI-ONLY');
		assert.ok(decSig.signals.includes('Sig_Status'), 'P0-03: 真实 cases.decorate 应经三源对齐补入 Sig_Status');
		assert.deepEqual(decUi.signals, [], 'P0-03: 纯 UI 用例 signals[] 必须保持为空');
		assert.ok(decState.delivery?.gaps?.['C-UI-ONLY']?.length > 0, 'P0-03: 不存在 step_id 的错位图证不得充当有效图证');

		// D. P0-05 真实生成 API 变体级断点续跑
		const varProj = 'P-var-p05';
		await fs.mkdir(path.join(root, 'projects', varProj), { recursive: true });
		await fs.writeFile(path.join(root, 'projects', varProj, 'project.json'), JSON.stringify({
			id: varProj, name: '变体续跑测试', modules: [{ id: mod, name: '主模块' }]
		}), 'utf8');
		await withModule(mod, async () => {
			await saveArtifact(root, varProj, 'facts', { version: 0, items: [{ fact_id: 'F-V', type: 'rule', statement: '开关规则', evidence_refs: ['E-0001'] }] });
			await saveArtifact(root, varProj, 'points', {
				version: 0,
				items: [{
					point_id: 'T-VAR', requirement: '多变体开关', condition: '已上电', action: '点击开关',
					expected: '开启或告警', fact_refs: ['F-V'], classification: 'required', review_status: 'approved',
					variants: ['primary', 'fallback']
				}]
			});
		});
		varMode = 'only_primary';
		const sse1 = await runChat({ project: varProj, module: mod, kind: 'cases', replace: true });
		assert.ok(!sse1.includes('"status":"completed"'), 'P0-05: 缺少 fallback 变体时 run.end 不得标记为 completed');
		assert.ok(sse1.includes('"variant_id":"fallback"'), 'P0-05: run.end 必须报告缺失的 fallback 变体');

		varMode = 'only_fallback';
		const sse2 = await runChat({ project: varProj, module: mod, kind: 'cases' });
		assert.ok(sse2.includes('"status":"completed"'), `P0-05: 续跑补齐 fallback 变体后应标记 completed，实际 SSE: ${sse2.slice(-400)}`);
		const varLoad = await api('artifacts.load', { project: varProj, module: mod });
		const varItems = (varLoad.state || varLoad).cases.items;
		assert.equal(varItems.length, 2, '续跑后 primary 与 fallback 应均在 cases 中且互不覆盖');
	} finally {
		await new Promise((resolve) => srv.close(resolve));
	}
}

console.log('ALL P0/P1 PRODUCTION INTEGRATION TESTS PASSED');
await fs.rm(root, { recursive: true, force: true });
