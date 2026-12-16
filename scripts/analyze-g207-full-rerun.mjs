import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseXlsx } from '../parsers/xlsx.js';

const RUN_ROOT = process.env.G207_RUN_DIR || '/tmp/cts-g207-full-rerun-20261215';
const READONLY_G207 = '/Users/Admin/Documents/CTS-testagent';
const PROJECT_ID = 'P-9138bb306b';
const UPLOADED_DIR = '/Users/Admin/.gemini/antigravity/brain/11b10b18-4bef-4bc9-a54d-7842a5ebe941/.user_uploaded';

const MODULES = [
	{ id: 'M-0373cb', name: '车载音乐', manualFile: 'media_1796982548539_4c58f63f.xlsx', oldStats: { facts: 206, points: 319, cases: 303, structuralPass: 222 } },
	{ id: 'M-main', name: '系统设置', manualFile: 'media_1796982545956_d1a98f90.xlsx', oldStats: { facts: 268, points: 394, cases: 367, structuralPass: 311 } },
	{ id: 'M-d27fba', name: '蓝牙电话', manualFile: 'media_1796982545956_ca011750.xlsx', oldStats: { facts: 200, points: 237, cases: 223, structuralPass: 168 } }
];

function computeDirSha256(dir) {
	const files = [];
	function walk(d) {
		for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) files.push(p);
		}
	}
	walk(dir);
	const h = crypto.createHash('sha256');
	for (const f of files.sort()) {
		h.update(path.relative(dir, f));
		h.update(fs.readFileSync(f));
	}
	return { fileCount: files.length, sha256: h.digest('hex') };
}

function summarizeManualXlsx(filePath, modName) {
	const sheets = parseXlsx(fs.readFileSync(filePath));
	const main = sheets[0];
	const headers = main.rows[0] || [];
	const rows = main.rows.slice(1).filter((r) => r.some((cell) => String(cell || '').trim() !== ''));
	const modCol = headers.findIndex((h) => /模块|目录|三级/i.test(String(h)));
	const titleCol = headers.findIndex((h) => /名称|标题|用例/i.test(String(h)));
	const bySubModule = {};
	let excludedRadio = 0;
	for (const r of rows) {
		const m = modCol >= 0 ? String(r[modCol] || '').trim() : '未分组';
		const t = titleCol >= 0 ? String(r[titleCol] || '').trim() : '';
		if (modName === '车载音乐' && (m.includes('本地电台') || m.includes('电台'))) {
			excludedRadio += 1;
		}
		const key = m || '未分组';
		bySubModule[key] = (bySubModule[key] || 0) + 1;
	}
	const sortedGroups = Object.entries(bySubModule).sort((a, b) => b[1] - a[1]);
	return {
		totalRows: rows.length,
		excludedRadio,
		effectiveRows: rows.length - excludedRadio,
		topGroups: sortedGroups.slice(0, 12),
		allGroupCount: sortedGroups.length
	};
}

function classifyReason(msg) {
	const s = String(msg || '');
	if (/多个对象|复合/.test(s)) return '复合对象未拆 (COMPOUND_OBJECT)';
	if (/逐字命中|引文|quote/.test(s)) return '引文未逐字命中 (QUOTE_MISMATCH)';
	if (/前置条件|condition/.test(s)) return '缺少前置条件 (MISSING_CONDITION)';
	if (/泛化|未点名/.test(s)) return '泛化观察对象 (UNNAMED_DISPLAY)';
	if (/fact_refs|事实引用|不属于所关联事实/.test(s)) return '事实/证据引用不匹配';
	if (/触发动作|trigger/.test(s)) return '缺少触发动作';
	if (/STEP_NO_PLACE|未写明在哪个页面/.test(s)) return '步骤缺具体页面地点 (STEP_NO_PLACE)';
	if (/STEP_PLACE_AMBIGUOUS|位置不够明确/.test(s)) return '跳转后步骤地点歧义 (STEP_PLACE_AMBIGUOUS)';
	if (/ASSERTION_REF_MISMATCH|OBJECT_MISMATCH|OBSERVATION_OBJECT_MISMATCH/.test(s)) return '判据引用或观察对象错位';
	if (/ASSERTION_COVERAGE_MISSING/.test(s)) return '用例漏覆盖测试点判据';
	if (/TIMING_NO_ORIGIN/.test(s)) return '时限缺少计时起点';
	if (/DEFERRED|延期/.test(s)) return '全延期草稿';
	return s.slice(0, 48) || '其他原因';
}

const report = {
	protectedIntegrity: computeDirSha256(path.join(READONLY_G207, 'artifacts', PROJECT_ID)),
	modules: []
};

