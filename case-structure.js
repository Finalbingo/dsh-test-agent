import { stepKey, stepDigest } from './steps.js';
import { surfaces, termsPattern, hasCapability } from './scope.js';
import { targetsSemanticallyEquivalent } from './numeric-audit.js';
import { normalizeQuoteText } from './quote-match.js';

/**
 * Structured cases: preparation, one action per step, and assertions that name
 * both the step that causes the result and the step that observes it. Anchors
 * are explicit and survive insertion/reordering because ids follow content.
 * The legacy strings (steps/expected/prepare_detail/restore_steps) are rendered
 * from these items so existing callers keep working.
 */
const text = (value) => String(value ?? '').trim();
const list = (value) => (Array.isArray(value) ? value : []).filter((item) => item && typeof item === 'object');

function allocateIds(items, prior, prefix) {
	const priorByKey = new Map();
	for (const entry of prior || []) {
		if (!entry?.text) continue;
		const key = stepKey(entry.text);
		if (!priorByKey.has(key)) priorByKey.set(key, []);
		priorByKey.get(key).push(entry);
	}
	const seen = new Map();
	const used = new Set();
	return items.map((item) => {
		const key = stepKey(item.text);
		const occurrence = seen.get(key) || 0;
		seen.set(key, occurrence + 1);
		const match = priorByKey.get(key)?.[occurrence];
		let id = match?.id && !used.has(match.id) ? match.id : `${prefix}${stepDigest(item.text)}`;
		let n = 2;
		while (used.has(id)) { id = `${prefix}${stepDigest(item.text)}-${n}`; n += 1; }
		used.add(id);
		return { ...item, id };
	});
}

export function conditionRange(condition) {
	const value = normalizeQuoteText(condition);
	const unit = '(%|[a-z]+(?:/[a-z]+)?)?';
	const match = new RegExp(`^([^<>=≤≥;,]+?)(<=|>=|[<>=≤≥])([+-]?\\d+(?:\\.\\d+)?)${unit}$`).exec(value);
	if (!match) return { key: value };
	const [, subject, operator, raw, measure = ''] = match;
	const limit = Number(raw);
	const min = /^[>≥=]/.test(operator) ? limit : -Infinity;
	const max = /^[<≤=]/.test(operator) ? limit : Infinity;
	const inclusive = /[=≤≥]/.test(operator);
	return { key: `区间/${subject}/${measure}`, min, max,
		minIncluded: min !== -Infinity && inclusive, maxIncluded: max !== Infinity && inclusive };
}

export function conditionsOverlap(a, b) {
	if (!a || !b) return true;
	if (a.min === undefined || b.min === undefined) return a.min === undefined && b.min === undefined && a.key === b.key;
	if (a.key !== b.key) return false;
	const start = Math.max(a.min, b.min), end = Math.min(a.max, b.max);
	if (start < end) return true;
	return start === end && [a, b].every((range) =>
		(start !== range.min || range.minIncluded) && (end !== range.max || range.maxIncluded));
}

export function conflictTarget(value) {
	const target = normalizeQuoteText(value).replace(/[。.!！]$/, '');
	const scalar = /^([+-]?\d+(?:\.\d+)?)\s*(%|[a-z]+(?:\/[a-z]+)?)?$/i.exec(target);
	if (scalar) return { family: `数值/${scalar[2] || ''}`, value: Number(scalar[1]) };
	const pair = [['开启', '关闭'], ['启用', '禁用'], ['通过', '拒绝'], ['true', 'false'], ['on', 'off'], ['显示', '隐藏']];
	const binary = pair.findIndex(([a, b]) => target === a || target === b);
	if (binary >= 0) return { family: `二元/${binary}`, value: target };
	const negative = /^(?:不再|不会|不应|不得|禁止|不)(.+)$/.exec(target);
	return { family: `极性/${negative?.[1] || target}`, value: !negative };
}

/** 同一观察槽（对象/信号/方向/协议类型/作用域/观察窗）上的互斥目标判定。 */
export function obligationConflictPairs(entries = []) {
	const pairs = [];
	const rows = entries.filter((entry) => entry && !entry.unresolved && !entry.blocking && entry.object && entry.target);
	const conditionOf = (entry) => String(entry.condition || '');
	const triggerOf = (entry) => String(entry.trigger || entry.trigger_ref || '');
	for (let i = 0; i < rows.length; i += 1) {
		for (let j = i + 1; j < rows.length; j += 1) {
			const a = rows[i], b = rows[j];
			const ta = conflictTarget(a.target), tb = conflictTarget(b.target);
			if (ta.value === tb.value) continue;
			const slotKey = (entry, target) => [entry.object, entry.kind, entry.signal || '', entry.direction || '',
				entry.scope || '', entry.variant_id || '', triggerOf(entry), entry.since || '', Number(entry.delay_s) || 0, Number(entry.frames) || 0]
				.map((v) => normalizeQuoteText(v)).concat(target.family);
			const ka = JSON.stringify(slotKey(a, ta)), kb = JSON.stringify(slotKey(b, tb));
			if (ka !== kb) continue;
			const ca = conditionRange(conditionOf(a)), cb = conditionRange(conditionOf(b));
			const overlap = conditionsOverlap(ca, cb);
			pairs.push({
				a: a.id || a.assertion_ref || a.object,
				b: b.id || b.assertion_ref || b.object,
				object: a.object,
				target_a: a.target,
				target_b: b.target,
				condition_a: conditionOf(a),
				condition_b: conditionOf(b),
				splittable: !overlap && Boolean(conditionOf(a) || conditionOf(b)),
				overlap
			});
		}
	}
	return pairs;
}

/**
 * @param raw model output for one case. Steps may be {key,text} or plain strings;
 *        assertions may reference step keys (`trigger`/`observe`) or stable ids.
 * @param point the source point, used for evidence and for the observation fallback.
 */
