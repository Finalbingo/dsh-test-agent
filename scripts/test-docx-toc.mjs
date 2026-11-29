/** docx 目录段落＝文档自报的编号索引：单独成块，且不能混进正文。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocx } from '../parsers/docx.js';

const buffer = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'toc-sample.docx'));
const blocks = parseDocx(buffer);
const toc = blocks.filter((b) => b.kind === 'toc');
assert.equal(toc.length, 1, '目录要自成一块');
assert.equal(toc[0].location, '章节目录');
assert.deepEqual(toc[0].text.split('\n'), ['5 Alpha 说明', '5.1 Beta 配置', '5.2 Gamma 模式'], '页码与点线不能留在章节名里');
assert.deepEqual(blocks.filter((b) => b.kind === 'heading').map((b) => b.text), ['5 Alpha 说明', '5.1 Beta 配置'], '目录段落不能变成章节标题');
assert.ok(blocks.filter((b) => b.kind === 'para').every((b) => !/\.{4,}/.test(b.text)), '目录行不能当正文');

console.log('docx-toc ok');
