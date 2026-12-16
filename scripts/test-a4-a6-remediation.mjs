import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';
import {
	FACT_TYPES,
	factTask,
	mergeFacts,
	applyTableExpansions,
	lint,
	mergeCasesDetailed,
	deriveExecutionMeta,
	exportCases,
	readJsonSafe,
	readJsonSafeSync,
	decorateCases,
	digestOf,
	save as saveArtifact
} from '../artifacts.js';
import { buildSignalIndex, extractSignals, suggest as suggestBindings, confirm as confirmBinding } from '../bindings.js';
import { withModule } from '../scope.js';
import { saveStates } from '../states.js';
import { parseXlsx } from '../parsers/xlsx.js';
import { loadRun, listRunsWithDiagnostics } from '../case-runs.js';
import { applyReviewExport } from '../quality-gate.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-remediation-'));
let mockMode = 'normal';
let retryAttempt = 0;

const llm = {
	listProviders: () => [{ id: 'test' }],
	listModels: async () => [{ id: 'test' }],
	resolveModelInfo: async () => ({ inputModalities: ['text'] }),
	async *stream(request) {
		const input = JSON.stringify(request.messages);
		if (input.includes('整理需求') || input.includes('需求合同')) {
			if (mockMode === 'contracts_empty') {
				yield { type: 'text-delta', text: JSON.stringify({ contracts: [] }) };
				return;
			}
			if (mockMode === 'contracts_throw') {
				throw new Error('模拟模型异常');
			}
			yield {
				type: 'text-delta',
				text: JSON.stringify({
					contracts: [{
						title: '功能A新版机器草稿',
						condition: '系统就绪',
						trigger: '点击【触发A】',
						expected: '界面显示已触发A',
						priority: 'P0',
						fact_refs: ['F-0001'],
						rule_ids: ['baseline']
					}]
				})
			};
			return;
		}
		if (input.includes('测试用例编写 Agent') || input.includes('每条测试点生成一条用例')) {
			if (mockMode === 'multi_cand_and_retry') {
				if (input.includes('只重新提交本次校验未通过的测试点')) {
					retryAttempt += 1;
					// 回炉后修正了空步骤，但引入了翻文档伪用例错误 DOC_REVIEW_CASE，必须被再次拦截
					yield {
						type: 'text-delta',
						text: JSON.stringify({
							cases: [{
								point_id: 'T-0002',
								case_role: 'primary',
								title: '回炉引入翻文档错误',
								type: '功能',
								priority: 'P1',
								precondition: '系统就绪',
								steps: ['S01. 在本版原文文档中核对【状态B】条目'],
								expected: 'S01-1. 状态B：原文列出开启',
								basis: '依据测试点 T-0002、事实 F-0002'
							}]
						})
					};
					return;
				}
				// 首次返回两条无 case_id 的候选：T-0001 正常（不应误报 DUPLICATE_CASE_ID），T-0002 空洞预期（EXPECTED_VAGUE）触发回炉
				yield {
					type: 'text-delta',
					text: JSON.stringify({
						cases: [
							{
								point_id: 'T-0001',
								case_role: 'primary',
								title: '候选一正常执行',
								type: '功能',
								priority: 'P0',
								precondition: '系统就绪',
								steps: ['S01. 在主界面点击【确认】', 'S02. 在主界面观察【状态A】'],
								expected: 'S02-1. 状态A：切换为已确认',
								basis: '依据测试点 T-0001、事实 F-0001'
							},
							{
								point_id: 'T-0002',
								case_role: 'primary',
								title: '候选二首次空洞预期',
								type: '功能',
								priority: 'P1',
								precondition: '系统就绪',
								steps: ['S01. 在主界面点击【触发B】', 'S02. 在主界面观察【状态B】'],
								expected: 'S02-1. 状态B：根据操作相应变化',
								basis: '依据测试点 T-0002、事实 F-0002'
							}
						]
					})
				};
				return;
			}
			if (mockMode === 'clarify_pilot') {
				yield {
					type: 'text-delta',
					text: JSON.stringify({
						cases: [{
							point_id: 'T-0001',
							case_role: 'primary',
							title: '动作明确但缺细节的试跑用例',
							type: '功能',
							priority: 'P0',
							precondition: '系统就绪',
							prepare_items: [{
								key: 'p1',
								text: '建立初态',
								object: '开关A',
								target: '关闭',
								establish: '在设置页确认开关A为关闭',
								read_back: '观察【开关A】处于未选中',
								on_failure: '无法关闭则停止'
							}],
							steps: [{ key: 's1', role: 'action', text: '在主界面按下【开关A】' }],
							expected_items: [],
							restore_items: [{
								key: 'r1',
								text: '恢复开关A至关闭',
								baseline: '准备项 p1 记录的关闭态',
								read_back: '观察【开关A】恢复未选中',
								on_failure: '记录未恢复项并停止'
							}],
							deferred_items: [{
								object: '开关A',
								target: '待确认',
								unresolved: '原文未写明具体提示文案',
								evidence_ref: 'E-0001'
							}],
							failure_policy: '记录界面状态后停止',
							basis: '依据测试点 T-0001、事实 F-0001'
						}]
					})
				};
				return;
			}
		}
		yield { type: 'text-delta', text: '{}' };
	}
};

