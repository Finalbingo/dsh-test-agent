import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDbc, findMessage } from '../signal-audit.js';
import { parseMessageId, canId } from '../parsers/xlsx.js';

// 扩展帧在 dbc/矩阵里带 0x80000000 标志位，PRD 只写 29 位编号；两侧必须按去标志位比较。
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cts-cnid-')), 'x.dbc');
fs.writeFileSync(file, [
	`BO_ ${0x98FFE017} IC_DIC1: 8 ACCM`,
	' SG_ IC_RearFogLghtSw : 7|1@0+ (1,0) [0|1] "" Vector__XXX',
	`BO_ ${0xB54} Req_Simple: 8 IVI`,
	' SG_ Req_SimpleSig : 0|8@1+ (1,0) [0|255] "" BCM',
	`VAL_ ${0x98FFE017} IC_RearFogLghtSw 0 "Off" 1 "On" ;`
].join('\n'), 'utf8');

const dbc = parseDbc(file);
const message = findMessage(dbc, '0x18FFE017');
assert.equal(message?.name, 'IC_DIC1', 'PRD 写的 29 位编号必须命中带标志位的 dbc 报文');
assert.equal(message.id, '0x18FFE017', '对外展示的报文号不带标志位');
assert.equal(message.transmitter, 'ACCM');
assert.equal(message.signals[0].valueTable['1'], 'On', '去标志位不能破坏 VAL_ 关联');
assert.equal(findMessage(dbc, '0x00000B54')?.name, 'Req_Simple', '标准帧同样命中');

assert.equal(canId(0x18FFE017), '0x18FFE017');
assert.deepEqual(parseMessageId('0x98FFE017x'), { rawId: 0x98FFE017, id: '0x18FFE017' });

console.log('can-id ok');
