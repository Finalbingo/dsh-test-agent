import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildIndex, match } from '../ui.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-pixso-index-'));

try {
	const dbPath = path.join(tmp, 'mock-design.db');
	const db = new DatabaseSync(dbPath);
	db.exec(`
		create table pages (page_id text primary key, name text);
		create table boards (board_id text primary key, page_id text, name text, width real, height real, board_kind text);
		create table nodes (node_id text primary key, name text, node_type text, parent_id text, page_id text, board_id text, semantic_class text, visible integer, x real, y real, width real, height real, component_key text);
		create table texts (node_id text, text text, font_size real);
	`);
	db.exec(`
		insert into pages values ('p-log', '更新日志'), ('p-ind', '指示灯'), ('p-ac', '空调');
		insert into boards values
			('b-log', 'p-log', '修改日志', 1920, 1080, 'FRAME'),
			('b-ind', 'p-ind', '容器 1', 1324, 2743, 'FRAME'),
			('b-ac', 'p-ac', 'A-按钮-AC', 200, 100, 'COMPONENT_SET');
		insert into nodes values
			('b-log', '修改日志', 'FRAME', 'p-log', 'p-log', 'b-log', null, 1, 0, 0, 1920, 1080, null),
			('n-old', '动力电池故障', 'INSTANCE', 'b-log', 'p-log', 'b-log', 'semantic', 1, 100, 100, 32, 32, 'light/动力电池故障'),
			('b-ind', '容器 1', 'FRAME', 'p-ind', 'p-ind', 'b-ind', null, 1, 0, 0, 1324, 2743, null),
			('n-bat', '动力电池故障', 'INSTANCE', 'b-ind', 'p-ind', 'b-ind', 'semantic', 1, 100, 200, 32, 32, 'light/动力电池故障'),
			('n-spl', 'spl135', 'GROUP', 'b-ind', 'p-ind', 'b-ind', 'semantic', 1, 100, 300, 46, 46, null),
			('n-spl-txt', '定速巡航--激活无车速', 'TEXT', 'b-ind', 'p-ind', 'b-ind', 'semantic', 1, 160, 310, 180, 24, null),
			('n-aeb', 'light/FCW故障备份 3', 'INSTANCE', 'b-ind', 'p-ind', 'b-ind', 'semantic', 1, 100, 400, 46, 46, 'light/AEB/close_97a'),
			('b-ac', 'A-按钮-AC', 'COMPONENT_SET', 'p-ac', 'p-ac', 'b-ac', null, 1, 0, 0, 200, 100, null),
			('n-ac-off', '黑白=off', 'COMPONENT', 'b-ac', 'p-ac', 'b-ac', 'semantic', 1, 10, 10, 80, 40, null);
		insert into texts values ('n-spl-txt', '定速巡航--激活无车速', 16);
	`);
	db.close();

	const projectDir = path.join(tmp, 'proj');
	fs.mkdirSync(projectDir, { recursive: true });
	const index = buildIndex(projectDir, 'P-PIXSO', tmp, {
		sources: [{ id: 'src-1', name: '指示灯.pix', file: '指示灯.pix', fileKey: 'fk-1', db: dbPath, revision: 1 }]
	});

	// 1. 更新日志/修改日志里的同名旧图标不抢占正式节点
	const batMatch = match(index, { name: '动力电池故障', text: '在仪表观察【动力电池故障】' });
	assert.equal(batMatch.candidates[0]?.node_id, 'n-bat', '正式页面节点必须胜出，不得命中更新日志');

	// 2. spl135 通过坐标邻近 TEXT 命中「定速巡航--激活无车速」
	const splMatch = match(index, { name: '定速巡航', text: '在指示灯观察【定速巡航--激活无车速】' });
	assert.ok(splMatch.candidates.some((c) => c.node_id === 'n-spl'), 'spl135 必须通过邻近 TEXT 吸附进入候选');

	// 3. 实例名脏了（light/FCW故障备份 3），母组件 light/AEB/close_97a 应精准命中 AEB 而非被 FCW 误导
	const aebMatch = match(index, { name: '关闭AEB', text: '在指示灯观察【AEB/close】' });
	assert.equal(aebMatch.candidates[0]?.node_id, 'n-aeb', '脏实例名应优先信任母组件 AEB');

	// 4. COMPONENT_SET:A-按钮-AC 下 黑白=off 通过路径语义命中 AC
	const acMatch = match(index, { name: 'AC按钮', text: '在空调界面点击【AC】' });
	assert.ok(acMatch.candidates.some((c) => c.node_id === 'n-ac-off' || c.node_id === 'b-ac'), 'COMPONENT_SET 子变体应通过路径语义命中 AC');

	console.log('test-pixso-index ok');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
