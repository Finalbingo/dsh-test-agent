import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enqueueJob, getJob, listJobs, pauseJob, steerJob, resumeJob } from '../job-runner.js';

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

	console.log('test-job-runner ok');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
