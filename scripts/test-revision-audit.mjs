import assert from 'node:assert/strict';
import { textToBlocks } from '../parsers/pdf.js';
import { revisionAudit, revisionAuditText } from '../evidence.js';

const blocks = textToBlocks([
	'3 功能清单',
	'3.1 Alpha 开关',
	'Alpha 开关用于控制整车低速提示音的开启与关闭，默认开启。',
	'3.2 Beta 阈值',
	'Beta 阈值超过上限时上报等级，默认值为 90。',
	'4 变更记录',
	'修订日期 版本号 修订内容 修订人',
	'2026-01-02 V1.1 1.删除 Gamma 冗余提示音 张三',
	'2.删除 Alpha 开关 张三',
	'5.3章节：补充 Delta 同步策略 张三'
].join('\n'));

const { rows, conflicts } = revisionAudit(blocks);
assert.equal(rows.length, 1, '没有日期/版本号的续条并入上一条，不能拆成独立记录');
assert.ok(rows[0].includes('补充 Delta 同步策略'), '修订内容原文要完整带出，否则无法对照');
const types = conflicts.map((item) => item.type).sort();
assert.deepEqual(types, ['deleted_but_present', 'section_absent'], '只有正文仍找得到的删除、和正文缺编号的点名才算冲突');
const deleted = conflicts.find((item) => item.type === 'deleted_but_present');
assert.ok(deleted.target.includes('Alpha'), '删除声明的对象要带出来');
assert.ok(deleted.where.includes('功能清单'), '冲突要指回正文章节位置，否则无法裁决');
assert.ok(!conflicts.some((item) => item.target.includes('Gamma')), '正文里已不存在的删除项不算冲突');
assert.equal(conflicts.find((item) => item.type === 'section_absent')?.section, '5.3');

const text = revisionAuditText(conflicts);
assert.ok(text.includes('需要明确适用版本') && text.includes('只有现行依据明确要求移除'), '修订冲突要裁决，负向预期仍要有现行依据');
assert.equal(revisionAuditText([]), '', '没有冲突就不要往证据里塞说明');

console.log('revision-audit ok');
