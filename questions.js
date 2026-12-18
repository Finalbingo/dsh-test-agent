/**
 * Batch questions: instead of interrupting a run every time the model hits a
 * gap, collect the gaps and ask them once a stage finishes.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readJsonSafeSync } from './artifacts.js';

export function questionsPath(dataRoot, projectId, moduleId = '') {
	return moduleId
		? path.join(dataRoot, 'artifacts', projectId, moduleId, 'questions.json')
		: path.join(dataRoot, 'artifacts', projectId, 'questions.json');
}

export function load(dataRoot, projectId, moduleId = '') {
	const document = readJsonSafeSync(questionsPath(dataRoot, projectId, moduleId), { updatedAt: null, items: [] });
	if (!Array.isArray(document?.items)) throw new Error('问题文件缺少 items 列表');
	return document;
}

export function save(dataRoot, projectId, items, moduleId = '') {
	const file = questionsPath(dataRoot, projectId, moduleId);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const document = { updatedAt: new Date().toISOString(), items };
	const temp = `${file}.${crypto.randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temp, JSON.stringify(document, null, 1), { encoding: 'utf8', mode: 0o600 });
		fs.renameSync(temp, file);
	} finally {
		fs.rmSync(temp, { force: true });
	}
	return document;
}

/** Derive open questions from the artefacts that are already on disk. */
export function derive({ bindings, states, cases, points, facts }) {
	const items = [];
	const seen = new Set();
	const add = (question) => {
		const key = `${question.kind}:${question.subject}:${question.ref || ''}`;
		if (seen.has(key)) return;
		seen.add(key);
		items.push(question);
	};

	for (const binding of bindings?.items || []) {
		if (binding.status !== 'ambiguous' && binding.status !== 'unmatched') continue;
		// 候选带上页面/画板差异，让用户一眼看出同名控件分别在哪。
		const options = (binding.candidates || []).slice(0, 4).map((candidate) => {
			const where = [candidate.page, candidate.board].filter(Boolean).join(' · ');
			return where ? `${candidate.name || candidate.node_id}（${where}）` : (candidate.name || candidate.node_id);
		});
		const pageNote = binding.subject.page ? `（需求上下文：${binding.subject.page}）` : '';
		add({
			id: '',
			scope: 'design',
			kind: 'binding',
			subject: binding.subject.name,
			ref: binding.binding_id,
			question: binding.status === 'ambiguous'
				? `「${binding.subject.name}」${pageNote}对应设计稿里的哪个节点？候选重名，需要你选。`
				: `「${binding.subject.name}」${pageNote}在设计稿里没找到，能给个节点 id 或跳过吗？`,
			options: [...options, '跳过'],
			status: 'open',
			answer: ''
		});
	}

	for (const fact of facts?.items || []) {
		if (!/冲突|待确认|TBD|待定|未知/.test(String(fact.statement || ''))) continue;
		add({
			id: '',
			scope: 'ecsm',
			kind: 'fact',
			subject: fact.fact_id,
			ref: fact.fact_id,
			question: `事实「${String(fact.statement).slice(0, 60)}」标了待确认/冲突，能给定论吗？`,
			options: ['按原文保留', '我补充定论'],
			status: 'open',
			answer: ''
		});
	}

	for (const machine of states?.items || []) {
		const codes = (machine.issues || []).map((issue) => issue.code);
		if (!codes.includes('NO_TRANSITIONS') && !codes.includes('NO_STATES')) continue;
		add({
			id: '',
			scope: 'ecsm',
			kind: 'state',
			subject: machine.feature_id,
			ref: machine.feature_id,
			question: `功能点「${machine.name || machine.feature_id}」没有可用的状态转移：PRD 里没有写触发条件吗？能补一句触发方式吗？`,
			options: ['PRD 没写，先跳过', '我补充触发条件'],
			status: 'open',
			answer: ''
		});
	}

	const bound = new Set((bindings?.items || []).filter((binding) => binding.status === 'bound').map((binding) => binding.subject.name));
	const mentioned = new Set();
	for (const item of cases?.items || []) {
		for (const match of String(`${(item.steps || []).join(' ')} ${item.expected || ''}`).matchAll(/[【\[]([^】\]]{2,16})[】\]]/g)) mentioned.add(match[1]);
	}
	for (const name of mentioned) {
		if (bound.has(name)) continue;
		add({
			id: '',
			scope: 'design',
			kind: 'control',
			subject: name,
			ref: '',
			question: `用例里用到了控件「${name}」，但设计稿里没有绑定。要跳过还是指定节点？`,
			options: ['跳过', '我填节点 id'],
			status: 'open',
			answer: ''
		});
	}

	items.forEach((item, index) => {
		item.id = `Q-${String(index + 1).padStart(3, '0')}`;
	});
	return items;
}

