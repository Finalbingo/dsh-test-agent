import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { parseDocx } from '../parsers/docx.js';

// 构造最小可用 ZIP (STORE 模式，零依赖) 包含 word/document.xml
function buildZip(files) {
	const chunks = [];
	const central = [];
	let offset = 0;
	const crcTable = new Uint32Array(256).map((_, n) => {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		return c >>> 0;
	});
	const crc32 = (buf) => {
		let c = 0xffffffff;
		for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	for (const [name, content] of Object.entries(files)) {
		const nameBuf = Buffer.from(name, 'utf8');
		const data = zlib.deflateRawSync(Buffer.from(content, 'utf8'));
		const raw = Buffer.from(content, 'utf8');
		const crc = crc32(raw);
		const lh = Buffer.alloc(30);
		lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
		lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22);
		lh.writeUInt16LE(nameBuf.length, 26);
		chunks.push(lh, nameBuf, data);
		const ch = Buffer.alloc(46);
		ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
		ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24);
		ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
		central.push(ch, nameBuf);
		offset += lh.length + nameBuf.length + data.length;
	}
	const cdBuf = Buffer.concat(central);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(Object.keys(files).length, 8);
	eocd.writeUInt16LE(Object.keys(files).length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...chunks, cdBuf, eocd]);
}

const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>现行有效条款</w:t></w:r>
      <w:r><w:rPr><w:strike/></w:rPr><w:t>已被删除线划掉的条款</w:t></w:r>
      <w:r><w:rPr><w:strike w:val="0"/></w:rPr><w:t>取消删除线的有效补充</w:t></w:r>
      <w:del><w:r><w:t>修订删除内容</w:t></w:r></w:del>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>ECU_A</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>信号1</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t>信号2</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;

const blocks = parseDocx(buildZip({ 'word/document.xml': docXml }));
const para = blocks.find((b) => b.kind === 'para');
assert.ok(para.text.includes('现行有效条款'));
assert.ok(para.text.includes('取消删除线的有效补充'), 'strike val=0 应保留');
assert.equal(para.text.includes('已被删除线划掉的条款'), false, '开启的 strike 必须过滤');
assert.equal(para.text.includes('修订删除内容'), false, '<w:del> 修订删除必须过滤');
assert.deepEqual(blocks.filter((block) => block.kind === 'deleted').map((block) => block.text).sort(),
	['修订删除内容', '已被删除线划掉的条款'].sort());

const tbl = blocks.find((b) => b.kind === 'table');
assert.deepEqual(tbl.rows, [['ECU_A', '信号1'], ['ECU_A', '信号2']], 'vMerge 合并单元格必须继承上一行同列值');

console.log('test-docx-strike-merge ok');