const routes = new Map();
const ctx = {
	get: (name) => (name === 'llm' ? llm : undefined),
	effect(fn) { fn(); },
	webServer: { register: (route) => routes.set(route.path, route.handler) },
	tools: { register() {} }
};

apply(ctx, { dataDir: root, legacyRoot: false });
const server = http.createServer((req, res) => {
	const handler = routes.get(new URL(req.url, 'http://local').pathname);
	if (!handler) { res.statusCode = 404; res.end('nf'); return; }
	Promise.resolve(handler(req, res)).catch((err) => { res.statusCode = 500; res.end(err.message); });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

async function api(action, payload) {
	const res = await fetch(`${baseUrl}/cts/api`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action, ...payload })
	});
	return res.json();
}

async function generateSse(payload) {
	const res = await fetch(`${baseUrl}/cts/api/generate`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(payload)
	});
	return res.text();
}

try {
	// 初始化测试项目 P-TEST（纯合成通用样例）
	const projectId = 'P-TEST';
	const projDir = path.join(root, 'projects', projectId);
	await fs.mkdir(path.join(projDir, 'prd'), { recursive: true });
	await fs.mkdir(path.join(projDir, 'signals'), { recursive: true });
	await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify({
		id: projectId,
		name: '通用测试项目',
		modules: [{ id: 'M-main', name: '核心模块' }]
	}), 'utf8');
	await fs.writeFile(path.join(projDir, 'prd', 'spec.md'), '# 1 功能章节\n## 1.1 功能A\n点击触发A后界面显示已触发A。\n', 'utf8');
	await api('evidence.build', { project: projectId, module: 'M-main' });

	await withModule('M-main', async () => {
		await saveArtifact(root, projectId, 'facts', {
			version: 0,
			items: [
				{ fact_id: 'F-0001', type: 'rule', statement: '系统就绪时点击触发A显示已触发A', evidence_refs: ['E-0001'], status: 'approved' },
				{ fact_id: 'F-0002', type: 'rule', statement: '系统就绪时点击触发B更新状态B', evidence_refs: ['E-0001'], status: 'approved' }
			]
		});
		await saveArtifact(root, projectId, 'features', {
			version: 0,
			items: [
				{ feature_id: 'FT-A', name: '功能A', fact_refs: ['F-0001'] },
				{ feature_id: 'FT-B', name: '功能B', fact_refs: ['F-0002'] },
				{ feature_id: 'FT-C', name: '功能C', fact_refs: ['F-0002'] }
			]
		});
		await saveArtifact(root, projectId, 'contracts', {
			version: 0,
			items: [
				{ contract_id: 'RC-A-APP', feature_id: 'FT-A', title: '功能A已批准合同', condition: '就绪', trigger: '触发A', expected: '已触发A', fact_refs: ['F-0001'], status: 'approved' },
				{ contract_id: 'RC-A-DRF', feature_id: 'FT-A', title: '功能A旧草稿', condition: '就绪', trigger: '旧触发', expected: '旧结果', fact_refs: ['F-0001'], status: 'draft' },
				{ contract_id: 'RC-B-EDT', feature_id: 'FT-B', title: '功能B人工编辑合同', condition: '就绪', trigger: '触发B', expected: '人工预期B', fact_refs: ['F-0002'], status: 'draft', edited_at: '2026-12-14T00:00:00Z' },
				{ contract_id: 'RC-C-DRF', feature_id: 'FT-C', title: '功能C机器草稿', condition: '就绪', trigger: '触发C', expected: '机器预期C', fact_refs: ['F-0002'], status: 'draft' }
			]
		});
	});

	// 1. 集成路径 4（D04/T12）：三功能合同 -> 仅重跑功能A -> 验证 B/C 及 A 的已批准合同保护；空返回/异常不破坏
	mockMode = 'contracts_empty';
	await generateSse({ project: projectId, module: 'M-main', kind: 'contracts', feature_ids: ['FT-A'], replace: true });
	const afterEmpty = await withModule('M-main', () => JSON.parse(fsSync.readFileSync(path.join(root, 'artifacts', projectId, 'M-main', 'contracts.json'), 'utf8')).items);
	assert.equal(afterEmpty.length, 4, '模型返回空合同时不得破坏性替换原有合同');

	mockMode = 'normal';
	await generateSse({ project: projectId, module: 'M-main', kind: 'contracts', feature_ids: ['FT-A'], replace: true });
	const afterPartial = await withModule('M-main', () => JSON.parse(fsSync.readFileSync(path.join(root, 'artifacts', projectId, 'M-main', 'contracts.json'), 'utf8')).items);
	assert.ok(afterPartial.some((c) => c.contract_id === 'RC-A-APP'), '选中功能内的已批准合同必须保留');
	assert.ok(!afterPartial.some((c) => c.contract_id === 'RC-A-DRF'), '选中功能内的旧机器草稿应被替换');
	assert.ok(afterPartial.some((c) => c.title === '功能A新版机器草稿'), '应写入选中功能的新机器草稿');
	assert.ok(afterPartial.some((c) => c.contract_id === 'RC-B-EDT'), '未选中功能B的人工编辑合同必须保留');
	assert.ok(afterPartial.some((c) => c.contract_id === 'RC-C-DRF'), '未选中功能C的机器草稿必须保留');

	// 2. 集成路径 1 & 2（4.1 DUPLICATE_CASE_ID + 4.2 回炉后再次完整校验）
	await withModule('M-main', async () => {
		await saveArtifact(root, projectId, 'points', {
			version: 0,
			items: [
				{ point_id: 'T-0001', feature_id: 'FT-A', requirement: '点1', condition: '就绪', action: '点击确认', expected: '已确认', fact_refs: ['F-0001'], priority: 'P0', review_status: 'approved' },
				{ point_id: 'T-0002', feature_id: 'FT-B', requirement: '点2', condition: '就绪', action: '点击触发B', expected: '变化B', fact_refs: ['F-0002'], priority: 'P1', review_status: 'approved' }
			]
		});
		await saveArtifact(root, projectId, 'cases', { version: 0, items: [] });
	});
	mockMode = 'multi_cand_and_retry';
	retryAttempt = 0;
	const sseText = await generateSse({ project: projectId, module: 'M-main', kind: 'cases', replace: true, draft: true });
	assert.equal(retryAttempt, 1, 'T-0002 首次空洞预期应触发 1 次批内回炉');
	assert.match(sseText, /batch\.candidate_rejected/);
	const generatedCases = await withModule('M-main', () => JSON.parse(fsSync.readFileSync(path.join(root, 'artifacts', projectId, 'M-main', 'cases.json'), 'utf8')).items);
	assert.equal(generatedCases.length, 1, 'T-0001 无 case_id 不应误报 DUPLICATE_CASE_ID；T-0002 回炉引入 DOC_REVIEW_CASE 必须被拦截不落盘');
	assert.equal(generatedCases[0].point_id, 'T-0001');

	// 3. 集成路径 6（A5 试跑隔离 Q05/T05）+ 集成路径 3（A1 待确认导出 Q03/T03）+ A6（E01/E02）
	await withModule('M-main', async () => {
		await saveArtifact(root, projectId, 'points', {
			version: 1,
			items: [
				{ point_id: 'T-0001', feature_id: 'FT-A', requirement: '点1', condition: '就绪', action: '按下开关A', expected: '开关A动作', fact_refs: ['F-0001'], priority: 'P0', review_status: 'candidate' },
				{ point_id: 'T-0002', feature_id: 'FT-B', requirement: '点2', condition: '就绪', action: '点击触发B', expected: '变化B', fact_refs: ['F-0002'], priority: 'P1', review_status: 'rejected' }
			]
		});
	});
	const ptsBeforePilot = fsSync.readFileSync(path.join(root, 'artifacts', projectId, 'M-main', 'points.json'), 'utf8');
	const formalCasesBeforePilot = fsSync.readFileSync(path.join(root, 'artifacts', projectId, 'M-main', 'cases.json'), 'utf8');

	mockMode = 'clarify_pilot';
	const pilotSse = await generateSse({
		project: projectId,
		module: 'M-main',
		kind: 'cases',
		point_ids: ['T-0001'],
		auto_approve_selected: true, // 模拟旧客户端传参
		draft: true
	});
	assert.match(pilotSse, /"pilot_mode":true/);
	assert.equal(fsSync.readFileSync(path.join(root, 'artifacts', projectId, 'M-main', 'points.json'), 'utf8'), ptsBeforePilot, '试跑绝不能修改正式 points.json');
	assert.equal(fsSync.readFileSync(path.join(root, 'artifacts', projectId, 'M-main', 'cases.json'), 'utf8'), formalCasesBeforePilot, '试跑绝不能覆写正式 cases.json');
	const pilotCases = await withModule('M-main', () => JSON.parse(fsSync.readFileSync(path.join(root, 'artifacts', projectId, 'M-main', 'pilot-cases.json'), 'utf8')).items);
	assert.equal(pilotCases.length, 1);
	assert.equal(pilotCases[0].review_status, '待确认');

	// 把待确认草稿放入 cases.json，实际调用 artifacts.export 并用 parseXlsx 回读验证待确认结论与准备恢复明细表
	await withModule('M-main', async () => {
		await saveArtifact(root, projectId, 'cases', { version: 2, items: pilotCases });
	});
	const expRes = await api('artifacts.export', { project: projectId, module: 'M-main', include_all: true });
	assert.equal(expRes.ok, true);
	const wb = parseXlsx(await fs.readFile(expRes.state.file));
	const sheets = Array.isArray(wb) ? wb : (wb?.sheets || []);
	const mainSheet = sheets.find((s) => s.name === '测试用例');
	const detailSheet = sheets.find((s) => s.name === '准备与恢复明细');
	assert.ok(mainSheet && detailSheet, '必须导出测试用例表与独立的准备与恢复明细表');
	const mainHeaders = mainSheet.headers || mainSheet.rows[0];
	const mainDataRows = mainSheet.headers ? mainSheet.rows : mainSheet.rows.slice(1);
	const detailDataRows = detailSheet.headers ? detailSheet.rows : detailSheet.rows.slice(1);
	const conclusionCol = mainHeaders.indexOf('评审结论');
	const methodCol = mainHeaders.indexOf('测试方法');
	assert.equal(mainDataRows[0][conclusionCol], '待确认', '待确认草稿经过 approvalAudit+export 后在工作簿中必须显示待确认');
	assert.equal(mainDataRows[0][methodCol], '执行方式待确认');
	assert.ok(detailDataRows.some((r) => r[2] === '准备' && String(r[6]).includes('确认开关A为关闭') && String(r[7]).includes('未选中')));
	assert.ok(detailDataRows.some((r) => r[2] === '恢复' && String(r[5]).includes('准备项 p1')));

	// 4. A4：FACT_TYPES 包含 scope、未知类型报错诊断不静默变 feature、单表独立替换与不变 ID 保护（D01/D03/T09/T11）
	assert.ok(FACT_TYPES.includes('scope'));
	assert.match(factTask([{ id: 'E-1', source: 's', location: 'l', text: 't' }], 'P'), /criterion\|scope/);
	const diags = [];
	const mf = mergeFacts([], {
		facts: [
			{ type: 'scope', statement: '仅配置A适用', evidence_refs: ['E-1'] },
			{ type: 'bogus_type', statement: '未知类型事实', evidence_refs: ['E-1'] }
		]
	}, new Set(['E-1']), { diagnostics: diags });
	assert.equal(mf.length, 1);
	assert.equal(mf[0].type, 'scope');
	assert.equal(diags.length, 1);
	assert.equal(diags[0].code, 'UNKNOWN_FACT_TYPE');

	const tableRes = applyTableExpansions(
		[
			{ fact_id: 'F-0001', type: 'feature', statement: '普通事实', evidence_refs: ['E-0'] },
			{ fact_id: 'F-0002', type: 'criterion', statement: '表1参数各档对应见表', evidence_refs: ['E-T1'] },
			{ fact_id: 'F-0003', type: 'criterion', statement: '表2参数各档对应见表', evidence_refs: ['E-T2'] },
			{ fact_id: 'F-0004', type: 'criterion', statement: '跨表概括见表', evidence_refs: ['E-T1', 'E-T2'] }
		],
		[
			{ id: 'E-0', text: '普通文本' },
			{ id: 'E-T1', text: '档位|阈值\n低|10\n高|20' },
			{ id: 'E-T2', text: '档位|阈值\n低|30\n中|50\n高|80' }
		],
		{
			'E-T1': [
				{ type: 'criterion', statement: '表1低档10', evidence_refs: ['E-T1'] },
				{ type: 'criterion', statement: '表1高档20', evidence_refs: ['E-T1'] }
			],
			'E-T2': [] // 表2失败
		}
	);
	assert.equal(tableRes.diagnostics.expanded_tables, 1);
	assert.equal(tableRes.diagnostics.kept_tables, 1);
	assert.equal(tableRes.items.find((f) => f.statement === '普通事实').fact_id, 'F-0001', '无关事实编号不得重排');
	assert.ok(!tableRes.items.some((f) => f.fact_id === 'F-0002'), '成功的表1概括事实应被替换');
	assert.ok(tableRes.items.some((f) => f.fact_id === 'F-0003'), '失败的表2旧事实必须保留');
	assert.ok(tableRes.items.some((f) => f.fact_id === 'F-0004'), '引用了失败表的跨表概括事实必须保留');
	assert.ok(tableRes.items.some((f) => f.fact_id === 'F-0005' && f.statement === '表1低档10'));

	// 5. A3 消费者与人工确认碰撞保护（4.5 / T17 / T18）
	const sigProj = path.join(root, 'projects', 'P-SIG');
	await fs.mkdir(path.join(sigProj, 'signals'), { recursive: true });
	await fs.writeFile(path.join(sigProj, 'signals', 'matrix.dbc'), [
		'BO_ 100 MSG_ONE : 8 ECU_A',
		' SG_ Sig_Same : 0|8@1+ (0.1,0) [0|25] "" ECU_B',
		'BO_ 200 MSG_TWO : 8 ECU_C',
		' SG_ Sig_Same : 0|8@1+ (0.5,0) [0|125] "" ECU_B',
		'BO_ 300 MSG_THREE : 8 ECU_A',
		' SG_ Ready : 0|2@1+ (1,0) [0|3] "" ECU_B',
		' SG_ Unique_Only_Sig : 2|4@1+ (1,0) [0|15] "" ECU_B'
	].join('\n'), 'utf8');
	const bundle = buildSignalIndex(sigProj);
	assert.equal(bundle.collisions.size, 1);
	await withModule('M-main', async () => {
		const sug = suggestBindings(sigProj, 'P-SIG', root, {
			items: [{ fact_id: 'F-1', type: 'rule', statement: '读取 Sig_Same 与 Unique_Only_Sig 和 Ready' }]
		});
		const sameBinding = sug.items.find((b) => b.subject.name === 'Sig_Same');
		const uniqueBinding = sug.items.find((b) => b.subject.name === 'Unique_Only_Sig');
		assert.equal(sameBinding.status, 'ambiguous');
		assert.equal(uniqueBinding.status, 'bound');
		const confirmedDoc = confirmBinding(root, 'P-SIG', sameBinding.binding_id, 1);
		const confirmed = confirmedDoc.items.find((b) => b.binding_id === sameBinding.binding_id);
		assert.equal(confirmed.status, 'bound');
		assert.equal(confirmed.target.message, 'MSG_TWO');

		const dcCases = [
			{ case_id: 'C-1', steps: ['1. Ready 状态读取 Unique_Only_Sig'], expected: 'Unique_Only_Sig=1', basis: 'F-1' },
			{ case_id: 'C-2', steps: ['1. 读取 Sig_Same'], expected: 'Sig_Same=2', basis: 'F-1' }
		];
		// 仅传旧 Map 时仍不误回填普通词 Ready 或碰撞字段 Sig_Same
		decorateCases(dcCases, { items: [] }, bundle.index);
		assert.deepEqual(dcCases[0].signals, ['Unique_Only_Sig']);
		assert.deepEqual(dcCases[1].signals, []);
	});

	// 6. A5 损坏文件区分（6.2 / R03 / T27）
	const badDir = path.join(root, 'corrupt-test');
	await fs.mkdir(badDir, { recursive: true });
	const badFile = path.join(badDir, 'broken.json');
	await fs.writeFile(badFile, '{"items": [broken', 'utf8');
	const badDigest = digestOf(await fs.readFile(badFile, 'utf8'));
	assert.deepEqual(await readJsonSafe(path.join(badDir, 'missing.json'), { items: [] }), { items: [] });
	await assert.rejects(() => readJsonSafe(badFile, { items: [] }, { artifact: 'cases' }), { code: 'ARTIFACT_CORRUPTED' });
	assert.throws(() => readJsonSafeSync(badFile, { items: [] }, { artifact: 'states' }), { code: 'ARTIFACT_CORRUPTED' });
	assert.equal(digestOf(await fs.readFile(badFile, 'utf8')), badDigest, '损坏文件不得被覆盖');

	await withModule('M-main', async () => {
		const rDir = path.join(root, 'artifacts', 'P-CORR', 'M-main', 'case-runs');
		await fs.mkdir(rDir, { recursive: true });
		await fs.writeFile(path.join(rDir, 'R-0001.json'), JSON.stringify({ run_id: 'R-0001', started_at: '2026-12-14T00:00:00Z' }), 'utf8');
		await fs.writeFile(path.join(rDir, 'R-0002.json'), '{bad json', 'utf8');
		const diag = listRunsWithDiagnostics(root, 'P-CORR');
		assert.equal(diag.runs.length, 1);
		assert.equal(diag.runs[0].run_id, 'R-0001');
		assert.equal(diag.corrupted.length, 1);
		assert.throws(() => loadRun(root, 'P-CORR', 'R-0002'), { code: 'ARTIFACT_CORRUPTED' });
	});

	// 7. A6 deriveExecutionMeta 语义推导（E02/T23）
	assert.equal(deriveExecutionMeta({
		step_items: [{ role: 'action', text: '在页面点击【按钮】' }, { role: 'observe', text: '在原始采集记录中读取报文' }],
		expected_items: [{ kind: 'can_request' }],
		signals: ['Sig_A']
	}).test_method, '实机操作+被动协议采集');
	assert.equal(deriveExecutionMeta({
		step_items: [{ role: 'observe', text: '在页面观察【状态】' }],
		expected_items: [{ kind: 'state_observation' }],
		signals: ['Sig_A'] // 纯 signals 非空不得直接标注入
	}).test_method, '只读状态观察');
	assert.equal(deriveExecutionMeta({
		step_items: [{ role: 'action', text: '向总线注入报文 0x100' }, { role: 'observe', text: '在页面观察【状态】' }],
		expected_items: [{ kind: 'ui_feedback' }]
	}).test_method, '协议输入与界面联合观察');
	assert.equal(deriveExecutionMeta({
		test_method: '台架专项验证',
		test_env: '自定义环境'
	}).test_method, '台架专项验证');

	console.log('test-a4-a6-remediation: all assertions & integration paths passed');
} finally {
	server.closeAllConnections?.();
	server.close();
	await fs.rm(root, { recursive: true, force: true });
}
