/**
 * CTS-Agent R1 专项反例与生产交付一致性回归测试：
 * 覆盖 R01～R06 全部原始反例、并发故障注入（含 rename 前暂停 5200ms）及 8 个自主扩展反例。
 * 全部基于 os.tmpdir() 临时隔离目录 + Mock HTTP API 运行，绝不修改真实项目数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { apply } from '../index.js';
import { save as saveArtifact, load as loadArtifact, lint, digestOf } from '../artifacts.js';
import { auditCaseNumerics } from '../numeric-audit.js';
import { auditStructuredDisplayDrift } from '../case-structure.js';
import { parseXlsx } from '../parsers/xlsx.js';
import { withModule } from '../scope.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-r1-consistency-'));

try {
	// =====================================================================
	// R02: 结构化判据与展示内容冲突（不含业务反义词表）
	// =====================================================================
	console.log('=== [R02] 结构化判据与展示内容冲突及历史兼容 ===');
	{
		const pt = {
			point_id: 'T-R02', requirement: '开关', condition: '已上电', action: '点击开关',
			expected: '主开关：开启', source: { quote: '主开关：开启', version: 'v1' },
			expected_items: [{ id: 'A-1', obligation_id: 'OB-1', object: '主开关', target: '开启', kind: 'ui_immediate' }]
		};
		const ptMap = new Map([['T-R02', pt]]);
		const validCase = {
			case_id: 'C-R02-OK', point_id: 'T-R02', structured: true, basis: '依据 E-0001',
			step_items: [{ id: 's1', role: 'action', text: '在主页面点击【开关】' }, { id: 's2', role: 'observe', text: '在主页面观察【主开关】' }],
			steps: ['S01. 在主页面点击【开关】', 'S02. 在主页面观察【主开关】'],
			expected: 'S02-1. 主开关：开启',
			expected_items: [{ id: 'e1', assertion_ref: 'A-1', object: '主开关', target: '开启', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }],
			restore_items: [{ id: 'r1', text: '关闭开关' }],
			restore_steps: ['关闭开关']
		};
		assert.equal(auditStructuredDisplayDrift(validCase).length, 0, '正例不应报显示漂移');

		// 1) 开启/关闭展示冲突
		const driftToggle = structuredClone(validCase);
		driftToggle.expected = 'S02-1. 主开关：关闭';
		assert.ok(lint([driftToggle], new Set(['T-R02']), new Set(), ptMap).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED'), '开启/关闭展示冲突必报 DISPLAY_DRIFT_EXPECTED');

		// 2) 数字和单位展示冲突
		const driftNum = structuredClone(validCase);
		driftNum.expected_items[0].target = '≤5秒';
		driftNum.expected = 'S02-1. 主开关：≤500秒';
		assert.ok(auditStructuredDisplayDrift(driftNum).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED'), '数字单位展示冲突必报');

		// 3) 信号方向展示冲突
		const driftDir = structuredClone(validCase);
		driftDir.expected_items[0].target = '周期发送 0x100';
		driftDir.expected = 'S02-1. 主开关：被动接收 0x100';
		assert.ok(auditStructuredDisplayDrift(driftDir).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED'), '方向展示冲突必报');

		// 4) 多判据缺失
		const driftMulti = structuredClone(validCase);
		driftMulti.expected_items.push({ id: 'e2', assertion_ref: 'A-2', object: '指示灯', target: '常亮', kind: 'ui_immediate' });
		assert.ok(auditStructuredDisplayDrift(driftMulti).some((e) => e.code === 'DISPLAY_DRIFT_EXPECTED'), '多判据缺失必报');

		// 5) 多步骤错位（扩展反例 #3）
		const driftStep = structuredClone(validCase);
		driftStep.steps = ['S01. 在主页面观察【主开关】', 'S02. 在主页面点击【开关】'];
		assert.ok(auditStructuredDisplayDrift(driftStep).some((e) => e.code === 'DISPLAY_DRIFT_STEPS'), '步骤顺序错位必报 DISPLAY_DRIFT_STEPS');

		// 6) 恢复步骤漂移（扩展反例 #4）
		const driftRestore = structuredClone(validCase);
		driftRestore.restore_steps = ['保持开启不复位'];
		assert.ok(auditStructuredDisplayDrift(driftRestore).some((e) => e.code === 'DISPLAY_DRIFT_RESTORE'), '恢复展示冲突必报 DISPLAY_DRIFT_RESTORE');

		// 7) 正常格式差异（标点、空白、序号前缀）放行
		const formatDiff = structuredClone(validCase);
		formatDiff.expected = '1. 主开关: 开启 ';
		assert.equal(auditStructuredDisplayDrift(formatDiff).length, 0, '正常标点/前缀格式差异应放行');

		// 8) 历史非结构化用例安全兼容（扩展反例 #6）
		const legacyUnstructured = {
			case_id: 'C-LEGACY', point_id: 'T-R02', structured: false, basis: '依据 E-0001',
			steps: ['在主页面点击【开关】'], expected: '主开关开启'
		};
		assert.equal(auditStructuredDisplayDrift(legacyUnstructured).length, 0, '历史非结构化用例必须安全兼容');
	}

	// =====================================================================
	// R03: 缺失 assertion_ref 或跨点借用禁止绕过
	// =====================================================================
	console.log('=== [R03] 缺失 assertion_ref 与跨点引用拦截 ===');
	{
		const pt = {
			point_id: 'T-R03', requirement: '门锁', expected: '开启',
			expected_items: [{ id: 'A-1', obligation_id: 'OB-1', object: '门锁', target: '开启', kind: 'ui_immediate' }]
		};
		const ptMap = new Map([['T-R03', pt]]);
		const cMissingRef = {
			case_id: 'C-NO-REF', point_id: 'T-R03', structured: true, basis: '依据 E-0001',
			step_items: [{ id: 's1', role: 'action', text: '在主页面点击【按钮】' }, { id: 's2', role: 'observe', text: '在主页面观察【门锁】' }],
			steps: ['S01. 在主页面点击【按钮】', 'S02. 在主页面观察【门锁】'],
			expected: 'S02-1. 门锁：关闭',
			expected_items: [{ id: 'e1', object: '门锁', target: '关闭', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }]
		};
		const errsMissing = lint([cMissingRef], new Set(['T-R03']), new Set(), ptMap);
		assert.ok(errsMissing.some((e) => e.code === 'ASSERTION_REF_MISSING'), 'R03: 删除 assertion_ref 必报 ASSERTION_REF_MISSING');

		// 扩展反例 #7：跨测试点借用不存在于本点的 assertion_ref
		const cCrossRef = structuredClone(cMissingRef);
		cCrossRef.expected_items[0].assertion_ref = 'A-OTHER-PT';
		const errsCross = lint([cCrossRef], new Set(['T-R03']), new Set(), ptMap);
		assert.ok(errsCross.some((e) => e.code === 'ASSERTION_REF_MISMATCH' && e.message.includes('不存在于来源测试点')), 'R03: 跨点借用 assertion_ref 必报 ASSERTION_REF_MISMATCH');

		// 合法辅助观察项（显式 auxiliary: true）允许无 assertion_ref
		const cAux = structuredClone(cMissingRef);
		cAux.step_items = [
			{ id: 's1', role: 'action', text: '在主页面点击【按钮】' },
			{ id: 's2', role: 'observe', text: '在主页面观察【门锁】' },
			{ id: 's3', role: 'observe', text: '在采集工具观察【辅助日志】' }
		];
		cAux.steps = ['S01. 在主页面点击【按钮】', 'S02. 在主页面观察【门锁】', 'S03. 在采集工具观察【辅助日志】'];
		cAux.expected = 'S02-1. 门锁：开启\nS03-1. 辅助日志：记录';
		cAux.expected_items = [
			{ id: 'e1', assertion_ref: 'A-1', object: '门锁', target: '开启', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' },
			{ id: 'e2', auxiliary: true, object: '辅助日志', target: '记录', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's3', evidence_ref: 'E-0001' }
		];
		cAux.restore_items = [{ id: 'r1', text: '复位门锁' }];
		const auxErrs = lint([cAux], new Set(['T-R03']), new Set(), ptMap).filter((e) => e.severity !== 'warning');
		assert.equal(auxErrs.length, 0, `显式辅助观察项允许无 assertion_ref: ${JSON.stringify(auxErrs)}`);
	}

	// =====================================================================
	// R04: 发布锁过期/rename前暂停5200ms/三方并发/活跃阻塞
	// =====================================================================
	console.log('=== [R04] 发布锁 rename 前暂停 5200ms 竞态与三方并发提交 ===');
	{
		const pId = 'P-r04';
		await withModule('M-main', async () => {
			// 反例复现场景：A 在 rename 前暂停 5200ms 且故意强删发布锁，B 提交 v1；A 恢复后必须被原子版本槽拦截，磁盘必须保持 B
			let bResult = null;
			await assert.rejects(
				() => saveArtifact(root, pId, 'cases', { version: 0, items: [{ case_id: 'C-A-OLD' }] }, {
					expectedVersion: 0,
					_testBeforeRename: async ({ pubLock }) => {
						await new Promise((r) => setTimeout(r, 5200));
						// 模拟旧实现超时清理发布锁并由 B 接管写入
						await fs.unlink(pubLock).catch(() => {});
						bResult = await saveArtifact(root, pId, 'cases', { version: 0, items: [{ case_id: 'C-B-NEW' }] }, { expectedVersion: 0 });
					}
				}),
				(err) => err?.code === 'VERSION_CONFLICT' || err?.code === 'LOCK_LOST'
			);
			assert.equal(bResult?.version, 1, 'B 必须成功提交 version=1');
			const disk = await loadArtifact(root, pId, 'cases');
			assert.equal(disk.version, 1);
			assert.deepEqual(disk.items, [{ case_id: 'C-B-NEW' }], 'R04: A 恢复 rename 时必须被阻断，磁盘必须保留 B 的数据');

			// 同版本三方并发提交：最多只有一方成功
			const results = await Promise.allSettled([
				saveArtifact(root, pId, 'points', { version: 0, items: [{ point_id: 'T-1' }] }, { expectedVersion: 0 }),
				saveArtifact(root, pId, 'points', { version: 0, items: [{ point_id: 'T-2' }] }, { expectedVersion: 0 }),
				saveArtifact(root, pId, 'points', { version: 0, items: [{ point_id: 'T-3' }] }, { expectedVersion: 0 })
			]);
			const fulfilled = results.filter((r) => r.status === 'fulfilled');
			const rejected = results.filter((r) => r.status === 'rejected');
			assert.equal(fulfilled.length, 1, '同版本三方并发提交最多只有一方成功');
			assert.equal(rejected.length, 2, '其余两方必须被 VERSION_CONFLICT 拒绝');
			const ptsDisk = await loadArtifact(root, pId, 'points');
			assert.equal(ptsDisk.version, 1);
			assert.deepEqual(ptsDisk.items, fulfilled[0].value.items, '最终磁盘内容必须与唯一成功者一致');
		});
	}

	// =====================================================================
	// R05: 边界输入禁止自填步长绕过 + 多物理量纲反例
	// =====================================================================
	console.log('=== [R05] 边界输入自填步长与跨量纲反例 ===');
	{
		const ptPct = { point_id: 'T-PCT', expected: '支持 0%～100%', source: { quote: '支持 0%～100%' } };
		for (const badCase of [
			{ id: 'c1', target: '输入 9999%', basis: '上限+9899%' },
			{ id: 'c2', target: '输入 9999%', basis: '步长9899秒' },
			{ id: 'c3', target: '输入 105%', basis: '上限+5秒' }
		]) {
			const c = { case_id: badCase.id, point_id: 'T-PCT', expected_items: [{ id: 'e1', object: '输入', target: badCase.target, kind: 'test_input', numeric_role: 'boundary_input', boundary_basis: badCase.basis }] };
			assert.ok(auditCaseNumerics(c, ptPct).findings.some((f) => f.code === 'NUMBER_UNSUPPORTED'), `R05 必须拦截 ${badCase.target} (${badCase.basis})`);
		}
		// 负数、小数、电压、时间合法相邻边界
		const ptVolt = { point_id: 'T-V', expected: '支持 -5.0V～12.0V', source: { quote: '支持 -5.0V～12.0V' } };
		const okVolt = { case_id: 'cv1', point_id: 'T-V', expected_items: [{ id: 'e1', object: '电压', target: '输入 -5.1V', kind: 'test_input', numeric_role: 'boundary_input', boundary_basis: '下限-0.1V' }] };
		assert.equal(auditCaseNumerics(okVolt, ptVolt).findings.length, 0, '小数电压合法相邻边界 -5.1V 应放行');
		const badVolt = { case_id: 'cv2', point_id: 'T-V', expected_items: [{ id: 'e1', object: '电压', target: '输入 -50V', kind: 'test_input', numeric_role: 'boundary_input', boundary_basis: '下限-45V' }] };
		assert.ok(auditCaseNumerics(badVolt, ptVolt).findings.some((f) => f.code === 'NUMBER_UNSUPPORTED'), '禁止自填 -45V 步长放行 -50V');
	}

	// =====================================================================
	// R01 + R06 + 8 个自主扩展反例（真实 HTTP API 集成闭环）
	// =====================================================================
	console.log('=== [R01 & R06] 真实服务端 API 闭环与自主扩展反例 ===');
	{
		const routes = new Map();
		const mockLlm = {
			listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
			listModels: () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
			async *stream() { yield { type: 'text-delta', text: '{}' }; }
		};
		apply({
			get: (n) => (n === 'llm' ? mockLlm : undefined),
			effect: (fn) => fn(),
			webServer: { register: (r) => routes.set(r.path, r.handler) }
		}, { dataDir: root, legacyRoot: false });
		const srv = http.createServer((req, res) => {
			const h = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
			if (!h) { res.statusCode = 404; res.end(); return; }
			h(req, res);
		});
		await new Promise((r) => srv.listen(0, '127.0.0.1', r));
		const base = `http://127.0.0.1:${srv.address().port}`;
		const api = async (action, payload = {}) => (await fetch(`${base}/cts/api`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...payload }) })).json();

		try {
			const projId = 'P-r1-api';
			const mod = 'M-main';
			const projDir = path.join(root, 'projects', projId);
			await fs.mkdir(path.join(projDir, 'design', 'case-images'), { recursive: true });
			await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify({ id: projId, name: 'R1闭环测试', modules: [{ id: mod, name: '主模块' }] }), 'utf8');
			const pngHex = 'c'.repeat(64);
			const pngRel = `design/case-images/${pngHex}.png`;
			await fs.writeFile(path.join(projDir, pngRel), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=', 'base64'));

			let ecsmDigest = null;
			await withModule(mod, async () => {
				await fs.mkdir(path.join(root, 'evidence', projId), { recursive: true });
				await fs.writeFile(path.join(root, 'evidence', projId, 'index.json'), JSON.stringify({
					version: 1, items: [{ id: 'E-0001', kind: 'prd', source: 'PRD.md', location: '1.1', text: '主开关开启' }]
				}), 'utf8');
				const factsSaved = await saveArtifact(root, projId, 'facts', { version: 0, items: [{ fact_id: 'F-01', type: 'criterion', statement: '主开关开启', evidence_refs: ['E-0001'] }] });
				await saveArtifact(root, projId, 'features', { version: 0, items: [{ feature_id: 'FEAT-R1', name: '主开关', fact_refs: ['F-01'] }] });
				await saveArtifact(root, projId, 'contracts', {
					version: 0, items: [{ contract_id: 'CT-1', feature_id: 'FEAT-R1', title: '主开关', status: 'approved', condition: '已上电', trigger: '点击开关', expected: '主开关开启', fact_refs: ['F-01'], evidence_refs: ['E-0001'] }]
				});
				const ecsmRes = await api('ecsm.freeze', { project: projId, module: mod });
				ecsmDigest = ecsmRes.state.digest;
				const ol = await saveArtifact(root, projId, 'outline', {
					version: 0, items: [{ status: 'approved', source_ecsm_digest: ecsmDigest, items: [{ scenario_id: 'SC-1', required: true, expected_items: [{ id: 'A-1', obligation_id: 'OB-1', object: '主开关', target: '激活态', kind: 'ui_immediate', evidence_version: 'v1' }] }] }]
				});
				const pts = await saveArtifact(root, projId, 'points', {
					version: 0, meta: { source_outline_digest: ol.digest, source_ecsm_digest: ecsmDigest, source_facts_digest: factsSaved.digest },
					items: [{ point_id: 'T-1', requirement: '主开关', condition: '已上电', action: '点击开关', expected: '激活态', fact_refs: ['F-01'], scenario_refs: ['SC-1'], classification: 'required', review_status: 'approved', source: { evidence_id: 'E-0001', quote: '主开关激活态', version: 'v1' }, expected_items: [{ id: 'A-1', obligation_id: 'OB-1', object: '主开关', target: '激活态', kind: 'ui_immediate', evidence_version: 'v1' }] }]
				});
				// 注入缺 feature_id 的用例（触发 R01 原始 bug 现场），且 target 为需要等价裁决的「已激活」
				await saveArtifact(root, projId, 'cases', {
					version: 0, meta: { source_points_digest: digestOf(pts.items), source_ecsm_digest: ecsmDigest },
					items: [{
						case_id: 'C-R1', point_id: 'T-1', title: 'R1测试', precondition: '已上电', structured: true, basis: '依据 E-0001',
						step_items: [{ id: 's1', role: 'action', text: '在【主页面】点击【开关】' }, { id: 's2', role: 'observe', text: '在主页面观察【主开关】' }],
						steps: ['S01. 在【主页面】点击【开关】', 'S02. 在主页面观察【主开关】'],
						expected: 'S02-1. 主开关：已激活',
						expected_items: [{ id: 'e1', assertion_ref: 'A-1', object: '主开关', target: '已激活', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }],
						restore_items: [{ id: 'r1', text: '关闭开关', baseline: '关闭', read_back: '确认关闭' }],
						image_refs: [
							{ role: '操作定位', step_id: 's1', file: pngRel },
							{ role: '操作定位', step_id: 's2', file: pngRel },
							{ role: '预期界面参考', step_id: 's2', file: pngRel }
						]
					}]
				});
			});

			// 扩展反例 #2：误传 mode 参数或未知 export_mode 必须明确报错拒绝，绝不静默降级 candidate
			const badModeRes = await api('artifacts.export', { project: projId, module: mod, mode: 'approved_execution' });
			assert.equal(badModeRes.ok, false, '误传 mode 参数必须明确拒绝');
			const unknownModeRes = await api('artifacts.exportBundle', { project: projId, module: mod, export_mode: 'unknown_xyz' });
			assert.equal(unknownModeRes.ok, false, '未知 export_mode 必须明确拒绝');

			// R06：禁止模型自行签发等价裁决
			const modelEqRes = await api('review.equivalence', {
				project: projId, module: mod,
				decision: { obligation_id: 'OB-1', expected_target: '激活态', actual_target: '已激活', evidence_version: 'v1', object: '主开关', kind: 'ui_immediate', reviewer: 'bot', basis: '自签', approved: true, decided_by: 'model' }
			});
			assert.equal(modelEqRes.ok, false, 'R06: 必须拒绝模型自行签发等价裁决');

			// 未录人工等价裁决前，审批必拦
			const preEqSign = await api('review.humanSignoff', { project: projId, module: mod, kind: 'cases', scope: 'ids', ids: ['C-R1'], reviewer: 'qa' });
			assert.equal(preEqSign.state.approved.length, 0, '未录等价裁决前，「激活态」vs「已激活」不得批准');

			// 录入完整人工等价裁决（由服务端确定性计算摘要）-> 签收 -> R01 验证单表与交付包完全一致且均含 FEAT-R1 而不破坏摘要
			const eqRes = await api('review.equivalence', {
				project: projId, module: mod,
				decision: { obligation_id: 'OB-1', expected_target: '激活态', actual_target: '已激活', evidence_version: 'v1', object: '主开关', kind: 'ui_immediate', reviewer: 'qa-lead', basis: 'PRD术语同义确认', approved: true }
			});
			assert.equal(eqRes.ok, true, `R06 录入等价裁决应成功: ${JSON.stringify(eqRes)}`);

			const okSign = await api('review.humanSignoff', { project: projId, module: mod, kind: 'cases', scope: 'ids', ids: ['C-R1'], reviewer: 'qa-lead' });
			assert.deepEqual(okSign.state.approved, ['C-R1'], `等价裁决后签收必须通过: ${JSON.stringify(okSign)}`);

			// R01 + 扩展反例 #1：重复调用单表、交付包、冻结、再导出，结果必须完全一致
			const exp1 = await api('artifacts.export', { project: projId, module: mod, export_mode: 'approved_execution' });
			const bun1 = await api('artifacts.exportBundle', { project: projId, module: mod, export_mode: 'approved_execution' });
			assert.equal(exp1.state.count, 1, 'R01: 修复 feature_id 原地修改后，正式单表必须为 1 条');
			assert.equal(bun1.state.count, 1, 'R01: 正式交付包必须为 1 条');
			assert.equal(exp1.state.export_mode, 'approved_execution');
			assert.equal(bun1.state.export_mode, 'approved_execution');

			const freezeRes = await api('package.freeze', { project: projId, module: mod });
			assert.equal(freezeRes.ok, true, `冻结必须成功: ${JSON.stringify(freezeRes)}`);

			const exp2 = await api('artifacts.export', { project: projId, module: mod, export_mode: 'approved_execution' });
			assert.equal(exp2.state.count, 1, '冻结后重新导出单表仍必须为 1 条');
			const xlsxRows = parseXlsx(fsSync.readFileSync(exp2.state.file)).find((s) => s.name === '测试用例').rows;
			assert.equal(xlsxRows.length - 1, 1);

			// 扩展反例 #8：来源版本从 v1 升级到 v2 后，旧等价裁决自动失效，审批资格与导出立即下降为 0
			await withModule(mod, async () => {
				const pDoc = await loadArtifact(root, projId, 'points');
				pDoc.items[0].source.version = 'v2';
				pDoc.items[0].expected_items[0].evidence_version = 'v2';
				await saveArtifact(root, projId, 'points', { version: pDoc.version, items: pDoc.items, meta: { source_outline_digest: pDoc.source_outline_digest, source_ecsm_digest: ecsmDigest } });
				const cDoc = await loadArtifact(root, projId, 'cases');
				await saveArtifact(root, projId, 'cases', { version: cDoc.version, items: cDoc.items, meta: { source_points_digest: digestOf(pDoc.items), source_ecsm_digest: ecsmDigest } });
			});
			const expAfterVer = await api('artifacts.export', { project: projId, module: mod, export_mode: 'approved_execution' });
			assert.equal(expAfterVer.state.count, 0, '扩展反例 #8: 来源版本升级后旧等价裁决必须自动失效');

			// 扩展反例 #5：修正展示漂移或内容后旧批准回执自动失效
			await withModule(mod, async () => {
				const cDoc = await loadArtifact(root, projId, 'cases');
				cDoc.items[0].title = 'R1测试-人工修改后';
				await saveArtifact(root, projId, 'cases', { version: cDoc.version, items: cDoc.items, meta: { source_points_digest: cDoc.source_points_digest, source_ecsm_digest: ecsmDigest } });
			});
			const loadAfterEdit = await api('artifacts.load', { project: projId, module: mod });
			assert.ok(loadAfterEdit.state.delivery.approvals.stale.length > 0, '扩展反例 #5: 修改用例内容后旧批准必须标为 stale');
		} finally {
			await new Promise((r) => srv.close(r));
		}
	}

	console.log('ALL R1 CONSISTENCY & EXTENDED COUNTEREXAMPLES PASSED');
} finally {
	await fs.rm(root, { recursive: true, force: true });
}
