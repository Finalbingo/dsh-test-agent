import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enqueueJob, getJob, listJobs, pauseJob, cancelJob, steerJob, resumeJob, recoverJobs } from '../job-runner.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-job-runner-'));

try {
	let ranBatches = 0;
	let sawSteer = false;

	const job = enqueueJob(tmp, 'P-JOB', { module: 'M-1', kind: 'cases' }, async (j, ctrl) => {
		for (let i = 0; i < 3; i += 1) {
			if (ctrl.isPaused()) return { pausedAt: i };
			ranBatches += 1;
			if (i === 0) {
				steerJob(tmp, 'P-JOB', j.job_id, '只保留严格匹配原文的预期');
				pauseJob(tmp, 'P-JOB', j.job_id);
			}
			const notes = ctrl.getSteeringNotes();
			if (notes.some((n) => n.text.includes('严格匹配原文'))) sawSteer = true;
			ctrl.updateProgress(`批次 ${i + 1}/3`);
		}
		return { done: true };
	});

	await new Promise((r) => setTimeout(r, 80));
	const paused = getJob(tmp, 'P-JOB', job.job_id);
	assert.equal(paused.status, 'paused', '收到暂停后应在当前批次结束后安全停在 paused');
	assert.equal(ranBatches, 1);
	assert.equal(sawSteer, true, '应读取到中途插话纠偏指令');

	resumeJob(tmp, 'P-JOB', job.job_id, async () => ({ resumed: true }));
	await new Promise((r) => setTimeout(r, 80));
	const done = getJob(tmp, 'P-JOB', job.job_id);
	assert.equal(done.status, 'completed');
	assert.equal(listJobs(tmp, 'P-JOB').length, 1);

	// 验证同项目 FIFO 串行排队与 cancelJob
	const order = [];
	const j1 = enqueueJob(tmp, 'P-FIFO', { module: 'M-1', kind: 'cases' }, async () => {
		order.push('j1-start');
		await new Promise((r) => setTimeout(r, 40));
		order.push('j1-end');
		return { ok: 1 };
	});
	const j2 = enqueueJob(tmp, 'P-FIFO', { module: 'M-1', kind: 'cases' }, async () => {
		order.push('j2-start');
		return { ok: 2 };
	});
	const j3 = enqueueJob(tmp, 'P-FIFO', { module: 'M-1', kind: 'cases' }, async () => {
		order.push('j3-start');
		return { ok: 3 };
	});
	cancelJob(tmp, 'P-FIFO', j3.job_id);
	assert.equal(getJob(tmp, 'P-FIFO', j3.job_id).status, 'cancelled');
	await new Promise((r) => setTimeout(r, 120));
	assert.deepEqual(order, ['j1-start', 'j1-end', 'j2-start'], '同项目应严格 FIFO 排队且已取消任务不执行');
	assert.equal(getJob(tmp, 'P-FIFO', j1.job_id).status, 'completed');
	assert.equal(getJob(tmp, 'P-FIFO', j2.job_id).status, 'completed');

	const orphan = enqueueJob(tmp, 'P-RESTORE', { params: { replace: true } });
	const queued = enqueueJob(tmp, 'P-RESTORE', {});
	const pausedOnExit = enqueueJob(tmp, 'P-RESTORE', {});
	const cancelledOnExit = enqueueJob(tmp, 'P-RESTORE', {});
	const file = path.join(tmp, 'jobs', 'P-RESTORE.json');
	const persisted = JSON.parse(fs.readFileSync(file));
	Object.assign(persisted.items[0], { status: 'running', progress: { produced: 4 } });
	persisted.items[2].status = 'pausing';
	persisted.items[3].status = 'cancelling';
	fs.writeFileSync(file, JSON.stringify(persisted));
	const recovered = [];
	const executor = async (job) => {
		recovered.push([job.job_id, Boolean(job.resume_pending), job.progress?.produced]);
	};
	recoverJobs(tmp, executor, (_, error) => { throw error; });
	recoverJobs(tmp, executor, (_, error) => { throw error; });
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(recovered, [[orphan.job_id, true, 4], [queued.job_id, false, undefined]]);
	assert.equal(getJob(tmp, 'P-RESTORE', pausedOnExit.job_id).status, 'paused');
	assert.equal(getJob(tmp, 'P-RESTORE', cancelledOnExit.job_id).status, 'cancelled');

	console.log('test-job-runner ok');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
