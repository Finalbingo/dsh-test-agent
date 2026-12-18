import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../index.js';
import {
	assessToolConfirmation,
	parseCopilotActions,
	saveCopilotSnapshot,
	popLatestCopilotSnapshot,
	loadModuleChat,
	saveModuleChat
} from '../copilot-tools.js';

// 1. L0 / L1 / L2 三级安全门禁验证
assert.equal(assessToolConfirmation('workbench.inspect', {}), null, 'L0 只读查询应直接放行');
assert.equal(assessToolConfirmation('artifact.patch', { kind: 'cases', op: 'update', items: [{ id: 'C-1' }, { id: 'C-2' }, { id: 'C-3' }] }, { explicitTargets: true }), null, 'L1 <=3 条修改应直接放行');
const batchPatchGate = assessToolConfirmation('artifact.patch', { kind: 'cases', op: 'update', items: [{ id: 'C-1' }, { id: 'C-2' }, { id: 'C-3' }, { id: 'C-4' }] });
assert.equal(batchPatchGate?.level, 'L2', '>3 条批量修改必须触发 L2 确认');

const autopilotGate = assessToolConfirmation('pipeline.autopilot', { coverage_mode: 'exhaustive', include_review: false });
assert.equal(autopilotGate?.level, 'L2', '端到端 autopilot 必须触发 L2 执行计划确认');

const overwriteGate = assessToolConfirmation('pipeline.generate', { kind: 'cases', replace: true }, { counts: { cases: 50 } });
assert.equal(overwriteGate?.level, 'L2', '覆盖重跑已有用例必须触发 L2 确认');
assert.equal(assessToolConfirmation('pipeline.generate', { kind: 'cases', replace: true, point_ids: ['T-1'] }, { counts: { cases: 50 } })?.level, 'L2', '指定测试点的覆盖重跑仍须确认');

const bigReviewGate = assessToolConfirmation('pipeline.review', { stage: 'cases' }, { counts: { cases: 120 } });
assert.equal(bigReviewGate?.level, 'L2', '>60 条大批量独立审查必须触发 L2 确认');
assert.equal(assessToolConfirmation('pipeline.review', { stage: 'cases', case_ids: ['C-1', 'C-2'] }, { counts: { cases: 120 } }), null, '小批量指定用例审查应放行');

const patch = { tool: 'artifact.patch', args: { kind: 'cases', op: 'update', items: [{ id: 'C-1', patch: { title: '新标题' } }] } };
const instruction = JSON.stringify(patch);
assert.deepEqual(parseCopilotActions(instruction), [patch]);
assert.deepEqual(parseCopilotActions(JSON.stringify(patch, null, 2)), [patch]);
assert.equal(parseCopilotActions(`${instruction}\n{"gate":{"question":"是否继续？"}}`).length, 2);
assert.deepEqual(parseCopilotActions(`格式举例：${instruction}`), []);
assert.deepEqual(parseCopilotActions(`\`\`\`json\n${instruction}\n\`\`\``), []);
assert.deepEqual(parseCopilotActions(`${instruction}\n这只是示例。`), []);
assert.throws(() => parseCopilotActions(`${instruction}\n{"tool":"unknown"}`), /未知工具/);
assert.throws(() => parseCopilotActions('{"tool":"artifact.patch","args":{"kind":"cases","items":[null]}}'), /参数不合法/);
assert.throws(() => parseCopilotActions('{"tool":"artifact.patch","args":{"kind":"cases","items":[{"id":"C-1","patch":{"review_status":"approved"}}]}}'), /参数不合法/);
assert.match(assessToolConfirmation(patch.tool, patch.args).summary, /C-1/, '未明确授权的目标须在确认卡中列出');
assert.ok(assessToolConfirmation(patch.tool, patch.args, { explicitTargets: true, touchesApproved: true }), '改动已审批资产时必须确认');
assert.ok(assessToolConfirmation(patch.tool, { ...patch.args, op: 'delete' }, { explicitTargets: true }), '单条删除也必须确认');
assert.ok(assessToolConfirmation('artifact.batch_status', { kind: 'cases', action: 'approve' }), '审批必须确认');