export function buildStructuredCase(raw, point, prior = null) {
	const rawSteps = Array.isArray(raw?.steps) ? raw.steps : [];
	const clean = (value) => stepKey(value);
	const stepInputs = rawSteps.map((step, index) => {
		if (typeof step === 'string') return { key: `step${index + 1}`, text: clean(step), role: 'action' };
		const loc = stepLocationFields(step);
		return { key: text(step.key) || `step${index + 1}`, text: clean(step.text), role: text(step.role) || 'action', ...loc };
	});
	const stepItems = allocateIds(stepInputs.filter((step) => step.text), prior?.step_items, 's-');
	const byKey = new Map(stepItems.map((step) => [step.key, step]));
	const byId = new Map(stepItems.map((step) => [step.id, step]));
	const resolve = (value) => byKey.get(text(value)) || byId.get(text(value)) || null;
	const findAssertion = (entry) => {
		const ref = text(entry.assertion_ref);
		const matches = (point?.expected_items || []).filter((candidate) => ref
			? candidate.id === ref
			: candidate.object === text(entry.object) && (!entry.kind || candidate.kind === entry.kind));
		return matches.length === 1 ? matches[0] : null;
	};
	const evidenceFor = (entry, origin) => origin?.quote
		? [point?.source?.evidence_id, point?.source?.location, origin.quote].filter(Boolean).join(' · ')
		: text(entry.evidence_ref) || point?.source?.quote || '';

	const rawExpected = list(raw?.expected_items);
	const expectedInputs = rawExpected.map((entry, index) => {
		const origin = findAssertion(entry);
		const trigger = resolve(entry.trigger ?? entry.trigger_step_id ?? entry.trigger_step);
		const observe = resolve(entry.observe ?? entry.step_id ?? entry.observe_step);
		const composed = `${text(entry.object)}：${text(entry.target)}`;
		const inferredSince = (!origin && (Number(entry.delay_s) || 0) > 0 && !text(entry.since))
			? (/(?:自|从)([^\n，,。；;]{2,14}?)(?:起|后)/.exec(`${entry.target || ''} ${point?.expected || ''} ${point?.action || ''}`)?.[1]?.trim() || '状态改变')
			: '';
		const unresolvedText = text(entry.unresolved) || text(origin?.unresolved) || text(entry.gap);
		const rawDelay = Number(entry.delay_s) || 0;
		const rawSince = text(origin?.since) || text(entry.since) || inferredSince;
		const timingUnproven = rawDelay > 0 && !rawSince;
		return {
			key: text(entry.key) || `e${index + 1}`,
			assertion_ref: text(entry.assertion_ref) || origin?.id || '',
			text: entry.text ? stepKey(entry.text) : composed,
			object: text(entry.object),
			target: text(entry.target),
			kind: text(entry.kind) || 'ui_immediate',
			trigger_key: trigger?.key || text(entry.trigger ?? entry.trigger_step_id),
			observe_key: observe?.key || text(entry.observe ?? entry.step_id),
			evidence_ref: evidenceFor(entry, origin),
			frames: Number(entry.frames) || 0,
			since: rawSince,
			delay_s: rawDelay,
			signal: text(entry.signal),
			condition: text(entry.condition) || text(origin?.condition) || text(point?.condition) || '',
			scope: text(entry.scope) || text(origin?.scope) || text(point?.scope) || '',
			variant_id: text(entry.variant_id) || text(origin?.variant_id) || '',
			gap: unresolvedText,
			blocking: Boolean(entry.blocking || origin?.blocking),
			timingUnproven
		};
	});
	const unresolvedExpected = expectedInputs.filter((entry) => entry.gap || entry.blocking);
	const executableExpected = expectedInputs.filter((entry) => !(entry.gap || entry.blocking));
	const expectedItems = allocateIds(executableExpected.filter((entry) => entry.text), prior?.expected_items, 'e-').map((entry) => {
		const observe = byKey.get(entry.observe_key);
		const trigger = byKey.get(entry.trigger_key);
		const readOnly = entry.kind === 'state_observation' || entry.kind === 'static';
		const anchorGap = !observe ? `观察锚点未解析：observe=${entry.observe_key || '空'}`
			: !trigger && !readOnly ? `触发锚点未解析：trigger=${entry.trigger_key || '空'}` : '';
		return {
			id: entry.id, assertion_ref: entry.assertion_ref, text: entry.text, object: entry.object, target: entry.target, kind: entry.kind,
			trigger_step_id: trigger?.id || '', trigger_step_index: trigger ? stepItems.indexOf(trigger) + 1 : 0,
			step_id: observe?.id || '', step_index: observe ? stepItems.indexOf(observe) + 1 : 0,
			evidence_ref: entry.evidence_ref, frames: entry.frames,
			since: entry.timingUnproven ? '' : entry.since, delay_s: entry.timingUnproven ? 0 : entry.delay_s, signal: entry.signal,
			...(entry.condition ? { condition: entry.condition } : {}),
			...(entry.scope ? { scope: entry.scope } : {}),
			...(entry.variant_id ? { variant_id: entry.variant_id } : {}),
			...(entry.timingUnproven ? { timing_gap: true } : {}),
			unresolved: [entry.gap, anchorGap].filter(Boolean).join('；')
		};
	}).map(withSourceGaps);

	const prepareItems = allocateIds(list(raw?.prepare_items).map((entry, index) => {
		const object = text(entry.object);
		const channel = point?.protocol_readbacks?.[object];
		const readBack = text(entry.read_back);
		const reference = channel && readBack.includes(object) && STEP_READ.test(readBack)
			&& !/0x[0-9a-f]+|报文|无法读回|不执行/i.test(readBack) ? `在原始采集记录中读取报文 ${channel.message}(${channel.message_id})。 ` : '';
		return {
			key: text(entry.key) || `p${index + 1}`, text: text(entry.text), object,
			target: text(entry.target), establish: text(entry.establish), read_back: reference + readBack,
			on_failure: text(entry.on_failure) || '无法建立或读回则停止本例'
		};
	}).filter((entry) => entry.text), prior?.prepare_items, 'p-');
	const restoreItems = allocateIds(list(raw?.restore_items).map((entry, index) => ({
		key: text(entry.key) || `r${index + 1}`, text: text(entry.text),
		baseline: text(entry.baseline), read_back: text(entry.read_back), on_failure: text(entry.on_failure) || '记录未恢复项并停止后续依赖该基线的用例'
	})).filter((entry) => entry.text), prior?.restore_items, 'r-');

	const firstProtocolRead = prepareItems.findIndex((entry) => {
		const channel = point?.protocol_readbacks?.[entry.object];
		return channel && entry.read_back.includes(channel.message_id) && readsCapture(entry.read_back);
	});
	if (firstProtocolRead >= 0 && ![...prepareItems.map((entry) => entry.establish || entry.text), ...stepItems.map((step) => step.text)]
		.some((operation) => START_CAPTURE.test(operation) || STOP_CAPTURE.test(operation))) {
		const prepareText = '在采集工具中启动被动采集';
		prepareItems.splice(firstProtocolRead, 0, {
			id: `p-${stepDigest(prepareText)}`, key: 'capture-session', object: '被动采集会话', text: prepareText,
			target: '正在记录', establish: prepareText,
			read_back: '在采集工具状态栏确认会话正在记录，记录会话标识。', on_failure: '无法确认采集已开始则停止本例'
		});
		if (!restoreItems.some((entry) => STOP_CAPTURE.test(entry.text))) {
			const restoreText = '在采集工具中停止本例采集并保存记录';
			restoreItems.push({
				id: `r-${stepDigest(restoreText)}`, key: 'capture-session', text: restoreText, baseline: '恢复到启动采集前',
				read_back: '确认本例会话已停止，并核对保存的记录可打开。', on_failure: '记录失败，保留可用记录供复核'
			});
		}
	}

	const item = {
		step_items: stepItems.map((step, index) => ({ id: step.id, key: step.key, text: step.text, index: index + 1, role: step.role, anchor: `S${String(index + 1).padStart(2, '0')}`, ...stepLocationFields(step) })),
		expected_items: expectedItems,
		prepare_items: prepareItems,
		restore_items: restoreItems,
		// 阻断缺口项：保留原文与理由，但不冒充可执行判据，也不占观察步骤。
		deferred_items: allocateIds([
			...list(raw?.deferred_items).map((entry) => {
				const origin = findAssertion(entry);
				return { entry, origin, isolated: false };
			}),
			...unresolvedExpected.map((entry) => {
				const origin = findAssertion(entry);
				return { entry: { ...entry, unresolved: entry.gap || origin?.unresolved || '原文未给出可判定条件' }, origin, isolated: true };
			}),
			...expectedItems.filter((entry) => entry.timing_gap).map((entry) => ({
				entry: { assertion_ref: '', auxiliary: true, object: entry.object, target: entry.target, kind: entry.kind,
					evidence_ref: entry.evidence_ref, unresolved: `时限 ${entry.since || ''} 起点缺失，计时待裁决` },
				origin: null, isolated: true, timing: true
			}))
		].map(({ entry, origin, isolated }, index) => {
			const assertionRef = text(entry.assertion_ref);
			return {
				key: text(entry.key) || `d${index + 1}`,
				assertion_ref: assertionRef || origin?.id || '',
				text: `${text(entry.object)}：${text(entry.target)}`,
				object: text(entry.object), target: text(entry.target), kind: text(entry.kind) || origin?.kind || 'ui_feedback',
				evidence_ref: evidenceFor(entry, origin),
				frames: Number(entry.frames) || origin?.frames || 0,
				since: origin ? text(origin.since) : text(entry.since),
				delay_s: Number(entry.delay_s) || origin?.delay_s || 0,
				unresolved: text(entry.unresolved) || origin?.unresolved || '原文未给出可判定的观察对象或门限',
				...(entry.auxiliary ? { auxiliary: true } : {}),
				...(isolated ? { isolated_from_expected: true } : {})
			};
		}).filter((entry) => entry.object), prior?.deferred_items, 'd-')
	};
	renderLegacyFields(item, raw, point);
	return item;
}

