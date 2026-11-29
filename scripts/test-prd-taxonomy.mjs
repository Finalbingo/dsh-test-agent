/** PRD 编号章节 → 导出分类列：只用结构信号，夹具刻意不含任何项目专名。 */
import assert from 'node:assert/strict';
import { prdOutline, prdTaxonomy, attachPrdTaxonomy } from '../artifacts.js';

const located = (id, source, location) => ({ id, source, location, text: '' });
const items = [
	located('E-1', 'a.pdf', '5 Alpha 说明 / 5.1 Beta 配置 / 5.1.2 逻辑定义'),
	located('E-2', 'a.pdf', '5 Alpha 说明 / 5.1 Beta 配置 / 5.1.3 接口信息'),
	located('E-3', 'a.pdf', '5 Alpha 说明 / 5.2 Gamma 模式 / 5.2.1 逻辑定义'),
	located('E-4', 'a.pdf', '5 Alpha 说明 / 5.2 Gamma 模式 / 5.2.2 功能描述'),
	located('E-9', 'a.pdf', '5 Alpha 说明 / 5.3 Eta 校准 / 5.3.1 逻辑定义'),
	located('E-5', 'b.pdf', '5 Delta 总览 / 5.1 Epsilon 清单'),
	located('E-6', 'b.pdf', '5 Delta 总览 / 5.1 Epsilon 清单'),
	// 表格序号列：编号后面跟的是单元格文案，既没有父章节也没有子节，不能被当成条款
	located('E-7', 'a.pdf', '7 附表索引'),
	located('E-8', 'a.pdf', '9 20260101 修订说明，补充内容较长')
];
const outline = prdOutline(items);

assert.equal(outline.titleOf.get('5.1'), 'Beta 配置');
assert.equal(outline.usable('5.1'), true);
// 孤立编号不算条款
assert.equal(outline.usable('7'), false);
// 长句/带句读的单元格文案不进大纲
assert.equal(outline.titleOf.has('9'), false);
// 同名小节挂在 3 个以上父节下＝通用叶子，只当层级、不当功能对象
assert.equal(outline.generic.has('逻辑定义'), true);
assert.deepEqual(prdTaxonomy(outline, '5.1.2'), { clause: '5.1.2', l3: 'Alpha 说明', l4: 'Beta 配置' });
assert.deepEqual(prdTaxonomy(outline, '5.2.1'), { clause: '5.2.1', l3: 'Alpha 说明', l4: 'Gamma 模式' });
// 通用小节不能当功能对象：上级还在就只填三级
assert.deepEqual(prdTaxonomy({ titleOf: new Map([['5', 'Alpha 说明'], ['5.1', '功能描述']]), generic: new Set(['功能描述']), usable: () => true }, '5.1'),
	{ clause: '5.1', l3: 'Alpha 说明', l4: '' });
// 整条链都是通用小节时退回原始节点，不留空
assert.deepEqual(prdTaxonomy({ titleOf: new Map([['5', '功能描述'], ['5.1', '接口信息']]), generic: new Set(['功能描述', '接口信息']), usable: () => true }, '5.1'),
	{ clause: '5.1', l3: '功能描述', l4: '接口信息' });
// 没有上级章节时功能对象落在三级，四级留空
assert.deepEqual(prdTaxonomy({ titleOf: new Map([['4', 'Zeta 清单']]), generic: new Set(), usable: () => true }, '4'),
	{ clause: '4', l3: 'Zeta 清单', l4: '' });
assert.deepEqual(prdTaxonomy(outline, ''), { clause: '', l3: '', l4: '' });

// 通用小节判定只看结构：挂在 2 个父节下且自己从不带子节＝维度小节；同名但带子节＝功能对象。
const shaped = prdOutline([
	located('E-20', 'c.pdf', '5 Alpha 说明 / 5.1 Beta 配置 / 5.1.1 显示定义'),
	located('E-21', 'c.pdf', '6 Gamma 说明 / 6.1 Delta 组 / 6.1.1 显示定义'),
	located('E-22', 'c.pdf', '5 Alpha 说明 / 5.2 Epsilon 开关 / 5.2.1 状态表'),
	located('E-23', 'c.pdf', '6 Gamma 说明 / 6.2 Epsilon 开关 / 6.2.1 状态表'),
	// 目录条目折行会把点线留在标题后：先去引导点，否则标题进不了大纲
	located('E-24', 'c.pdf', '章节目录'),
	{ source: 'c.pdf', location: '章节目录', text: '7 Zeta 说明\n7.1 Eta 面板.......... 12' }
]);
assert.equal(shaped.generic.has('显示定义'), true, '两处以上同名的叶子小节＝通用');
assert.equal(shaped.generic.has('Epsilon 开关'), false, '带子节的同名节点是功能对象，不是通用小节');
assert.deepEqual(prdTaxonomy(shaped, '5.1.1'), { clause: '5.1.1', l3: 'Alpha 说明', l4: 'Beta 配置' });
assert.equal(shaped.titleOf.get('7.1'), 'Eta 面板');
// 「5.6风量」这类连写编号不能把上一级标题污染成「6风量」：数字开头的标题不进大纲。
assert.deepEqual([...prdOutline([{ id: 'E-30', source: 'd.pdf', location: '5.6风量 / 5.6 风量显示' }]).titleOf.keys()], ['5.6'], '数字开头的伪标题要被丢掉');
assert.equal(prdOutline([{ id: 'E-31', source: 'd.pdf', location: '5.6风量' }]).titleOf.has('5'), false);

const cases = [
	{ case_id: 'C-1', point_id: 'T-1', type: '界面显示' },
	{ case_id: 'C-2', point_id: 'T-2', source_reference: 'F-9' },
	{ case_id: 'C-3', point_id: 'T-3' }
];
// 同名编号在另一份文档里另有标题：大纲必须按来源文档分开投票
const resolvable = new Map([
	['F-1', ['E-1', 'E-2']],
	['F-9', ['E-5', 'E-6']],
	['F-X', ['E-7']]
]);
attachPrdTaxonomy(cases, {
	points: { items: [{ point_id: 'T-1', fact_refs: ['F-1'], type: '状态显示' }, { point_id: 'T-2', fact_refs: ['F-9'] }, { point_id: 'T-3', fact_refs: ['F-X'] }] },
	facts: { items: [...resolvable].map(([fact_id, evidence_refs]) => ({ fact_id, evidence_refs })) },
	evidenceItems: items
});
assert.deepEqual([cases[0].prd_l3, cases[0].prd_l4, cases[0].prd_clause, cases[0].prd_l5], ['Alpha 说明', 'Beta 配置', '5.1.2', '界面显示']);
assert.deepEqual([cases[1].prd_l3, cases[1].prd_l4], ['Delta 总览', 'Epsilon 清单']);
assert.equal(cases[1].prd_l5, '');
// 表格序号列既无父节也无子节，被 usable 挡掉后整行留空，而不是拿单元格文案冒充章节
assert.deepEqual([cases[2].prd_clause, cases[2].prd_l3, cases[2].prd_l4], ['', '', '']);

console.log('PRD 章节分类列检查通过');
