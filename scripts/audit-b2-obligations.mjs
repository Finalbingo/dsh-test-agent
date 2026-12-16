/**
 * 通用只读 B2 义务模型、测试设计适用性、覆盖核算对比与 B1 三口径核对脚本。
 * 严禁修改任何原始项目文件；所有导出核对均在 os.tmpdir() 独立临时目录完成。
 * 用法：
 *   node scripts/audit-b2-obligations.mjs --data-root <dir> --project <id> --modules <m1,m2,...> [--out-json <path>]
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { enterScope } from '../scope.js';
import { deriveObligationsFromContract } from '../obligations.js';
import { evaluateTransitionApplicability, outlineCoverage, summarizeCoverage } from '../test-design.js';
import { evaluateCaseQuality } from '../case-quality.js';
import { exportCases, digestOf } from '../artifacts.js';
import { applyReviewExport, loadReviews } from '../quality-gate.js';
import { parseDbc } from '../signal-audit.js';
import { parseXlsx } from '../parsers/xlsx.js';

function parseArgs(argv) {
	const args = { modules: [] };
	for (let i = 0; i < argv.length; i += 1) {
		const k = argv[i];
		const v = argv[i + 1];
		if (k === '--data-root' && v) { args.dataRoot = v; i += 1; }
		else if (k === '--project' && v) { args.project = v; i += 1; }
		else if (k === '--modules' && v) { args.modules = v.split(',').map((s) => s.trim()).filter(Boolean); i += 1; }
		else if (k === '--out-json' && v) { args.outJson = v; i += 1; }
	}
	if (!args.dataRoot || !args.project || !args.modules.length) {
		console.error('用法: node scripts/audit-b2-obligations.mjs --data-root <dir> --project <id> --modules <m1,m2> [--out-json <path>]');
		process.exit(2);
	}
	return args;
}

function hashDirectory(dir) {
	const walk = (d) => {
		const out = [];
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, e.name);
			if (e.isDirectory()) out.push(...walk(full));
			else out.push(full);
		}
		return out;
	};
	const files = walk(dir).sort();
	const h = crypto.createHash('sha256');
	for (const f of files) {
		h.update(path.relative(dir, f));
		h.update(fs.readFileSync(f));
	}
	return { fileCount: files.length, sha256: h.digest('hex') };
}

function loadJson(file, fallback) {
	if (!fs.existsSync(file)) return fallback;
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const args = parseArgs(process.argv.slice(2));
const projArtDir = path.join(args.dataRoot, 'artifacts', args.project);
const projMeta = loadJson(path.join(args.dataRoot, 'projects', args.project, 'project.json'), {});
const beforeIntegrity = hashDirectory(projArtDir);

let dbcObj = null;
const dbcRel = projMeta?.config?.sources?.dbc || '';
const protocolRequired = Boolean((projMeta?.config?.capabilities || []).includes('protocol') && dbcRel);
if (protocolRequired && fs.existsSync(path.join(args.dataRoot, 'projects', args.project, dbcRel))) {
	dbcObj = parseDbc(path.join(args.dataRoot, 'projects', args.project, dbcRel));
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cts-b2-audit-'));
const moduleStats = [];
const unreferencedFactsByType = {};
let unreferencedFactsTotal = 0;
const transitionAppTotals = { linked: 0, pending_design: 0, not_applicable: 0, needs_clarification: 0, excluded: 0, total: 0 };
const candidateObligations = { totalContracts: 0, recoverableObligations: 0, unresolvedGaps: 0, negativeObligations: 0 };
const oldVsNewCoverage = { zeroAssertionScenarios: 0, counterfactualOldCoveredOnZero: 0, realHistoricalApprovedCases: 0, newUnassessedOnZero: 0 };
const b1Three口径 = { totalCases: 0, affectedCases: 0, structuralPassCases: 0, strictGateCases: 0, strictGateXlsxRows: 0, allXlsxRows: 0, executableListCases: 0, approvedXlsxRows: 0, diffByModule: {} };

const t0 = performance.now();

try {
	for (const modId of args.modules) {
		const modConfig = projMeta?.modules?.find((m) => m.id === modId)?.config || {};
		enterScope({ project: args.project, module: modId, config: { ...(projMeta?.config || {}), ...modConfig } });
		const modDir = path.join(projArtDir, modId);
		const modName = projMeta?.modules?.find((m) => m.id === modId)?.name || modId;

		const factsDoc = structuredClone(loadJson(path.join(modDir, 'facts.json'), { items: [] }));
		const featuresDoc = structuredClone(loadJson(path.join(modDir, 'features.json'), { items: [] }));
		const statesDoc = structuredClone(loadJson(path.join(modDir, 'states.json'), { items: [] }));
		const contractsDoc = structuredClone(loadJson(path.join(modDir, 'contracts.json'), { items: [] }));
		const pointsDoc = structuredClone(loadJson(path.join(modDir, 'points.json'), { items: [] }));
		const casesDoc = structuredClone(loadJson(path.join(modDir, 'cases.json'), { items: [] }));
		const outlineDoc = structuredClone(loadJson(path.join(modDir, 'outline.json'), { items: [] }));
		const reviewsDoc = structuredClone(loadReviews(args.dataRoot, args.project));

		const pointById = new Map(pointsDoc.items.map((p) => [p.point_id, p]));
		const factIds = new Set(factsDoc.items.map((f) => f.fact_id));

		// 1. 事实去向统计（未被引用的事实）
		const usedFactIds = new Set(pointsDoc.items.flatMap((p) => p.fact_refs || []));
		let modUnref = 0;
		for (const f of factsDoc.items) {
			if (!usedFactIds.has(f.fact_id)) {
				modUnref += 1;
				unreferencedFactsTotal += 1;
				const t = f.type || 'unknown';
				unreferencedFactsByType[t] = (unreferencedFactsByType[t] || 0) + 1;
			}
		}

		// 2. 从合同只读推导候选义务（仅分析可恢复性与缺口，不写入真实工件）
		let modCandObs = 0;
		let modGaps = 0;
		for (const c of contractsDoc.items) {
			candidateObligations.totalContracts += 1;
			const obs = deriveObligationsFromContract(c, { facts: factsDoc.items });
			modCandObs += obs.length;
			candidateObligations.recoverableObligations += obs.length;
			for (const o of obs) {
				if (o.polarity === 'negative') candidateObligations.negativeObligations += 1;
				if (o.blocking || o.unresolved) {
					modGaps += 1;
					candidateObligations.unresolvedGaps += 1;
				}
			}
		}

		// 3. 状态转移适用性统计
		const linkedTransitions = new Set(pointsDoc.items.map((p) => p.transition_ref).filter(Boolean));
		const pseudoModel = {
			features: (featuresDoc.items || []).map((ft) => ({
				feature_id: ft.feature_id,
				name: ft.name,
				transitions: (statesDoc.items.find((s) => s.feature_id === ft.feature_id)?.transitions || [])
			}))
		};
		const trApp = evaluateTransitionApplicability(pseudoModel, [...linkedTransitions].map((t) => ({ transition_ref: t })));
		for (const row of trApp) {
			transitionAppTotals.total += 1;
			transitionAppTotals[row.status] = (transitionAppTotals[row.status] || 0) + 1;
		}

		// 4. 新旧覆盖算法对比（针对历史零判据测试点构造等价快照对比）
		const synthOutline = outlineDoc.items?.[0]
			? outlineDoc.items[0]
			: {
				digest: digestOf(pointsDoc.items),
				items: pointsDoc.items.map((pt) => ({
					scenario_id: pt.point_id,
					required: true,
					classification: pt.classification || 'required',
					expected_items: pt.expected_items || []
				}))
			};
		const synthPts = {
			source_outline_digest: synthOutline.digest,
			items: pointsDoc.items.map((pt) => ({
				...pt,
				scenario_refs: pt.scenario_refs?.length ? pt.scenario_refs : [pt.point_id]
			}))
		};
		const quality = evaluateCaseQuality(casesDoc.items, {
			allCases: casesDoc.items,
			points: pointsDoc.items,
			pointById,
			factIds,
			dbc: dbcObj,
			protocolRequired,
			reviews: reviewsDoc,
			casesDoc
		});
		const newCov = outlineCoverage(synthOutline, synthPts, { ...casesDoc, source_points_digest: digestOf(synthPts.items) }, [], { quality });
		const covSummary = summarizeCoverage(newCov, null);
		for (const row of newCov) {
			if ((row.assertions_required || 0) === 0 && row.required) {
				oldVsNewCoverage.zeroAssertionScenarios += 1;
				if (row.state === 'unassessed') oldVsNewCoverage.newUnassessedOnZero += 1;
				// 合成反事实：假设历史零判据用例均已通过审批时，旧算法 0/0 会误判 covered
				oldVsNewCoverage.counterfactualOldCoveredOnZero += 1;
			}
		}

		// 5. B1 遗留三口径实际 Excel 导出与 parseXlsx 回读核对（临时目录）
		const strictFiltered = casesDoc.items.filter((_, idx) => quality.results[idx].strictGatePass);
		const execFiltered = casesDoc.items.filter((_, idx) => quality.results[idx].executableReady);
		const diffCases = casesDoc.items.filter((_, idx) => quality.results[idx].structuralPass && !quality.results[idx].strictGatePass);
		b1Three口径.diffByModule[modId] = {
			count: diffCases.length,
			codes: [...new Set(diffCases.flatMap((c) => {
				const q = quality.results[casesDoc.items.indexOf(c)];
				return q.hardDefects.map((d) => d.code);
			}))]
		};
		const allExported = applyReviewExport(structuredClone(casesDoc.items), {}, true).items;
		const strictExported = applyReviewExport(structuredClone(strictFiltered), {}, true).items;
		const execExported = applyReviewExport(structuredClone(execFiltered), {}, false).items;

		const fAll = await exportCases(tmpRoot, args.project, allExported, modName, `${modId}-all`, '', 1, '', []);
		const fStrict = await exportCases(tmpRoot, args.project, strictExported, modName, `${modId}-strict`, '', 1, '', []);
		const fExec = await exportCases(tmpRoot, args.project, execExported, modName, `${modId}-exec`, '', 1, '', []);

		const rowsOf = (p) => (parseXlsx(fs.readFileSync(p)).find((s) => s.name === '测试用例')?.rows.length || 1) - 1;

		b1Three口径.totalCases += quality.stats.total_cases;
		b1Three口径.affectedCases += quality.stats.affected_cases;
		b1Three口径.structuralPassCases += quality.stats.structural_pass_cases;
		b1Three口径.strictGateCases += quality.stats.strict_gate_exportable_cases;
		b1Three口径.executableListCases += quality.stats.executable_list_cases;
		b1Three口径.allXlsxRows += rowsOf(fAll);
		b1Three口径.strictGateXlsxRows += rowsOf(fStrict);
		b1Three口径.approvedXlsxRows += rowsOf(fExec);

		moduleStats.push({
			module_id: modId,
			module_name: modName,
			facts: factsDoc.items.length,
			unreferencedFacts: modUnref,
			contracts: contractsDoc.items.length,
			transitions: trApp.length,
			points: pointsDoc.items.length,
			cases: casesDoc.items.length,
			candidateObligations: modCandObs,
			unresolvedGaps: modGaps,
			coverageSummary: covSummary,
			b1Stats: {
				affected: quality.stats.affected_cases,
				structuralPass: quality.stats.structural_pass_cases,
				strictGate: quality.stats.strict_gate_exportable_cases,
				executable: quality.stats.executable_list_cases
			}
		});
	}
} finally {
	await fsp.rm(tmpRoot, { recursive: true, force: true });
}

const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
const afterIntegrity = hashDirectory(projArtDir);

const result = {
	project: args.project,
	moduleStats,
	unreferencedFacts: { total: unreferencedFactsTotal, byType: unreferencedFactsByType },
	candidateObligations,
	transitionApplicability: transitionAppTotals,
	oldVsNewCoverage,
	b1ThreeCalibers: b1Three口径,
	elapsedMs,
	integrity: {
		before: beforeIntegrity,
		after: afterIntegrity,
		match: beforeIntegrity.fileCount === afterIntegrity.fileCount && beforeIntegrity.sha256 === afterIntegrity.sha256
	}
};

if (args.outJson) {
	fs.mkdirSync(path.dirname(args.outJson), { recursive: true });
	fs.writeFileSync(args.outJson, JSON.stringify(result, null, 2));
}
console.log(JSON.stringify(result, null, 2));
