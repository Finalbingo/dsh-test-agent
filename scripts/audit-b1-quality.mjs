/**
 * 通用只读质量审计与新旧规则对照脚本（B1）。
 * 严禁修改任何原始项目文件；所有评估均基于内存深拷贝与纯函数执行。
 * 用法：
 *   node scripts/audit-b1-quality.mjs --data-root <dir> --project <id> --modules <m1,m2,...> \
 *     [--out-checklist <mdPath>] [--out-json <jsonPath>]
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { enterScope } from '../scope.js';
import { evaluateCaseQuality } from '../case-quality.js';
import { evaluateStepLocation } from '../case-structure.js';
import { auditCaseNumerics } from '../numeric-audit.js';
import { evaluatePointEligibility } from '../scene-eligibility.js';
import { parseDbc } from '../signal-audit.js';
import { loadReviews } from '../quality-gate.js';

function parseArgs(argv) {
	const args = { modules: [] };
	for (let i = 0; i < argv.length; i += 1) {
		const k = argv[i];
		const v = argv[i + 1];
		if (k === '--data-root' && v) { args.dataRoot = v; i += 1; }
		else if (k === '--project' && v) { args.project = v; i += 1; }
		else if (k === '--modules' && v) { args.modules = v.split(',').map((s) => s.trim()).filter(Boolean); i += 1; }
		else if (k === '--out-checklist' && v) { args.outChecklist = v; i += 1; }
		else if (k === '--out-json' && v) { args.outJson = v; i += 1; }
	}
	if (!args.dataRoot || !args.project || !args.modules.length) {
		console.error('用法: node scripts/audit-b1-quality.mjs --data-root <dir> --project <id> --modules <m1,m2> [--out-checklist <path>] [--out-json <path>]');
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

function loadJsonReadOnly(filePath, fallback) {
	if (!fs.existsSync(filePath)) return fallback;
	return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

const args = parseArgs(process.argv.slice(2));
const projArtDir = path.join(args.dataRoot, 'artifacts', args.project);
const projMeta = loadJsonReadOnly(path.join(args.dataRoot, 'projects', args.project, 'project.json'), {});
const beforeIntegrity = hashDirectory(projArtDir);

let dbcObj = null;
const dbcRel = projMeta?.config?.sources?.dbc || '';
const protocolRequired = Boolean((projMeta?.config?.capabilities || []).includes('protocol') && dbcRel);
if (protocolRequired && fs.existsSync(path.join(args.dataRoot, 'projects', args.project, dbcRel))) {
	dbcObj = parseDbc(path.join(args.dataRoot, 'projects', args.project, dbcRel));
}

const moduleSummaries = [];
const allLocationMigrated = [];
const locStats = {
	old_step_no_place_cases: 0,
	new_clear_only: 0,
	new_still_missing_place: 0,
	new_ambiguous_review: 0,
	new_blocked_by_other_issues: 0
};
const numTotals = {
	assertions_with_numbers: 0,
	supported: 0,
	converted_ok: 0,
	conflict: 0,
	self_authored: 0,
	insufficient: 0
};
const numericSamples = [];
const pointMissingCondOrActStats = {
	total: 0,
	readonly_observation: 0,
	valid_no_precondition: 0,
	missing_action: 0,
	missing_condition_other: 0,
	insufficient_or_static: 0
};

let totalRunMs = 0;
const RUN_ROUNDS = 3;

for (let round = 0; round < RUN_ROUNDS; round += 1) {
	const t0 = performance.now();
	for (const modId of args.modules) {
		const modConfig = projMeta?.modules?.find((m) => m.id === modId)?.config || {};
		const mergedConfig = { ...(projMeta?.config || {}), ...modConfig };
		enterScope({ project: args.project, module: modId, config: mergedConfig });
		const modDir = path.join(projArtDir, modId);
		const pointsDoc = structuredClone(loadJsonReadOnly(path.join(modDir, 'points.json'), { items: [] }));
		const casesDoc = structuredClone(loadJsonReadOnly(path.join(modDir, 'cases.json'), { items: [] }));
		const factsDoc = structuredClone(loadJsonReadOnly(path.join(modDir, 'facts.json'), { items: [] }));
		const reviewsDoc = structuredClone(loadReviews(args.dataRoot, args.project));
		const pointById = new Map(pointsDoc.items.map((p) => [p.point_id, p]));
		const factIds = new Set(factsDoc.items.map((f) => f.fact_id));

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

		if (round === 0) {
			const modName = projMeta?.modules?.find((m) => m.id === modId)?.name || modId;
			let numConflictCases = 0;
			let numInsuffCases = 0;
			let locMissingSteps = 0;
			let locAmbiguousSteps = 0;

			casesDoc.items.forEach((item, idx) => {
				const qRes = quality.results[idx];
				const pt = pointById.get(item.point_id);
				const numAudit = auditCaseNumerics(item, pt);
				numTotals.assertions_with_numbers += numAudit.stats.total_assertions_with_numbers;
				numTotals.supported += numAudit.stats.supported;
				numTotals.converted_ok += numAudit.stats.converted_ok;
				numTotals.conflict += numAudit.stats.conflict;
				numTotals.self_authored += numAudit.stats.self_authored;
				numTotals.insufficient += numAudit.stats.insufficient;
				if (numAudit.findings.some((f) => f.classification === 'conflict' || f.classification === 'self_authored')) numConflictCases += 1;
				if (numAudit.findings.some((f) => f.classification === 'insufficient')) numInsuffCases += 1;

				if (numAudit.findings.length && numericSamples.length < 15) {
					const f = numAudit.findings[0];
					numericSamples.push({
						module: modName,
						case_id: item.case_id,
						classification: f.classification,
						message: f.message,
						source_quote: String(pt?.source?.quote || pt?.expected || '').slice(0, 80)
					});
				}

				for (const d of qRes.hardDefects) {
					if (d.code === 'STEP_NO_PLACE') locMissingSteps += 1;
					if (d.code === 'STEP_PLACE_AMBIGUOUS') locAmbiguousSteps += 1;
				}

				// 识别旧版仅因 STEP_NO_PLACE 拦截的用例（即原 stepPlace() 未命中，且除 STEP_NO_PLACE 外无其他旧 lint 错误）
				const steps = item.step_items || [];
				const oldNoPlaceSteps = [];
				steps.forEach((st, sIdx) => {
					const newLoc = evaluateStepLocation(st, sIdx, steps, item);
					const oldText = String(st.text || '');
					const oldHit = /(页面|界面|面板|屏幕|屏|栏|弹窗|弹层|桌面|文档|表格|原文|PRD|设计稿|配图|采集|工具|设备|台架|整车|Tab|页签|标签页|选项|卡片|抽屉|列表|菜单|测试环境|电源|硬线|接线口|实车|车辆|道路|开关|按键|CAN|CANoe|DBC|诊断)/.test(oldText);
					if (!oldHit) {
						oldNoPlaceSteps.push({ step: st, stepIndex: sIdx, newLoc });
					}
				});
				const nonLocHardDefects = qRes.hardDefects.filter((d) => d.code !== 'STEP_NO_PLACE' && d.code !== 'STEP_PLACE_AMBIGUOUS');
				const otherOldErrors = nonLocHardDefects.filter((d) => d.code !== 'NUMBER_UNSUPPORTED');
				// 更精确核对：旧版仅地点错误的用例 = 原 STEP_NO_PLACE 存在且非地点旧错为 0
				if (oldNoPlaceSteps.length > 0 && otherOldErrors.length === 0) {
					// 注意：可能包含原本就有 NUMBER_UNSUPPORTED 的；我们精确以旧规则判断：若旧规则只有 STEP_NO_PLACE
					const oldNumBad = qRes.hardDefects.some((d) => d.code === 'NUMBER_UNSUPPORTED' && !d.message.includes('自填'));
					if (!oldNumBad) {
						locStats.old_step_no_place_cases += 1;
						const hasMissing = oldNoPlaceSteps.some((x) => x.newLoc.status === 'missing');
						const hasAmbig = oldNoPlaceSteps.some((x) => x.newLoc.status === 'ambiguous');
						const hasOtherNew = nonLocHardDefects.length > 0;
						let newVerdict = '明确通过';
						if (hasMissing) { newVerdict = '仍然缺少地点'; locStats.new_still_missing_place += 1; }
						else if (hasAmbig) { newVerdict = '待人工复核'; locStats.new_ambiguous_review += 1; }
						else if (hasOtherNew) { newVerdict = '地点通过但因其他新增问题阻断'; locStats.new_blocked_by_other_issues += 1; }
						else { locStats.new_clear_only += 1; }
						if (hasOtherNew && !hasMissing && !hasAmbig) {
							// already counted above
						}
						const firstS = oldNoPlaceSteps[0];
						allLocationMigrated.push({
							module: modName,
							module_id: modId,
							case_id: item.case_id,
							step_id: firstS.step.id || `S${String(firstS.stepIndex + 1).padStart(2, '0')}`,
							old_error: `STEP_NO_PLACE (${oldNoPlaceSteps.length}步)`,
							step_text: firstS.step.text || '',
							prev_step_text: firstS.stepIndex > 0 ? (steps[firstS.stepIndex - 1]?.text || '') : '(首步)',
							new_verdict: newVerdict,
							new_reason: firstS.newLoc.reason,
							needs_human_review: hasAmbig ? '是' : '否'
						});
					}
				}
			});

			// 统计缺条件/动作的已批准测试点
			for (const pt of pointsDoc.items) {
				if (pt.review_status === 'approved' && (!pt.condition || !pt.action)) {
					pointMissingCondOrActStats.total += 1;
					const elig = evaluatePointEligibility(pt, { factIds });
					if (elig.sceneType === 'readonly_observation') pointMissingCondOrActStats.readonly_observation += 1;
					else if (!pt.action) pointMissingCondOrActStats.missing_action += 1;
					else if (elig.ok && !pt.condition) pointMissingCondOrActStats.valid_no_precondition += 1;
					else if (!elig.ok) pointMissingCondOrActStats.insufficient_or_static += 1;
					else pointMissingCondOrActStats.missing_condition_other += 1;
				}
			}

			moduleSummaries.push({
				module_id: modId,
				module_name: modName,
				points: pointsDoc.items.length,
				cases: casesDoc.items.length,
				...quality.stats,
				numConflictCases,
				numInsuffCases,
				locMissingSteps,
				locAmbiguousSteps
			});
		}
	}
	totalRunMs += performance.now() - t0;
}

const afterIntegrity = hashDirectory(projArtDir);
const avgMs = Math.round((totalRunMs / RUN_ROUNDS) * 100) / 100;

if (args.outChecklist) {
	const lines = [
		'# B1 步骤地点人工复核清单（T06）',
		'',
		`> 项目：\`${args.project}\` ｜ 样本数：${allLocationMigrated.length} 条 ｜ 人工裁决状态：**待人工复核（未填写双人结论）**`,
		'',
		'说明：本清单由 `scripts/audit-b1-quality.mjs` 只读导出。按 T06 规范，需由两名独立测试工程师（评审人 A、评审人 B）复核并填写最终裁决，禁止程序伪造人工通过记录。',
		'',
		'| 序号 | 模块 | 用例ID | 步骤ID | 原先问题 | 原步骤与前序上下文 | 新规则建议结论 | 建议理由 | 评审人 A | 评审人 B | 分歧裁决 | 最终结论 |',
		'|---:|---|---|---|---|---|---|---|---|---|---|---|'
	];
	allLocationMigrated.forEach((row, idx) => {
		const ctx = `当前: ${row.step_text.replace(/\|/g, '/')} <br> 前步: ${row.prev_step_text.replace(/\|/g, '/')}`;
		lines.push(`| ${idx + 1} | ${row.module} | ${row.case_id} | ${row.step_id} | ${row.old_error} | ${ctx} | ${row.new_verdict} | ${row.new_reason.replace(/\|/g, '/')} | 待评审 | 待评审 | 待裁决 | 待评审 |`);
	});
	fs.mkdirSync(path.dirname(args.outChecklist), { recursive: true });
	fs.writeFileSync(args.outChecklist, lines.join('\n') + '\n');
}

const report = {
	project: args.project,
	modules: moduleSummaries,
	locationMigration: {
		...locStats,
		checklist_exported: allLocationMigrated.length,
		samples: allLocationMigrated.slice(0, 18)
	},
	numericAudit: {
		totals: numTotals,
		samples: numericSamples
	},
	pointMissingCondOrActStats,
	performance: {
		rounds: RUN_ROUNDS,
		avgMs,
		totalCases: moduleSummaries.reduce((s, m) => s + m.cases, 0)
	},
	integrity: {
		before: beforeIntegrity,
		after: afterIntegrity,
		match: beforeIntegrity.fileCount === afterIntegrity.fileCount && beforeIntegrity.sha256 === afterIntegrity.sha256
	}
};

if (args.outJson) {
	fs.mkdirSync(path.dirname(args.outJson), { recursive: true });
	fs.writeFileSync(args.outJson, JSON.stringify(report, null, 2));
}
console.log(JSON.stringify(report, null, 2));
