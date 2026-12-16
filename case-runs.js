import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { currentModule, currentConfig } from './scope.js';
import { skillDigests } from './skills.js';
import { readJsonSafeSync } from './artifacts.js';

/**
 * A generation run is a list of batches, not one all-or-nothing transaction.
 * Completed batches are persisted as they finish so a later model error or a
 * baseline change cannot discard work that already succeeded, and the points
 * that never produced a case stay visible as pending instead of being filled
 * with a copy of the test point.
 */
export function runsDir(dataRoot, projectId) {
	return path.join(dataRoot, 'artifacts', projectId, currentModule(), 'case-runs');
}

export function startRun(dataRoot, projectId, baseline) {
	const dir = runsDir(dataRoot, projectId);
	fs.mkdirSync(dir, { recursive: true });
	const run = {
		run_id: 'R-' + crypto.randomUUID().slice(0, 8),
		kind: 'cases',
		project: projectId,
		module: currentModule(),
		started_at: new Date().toISOString(),
		baseline_digest: baseline.points_digest,
		baseline,
		skills: skillDigests(),
		config_digest: crypto.createHash('sha256').update(JSON.stringify(currentConfig())).digest('hex').slice(0, 16),
		capabilities: currentConfig().capabilities || [],
		batches: [],
		completed_ids: [],
		failed_ids: [],
		pending_ids: [],
		dropped_details: [],
		stopped: null,
		finished_at: null
	};
	fs.writeFileSync(path.join(dir, run.run_id + '.json'), JSON.stringify(run, null, 1));
	return run;
}

export function recordBatch(dataRoot, projectId, run, batch) {
	const entry = { ...batch, at: new Date().toISOString() };
	run.batches.push(entry);
	if (entry.status === 'ok') run.completed_ids.push(...(entry.point_ids || []));
	run.failed_ids.push(...(entry.failed_points || []).map((failure) => failure.point_id));
	if (entry.status !== 'ok') run.failed_ids.push(...(entry.point_ids || []));
	fs.appendFileSync(path.join(runsDir(dataRoot, projectId), 'batches.jsonl'), JSON.stringify({ run_id: run.run_id, ...entry }) + '\n');
	persist(dataRoot, projectId, run);
	return entry;
}

export function finishRun(dataRoot, projectId, run, { pendingIds, pendingVariants: pendingVars, stopped, droppedDetails }) {
	run.pending_ids = pendingIds;
	if (Array.isArray(pendingVars)) run.pending_variants = pendingVars;
	run.stopped = stopped || null;
	if (Array.isArray(droppedDetails)) run.dropped_details = droppedDetails;
	const hasPending = (Array.isArray(pendingIds) && pendingIds.length > 0) || (Array.isArray(pendingVars) && pendingVars.length > 0);
	const hasFailed = Array.isArray(run.failed_ids) && run.failed_ids.length > 0;
	if (!stopped && !hasPending && !hasFailed) {
		run.status = 'completed';
	} else if (stopped === 'cancelled' || stopped === 'paused' || stopped === 'user_cancelled') {
		run.status = 'paused';
	} else if ((stopped || hasFailed) && (!Array.isArray(run.batches) || run.batches.length === 0)) {
		run.status = 'failed';
	} else {
		run.status = 'partial_completed';
	}
	run.finished_at = new Date().toISOString();
	persist(dataRoot, projectId, run);
	return run;
}

function persist(dataRoot, projectId, run) {
	const file = path.join(runsDir(dataRoot, projectId), run.run_id + '.json');
	fs.writeFileSync(file + '.tmp', JSON.stringify(run, null, 1));
	fs.renameSync(file + '.tmp', file);
}

export function loadRun(dataRoot, projectId, runId) {
	return readJsonSafeSync(path.join(runsDir(dataRoot, projectId), runId + '.json'), null, { artifact: `case-run:${runId}` });
}

export function listRunsWithDiagnostics(dataRoot, projectId) {
	const dir = runsDir(dataRoot, projectId);
	let entries;
	try {
		entries = fs.readdirSync(dir);
	} catch (err) {
		if (err?.code === 'ENOENT') return { runs: [], corrupted: [] };
		throw err;
	}
	const runs = [];
	const corrupted = [];
	for (const name of entries.filter((n) => /^R-.*\.json$/.test(n))) {
		const file = path.join(dir, name);
		try {
			runs.push(readJsonSafeSync(file, null, { artifact: name }));
		} catch (err) {
			corrupted.push({ file: name, code: err.code || 'ARTIFACT_CORRUPTED', message: err.message });
		}
	}
	runs.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));
	return { runs: runs.filter(Boolean), corrupted };
}

export function listRuns(dataRoot, projectId) {
	return listRunsWithDiagnostics(dataRoot, projectId).runs;
}

/** Points still without a case on this baseline: the honest gap list. */
export function pendingPoints(points, cases, pointsDigest, delayed = new Set()) {
	const done = new Set((cases.source_points_digest === pointsDigest ? cases.items : []).map((item) => item.point_id));
	return points.items.filter((point) => !done.has(point.point_id) && !delayed.has(point.point_id)).map((point) => point.point_id);
}

/**
 * 变体级断点续跑识别：按 (point_id, variant_id) 追踪已完成与待执行变体。
 * 若测试点未声明多变体，则按 default/primary 处理。
 */
export function pendingVariants(points, cases, pointsDigest, delayed = new Set()) {
	const activeCases = cases?.source_points_digest === pointsDigest ? (cases.items || []) : [];
	const doneKeys = new Set();
	for (const item of activeCases) {
		if (!item?.point_id) continue;
		const rawVar = String(item.variant_id || item.case_role || item.caseVariant || '').trim();
		const variant = rawVar.includes('::') ? rawVar.split('::').slice(1).join('::') : rawVar;
		doneKeys.add(variant ? `${item.point_id}::${variant}` : item.point_id);
		doneKeys.add(`${item.point_id}::*`);
	}
	const pending = [];
	for (const point of points?.items || []) {
		if (!point?.point_id || delayed.has(point.point_id)) continue;
		const variants = Array.isArray(point.variants) && point.variants.length
			? point.variants.map((v) => String(v?.variant_id || v?.case_role || v || '').trim()).filter(Boolean)
			: (point.variant_id ? [String(point.variant_id).trim()] : []);
		if (!variants.length) {
			if (!doneKeys.has(`${point.point_id}::*`)) {
				pending.push({ point_id: point.point_id, variant_id: '', key: point.point_id });
			}
			continue;
		}
		for (const variantId of variants) {
			const key = `${point.point_id}::${variantId}`;
			if (!doneKeys.has(key) && !delayed.has(key)) {
				pending.push({ point_id: point.point_id, variant_id: variantId, key });
			}
		}
	}
	return pending;
}