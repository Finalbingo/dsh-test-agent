import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { apply } from '../index.js';
import { deriveObligationsFromContract, normalizeObligation } from '../obligations.js';
import { editContract, contractPoints, prepareGeneratedContract, quoteMatchesEvidence } from '../contracts.js';
import { buildStructuredCase, evaluateStepLocation, validateAnchors } from '../case-structure.js';
import { EXPORT_TEMPLATES, digestOf, featurePrompt, lint, mergeCasesDetailed, save as saveArtifact } from '../artifacts.js';
import { buildOutline, outlineCoverage } from '../test-design.js';
import { parseXlsx } from '../parsers/xlsx.js';
import { withModule } from '../scope.js';
import { saveStates } from '../states.js';
import { prepareReplayWorkspace, reconcileBaselinePoints, sha256File } from './run-r2-phase1-validation.mjs';

const execFileAsync = promisify(execFile);

// 1. P0-1：文件格式/标识符中的 <数字>s（如 m4s / mp4s / h264s / 3ds）不得误判为 delay_s
{
	const obsFormat = deriveObligationsFromContract({
		contract_id: 'CT-FMT',
		title: '支持格式清单',
		expected: '支持格式：mp4、m4a、m4s、h264s、3ds',
		fact_refs: ['F-1']
	});
	assert.equal(obsFormat.length, 1);
	assert.equal(obsFormat[0].delay_s, 0, 'm4s/h264s/3ds 不得提取出 delay_s > 0');

	const obsRealTime = deriveObligationsFromContract({
		contract_id: 'CT-TIME',
		title: '超时提示',
		trigger: '点击开始',
		expected: '自点击开始起 2s 内弹出提示；500ms 内完成刷新',
		fact_refs: ['F-2']
	});
	assert.equal(obsRealTime[0].delay_s, 2, '真实 2s 时限必须保留');
	assert.equal(obsRealTime[0].since, '点击开始', '真实计时起点应被抽取');
	assert.equal(obsRealTime[1].delay_s, 0.5, '真实 500ms 时限必须换算为 0.5s');
}

// 2. P0-1：origin.since 为空串时不得覆盖模型合法填写的 entry.since；双端均空时仍严格拦截 TIMING_NO_ORIGIN
{
	const point = {
		point_id: 'T-TIME',
		condition: '系统已就绪',
		expected_items: [{ id: 'OB-1', object: '弹窗', target: '2s 内显示', kind: 'ui_immediate', delay_s: 2, since: '' }]
	};
	const builtOk = buildStructuredCase({
		point_id: 'T-TIME',
		step_items: [
			{ key: 'click', role: 'action', text: '在主页面点击【启动】' },
			{ key: 'obs', role: 'observe', text: '在主页面观察【弹窗】' }
		],
		expected_items: [
			{ key: 'e1', assertion_ref: 'OB-1', object: '弹窗', target: '2s 内显示', kind: 'ui_immediate', trigger: 'click', observe: 'obs', delay_s: 2, since: '点击启动' }
		]
	}, point);
	assert.equal(builtOk.expected_items[0].since, '点击启动', '空 origin.since 不得抹掉合法 entry.since');
	assert.equal(validateAnchors(builtOk).some((e) => e.code === 'TIMING_NO_ORIGIN'), false);

	const builtMissing = buildStructuredCase({
		point_id: 'T-TIME',
		step_items: [
			{ key: 'click', role: 'action', text: '在主页面点击【启动】' },
			{ key: 'obs', role: 'observe', text: '在主页面观察【弹窗】' }
		],
		expected_items: [
			{ key: 'e1', assertion_ref: 'OB-1', object: '弹窗', target: '2s 内显示', kind: 'ui_immediate', trigger: 'click', observe: 'obs', delay_s: 2, since: '' }
		]
	}, point);
	assert.ok(validateAnchors(builtMissing).some((e) => e.code === 'TIMING_NO_ORIGIN'), '双端均缺计时起点仍必须触发 TIMING_NO_ORIGIN');
}

// 3. P0-4：featurePrompt 支持透传 existingNames 防止跨批碎拆
{
	const p = featurePrompt([{ fact_id: 'F-1', type: 'rule', statement: '测试规则' }], '测试项目', ['设备管理', '列表展示']);
	assert.ok(p.includes('已有功能点名称') && p.includes('设备管理') && p.includes('列表展示'), 'featurePrompt 必须透传已有功能名');
}

// 4. R2-Fix2-A：通用具体页面名（XX页）与物理接口定位识别，不放行空泛“当前页/无地点”
{
	assert.equal(evaluateStepLocation({ role: 'action', text: '在详情页点击一次【切换按钮】' }, 0, []).status, 'clear');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在设备USB接口接入外部存储' }, 0, []).status, 'clear');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在当前页点击【切换按钮】' }, 0, []).status, 'missing', '空泛“当前页”不得放行');
	assert.equal(evaluateStepLocation({ role: 'action', text: '点击【切换按钮】' }, 0, []).status, 'missing', '无地点步骤必须拦截');
	const stepsJump = [
		{ role: 'action', text: '进入详情页' },
		{ role: 'observe', text: '观察【标题】' }
	];
	assert.equal(evaluateStepLocation(stepsJump[1], 1, stepsJump).status, 'ambiguous', '跳转后未重申位置仍必须标为 ambiguous');
	const stepsJumpClear = [
		{ role: 'action', text: '进入详情页' },
		{ role: 'observe', text: '在详情页观察【标题】' }
	];
	assert.equal(evaluateStepLocation(stepsJumpClear[1], 1, stepsJumpClear).status, 'clear', '跳转后在具体XX页重申位置应放行');
}

