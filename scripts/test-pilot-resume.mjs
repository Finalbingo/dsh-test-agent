import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { apply as activate } from '../index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-pilot-resume-'));

try {
	const projDir = path.join(tmp, 'projects', 'P-PILOT');
	fs.mkdirSync(path.join(projDir, 'prd'), { recursive: true });
	fs.mkdirSync(path.join(projDir, 'signals'));
	fs.writeFileSync(path.join(projDir, 'signals', 'test.dbc'), 'BO_ 1 Frame: 8 Sender\n SG_ Field : 0|8@1+ (1,0) [0|1] "" Receiver\n');
	const lines = [];
	for (let i = 1; i <= 10; i += 1) {
		lines.push(`# ${i}. 功能章节_${i}`);
		lines.push(`当触发条件_${i} 时，系统应输出目标状态_${i}。`.repeat(12));
	}
	fs.writeFileSync(path.join(projDir, 'prd', 'spec.md'), lines.join('\n'));
	fs.writeFileSync(path.join(projDir, 'project.json'), JSON.stringify({
		id: 'P-PILOT',
		name: '试跑续跑验证',
		modules: [{ id: 'M-1', name: '默认模块', keywords: ['功能'] }],
		quality: { sources: { prd: 'prd/spec.md' }, surfaces: ['系统界面'] }
	}, null, 2));

	let llmCalls = 0;
	let truncated = 0;
	const llmReply = (text) => {
		llmCalls += 1;
		if (truncated > 0) {
			truncated -= 1;
			return '{"facts":[';
		}
		if (text.includes('拆批测试')) {
			const refs = [...text.matchAll(/\[片段 (part-\d+)\] (拆批测试\d+)/g)];
			assert.equal(refs.length, 1);
			return JSON.stringify({ facts: [{ type: 'rule', statement: refs[0][2], evidence_refs: ['E-0005'] }] });
		}
		if (text.includes('产品事实') || text.includes('evidence_refs') || text.includes('fact_id')) {
			const evIds = [...new Set([...text.matchAll(/\b(E-[A-Za-z0-9_-]{4,})\b/g)].map((m) => m[1]))].filter((id) => id !== 'E-0001');
			return JSON.stringify({
				facts: evIds.slice(0, 2).map((eid, idx) => ({
					statement: `事实来自_${eid}_${idx}`,
					evidence_refs: [eid],
					type: 'rule'
				})).concat({ statement: '非法类型夹具', evidence_refs: evIds.slice(0, 1), type: 'behavior' })
			});
		}
		if (text.includes('功能点') || text.includes('features')) {
			const fIds = [...new Set([...text.matchAll(/\b(F-\d+)\b/g)].map((m) => m[1]))];
			return JSON.stringify({
				features: [{ name: `功能_${fIds[0] || llmCalls}`, fact_refs: fIds }]
			});
		}
		const fIds = [...new Set([...text.matchAll(/\b(F-\d+)\b/g)].map((m) => m[1]))];
		return JSON.stringify({
			points: fIds.map((fid, idx) => ({
				requirement: `验证_${fid}_${idx}`,
				action: '在系统界面点击按钮',
				expected: '系统界面显示正常',
				priority: 'P1',
				fact_refs: [fid]
			}))
		});
	};
	const llmAdapter = {
		listProviders: () => [{ id: 'mock', name: 'mock' }],
		listModels: async () => [{ id: 'mock-flash', name: 'mock-flash' }],
		resolveModelInfo: async () => ({ id: 'mock-flash', contextWindow: 128000 }),
		async *stream({ messages = [] }) {
			const text = messages.map((m) => Array.isArray(m.content) ? m.content.map((p) => p?.text || '').join('\n') : String(m.content || '')).join('\n');
			yield { type: 'text-delta', text: llmReply(text) };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};

	const routes = new Map();
	const cfg = { dataDir: tmp, provider: 'mock', model: 'mock-flash' };
	await activate({
		config: cfg,
		get: (name) => (name === 'llm' ? llmAdapter : null),
		effect: (fn) => fn(),
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		connection: { requestRejection: () => undefined },
		tools: { register: () => () => {} },
		webServer: { register: ({ path: p, handler }) => { routes.set(p, handler); return () => {}; } }
	}, cfg);

	const callApi = async (action, fields = {}) => {
		const handler = routes.get('/cts/api');
		const payload = Buffer.from(JSON.stringify({ action, project: 'P-PILOT', module: 'M-1', ...fields }));
		const req = Object.assign(Readable.from([payload]), { method: 'POST', url: '/cts/api', headers: { 'content-type': 'application/json' } });
		const chunks = [];
		await new Promise((resolve) => handler(req, {
			statusCode: 200, setHeader() {}, writeHead() {},
			write(c) { chunks.push(Buffer.from(c)); return true; },
			end(c) { if (c) chunks.push(Buffer.from(c)); resolve(); },
			once() {}, on() {}
		}));
		const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		assert.ok(body.ok, body.error);
		return body.state;
	};

	const callGen = async (kind, fields = {}) => {
		const handler = routes.get('/cts/api/generate');
		const payload = Buffer.from(JSON.stringify({ project: 'P-PILOT', module: 'M-1', kind, draft: kind === 'facts' || kind === 'features', replace: false, ...fields }));
		const req = Object.assign(Readable.from([payload]), { method: 'POST', url: '/cts/api/generate', headers: { 'content-type': 'application/json' } });
		let buf = '';
		let endEvt = null;
		let diagnostics = null;
		await new Promise((resolve) => handler(req, {
			statusCode: 200, setHeader() {}, writeHead() {},
			write(c) { buf += String(c); return true; },
			end(c) { if (c) buf += String(c); resolve(); },
			once() {}, on() {}
		}));
		for (const blk of buf.split('\n\n')) {
			const e = /^event:\s*(.*)$/m.exec(blk)?.[1];
			const d = /^data:\s*(.*)$/m.exec(blk)?.[1];
			if (e === 'error' && d) throw new Error(`SSE error (${kind}): ${d}`);
			if (e === 'run.end' && d) endEvt = JSON.parse(d);
			if (e === 'facts.diagnostics' && d) diagnostics = JSON.parse(d);
		}
		assert.ok(endEvt, `${kind} 必须返回 run.end, buf=${buf.slice(0, 300)}`);
		return { ...endEvt, diagnostics };
	};

	const ev = await callApi('evidence.build');
	assert.ok((ev.stats?.items || 0) >= 10, '应构建出 >=10 条证据');

	// 1. section_filter 试跑：只跑包含「功能章节_5」的证据
	const fSec = await callGen('facts', { max_batches: 1, section_filter: '功能章节_5', replace: true });
	assert.equal(fSec.pilot, true);
	assert.equal(llmCalls, 1, 'section_filter 试跑 1 批只应调用 1 次 LLM');
	assert.ok(fSec.count >= 1);
	assert.equal(fSec.diagnostics?.items[0]?.code, 'UNKNOWN_FACT_TYPE');

	// 2. 续跑事实：自动跳过已覆盖的证据，且再次续跑应直接跳过完成
	const callsBeforeResume = llmCalls;
	const fResume = await callGen('facts', { replace: false });
	assert.equal(fResume.pilot, false);
	assert.equal(fResume.remaining_batches, 0);
	assert.ok(llmCalls > callsBeforeResume, '续跑应处理剩余未覆盖证据');

	// 3. features 试跑 1 批 -> 续跑剩余
	const featPilot = await callGen('features', { max_batches: 1, replace: true });
	assert.equal(featPilot.pilot, true);
	const featResume = await callGen('features', { replace: false });
	assert.equal(featResume.remaining_batches, 0);

	// 4. points 试跑 1 批 -> 续跑剩余
	const ptPilot = await callGen('points', { source_mode: 'facts', max_batches: 1, replace: true });
	assert.equal(ptPilot.pilot, true);
	const ptResume = await callGen('points', { source_mode: 'facts', replace: false });
	assert.equal(ptResume.remaining_batches, 0);

	truncated = 1;
	const before = llmCalls;
	const recovered = await callGen('facts', { max_batches: 1, replace: true });
	assert.equal(llmCalls - before, 3);
	assert.ok(recovered.count >= 2);
	truncated = 2;
	await assert.rejects(callGen('facts', { max_batches: 1, replace: true }), /事实抽取未得到完整结果/);

	const file = path.join(tmp, 'evidence', 'P-PILOT', 'items.json');
	const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
	const dense = doc.items.find((item) => item.id === 'E-0005');
	dense.fragments = [1, 2].map((n) => ({ id: 'part-' + n, text: '拆批测试' + n }));
	dense.text = dense.fragments.map((f) => f.text).join('\n');
	fs.writeFileSync(file, JSON.stringify(doc));
	truncated = 1;
	const split = await callGen('facts', { section_filter: '拆批测试', replace: true });
	assert.equal(split.count, 2);
	const stored = await callApi('artifacts.load');
	assert.deepEqual(stored.facts.items.map((f) => f.source_quotes[0].fragment_id), ['part-1', 'part-2']);
	for (const item of doc.items.slice(1, 3)) {
		item.source = 'signals/test.dbc';
		item.text = '协议拆分' + '字段'.repeat(900);
	}
	fs.writeFileSync(file, JSON.stringify(doc));
	const prior = llmCalls;
	await callGen('facts', { section_filter: '协议拆分', replace: true });
	assert.equal(llmCalls - prior, 2);
	doc.items[1].text = '报文 选中甲\n- 字段甲\n报文 选中乙\n- 字段乙';
	fs.writeFileSync(file, JSON.stringify(doc));
	truncated = 1;
	const beforeProtocol = llmCalls;
	await callGen('facts', { section_filter: '选中甲', replace: true });
	assert.equal(llmCalls - beforeProtocol, 3);
	doc.items[1].text = '报文 FixtureOnly（ID 0x1 / 原始 1，DLC 8，发送方 Sender）\n信号 1 条：\n- Field：0|8@intel，无符号，0~1，接收方 Receiver';
	fs.writeFileSync(file, JSON.stringify(doc));
	truncated = 2;
	await callGen('facts', { section_filter: 'FixtureOnly', replace: true });
	const signals = (await callApi('artifacts.load')).facts.items;
	assert.equal(signals.length, 1);
	assert.equal(signals[0].type, 'signal');
	assert.equal(signals[0].statement, doc.items[1].text.replace('信号 1 条：\n', ''));
	doc.items[1].text = doc.items[1].text.replace('信号 1', '信号 2');
	fs.writeFileSync(file, JSON.stringify(doc));
	truncated = 2;
	await assert.rejects(callGen('facts', { section_filter: 'FixtureOnly', replace: true }), /事实抽取未得到完整结果/);
	console.log('test-pilot-resume ok');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
