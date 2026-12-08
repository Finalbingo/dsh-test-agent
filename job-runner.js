import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * 轻量持久化后台任务队列：支持排队、暂停、断点续跑与生成中途插话纠偏（steer）。
 * 状态保存在 <dataRoot>/jobs/<projectId>.json，零外部依赖。
 */

const activeExecutors = new Map(); // jobId -> { pauseRequested: boolean, cancelRequested: boolean }
const projectQueues = new Map(); // projectId -> { running: boolean, queue: Array<{ jobId: string, executor: Function }> }

const queueKey = (dataRoot, projectId) => path.resolve(dataRoot, 'jobs', projectId);
const jobsFile = (dataRoot, projectId) => path.join(dataRoot, 'jobs', `${projectId}.json`);

function readJobs(dataRoot, projectId) {
	try {
		return JSON.parse(fs.readFileSync(jobsFile(dataRoot, projectId), 'utf8'));
	} catch (error) {
		if (error.code === 'ENOENT') return { projectId, items: [] };
		throw error;
	}
}

function writeJobs(dataRoot, projectId, doc) {
	const file = jobsFile(dataRoot, projectId);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, file);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

function updateJob(dataRoot, projectId, jobId, patch) {
	const doc = readJobs(dataRoot, projectId);
	const idx = doc.items.findIndex((j) => j.job_id === jobId);
	if (idx < 0) return null;
	doc.items[idx] = { ...doc.items[idx], ...patch, updated_at: new Date().toISOString() };
	writeJobs(dataRoot, projectId, doc);
	return doc.items[idx];
}

export function listJobs(dataRoot, projectId) {
	return readJobs(dataRoot, projectId).items;
}

export function getJob(dataRoot, projectId, jobId) {
	return readJobs(dataRoot, projectId).items.find((j) => j.job_id === jobId) || null;
}

export function isJobPauseRequested(jobId) {
	return Boolean(activeExecutors.get(jobId)?.pauseRequested);
}

export function getJobSteeringNotes(dataRoot, projectId, jobId) {
	const job = getJob(dataRoot, projectId, jobId);
	return job?.steering_notes || [];
}

export function pauseJob(dataRoot, projectId, jobId) {
	const job = getJob(dataRoot, projectId, jobId);
	if (!job) throw new Error(`任务不存在：${jobId}`);
	const state = activeExecutors.get(jobId);
	if (state) state.pauseRequested = true;
	return updateJob(dataRoot, projectId, jobId, {
		status: job.status === 'running' ? 'pausing' : 'paused',
		pause_requested: true
	});
}

export function cancelJob(dataRoot, projectId, jobId) {
	const job = getJob(dataRoot, projectId, jobId);
	if (!job) throw new Error(`任务不存在：${jobId}`);
	const pq = projectQueues.get(queueKey(dataRoot, projectId));
	if (pq) pq.queue = pq.queue.filter((item) => item.jobId !== jobId);
	const state = activeExecutors.get(jobId);
	if (state) {
		state.cancelRequested = true;
		state.pauseRequested = true;
		return updateJob(dataRoot, projectId, jobId, { status: 'cancelling', pause_requested: true });
	}
	return updateJob(dataRoot, projectId, jobId, { status: 'cancelled', pause_requested: false, finished_at: new Date().toISOString() });
}

export function steerJob(dataRoot, projectId, jobId, note) {
	const clean = String(note || '').trim();
	if (!clean) throw new Error('纠偏指令不能为空');
	const job = getJob(dataRoot, projectId, jobId);
	if (!job) throw new Error(`任务不存在：${jobId}`);
	const notes = [...(job.steering_notes || []), { text: clean, at: new Date().toISOString() }];
	return updateJob(dataRoot, projectId, jobId, { steering_notes: notes });
}

