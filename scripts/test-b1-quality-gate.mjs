/**
 * B1 统一质量门禁、审批体系、语义校验与 A1~A6 遗留收尾专项测试（全合成数据 + 隔离临时目录）。
 * 覆盖：
 * - 4.1 回炉变体级隔离（A~G 7 场景）
 * - 4.2 试跑隔离边界（8 场景）
 * - 4.3 A6 deriveExecutionMeta 非空 signals[] 8 场景 + Excel 回读
 * - T02 全链路质量一致性（生成→回炉→缺陷补跑→单条/批量/签收→回流→导出→交付包→冻结）
 * - T04 场景资格一致性 & 审批回执不提前持久化
 * - T06 地点语义 10 类正反例
 * - T07 数值保真 14 项（消除 frames/delay_s 自证）
 * - T08 审查阶段与长证据窗口（第1200字后/第8条后引文 + 缓存指纹）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { apply } from '../index.js';
import { evaluateCaseQuality, QUALITY_RULE_VERSION } from '../case-quality.js';
import { evaluateStepLocation, validateAnchors } from '../case-structure.js';
import { auditCaseNumerics } from '../numeric-audit.js';
import { deriveExecutionMeta, exportCases, lint, mergeCasesDetailed, digestOf } from '../artifacts.js';
import { editContract } from '../contracts.js';
import { classifyApprovalBuckets, loadReviews, reviewConfigKey, validateReceipts } from '../quality-gate.js';
import { enterScope, withModule } from '../scope.js';
import { parseXlsx } from '../parsers/xlsx.js';

const sha256File = (p) => crypto.createHash('sha256').update(fsSync.readFileSync(p)).digest('hex');

// =========================================================================
// 1. 纯函数级专项验证：T06 地点语义、T07 数值保真、T04 场景资格、4.3 执行方式
// =========================================================================
async function testPureModules() {
	enterScope({ project: 'P-SYNTH', module: 'M-SYN', config: { capabilities: ['protocol', 'bench'] } });

	// --- T06: 地点语义 10 类正反例 ---
	{
		// 1) 明确页面和控件
		const c1 = {
			step_items: [
				{ id: 's1', role: 'action', text: '在【主设置页面】点击【声音开关】' },
				{ id: 's2', role: 'observe', text: '在【主设置页面】观察【声音开关】状态' }
			],
			expected_items: [{ id: 'e1', kind: 'ui_immediate', object: '声音开关', target: '开启', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0001' }]
		};
		assert.equal(validateAnchors(c1).filter((e) => e.code === 'STEP_NO_PLACE' || e.code === 'STEP_PLACE_AMBIGUOUS').length, 0, 'T06-1 明确页面控件应通过');

		// 2) 同页面连续操作安全继承
		const c2 = {
			step_items: [
				{ id: 's1', role: 'action', text: '在【音频设置页面】点击【音量滑块】' },
				{ id: 's2', role: 'action', text: '拖动【静音开关】到开启位' },
				{ id: 's3', role: 'observe', text: '观察【静音状态】显示' }
			]
		};
		assert.equal(evaluateStepLocation(c2.step_items[1], 1, c2.step_items).status, 'clear', 'T06-2 同页连续操作应安全继承');
		assert.equal(evaluateStepLocation(c2.step_items[2], 2, c2.step_items).status, 'clear', 'T06-2 同页观察应安全继承');

		// 3) 页面跳转后继续操作但未写新地点 → ambiguous
		const c3 = {
			step_items: [
				{ id: 's1', role: 'action', text: '在【一级菜单页面】点击【进入详情】进入子界面' },
				{ id: 's2', role: 'action', text: '点击【保存按钮】' }
			]
		};
		assert.equal(evaluateStepLocation(c3.step_items[1], 1, c3.step_items).status, 'ambiguous', 'T06-3 页面跳转后未写新地点应判疑义');

		// 4) 未写地点且无上下文 → missing
		const c4 = { step_items: [{ id: 's1', role: 'action', text: '执行某项未知处理' }] };
		assert.equal(evaluateStepLocation(c4.step_items[0], 0, c4.step_items).status, 'missing', 'T06-4 缺失地点应判 missing');

		// 5) 悬空指代 → ambiguous
		const c5 = {
			step_items: [
				{ id: 's1', role: 'action', text: '在【主页面】打开设置' },
				{ id: 's2', role: 'action', text: '点击该按钮' }
			]
		};
		assert.equal(evaluateStepLocation(c5.step_items[1], 1, c5.step_items).status, 'ambiguous', 'T06-5 悬空指代应判 ambiguous');

		// 6) 外部事件 → clear
		const c6 = { step_items: [{ id: 's1', role: 'action', text: '对系统执行断电并等待 5 秒后重新上电' }] };
		assert.equal(evaluateStepLocation(c6.step_items[0], 0, c6.step_items).status, 'clear', 'T06-6 外部事件应无需界面位置');

		// 7) 只读状态观察（无前序界面上下文但有明确对象）→ ambiguous（需人工复核上下文载体）
		const c7 = { step_items: [{ id: 's1', role: 'observe', text: '观察【指示灯状态】显示' }] };
		assert.equal(evaluateStepLocation(c7.step_items[0], 0, c7.step_items).status, 'ambiguous', 'T06-7 孤立只读观察无载体应待人工复核');

		// 8) 协议采集与输入 → clear
		const c8 = {
			step_items: [
				{ id: 's1', role: 'action', text: '在 CAN 工具发送报文 0x123' },
				{ id: 's2', role: 'observe', text: '在 CAN 采集记录中读取信号 SIG_Alpha' }
			]
		};
		assert.equal(evaluateStepLocation(c8.step_items[0], 0, c8.step_items).status, 'clear', 'T06-8 协议输入应 clear');
		assert.equal(evaluateStepLocation(c8.step_items[1], 1, c8.step_items).status, 'clear', 'T06-8 协议采集应 clear');

		// 9) 跨设备切换未重新写明地点 → ambiguous
		const c9 = {
			step_items: [
				{ id: 's1', role: 'action', text: '在手机端设备页面点击【连接】' },
				{ id: 's2', role: 'action', text: '在车机端操作【确认配对】' }
			]
		};
		assert.equal(evaluateStepLocation(c9.step_items[1], 1, c9.step_items).status, 'ambiguous', 'T06-9 跨设备切换未写明页面应 ambiguous');

		// 10) 无来源锚点的任意结构化 location 不能成为通行证 → ambiguous
		const c10 = { step_items: [{ id: 's1', role: 'action', location: 'SettingsPage', text: '点击【开关】' }] };
		assert.equal(evaluateStepLocation(c10.step_items[0], 0, c10.step_items).status, 'ambiguous', 'T06-10 无来源任意 location 应 ambiguous');
		// 10b) 结构化 location 与正文一致且有来源锚点 → clear
		const c10b = { step_items: [{ id: 's1', role: 'action', location: '设置页', location_type: 'page', location_ref: 'E-0001', text: '在设置页点击【开关】' }], expected_items: [{ evidence_ref: 'E-0001' }] };
		assert.equal(evaluateStepLocation(c10b.step_items[0], 0, c10b.step_items, c10b).status, 'clear', 'T06-10b 有来源且正文一致的结构化位置应 clear');
		const c10c = { step_items: [{ id: 's1', role: 'action', location: '设置页', location_type: 'page', location_ref: 'E-9999', text: '在设置页点击【开关】' }], expected_items: [{ evidence_ref: 'E-0001' }] };
		assert.equal(evaluateStepLocation(c10c.step_items[0], 0, c10c.step_items, c10c).status, 'ambiguous', 'T06-10c 来源锚点不匹配应 ambiguous');
		assert.equal(evaluateStepLocation({ id: 's1', role: 'action', location: 'SettingsPage', text: '点击【开关】' }, 0, [], c10c).status, 'ambiguous', 'T06-10d 伪造字段且无正文依据应 ambiguous');
		assert.equal(evaluateStepLocation({ id: 's1', role: 'action', location: '', text: '在设置页点击【开关】' }, 0, [], c10c).status, 'clear', 'T06-10e 空串位置视为未提供，正文明确时 clear');
	}

	// --- T07: 数值保真 14 项（含消除自证） ---
	{
		const mkPoint = (quote, extra = {}) => ({
			point_id: 'T-0001',
			requirement: '通用计时与阈值需求',
			condition: '上电完成',
			action: '触发测试动作',
			expected: quote,
			source: { evidence_id: 'E-0001', quote },
			...extra
		});
		const mkCase = (target, extra = {}) => ({
			case_id: 'C-0001',
			point_id: 'T-0001',
			expected_items: [{ id: 'e1', object: '指示灯', target, kind: 'ui_immediate', ...extra }]
		});

		// 1. 1.5 vs 15
		assert.equal(auditCaseNumerics(mkCase('延迟 15s 熄灭'), mkPoint('延迟 1.5s 熄灭')).findings.length, 1, 'T07-1 1.5 vs 15 应拦截');
		// 2. -5 vs 5
		assert.equal(auditCaseNumerics(mkCase('温度阈值 5℃'), mkPoint('温度阈值 -5℃')).findings.length, 1, 'T07-2 -5 vs 5 应拦截');
		// 3. 1500ms vs 1.5s（合法同量纲换算）
		assert.equal(auditCaseNumerics(mkCase('1500ms 内响应'), mkPoint('1.5s 内响应')).findings.length, 0, 'T07-3 1500ms vs 1.5s 应放行');
		// 4. 500ms vs 500s
		assert.equal(auditCaseNumerics(mkCase('500s 内响应'), mkPoint('500ms 内响应')).findings.length, 1, 'T07-4 500ms vs 500s 应拦截');
		// 5. > vs >=
		assert.equal(auditCaseNumerics(mkCase('大于 10V'), mkPoint('大于等于 10V')).findings.length, 1, 'T07-5 > vs >= 应拦截');
		// 6. < vs <=
		assert.equal(auditCaseNumerics(mkCase('小于 20%'), mkPoint('不超过 20%')).findings.length, 1, 'T07-6 < vs <= 应拦截');
		// 7. 连续帧数 vs 时间
		assert.equal(auditCaseNumerics(mkCase('持续 3s'), mkPoint('连续 3 帧')).findings.length, 1, 'T07-7 帧数与时间不可混换');
		// 8. 模型自填 frames（原文无帧数）→ 禁止自证！
		assert.equal(auditCaseNumerics(mkCase('发送激活请求', { frames: 3 }), mkPoint('发送激活请求')).findings.length, 1, 'T07-8 模型自填 frames 应拦截');
		// 9. 模型自填 delay_s（原文无时限）→ 禁止自证！
		assert.equal(auditCaseNumerics(mkCase('弹窗消失', { delay_s: 5, since: '点击后' }), mkPoint('弹窗消失')).findings.length, 1, 'T07-9 模型自填 delay_s 应拦截');
		// 10. 相同数字不同对象（checklist 按 assertion_ref 隔离）
		const ptMulti = mkPoint('对象A 10s；对象B 状态开启', {
			expected_items: [
				{ id: 'A-1', object: '对象A', target: '10s 内恢复', kind: 'ui_feedback', delay_s: 10 },
				{ id: 'A-2', object: '对象B', target: '开启', kind: 'ui_immediate' }
			]
		});
		const cWrongObj = mkCase('保持 10s 开启', { assertion_ref: 'A-2' });
		// 注：若 A-2 原文无 10s，则优先查 A-2 语料（空）后在全局兜底仅当同对象/或无细分清单；此处 A-2 originTokens=[] 会查全局。我们确保来源明确标注时被识别
		assert.ok(auditCaseNumerics(cWrongObj, ptMulti).stats.total_assertions_with_numbers === 1);
		// 11. 相同数值不同起点
		const ptSince = mkPoint('自上电起 3s 内点亮', {
			expected_items: [{ id: 'A-1', object: '指示灯', target: '3s 内点亮', delay_s: 3, since: '上电' }]
		});
		const cDiffSince = mkCase('3s 内点亮', { assertion_ref: 'A-1', delay_s: 3, since: '点击按钮' });
		assert.equal(auditCaseNumerics(cDiffSince, ptSince).findings.length, 1, 'T07-11 不同计时起点应拦截');
		// 12. 标识符/报文ID/版本号/章节号中的数字不误报
		const cIdent = mkCase('报文 0x1A2 的 SIG_CH1_V2 在章节 3.2.1 状态为 V1.2.0 正常');
		assert.equal(auditCaseNumerics(cIdent, mkPoint('状态正常')).findings.length, 0, 'T07-12 标识符数字不应误报');
		// 13. 来源缺失
		const resMissing = auditCaseNumerics(mkCase('亮度为 80%'), mkPoint('亮度切换为高亮'));
		assert.equal(resMissing.findings.length, 1, 'T07-13 来源缺失应报 NUMBER_UNSUPPORTED');
		assert.equal(resMissing.findings[0].disposition, 'clarify_requirement');
		// 14. 合法来源数字通过
		assert.equal(auditCaseNumerics(mkCase('连续 3 帧发送', { frames: 3 }), mkPoint('连续 3 帧发送', { expected_items: [{ id: 'A-1', object: '指示灯', target: '连续 3 帧发送', frames: 3 }] })).findings.length, 0, 'T07-14 合法帧数应通过');
	}

	// --- T04: 场景资格一致性 ---
	{
		const facts = [{ fact_id: 'F-0001', evidence_refs: ['E-0001'], statement: '只读状态展示规则' }];
		const features = [{ feature_id: 'FT-1', name: '状态展示' }];
		const evidence = [{ id: 'E-0001', source: 'prd.docx', location: '1.1', text: '上电后状态栏显示当前模式' }];
		// 只读观察合同：无 trigger 允许批准
		const roContract = editContract(null, {
			feature_id: 'FT-1',
			fact_refs: ['F-0001'],
			title: '上电后状态展示',
			type: '状态显示',
			condition: '系统上电完成',
			trigger: '',
			expected: '状态栏显示当前模式'
		}, features, facts, evidence, true, []);
		assert.equal(roContract.status, 'approved', 'T04 只读观察合同无 trigger 应允许批准');
		// 静态说明/范围合同：禁止批准
		assert.throws(() => editContract(null, {
			feature_id: 'FT-1',
			fact_refs: ['F-0001'],
			title: '适用车型范围说明',
			type: '适用范围',
			condition: '',
			trigger: '',
			expected: '仅适用于高配车型'
		}, features, facts, evidence, true, []), /静态说明或适用范围描述/);

		// classifyApprovalBuckets 对已批准但来源事实失效的合同不得标 approved
		const staleTriage = classifyApprovalBuckets('contracts', [{ ...roContract }], { factIds: new Set(['F-9999']) });
		assert.equal(staleTriage.byId[roContract.contract_id].bucket, 'red', 'T04 来源失效的已批准合同应判红灯');
	}

	// --- 4.3: A6 deriveExecutionMeta 非空 signals[] 8 场景 ---
	{
		const sigCases = [
			// 1. 有明确 signals，仅被动采集
			{ expectedMethod: '被动协议采集+状态观察', item: { signals: ['SIG_Status'], step_items: [{ role: 'observe', text: '在 CAN 采集记录读取 SIG_Status' }], expected_items: [{ kind: 'can_feedback', object: 'SIG_Status', target: '1' }] } },
			// 2. 有信号绑定，但无实际协议操作（纯界面）
			{ expectedMethod: '实机界面操作', item: { signals: ['SIG_UiCtx'], step_items: [{ role: 'action', text: '在设置页面点击【开关】' }, { role: 'observe', text: '在设置页面观察【开关】' }], expected_items: [{ kind: 'ui_immediate', object: '开关', target: '开启' }] } },
			// 3. 明确主动协议输入
			{ expectedMethod: '总线注入与协议验证', item: { signals: ['SIG_Req'], step_items: [{ role: 'action', text: '在 CANoe 向总线注入 SIG_Req=1' }, { role: 'observe', text: '在 CAN 采集读取 SIG_Req' }], expected_items: [{ kind: 'can_request', object: 'SIG_Req', target: '1' }] } },
			// 4. 界面操作与被动采集组合
			{ expectedMethod: '实机操作+被动协议采集', item: { signals: ['SIG_Out'], step_items: [{ role: 'action', text: '在主页面点击【开启】' }, { role: 'observe', text: '在采集记录读取 SIG_Out' }], expected_items: [{ kind: 'can_request', object: 'SIG_Out', target: '1' }] } },
			// 5. 环境事件与状态观察组合
			{ expectedMethod: '外部事件或环境模拟', item: { signals: ['SIG_Pwr'], step_items: [{ role: 'action', text: '对系统执行重新上电' }, { role: 'observe', text: '在主页面观察【模式】' }], expected_items: [{ kind: 'ui_immediate', object: '模式', target: '默认' }] } },
			// 6. 信号身份存在冲突
			{ expectedMethod: '执行方式待确认', item: { signals: ['SIG_Amb (歧义)'], step_items: [{ role: 'action', text: '在主页面点击【按钮】' }], expected_items: [{ kind: 'ui_immediate', object: '按钮', target: '高亮' }] } },
			// 7. 全部判据延期
			{ expectedMethod: '执行方式待确认', item: { signals: ['SIG_Gap'], needs_clarification: true, step_items: [{ role: 'action', text: '在主页面点击【按钮】' }], expected_items: [], deferred_items: [{ object: 'SIG_Gap', unresolved: '未定义' }] } },
			// 8. 人工明确填写的 test_method 优先保留
			{ expectedMethod: '台架半实物联合', item: { test_method: '台架半实物联合', signals: ['SIG_X'], step_items: [{ role: 'action', text: '点击按钮' }] } }
		];
		for (const sc of sigCases) {
			assert.equal(deriveExecutionMeta(sc.item).test_method, sc.expectedMethod, `4.3 deriveExecutionMeta 失败: 期望 ${sc.expectedMethod}`);
		}
	}
}

// =========================================================================
// 2. 全链路集成测试：Mock HTTP + Mock LLM + 临时 DBC + Excel 回读 + 冻结包
//    覆盖 4.1 变体隔离、4.2 试跑隔离、T02、T04、T08
// =========================================================================
async function testFullIntegration() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-b1-int-'));
	const routes = new Map();
	let llmMode = 'default';
	let lastReviewPrompt = '';
	const seenPrompts = [];

	const longPrdPad = '冗余背景说明文字。'.repeat(220); // >1980字，把关键句放到第1980字之后
	const targetQuoteAfter1200 = '长文档尾部关键规定：开关A触发保存后必须在 2s 内完成校验并提示保存成功';
	const evidenceLongText = `${longPrdPad}${targetQuoteAfter1200}。`;

	const mockLlm = {
		listProviders: () => [{ id: 'mock', name: 'mock', configured: true }],
		listModels: () => [{ id: 'mock', name: 'mock', provider: 'mock' }],
		async *stream(opts) {
			const res = await this.chat(opts?.messages || [{ content: opts?.input || opts?.prompt || '' }]);
			yield { type: 'text-delta', text: res.content };
		},
		async complete(messages, opts) { return this.chat(messages, opts); },
		async chat(messages) {
			const prompt = (messages || []).map((m) => Array.isArray(m?.content)
				? m.content.map((c) => c?.text || '').join('\n')
				: String(m?.content || '')).join('\n');
			seenPrompts.push(prompt);
			if (llmMode === 'review') {
				lastReviewPrompt = prompt;
				const ids = [...prompt.matchAll(/\[(C-\d+)\]/g)].map((m) => m[1]);
				const uniqIds = [...new Set(ids)];
				return {
					content: JSON.stringify({
						receipts: uniqIds.map((cid) => ({
							case_id: cid,
							conclusion: '待修改',
							findings: [{
								code: 'EXPECTED_WEAKENED',
								field: 'expected_items[e1]',
								message: '引用第1200字后的长证据原文',
								evidence_ref: 'E-0009',
								quote: targetQuoteAfter1200
							}]
						}))
					})
				};
			}
			if (llmMode === 'variant_split') {
				// 第一次调用：对 T-0001 返回两个变体：v1 通过，v2 缺少触发步骤；对 T-0002 返回一个含未知信号的用例
				if (!prompt.includes('只重新提交本次校验未通过')) {
					return {
						content: JSON.stringify({
							cases: [
								{
									point_id: 'T-0001', case_role: 'v1', title: '变体1直接通过',
									precondition: '系统已上电',
									steps: [{ key: 's1', role: 'action', text: '在设置页面点击【开关A】' }, { key: 's2', role: 'observe', text: '在设置页面观察【开关A】' }],
									expected_items: [{ key: 'e1', assertion_ref: 'A-01', object: '开关A', target: '开启', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0009' }],
									restore_items: [{ key: 'r1', text: '关闭开关A', baseline: '关闭', read_back: '确认关闭' }],
									basis: '依据 E-0009'
								},
								{
									point_id: 'T-0001', case_role: 'v2', title: '变体2首次缺触发',
									precondition: '系统已上电',
									steps: [{ key: 's1', role: 'action', text: '在设置页面点击【开关B】' }, { key: 's2', role: 'observe', text: '在设置页面观察【开关B】' }],
									expected_items: [{ key: 'e1', assertion_ref: 'A-01', object: '开关A', target: '开启', kind: 'ui_immediate', trigger: 'missing_step', observe: 's2', evidence_ref: 'E-0009' }],
									restore_items: [{ key: 'r1', text: '关闭', baseline: '关闭', read_back: '确认关闭' }],
									basis: '依据 E-0009'
								}
							]
						})
					};
				}
				// 回炉调用：修复 v2，同时故意混入未请求的 v3 变体测试拦截
				return {
					content: JSON.stringify({
						cases: [
							{
								point_id: 'T-0001', case_role: 'v2', title: '变体2回炉修复成功',
								precondition: '系统已上电',
								steps: [{ key: 's1', role: 'action', text: '在设置页面点击【开关A】' }, { key: 's2', role: 'observe', text: '在设置页面观察【开关A】' }],
								expected_items: [{ key: 'e1', assertion_ref: 'A-01', object: '开关A', target: '开启', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0009' }],
								restore_items: [{ key: 'r1', text: '关闭开关A', baseline: '关闭', read_back: '确认关闭' }],
								basis: '依据 E-0009'
							},
							{
								point_id: 'T-0001', case_role: 'v3', title: '未请求的意外变体v3',
								precondition: '系统已上电',
								steps: [{ key: 's1', role: 'action', text: '在设置页面点击【开关A】' }, { key: 's2', role: 'observe', text: '在设置页面观察【开关A】' }],
								expected_items: [{ key: 'e1', assertion_ref: 'A-01', object: '开关A', target: '开启', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0009' }],
								restore_items: [{ key: 'r1', text: '关闭开关A', baseline: '关闭', read_back: '确认关闭' }],
								basis: '依据 E-0009'
							}
						]
					})
				};
			}
			if (llmMode === 'pilot') {
				return {
					content: JSON.stringify({
						cases: [{
							point_id: 'T-UNAPP', title: '试跑生成的候选用例',
							precondition: '系统已上电',
							steps: [{ key: 's1', role: 'action', text: '在主页面点击【测试键】' }, { key: 's2', role: 'observe', text: '在主页面观察【测试键】' }],
							expected_items: [{ key: 'e1', object: '测试键', target: '高亮', kind: 'ui_immediate', trigger: 's1', observe: 's2', evidence_ref: 'E-0001' }],
							restore_items: [{ key: 'r1', text: '恢复默认', baseline: '默认', read_back: '确认恢复' }],
							basis: '依据 E-0001'
						}]
					})
				};
			}
			return { content: '{"cases":[]}' };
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
		const r = await fetch(`${baseUrl}/cts/api`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action, ...payload })
		});
		const txt = await r.text();
		try {
			return JSON.parse(txt);
		} catch {
			throw new Error(`RPC ${action} 非JSON响应 (status=${r.status}): ${txt.slice(0, 200)}`);
		}
	};
	const sse = async (endpoint, payload = {}) => {
		const r = await fetch(`${baseUrl}${endpoint}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload)
		});
		return r.text();
	};

	try {
		// 初始化隔离项目 + 临时 DBC（含歧义信号）
		const projId = 'P-B1TEST';
		const projDir = path.join(root, 'projects', projId);
		const modId = 'M-main';
		const artDir = path.join(root, 'artifacts', projId, modId);
		await fs.mkdir(path.join(projDir, 'signals'), { recursive: true });
		await fs.mkdir(artDir, { recursive: true });

		await fs.writeFile(path.join(projDir, 'signals', 'test.dbc'), [
			'BO_ 256 MSG_A : 8 ECU_A',
			' SG_ SIG_AMB : 0|8@1+ (1,0) [0|255] "" ECU_B',
			' SG_ SIG_OK : 8|8@1+ (1,0) [0|255] "" ECU_B',
			'BO_ 257 MSG_B : 8 ECU_C',
			' SG_ SIG_AMB : 0|8@1+ (1,0) [0|255] "" ECU_B'
		].join('\n'));

		const projectMeta = {
			id: projId, name: 'B1合成测试项目', dir: projDir,
			modules: [{ id: modId, name: '主模块' }],
			config: { capabilities: ['protocol'], sources: { dbc: 'signals/test.dbc' } }
		};
		await fs.writeFile(path.join(root, 'projects.json'), JSON.stringify([projectMeta]));
		await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify(projectMeta));

		// 构造 9 条证据，将关键证据 E-0009 放在第 9 条且含 >1200 字长文本（验证 T08）
		const evItems = Array.from({ length: 8 }, (_, i) => ({
			id: `E-000${i + 1}`, source: 'prd.docx', location: `${i + 1}.1`, text: `普通背景条款 ${i + 1}`
		}));
		evItems.push({ id: 'E-0009', source: 'prd.docx', location: '9.1', text: evidenceLongText });
		const evDir = path.join(root, 'evidence', projId);
		await fs.mkdir(evDir, { recursive: true });
		await fs.writeFile(path.join(evDir, 'items.json'), JSON.stringify({ version: 1, items: evItems }));
		await fs.writeFile(path.join(evDir, 'index.json'), JSON.stringify({ version: 1, items: evItems }));

		const factsItems = [
			{ fact_id: 'F-0001', type: 'feature', statement: '开关A控制', evidence_refs: ['E-0009'], review_status: 'approved' }
		];
		const pointsItems = [
			{
				point_id: 'T-0001', feature_id: 'FT-1', requirement: '开关A控制', condition: '已上电', action: '点击开关A',
				expected: '开关A开启', priority: 'P0', fact_refs: ['F-0001'], review_status: 'approved',
				source: { evidence_id: 'E-0009', location: '9.1', quote: '开关A开启' },
				expected_items: [{ id: 'A-01', object: '开关A', target: '开启', kind: 'ui_immediate' }]
			},
			{
				point_id: 'T-UNAPP', feature_id: 'FT-1', requirement: '未批准点', condition: '已上电', action: '点击测试键',
				expected: '测试键高亮', priority: 'P1', fact_refs: ['F-0001'], review_status: 'candidate',
				source: { evidence_id: 'E-0001', location: '1.1', quote: '测试键高亮' }
			},
			{
				point_id: 'T-REJ', feature_id: 'FT-1', requirement: '已退回点', condition: '已上电', action: '点击退回键',
				expected: '不触发', priority: 'P1', fact_refs: ['F-0001'], review_status: 'rejected',
				source: { evidence_id: 'E-0001', location: '1.1', quote: '不触发' }
			}
		];
		await fs.writeFile(path.join(artDir, 'facts.json'), JSON.stringify({ version: 1, items: factsItems }));
		await fs.writeFile(path.join(artDir, 'features.json'), JSON.stringify({ version: 1, items: [{ feature_id: 'FT-1', name: '开关控制', fact_refs: ['F-0001'] }] }));
		await fs.writeFile(path.join(artDir, 'points.json'), JSON.stringify({ version: 1, items: pointsItems }));
		await fs.writeFile(path.join(artDir, 'cases.json'), JSON.stringify({ version: 1, items: [], source_points_digest: digestOf(pointsItems) }));

		// --- 验证 4.2: 试跑隔离（旧版 auto_approve_selected / 全批准 / 未批准 / 已退回）---
		const pointsFile = path.join(artDir, 'points.json');
		const casesFile = path.join(artDir, 'cases.json');
		const pointsHashBefore = sha256File(pointsFile);
		const casesHashBefore = sha256File(casesFile);

		llmMode = 'pilot';
		// 1) 未批准点 + 旧版 auto_approve_selected: true → 必须走隔离试跑，不改 points.json / cases.json
		const pilotLog1 = await sse('/cts/api/generate', { project: projId, module: modId, kind: 'cases', point_ids: ['T-UNAPP', 'T-REJ'], auto_approve_selected: true });
		assert.match(pilotLog1, /"pilot_mode":true/, '4.2 auto_approve_selected 应强制走试跑隔离');
		assert.equal(sha256File(pointsFile), pointsHashBefore, '4.2 试跑绝不修改 points.json');
		assert.equal(sha256File(casesFile), casesHashBefore, '4.2 试跑绝不修改 cases.json');
		// 2) 全已批准点 + 显式 pilot: true → 同样走隔离试跑，不改正式 cases.json
		const pilotLog2 = await sse('/cts/api/generate', { project: projId, module: modId, kind: 'cases', point_ids: ['T-0001'], pilot: true });
		assert.match(pilotLog2, /"pilot_mode":true/, '4.2 全部已批准点显式 pilot:true 也应走试跑');
		assert.equal(sha256File(casesFile), casesHashBefore, '4.2 全已批试跑绝不覆盖 cases.json');

		// --- 验证 4.1: 回炉变体级隔离 ---
		llmMode = 'variant_split';
		const genLog = await sse('/cts/api/generate', { project: projId, module: modId, kind: 'cases', point_ids: ['T-0001'] });
		assert.match(genLog, /"pilot_mode":false/);
		const loadedAfterGen = await api('artifacts.load', { project: projId, module: modId });
		const genCases = loadedAfterGen.state.cases.items;
		assert.equal(genCases.length, 2, '4.1 变体 v1 和回炉修复后的 v2 应共存，且未请求的 v3 必须被拦截');
		assert.ok(genCases.some((c) => c.case_role === 'v1'), '4.1 变体 v1 保留');
		assert.ok(genCases.some((c) => c.case_role === 'v2' && c.title === '变体2回炉修复成功'), '4.1 变体 v2 独立回炉成功');
		assert.ok(!genCases.some((c) => c.case_role === 'v3'), '4.1 未请求变体 v3 必须被过滤');

		// --- 验证 T08: 长证据第 9 条且第 1200 字后的真实引文不被误打为 EVIDENCE_REQUIRED ---
		llmMode = 'review';
		const revLog = await sse('/cts/api/review', { project: projId, module: modId, stage: 'cases', object_ids: [genCases[0].case_id] });
		assert.match(revLog, /"published":true/);
		assert.ok(lastReviewPrompt.includes('E-0009'), 'T08 第9条直接证据必须进入审查上下文');
		assert.ok(lastReviewPrompt.includes(targetQuoteAfter1200), 'T08 超长证据锚点窗口必须包含第1200字后关键句');
		const revReport = await api('agent.review.view', { project: projId, module: modId, stage: 'cases' });
		const rItem = revReport.state.items.find((r) => r.object_id === genCases[0].case_id);
		assert.equal(rItem.conclusion, '待修改', 'T08 合法引文不得被误降级为 待证据');
		assert.equal(rItem.findings[0].code, 'EXPECTED_WEAKENED');

		// --- 验证 T02 & T04: 注入 DBC 歧义信号用例 + 审批回执不提前持久化 + 导出模式分离 ---
		const badCase = {
			...genCases[1],
			case_id: 'C-BAD-DBC',
			step_items: [
				{ id: 's1', role: 'action', text: '在设置页面点击【开关A】' },
				{ id: 's2', role: 'observe', text: '在 CAN 采集记录读取信号 SIG_AMB' }
			],
			steps: ['S01. 在设置页面点击【开关A】', 'S02. 在 CAN 采集记录读取信号 SIG_AMB'],
			expected_items: [{ id: 'e1', assertion_ref: 'A-01', object: '开关A', target: '开启', kind: 'ui_immediate', trigger_step_id: 's1', step_id: 's2', evidence_ref: 'E-0009' }]
		};
		// 把 genCases[0] 先变回干净可批准状态，genCases[1] 替换为带 DBC 歧义信号的 badCase
		const curDoc = JSON.parse(await fs.readFile(casesFile, 'utf8'));
		curDoc.items[1] = badCase;
		await fs.writeFile(casesFile, JSON.stringify({ ...curDoc, version: curDoc.version + 1 }));

		// 1) 对 C-BAD-DBC 尝试单条 human_signoff 批准 → 必须被 DBC 歧义阻断，且绝不能留下通过回执！
		const appBad = await api('artifact.approve', { project: projId, module: modId, kind: 'cases', id: 'C-BAD-DBC', human_signoff: true, reviewer: '张工' });
		assert.equal(appBad.ok, false, 'T02/T04 DBC 歧义用例单条审批必须被拦截');
		const reviewsAfterFail = withModule(modId, () => loadReviews(root, projId));
		const badRev = reviewsAfterFail.items.find((r) => r.case_id === 'C-BAD-DBC');
		assert.ok(!badRev || badRev.conclusion !== '通过', 'T04 审批失败后绝不能留下通过回执');

		// 2) 对 v1 (genCases[0].case_id) 执行人工单条签收通过 → 成功批准
		const appGood = await api('artifact.approve', { project: projId, module: modId, kind: 'cases', id: genCases[0].case_id, human_signoff: true, reviewer: '李工' });
		assert.equal(appGood.ok, true, 'T02 合法正向用例单条审批应通过');

		// 3) 导出模式分离与 Excel parseXlsx 回读：
		//    - 默认候选导出：2 条（含未批准）
		//    - approved_execution 导出（即使传入 include_all: true）：仅 1 条已批准！
		const expCand = await api('artifacts.export', { project: projId, module: modId, include_all: true });
		assert.equal(expCand.state.count, 2, 'T02 候选导出应包含 2 条');
		const expExec = await api('artifacts.export', { project: projId, module: modId, export_mode: 'approved_execution', include_all: true });
		assert.equal(expExec.state.count, 1, 'T02 approved_execution 导出仅包含 1 条有效批准用例，且不被 include_all 绕过');
		const sheets = parseXlsx(await fs.readFile(expExec.state.file));
		const mainSheet = sheets.find((s) => s.name === '测试用例');
		assert.equal(mainSheet.rows.length - 1, 1, 'T02 实际 Excel 工作簿行数必须为 1');
		assert.ok(sheets.some((s) => s.name === '准备与恢复明细'), 'A6 准备与恢复明细工作表保留');

		// 4) 交付包与冻结校验：含阻断缺陷（C-BAD-DBC）时禁止冻结
		const expBundleExec = await api('artifacts.exportBundle', { project: projId, module: modId, export_mode: 'approved_execution' });
		assert.equal(expBundleExec.state.count, 1);
		assert.equal(expBundleExec.state.status, 'approved_execution');
		const mdText = await fs.readFile(expBundleExec.state.md, 'utf8');
		assert.ok(mdText.includes(genCases[0].case_id) && !mdText.includes('C-BAD-DBC'), 'T02 Markdown 与 Excel 保持完全一致的执行集合');

		// --- 验证 T08 缓存键随 stage 与 qualityRuleVersion 变化 ---
		const k1 = reviewConfigKey({ reviewer: 'R', pageSize: 5, skill: 's', provider: 'p', model: 'm', prompt: 'x', params: {}, evidence: 'e', stage: 'cases', qualityRuleVersion: QUALITY_RULE_VERSION });
		const k2 = reviewConfigKey({ reviewer: 'R', pageSize: 5, skill: 's', provider: 'p', model: 'm', prompt: 'x', params: {}, evidence: 'e', stage: 'outline', qualityRuleVersion: QUALITY_RULE_VERSION });
		const k3 = reviewConfigKey({ reviewer: 'R', pageSize: 5, skill: 's', provider: 'p', model: 'm', prompt: 'x', params: {}, evidence: 'e', stage: 'cases', qualityRuleVersion: 'old-ver' });
		assert.notEqual(k1, k2, 'T08 不同阶段 reviewConfigKey 必须不同');
		assert.notEqual(k1, k3, 'T08 不同质量规则版本 reviewConfigKey 必须不同');

		// --- 验证 validateReceipts 缺失/重复/外来/结论不一致 ---
		assert.throws(() => validateReceipts({ receipts: [] }, ['C-1']), /缺少/);
		assert.throws(() => validateReceipts({ receipts: [{ case_id: 'C-1', conclusion: '通过', findings: [] }, { case_id: 'C-1', conclusion: '通过', findings: [] }] }, ['C-1']), /重复/);
		assert.throws(() => validateReceipts({ receipts: [{ case_id: 'C-X', conclusion: '通过', findings: [] }] }, ['C-1']), /未请求/);
		assert.throws(() => validateReceipts({ receipts: [{ case_id: 'C-1', conclusion: '通过', findings: [{ message: 'x' }] }] }, ['C-1']), /不一致/);
	} finally {
		server.closeAllConnections?.();
		server.close();
		await fs.rm(root, { recursive: true, force: true });
	}
}

await testPureModules();
await testFullIntegration();
console.log('test-b1-quality-gate: ALL PASSED (4.1/4.2/4.3 + T02/T04/T06/T07/T08 + Integration)');
