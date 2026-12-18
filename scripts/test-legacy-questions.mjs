import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../index.js';
import { load, merge, planLegacyQuestions, questionsPath, save } from '../questions.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-legacy-questions-'));
const project = 'P-1';
const moduleIds = ['M-1', 'M-2'];
const write = async (file, value) => {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, JSON.stringify(value));
};
const artifact = (module, name) => path.join(root, 'artifacts', project, module, `${name}.json`);
try {
	await write(path.join(root, 'projects', project, 'project.json'), { id: project, modules: moduleIds.map((id) => ({ id })) });
	const fact = (module, statement) => write(artifact(module, 'facts'), { items: [{ fact_id: 'F-0001', statement }] });
	await fact('M-1', '功能一待确认');
	await fact('M-2', '功能二待确认');
	for (const id of moduleIds) await write(artifact(id, 'cases'), { items: [{ steps: ['观察【共用按钮】'] }] });
	const old = [
		{ id: 'Q-001', kind: 'fact', subject: 'F-0001', ref: 'F-0001', status: 'answered', answer: '人工确认', applied: true, answeredAt: '2026-01-01', question: '事实「功能一待确认」标了待确认/冲突，能给定论吗？' },
		{ id: 'Q-002', kind: 'fact', subject: 'F-0001', ref: 'F-0001', status: 'open', question: '事实「功能二待确认」标了待确认/冲突，能给定论吗？' },
		{ id: 'Q-003', kind: 'control', subject: '共用按钮', status: 'open', question: '共用按钮？' },
		{ id: 'Q-004', kind: 'control', subject: '历史按钮', status: 'dismissed', dismissedAt: '2026-01-02', question: '历史按钮？' }
	];
	save(root, project, old);
	const legacyPath = questionsPath(root, project);
	const original = await fs.readFile(legacyPath, 'utf8');
	const plan = planLegacyQuestions(root, project, moduleIds);
	assert.deepEqual(plan.map(({ module, candidates }) => [module, candidates]), [
		['M-1', ['M-1']], ['M-2', ['M-2']], [null, moduleIds], [null, []]
	]);
	assert.deepEqual(planLegacyQuestions(root, project, moduleIds), plan, '预演可以重复运行');

	const routes = new Map();
	const config = { dataDir: root, legacyRoot: false };
	apply({
		config, get: () => null, effect: (fn) => fn(), connection: { requestRejection: () => undefined },
		tools: { register: () => () => {} }, webServer: { register: ({ path, handler }) => routes.set(path, handler) }
	}, config);
	const api = async (action, module, fields = {}) => {
		const url = '/cts/api';
		const body = Buffer.from(JSON.stringify({ action, project, module, ...fields }));
		const req = Object.assign(Readable.from([body]), { method: 'POST', url, headers: {} });
		const result = await new Promise((resolve, reject) => routes.get(url)(req, {
			statusCode: 200, setHeader() {}, end: (value) => resolve(JSON.parse(value))
		}).catch(reject));
		assert.equal(result.ok, true, result.error);
		return result.state;
	};
	const a = await api('questions.list', 'M-1');
	const b = await api('questions.list', 'M-2');
	assert.deepEqual(a.document.items.map((item) => [item.answer, item.applied, item.answeredAt]), [['人工确认', true, '2026-01-01']]);
	assert.deepEqual(b.document.items.map((item) => item.id), [plan[1].legacyId]);
	assert.deepEqual(a.legacy.map((entry) => entry.question.id), ['Q-003', 'Q-004']);
	assert.deepEqual(b.legacy, a.legacy);
	assert.equal(load(root, project, 'M-1').items.length, 0, '只读兼容不会写入模块文件');
	await api('questions.answer', 'M-2', { id: plan[1].legacyId, answer: '补充答复' });
	assert.equal((await api('questions.list', 'M-2')).document.items[0].answer, '补充答复');
	await api('questions.build', 'M-2');
	const rebuilt = (await api('questions.list', 'M-2')).document.items;
	assert.equal(rebuilt.length, 2);
	assert.deepEqual(rebuilt.filter((item) => item.kind === 'fact').map((item) => item.answer), ['补充答复']);

	save(root, project, [{ ...old[0], id: 'Q-101', answer: '模块已有处理' }], 'M-1');
	const conflict = await api('questions.list', 'M-1');
	assert.equal(conflict.document.items[0].answer, '模块已有处理');
	assert.equal(conflict.legacy.find((entry) => entry.conflict)?.question.answer, '人工确认');
	assert.equal(await fs.readFile(legacyPath, 'utf8'), original, '旧文件逐字节保留');

	const prev = { items: [
		{ id: 'Q-101', kind: 'binding', subject: '同名控件', ref: 'B-1', status: 'answered', answer: '甲' },
		{ id: 'Q-102', kind: 'binding', subject: '同名控件', ref: 'B-2', status: 'answered', answer: '乙' }
	] };
	assert.deepEqual(merge(prev, [{ ...prev.items[0], answer: '' }]).map((item) => item.answer), ['甲', '乙']);
	console.log('历史问题只读归属、模块隔离、明确答复、冲突留存及重复构建通过');
} finally {
	await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
}