async function runJobLoop(dataRoot, projectId, jobId, executor) {
	const ctrl = { pauseRequested: false, cancelRequested: false };
	activeExecutors.set(jobId, ctrl);
	updateJob(dataRoot, projectId, jobId, { status: 'running', pause_requested: false, started_at: new Date().toISOString(), error: null, finished_at: null });
	try {
		const current = getJob(dataRoot, projectId, jobId);
		const result = await executor(current, {
			isPaused: () => ctrl.pauseRequested,
			isCancelled: () => ctrl.cancelRequested,
			updateProgress: (progress) => updateJob(dataRoot, projectId, jobId, { progress }),
			getSteeringNotes: () => getJobSteeringNotes(dataRoot, projectId, jobId)
		});
		if (ctrl.cancelRequested) {
			return updateJob(dataRoot, projectId, jobId, { status: 'cancelled', finished_at: new Date().toISOString(), result: result || null });
		}
		if (ctrl.pauseRequested) {
			return updateJob(dataRoot, projectId, jobId, { status: 'paused', result: result || null });
		}
		return updateJob(dataRoot, projectId, jobId, { status: 'completed', finished_at: new Date().toISOString(), result: result || null });
	} catch (error) {
		return updateJob(dataRoot, projectId, jobId, {
			status: ctrl.cancelRequested ? 'cancelled' : ctrl.pauseRequested ? 'paused' : 'failed',
			error: error instanceof Error ? error.message : String(error),
			finished_at: new Date().toISOString()
		});
	} finally {
		activeExecutors.delete(jobId);
	}
}

function scheduleProjectQueue(dataRoot, projectId, jobId, executor) {
	let pq = projectQueues.get(queueKey(dataRoot, projectId));
	if (!pq) {
		pq = { running: false, queue: [] };
		projectQueues.set(queueKey(dataRoot, projectId), pq);
	}
	if (pq.queue.some((entry) => entry.jobId === jobId)) return;
	pq.queue.push({ jobId, executor });
	if (pq.running) return;
	pq.running = true;
	queueMicrotask(async () => {
		try {
			while (pq.queue.length > 0) {
				const next = pq.queue.shift();
				const cur = getJob(dataRoot, projectId, next.jobId);
				if (cur?.status !== 'queued') continue;
				await runJobLoop(dataRoot, projectId, next.jobId, next.executor);
			}
		} finally {
			pq.running = false;
		}
	});
}

export function enqueueJob(dataRoot, projectId, spec, executor = null) {
	const doc = readJobs(dataRoot, projectId);
	const job = {
		job_id: `J-${randomUUID().slice(0, 8)}`,
		project_id: projectId,
		module_id: spec.module || 'M-main',
		kind: spec.kind || 'cases',
		params: spec.params || {},
		status: 'queued',
		pause_requested: false,
		progress: null,
		steering_notes: [],
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString()
	};
	doc.items.push(job);
	writeJobs(dataRoot, projectId, doc);
	if (typeof executor === 'function') {
		scheduleProjectQueue(dataRoot, projectId, job.job_id, executor);
	}
	return job;
}

export function resumeJob(dataRoot, projectId, jobId, executor = null) {
	const job = getJob(dataRoot, projectId, jobId);
	if (!job) throw new Error(`任务不存在：${jobId}`);
	if (activeExecutors.has(jobId)) return job;
	if (!['paused', 'failed', 'queued'].includes(job.status)) throw new Error('只有已暂停或失败的任务可续跑');
	const updated = updateJob(dataRoot, projectId, jobId, { status: 'queued', pause_requested: false, resume_pending: true });
	if (typeof executor === 'function') {
		scheduleProjectQueue(dataRoot, projectId, jobId, executor);
	}
	return updated;
}

export function recoverJobs(dataRoot, executor, onError) {
	const dir = path.join(dataRoot, 'jobs');
	if (!fs.existsSync(dir)) return;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !/^P-[a-z0-9_-]+\.json$/i.test(entry.name)) continue;
		const projectId = entry.name.slice(0, -5);
		try {
			const doc = readJobs(dataRoot, projectId);
			const pending = [];
			let changed = false;
			for (const job of doc.items) {
				if (activeExecutors.has(job.job_id)) continue;
				const interrupted = job.status === 'running';
				if (job.status === 'pausing' || job.status === 'cancelling') {
					job.status = job.status === 'pausing' ? 'paused' : 'cancelled';
					changed = true;
				} else if (interrupted || job.status === 'queued') {
					if (interrupted) {
						job.status = 'queued';
						job.resume_pending = true;
						changed = true;
					}
					pending.push(job);
				}
			}
			if (changed) writeJobs(dataRoot, projectId, doc);
			for (const job of pending) scheduleProjectQueue(dataRoot, projectId, job.job_id, executor);
		} catch (error) {
			onError(projectId, error);
		}
	}
}