/** Old callers read strings; render them from the structured items, never the reverse. */
export function renderLegacyFields(item, raw = {}, point = null) {
	const stepPositions = new Map();
	item.steps = (item.step_items || []).map((step, index) => {
		step.index = index + 1;
		step.anchor = `S${String(step.index).padStart(2, '0')}`;
		stepPositions.set(step.id, step.index);
		return `${step.anchor}. ${step.text}`;
	});
	for (const entry of item.expected_items || []) {
		entry.step_index = stepPositions.get(entry.step_id) || 0;
		entry.trigger_step_index = stepPositions.get(entry.trigger_step_id) || 0;
	}
	item.expected = '';
	item.expected = renderAuthoritativeExpected(item);
	if (!item.expected && item.needs_clarification && item.deferred_items?.length) {
		item.expected = `待确认（原文未明确具体表现）：${item.deferred_items.map((entry) => entry.unresolved).join('；')}`;
	}
	item.prepare_detail = (item.prepare_items || []).map((entry, index) => `${index + 1}. ${entry.text}`).join('\n') || text(raw.prepare_detail) || text(point?.condition);
	item.restore_steps = (item.restore_items || []).map((entry) => entry.text);
	if (!item.restore_steps.length && Array.isArray(raw.restore_steps)) item.restore_steps = raw.restore_steps.map(text).filter(Boolean);
	item.precondition = text(raw.precondition) || text(item.precondition) || text(point?.condition);
	return item;
}

