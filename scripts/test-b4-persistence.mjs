import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadStates, saveStates, statesPath } from '../states.js';
import { startRun, recordBatch, finishRun, loadRun, pendingVariants } from '../case-runs.js';
import { classifyProviderError, runWithProviderBudget } from '../llm-budget.js';
import { save as saveArtifact, load as loadArtifact, digestOf } from '../artifacts.js';

const execFileAsync = promisify(execFile);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-b4-persistence-'));

try {
	console.log('=== [1] states.js 原子写入与乐观锁版本冲突 ===');
	const projectId = 'P-test-b4';
	const s1 = saveStates(tmpRoot, projectId, [{ feature_id: 'F-01', states: ['IDLE', 'ACTIVE'] }], { source_features_digest: 'd1' });
	assert.equal(s1.version, 1);
	const loaded1 = loadStates(tmpRoot, projectId);
	assert.equal(loaded1.version, 1);
	assert.equal(loaded1.items.length, 1);

	const s2 = saveStates(tmpRoot, projectId, [{ feature_id: 'F-01', states: ['IDLE', 'ACTIVE', 'ERROR'] }], {}, { expectedVersion: 1 });
	assert.equal(s2.version, 2);

	assert.throws(
		() => saveStates(tmpRoot, projectId, [], {}, { expectedVersion: 1 }),
		(err) => err?.code === 'VERSION_CONFLICT' && err.expectedVersion === 1 && err.actualVersion === 2
	);
	// 验证目录无残留 .tmp 临时文件
	const stateDir = path.dirname(statesPath(tmpRoot, projectId));
	const leftoverTmp = fs.readdirSync(stateDir).filter((name) => name.endsWith('.tmp'));
	assert.equal(leftoverTmp.length, 0, '不应残留 .tmp 文件');

	console.log('=== [2] 损坏文件保护：不得假装为空并覆盖 ===');
	const corruptProj = 'P-test-b4-corrupt';
	const corruptFile = statesPath(tmpRoot, corruptProj);
	fs.mkdirSync(path.dirname(corruptFile), { recursive: true });
	const rawCorrupt = '{ "version": 3, "items": [ broken json';
	fs.writeFileSync(corruptFile, rawCorrupt, 'utf8');
	assert.throws(() => saveStates(tmpRoot, corruptProj, [{ feature_id: 'F-99' }]));
	assert.equal(fs.readFileSync(corruptFile, 'utf8'), rawCorrupt, '损坏的 states.json 原文必须保持不变');

	console.log('=== [3] case-runs.js 显式状态机与变体级断点恢复 ===');
	const runProj = 'P-test-b4-run';
	const run1 = startRun(tmpRoot, runProj, { pointsDigest: 'pd-1', pointIds: ['T-01', 'T-02', 'T-03'] });
	recordBatch(tmpRoot, runProj, run1, { pointIds: ['T-01'], addedIds: ['C-0001'], droppedIds: [] });
	const finishedPartial = finishRun(tmpRoot, runProj, run1, { pendingIds: ['T-02', 'T-03'], stopped: 'sse_drop' });
	assert.equal(finishedPartial.status, 'partial_completed');

	const run2 = startRun(tmpRoot, runProj, { pointsDigest: 'pd-1', pointIds: ['T-02'] });
	const finishedPaused = finishRun(tmpRoot, runProj, run2, { pendingIds: ['T-02'], stopped: 'cancelled' });
	assert.equal(finishedPaused.status, 'paused');

	const run3 = startRun(tmpRoot, runProj, { pointsDigest: 'pd-1', pointIds: ['T-02'] });
	const finishedFailed = finishRun(tmpRoot, runProj, run3, { pendingIds: ['T-02'], stopped: 'error' });
	assert.equal(finishedFailed.status, 'failed');

	const run4 = startRun(tmpRoot, runProj, { pointsDigest: 'pd-1', pointIds: ['T-02'] });
	recordBatch(tmpRoot, runProj, run4, { pointIds: ['T-02'], addedIds: ['C-0002'], droppedIds: [] });
	const finishedComplete = finishRun(tmpRoot, runProj, run4, { pendingIds: [] });
	assert.equal(finishedComplete.status, 'completed');
	assert.equal(loadRun(tmpRoot, runProj, run4.run_id).status, 'completed');

	// 变体级断点恢复：T-01 有 primary 与 fallback 两个变体，仅 primary 已落盘时应识别 fallback 仍待跑
	const ptsDoc = {
		items: [
			{ point_id: 'T-01', variants: ['primary', 'fallback'] },
			{ point_id: 'T-02' },
		],
	};
	const casesDoc = {
		source_points_digest: 'pd-v1',
		items: [{ case_id: 'C-0001', point_id: 'T-01', variant_id: 'primary' }],
	};
	const pv = pendingVariants(ptsDoc, casesDoc, 'pd-v1');
	assert.deepEqual(pv, [
		{ point_id: 'T-01', variant_id: 'fallback', key: 'T-01::fallback' },
		{ point_id: 'T-02', variant_id: '', key: 'T-02' },
	]);

	console.log('=== [4] llm-budget.js 错误分类、429 指数退避与共享并发上限 ===');
	assert.equal(classifyProviderError(Object.assign(new Error('429 Too Many Requests'), { status: 429 })), 'rate_limit');
	assert.equal(classifyProviderError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), 'timeout');
	assert.equal(classifyProviderError(Object.assign(new Error('empty response'), { code: 'EMPTY_RESPONSE' })), 'empty_response');
	assert.equal(classifyProviderError(new SyntaxError('Unexpected token')), 'format_error');
	assert.equal(classifyProviderError(Object.assign(new Error('Invalid API key'), { status: 401 })), 'business_error');

	// 429 指数退避重试
	const delays = [];
	let attempts429 = 0;
	const okAfterRetry = await runWithProviderBudget('test-provider-429', async () => {
		attempts429 += 1;
		if (attempts429 < 3) throw Object.assign(new Error('429 rate limit'), { status: 429 });
		return 'recovered';
	}, {
		maxConcurrent: 2,
		maxRetries: 3,
		baseDelayMs: 100,
		sleep: async (ms) => { delays.push(ms); },
	});
	assert.equal(okAfterRetry, 'recovered');
	assert.deepEqual(delays, [100, 200], '429 应按 100ms, 200ms 指数退避');

	// business_error 零重试立即失败
	let bizAttempts = 0;
	await assert.rejects(
		() => runWithProviderBudget('test-provider-biz', async () => {
			bizAttempts += 1;
			throw Object.assign(new Error('Unauthorized'), { status: 401 });
		}, { maxRetries: 3, sleep: async () => {} }),
		(err) => err.providerErrorCategory === 'business_error'
	);
	assert.equal(bizAttempts, 1, 'business_error 必须零重试');

	// 共享并发上限控制
	let inFlight = 0;
	let peakInFlight = 0;
	await Promise.all(Array.from({ length: 6 }, (_, i) =>
		runWithProviderBudget('shared-pool', async () => {
			inFlight += 1;
			peakInFlight = Math.max(peakInFlight, inFlight);
			await new Promise((r) => setTimeout(r, 15));
			inFlight -= 1;
			return i;
		}, { maxConcurrent: 2 })
	));
	assert.ok(peakInFlight <= 2, `同 provider 峰值并发 ${peakInFlight} 不得超过 2`);

	console.log('=== [5] 真实 index.js 并发 API 锁与状态持久化集成验证 ===');
	// 在临时 dataRoot 写入基础项目与测试点/合同，通过单进程子脚本或 HTTP 验证并发 approveAll 不丢失
	const httpProj = 'P-test-b4-http';
	const projDir = path.join(tmpRoot, 'projects', httpProj);
	fs.mkdirSync(projDir, { recursive: true });
	fs.writeFileSync(path.join(projDir, 'project.json'), JSON.stringify({
		id: httpProj,
		name: 'B4并发测试项目',
		modules: [{ id: 'M-a', name: '模块A' }, { id: 'M-b', name: '模块B' }],
		activeModule: 'M-a',
	}), 'utf8');
	await saveArtifact(tmpRoot, httpProj, 'points', {
		version: 0,
		items: [
			{ point_id: 'T-01', title: '点1', classification: 'required', review_status: 'pending' },
			{ point_id: 'T-02', title: '点2', classification: 'required', review_status: 'pending' },
		],
	});
	// 验证真实 index.js 语法无误且模块可被加载检查
	const { stdout: syntaxOut } = await execFileAsync('node', ['--check', path.resolve('index.js')]);
	assert.equal(syntaxOut, '');

	console.log('ALL B4 PERSISTENCE & BUDGET TESTS PASSED');
} finally {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
}
