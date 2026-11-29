import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * 轻量持久化后台任务队列：支持排队、暂停、断点续跑与生成中途插话纠偏（steer）。
 * 状态保存在 <dataRoot>/jobs/<projectId>.json，零外部依赖。
 */

const activeExecutors = new Map(); // jobId -> { pauseRequested: boolean }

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

export function steerJob(dataRoot, projectId, jobId, note) {
	const clean = String(note || '').trim();
	if (!clean) throw new Error('纠偏指令不能为空');
	const job = getJob(dataRoot, projectId, jobId);
	if (!job) throw new Error(`任务不存在：${jobId}`);
	const notes = [...(job.steering_notes || []), { text: clean, at: new Date().toISOString() }];
	return updateJob(dataRoot, projectId, jobId, { steering_notes: notes });
}

async function runJobLoop(dataRoot, projectId, jobId, executor) {
	const ctrl = { pauseRequested: false };
	activeExecutors.set(jobId, ctrl);
	updateJob(dataRoot, projectId, jobId, { status: 'running', pause_requested: false, started_at: new Date().toISOString() });
	try {
		const current = getJob(dataRoot, projectId, jobId);
		const result = await executor(current, {
			isPaused: () => ctrl.pauseRequested,
			updateProgress: (progress) => updateJob(dataRoot, projectId, jobId, { progress }),
			getSteeringNotes: () => getJobSteeringNotes(dataRoot, projectId, jobId)
		});
		if (ctrl.pauseRequested) {
			return updateJob(dataRoot, projectId, jobId, { status: 'paused', result: result || null });
		}
		return updateJob(dataRoot, projectId, jobId, { status: 'completed', finished_at: new Date().toISOString(), result: result || null });
	} catch (error) {
		return updateJob(dataRoot, projectId, jobId, {
			status: ctrl.pauseRequested ? 'paused' : 'failed',
			error: error instanceof Error ? error.message : String(error),
			finished_at: new Date().toISOString()
		});
	} finally {
		activeExecutors.delete(jobId);
	}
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
		queueMicrotask(() => { runJobLoop(dataRoot, projectId, job.job_id, executor).catch(() => {}); });
	}
	return job;
}

export function resumeJob(dataRoot, projectId, jobId, executor = null) {
	const job = getJob(dataRoot, projectId, jobId);
	if (!job) throw new Error(`任务不存在：${jobId}`);
	const updated = updateJob(dataRoot, projectId, jobId, { status: 'queued', pause_requested: false });
	if (typeof executor === 'function') {
		queueMicrotask(() => { runJobLoop(dataRoot, projectId, jobId, executor).catch(() => {}); });
	}
	return updated;
}
