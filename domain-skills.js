import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildStructuredCase, validateAnchors } from './case-structure.js';
import { auditCase } from './signal-audit.js';

const ID_RE = /^[a-z0-9_-]{2,64}$/;
const HARD_DBC_STATUSES = new Set(['unknown_message', 'unknown_signal', 'value_out_of_range']);

const skillsDir = (dataRoot) => path.join(dataRoot, 'domain-skills');
const skillPath = (dataRoot, id) => path.join(skillsDir(dataRoot), `${id}.json`);

/** 校验业务 Skill 包元数据并对其自带黄金样例实跑结构与 DBC 硬门禁。 */
export function validateDomainSkill(pkg, { dbc = null } = {}) {
	const errors = [];
	if (!pkg || typeof pkg !== 'object') return { ok: false, errors: ['Skill 包必须是 JSON 对象'], checked: 0 };
	if (!ID_RE.test(String(pkg.id || ''))) errors.push('id 仅允许 2-64 位小写字母、数字、下划线或短横线');
	if (!String(pkg.version || '').trim()) errors.push('缺少版本号 version');
	if (!String(pkg.owner || '').trim()) errors.push('缺少责任人 owner');
	if (!String(pkg.title || '').trim()) errors.push('缺少标题 title');
	if (!Array.isArray(pkg.rules) || !pkg.rules.some((r) => String(r || '').trim())) errors.push('rules 至少包含一条有效规则');
	if (!Array.isArray(pkg.examples) || pkg.examples.length === 0) errors.push('examples 至少包含一条验收样例');

	let checked = 0;
	const exampleResults = [];
	for (let i = 0; i < (pkg.examples || []).length; i += 1) {
		const ex = pkg.examples[i];
		if (!ex || typeof ex !== 'object' || !ex.case) {
			errors.push(`examples[${i}] 缺少 case 对象`);
			exampleResults.push({ index: i, kind: ex?.kind || 'positive', ok: false, triggeredCodes: [], expectErrorCode: ex?.expect_error_code || '', message: '缺少 case 对象' });
			continue;
		}
		checked += 1;
		const structured = ex.case.expected_items?.some((e) => e.trigger_step_id)
			? { case_id: `EX-${i + 1}`, ...ex.case }
			: buildStructuredCase({ case_id: `EX-${i + 1}`, ...ex.case });
		const anchorErrors = validateAnchors(structured).filter((e) => e.severity === 'error');
		const dbcErrors = dbc ? auditCase(structured, dbc).filter((r) => HARD_DBC_STATUSES.has(r.status)) : [];
		const allCodes = [
			...anchorErrors.map((e) => e.code),
			...dbcErrors.map((r) => r.status)
		];
		if (ex.kind === 'negative') {
			if (allCodes.length === 0) {
				const message = `反例 examples[${i}] 未触发任何硬门禁错误`;
				errors.push(message);
				exampleResults.push({ index: i, kind: 'negative', ok: false, triggeredCodes: [], expectErrorCode: ex.expect_error_code || '', message });
			} else if (ex.expect_error_code && !allCodes.includes(ex.expect_error_code)) {
				const message = `反例 examples[${i}] 未命中期望错误码 ${ex.expect_error_code}（实际：${allCodes.join('、')}）`;
				errors.push(message);
				exampleResults.push({ index: i, kind: 'negative', ok: false, triggeredCodes: allCodes, expectErrorCode: ex.expect_error_code, message });
			} else {
				exampleResults.push({ index: i, kind: 'negative', ok: true, triggeredCodes: allCodes, expectErrorCode: ex.expect_error_code || '', message: `命中预期拦截：${allCodes.join('、')}` });
			}
		} else if (allCodes.length > 0) {
			const message = `正例 examples[${i}] 未通过自检：${allCodes.join('、')}`;
			errors.push(message);
			exampleResults.push({ index: i, kind: 'positive', ok: false, triggeredCodes: allCodes, expectErrorCode: '', message });
		} else {
			exampleResults.push({ index: i, kind: 'positive', ok: true, triggeredCodes: [], expectErrorCode: '', message: '正例通过结构与信号校验' });
		}
	}
	return { ok: errors.length === 0, errors, checked, exampleResults };
}

export function listDomainSkills(dataRoot) {
	const dir = skillsDir(dataRoot);
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir)
		.filter((name) => name.endsWith('.json'))
		.sort()
		.map((name) => {
			try {
				const raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
				const history = Array.isArray(raw.history) ? raw.history : (raw.previous ? [{ version: raw.previous.version, owner: raw.previous.owner, updatedAt: raw.previous.updatedAt }] : []);
				return {
					id: raw.id,
					version: raw.version,
					owner: raw.owner,
					title: raw.title,
					status: raw.status || 'active',
					gray_projects: Array.isArray(raw.gray_projects) ? raw.gray_projects : [],
					match_patterns: raw.match_patterns || [],
					rules: raw.rules || [],
					examples: raw.examples || [],
					updatedAt: raw.updatedAt || null,
					history: history.map((h) => ({ version: h.version, owner: h.owner, updatedAt: h.updatedAt || null })),
					canRollback: Boolean(raw.previous || history.length)
				};
			} catch {
				return null;
			}
		})
		.filter(Boolean);
}

function writeAtomic(file, payload) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, file);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