const normDisplayTxt = (s) => String(s || '').normalize('NFKC').replace(/^S\d+(?:[-.]\d+)*\.?\s*/i, '').replace(/^\d+[.、)]\s*/, '').replace(/[\s，,。；;：:、()（）【】[\]「」"'！!？?]/g, '').toLowerCase();

function stripObjectPrefix(line, objName) {
	const obj = String(objName || '').trim();
	if (!obj) return String(line || '').trim();
	const escaped = obj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const re = new RegExp(`^\\s*${escaped}\\s*[:：]?\\s*`, 'i');
	if (re.test(line)) return String(line).replace(re, '').trim();
	const objNorm = normDisplayTxt(obj);
	if (objNorm && normDisplayTxt(line).startsWith(objNorm)) {
		// 处理对象与目标之间存在标点/空格变体的情况
		const idx = String(line).toLowerCase().indexOf(obj.toLowerCase());
		if (idx >= 0) return String(line).slice(idx + obj.length).replace(/^[\s:：]+/, '').trim();
	}
	return String(line || '').trim();
}

/**
 * 确定性渲染单条结构化判据的权威正文（R1.1-01）：
 * 权威语义严格来自结构化字段 object / target / delay_s，绝不返回可能夹带未验证自由文本的 entry.text；
 * 仅当缺少结构化 target（历史简化结构）时回退 entry.text，独立备注应存放于 entry.note。
 */
export function renderAuthoritativeAssertionBody(entry) {
	if (!entry || typeof entry !== 'object') return '';
	const obj = text(entry.object);
	const tgt = text(entry.target);
	const rawText = text(entry.text);
	if (!tgt) return rawText || obj;
	const base = obj ? `${obj}：${tgt}` : tgt;
	if (entry.delay_s && !String(base).includes(String(entry.delay_s))) {
		return `${base}（≤${entry.delay_s}s）`;
	}
	return base;
}

/** 确定性渲染结构化用例的权威预期文本（仅对含 expected_items 的结构化用例生效，同步骤动态递增序号）。 */
export function pendingAssertions(item) {
	return [...(item?.deferred_items || []), ...(item?.expected_items || []).filter((entry) => entry.unresolved)];
}

export function renderAuthoritativeExpected(item) {
	if (!Array.isArray(item?.expected_items) || !item.expected_items.length) return String(item?.expected || '');
	const stepPositions = new Map((item.step_items || []).map((s, idx) => [s.id, idx + 1]));
	const perStepCounter = new Map();
	return item.expected_items.filter((entry) => !entry.unresolved).map((entry) => {
		const idx = entry.step_index || stepPositions.get(entry.step_id) || 0;
		const anchor = idx ? `S${String(idx).padStart(2, '0')}` : 'S00';
		const seq = (perStepCounter.get(anchor) || 0) + 1;
		perStepCounter.set(anchor, seq);
		return `${anchor}-${seq}. ${renderAuthoritativeAssertionBody(entry)}`;
	}).join('\n');
}

/** 确定性渲染结构化用例的权威步骤文本。 */
export function renderAuthoritativeSteps(item) {
	if (!Array.isArray(item?.step_items) || !item.step_items.length) return Array.isArray(item?.steps) ? item.steps.slice() : [];
	return item.step_items.map((step, index) => `S${String(index + 1).padStart(2, '0')}. ${text(step.text)}`);
}

/** 确定性渲染结构化用例的权威恢复步骤。 */
export function renderAuthoritativeRestore(item) {
	if (!Array.isArray(item?.restore_items) || !item.restore_items.length) return Array.isArray(item?.restore_steps) ? item.restore_steps.slice() : [];
	return item.restore_items.map((entry) => text(entry.text)).filter(Boolean);
}

/**
 * 校验结构化字段与展示文本之间是否存在语义漂移或冲突（R02，零业务硬编码）：
 * - 历史非结构化用例（无 expected_items 且无 step_items）安全跳过。
 * - 检查 expected vs expected_items（含开启/关闭、数字单位、方向、多判据缺失）；
 * - 检查 steps vs step_items（步骤数量与顺序错位）；
 * - 检查 restore_steps vs restore_items（恢复内容漂移）。
 */
export function auditStructuredDisplayDrift(item, options = {}) {
	const findings = [];
	const expItems = Array.isArray(item?.expected_items) ? item.expected_items : [];
	const stepItems = Array.isArray(item?.step_items) ? item.step_items : [];
	const restoreItems = Array.isArray(item?.restore_items) ? item.restore_items : [];
	const isStructured = Boolean(item?.structured || expItems.length || stepItems.length);
	if (!isStructured) return findings;

	// 1. 预期展示文本及 entry.text 与结构化字段对账（R1.1-01：严格一对一消费行，检查 entry.text 冲突与多判据顺序）
	if (expItems.length > 0) {
		const activeItems = expItems.filter((e) => !e?.unresolved);
		for (let i = 0; i < activeItems.length; i += 1) {
			const entry = activeItems[i];
			const eqOpts = {
				obligationId: entry.obligation_id || entry.assertion_ref || entry.id || '',
				evidenceVersion: entry.evidence_version || options.evidenceVersion || '',
				object: entry.object || '',
				kind: entry.kind || '',
				delay_s: entry.delay_s ?? '',
				since: entry.since || '',
				signal: entry.signal || '',
				direction: entry.direction || '',
				contentDigest: entry.content_digest,
				equivalenceDecisions: options.equivalenceDecisions
			};
			// 1a. 先校验 entry.text 自身不得与权威结构化字段（target / delay_s）冲突（严禁括号补充说明绕过）
			const authBody = renderAuthoritativeAssertionBody(entry);
			const authNoObj = stripObjectPrefix(authBody, entry.object);
			if (text(entry.text) && text(entry.target)) {
				const textNoObj = stripObjectPrefix(entry.text, entry.object);
				const eqText = targetsSemanticallyEquivalent(entry.target, textNoObj, eqOpts);
				const eqAuth = eqText.ok || !authNoObj ? eqText : targetsSemanticallyEquivalent(authNoObj, textNoObj, eqOpts);
				if (!eqText.ok && !eqAuth.ok && normDisplayTxt(textNoObj) !== normDisplayTxt(entry.target) && normDisplayTxt(textNoObj) !== normDisplayTxt(authNoObj)) {
					findings.push({
						code: 'DISPLAY_DRIFT_EXPECTED_TEXT',
						at: `expected_items[${entry.id || i}].text`,
						message: `判据 ${entry.id || i} 的派生 text「${entry.text}」与权威 target「${entry.target}」冲突（${eqText.reason}）`
					});
				}
			}
		}
		if (text(item?.expected)) {
			const lines = String(item.expected).split(/\r?\n/).map((l) => l.replace(/^S\d+(?:[-.]\d+)*\.?\s*/i, '').replace(/^\d+[.、)]\s*/, '').trim()).filter(Boolean);
			// 旧版会同时展示未决判据，只有原位置及内容都吻合才剔除对应行。
			const legacyAligned = lines.length === expItems.length && lines.length > activeItems.length
				&& expItems.every((entry, index) => !entry.unresolved ||
					[entry.text, renderAuthoritativeAssertionBody(entry)].some((value) => normDisplayTxt(value) === normDisplayTxt(lines[index])));
			const rawLines = legacyAligned ? lines.filter((_, index) => !expItems[index].unresolved) : lines;
			if (rawLines.length !== activeItems.length && !(activeItems.length === 0 && /^待确认/.test(item.expected))) {
				findings.push({
					code: 'DISPLAY_DRIFT_EXPECTED',
					at: 'expected',
					message: `预期展示文本有 ${rawLines.length} 条，与可执行判据 ${activeItems.length} 条不一致`
				});
			} else {
				const usedIndices = new Set();
				for (let i = 0; i < activeItems.length; i += 1) {
					const entry = activeItems[i];
					const lineIdx = usedIndices.has(i) ? rawLines.findIndex((_, idx) => !usedIndices.has(idx)) : i;
					const line = lineIdx >= 0 ? rawLines[lineIdx] : '';
					if (!line) {
						findings.push({ code: 'DISPLAY_DRIFT_EXPECTED', at: `expected_items[${entry.id || i}]`, message: `预期展示文本缺少判据 ${entry.object || entry.id}` });
						continue;
					}
					usedIndices.add(lineIdx);
					// 若 entry 缺少结构化 target/object（历史简化结构），直接以 entry.text 对账
					if (!text(entry.target) && text(entry.text)) {
						if (normDisplayTxt(line) !== normDisplayTxt(entry.text)) {
							findings.push({
								code: 'DISPLAY_DRIFT_EXPECTED',
								at: `expected_items[${entry.id || i}]`,
								message: `结构化判据「${entry.text}」与展示文本「${line}」冲突`
							});
						}
						continue;
					}
					// 若展示行与合法的 entry.text 一致（且前面 1a 已验证 entry.text 与 target 无冲突），直接放行
					if (text(entry.text) && normDisplayTxt(line) === normDisplayTxt(entry.text)) {
						continue;
					}
					// 若其它未消费行包含了当前对象名而当前行不包含（可能存在多判据顺序交换），或当前行含另一判据对象名，则报错
					const objNorm = normDisplayTxt(entry.object);
					const anotherLineHasObj = objNorm && !normDisplayTxt(line).includes(objNorm)
						&& rawLines.some((rl, rIdx) => rIdx !== lineIdx && !usedIndices.has(rIdx) && normDisplayTxt(rl).includes(objNorm));
					const lineMatchesOtherObj = objNorm && !normDisplayTxt(line).includes(objNorm)
						&& activeItems.some((other, oIdx) => oIdx !== i && normDisplayTxt(other.object) && normDisplayTxt(line).includes(normDisplayTxt(other.object)));
					if (anotherLineHasObj || lineMatchesOtherObj) {
						findings.push({
							code: 'DISPLAY_DRIFT_EXPECTED',
							at: `expected_items[${entry.id || i}]`,
							message: `预期第 ${i + 1} 行「${line}」与第 ${i + 1} 条判据对象「${entry.object}」不匹配（可能存在多判据顺序交换或错位）`
						});
						continue;
					}
					const lineNoObj = stripObjectPrefix(line, entry.object);
					const authNoObj = stripObjectPrefix(renderAuthoritativeAssertionBody(entry), entry.object);
					const eqOpts = {
						obligationId: entry.obligation_id || entry.assertion_ref || entry.id || '',
						evidenceVersion: entry.evidence_version || options.evidenceVersion || '',
						object: entry.object || '',
						kind: entry.kind || '',
						delay_s: entry.delay_s ?? '',
						since: entry.since || '',
						signal: entry.signal || '',
						direction: entry.direction || '',
						contentDigest: entry.content_digest,
						equivalenceDecisions: options.equivalenceDecisions
					};
					const eq = targetsSemanticallyEquivalent(entry.target, lineNoObj, eqOpts);
					const eqAuth = eq.ok || !authNoObj ? eq : targetsSemanticallyEquivalent(authNoObj, lineNoObj, eqOpts);
					if (!eq.ok && !eqAuth.ok) {
						findings.push({
							code: 'DISPLAY_DRIFT_EXPECTED',
							at: `expected_items[${entry.id || i}]`,
							message: `结构化判据「${entry.object}:${entry.target}」与展示文本「${line}」冲突（${eq.reason}）`
						});
					}
				}
			}
		}
	}

	// 2. 操作步骤与 step_items 对账
	const rawSteps = Array.isArray(item?.steps) ? item.steps : [];
	if (stepItems.length > 0 && rawSteps.length > 0) {
		if (rawSteps.length !== stepItems.length) {
			findings.push({
				code: 'DISPLAY_DRIFT_STEPS',
				at: 'steps',
				message: `步骤展示数量（${rawSteps.length}）与结构化步骤（${stepItems.length}）不一致`
			});
		} else {
			for (let i = 0; i < stepItems.length; i += 1) {
				if (normDisplayTxt(rawSteps[i]) !== normDisplayTxt(stepItems[i].text)) {
					findings.push({
						code: 'DISPLAY_DRIFT_STEPS',
						at: `steps[${i}]`,
						message: `步骤 ${i + 1} 展示文本与结构化 step_items 不一致或发生错位`
					});
					break;
				}
			}
		}
	}

	// 3. 恢复步骤与 restore_items 对账
	const rawRestore = Array.isArray(item?.restore_steps) ? item.restore_steps.filter((s) => text(s)) : [];
	if (restoreItems.length > 0 && rawRestore.length > 0) {
		if (rawRestore.length !== restoreItems.length) {
			findings.push({
				code: 'DISPLAY_DRIFT_RESTORE',
				at: 'restore_steps',
				message: `恢复展示数量（${rawRestore.length}）与结构化 restore_items（${restoreItems.length}）不一致`
			});
		} else {
			for (let i = 0; i < restoreItems.length; i += 1) {
				if (normDisplayTxt(rawRestore[i]) !== normDisplayTxt(restoreItems[i].text)) {
					findings.push({
						code: 'DISPLAY_DRIFT_RESTORE',
						at: `restore_steps[${i}]`,
						message: `恢复步骤 ${i + 1} 展示文本与结构化 restore_items 冲突`
					});
					break;
				}
			}
		}
	}
	return findings;
}

/**
 * Hard anchor rules. A result judged before its cause, an anchor that points at
 * a missing step, or an assertion without an object/target is a defect, not a
 * warning: it is exactly what made the previous batch unexecutable.
 */
/** 来源没写帧数就是缺口，由系统按原文落章，不依赖模型自觉，也不编一个帧数。 */
export function withSourceGaps(entry) {
	if (entry.kind !== 'can_request' || entry.frames || /帧/.test(entry.unresolved || '')) return entry;
	return { ...entry, unresolved: [entry.unresolved, '原文未给出连续帧数要求'].filter(Boolean).join('；') };
}

/** 步骤必须自带地点：换一个人拿到用例不需要再问「在哪做」。 */
const STEP_READ = /(观察|读取|检查|确认|核对|识别|记录|查看|比对|对比)/;
const START_CAPTURE = /(?:启动|开启|开始).{0,12}(?:采集|录制|记录)|确认.{0,16}(?:采集|会话).{0,14}(?:记录中|正在记录)|使用.{0,12}(?:现有|已有)采集会话/;
const STOP_CAPTURE = /(?:停止|关闭|结束).{0,10}(?:采集|录制)/;
const readsCapture = (value) => /(?:原始采集记录|实时采集|实时报文列表).{0,14}(?:读取|读回|复核|确认)/.test(value)
	&& !/无法读回|不执行/.test(value);
const GENERIC_PLACE = ['页面', '界面', '面板', '屏幕', '屏', '栏', '弹窗', '弹层', '桌面', '文档', '表格', '原文', 'PRD', '设计稿', '配图', '采集', '工具', '设备', '台架', '整车', '整机', '主机', '硬件', 'Tab', '页签', '标签页', '选项', '卡片', '抽屉', '列表', '菜单', '测试环境', '电源', '硬线', '接线口', '接口', '端口', '卡槽', '实车', '车辆', '道路', '开关', '按键'];
const PROTOCOL_PLACE = ['CAN', 'CANoe', 'DBC', '诊断'];
const VAGUE_PAGE_RE = /^(?:当前页|对应页|本页|该页|此页|上一页|下一页|原页)$/;
const VAGUE_PLACE_PHRASE_RE = /^(?:此处|该处|本处|原处|某处|多处|各处|对应处|上述处|当前处)$/;
function hasNamedPage(value) {
	for (const m of String(value || '').matchAll(/[\u4e00-\u9fffA-Za-z0-9_-]{2,14}页(?![签面])/g)) {
		const token = m[0].replace(/^(?:在|于|进入|打开|切换至|切换到|返回|退出)+/, '');
		if (token.length >= 3 && !VAGUE_PAGE_RE.test(token)) return true;
	}
	return false;
}
function hasNamedPlacePhrase(value) {
	for (const m of String(value || '').matchAll(/在([\u4e00-\u9fffA-Za-z0-9_-]{2,16})处/g)) {
		const phrase = `${m[1]}处`;
		if (!VAGUE_PLACE_PHRASE_RE.test(phrase)) return true;
	}
	return false;
}
const stepPlace = () => termsPattern([...GENERIC_PLACE, ...surfaces(), ...(hasCapability('protocol') ? PROTOCOL_PLACE : []), ...(hasCapability('bench') ? ['台架'] : [])]);

// 通用外部事件/系统级动作与页面跳转/悬空指代识别（B1-Q06：禁止业务硬编码）
const EXTERNAL_EVENT_STEP_RE = /(?:上电|下电|断电|开机|关机|断电重启|重启|休眠|唤醒|点火|熄火|锁车|解锁|挂入.{0,4}挡|换挡|进入倒车|退出倒车|拔出|插入|插拔|断开连接|重新连接|接入.{0,8}(?:设备|电源|线束)|指令源下发|外部.{0,8}(?:控制|触发|输入|设备)|在?(?:手机端|移动端|对端(?:设备)?|外部设备).{0,18}(?:拨打|发起|来电|呼入|接听|挂断|拒接|拒绝|开启|关闭|允许|断开|配对|连接|发送|切换)|等待\s*\d+|静置\s*\d+|保持.{0,8}状态)/;
const PAGE_TRANSITION_RE = /(?:进入|打开|跳转|切换至|切换到|返回|退出|关闭.{0,6}(?:弹窗|弹层|页面|界面|窗口))/;
const DANGLING_REF_RE = /(?:该按钮|此按钮|该开关|此开关|该选项|此选项|该控件|此控件|对应按钮|对应选项|上述按钮|上述选项|点击该|点击此|操作该|操作此)/;
const DEVICE_SWITCH_RE = /(?:手机端|移动端|对端设备|外部设备|车机端|本机)/;

const LOCATION_FIELD_TYPES = { location: 'page', surface: 'surface', channel: 'channel', tool: 'tool' };
const FORGED_LOCATION_RE = /^(?:位置|地点|地方|这里|那里|此处|该处|本处|原处|某处|多处|各处|对应处|上述处|当前处|当前页|对应页|本页|该页|此页|上一页|下一页|原页|未知|待定|无|none|null|undefined|n\/a|na|随便|任意|某|xxx)$/i;

function stepLocationFields(step) {
	if (!step || typeof step !== 'object') return {};
	const out = {};
	for (const field of Object.keys(LOCATION_FIELD_TYPES)) {
		if (step[field] === undefined) continue;
		// 保留原始类型用于校验，不用布尔/对象等非字符串冒充定位来源。
		out[field] = step[field];
	}
	for (const field of ['location_type', 'location_ref', 'location_evidence_ref', 'source_ref']) {
		if (step[field] !== undefined && step[field] !== null && step[field] !== '') out[field] = step[field];
	}
	return out;
}

function locationValueValid(value) {
	if (typeof value !== 'string') return false;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 80 || /[\r\n\t\0]/.test(trimmed)) return false;
	if (FORGED_LOCATION_RE.test(trimmed) || VAGUE_PAGE_RE.test(trimmed) || VAGUE_PLACE_PHRASE_RE.test(trimmed)) return false;
	// 仅由泛化地点词组成（如“页面”“设备”“工具”）不构成定位。
	if (GENERIC_PLACE.some((word) => trimmed === word) || /^[【】\[\]（）()\s、，,。;；:：\-_/]+$/.test(trimmed)) return false;
	return true;
}

