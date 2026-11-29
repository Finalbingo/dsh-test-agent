import assert from 'node:assert/strict';
import { textToBlocks } from '../parsers/pdf.js';

const kinds = (blocks, kind) => blocks.filter((b) => b.kind === kind);
const texts = (blocks, kind) => kinds(blocks, kind).map((b) => b.text);

// 目录页与正文标题字面相同：靠「编号递增的遍历」和「后面有没有整句正文」区分，不能按标题长度猜。
const bareToc = textToBlocks([
	'1 目录',
	'1 前言',
	'2 范围',
	'3 Alpha 说明',
	'4 Beta 说明',
	'1 前言',
	'本文件用于说明整车显示相关的需求，读者为测试与开发人员。',
	'3 Alpha 说明',
	'3.1 Alpha 配置',
	'配置项默认值为自动模式，取值包括自动与手动两种，断电后由主机记忆。'
].join('\n'));
assert.deepEqual(texts(bareToc, 'heading'), ['1 前言', '3 Alpha 说明', '3.1 Alpha 配置'], '目录条目不能变成章节标题');
assert.ok(texts(bareToc, 'para').some((t) => t.includes('断电后由主机记忆')), '目录之后的正文必须保留');

// 修订记录：折行的续条（编号连续 +1、后面不跟整句正文）仍属于同一条记录，否则后续版本会被切成标题。
const revision = textToBlocks([
	'2 变更记录',
	'修订日期 版本号 修订内容 修订人',
	'2026-01-02 V1.1 1.删除 Alpha 的旧阈值 张三',
	'2.把 Beta 上限调整为 90 张三',
	'3.Alpha 默认值改成手动 张三',
	'3 前言',
	'本章给出文档范围，适用于台架与实车测试。'
].join('\n'));
const record = texts(revision, 'revision').join('\n');
assert.ok(record.includes('3.Alpha 默认值改成手动 张三'), '无关键词的续条要留在修订记录里');
assert.ok(record.includes('2.把 Beta 上限调整为 90 张三'), '修订记录整段不能丢');
assert.ok(texts(revision, 'heading').includes('3 前言'), '修订记录之后的正文章节仍要解析');

// 表格片段：PDF 的列间行序不等于阅读顺序，短行只能原样带出，缝成句子或标识符即为造词。
const tableDoc = textToBlocks([
	'5.1 Alpha 配置',
	'信号',
	'取值',
	'3.3',
	'8.1.2',
	'关闭',
	'开启',
	'Alpha_',
	'mode',
	'默认值由上位机下发，本机只做透传显示。'
].join('\n'));
const fragment = kinds(tableDoc, 'table');
assert.ok(fragment.length >= 1, '连续短行应作为表格片段带出');
assert.ok(!texts(tableDoc, 'heading').some((t) => /^[\s.0-9]+$/.test(t)), '表格单元格里的编号不是标题');
assert.ok(fragment.some((b) => b.text.split('\n').includes('关闭')), '片段按行原样保留');
const flat = ['5.1 Alpha 配置', '信号', '取值', '3.3', '8.1.2', '关闭', '开启', 'Alpha_', 'mode', '默认值由上位机下发，本机只做透传显示。'].join('').replace(/[\s_]/g, '').toUpperCase();
for (const block of tableDoc) {
	for (const match of (block.text || '').matchAll(/[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+/g)) {
		assert.ok(flat.includes(match[0].replace(/_/g, '').toUpperCase()), `跨单元格造词：${match[0]}`);
	}
}
const merged = texts(tableDoc, 'para').concat(fragment.map((b) => b.text)).join('\n');
assert.ok(merged.includes('Alpha_mode'), '上行以下划线结尾＝断在半截，仍要缝合');

// 目录＝文档自己的编号索引：单独成块带出，并用来挡住正文表格里「编号 + 一句话」的伪章节。
const indexed = textToBlocks([
	'1 目录',
	'1 前言',
	'2 Alpha 说明',
	'2.1 Beta 配置',
	'2.2 Epsilon 清单',
	'1 前言',
	'本文件用于说明整车显示相关的需求，读者为测试与开发人员。',
	'2 Alpha 说明',
	'2.1 Beta 配置',
	'1. 关闭该显示项后整机不再输出画面，恢复默认需要重启设备一次。',
	'2. Gamma 阈值',
	'3. Delta 阈值',
	'2.2 Epsilon 清单',
	'清单内容由上位机下发，本机只做透传显示，断电后仍然保留上次设置。'
].join('\n'));
assert.deepEqual(texts(indexed, 'heading'), ['1 前言', '2 Alpha 说明', '2.1 Beta 配置', '2.2 Epsilon 清单'], '目录没有的编号、或标题与目录不符的行不是章节');
const tocBlock = kinds(indexed, 'toc');
assert.equal(tocBlock.length, 1, '目录要单独成块');
assert.ok(/^2 Alpha 说明$/m.test(tocBlock[0].text) && /^2.1 Beta 配置$/m.test(tocBlock[0].text), '目录条目要带编号进大纲');
assert.equal(tocBlock[0].location, '章节目录');
assert.ok(!texts(indexed, 'heading').some((t) => /Gamma|Delta/.test(t)), '表格序号列不能进章节栈');

// 小节名撞了修订表头词（版本信息/修订说明）：下面紧跟更深一级编号就是真章节，不能被修订态吞掉。
const collide = textToBlocks([
	'1 目录',
	'1 前言',
	'2 Beta 说明',
	'3 Gamma 版本信息',
	'3.1 Delta 配置',
	'4 Epsilon 说明',
	'1 前言',
	'本文件说明整车显示相关需求，读者为测试与开发人员。',
	'3 Gamma 版本信息',
	'3.1 Delta 配置',
	'默认配置为自动模式，断电后由主机记忆上一次的选择结果。',
	'4 Epsilon 说明',
	'版本号由上位机下发，本机只做显示不做校验。'
].join('\n'));
assert.ok(texts(collide, 'heading').includes('3 Gamma 版本信息'), '有子节的编号行是真章节');
assert.equal(kinds(collide, 'revision').length, 0, '真章节不能变成修订记录');
assert.ok(/^3 Gamma 版本信息$/m.test(kinds(collide, 'toc')[0].text), '撞词的目录条目仍要留在大纲里');
assert.ok(texts(collide, 'para').some((t) => t.includes('断电后由主机记忆')), '撞词章节下的正文要保留');
assert.ok(kinds(collide, 'heading').some((b) => /^3\.1/.test(b.text) && b.location.includes('Gamma 版本信息')), '子节要挂在对的父节下');

// 5. 目录页之前的修订记录行（如 "1. 添加xxx"、"2. 完善xxx"）在两遍扫描下不得冒充一级章节标题
const preTocRev = [
	'修订历史',
	'1. 添加新功能说明',
	'2. 完善自检清单',
	'目 录',
	'1. 功能概述 .......... 3',
	'2. 详细设计 .......... 5',
	'3. 接口说明 .......... 8',
	'1. 功能概述',
	'这里是功能概述正文，长度超过十八个字以确保退出目录状态。'
].join('\n');
const preRevBlocks = textToBlocks(preTocRev);
const badHeadings = preRevBlocks.filter((b) => b.kind === 'heading' && /添加新功能|完善自检/.test(b.text));
assert.equal(badHeadings.length, 0, '目录前修订记录编号不得冒充一级章节标题');

console.log('pdf-tables ok');