// 2. 模块级快照保存、LIFO 撤销与上限裁剪
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-copilot-'));
try {
	for (let i = 1; i <= 7; i += 1) {
		await saveCopilotSnapshot(tmpRoot, 'P-1', 'M-A', {
			label: `修改 #${i}`,
			kinds: ['cases'],
			files: { cases: { items: [{ case_id: `C-${i}` }] } }
		});
		await new Promise((r) => setTimeout(r, 5));
	}
	await saveCopilotSnapshot(tmpRoot, 'P-1', 'M-B', {
		label: '模块 B 修改',
		kinds: ['points'],
		files: { points: { items: [{ point_id: 'T-9' }] } }
	});

	const snapA1 = await popLatestCopilotSnapshot(tmpRoot, 'P-1', 'M-A');
	assert.equal(snapA1?.label, '修改 #7', '应按 LIFO 弹出最近一次快照');
	assert.equal(snapA1?.files?.cases?.items?.[0]?.case_id, 'C-7');

	let countA = 1;
	while (await popLatestCopilotSnapshot(tmpRoot, 'P-1', 'M-A')) countA += 1;
	assert.equal(countA, 5, '每模块最多保留最近 5 份快照');

	const snapB = await popLatestCopilotSnapshot(tmpRoot, 'P-1', 'M-B');
	assert.equal(snapB?.label, '模块 B 修改', '模块 A 撤销不影响模块 B 快照');

	// 3. 模块级对话历史严格隔离
	await saveModuleChat(tmpRoot, 'P-1', 'M-A', [{ id: '1', role: 'user', text: '模块A问题' }]);
	await saveModuleChat(tmpRoot, 'P-1', 'M-B', [{ id: '2', role: 'user', text: '模块B问题' }]);
	const histA = await loadModuleChat(tmpRoot, 'P-1', 'M-A');
	const histB = await loadModuleChat(tmpRoot, 'P-1', 'M-B');
	const histNew = await loadModuleChat(tmpRoot, 'P-1', 'M-NEW');
	assert.equal(histA.messages[0].text, '模块A问题');
	assert.equal(histB.messages[0].text, '模块B问题');
	assert.equal(histNew.messages.length, 0, '新模块应为空对话历史');

	console.log('COPILOT_TOOLS_TESTS_PASS');
} finally {
	await fs.rm(tmpRoot, { recursive: true, force: true });
}

const chatRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cts-copilot-sse-'));
try {
	const pid = 'P-COPILOT';
	const mid = 'M-1';
	const projDir = path.join(chatRoot, 'projects', pid);
	const modDir = path.join(chatRoot, 'artifacts', pid, mid);
	const caseFile = path.join(modDir, 'cases.json');
	await fs.mkdir(projDir, { recursive: true });
	await fs.mkdir(modDir, { recursive: true });
	await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify({ id: pid, modules: [{ id: mid }] }));
	await fs.writeFile(caseFile, JSON.stringify({ version: 1, items: [{ case_id: 'C-1', title: '原始标题', review_status: 'draft' }] }));
	const routes = new Map();
	let replies = [];
	let requested = [];
	const llm = {
		listProviders: () => [{ id: 'mock' }],
		listModels: async () => [{ id: 'mock' }],
		resolveModelInfo: async () => ({ id: 'mock' }),
		async *stream(options) {
			requested.push(JSON.stringify(options.messages));
			for (const text of replies.shift() || ['已完成。']) yield { type: 'text-delta', text };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	const config = { dataDir: chatRoot, legacyRoot: false, provider: 'mock', model: 'mock' };
	apply({
		config, get: (name) => name === 'llm' ? llm : null, effect: (fn) => fn(),
		connection: { requestRejection: () => undefined },
		tools: { register: () => () => {} },
		webServer: { register: ({ path, handler }) => routes.set(path, handler) }
	}, config);
	const send = (route, body, onEvent = () => {}) => new Promise((resolve, reject) => {
		const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', url: route, headers: {} });
		let output = '';
		routes.get(route)(req, {
			statusCode: 200, setHeader() {}, writeHead() {}, once() {}, on() {},
			write(chunk) { output += chunk; onEvent(String(chunk)); return true; },
			end(chunk) { if (chunk) output += chunk; resolve(output); }
		}).catch(reject);
	});
	const chat = async (message, chunks, choice = '取消') => {
		replies = chunks;
		requested = [];
		let gateReply;
		const events = await send('/cts/api/chat', { project: pid, module: mid, message }, (chunk) => {
			if (!chunk.startsWith('event: gate.request\n')) return;
			const gate = JSON.parse(chunk.split('\n')[1].slice(6));
			gateReply = send('/cts/api', { action: 'gate.answer', project: pid, module: mid, gate_id: gate.gateId, answer: choice });
		});
		if (gateReply) assert.equal(JSON.parse(await gateReply).ok, true);
		assert.doesNotMatch(events, /event: error/, events);
		return events;
	};
	const getCase = async () => JSON.parse(await fs.readFile(caseFile, 'utf8')).items[0];
	const example = await chat('要怎么修改？', [['可以参考下面的示例。', instruction]]);
	assert.equal((example.match(/event: text\.delta/g) || []).length, 2);
	assert.doesNotMatch(example, /event: state\.changed|event: gate\.request/);
	assert.equal((await getCase()).title, '原始标题');

	const corrected = await chat('修改 C-1', [['{"tool":"invalid"}'], [instruction], ['修改完成。']]);
	assert.ok(requested.some((entry) => entry.includes('未知工具')));
	assert.match(corrected, /event: state\.changed/);
	assert.equal((await getCase()).title, '新标题');

	const remove = JSON.stringify({ ...patch, args: { kind: 'cases', op: 'delete', items: [{ id: 'C-1' }] } });
	const denied = await chat('删除 C-1', [[remove]], '未经识别的确认内容');
	assert.match(denied, /event: gate\.request/);
	assert.ok(await getCase());
	const approved = await chat('删除 C-1', [[remove]], '确认应用');
	assert.match(approved, /event: state\.changed/);
	assert.equal(await getCase(), undefined);
	console.log('COPILOT_SSE_TESTS_PASS');
} finally {
	await fs.rm(chatRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
}