function locationMentionedIn(value, body) {
	const hay = String(body || '').toLowerCase();
	const needle = String(value || '').trim().toLowerCase();
	if (!needle) return false;
	if (hay.includes(needle)) return true;
	// 允许中英文简称：至少连续 2 个汉字/字母数字片段命中，排除只命中泛化词。
	const chunks = needle.match(/[\u4e00-\u9fff]{2,}|[a-z0-9]{3,}/g) || [];
	return chunks.length > 0 && chunks.some((chunk) => !GENERIC_PLACE.some((word) => chunk === String(word).toLowerCase()) && hay.includes(chunk));
}

/**
 * 规范化步骤的结构化位置字段。无字段返回 null；有字段但非字符串/空泛/无来源/与正文冲突返回 {invalid, reason}。
 * 空串/纯空白视为未提供，绝不当成通行证。
 */
export function normalizeStepLocation(step, { body = '', allowedRefs = [] } = {}) {
	const fields = stepLocationFields(step);
	const keys = Object.keys(fields).filter((key) => LOCATION_FIELD_TYPES[key]);
	if (!keys.length) return null;
	const nonEmpty = [];
	for (const key of keys) {
		const value = fields[key];
		if (typeof value === 'string' && value.trim() === '') continue;
		if (value === null || value === undefined) continue;
		if (!locationValueValid(value)) return { invalid: true, reason: `结构化位置字段 ${key} 为空泛、伪造或非法类型`, field: key };
		if (fields.location_type && typeof fields.location_type === 'string' && fields.location_type.trim() && LOCATION_FIELD_TYPES[key] !== fields.location_type.trim() && key === keys[0]) {
			// location_type 仅作说明，不信任其覆盖字段类型；不因此阻断正文匹配的合法位置。
		}
		nonEmpty.push({ key, value: value.trim(), type: LOCATION_FIELD_TYPES[key] });
	}
	if (!nonEmpty.length) return null;
	const primary = nonEmpty[0];
	const textBody = String(body || step.text || '').trim();
	const ref = text(fields.location_ref || fields.location_evidence_ref || fields.source_ref || step?.evidence_ref);
	const mentioned = nonEmpty.some((entry) => locationMentionedIn(entry.value, textBody));
	let refAllowed = false;
	if (ref) {
		const refs = [...new Set((allowedRefs || []).map(text).filter(Boolean))];
		refAllowed = refs.length > 0 && refs.some((allowed) => allowed.includes(ref) || ref.includes(allowed));
	}
	if (ref && !refAllowed) {
		return { invalid: true, reason: `结构化位置「${primary.value}」的来源引用「${ref}」不在当前允许锚点内`, field: primary.key };
	}
	if (!mentioned && !refAllowed) {
		return { invalid: true, reason: `结构化位置「${primary.value}」既未在步骤正文出现，也没有可核验的来源引用`, field: primary.key };
	}
	// 文本与结构冲突：正文已写出另一处明确地点，或跨设备指向不一致。
	const bodyHasPlace = stepPlace().test(textBody) || hasNamedPage(textBody) || hasNamedPlacePhrase(textBody);
	if (bodyHasPlace && !mentioned) {
		return { invalid: true, reason: `结构化位置「${primary.value}」与步骤正文写明的执行位置冲突`, field: primary.key };
	}
	const DEVICE_TOKEN = /手机端|移动端|对端设备|外部设备|车机端|本机/g;
	const bodyDevices = textBody.match(DEVICE_TOKEN) || [];
	const locDevices = primary.value.match(DEVICE_TOKEN) || [];
	if (locDevices.length && bodyDevices.length && !locDevices.some((d) => bodyDevices.includes(d))) {
		return { invalid: true, reason: `结构化位置「${primary.value}」与正文设备不一致`, field: primary.key };
	}
	return {
		valid: true,
		value: primary.value,
		values: nonEmpty.map((entry) => entry.value),
		type: primary.type,
		ref,
		fields: Object.fromEntries(nonEmpty.map((entry) => [entry.key, entry.value])),
		mentioned
	};
}