export function importDomainSkill(dataRoot, pkg, options = {}) {
	const check = validateDomainSkill(pkg, options);
	if (!check.ok) {
		const err = new Error(`业务 Skill 校验未通过：${check.errors.join('；')}`);
		err.details = check.errors;
		throw err;
	}
	const file = skillPath(dataRoot, pkg.id);
	let existing = null;
	if (fs.existsSync(file)) {
		existing = JSON.parse(fs.readFileSync(file, 'utf8'));
	}
	const previous = existing ? { ...existing, previous: undefined, history: undefined } : undefined;
	const priorHistory = existing
		? [{ version: existing.version, owner: existing.owner, updatedAt: existing.updatedAt || null, snapshot: previous }, ...(Array.isArray(existing.history) ? existing.history : [])].slice(0, 10)
		: [];
	const allowedStatus = ['active', 'gray', 'disabled'].includes(pkg.status) ? pkg.status : 'active';
	const saved = {
		id: pkg.id,
		version: String(pkg.version).trim(),
		owner: String(pkg.owner).trim(),
		title: String(pkg.title).trim(),
		status: allowedStatus,
		gray_projects: Array.isArray(pkg.gray_projects) ? pkg.gray_projects.map((p) => String(p || '').trim()).filter(Boolean) : [],
		match_patterns: Array.isArray(pkg.match_patterns) ? pkg.match_patterns.map((p) => String(p || '').trim()).filter(Boolean) : [],
		rules: pkg.rules.map((r) => String(r || '').trim()).filter(Boolean),
		examples: pkg.examples,
		updatedAt: new Date().toISOString(),
		...(previous ? { previous } : {}),
		...(priorHistory.length ? { history: priorHistory } : {})
	};
	writeAtomic(file, saved);
	return { skill: saved, validation: check };
}

export function toggleDomainSkill(dataRoot, id, { status, gray_projects } = {}) {
	if (!ID_RE.test(String(id || ''))) throw new Error('无效的业务 Skill ID');
	const file = skillPath(dataRoot, id);
	if (!fs.existsSync(file)) throw new Error(`业务 Skill 不存在：${id}`);
	const current = JSON.parse(fs.readFileSync(file, 'utf8'));
	const nextStatus = ['active', 'gray', 'disabled'].includes(status) ? status : (current.status || 'active');
	const nextGray = Array.isArray(gray_projects)
		? gray_projects.map((p) => String(p || '').trim()).filter(Boolean)
		: (Array.isArray(current.gray_projects) ? current.gray_projects : []);
	const updated = { ...current, status: nextStatus, gray_projects: nextGray, updatedAt: new Date().toISOString() };
	writeAtomic(file, updated);
	return updated;
}

export function rollbackDomainSkill(dataRoot, id, targetVersion = '') {
	if (!ID_RE.test(String(id || ''))) throw new Error('无效的业务 Skill ID');
	const file = skillPath(dataRoot, id);
	if (!fs.existsSync(file)) throw new Error(`业务 Skill 不存在：${id}`);
	const current = JSON.parse(fs.readFileSync(file, 'utf8'));
	const history = Array.isArray(current.history) ? current.history : [];
	let targetSnap = null;
	if (targetVersion) {
		const hit = history.find((h) => String(h.version) === String(targetVersion));
		if (!hit?.snapshot) throw new Error(`未找到目标版本：${targetVersion}`);
		targetSnap = hit.snapshot;
	} else {
		targetSnap = current.previous || history[0]?.snapshot || null;
	}
	if (!targetSnap) throw new Error(`业务 Skill ${id} 没有可回滚的上一版本`);
	const currentSnap = { ...current, previous: undefined, history: undefined };
	const nextHistory = [{ version: current.version, owner: current.owner, updatedAt: current.updatedAt || null, snapshot: currentSnap }, ...history.filter((h) => h.version !== targetSnap.version)].slice(0, 10);
	const restored = { ...targetSnap, previous: currentSnap, history: nextHistory, updatedAt: new Date().toISOString() };
	writeAtomic(file, restored);
	return restored;
}

export function matchDomainSkills(dataRoot, corpusText = '', { projectId = '' } = {}) {
	const text = String(corpusText || '');
	if (!text.trim()) return [];
	return listDomainSkills(dataRoot).filter((item) => {
		const status = item.status || 'active';
		if (status === 'disabled') return false;
		if (status === 'gray' && (!projectId || !(item.gray_projects || []).includes(projectId))) return false;
		return (item.match_patterns || []).some((pat) => {
			if (!pat) return false;
			if (pat.startsWith('/') && pat.lastIndexOf('/') > 0) {
				const last = pat.lastIndexOf('/');
				try {
					return new RegExp(pat.slice(1, last), pat.slice(last + 1)).test(text);
				} catch {
					return text.includes(pat);
				}
			}
			return text.toLowerCase().includes(pat.toLowerCase());
		});
	});
}

export function formatDomainSkillPrompt(matched = []) {
	if (!matched.length) return '';
	return [
		'【命中的业务领域 Skill 规范（高优先级遵从）】',
		...matched.map((s) => [
			`- [${s.id}@${s.version} | 责任人：${s.owner}] ${s.title}`,
			...s.rules.map((r) => `  · ${r}`)
		].join('\n'))
	].join('\n');
}