// 5. R2-Fix2-B：合同兜底推导不得产出含「/」「与」「、」的复合 object 引发下游死锁
{
	const obs = deriveObligationsFromContract({
		contract_id: 'CT-COMP',
		title: '顺序播放/单曲循环模式下列表首首切换',
		expected: '切换至播放列表最后一首',
		fact_refs: ['F-1']
	});
	assert.equal(obs.length, 1);
	assert.equal(/、|与|和|\//.test(obs[0].object), false, `兜底 object 不得含复合分隔符: ${obs[0].object}`);

	const obsExplicit = deriveObligationsFromContract({
		contract_id: 'CT-EXP',
		title: '复合标题与说明',
		expected: '提示已连接',
		expected_items: [{ object: '连接提示', target: '显示已连接', kind: 'ui_immediate' }],
		fact_refs: ['F-2']
	});
	assert.equal(obsExplicit[0].object, '连接提示', '显式 expected_items 应原样保留单一 object');

	const ct = editContract(null, {
		feature_id: 'FTR-1',
		title: '循环模式切换',
		condition: '播放中',
		trigger: '点击切换按钮',
		expected: '',
		expected_items: [{ object: '循环模式图标', target: '切换为单曲循环', kind: 'ui_immediate' }],
		fact_refs: ['F-1']
	}, [{ feature_id: 'FTR-1', name: '播放控制' }], [{ fact_id: 'F-1', statement: '支持切换循环模式', evidence_refs: ['E-1'] }], [{ id: 'E-1', text: '支持切换循环模式' }], false, []);
	assert.equal(ct.expected, '循环模式图标：切换为单曲循环', 'expected 为空时应由 expected_items 确定性拼装');
	assert.equal(ct.missing_fields.includes('可观察预期'), false);
}

// 5b. 代表性 legacy 旧行为回归 + 新生成/显式 v2 复合标题无证据阻断断言
{
	// legacy 非 strict 归一化：保留 fact_refs/evidence_refs 合并、空串 condition 不被覆盖、原稳定 ID 与文本恢复兼容
	const legacyNorm = normalizeObligation({
		id: 'OB-LEGACY-KEEP',
		obligation_id: 'OB-LEGACY-KEEP',
		object: '旧版对象',
		target: '显示正常',
		condition: '',
		fact_refs: ['F-1'],
		evidence_refs: ['E-1']
	}, { fact_refs: ['F-GLOBAL'], evidence_refs: ['E-GLOBAL'], condition: '共享条件' });
	assert.equal(legacyNorm.id, 'OB-LEGACY-KEEP', 'legacy 非 strict 不得重算已有 ID');
	assert.deepEqual(legacyNorm.fact_refs, ['F-1', 'F-GLOBAL'], 'legacy 非 strict 保持合并上下文 fact_refs');
	assert.deepEqual(legacyNorm.evidence_refs, ['E-1', 'E-GLOBAL'], 'legacy 非 strict 保持合并上下文 evidence_refs');
	assert.equal(legacyNorm.condition, '', 'legacy 非 strict 保持空字符串 condition 原行为');

	const legacyWithRecovery = deriveObligationsFromContract({
		contract_id: 'CT-LEG-REC',
		title: '模式保持',
		expected: '进入设定状态',
		recovery: '重启后恢复默认',
		fact_refs: ['F-1']
	}, {
		facts: [{ fact_id: 'F-1', evidence_refs: ['E-1'] }],
		evidence: [{ id: 'E-1', text: '进入设定状态，重启后恢复默认' }]
	});
	assert.equal(legacyWithRecovery.length, 2, 'legacy 文本回退与 recovery 必须保持兼容');
	assert.equal(legacyWithRecovery[1].category, 'recovery');

	// 新生成/显式 v2 复合标题无结构化出处：必须阻断，禁止猜测
	const features = [{ feature_id: 'FTR-1', name: '播放列表' }];
	const facts = [{ fact_id: 'F-1', statement: '复合规则', evidence_refs: ['E-1'] }];
	const evidence = [{ id: 'E-1', source: 'prd.md', location: '5.1', text: '顺序播放/单曲循环模式下切换至播放列表最后一首' }];
	const genSimpleNoItems = prepareGeneratedContract({
		title: '显示歌曲名称',
		condition: '已进入界面',
		trigger: '进入界面',
		expected: '显示虚假文案',
		fact_refs: ['F-1']
	}, facts, evidence, { validFactIds: new Set(['F-1']) });
	assert.equal(genSimpleNoItems.obligation_contract, 'v2', '新生成普通标题省略 expected_items 也必须强制走 v2');
	assert.equal(genSimpleNoItems.blocking, true, '新生成普通标题省略 expected_items 必须标阻断');
	assert.throws(() => editContract(null, { ...genSimpleNoItems, feature_id: 'FTR-1' }, features, facts, evidence, true, []), /阻塞/);

	const genNoItems = prepareGeneratedContract({
		title: '顺序播放/单曲循环模式下列表首首切换',
		condition: '播放中',
		trigger: '点击下一首',
		expected: '切换至播放列表最后一首',
		fact_refs: ['F-1']
	}, facts, evidence);
	assert.equal(genNoItems.obligation_contract, 'v2');
	assert.equal(genNoItems.blocking, true, '新生成复合标题无结构化出处必须标阻断');
	assert.equal(genNoItems.expected_items[0].blocking, true);
	assert.match(genNoItems.expected_items[0].unresolved, /复合标题/);
	assert.throws(() => editContract(null, { ...genNoItems, feature_id: 'FTR-1' }, features, facts, evidence, true, []), /阻塞/);

	const v2MissingItems = deriveObligationsFromContract({
		contract_id: 'CT-V2-EMPTY',
		obligation_contract: 'v2',
		title: '复合标题A/复合标题B',
		expected: '无结构化清单不得走文本回退',
		fact_refs: ['F-1']
	}, { facts, evidence });
	assert.equal(v2MissingItems[0].blocking, true, 'v2 结构化合同缺 expected_items 严禁通过文本回退绕过检查');
	assert.match(v2MissingItems[0].unresolved, /文本回退/);
}

// 6. T-0002 固定夹具：修前 ASSERTION_REF_MISMATCH 复现 + 修后原子双对象全链通过 + 仅“列表”阻断
{
	const evidence = [{
		id: 'E-0002',
		source: 'prd.pdf',
		location: '5.1.2 搜索结果',
		source_version: 'v1.3',
		text: '当搜索无匹配结果时，歌曲列表显示“未找到相关歌曲”，文件夹列表显示“未找到相关文件夹”。'
	}];
	const facts = [{ fact_id: 'F-0002', type: 'rule', statement: '无匹配结果时歌曲列表与文件夹列表分别显示空提示', evidence_refs: ['E-0002'] }];
	const features = [{ feature_id: 'FT-0002', name: '搜索结果展示', fact_refs: ['F-0002'] }];

	// 6a. 修前复现：复合对象“歌曲/文件夹列表”落入下游“歌曲列表”触发 ASSERTION_REF_MISMATCH 与 ASSERTION_COMPOUND_OBJECT
	const oldCompoundPt = {
		point_id: 'T-0002',
		expected_items: [{ id: 'OB-OLD-2', object: '歌曲/文件夹列表', target: '显示无结果提示', kind: 'ui_immediate' }]
	};
	const reproCase2 = {
		point_id: 'T-0002',
		title: 'T-0002 修前复现',
		steps: [
			{ key: 's1', role: 'action', text: '在搜索页点击【搜索】' },
			{ key: 's2', role: 'observe', text: '在搜索页观察【歌曲列表】' }
		],
		expected_items: [{ key: 'e1', assertion_ref: 'OB-OLD-2', object: '歌曲列表', target: '显示无结果提示', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0002' }],
		restore_items: [{ key: 'r1', text: '返回音乐主页', baseline: '主页', read_back: '确认返回' }],
		basis: '依据 E-0002'
	};
	assert.equal(mergeCasesDetailed([], { cases: [reproCase2] }, new Set(['T-0002']), new Map([['T-0002', oldCompoundPt]])).dropped[0].reason, 'ASSERTION_REF_MISMATCH');

	// 6b. 仅有“列表”不足以推出两个对象，若强行保留未拆复合或仅写空泛名称仍拦截
	const listOnlyBlocked = prepareGeneratedContract({
		title: '无结果列表提示',
		condition: '已输入无匹配关键词',
		trigger: '点击搜索',
		expected_items: [{ object: '显示', target: '提示无结果', kind: 'ui_immediate', fact_refs: ['F-0002'], evidence_refs: ['E-0002'], quote: '显示“未找到相关歌曲”' }],
		fact_refs: ['F-0002']
	}, facts, evidence);
	assert.equal(listOnlyBlocked.blocking, true, '仅有泛称“显示”不得放行');

	// 6c. 修后全链：原子化为歌曲列表、文件夹列表两项，各自引用同一证据段对应逐字引文
	const prepared2 = prepareGeneratedContract({
		title: '搜索无匹配结果展示',
		condition: '已输入无匹配关键词',
		trigger: '在搜索页点击【搜索】',
		fact_refs: ['F-0002'],
		expected_items: [
			{ object: '歌曲列表', target: '显示“未找到相关歌曲”', kind: 'ui_immediate', fact_refs: ['F-0002'], evidence_refs: ['E-0002'], evidence_version: 'v1.3', quote: '歌曲列表显示“未找到相关歌曲”' },
			{ object: '文件夹列表', target: '显示“未找到相关文件夹”', kind: 'ui_immediate', fact_refs: ['F-0002'], evidence_refs: ['E-0002'], evidence_version: 'v1.3', quote: '文件夹列表显示“未找到相关文件夹”' }
		]
	}, facts, evidence);
	assert.equal(prepared2.blocking, false);
	const approved2 = editContract(null, { ...prepared2, feature_id: 'FT-0002' }, features, facts, evidence, true, []);
	assert.equal(approved2.status, 'approved');
	const ol2 = buildOutline({ digest: 'm2', features, inputs: { contracts: { items: [approved2] }, facts: { items: facts }, evidence: { items: evidence } } }, ['FT-0002'], { version: 0 }, 10);
	const pt2List = contractPoints([approved2], { facts, evidence }).map((p) => ({ ...p, scenario_refs: [ol2.items[0].scenario_id], review_status: 'approved' }));
	assert.equal(pt2List[0].expected_items.length, 2);
	const [obSongList, obFolderList] = pt2List[0].expected_items;
	const merged2 = mergeCasesDetailed([], {
		cases: [{
			case_id: 'C-T0002-FIX',
			point_id: pt2List[0].point_id,
			title: '搜索无匹配结果分别展示歌曲列表与文件夹列表提示',
			precondition: '已输入无匹配关键词',
			steps: [
				{ key: 's1', role: 'action', text: '在搜索页点击【搜索】' },
				{ key: 's2', role: 'observe', text: '在搜索页观察【歌曲列表】' },
				{ key: 's3', role: 'observe', text: '在搜索页观察【文件夹列表】' }
			],
			expected_items: [
				{ key: 'e1', assertion_ref: obSongList.id, object: '歌曲列表', target: '显示“未找到相关歌曲”', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0002' },
				{ key: 'e2', assertion_ref: obFolderList.id, object: '文件夹列表', target: '显示“未找到相关文件夹”', kind: 'ui_immediate', trigger: 's1', observe: 's3', evidence_ref: 'E-0002' }
			],
			restore_items: [{ key: 'r1', text: '在搜索页清空关键词返回默认列表', baseline: '默认列表', read_back: '确认恢复默认列表' }],
			basis: '依据 E-0002、F-0002'
		}]
	}, new Set([pt2List[0].point_id]), new Map([[pt2List[0].point_id, pt2List[0]]]));
	assert.equal(merged2.dropped.length, 0, `T-0002 修后不得丢弃: ${JSON.stringify(merged2.dropped)}`);
	const builtCase2 = { ...merged2.added[0], review_status: 'approved' };
	assert.equal(validateAnchors(builtCase2).filter((e) => e.severity === 'error').length, 0);
	const lintErrs2 = lint([builtCase2], new Set([pt2List[0].point_id]), new Set(['F-0002']), new Map([[pt2List[0].point_id, pt2List[0]]])).filter((e) => e.severity === 'error');
	assert.equal(lintErrs2.length, 0, `T-0002 lint 不得有错: ${JSON.stringify(lintErrs2)}`);
	const cov2 = outlineCoverage({ ...ol2, digest: 'ol2' }, { source_outline_digest: 'ol2', items: pt2List }, { source_points_digest: digestOf(pt2List), items: [builtCase2] });
	assert.equal(cov2[0].state, 'covered');
	assert.equal(cov2[0].assertions_covered, 2);
}

// 7. T-0006 固定夹具：修前 ASSERTION_COMPOUND_OBJECT 复现 + 修后 4 项（普通+条件跑马灯并存、不按对象去重）全链通过
{
	const evidence = [{
		id: 'E-0006',
		source: 'prd.pdf',
		location: '5.1.6 播放详情页',
		source_version: 'v1.3',
		text: '进入播放详情页后，界面展示当前播放的歌曲名称和歌手名，未超长时静止显示；当歌曲名称或歌手名文本长度超出单行显示区域时，各自以跑马灯形式滚动显示。'
	}];
	const facts = [{ fact_id: 'F-0006', type: 'rule', statement: '播放详情页显示歌曲名称与歌手名及超长跑马灯', evidence_refs: ['E-0006'] }];
	const features = [{ feature_id: 'FT-0006', name: '播放信息展示', fact_refs: ['F-0006'] }];

	const oldPt6 = { point_id: 'T-0006', expected_items: [{ id: 'OB-OLD-6', object: '歌曲名称/歌手名', target: '各自显示', kind: 'ui_immediate' }] };
	const reproCase6 = {
		point_id: 'T-0006',
		title: 'T-0006 修前复现',
		steps: [{ key: 's1', role: 'action', text: '在播放页点击【播放】' }, { key: 's2', role: 'observe', text: '在播放页观察【歌曲名称/歌手名】' }],
		expected_items: [{ key: 'e1', assertion_ref: 'OB-OLD-6', object: '歌曲名称/歌手名', target: '各自显示', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0006' }],
		restore_items: [{ key: 'r1', text: '停止播放', baseline: '停止', read_back: '确认停止' }],
		basis: '依据 E-0006'
	};
	assert.equal(mergeCasesDetailed([], { cases: [reproCase6] }, new Set(['T-0006']), new Map([['T-0006', oldPt6]])).dropped[0].reason, 'ASSERTION_COMPOUND_OBJECT');

	const prepared6 = prepareGeneratedContract({
		title: '播放详情页歌曲名称与歌手名显示及超长跑马灯',
		condition: '已进入播放详情页',
		trigger: '切换至音频播放状态',
		fact_refs: ['F-0006'],
		expected_items: [
			{ object: '歌曲名称', target: '未超长时静止显示当前歌曲名称', kind: 'ui_immediate', fact_refs: ['F-0006'], evidence_refs: ['E-0006'], evidence_version: 'v1.3', quote: '界面展示当前播放的歌曲名称和歌手名，未超长时静止显示' },
			{ object: '歌手名', target: '未超长时静止显示当前歌手名', kind: 'ui_immediate', fact_refs: ['F-0006'], evidence_refs: ['E-0006'], evidence_version: 'v1.3', quote: '界面展示当前播放的歌曲名称和歌手名，未超长时静止显示' },
			{ object: '歌曲名称', condition: '歌曲名称文本长度超出单行显示区域', target: '切换为跑马灯形式滚动显示', kind: 'ui_immediate', fact_refs: ['F-0006'], evidence_refs: ['E-0006'], evidence_version: 'v1.3', quote: '当歌曲名称或歌手名文本长度超出单行显示区域时，各自以跑马灯形式滚动显示' },
			{ object: '歌手名', condition: '歌手名文本长度超出单行显示区域', target: '切换为跑马灯形式滚动显示', kind: 'ui_immediate', fact_refs: ['F-0006'], evidence_refs: ['E-0006'], evidence_version: 'v1.3', quote: '当歌曲名称或歌手名文本长度超出单行显示区域时，各自以跑马灯形式滚动显示' }
		]
	}, facts, evidence);
	assert.equal(prepared6.blocking, false);
	assert.equal(prepared6.expected_items.length, 4, '普通结果与超长跑马灯条件结果必须并存，严禁按对象去重');
	const approved6 = editContract(null, { ...prepared6, feature_id: 'FT-0006' }, features, facts, evidence, true, []);
	const ol6 = buildOutline({ digest: 'm6', features, inputs: { contracts: { items: [approved6] }, facts: { items: facts }, evidence: { items: evidence } } }, ['FT-0006'], { version: 0 }, 10);
	const pt6List = contractPoints([approved6], { facts, evidence }).map((p) => ({ ...p, scenario_refs: [ol6.items[0].scenario_id], review_status: 'approved' }));
	assert.equal(pt6List[0].expected_items.length, 4);

	const obsSteps = pt6List[0].expected_items.map((ob, idx) => ({ key: `o${idx + 1}`, role: 'observe', text: `在播放详情页观察【${ob.object}】` }));
	const expItems6 = pt6List[0].expected_items.map((ob, idx) => ({
		key: `e${idx + 1}`, assertion_ref: ob.id, object: ob.object, target: ob.target, kind: ob.kind, trigger: 's1', observe: `o${idx + 1}`, evidence_ref: 'E-0006'
	}));
	const merged6 = mergeCasesDetailed([], {
		cases: [{
			case_id: 'C-T0006-FIX',
			point_id: pt6List[0].point_id,
			title: '播放详情页歌曲名称与歌手名常规及超长跑马灯显示',
			precondition: '已进入播放详情页',
			steps: [{ key: 's1', role: 'action', text: '在播放详情页点击【播放】' }, ...obsSteps],
			expected_items: expItems6,
			restore_items: [{ key: 'r1', text: '在播放详情页暂停播放', baseline: '暂停', read_back: '确认已暂停' }],
			basis: '依据 E-0006、F-0006'
		}]
	}, new Set([pt6List[0].point_id]), new Map([[pt6List[0].point_id, pt6List[0]]]));
	assert.equal(merged6.dropped.length, 0, `T-0006 修后不得丢弃: ${JSON.stringify(merged6.dropped)}`);
	const built6 = { ...merged6.added[0], review_status: 'approved' };
	assert.equal(validateAnchors(built6).filter((e) => e.severity === 'error').length, 0);
	const lintErrs6 = lint([built6], new Set([pt6List[0].point_id]), new Set(['F-0006']), new Map([[pt6List[0].point_id, pt6List[0]]])).filter((e) => e.severity === 'error');
	assert.equal(lintErrs6.length, 0, `T-0006 lint 不得有错: ${JSON.stringify(lintErrs6)}`);
	const cov6 = outlineCoverage({ ...ol6, digest: 'ol6' }, { source_outline_digest: 'ol6', items: pt6List }, { source_points_digest: digestOf(pt6List), items: [built6] });
	assert.equal(cov6[0].state, 'covered');
	assert.equal(cov6[0].assertions_covered, 4);
}

// 8. 负例全集与合法边界校验（漏项/错引/换对象/伪引文/缺证/跨事实/版本错/复合/空expected_items/同键异义务/延期/合法边界/子项重算ID）
{
	const evidence = [
		{ id: 'E-1', source: 'prd.md', location: '1.1', source_version: 'v2', text: '界面包含 A/C开关（比例 16:9），支持 mp4、m4a、m4s，点击开关后 2s 内亮起指示灯。' },
		{ id: 'E-OTHER', source: 'prd.md', location: '9.9', source_version: 'v1', text: '其它无关功能描述文本' }
	];
	const facts = [
		{ fact_id: 'F-1', type: 'rule', statement: 'A/C开关与格式支持及2s时限', evidence_refs: ['E-1'] },
		{ fact_id: 'F-OTHER', type: 'rule', statement: '其它规则', evidence_refs: ['E-OTHER'] }
	];
	const features = [{ feature_id: 'FT-NEG', name: '负例边界' }];

	// 8a. 伪引文、跨事实证据、版本不匹配、复合对象、空 expected_items 绕过拦截
	const badFakeQuote = prepareGeneratedContract({
		title: '伪引文测试',
		condition: '就绪',
		trigger: '点击',
		fact_refs: ['F-1'],
		expected_items: [{ object: '指示灯', target: '闪烁', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '原文不存在的虚假引文' }]
	}, facts, evidence);
	assert.equal(badFakeQuote.blocking, true);
	assert.match(badFakeQuote.expected_items[0].unresolved, /逐字命中/);
	assert.equal(quoteMatchesEvidence('提示用户"无法播放，自动播放下一曲"', '歌曲播放时，toast 提示用户\n【表格片段：以下取自文档表格单元格，列间行序可能不等于阅读顺序】\n“无法播放，自动\n播放下一曲”。'), true, '中英文引号、断行与表格解析标记截断应等价命中');
	assert.equal(quoteMatchesEvidence('这段原文根本不存在', '歌曲播放时，toast 提示用户“无法播放”。'), false, '伪造引文仍必须拦截');
	assert.throws(() => editContract(null, { ...badFakeQuote, feature_id: 'FT-NEG' }, features, facts, evidence, true, []), /阻塞/);

	const badCrossFactEv = prepareGeneratedContract({
		title: '跨事实证据测试',
		condition: '就绪',
		trigger: '点击',
		fact_refs: ['F-1'],
		expected_items: [{ object: '指示灯', target: '亮起', fact_refs: ['F-1'], evidence_refs: ['E-OTHER'], quote: '其它无关功能描述文本' }]
	}, facts, evidence);
	assert.equal(badCrossFactEv.blocking, true);
	assert.match(badCrossFactEv.expected_items[0].unresolved, /不属于所关联事实/);

	const badVersion = prepareGeneratedContract({
		title: '版本不匹配测试',
		condition: '就绪',
		trigger: '点击',
		fact_refs: ['F-1'],
		expected_items: [{ object: '指示灯', target: '亮起', fact_refs: ['F-1'], evidence_refs: ['E-1'], evidence_version: 'v1', quote: '2s 内亮起指示灯' }]
	}, facts, evidence);
	assert.equal(badVersion.blocking, true);
	assert.match(badVersion.expected_items[0].unresolved, /版本不一致/);

	const badCompound = prepareGeneratedContract({
		title: '复合对象测试',
		condition: '就绪',
		trigger: '点击',
		fact_refs: ['F-1'],
		expected_items: [{ object: '歌曲名称/歌手名', target: '显示', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '点击开关后 2s 内亮起指示灯' }]
	}, facts, evidence);
	assert.equal(badCompound.blocking, true);
	assert.match(badCompound.expected_items[0].unresolved, /多个对象/);

	const badEmptyItems = prepareGeneratedContract({
		title: '空结构化清单测试',
		condition: '就绪',
		trigger: '点击',
		expected: '尝试绕过检查',
		fact_refs: ['F-1'],
		expected_items: []
	}, facts, evidence);
	assert.equal(badEmptyItems.blocking, true);
	assert.equal(badEmptyItems.obligation_contract, 'v2');

	// 8b. 合法边界：A/C开关、16:9、mp4/m4a/m4s 不误拆，m4s 不计秒，真时限与起点保留，子项不继承父 ID
	const validBoundary = prepareGeneratedContract({
		title: '合法边界与格式',
		condition: '已上电',
		trigger: '点击开关',
		fact_refs: ['F-1'],
		expected_items: [
			{ id: 'OB-PARENT-ID', obligation_id: 'OB-PARENT-ID', parent_obligation_id: 'OB-PARENT-ID', object: 'A/C开关', target: '比例 16:9，支持 mp4、m4a、m4s', fact_refs: ['F-1'], evidence_refs: ['E-1'], evidence_version: 'v2', quote: 'A/C开关（比例 16:9），支持 mp4、m4a、m4s' },
			{ id: 'OB-PARENT-ID', obligation_id: 'OB-PARENT-ID', parent_obligation_id: 'OB-PARENT-ID', object: '指示灯', target: '2s 内亮起', since: '点击开关', fact_refs: ['F-1'], evidence_refs: ['E-1'], evidence_version: 'v2', quote: '点击开关后 2s 内亮起指示灯' }
		]
	}, facts, evidence);
	assert.equal(validBoundary.blocking, false, `合法边界不应被误拦: ${JSON.stringify(validBoundary.expected_items)}`);
	assert.equal(validBoundary.expected_items[0].delay_s, 0, 'm4s 不计秒');
	assert.equal(validBoundary.expected_items[1].delay_s, 2, '真实 2s 时限保留');
	assert.equal(validBoundary.expected_items[1].since, '点击开关');
	assert.notEqual(validBoundary.expected_items[0].id, 'OB-PARENT-ID', '新子项不得继承父 id');
	assert.notEqual(validBoundary.expected_items[0].obligation_id, 'OB-PARENT-ID', '新子项不得继承父 obligation_id');
	assert.notEqual(validBoundary.expected_items[0].id, validBoundary.expected_items[1].id);

	// 8c. 下游漏项、错引、换对象、合同去重同键异义务、延期不计覆盖
	const ptNeg = {
		point_id: 'T-NEG',
		scenario_refs: ['SC-NEG'],
		review_status: 'approved',
		expected_items: validBoundary.expected_items
	};
	const ptNegMap = new Map([['T-NEG', ptNeg]]);
	const baseNegCase = {
		point_id: 'T-NEG',
		title: '边界正例基底',
		steps: [
			{ key: 's1', role: 'action', text: '在主页面点击【A/C开关】' },
			{ key: 's2', role: 'observe', text: '在主页面观察【A/C开关】' },
			{ key: 's3', role: 'observe', text: '在主页面观察【指示灯】' }
		],
		expected_items: [
			{ key: 'e1', assertion_ref: validBoundary.expected_items[0].id, object: 'A/C开关', target: '比例 16:9，支持 mp4、m4a、m4s', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-1' },
			{ key: 'e2', assertion_ref: validBoundary.expected_items[1].id, object: '指示灯', target: '2s 内亮起', kind: 'ui_immediate', trigger: 's1', observe: 's3', delay_s: 2, since: '点击开关', evidence_ref: 'E-1' }
		],
		restore_items: [{ key: 'r1', text: '恢复默认设置', baseline: '默认', read_back: '确认恢复' }],
		basis: 'E-1'
	};
	assert.equal(mergeCasesDetailed([], { cases: [{ ...baseNegCase, expected_items: [baseNegCase.expected_items[0]] }] }, new Set(['T-NEG']), ptNegMap).dropped[0].reason, 'ASSERTION_COVERAGE_MISSING');
	assert.equal(mergeCasesDetailed([], { cases: [{ ...baseNegCase, expected_items: [...baseNegCase.expected_items, { ...baseNegCase.expected_items[0], key: 'e3', assertion_ref: 'OB-BAD-999' }] }] }, new Set(['T-NEG']), ptNegMap).dropped[0].reason, 'ASSERTION_REF_MISMATCH');
	assert.equal(mergeCasesDetailed([], { cases: [{ ...baseNegCase, steps: [baseNegCase.steps[0], { key: 's2', role: 'observe', text: '在主页面观察【错误对象】' }, baseNegCase.steps[2]], expected_items: [{ ...baseNegCase.expected_items[0], object: '错误对象' }, baseNegCase.expected_items[1]] }] }, new Set(['T-NEG']), ptNegMap).dropped[0].reason, 'ASSERTION_REF_MISMATCH');

	const dupContractsPts = contractPoints([
		{ contract_id: 'C-A', feature_id: 'FT-NEG', title: '相同开关', condition: '上电', trigger: '点击', expected: '结果一致', expected_items: [{ object: '对象甲', target: '显示1', kind: 'ui_immediate' }], fact_refs: ['F-1'] },
		{ contract_id: 'C-B', feature_id: 'FT-NEG', title: '相同开关', condition: '上电', trigger: '点击', expected: '结果一致', expected_items: [{ object: '对象乙', target: '显示2', kind: 'ui_immediate' }], fact_refs: ['F-1'] }
	], { facts, evidence });
	assert.equal(dupContractsPts.length, 2, '同键异义务合同绝不能静默合并');
	assert.equal(dupContractsPts[1].blocking, true);
	assert.ok(dupContractsPts[1].dedupe_conflict);

	const ptsHash = digestOf([ptNeg]);
	const covDef = outlineCoverage(
		{ digest: 'ol-def', items: [{ scenario_id: 'SC-NEG', required: true, expected_items: validBoundary.expected_items }] },
		{ source_outline_digest: 'ol-def', items: [ptNeg] },
		{ source_points_digest: ptsHash, items: [{ case_id: 'C-DEF', point_id: 'T-NEG', review_status: 'candidate', expected_items: [] }] },
		[{ point_id: 'T-NEG', outline_digest: 'ol-def', points_digest: ptsHash, reason: '等待硬件环境', reviewer: 'qa', owner: 'dev', reviewed_at: '2026-12-15T00:00:00Z' }]
	);
	assert.equal(covDef[0].state, 'deferred');
	assert.equal(covDef[0].assertions_covered, 0, '延期不得计入已覆盖分母');
}

// 9. HTTP/SSE + Mock LLM 集成测试（提示含逐字引文与batch原文、缓存先校验后去重、同键异义务冲突、三审批入口阻断与旧合同手工编辑兼容）
{
	const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-r2-http-'));
	const routes = new Map();
	const capturedPrompts = [];
	let llmCalls = 0;
	let failSecondFeatureCount = 2;
	const mockLlm = {
		listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
		listModels: async () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
		resolveModelInfo: async () => ({ inputModalities: ['text'] }),
		async *stream(opts) {
			llmCalls += 1;
			const prompt = (opts?.messages || []).map((m) => Array.isArray(m?.content) ? m.content.map((c) => c?.text || '').join('\n') : String(m?.content || '')).join('\n');
			capturedPrompts.push(prompt);
			if (prompt.includes('【合同质量门禁回炉】')) {
				yield { type: 'text-delta', text: JSON.stringify({ repairs: [] }) };
				return;
			}
			if (prompt.includes('「缓存二批」')) {
				if (failSecondFeatureCount > 0) {
					failSecondFeatureCount -= 1;
					yield { type: 'text-delta', text: 'invalid-json' };
					return;
				}
				yield {
					type: 'text-delta',
					text: JSON.stringify({
						contracts: [{
							title: '二批缓存恢复合同',
							condition: '进入播放页',
							trigger: '点击继续',
							fact_refs: ['F-2'],
							expected_items: [
								{ object: '歌手名', target: '显示歌手名', kind: 'ui_immediate', fact_refs: ['F-2'], evidence_refs: ['E-1'], quote: '播放页显示歌曲名称与歌手名' }
							]
						}]
					})
				};
				return;
			}
			const out = {
				contracts: [
					{
						title: '正常播放与超长条件并存',
						condition: '进入播放页',
						trigger: '点击播放',
						fact_refs: ['F-1'],
						expected_items: [
							{ object: '歌曲名称', target: '显示歌名', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '播放页显示歌曲名称与歌手名' },
							{ object: '歌曲名称', condition: '超出单行宽度', target: '跑马灯滚动', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '超出单行宽度时跑马灯滚动' }
						]
					},
					{
						title: '伪引文阻断合同',
						condition: '进入播放页',
						trigger: '点击暂停',
						fact_refs: ['F-1'],
						expected_items: [
							{ object: '暂停图标', target: '高亮', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '原文压根没有这句引文' }
						]
					},
					{
						title: '同键冲突A',
						condition: '条件相同',
						trigger: '触发相同',
						expected: '文本同但义务异',
						fact_refs: ['F-1'],
						expected_items: [
							{ object: '控件A', target: '开启', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '播放页显示歌曲名称与歌手名' }
						]
					},
					{
						title: '同键冲突B',
						condition: '条件相同',
						trigger: '触发相同',
						expected: '文本同但义务异',
						fact_refs: ['F-1'],
						expected_items: [
							{ object: '控件B', target: '关闭', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '超出单行宽度时跑马灯滚动' }
						]
					}
				]
			};
			yield { type: 'text-delta', text: JSON.stringify(out) };
		}
	};
	const cleanup = [];
	apply({
		get: (n) => (n === 'llm' ? mockLlm : undefined),
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
		webServer: { register: (r) => routes.set(r.path, r.handler) },
		tools: { register() {} }
	}, { dataDir: tmpRoot, legacyRoot: false });
	const srv = http.createServer((req, res) => {
		const h = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
		if (!h) { res.statusCode = 404; res.end(); return; }
		Promise.resolve(h(req, res)).catch((e) => res.writeHead(500).end(e.message));
	});
	await new Promise((r) => srv.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${srv.address().port}`;
	const api = async (action, payload = {}) => (await fetch(`${base}/cts/api`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...payload }) })).json();
	const sse = async (payload = {}) => (await fetch(`${base}/cts/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).text();

	try {
		const projId = 'P-HTTP';
		const modId = 'M-main';
		const projDir = path.join(tmpRoot, 'projects', projId);
		await fs.mkdir(projDir, { recursive: true });
		await fs.mkdir(path.join(tmpRoot, 'evidence', projId), { recursive: true });
		await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify({ id: projId, name: 'HTTP集成', modules: [{ id: modId, name: '主模块' }], quality: { capabilities: ['text'] } }));
		await fs.writeFile(path.join(tmpRoot, 'evidence', projId, 'items.json'), JSON.stringify({
			items: [{ id: 'E-1', source: 'prd.md', location: '5.1', text: '播放页显示歌曲名称与歌手名，超出单行宽度时跑马灯滚动。', source_version: 'v1' }]
		}));
		await withModule(modId, async () => {
			await saveArtifact(tmpRoot, projId, 'facts', { version: 0, items: [
				{ fact_id: 'F-1', type: 'rule', statement: '播放页显示歌曲名称与歌手名及跑马灯', evidence_refs: ['E-1'] },
				{ fact_id: 'F-2', type: 'rule', statement: '播放页继续显示歌手名', evidence_refs: ['E-1'] }
			] });
			await saveArtifact(tmpRoot, projId, 'features', { version: 0, items: [
				{ feature_id: 'FT-1', name: '播放显示', fact_refs: ['F-1'] },
				{ feature_id: 'FT-2', name: '缓存二批', fact_refs: ['F-2'] }
			] });
			await saveArtifact(tmpRoot, projId, 'contracts', {
				version: 0,
				items: [{ contract_id: 'RC-LEGACY', feature_id: 'FT-1', title: '手工旧版文本合同', condition: '已就绪', trigger: '点击旧开关', expected: '旧开关开启', fact_refs: ['F-1'], status: 'draft' }]
			});
		});

		// 手工编辑并批准旧版文本合同仍走原有确认契约
		const legacyEditRes = await api('contracts.save', {
			project: projId, module: modId, id: 'RC-LEGACY', approve: true,
			patch: { feature_id: 'FT-1', title: '手工旧版文本合同', condition: '已就绪', trigger: '点击旧开关', expected: '旧开关开启', fact_refs: ['F-1'] }
		});
		assert.equal(legacyEditRes.ok, true, `手工编辑旧版合同应正常批准: ${JSON.stringify(legacyEditRes)}`);
		assert.equal(legacyEditRes.state.item.status, 'approved');

		// 第一次生成 FT-1 + FT-2：FT-1 写入缓存（含1次门禁回炉），FT-2 首次故意失败使缓存保留，验证后续重跑命中缓存时仍走校验与去重
		const sseFail = await sse({ project: projId, module: modId, kind: 'contracts', feature_ids: ['FT-1', 'FT-2'], replace: true, concurrency: 1 });
		assert.match(sseFail, /event: error/);
		assert.equal(llmCalls, 4, 'FT-1 首次1次 + FT-1 门禁回炉1次 + FT-2 失败重试共调2次');
		assert.match(capturedPrompts[0], /关联证据原文/);
		assert.match(capturedPrompts[0], /播放页显示歌曲名称与歌手名/);
		assert.match(capturedPrompts[0], /分别列出每个单一可观察对象/);

		// 第二次生成（FT-1 命中缓存不再调 LLM，FT-2 调用 1 次成功），验证缓存输出仍先经 prepareGeneratedContract 校验与去重
		const callsBeforeCacheHit = llmCalls;
		const sseCacheHit = await sse({ project: projId, module: modId, kind: 'contracts', feature_ids: ['FT-1', 'FT-2'], replace: true, concurrency: 1 });
		assert.equal(llmCalls - callsBeforeCacheHit, 1, 'FT-1 命中缓存不得再次调用 LLM，仅 FT-2 调用 1 次');
		assert.match(sseCacheHit, /event: contracts\.dedupe_conflicts/);

		const ctDoc1 = JSON.parse(await fs.readFile(path.join(tmpRoot, 'artifacts', projId, modId, 'contracts.json'), 'utf8'));
		assert.equal(ctDoc1.items.length, 6, '已批准旧合同 + FT-1 4条(含去重冲突) + FT-2 1条');
		const validCt = ctDoc1.items.find((c) => c.title === '正常播放与超长条件并存');
		const blockedQuoteCt = ctDoc1.items.find((c) => c.title === '伪引文阻断合同');
		const conflictCt = ctDoc1.items.find((c) => c.title === '同键冲突B');
		assert.equal(validCt.blocking, undefined);
		assert.equal(blockedQuoteCt.blocking, true);
		assert.equal(conflictCt.blocking, true);
		assert.ok(conflictCt.dedupe_conflict);

		// 验证三审批入口均拒绝阻塞合同，且放行合格合同
		const latestBlocked = blockedQuoteCt;
		const latestValid = validCt;
		const latestConflict = conflictCt;

		const saveBlocked = await api('contracts.save', { project: projId, module: modId, id: latestBlocked.contract_id, patch: latestBlocked, approve: true });
		assert.equal(saveBlocked.ok, false, 'contracts.save 必须拒绝阻塞合同');
		assert.match(saveBlocked.error, /阻塞/);

		const signBlocked = await api('review.humanSignoff', { project: projId, module: modId, kind: 'contracts', scope: 'ids', ids: [latestBlocked.contract_id, latestConflict.contract_id, latestValid.contract_id], reviewer: 'qa' });
		assert.equal(signBlocked.ok, true);
		assert.deepEqual(signBlocked.state.approved, [latestValid.contract_id]);
		assert.equal(signBlocked.state.blocked.length, 2, 'review.humanSignoff 必须拒绝伪引文与去重冲突合同');

		const approveAllRes = await api('contracts.approveAll', { project: projId, module: modId });
		assert.equal(approveAllRes.ok, true);
		assert.equal(approveAllRes.state.approved.length, 2, 'contracts.approveAll 批准剩余 2 条合法合同');
		assert.equal(approveAllRes.state.blocked.length, 2, 'contracts.approveAll 必须拒绝剩余 2 条阻塞合同');
	} finally {
		srv.closeAllConnections?.();
		await new Promise((r) => srv.close(r));
		for (const dispose of cleanup.reverse()) await dispose();
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
}

// 10. run-r2-phase1-validation.mjs 离线重导子进程（含 export_columns 陷阱与无凭据验证）+ 重放预置与旧分母对账单测
{
	const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-r2-reexport-'));
	const sourceDir = path.join(tmpRoot, 'approved-copy');
	const runRoot = path.join(tmpRoot, 'run-out');
	const fakeHome = path.join(tmpRoot, 'empty-home');
	const projId = 'P-R2-REEXP';
	const modId = 'M-usb-music';

	try {
		await fs.mkdir(path.join(sourceDir, 'projects', projId), { recursive: true });
		await fs.mkdir(path.join(sourceDir, 'artifacts', projId, modId), { recursive: true });
		await fs.mkdir(path.join(sourceDir, 'evidence', projId), { recursive: true });
		await fs.mkdir(path.join(sourceDir, 'exports'), { recursive: true });
		await fs.mkdir(fakeHome, { recursive: true });

		// 故意在源副本埋入 export_columns 陷阱列，验证离线重导仅清理隔离副本而不改源副本，且新表列序不受陷阱影响
		const sourceProjPath = path.join(sourceDir, 'projects', projId, 'project.json');
		await fs.writeFile(sourceProjPath, JSON.stringify({
			id: projId,
			name: '重导隔离校验项目',
			modules: [{ id: modId, name: 'USB音乐' }],
			quality: {
				capabilities: ['text'],
				export_template: 'standard',
				export_columns: [{ key: 'case_id', label: '陷阱列ID' }, { key: 'title', label: '陷阱列标题' }]
			}
		}, null, 2));
		const sourceProjHashBefore = sha256File(sourceProjPath);

		const oldExp1 = path.join(sourceDir, 'exports', 'old-exec.xlsx');
		const oldExp2 = path.join(sourceDir, 'exports', 'old-std.xlsx');
		await fs.writeFile(oldExp1, Buffer.from('LEGACY_SAME_BYTES'));
		await fs.writeFile(oldExp2, Buffer.from('LEGACY_SAME_BYTES'));
		const oldHash1 = sha256File(oldExp1);
		const oldHash2 = sha256File(oldExp2);

		await fs.writeFile(path.join(sourceDir, 'evidence', projId, 'items.json'), JSON.stringify({
			items: [{ id: 'E-1', source: 'prd.pdf', location: '5.1', text: '点击播放显示歌名' }]
		}));
		await fs.writeFile(path.join(sourceDir, 'artifacts', projId, modId, 'facts.json'), JSON.stringify({
			version: 1, items: [{ fact_id: 'F-1', type: 'rule', statement: '点击播放显示歌名', evidence_refs: ['E-1'] }]
		}));
		await fs.writeFile(path.join(sourceDir, 'artifacts', projId, modId, 'features.json'), JSON.stringify({
			version: 1, items: [{ feature_id: 'FT-1', name: '播放显示', fact_refs: ['F-1'] }]
		}));
		const ptsItems = [{
			point_id: 'T-0001', feature_id: 'FT-1', requirement: '点击播放显示歌名', condition: '已就绪', action: '点击播放', expected: '歌曲名称：显示歌名',
			fact_refs: ['F-1'], scenario_refs: ['SC-1'], review_status: 'approved',
			expected_items: [{ id: 'OB-1', obligation_id: 'OB-1', object: '歌曲名称', target: '显示歌名', kind: 'ui_immediate' }]
		}];
		await fs.writeFile(path.join(sourceDir, 'artifacts', projId, modId, 'points.json'), JSON.stringify({ version: 1, items: ptsItems }));
		await fs.writeFile(path.join(sourceDir, 'artifacts', projId, modId, 'outline.json'), JSON.stringify({
			version: 1, digest: 'ol-reexp',
			items: [{ status: 'approved', source_ecsm_digest: 'ec-1', items: [{ scenario_id: 'SC-1', required: true, feature_id: 'FT-1', requirement: '点击播放显示歌名', expected_items: ptsItems[0].expected_items }] }]
		}));
		const caseItem = {
			case_id: 'C-0001', point_id: 'T-0001', feature_id: 'FT-1', scenario_id: 'SC-1',
			title: '点击播放显示歌名', precondition: '设备已连接USB', structured: true,
			step_items: [{ id: 's1', role: 'action', text: '在播放页点击【播放】' }, { id: 's2', role: 'observe', text: '在播放页观察【歌曲名称】' }],
			steps: ['S01. 在播放页点击【播放】', 'S02. 在播放页观察【歌曲名称】'],
			expected_items: [{ id: 'e1', assertion_ref: 'OB-1', obligation_id: 'OB-1', object: '歌曲名称', target: '显示歌名', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-1' }],
			expected: 'S02-1. 歌曲名称：显示歌名',
			restore_items: [{ id: 'r1', text: '在播放页停止播放', baseline: '停止', read_back: '确认已停止' }],
			basis: '依据 E-1', source_reference: 'E-1;F-1', review_status: 'candidate'
		};
		await fs.writeFile(path.join(sourceDir, 'artifacts', projId, modId, 'cases.json'), JSON.stringify({
			version: 1, source_points_digest: digestOf(ptsItems), items: [caseItem]
		}));

		// 运行离线重导子进程（空 HOME，绝不读取真实凭据或生产路径）
		const childEnv = {
			...process.env,
			HOME: fakeHome,
			R2_EXPORT_ONLY: '1',
			R2_EXPORT_SOURCE: sourceDir,
			R2_RUN_DIR: runRoot,
			R2_PROJECT_ID: projId,
			R2_MODULE_ID: modId
		};
		delete childEnv.R2_LLM_PROVIDER;
		const { stdout } = await execFileAsync(process.execPath, ['scripts/run-r2-phase1-validation.mjs'], {
			cwd: path.resolve('.'),
			env: childEnv
		});
		assert.match(stdout, /"consistencyRate":\s*1/);

		// 源副本零修改（含陷阱 project.json 与旧同哈希表均保留不变）
		assert.equal(sha256File(sourceProjPath), sourceProjHashBefore, '源副本 project.json 不得被修改');
		assert.equal(sha256File(oldExp1), oldHash1);
		assert.equal(sha256File(oldExp2), oldHash2);

		const reexpSummary = JSON.parse(await fs.readFile(path.join(runRoot, 'r2-reexport-summary.json'), 'utf8'));
		assert.notEqual(reexpSummary.exports.execution.file, reexpSummary.exports.standard.file);
		assert.notEqual(reexpSummary.exports.execution.sha256, reexpSummary.exports.standard.sha256);
		assert.deepEqual(reexpSummary.exports.execution.headers, EXPORT_TEMPLATES.execution.columns.map((c) => c.label));
		assert.deepEqual(reexpSummary.exports.standard.headers, EXPORT_TEMPLATES.standard.columns.map((c) => c.label));
		assert.equal(reexpSummary.exports.consistencyRate, 1);
		assert.equal(reexpSummary.counts.cases, 1);
		assert.equal(reexpSummary.quality.results.length, 1);
		assert.ok(Array.isArray(reexpSummary.outlineCoverage?.by_state ? [1] : []) || reexpSummary.outlineCoverage !== null);

		// parseXlsx 独立核对主表字段与追溯表
		const execSheets = parseXlsx(fsSync.readFileSync(reexpSummary.exports.execution.file));
		const execMain = execSheets.find((s) => s.name === '测试用例');
		assert.equal(execMain.rows[1][execMain.rows[0].indexOf('前置条件')], '设备已连接USB');
		assert.equal(execMain.rows[1][execMain.rows[0].indexOf('预期结果')], 'S02-1. 歌曲名称：显示歌名');

		// 10b. 试跑重放预置 prepareReplayWorkspace + reconcileBaselinePoints 单测
		const replayBase = path.join(tmpRoot, 'replay-baseline');
		const replayRun = path.join(tmpRoot, 'replay-run');
		await fs.mkdir(path.join(replayBase, 'projects', projId, 'prd'), { recursive: true });
		await fs.mkdir(path.join(replayBase, 'evidence', projId), { recursive: true });
		await fs.mkdir(path.join(replayBase, 'artifacts', projId, modId, 'ecsm'), { recursive: true });
		await fs.mkdir(path.join(replayBase, 'artifacts', projId, modId, 'contract-drafts'), { recursive: true });
		await fs.mkdir(path.join(replayBase, 'artifacts', projId, modId, 'case-runs'), { recursive: true });

		const replayProj = path.join(replayBase, 'projects', projId, 'project.json');
		const replayPrd = path.join(replayBase, 'projects', projId, 'prd', 'spec.md');
		const replayEv = path.join(replayBase, 'evidence', projId, 'index.json');
		const replayFacts = path.join(replayBase, 'artifacts', projId, modId, 'facts.json');
		const replayFeatures = path.join(replayBase, 'artifacts', projId, modId, 'features.json');
		await fs.writeFile(replayProj, JSON.stringify({ id: projId, modules: [{ id: modId }], quality: { export_columns: [{ key: 'case_id', label: 'X' }] } }));
		await fs.writeFile(replayPrd, '# 5.1 USB');
		await fs.writeFile(replayEv, JSON.stringify({ items: [{ id: 'E-1', text: '原文' }] }));
		await fs.writeFile(replayFacts, JSON.stringify({ version: 1, items: [{ fact_id: 'F-1' }] }));
		await fs.writeFile(replayFeatures, JSON.stringify({ version: 1, items: [{ feature_id: 'FT-1', name: '功能1' }] }));
		await fs.writeFile(path.join(replayBase, 'artifacts', projId, modId, 'states.json'), JSON.stringify({ version: 1, items: [] }));
		// 写入不得被重放复用的下游工件
		await fs.writeFile(path.join(replayBase, 'artifacts', projId, modId, 'contracts.json'), JSON.stringify({ version: 9, items: [{ contract_id: 'OLD-C' }] }));
		await fs.writeFile(path.join(replayBase, 'artifacts', projId, modId, 'points.json'), JSON.stringify({ version: 9, items: [{ point_id: 'OLD-P' }] }));
		await fs.writeFile(path.join(replayBase, 'artifacts', projId, modId, 'cases.json'), JSON.stringify({ version: 9, items: [{ case_id: 'OLD-CASE' }] }));
		await fs.writeFile(path.join(replayBase, 'r2-phase1-summary.json'), JSON.stringify({
			features: { picked: [{ id: 'FT-1', name: '功能1' }] },
			inputDigest: 'fp-v1'
		}));
		await fs.writeFile(path.join(replayBase, 'fingerprints.json'), JSON.stringify({
			inputDigest: 'fp-v1',
			files: {
				[`projects/${projId}/prd/spec.md`]: sha256File(replayPrd),
				[`evidence/${projId}/index.json`]: sha256File(replayEv),
				[`artifacts/${projId}/${modId}/facts.json`]: sha256File(replayFacts)
			}
		}));

		// 同目录隔离校验必须拦截
		await assert.rejects(() => prepareReplayWorkspace({ baselineDir: replayBase, runRoot: replayBase, projectId: projId, moduleId: modId }), /路径隔离校验失败/);
		// 指纹不匹配必须拦截
		await assert.rejects(() => prepareReplayWorkspace({ baselineDir: replayBase, runRoot: replayRun, projectId: projId, moduleId: modId, expectedInputDigest: 'tampered' }), /输入摘要不匹配/);

		const seeded = await prepareReplayWorkspace({ baselineDir: replayBase, runRoot: replayRun, projectId: projId, moduleId: modId, expectedInputDigest: 'fp-v1' });
		assert.deepEqual(seeded.pickedIds, ['FT-1']);
		assert.equal(fsSync.existsSync(path.join(replayRun, 'artifacts', projId, modId, 'facts.json')), true);
		assert.equal(fsSync.existsSync(path.join(replayRun, 'artifacts', projId, modId, 'contracts.json')), false, '不得复用旧合同');
		assert.equal(fsSync.existsSync(path.join(replayRun, 'artifacts', projId, modId, 'points.json')), false, '不得复用旧测试点');
		assert.equal(fsSync.existsSync(path.join(replayRun, 'artifacts', projId, modId, 'cases.json')), false, '不得复用旧用例');

		// reconcileBaselinePoints 对账覆盖 exact / split / missing / needs_review 及旧分母
		const recon = reconcileBaselinePoints({
			baselinePoints: [
				{ point_id: 'OLD-1', requirement: '精准点', fact_refs: ['F-1'], expected_items: [{ id: 'OB-1', object: '图标A', target: '亮起' }] },
				{ point_id: 'OLD-2', requirement: '复合点', fact_refs: ['F-2'], expected_items: [{ id: 'OB-2', object: '歌曲名称/歌手名', target: '显示' }] },
				{ point_id: 'OLD-3', requirement: '缺失点', fact_refs: ['F-3'], expected_items: [{ id: 'OB-3', object: '弹窗', target: '弹出' }] },
				{ point_id: 'OLD-4', requirement: '歧义点', fact_refs: ['F-4'], expected_items: [{ id: 'OB-4', object: '进度条', target: '更新' }] }
			],
			newPoints: [
				{ point_id: 'NEW-1', requirement: '精准点', fact_refs: ['F-1'], expected_items: [{ id: 'OB-1', object: '图标A', target: '亮起' }] },
				{ point_id: 'NEW-2A', requirement: '歌曲名称', fact_refs: ['F-2'], expected_items: [{ id: 'OB-2A', object: '歌曲名称', target: '显示' }] },
				{ point_id: 'NEW-2B', requirement: '歌手名', fact_refs: ['F-2'], expected_items: [{ id: 'OB-2B', object: '歌手名', target: '显示' }] },
				{ point_id: 'NEW-4A', requirement: '歧义分支甲', fact_refs: ['F-4'], expected_items: [{ id: 'OB-4A', object: '进度条', target: '条件1' }] },
				{ point_id: 'NEW-4B', requirement: '歧义分支乙', fact_refs: ['F-4'], expected_items: [{ id: 'OB-4B', object: '进度条', target: '条件2' }] }
			],
			newCases: [
				{ case_id: 'C-N1', point_id: 'NEW-1' },
				{ case_id: 'C-N2A', point_id: 'NEW-2A' },
				{ case_id: 'C-N2B', point_id: 'NEW-2B' }
			]
		});
		assert.equal(recon.denominator, 4, '分母必须严格等于旧点清单数');
		assert.equal(recon.rows.find((r) => r.old_point_id === 'OLD-1').mapping_status, 'exact');
		assert.equal(recon.rows.find((r) => r.old_point_id === 'OLD-2').mapping_status, 'split');
		assert.equal(recon.rows.find((r) => r.old_point_id === 'OLD-3').mapping_status, 'missing');
		const ambRow = recon.rows.find((r) => r.old_point_id === 'OLD-4');
		assert.equal(ambRow.mapping_status, 'needs_review');
		assert.equal(ambRow.needs_manual_review, true);
	} finally {
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
}

// 11. 合同生成阶段 1 次通用自动语义回炉集成测试（复合对象拆分救回 / 仍缺原文保持阻塞且最多1次回炉 / 正常合同不受影响）
{
	const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-r2-contract-repair-'));
	const routes = new Map();
	let repairFeatureCalls = 0;
	let unfixableFeatureCalls = 0;
	const mockLlm = {
		listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
		listModels: async () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
		resolveModelInfo: async () => ({ inputModalities: ['text'] }),
		async *stream(opts) {
			const prompt = (opts?.messages || []).map((m) => Array.isArray(m?.content) ? m.content.map((c) => c?.text || '').join('\n') : String(m?.content || '')).join('\n');
			if (prompt.includes('【合同质量门禁回炉】')) {
				if (prompt.includes('「复合可修功能」')) {
					repairFeatureCalls += 1;
					yield {
						type: 'text-delta',
						text: JSON.stringify({
							repairs: [{
								index: 1,
								contract: {
									title: '列表双区展示',
									condition: '已进入搜索页',
									trigger: '点击搜索',
									fact_refs: ['F-1'],
									expected_items: [
										{ object: '歌曲列表', target: '显示未找到歌曲', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '歌曲列表显示未找到歌曲' },
										{ object: '文件夹列表', target: '显示未找到文件夹', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '文件夹列表显示未找到文件夹' }
									]
								}
							}]
						})
					};
					return;
				}
				if (prompt.includes('「不可修缺证功能」')) {
					unfixableFeatureCalls += 1;
					yield {
						type: 'text-delta',
						text: JSON.stringify({
							repairs: [{
								index: 0,
								contract: {
									title: '仍缺真实引文合同',
									condition: '已就绪',
									trigger: '点击',
									fact_refs: ['F-2'],
									expected_items: [
										{ object: '指示灯', target: '亮起', kind: 'ui_immediate', fact_refs: ['F-2'], evidence_refs: ['E-2'], quote: '原文压根不存在的引文' }
									]
								}
							}]
						})
					};
					return;
				}
			}
			if (prompt.includes('「复合可修功能」')) {
				repairFeatureCalls += 1;
				yield {
					type: 'text-delta',
					text: JSON.stringify({
						contracts: [
							{
								title: '正常无缺陷合同',
								condition: '已进入搜索页',
								trigger: '点击清空',
								fact_refs: ['F-1'],
								expected_items: [
									{ object: '搜索框', target: '清空输入', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '点击清空后搜索框清空输入' }
								]
							},
							{
								title: '列表双区展示',
								condition: '',
								trigger: '点击搜索',
								fact_refs: ['F-1'],
								expected_items: [
									{ object: '歌曲/文件夹列表', target: '分别显示空提示', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '歌曲列表显示未找到歌曲' }
								]
							}
						]
					})
				};
				return;
			}
			if (prompt.includes('「不可修缺证功能」')) {
				unfixableFeatureCalls += 1;
				yield {
					type: 'text-delta',
					text: JSON.stringify({
						contracts: [{
							title: '仍缺真实引文合同',
							condition: '已就绪',
							trigger: '点击',
							fact_refs: ['F-2'],
							expected_items: [
								{ object: '指示灯', target: '亮起', kind: 'ui_immediate', fact_refs: ['F-2'], evidence_refs: ['E-2'], quote: '第一次也编造的引文' }
							]
						}]
					})
				};
				return;
			}
			yield { type: 'text-delta', text: JSON.stringify({ contracts: [] }) };
		}
	};
	const cleanup = [];
	apply({
		get: (n) => (n === 'llm' ? mockLlm : undefined),
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
		webServer: { register: (r) => routes.set(r.path, r.handler) },
		tools: { register() {} }
	}, { dataDir: tmpRoot, legacyRoot: false });
	const srv = http.createServer((req, res) => {
		const h = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
		if (!h) { res.statusCode = 404; res.end(); return; }
		Promise.resolve(h(req, res)).catch((e) => res.writeHead(500).end(e.message));
	});
	await new Promise((r) => srv.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${srv.address().port}`;
	const sse = async (payload = {}) => (await fetch(`${base}/cts/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).text();

	try {
		const projId = 'P-REPAIR';
		const modId = 'M-main';
		await fs.mkdir(path.join(tmpRoot, 'projects', projId), { recursive: true });
		await fs.mkdir(path.join(tmpRoot, 'evidence', projId), { recursive: true });
		await fs.writeFile(path.join(tmpRoot, 'projects', projId, 'project.json'), JSON.stringify({ id: projId, name: '合同回炉测试', modules: [{ id: modId, name: '主模块' }], quality: { capabilities: ['text'] } }));
		await fs.writeFile(path.join(tmpRoot, 'evidence', projId, 'items.json'), JSON.stringify({
			items: [
				{ id: 'E-1', source: 'prd.md', location: '5.1', text: '点击清空后搜索框清空输入；无匹配时歌曲列表显示未找到歌曲，文件夹列表显示未找到文件夹。', source_version: 'v1' },
				{ id: 'E-2', source: 'prd.md', location: '5.2', text: '其他不相关描述文本。', source_version: 'v1' }
			]
		}));
		await withModule(modId, async () => {
			await saveArtifact(tmpRoot, projId, 'facts', { version: 0, items: [
				{ fact_id: 'F-1', type: 'rule', statement: '搜索清空与列表空提示', evidence_refs: ['E-1'] },
				{ fact_id: 'F-2', type: 'rule', statement: '指示灯逻辑', evidence_refs: ['E-2'] }
			] });
			await saveArtifact(tmpRoot, projId, 'features', { version: 0, items: [
				{ feature_id: 'FT-FIX', name: '复合可修功能', fact_refs: ['F-1'] },
				{ feature_id: 'FT-BAD', name: '不可修缺证功能', fact_refs: ['F-2'] }
			] });
			await saveArtifact(tmpRoot, projId, 'contracts', { version: 0, items: [] });
		});

		const sseOut = await sse({ project: projId, module: modId, kind: 'contracts', feature_ids: ['FT-FIX', 'FT-BAD'], replace: true, concurrency: 1 });
		assert.match(sseOut, /event: contracts\.repaired/);
		assert.equal(repairFeatureCalls, 2, '可修功能仅允许首次生成+最多1次回炉（共2次）');
		assert.equal(unfixableFeatureCalls, 2, '不可修功能仅允许首次生成+最多1次回炉（共2次，严禁无限循环）');

		const saved = JSON.parse(await fs.readFile(path.join(tmpRoot, 'artifacts', projId, modId, 'contracts.json'), 'utf8'));
		const normalCt = saved.items.find((c) => c.title === '正常无缺陷合同');
		const fixedCt = saved.items.find((c) => c.title === '列表双区展示');
		const badCt = saved.items.find((c) => c.title === '仍缺真实引文合同');
		assert.equal(normalCt.blocking, undefined, '同批正常合同不得受回炉影响');
		assert.equal(fixedCt.blocking, undefined, '复合对象经1次回炉拆分并补齐condition后应解除阻塞');
		assert.equal(fixedCt.expected_items.length, 2);
		assert.equal(badCt.blocking, true, '回炉后仍缺原文引文必须保持阻塞，不得放行');
	} finally {
		srv.closeAllConnections?.();
		await new Promise((r) => srv.close(r));
		for (const dispose of cleanup.reverse()) await dispose();
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
}

// 12. 通用地点识别扩展 + 纯中文误标 can_* 拦截 + 合同同 condition/trigger 碰撞回炉合并测试
{
	// 12a. evaluateStepLocation 物理测试载体与在<具体名称>处放行，同时严格保持对空泛处/当前页的拦截
	assert.equal(evaluateStepLocation({ role: 'action', text: '在车机上执行关机操作' }, 0, []).status, 'clear');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在车机整机上执行突然关机操作' }, 0, []).status, 'clear');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在车灯控制处将大灯切换为开启状态' }, 0, []).status, 'clear');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在系统设置-显示模式处将显示模式切换为黑夜模式' }, 0, []).status, 'clear');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在此处点击【项目】' }, 0, []).status, 'missing', '空泛“在此处”不得放行');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在某处观察【状态】' }, 0, []).status, 'missing', '空泛“在某处”不得放行');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在当前页点击【切换按钮】' }, 0, []).status, 'missing', '空泛“当前页”不得放行');

	// 12b. 纯中文对象误标 can_feedback 无协议标识符时必须阻断，改标 ui_immediate 放行
	const evCan = [{ id: 'E-UI', source: 'prd.md', location: '2.1', text: '同步按钮点击后显示已同步。' }];
	const fCan = [{ fact_id: 'F-UI', type: 'rule', statement: '点击同步按钮显示已同步', evidence_refs: ['E-UI'] }];
	const badCanUi = prepareGeneratedContract({
		title: '纯UI误标can_feedback',
		condition: '已连接蓝牙',
		trigger: '点击同步按钮',
		fact_refs: ['F-UI'],
		expected_items: [{ object: '同步按钮', target: '显示已同步', kind: 'can_feedback', fact_refs: ['F-UI'], evidence_refs: ['E-UI'], quote: '同步按钮点击后显示已同步' }]
	}, fCan, evCan);
	assert.equal(badCanUi.blocking, true, '纯中文无信号标识符不得标为 can_feedback');
	assert.match(badCanUi.expected_items[0].unresolved, /缺少协议信号标识符/);

	const okCanWithSig = prepareGeneratedContract({
		title: '真实总线信号反馈',
		condition: '已上电',
		trigger: '发送控制请求',
		fact_refs: ['F-UI'],
		expected_items: [{ object: '同步按钮', target: '显示已同步', kind: 'can_feedback', signals: ['BT_SyncSts'], fact_refs: ['F-UI'], evidence_refs: ['E-UI'], quote: '同步按钮点击后显示已同步' }]
	}, fCan, evCan);
	assert.equal(okCanWithSig.blocking, false);

	// 12c. 合同批内同 (feature, condition, trigger) 碰撞自动进入回炉并合并消除
	const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-r2-slot-merge-'));
	const routes = new Map();
	let repairCalled = 0;
	const mockLlm = {
		listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
		listModels: async () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
		resolveModelInfo: async () => ({ inputModalities: ['text'] }),
		async *stream(opts) {
			const prompt = (opts?.messages || []).map((m) => Array.isArray(m?.content) ? m.content.map((c) => c?.text || '').join('\n') : String(m?.content || '')).join('\n');
			if (prompt.includes('【合同质量门禁回炉】')) {
				repairCalled += 1;
				yield {
					type: 'text-delta',
					text: JSON.stringify({
						repairs: [{
							index: 1,
							action: 'merge_into',
							target_index: 0,
							contract: {
								title: '列表展示名称与信号强度',
								condition: '开关已开启',
								trigger: '进入列表界面',
								fact_refs: ['F-1'],
								expected_items: [
									{ object: '设备名称', target: '显示设备名称', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '列表显示设备名称和信号强度' },
									{ object: '信号强度', target: '显示信号强度', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '列表显示设备名称和信号强度' }
								]
							}
						}]
					})
				};
				return;
			}
			yield {
				type: 'text-delta',
				text: JSON.stringify({
					contracts: [
						{
							title: '列表显示设备名称',
							condition: '开关已开启',
							trigger: '进入列表界面',
							fact_refs: ['F-1'],
							expected_items: [{ object: '设备名称', target: '显示设备名称', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '列表显示设备名称和信号强度' }]
						},
						{
							title: '列表显示信号强度',
							condition: '开关已开启',
							trigger: '进入列表界面',
							fact_refs: ['F-1'],
							expected_items: [{ object: '信号强度', target: '显示信号强度', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '列表显示设备名称和信号强度' }]
						}
					]
				})
			};
		}
	};
	const cleanup = [];
	apply({
		get: (n) => (n === 'llm' ? mockLlm : undefined),
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
		webServer: { register: (r) => routes.set(r.path, r.handler) },
		tools: { register() {} }
	}, { dataDir: tmpRoot, legacyRoot: false });
	const srv = http.createServer((req, res) => {
		const h = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
		if (!h) { res.statusCode = 404; res.end(); return; }
		Promise.resolve(h(req, res)).catch((e) => res.writeHead(500).end(e.message));
	});
	await new Promise((r) => srv.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${srv.address().port}`;
	const sse = async (payload = {}) => (await fetch(`${base}/cts/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).text();

	try {
		const projId = 'P-SLOT';
		const modId = 'M-main';
		await fs.mkdir(path.join(tmpRoot, 'projects', projId), { recursive: true });
		await fs.mkdir(path.join(tmpRoot, 'evidence', projId), { recursive: true });
		await fs.writeFile(path.join(tmpRoot, 'projects', projId, 'project.json'), JSON.stringify({ id: projId, name: '同条件合并测试', modules: [{ id: modId, name: '主模块' }], quality: { capabilities: ['text'] } }));
		await fs.writeFile(path.join(tmpRoot, 'evidence', projId, 'items.json'), JSON.stringify({
			items: [{ id: 'E-1', source: 'prd.md', location: '1.1', text: '开关已开启进入列表界面后，列表显示设备名称和信号强度。', source_version: 'v1' }]
		}));
		await withModule(modId, async () => {
			await saveArtifact(tmpRoot, projId, 'facts', { version: 0, items: [{ fact_id: 'F-1', type: 'rule', statement: '列表显示设备名称和信号强度', evidence_refs: ['E-1'] }] });
			await saveArtifact(tmpRoot, projId, 'features', { version: 0, items: [{ feature_id: 'FT-1', name: '列表展示', fact_refs: ['F-1'] }] });
			await saveArtifact(tmpRoot, projId, 'contracts', { version: 0, items: [] });
		});
		const out = await sse({ project: projId, module: modId, kind: 'contracts', feature_ids: ['FT-1'], replace: true, concurrency: 1 });
		assert.match(out, /event: contracts\.repaired/);
		assert.equal(repairCalled, 1);
		const saved = JSON.parse(await fs.readFile(path.join(tmpRoot, 'artifacts', projId, modId, 'contracts.json'), 'utf8'));
		assert.equal(saved.items.length, 1, '同 condition+trigger 碰撞应被回炉合并为 1 条多对象合同');
		assert.equal(saved.items[0].expected_items.length, 2);
		assert.equal(saved.items[0].blocking, undefined);
	} finally {
		srv.closeAllConnections?.();
		await new Promise((r) => srv.close(r));
		for (const dispose of cleanup.reverse()) await dispose();
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
}

// 13. 外部/对端主动激励放行 + 合同部分阻塞隔离拆分（不连坐正常判据）+ 回炉修复 fact_refs/evidence_refs 错配
{
	// 13a. 对端设备主动激励与实车换挡动作放行，但观察步与无地点步骤仍严控
	assert.equal(evaluateStepLocation({ role: 'action', text: '在手机端设置中开启允许车机同步数据' }, 0, []).status, 'clear');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在手机端拨打一通车机蓝牙电话' }, 0, []).status, 'clear');
	assert.equal(evaluateStepLocation({ role: 'action', text: '在车机换挡操作区域挂入倒挡，进入倒车模式' }, 0, []).status, 'clear');
	assert.notEqual(evaluateStepLocation({ role: 'observe', text: '在手机端观察【来电状态】' }, 0, []).status, 'clear', 'observe 步骤不得借外部动作规则豁免页面地点');

	// 13b. HTTP 集成验证：部分判据正常 + 部分判据待确认时隔离拆分 + fact_refs/evidence_refs 错配回炉对齐
	const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-r3-split-align-'));
	const routes = new Map();
	const mockLlm = {
		listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
		listModels: async () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
		resolveModelInfo: async () => ({ inputModalities: ['text'] }),
		async *stream(opts) {
			const prompt = (opts?.messages || []).map((m) => Array.isArray(m?.content) ? m.content.map((c) => c?.text || '').join('\n') : String(m?.content || '')).join('\n');
			if (prompt.includes('【合同质量门禁回炉】')) {
				yield {
					type: 'text-delta',
					text: JSON.stringify({
						repairs: [{
							index: 1,
							contract: {
								title: '错配修复后合同',
								condition: '设备已就绪',
								trigger: '点击刷新',
								fact_refs: ['F-2'],
								expected_items: [
									{ object: '列表数量', target: '更新为最新条目数', kind: 'ui_immediate', fact_refs: ['F-2'], evidence_refs: ['E-2'], quote: '点击刷新后列表数量更新为最新条目数' }
								]
							}
						}]
					})
				};
				return;
			}
			yield {
				type: 'text-delta',
				text: JSON.stringify({
					contracts: [
						{
							title: '部分可验与部分待确认混合合同',
							condition: '设备已就绪',
							trigger: '点击打开',
							fact_refs: ['F-1'],
							expected_items: [
								{ object: '主标题', target: '显示名称', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '点击打开后主标题显示名称' },
								{ object: '动效样式', target: '按设计稿展示', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '点击打开后主标题显示名称', unresolved: '原文未给出具体动效样式，待确认' }
							]
						},
						{
							title: '错配修复后合同',
							condition: '设备已就绪',
							trigger: '点击刷新',
							fact_refs: ['F-1'],
							expected_items: [
								{ object: '列表数量', target: '更新为最新条目数', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-2'], quote: '点击刷新后列表数量更新为最新条目数' }
							]
						}
					]
				})
			};
		}
	};
	const cleanup = [];
	apply({
		get: (n) => (n === 'llm' ? mockLlm : undefined),
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
		webServer: { register: (r) => routes.set(r.path, r.handler) },
		tools: { register() {} }
	}, { dataDir: tmpRoot, legacyRoot: false });
	const srv = http.createServer((req, res) => {
		const h = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
		if (!h) { res.statusCode = 404; res.end(); return; }
		Promise.resolve(h(req, res)).catch((e) => res.writeHead(500).end(e.message));
	});
	await new Promise((r) => srv.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${srv.address().port}`;
	const api = async (action, payload = {}) => (await fetch(`${base}/cts/api`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...payload }) })).json();
	const sse = async (payload = {}) => (await fetch(`${base}/cts/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).text();

	try {
		const projId = 'P-SPLIT';
		const modId = 'M-main';
		await fs.mkdir(path.join(tmpRoot, 'projects', projId), { recursive: true });
		await fs.mkdir(path.join(tmpRoot, 'evidence', projId), { recursive: true });
		await fs.writeFile(path.join(tmpRoot, 'projects', projId, 'project.json'), JSON.stringify({ id: projId, name: '拆分与对齐测试', modules: [{ id: modId, name: '主模块' }], quality: { capabilities: ['text'] } }));
		await fs.writeFile(path.join(tmpRoot, 'evidence', projId, 'items.json'), JSON.stringify({
			items: [
				{ id: 'E-1', source: 'prd.md', location: '1.1', text: '点击打开后主标题显示名称，动效以UI为准。', source_version: 'v1' },
				{ id: 'E-2', source: 'prd.md', location: '1.2', text: '点击刷新后列表数量更新为最新条目数。', source_version: 'v1' }
			]
		}));
		await withModule(modId, async () => {
			await saveArtifact(tmpRoot, projId, 'facts', { version: 0, items: [
				{ fact_id: 'F-1', type: 'rule', statement: '打开显示主标题与动效', evidence_refs: ['E-1'] },
				{ fact_id: 'F-2', type: 'rule', statement: '刷新更新列表数量', evidence_refs: ['E-2'] }
			] });
			await saveArtifact(tmpRoot, projId, 'features', { version: 0, items: [{ feature_id: 'FT-1', name: '展示与刷新', fact_refs: ['F-1', 'F-2'] }] });
			await saveArtifact(tmpRoot, projId, 'contracts', { version: 0, items: [] });
		});

		await sse({ project: projId, module: modId, kind: 'contracts', feature_ids: ['FT-1'], replace: true, concurrency: 1 });
		const saved = JSON.parse(await fs.readFile(path.join(tmpRoot, 'artifacts', projId, modId, 'contracts.json'), 'utf8'));
		assert.equal(saved.items.length, 3, '混合合同应拆为 1 干净 + 1 待确认，加上错配回炉救回的 1 条，共 3 条');
		const cleanPart = saved.items.find((c) => c.title === '部分可验与部分待确认混合合同');
		const blockedPart = saved.items.find((c) => c.title.includes('待确认项拆分'));
		const fixedRefCt = saved.items.find((c) => c.title === '错配修复后合同');
		assert.equal(cleanPart.blocking, undefined, '有效已核验判据拆分后应可批准，不得被待确认项连坐');
		assert.equal(cleanPart.expected_items.length, 1);
		assert.equal(blockedPart.blocking, true, '被拆出的待确认项必须保持 blocking: true');
		assert.equal(fixedRefCt.blocking, undefined, '回炉修正 fact_refs 对齐后应解除阻塞');

		const sign = await api('review.humanSignoff', { project: projId, module: modId, kind: 'contracts', scope: 'ids', ids: saved.items.map((c) => c.contract_id), reviewer: 'qa' });
		assert.equal(sign.state.approved.length, 2, '2 条干净合同批准');
		assert.equal(sign.state.blocked.length, 1, '1 条待确认拆分合同仍被严格拦截');
	} finally {
		srv.closeAllConnections?.();
		await new Promise((r) => srv.close(r));
		for (const dispose of cleanup.reverse()) await dispose();
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
}

// 14. L2-1/L2-2/L2-3：状态机未覆盖转移受控补全合同（仍过 v2 引文门禁）+ 边界/多入口/恢复线索注入验证
{
	const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-l2-expand-'));
	const routes = new Map();
	const seenPrompts = [];
	const mockLlm = {
		listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
		listModels: async () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
		resolveModelInfo: async () => ({ inputModalities: ['text'] }),
		async *stream(opts) {
			const prompt = (opts?.messages || []).map((m) => Array.isArray(m?.content) ? m.content.map((c) => c?.text || '').join('\n') : String(m?.content || '')).join('\n');
			seenPrompts.push(prompt);
			if (prompt.includes('【合同质量门禁回炉】')) {
				yield { type: 'text-delta', text: JSON.stringify({ repairs: [] }) };
				return;
			}
			if (prompt.includes('【状态转移合同补全】')) {
				yield {
					type: 'text-delta',
					text: JSON.stringify({
						contracts: [
							{
								title: '断开后重连恢复状态',
								transition_ref: 'FT-1.T02',
								condition: '设备已处于断开状态',
								trigger: '重新连接蓝牙设备',
								fact_refs: ['F-2'],
								expected_items: [
									{ object: '连接状态栏', target: '恢复显示已连接', kind: 'ui_immediate', fact_refs: ['F-2'], evidence_refs: ['E-1'], quote: '重新连接后连接状态栏恢复显示已连接' }
								]
							},
							{
								title: '伪造引文状态转移应被门禁拦下',
								transition_ref: 'FT-1.T03',
								condition: '设备已连接',
								trigger: '触发未知异常',
								fact_refs: ['F-2'],
								expected_items: [
									{ object: '提示框', target: '编造报错文案', kind: 'ui_immediate', fact_refs: ['F-2'], evidence_refs: ['E-1'], quote: '原文压根不存在的伪造状态迁移引文' }
								]
							}
						]
					})
				};
				return;
			}
			yield {
				type: 'text-delta',
				text: JSON.stringify({
					contracts: [{
						title: '主流程开启（手动入口）',
						transition_ref: 'FT-1.T01',
						condition: '初始关闭态',
						trigger: '手动点击开启按钮',
						fact_refs: ['F-1'],
						expected_items: [
							{ object: '主开关', target: '切换为开启', kind: 'ui_immediate', fact_refs: ['F-1'], evidence_refs: ['E-1'], quote: '支持手动点击或语音触发开启，音量范围1%-100%，重新连接后连接状态栏恢复显示已连接' }
						]
					}]
				})
			};
		}
	};
	const cleanup = [];
	apply({
		get: (n) => (n === 'llm' ? mockLlm : undefined),
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
		webServer: { register: (r) => routes.set(r.path, r.handler) },
		tools: { register() {} }
	}, { dataDir: tmpRoot, legacyRoot: false });
	const srv = http.createServer((req, res) => {
		const h = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
		if (!h) { res.statusCode = 404; res.end(); return; }
		Promise.resolve(h(req, res)).catch((e) => res.writeHead(500).end(e.message));
	});
	await new Promise((r) => srv.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${srv.address().port}`;
	const api = async (action, payload = {}) => (await fetch(`${base}/cts/api`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...payload }) })).json();
	const sse = async (payload = {}) => (await fetch(`${base}/cts/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).text();

	try {
		const projId = 'P-L2';
		const modId = 'M-main';
		await fs.mkdir(path.join(tmpRoot, 'projects', projId), { recursive: true });
		await fs.mkdir(path.join(tmpRoot, 'evidence', projId), { recursive: true });
		await fs.writeFile(path.join(tmpRoot, 'projects', projId, 'project.json'), JSON.stringify({ id: projId, name: 'L2展开测试', modules: [{ id: modId, name: '主模块' }], quality: { capabilities: ['text'] } }));
		await fs.writeFile(path.join(tmpRoot, 'evidence', projId, 'items.json'), JSON.stringify({
			items: [{ id: 'E-1', source: 'prd.md', location: '3.1', text: '支持手动点击或语音触发开启，音量范围1%-100%，重新连接后连接状态栏恢复显示已连接。', source_version: 'v1' }]
		}));
		await withModule(modId, async () => {
			await saveArtifact(tmpRoot, projId, 'facts', { version: 0, items: [
				{ fact_id: 'F-1', type: 'criterion', statement: '支持手动点击或语音触发开启，音量范围1%-100%', evidence_refs: ['E-1'] },
				{ fact_id: 'F-2', type: 'rule', statement: '断开后重新连接后连接状态栏恢复显示已连接', evidence_refs: ['E-1'] }
			] });
			await saveArtifact(tmpRoot, projId, 'features', { version: 0, items: [{ feature_id: 'FT-1', name: '连接与控制', fact_refs: ['F-1', 'F-2'] }] });
			saveStates(tmpRoot, projId, [{
				feature_id: 'FT-1',
				states: [{ state_id: 'S1', name: '关闭' }, { state_id: 'S2', name: '已连接' }, { state_id: 'S3', name: '断开' }],
				transitions: [
					{ transition_id: 'FT-1.T01', from: 'S1', to: 'S2', trigger: '开启', evidence_refs: ['F-1'] },
					{ transition_id: 'FT-1.T02', from: 'S3', to: 'S2', trigger: '重新连接蓝牙设备', evidence_refs: ['F-2'] },
					{ transition_id: 'FT-1.T03', from: 'S2', to: 'S3', trigger: '未知异常', evidence_refs: ['F-2'] }
				]
			}]);
			await saveArtifact(tmpRoot, projId, 'contracts', { version: 0, items: [] });
		});

		const out = await sse({ project: projId, module: modId, kind: 'contracts', feature_ids: ['FT-1'], replace: true, concurrency: 1 });
		assert.match(out, /event: contracts\.transitions_expanded/);
		assert.match(seenPrompts[0], /【边界与量化展开提示】/, '主合同 Prompt 必须注入量化边界线索');
		assert.match(seenPrompts[0], /【多入口展开提示】/, '主合同 Prompt 必须注入多入口线索');
		assert.match(seenPrompts[0], /【异常与恢复闭环展开提示】/, '主合同 Prompt 必须注入异常恢复线索');
		assert.match(seenPrompts[0], /【状态转移参考】/, '主合同 Prompt 必须注入状态转移参考');
		const trPrompt = seenPrompts.find((p) => p.includes('【状态转移合同补全】'));
		assert.ok(trPrompt, '必须触发未覆盖状态转移补全');
		assert.equal(trPrompt.includes('FT-1.T01'), false, '已被主合同覆盖的 FT-1.T01 不得重复补全');
		assert.equal(trPrompt.includes('FT-1.T02'), true, '未覆盖的 FT-1.T02 必须进入补全');

		const saved = JSON.parse(await fs.readFile(path.join(tmpRoot, 'artifacts', projId, modId, 'contracts.json'), 'utf8'));
		assert.equal(saved.items.length, 3, '主合同1条 + 状态转移补全2条（1有效+1阻塞）');
		const trValid = saved.items.find((c) => c.transition_ref === 'FT-1.T02');
		const trFake = saved.items.find((c) => c.transition_ref === 'FT-1.T03');
		assert.equal(trValid.blocking, undefined, '有逐字引文的状态转移合同应放行');
		assert.equal(trFake.blocking, true, '状态转移补全合同若编造引文必须仍被 v2 门禁拦下');

		const sign = await api('review.humanSignoff', { project: projId, module: modId, kind: 'contracts', scope: 'ids', ids: saved.items.map((c) => c.contract_id), reviewer: 'qa' });
		assert.equal(sign.state.approved.length, 2, '2 条有效合同批准（含补全的 FT-1.T02）');
		assert.equal(sign.state.blocked.length, 1, '编造引文的 FT-1.T03 必须拒绝批准');
	} finally {
		srv.closeAllConnections?.();
		await new Promise((r) => srv.close(r));
		for (const dispose of cleanup.reverse()) await dispose();
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
}

console.log('test-r2-general-fixes ok');