function allowedRefsForItem(item) {
	const refs = [];
	const collect = (value) => {
		if (typeof value === 'string' && value.trim()) refs.push(value.trim());
	};
	collect(item?.source_reference);
	for (const entry of item?.expected_items || []) collect(entry?.evidence_ref);
	for (const entry of item?.deferred_items || []) collect(entry?.evidence_ref);
	for (const entry of item?.prepare_items || []) collect(entry?.read_back);
	return refs;
}

/**
 * 评估单步的执行/观察地点语义（B1-Q06）：
 * 返回三档结论：clear（明确具备定位条件）| ambiguous（存在疑义需人工复核）| missing（确实缺少必要定位信息）。
 * 严禁跨页面跳转后继承旧页面、跨设备沿用旧上下文或放行悬空指代。
 */
export function evaluateStepLocation(step, index, steps = [], item = null, cachedPlaceRe = null) {
	const body = String(step?.text || '').trim();
	if (!body) return { status: 'clear', reason: '空步骤跳过' };
	// 1. 显式结构化定位字段：必须有合法类型/值、可核验来源且与正文无冲突；空串视为未提供，伪造值 fail-closed。
	const structured = normalizeStepLocation(step, { body, allowedRefs: allowedRefsForItem(item) });
	if (structured?.invalid) {
		return { status: 'ambiguous', reason: `${structured.reason}，需人工复核` };
	}
	if (structured?.valid) {
		return { status: 'clear', reason: `结构化位置字段明确：${structured.value}` };
	}
	const placeRe = cachedPlaceRe || stepPlace();
	const hasPlace = (s) => placeRe.test(s) || hasNamedPage(s) || hasNamedPlacePhrase(s);
	// 2. 存在多位置歧义或悬空指代（即使表面含词也需人工复核）
	const hasExplicitPlace = hasPlace(body);
	const hasBracketTarget = /【[^】]+】/.test(body);
	const hasSignalTarget = /[A-Z][A-Za-z0-9]*_[A-Za-z0-9_]+|0x[0-9A-Fa-f]{3}/.test(body);
	if (DANGLING_REF_RE.test(body) && !hasBracketTarget && !hasSignalTarget) {
		return { status: 'ambiguous', reason: '存在悬空控件指代且未写明具体控件名称，需人工复核' };
	}
	if (hasExplicitPlace) {
		return { status: 'clear', reason: '步骤文本已明确页面/工具位置' };
	}
	// 3. 外部事件或系统级动作不强求界面地点
	if (step?.role !== 'observe' && EXTERNAL_EVENT_STEP_RE.test(body)) {
		return { status: 'clear', reason: '外部事件或系统级动作，无需界面位置' };
	}
	// 4. 向前安全查找唯一可继承的同页面上下文
	let inheritedFrom = -1;
	let transitionCrossed = false;
	let deviceSwitched = false;
	const curDevice = DEVICE_SWITCH_RE.exec(body)?.[0] || '';
	for (let i = index - 1; i >= 0; i -= 1) {
		const prev = steps[i];
		const prevBody = String(prev?.text || '').trim();
		const prevDevice = DEVICE_SWITCH_RE.exec(prevBody)?.[0] || '';
		if (curDevice && prevDevice && curDevice !== prevDevice) {
			deviceSwitched = true;
			break;
		}
		if (PAGE_TRANSITION_RE.test(prevBody) && !hasPlace(prevBody)) {
			transitionCrossed = true;
			break;
		}
		const prevStructured = normalizeStepLocation(prev, { body: prevBody, allowedRefs: allowedRefsForItem(item) });
		if (prevStructured?.valid || hasPlace(prevBody)) {
			// 若前序这一步本身发生了页面跳转，而当前步没有新地点，则存在切换歧义
			if (PAGE_TRANSITION_RE.test(prevBody)) {
				transitionCrossed = true;
			} else {
				inheritedFrom = i;
			}
			break;
		}
	}
	if (transitionCrossed || deviceSwitched) {
		return {
			status: 'ambiguous',
			reason: deviceSwitched ? '存在跨设备上下文切换且未重新写明执行位置，需人工复核' : '前序步骤发生页面/窗口跳转，当前步骤未重新写明位置，需人工复核'
		};
	}
	if (inheritedFrom >= 0 && (hasBracketTarget || hasSignalTarget || step?.role === 'observe')) {
		return {
			status: 'clear',
			reason: `安全继承同页面/同通道上下文（S${String(inheritedFrom + 1).padStart(2, '0')}）`,
			inheritedFrom: inheritedFrom + 1
		};
	}
	if (inheritedFrom >= 0) {
		return {
			status: 'ambiguous',
			reason: '前序有位置上下文但当前步骤缺少明确操作/观察对象，需人工复核'
		};
	}
	// 5. 只读观察含明确预期对象但无上下文位置 → 待人工复核（不直接当成无地点拦截，也不盲目通过）
	if (step?.role === 'observe' && (hasBracketTarget || hasSignalTarget)) {
		return { status: 'ambiguous', reason: '只读观察有明确对象但上下文未交代观察界面/工具，需人工复核' };
	}
	return { status: 'missing', reason: '步骤未写明在哪个页面/工具执行且无可用上下文' };
}

