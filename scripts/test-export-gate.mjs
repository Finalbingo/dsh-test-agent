import assert from 'node:assert/strict';
import { applyReviewExport } from '../quality-gate.js';

const rows = () => [
	{ case_id: 'C-1', title: '通过' },
	{ case_id: 'C-2', title: '未通过', review_conclusion: '脏数据', review_findings: '脏数据', reviewer: '旧人' },
	{ case_id: 'C-3', title: '未评审' }
];
const decisions = {
	'C-1': { rejected: false, conclusion: '通过', comment: '', findings: [], reviewer: '张三' },
	'C-2': { rejected: true, conclusion: '待修改', comment: 'S5: 缺协议判据', findings: [{ code: 'S5', message: '缺协议判据' }], reviewer: '张三' },
	'C-3': { rejected: false, conclusion: '待评审', comment: '', findings: [], reviewer: '' }
};

const gated = applyReviewExport(rows(), decisions);
assert.deepEqual(gated.items.map((i) => i.case_id), ['C-1', 'C-3'], '已裁决未通过的行必须拦下，未评审的草稿行仍可导出');
assert.equal(gated.excluded, 1, '拦截数量必须回报');

const all = applyReviewExport(rows(), decisions, true);
assert.equal(all.items.length, 3, 'include_all 保留全量行集');
assert.equal(all.items[1].review_conclusion, '待修改', '写回真实结论，不留在文件里装作没问题');
assert.equal(all.items[1].review_comment, 'S5: 缺协议判据', '写回拒绝理由');
assert.deepEqual(JSON.parse(all.items[1].review_findings), [{ code: 'S5', message: '缺协议判据' }], '逐条发现可被回流解析为数组');
assert.equal(all.items[1].reviewer, '张三');
assert.equal(all.items[0].reviewer, '张三');
assert.equal(all.items[2].review_conclusion, '待评审', '无裁决行显式标待评审，不沿用行上的脏值');
assert.equal(all.items[2].review_findings, '', '无发现则为空');
const blank = applyReviewExport([{ case_id: 'C-9' }], {});
assert.equal(blank.items[0].review_conclusion, '待评审', '没有任何裁决记录时不得沿用行上旧结论');

console.log('export-gate ok');