/** Keep previous answers so rebuilding does not ask the same thing twice. */
function questionKey(item) {
	return JSON.stringify([item.kind, item.subject, item.ref || '']);
}

export function merge(previous, fresh) {
	const existing = new Map((previous?.items || []).map((item) => [questionKey(item), item]));
	let nextId = Math.max(0, ...(previous?.items || []).map((item) => Number(item.id?.replace('Q-', '')) || 0));
	const current = fresh.map((item) => {
		const key = questionKey(item);
		const old = existing.get(key);
		existing.delete(key);
		if (!old) return { ...item, id: `Q-${String(++nextId).padStart(3, '0')}` };
		if (old.status === 'open') return { ...item, id: old.id };
		return { ...item, id: old.id, status: old.status, answer: old.answer || '', applied: old.applied, answeredAt: old.answeredAt, dismissedAt: old.dismissedAt };
	});
	return [...current, ...[...existing.values()].filter((item) => item.status !== 'open')];
}

// 预演和运行时共用归属判断。历史编号在不同模块间可重复，必须核对对象内容。
export function planLegacyQuestions(root, projectId, moduleIds, legacy = load(root, projectId)) {
	if (!legacy.items.length) return [];
	const modules = [...new Set(moduleIds)].map((id) => {
		const read = (kind) => readJsonSafeSync(path.join(root, 'artifacts', projectId, id, `${kind}.json`), { items: [] });
		const facts = read('facts').items;
		const states = read('states').items;
		const features = read('features').items;
		const bindings = read('bindings').items;
		const cases = read('cases').items;
		const points = read('points').items;
		const controls = new Set(bindings.filter((item) => item.kind === 'control').map((item) => item.subject?.name));
		const signals = new Set();
		for (const item of [...points, ...cases]) {
			for (const control of item.controls || []) controls.add(control.name);
			const text = [item.action, ...(Array.isArray(item.steps) ? item.steps : []), item.expected].join(' ');
			for (const match of text.matchAll(/[【\[]([^】\]]+)[】\]]/g)) controls.add(match[1]);
			for (const match of JSON.stringify(item).matchAll(/[A-Za-z][A-Za-z0-9_]+/g)) signals.add(match[0]);
		}
		return {
			id, controls, signals, facts, states, features, bindings,
			questions: load(root, projectId, id).items
		};
	});

	return legacy.items.map((question, index) => {
		const legacyId = `H-${crypto.createHash('sha256').update(JSON.stringify([
			question.id || index, questionKey(question), question.question
		])).digest('hex').slice(0, 16)}`;
		const recordedOwners = modules.filter((module) => module.questions.some((item) => item.id === legacyId));
		const candidates = recordedOwners.length ? recordedOwners : modules.filter((module) => {
			if (module.questions.some((item) => questionKey(item) === questionKey(question) && item.question === question.question)) return true;
			const text = question.question || '';
			switch (question.kind) {
				case 'fact': return module.facts.some((item) => question.ref === item.fact_id && item.statement
					&& text.includes(`「${item.statement.slice(0, 60)}」`));
				case 'state': return [...module.states, ...module.features].some((item) => question.ref === item.feature_id
					&& item.name && text.includes(`「${item.name}」`));
				case 'binding': return module.bindings.some((item) => question.ref === item.binding_id && question.subject === item.subject?.name);
				case 'control': return module.controls.has(question.subject);
				case 'signal': return module.signals.has(question.subject);
				default: return false;
			}
		});
		const owner = candidates.length === 1 ? candidates[0] : null;
		const existing = owner?.questions.find((item) => item.id === legacyId)
			|| owner?.questions.find((item) => questionKey(item) === questionKey(question) && item.question === question.question);
		const conflict = Boolean(existing && existing.status !== 'open' && question.status !== 'open'
			&& ['status', 'answer', 'applied'].some((key) => (existing[key] || '') !== (question[key] || '')));
		return { legacyId, question, candidates: candidates.map((item) => item.id), module: owner?.id ?? null, existing, conflict };
	});
}

export function projectQuestionView(document, plan, moduleId) {
	const items = [...document.items];
	for (const { legacyId, question, module, existing } of plan) {
		if (module !== moduleId) continue;
		if (!existing) items.push({ ...question, id: legacyId });
		else if (existing.status === 'open' && question.status !== 'open') {
			const i = items.findIndex((item) => item.id === existing.id);
			items[i] = { ...items[i], status: question.status, answer: question.answer, applied: question.applied,
				answeredAt: question.answeredAt, dismissedAt: question.dismissedAt };
		}
	}
	return { ...document, items };
}
