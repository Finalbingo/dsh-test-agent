import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildIndex, match, buildBoardSoMManifest } from '../ui.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-pixso-phase5-'));

try {
	const dbPath = path.join(tmp, 'phase5.db');
	const db = new DatabaseSync(dbPath);
	db.exec(`
		create table pages (page_id text primary key, name text);
		create table boards (board_id text primary key, page_id text, name text, width real, height real, board_kind text);
		create table nodes (node_id text primary key, name text, node_type text, parent_id text, page_id text, board_id text, semantic_class text, visible integer, x real, y real, width real, height real, component_key text);
		create table texts (node_id text, text text, font_size real);
	`);
	db.exec(`
		insert into pages values ('p-ind', '指示灯'), ('p-other', '其他页面');
		insert into boards values
			('b-ind', 'p-ind', '指示灯面板', 1000, 800, 'FRAME'),
			('b-other', 'p-other', '弹窗页', 1000, 800, 'FRAME');
		insert into nodes values
			('b-ind', '指示灯面板', 'FRAME', 'p-ind', 'p-ind', 'b-ind', null, 1, 0, 0, 1000, 800, null),
			('n-ind-1', '位置灯指示灯', 'INSTANCE', 'b-ind', 'p-ind', 'b-ind', 'semantic', 1, 100, 120, 40, 40, 'light/位置灯'),
			('n-ind-2', 'ABS指示灯', 'INSTANCE', 'b-ind', 'p-ind', 'b-ind', 'semantic', 1, 200, 120, 40, 40, 'light/ABS'),
			('b-other', '弹窗页', 'FRAME', 'p-other', 'p-other', 'b-other', null, 1, 0, 0, 1000, 800, null),
			('n-other-1', '位置灯指示灯', 'INSTANCE', 'b-other', 'p-other', 'b-other', 'semantic', 1, 50, 50, 40, 40, 'light/位置灯');
	`);
	db.close();

	const projDir = path.join(tmp, 'proj');
	fs.mkdirSync(projDir, { recursive: true });
	const index = buildIndex(projDir, 'P-P5', tmp, {
		sources: [{ id: 's1', name: 'proto.pix', file: 'proto.pix', fileKey: 'fk-p5', db: dbPath, revision: 1 }]
	});

	// 1. 画板范围路由过滤：限定 b-other 时绝不命中 b-ind，反之亦然
	const hitInd = match(index, { name: '位置灯指示灯', text: '观察【位置灯指示灯】' }, { allowedBoards: ['b-ind'] });
	assert.equal(hitInd.candidates.length, 1);
	assert.equal(hitInd.candidates[0].node_id, 'n-ind-1');

	const hitOther = match(index, { name: '位置灯指示灯', text: '观察【位置灯指示灯】' }, { allowedBoards: ['b-other'] });
	assert.equal(hitOther.candidates.length, 1);
	assert.equal(hitOther.candidates[0].node_id, 'n-other-1');

	// 2. Set-of-Mark 标号清单与 SVG 叠加层
	const som = buildBoardSoMManifest(index, 'b-ind');
	assert.equal(som.board_id, 'b-ind');
	assert.equal(som.boxes.length, 2);
	assert.equal(som.boxes[0].num, 1);
	assert.equal(som.boxes[0].node_id, 'n-ind-1');
	assert.equal(som.boxes[1].num, 2);
	assert.equal(som.boxes[1].node_id, 'n-ind-2');
	assert.ok(som.svg_overlay.startsWith('<svg ') && som.svg_overlay.includes('>1</text>') && som.svg_overlay.includes('>2</text>'));

	console.log('test-pixso-phase5 ok');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