export function validateAnchors(item) {
	const errors = [];
	const steps = item.step_items || [];
	const ids = new Set(steps.map((step) => step.id));
	const indexOf = (id) => steps.findIndex((step) => step.id === id);
	let recording = false;
	const checkCapture = (operation, readBack, at) => {
		if (START_CAPTURE.test(operation)) recording = true;
		if (STOP_CAPTURE.test(operation)) recording = false;
		if (!recording && readsCapture(readBack)) {
			errors.push({ at, code: 'CAPTURE_NOT_RECORDING', message: `在「${readBack}」前须确认采集已开始，恢复读回须在停止采集前完成`, severity: 'error' });
		}
	};
	for (const entry of item.prepare_items || []) checkCapture(entry.establish || entry.text || '', entry.read_back || '', `prepare_items[${entry.id}]`);
	for (const step of steps) checkCapture(step.text || '', step.text || '', `step_items[${step.id}]`);
	for (const entry of item.restore_items || []) checkCapture(entry.text || '', entry.read_back || '', `restore_items[${entry.id}]`);
	for (const entry of item.expected_items || []) {
		const at = `expected_items[${entry.id}]`;
		if (!entry.object) errors.push({ at, code: 'ASSERTION_NO_OBJECT', message: '判据没有观察对象', severity: 'error' });
		if (!entry.target) errors.push({ at, code: 'ASSERTION_NO_TARGET', message: '判据没有应有状态或目标值', severity: 'error' });
		if (!entry.evidence_ref) errors.push({ at, code: 'ASSERTION_NO_EVIDENCE', message: '判据没有来源引用', severity: 'error' });
		// 一项判据只能有一个可观察对象：合并对象无法单独失败，也无法对位状态图。
		// 「A/C开关」是一个控件名，不算合并。
		if (entry.object && (/、|与|和/.test(entry.object) || /[一-龥]{2,}\/[一-龥]{2,}/.test(entry.object)) && !entry.unresolved) {
			errors.push({ at, code: 'ASSERTION_COMPOUND_OBJECT', message: `判据对象合并了多个观察对象：${entry.object}，请拆成独立判据`, severity: 'error' });
		}
		// 原文没点名显示对象时保留缺口，不许用光秃秃的「显示」充当观察对象。
		if (/^(?:IVI\s*)?(?:界面)?显示$/.test(entry.object || '') && !entry.unresolved) {
			errors.push({ at, code: 'ASSERTION_UNNAMED_DISPLAY', message: '原文未点名是哪个显示对象，应写入 unresolved 保留缺口', severity: 'error' });
		}
		if (!entry.trigger_step_id || !ids.has(entry.trigger_step_id)) {
			// 只读状态观察没有独立触发动作，触发留空是诚实表示，不编一个锚点。
			const readOnly = entry.kind === 'state_observation' || entry.kind === 'static';
			if (!readOnly || entry.trigger_step_id) {
				errors.push({ at, code: 'TRIGGER_MISSING', message: `触发步骤不存在：${entry.trigger_step_id || '空'}${entry.unresolved ? '（' + entry.unresolved + '）' : ''}`, severity: 'error' });
			}
		}
		if (!entry.step_id || !ids.has(entry.step_id)) {
			errors.push({ at, code: 'OBSERVATION_MISSING', message: `观察步骤不存在：${entry.step_id || '空'}`, severity: 'error' });
		}
		if (entry.trigger_step_id && entry.step_id && ids.has(entry.trigger_step_id) && ids.has(entry.step_id)) {
			const cause = indexOf(entry.trigger_step_id);
			const observe = indexOf(entry.step_id);
			if (/^ui_feedback(?:_30s)?$/.test(entry.kind) && steps[cause]?.role === 'observe' && /^在原始采集记录中(?:读取|读回|复核)/.test(steps[cause].text)) {
				errors.push({ at, code: 'PASSIVE_READBACK_AS_TRIGGER', message: '事后读取采集记录只是观察。请关联实际触发或原文明确要求的事件。', severity: 'error' });
			}
			// A read-only state observation legitimately has cause === observation.
			if (observe < cause) errors.push({ at, code: 'ANCHOR_BEFORE_CAUSE', message: `判据挂在触发之前的步骤（触发 S${cause + 1}，观察 S${observe + 1}）`, severity: 'error' });
			if (observe === cause && entry.kind !== 'state_observation' && entry.kind !== 'static') {
				errors.push({ at, code: 'NO_OBSERVATION_STEP', message: '点击后结果必须关联点击后的观察步骤，不能与触发同一步', severity: 'error' });
			}
		}
		if (entry.delay_s && !entry.since) errors.push({ at, code: 'TIMING_NO_ORIGIN', message: `写了 ${entry.delay_s}s 时限但没有计时起点`, severity: 'error' });
		if (entry.kind === 'can_request' && !entry.frames) errors.push({ at, code: 'REQUEST_NO_FRAMES', message: '发送类判据未写来源要求的连续帧数', severity: 'warning' });
		// 已登记帧数缺口，正文就不能再写一个具体帧数当门限。
		if (!entry.frames && /帧/.test(entry.unresolved || '') && /连续\s*\d+\s*帧/.test(entry.target || '')) {
			errors.push({ at, code: 'NUMBER_INVENTED_IN_GAP', message: `已登记帧数缺口却仍写死帧数：${entry.target}`, severity: 'error' });
		}
		// 软预期禁止：空泛“按修改后定义/按规范显示”无法客观判错。
		if (/按修改后定义|^(?:按规范显示|按定义显示|符合规范要求|符合要求|正常显示)$/.test(String(entry.target || '').trim())) {
			errors.push({ at, code: 'SOFT_EXPECTATION', message: `判据预期过于模糊，缺少可观测目标：${entry.target}`, severity: 'error' });
		}
		// 禁止发送控制请求类反例必须点名具体报文或信号。
		if (/不发送控制请求|不发送报文/.test(entry.target || '') && !/0x[0-9A-Fa-f]{3,}|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+/.test(`${entry.object || ''} ${entry.target || ''}`)) {
			errors.push({ at, code: 'UNSPECIFIED_NO_TX', message: `「不发送控制请求」类判据未点名具体信号或报文：${entry.target}`, severity: 'warning' });
		}
	}
	// 防自注入伪闭环：步骤里注入了总线信号，而全部判据只读回该被注入信号本身（无任何界面或对端输出断言）。
	const injectedSignals = new Set();
	for (const step of steps) {
		if (step.role !== 'action') continue;
		for (const m of String(step.text || '').matchAll(/注入[^。；\n]{0,40}?([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)/g)) {
			injectedSignals.add(m[1]);
		}
	}
	if (injectedSignals.size > 0 && (item.expected_items || []).length > 0) {
		const allSelfInjected = (item.expected_items || []).every((entry) => {
			if (!/^can_/.test(entry.kind || '')) return false;
			const sig = /([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)/.exec(entry.object || '')?.[1];
			return Boolean(sig && injectedSignals.has(sig));
		});
		if (allSelfInjected) {
			errors.push({ at: 'expected_items', code: 'SELF_INJECT_ONLY', message: `仅断言了本例自行注入的信号（${[...injectedSignals].join('、')}），缺少对被测方真实输出或界面变化的验证`, severity: 'error' });
		}
	}
	const cachedPlaceRe = stepPlace();
	for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
		const step = steps[stepIndex];
		// 启动/停止采集是动作，不是观察；标错会让「触发后才有结果」的判断失效。
		if (step.role === 'observe' && /(?:启动|停止|开始|结束|打开|关闭)[^。]{0,8}采集/.test(step.text || '')) {
			errors.push({ at: `step_items[${step.id}]`, code: 'STEP_ROLE_MISMATCH', message: `采集开关是动作步骤，role 应为 action：${step.text}`, severity: 'error' });
		}
		const body = String(step.text || '');
		const locVerdict = evaluateStepLocation(step, stepIndex, steps, item, cachedPlaceRe);
		if (locVerdict.status === 'missing') {
			errors.push({ at: `step_items[${step.id}]`, code: 'STEP_NO_PLACE', message: `步骤未写明在哪个页面/工具执行：${body}`, severity: 'error' });
		} else if (locVerdict.status === 'ambiguous') {
			errors.push({ at: `step_items[${step.id}]`, code: 'STEP_PLACE_AMBIGUOUS', disposition: 'human_review', message: `${locVerdict.reason}：${body}`, severity: 'error' });
		}
		if (/对比[^。]{0,40}反馈[^。]{0,10}与/.test(body)) {
			errors.push({ at: `step_items[${step.id}]`, code: 'STEP_MERGED_OBSERVATION', message: `读报文与看界面合并成一步，须拆成两步：${body}`, severity: 'error' });
		}
		if (/目标温度|相应挡位|目标挡位|指定温度/.test(body)) {
			errors.push({ at: `step_items[${step.id}]`, code: 'STEP_UNSPECIFIED_VALUE', message: `步骤含未定值，须写原文给出的具体值或保留缺口：${body}`, severity: 'error' });
		}
		if (/相关报文|相关信号|对应报文|该报文|上述信号|所关注的报文|所关注的信号|所关注信号/.test(body) && !/0x[0-9A-Fa-f]{3}|[A-Z][A-Za-z0-9]*_[A-Za-z0-9_]+/.test(body)) {
			errors.push({ at: `step_items[${step.id}]`, code: 'STEP_UNNAMED_SIGNAL', message: `步骤只说「相关报文」未点名报文或信号：${body}`, severity: 'error' });
		}
		if (step.role === 'observe' && body && !STEP_READ.test(body)) {
			errors.push({ at: `step_items[${step.id}]`, code: 'STEP_NOT_OBSERVATION', message: `观察步骤没写读什么，定位/导航属于 action：${body}`, severity: 'error' });
		}
	}
	// 观察步骤必须真的读到该判据的对象；一步读多个界面对象无法逐项判定。
	for (const entry of item.expected_items || []) {
		const step = steps.find((candidate) => candidate.id === entry.step_id);
		if (!step || !entry.object) continue;
		const body = String(step.text || '');
		const signal = /([A-Z][A-Za-z0-9]*_[A-Za-z0-9_]+|0x[0-9A-Fa-f]{3})/.exec(entry.object);
		// 报文类判据必须在采集里读到它点名的信号；界面类判据的对象里出现信号名只是上下文。
		if (signal && /^can_/.test(entry.kind || '') && !body.includes(signal[1])) {
			errors.push({ at: `expected_items[${entry.id}]`, code: 'OBSERVATION_OBJECT_MISMATCH', message: `观察步骤没有读取该判据的对象 ${signal[1]}：${body}`, severity: 'error' });
		}
		const named = [...body.matchAll(/【([^】]+)】/g)].map((hit) => hit[1]);
		// 界面判据同理：观察步骤必须真的看那个对象。挂到别的控件上就判不了（风量显示挂到空调开关观察步）。
		// 比对前两边都去掉【】与分隔符、并去掉「显示/状态」通用后缀：否则「【AC状态】」对不上「观察【AC状态】显示」，
		// 「AC状态显示」也对不上原文写法「【A/C】状态」。
		if (/^(ui_|state_observation)/.test(entry.kind || '') && !signal) {
			const stripNote = (value) => String(value).replace(/[（(][^）)]{1,20}[）)]/g, '');
			const flat = (value) => stripNote(value).replace(/[【】\s/\-_·:：]/g, '').toLowerCase();
			const rawCore = flat(String(entry.object).replace(/(?:显示|状态)+$/, '').replace(/(开关|按钮)按键$/, '$1'));
			const trimmedCore = rawCore.replace(/(?:提示文案|文案|提示|内容|信息|结果|数值|选中项|选项|列表|弹窗|页面|界面)+$/, '');
			const core = trimmedCore.length >= 2 ? trimmedCore : rawCore;
			const flatBody = flat(body);
			let matched = flatBody.includes(rawCore) || (core.length >= 2 && flatBody.includes(core));
			// Allow 1-2 inserted modifier characters inside a >=4-char compound noun (e.g. "当前界面" vs "当前所在界面")
			if (!matched && core.length >= 4) {
				const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				const head = core.slice(0, 2);
				const tail = core.slice(-2);
				matched = new RegExp(`${esc(head)}[\\u4e00-\\u9fa5]{0,2}${esc(tail)}`).test(flatBody);
			}
			// If the observe step names a single 【...】 target, allow high character overlap (>=75%, >=2 shared chars)
			// to tolerate minor phrasing differences between assertion object and bracketed UI label while rejecting unrelated objects.
			if (!matched && named.length === 1 && core.length >= 2) {
				const label = flat(named[0]).replace(/(?:显示|状态|提示文案|文案|提示|内容|信息|结果|数值|选中项|选项|列表|弹窗|页面|界面)+$/, '') || flat(named[0]);
				if (label.length >= 2) {
					if (core.includes(label) || label.includes(core)) {
						matched = true;
					} else {
						const setA = new Set([...core]);
						const setB = new Set([...label]);
						let shared = 0;
						for (const ch of setA) if (setB.has(ch)) shared += 1;
						const ratio = shared / Math.min(setA.size, setB.size);
						if (shared >= 2 && ratio >= 0.75) matched = true;
					}
				}
			}
			if (core.length >= 2 && !matched) {
				errors.push({ at: `expected_items[${entry.id}]`, code: 'OBSERVATION_OBJECT_MISMATCH', message: `观察步骤没有观察该判据的对象「${entry.object}」：${body}`, severity: 'error' });
			}
		}
		if (named.length > 1) {
			errors.push({ at: `step_items[${step.id}]`, code: 'STEP_MULTIPLE_OBJECTS', message: `一步观察多个对象（${named.join('、')}），无法逐项判定，须拆步`, severity: 'error' });
		}
		// 界面判据要在界面上看，报文判据要在采集里读；挂错面就无法判定。
		const onScreen = termsPattern(['界面', '弹窗', '弹层', '桌面', ...surfaces()]).test(body);
		const onCapture = /原始采集|采集记录|报文中|CAN 采集/.test(body);
		if (/^ui_/.test(entry.kind || '') && onCapture && !onScreen) {
			errors.push({ at: `expected_items[${entry.id}]`, code: 'OBSERVATION_WRONG_SURFACE', message: `界面判据挂在读报文的步骤上，须另写界面观察步骤：${body}`, severity: 'error' });
		}
		if (/^can_/.test(entry.kind || '') && onScreen && !onCapture) {
			errors.push({ at: `expected_items[${entry.id}]`, code: 'OBSERVATION_WRONG_SURFACE', message: `报文判据挂在看界面的步骤上，须另写采集读取步骤：${body}`, severity: 'error' });
		}
	}
	for (const entry of item.deferred_items || []) {
		const at = `deferred_items[${entry.id}]`;
		if (!entry.object || !entry.target) errors.push({ at, code: 'DEFERRED_NO_OBJECT', message: '待裁决项缺少对象或目标', severity: 'error' });
		if (!entry.evidence_ref) errors.push({ at, code: 'DEFERRED_NO_EVIDENCE', message: '待裁决项缺少原文引用', severity: 'error' });
		if (!entry.unresolved) errors.push({ at, code: 'DEFERRED_NO_REASON', message: '待裁决项没写为什么判不了', severity: 'error' });
	}
	const deferredObjects = new Set((item.deferred_items || []).map((entry) => String(entry.object || '').trim()));
	const unbuildableObjects = new Set();
	const preparedKeys = new Set();
	for (const entry of item.prepare_items || []) {
		const namedInputs = [...String(entry.establish || '').matchAll(/准备项\s*([a-zA-Z][a-zA-Z0-9_-]*)/g)].map((match) => match[1]);
		if (entry.key && namedInputs.some((key) => !preparedKeys.has(key))) {
			errors.push({ at: `prepare_items[${entry.id}]`, code: 'PREPARE_UNAVAILABLE_INPUT',
				message: `建立准备项「${entry.key}」时引用了尚未建立的数据：${namedInputs.filter((key) => !preparedKeys.has(key)).join('、')}`, severity: 'error' });
		}
		if (entry.key) preparedKeys.add(entry.key);
		if (!entry.read_back) errors.push({ at: `prepare_items[${entry.id}]`, code: 'PREPARE_NO_READBACK', message: '准备项没有读回方法', severity: 'error' });
		// 信号基线必须锚定报文，否则换人不知道去哪读这个值。
		const signal = /^[A-Z][A-Za-z0-9]*_[A-Za-z0-9_ ]+$/.test(String(entry.object || '').trim());
		// 报文或拼写未经确认时，写明「建不起来」并把依赖它的判据延期，比编一个报文号正确；
		// 但只声明建不起来、判据却还留在 expected_items 里，不算诚实缺口。
		const object = String(entry.object || '').trim();
		const unbuildable = /无法建立|无法读回/.test(`${entry.establish || ''}${entry.read_back || ''}`)
			&& /缺口|停止|不执行/.test(String(entry.on_failure || ''))
			&& deferredObjects.has(object);
		if (unbuildable) unbuildableObjects.add(object);
		if (signal && !unbuildable && !/0x[0-9A-Fa-f]{3}|报文/.test(String(entry.read_back || ''))) {
			errors.push({ at: `prepare_items[${entry.id}]`, code: 'BASELINE_NO_MESSAGE', message: `信号基线未写明从哪条报文读回：${entry.object}`, severity: 'error' });
		}
	}
	// 声明建不起来的基线，不能还有可执行判据挂在它上面：名字相近不算同一对象，逐字比对。
	for (const entry of item.expected_items || []) {
		const object = String(entry.object || '').trim();
		if (!unbuildableObjects.has(object)) continue;
		errors.push({ at: `expected_items[${entry.id}]`, code: 'EXECUTABLE_ON_UNBUILDABLE_BASELINE', message: `准备项已声明「${object}」基线建不起来，该判据须一并延期或改写依赖：${entry.target}`, severity: 'error' });
	}
	if (!(item.restore_items || []).length && !(item.restore_steps || []).length) {
		const readOnly = (item.step_items || []).every((step) => step.role === 'observe') && (item.expected_items || []).every((entry) => entry.kind === 'state_observation');
		if (!readOnly) errors.push({ at: 'restore_items', code: 'RESTORE_MISSING', message: '有副作用的用例缺少恢复项', severity: 'error' });
	}
	return errors;
}
