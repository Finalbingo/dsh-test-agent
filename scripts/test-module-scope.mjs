import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { apply } from '../index.js';

// S2a 回归：多模块项目的证据按“文档归属”绑定，不再靠关键词或默认共享吞下别人的 PRD。
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-scope-'));
const routes = new Map();
const cleanup = [];
let host;
const write = async (file, text) => {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, text);
};
try {
	apply({
		get: () => undefined,
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
		webServer: { register: (route) => routes.set(route.path, route.handler) },
		tools: { register() {} }
	}, { dataDir: root, legacyRoot: false });
	host = http.createServer((req, res) => {
		const handler = routes.get(new URL(req.url, 'http://local').pathname);
		Promise.resolve(handler(req, res)).catch((error) => res.writeHead(500).end(error.message));
	});
	await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve));
	const base = 'http://127.0.0.1:' + host.address().port;
	const api = async (action, fields = {}) => {
		const result = await (await fetch(base + '/cts/api', { method: 'POST', body: JSON.stringify({ action, ...fields }) })).json();
		assert.ok(result.ok, action + ': ' + JSON.stringify(result.error || result));
		return result.state;
	};
	const row = (rows, p) => rows.find((item) => item.path === p);

	const shared = (await api('project.create', { name: '双文档双模块', module: '甲域' })).project;
	const m1 = shared.modules[0].id;
	const m2 = (await api('module.create', { project: shared.id, name: '乙域' })).module.id;
	await write(path.join(root, 'projects', shared.id, 'prd', '甲需求.md'), '# 甲需求\n只讲甲\n');
	await write(path.join(root, 'projects', shared.id, 'prd', '乙需求.md'), '# 乙需求\n只讲乙\n');
	await write(path.join(root, 'projects', shared.id, 'modules', m1, 'assets', 'prd', '甲补充.md'), '# 甲补充\n模块自有\n');
	await api('evidence.build', { project: shared.id });

	const unbound = (await api('sources.resolve', { project: shared.id, module: m1 })).rows;
	assert.ok(!row(unbound, 'prd/乙需求.md').used, '未绑定时别人的需求文档不得参与本模块生成');
	assert.match(row(unbound, 'prd/乙需求.md').exclusion, /资料范围/);
	assert.ok(row(unbound, 'modules/' + m1 + '/assets/prd/甲补充.md').used, '本模块自有资料默认可用');
	const otherView = (await api('sources.resolve', { project: shared.id, module: m2 })).rows;
	assert.ok(!row(otherView, 'modules/' + m1 + '/assets/prd/甲补充.md').used, '其他模块目录的资料不得自动进入本模块');

	const view = await api('sources.view', { project: shared.id, module: m1 });
	await api('sources.save', { project: shared.id, module: m1, version: view.version, mode: 'selected', items: [{ path: 'prd/甲需求.md', role: 'requirement' }] });
	const bound = (await api('sources.resolve', { project: shared.id, module: m1 })).rows;
	assert.ok(row(bound, 'prd/甲需求.md').used, '显式绑定的文档参与生成');
	assert.ok(!row(bound, 'prd/乙需求.md').used, '未绑定的文档仍被拦下');

	// 只有一份需求文档时共享没有歧义，不能新增无谓的阻塞。
	const single = (await api('project.create', { name: '单文档双模块', module: '主模块' })).project;
	await api('module.create', { project: single.id, name: '次模块' });
	await write(path.join(root, 'projects', single.id, 'prd', '唯一需求.md'), '# 唯一需求\n');
	await api('evidence.build', { project: single.id });
	const singleRows = (await api('sources.resolve', { project: single.id, module: single.modules[0].id })).rows;
	assert.ok(row(singleRows, 'prd/唯一需求.md').used, '单需求文档项目保持原共享行为');

	console.log('module-scope ok');
} finally {
	for (const dispose of cleanup) { try { await dispose(); } catch { /* ignore */ } }
	host?.close();
	await fs.rm(root, { recursive: true, force: true });
}