for (const mod of MODULES) {
	const resPath = path.join(RUN_ROOT, 'results', `${mod.id}.json`);
	const modRes = JSON.parse(fs.readFileSync(resPath, 'utf8'));
	const artDir = path.join(RUN_ROOT, 'artifacts', PROJECT_ID, mod.id);

	const contracts = JSON.parse(fs.readFileSync(path.join(artDir, 'contracts.json'), 'utf8')).items || [];
	const points = JSON.parse(fs.readFileSync(path.join(artDir, 'points.json'), 'utf8')).items || [];
	const cases = JSON.parse(fs.readFileSync(path.join(artDir, 'cases.json'), 'utf8')).items || [];

	// 合同阻断归因
	const contractBlockReasons = {};
	for (const c of contracts.filter((x) => x.status !== 'approved')) {
		const reasons = [
			...(c.blocking_reasons || []),
			...((c.missing_fields || []).map((f) => `缺少${f}`))
		];
		if (!reasons.length) reasons.push('未批准/其他');
		for (const r of reasons) {
			const cat = classifyReason(r);
			contractBlockReasons[cat] = (contractBlockReasons[cat] || 0) + 1;
		}
	}

	// 批内用例拦截归因（读取 case-runs/batches.jsonl 最后记录或 R-*.json）
	const caseRunsDir = path.join(artDir, 'case-runs');
	const caseDropReasons = {};
	let totalDroppedEvents = 0;
	const runFiles = fs.existsSync(caseRunsDir) ? fs.readdirSync(caseRunsDir).filter((f) => f.startsWith('R-') && f.endsWith('.json')) : [];
	if (runFiles.length) {
		const latestRunFile = runFiles.sort((a, b) => fs.statSync(path.join(caseRunsDir, b)).mtimeMs - fs.statSync(path.join(caseRunsDir, a)).mtimeMs)[0];
		const runDoc = JSON.parse(fs.readFileSync(path.join(caseRunsDir, latestRunFile), 'utf8'));
		const droppedItems = runDoc.dropped_details || runDoc.failures || [];
		for (const d of droppedItems) {
			totalDroppedEvents += 1;
			const cat = classifyReason(d.reason || (d.messages || []).join(' '));
			caseDropReasons[cat] = (caseDropReasons[cat] || 0) + 1;
		}
	}

	// 新生成用例分类分布（按 feature 名称）
	const features = JSON.parse(fs.readFileSync(path.join(artDir, 'features.json'), 'utf8')).items || [];
	const featById = new Map(features.map((f) => [f.feature_id, f.name]));
	const casesByFeature = {};
	for (const c of cases) {
		const fname = featById.get(c.feature_id) || c.feature_id || '未归属';
		casesByFeature[fname] = (casesByFeature[fname] || 0) + 1;
	}

	// 质量细项统计
	const qStats = modRes.quality?.stats || {};
	const manualSummary = summarizeManualXlsx(path.join(UPLOADED_DIR, mod.manualFile), mod.name);

	// 协议绑定统计
	const bindingsPath = path.join(artDir, 'bindings.json');
	const bindings = fs.existsSync(bindingsPath) ? (JSON.parse(fs.readFileSync(bindingsPath, 'utf8')).items || []) : [];
	const signalBindings = bindings.filter((b) => b.kind === 'signal');

	report.modules.push({
		id: mod.id,
		name: mod.name,
		elapsedSec: Number((modRes.elapsedMs / 1000).toFixed(1)),
		funnel: modRes.funnel,
		oldStats: mod.oldStats,
		qualityStats: qStats,
		qualitySummary: modRes.quality,
		contractBlockReasons: Object.entries(contractBlockReasons).sort((a, b) => b[1] - a[1]),
		caseDropTotal: totalDroppedEvents,
		caseDropReasons: Object.entries(caseDropReasons).sort((a, b) => b[1] - a[1]),
		bindings: {
			total: bindings.length,
			signalBound: signalBindings.filter((b) => b.status === 'bound').length,
			signalAmbiguous: signalBindings.filter((b) => b.status === 'ambiguous').length,
			signalUnmatched: signalBindings.filter((b) => b.status === 'unmatched').length
		},
		casesByFeatureTop10: Object.entries(casesByFeature).sort((a, b) => b[1] - a[1]).slice(0, 10),
		manualSummary,
		exports: {
			execution: `/tmp/cts-g207-full-rerun-20261215/exports/${mod.id}/${mod.name}_execution.xlsx`,
			standard: `/tmp/cts-g207-full-rerun-20261215/exports/${mod.id}/${mod.name}_standard.xlsx`,
			consistencyRate: modRes.exports?.consistencyRate ?? null
		}
	});
}

fs.writeFileSync(path.join(RUN_ROOT, 'g207-analysis-summary.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
