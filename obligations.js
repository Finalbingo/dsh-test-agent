/**
 * 原子测试义务模型与证据抽取状态评估（B2.1 / D06）。
 * 复用现有 expected_items / blocking / unresolved / frames / delay_s 字段结构，
 * 建立不依赖数组顺序的稳定 obligation_id 与实质语义摘要 semantic_digest。
 */
import { digestOf } from './artifacts.js';
import { extractNumericTokens } from './numeric-audit.js';

const NEGATIVE_RE = /(?:禁止|不得|不可|不能|不应|不允许|不触发|不发送|不弹出|不显示|拒绝|阻止|屏蔽|忽略|无效)/;
const RECOVERY_RE = /(?:恢复|回退|重新连接|重连|重置|复位|回到|解除|退出后恢复)/;
const EXCEPTION_RE = /(?:异常|失败|超时|断开|丢失|错误|冲突|越界|兜底|降级|不可用)/;

export const COMPOUND_OBJECT_RE = /、|与|和|[\u4e00-\u9fff]{2,}\/[\u4e00-\u9fff]{2,}/;
export const UNNAMED_DISPLAY_RE = /^(?:IVI\s*)?(?:界面)?显示$/;

function cleanNorm(v) {
	return String(v || '').normalize('NFKC').replace(/[\s，,。；;：:、()（）【】[\]「」“”"'！!？?]/g, '').toLowerCase();
}

/**
 * 判断判据目标的极性（positive | negative）。
 */
export function detectPolarity(text) {
	return NEGATIVE_RE.test(String(text || '')) ? 'negative' : 'positive';
}

/**
 * 基于稳定语义特征生成义务 ID（不依赖数组顺序）。
 */
export function obligationIdOf(ob) {
	const factRefs = [...new Set(Array.isArray(ob?.fact_refs) ? ob.fact_refs : [])].sort();
	const signals = [...new Set(Array.isArray(ob?.signals) ? ob.signals : (ob?.signal ? [ob.signal] : []))].sort();
	const key = {
		fact_refs: factRefs,
		condition: cleanNorm(ob?.condition),
		trigger: cleanNorm(ob?.trigger),
		object: cleanNorm(ob?.object),
		target: cleanNorm(ob?.target),
		polarity: ob?.polarity || detectPolarity(ob?.target),
		signals,
		direction: String(ob?.direction || ''),
		variant_id: String(ob?.variant_id || ob?.case_role || ''),
		scope: cleanNorm(ob?.scope)
	};
	return `OB-${digestOf(key).slice(0, 10)}`;
}

/**
 * 计算实质语义摘要：顺序重排不变，但条件/触发/对象/目标/极性/数值/信号/方向/证据版本/路径责任变化必改。
 */
export function semanticDigestOf(ob) {
	const signals = [...new Set(Array.isArray(ob?.signals) ? ob.signals : (ob?.signal ? [ob.signal] : []))].sort();
	return digestOf({
		fact_refs: [...new Set(Array.isArray(ob?.fact_refs) ? ob.fact_refs : [])].sort(),
		evidence_refs: [...new Set(Array.isArray(ob?.evidence_refs) ? ob.evidence_refs : [])].sort(),
		evidence_version: String(ob?.evidence_version || ob?.source?.version || ''),
		condition: cleanNorm(ob?.condition),
		trigger: cleanNorm(ob?.trigger),
		object: cleanNorm(ob?.object),
		target: cleanNorm(ob?.target),
		kind: String(ob?.kind || ''),
		polarity: ob?.polarity || detectPolarity(ob?.target),
		signals,
		direction: String(ob?.direction || ''),
		variant_id: String(ob?.variant_id || ob?.case_role || ''),
		frames: Number(ob?.frames) || 0,
		delay_s: Number(ob?.delay_s) || 0,
		since: cleanNorm(ob?.since),
		scope: cleanNorm(ob?.scope),
		blocking: Boolean(ob?.blocking)
	}).slice(0, 16);
}

/**
 * 归一化单条原子测试义务，兼容既有 expected_items 字段。
 * 仅对新生成结构化项（strictStructured / source_verified === false / obligation_contract === 'v2'）
 * 启用补默认值前核证与逐项来源保真；历史与非 strict 路径保持原合并与回退兼容。
 */
export function normalizeObligation(raw = {}, context = {}) {
	const strictStructured = Boolean(context.strictStructured || raw.source_verified === false || raw.obligation_contract === 'v2');
	const shouldRecomputeId = Boolean(context.recomputeId || raw.parent_obligation_id || raw.split_from);

	let factRefs;
	let evidenceRefs;
	let target;
	let object;
	let condition;
	let trigger;
	let scope;
	let source;
	let evidenceVersion;
	let unresolved;
	let blocking;
	let sourceType;
	let validationGaps = [];

	if (strictStructured) {
		factRefs = [...new Set((Array.isArray(raw.fact_refs) ? raw.fact_refs : []).filter(Boolean))].sort();
		evidenceRefs = [...new Set([
			...(Array.isArray(raw.evidence_refs) ? raw.evidence_refs : []),
			...(raw.evidence_ref ? [raw.evidence_ref] : [])
		].filter(Boolean))].sort();
		target = String(raw.target || '').trim();
		object = String(raw.object || '').trim();
		if (!object) validationGaps.push('缺少单一具体观察对象');
		else if (COMPOUND_OBJECT_RE.test(object)) validationGaps.push(`观察对象含复合多个对象「${object}」，需基于原文拆分或人工核定`);
		else if (UNNAMED_DISPLAY_RE.test(object)) validationGaps.push(`观察对象「${object}」过于泛化，原文未点名具体载体`);
		if (!target) validationGaps.push(`对象「${object || '未命名'}」缺少可判定结果 target`);

		const pickInherited = (val, fallback) => (typeof val === 'string' && val.trim()) ? val.trim() : String(fallback || '').trim();
		condition = pickInherited(raw.condition, context.condition);
		trigger = pickInherited(raw.trigger, context.trigger);
		scope = pickInherited(raw.scope, context.scope);
		source = raw.source || null;
		evidenceVersion = String(raw.evidence_version || raw.source?.version || '');
		const rawUnresolved = String(raw.unresolved || '').trim();
		unresolved = [...new Set([rawUnresolved, ...validationGaps].filter(Boolean))].join('；');
		blocking = Boolean(raw.blocking || unresolved);
		sourceType = blocking ? 'needs_clarification' : (raw.source_type || 'explicit');
	} else {
		factRefs = [...new Set([...(Array.isArray(raw.fact_refs) ? raw.fact_refs : []), ...(Array.isArray(context.fact_refs) ? context.fact_refs : [])].filter(Boolean))].sort();
		evidenceRefs = [...new Set([...(Array.isArray(raw.evidence_refs) ? raw.evidence_refs : []), ...(raw.evidence_ref ? [raw.evidence_ref] : []), ...(Array.isArray(context.evidence_refs) ? context.evidence_refs : [])].filter(Boolean))].sort();
		target = String(raw.target || '').trim();
		object = String(raw.object || context.defaultObject || '').trim();
		condition = String(raw.condition ?? context.condition ?? '').trim();
		trigger = String(raw.trigger ?? context.trigger ?? '').trim();
		scope = String(raw.scope ?? context.scope ?? '').trim();
		source = raw.source || context.source || null;
		evidenceVersion = String(raw.evidence_version || raw.source?.version || context.source?.version || '');
		unresolved = String(raw.unresolved || '').trim();
		blocking = Boolean(raw.blocking || unresolved);
		sourceType = raw.source_type || (blocking ? 'needs_clarification' : 'explicit');
	}

	const polarity = raw.polarity || detectPolarity(target);
	const numeric = Array.isArray(raw.numeric) && raw.numeric.length
		? raw.numeric
		: extractNumericTokens(target).map((t) => ({ value: t.value, unit: t.unit, dimension: t.dimension, operator: t.operator, role: raw.numeric_role || 'requirement_value' }));

	const base = {
		fact_refs: factRefs,
		evidence_refs: evidenceRefs,
		evidence_version: evidenceVersion,
		source,
		...(strictStructured ? { quote: String(raw.quote || source?.quote || '').trim() } : {}),
		condition,
		trigger,
		object,
		target,
		kind: String(raw.kind || 'ui_immediate').trim(),
		polarity,
		signal: String(raw.signal || '').trim(),
		signals: Array.isArray(raw.signals) ? [...new Set(raw.signals.map((s) => String(s || '').trim()).filter(Boolean))].sort() : [],
		direction: String(raw.direction || '').trim(),
		variant_id: String(raw.variant_id || raw.case_role || '').trim(),
		numeric,
		frames: Number(raw.frames) || 0,
		delay_s: Number(raw.delay_s) || 0,
		since: String(raw.since || '').trim(),
		scope,
		category: raw.category || (polarity === 'negative' ? 'prohibition' : RECOVERY_RE.test(target) ? 'recovery' : EXCEPTION_RE.test(`${condition} ${trigger} ${target}`) ? 'exception' : 'normal'),
		source_type: sourceType,
		unresolved,
		blocking,
		...(strictStructured && (typeof raw.source_verified === 'boolean' || validationGaps.length > 0)
			? { source_verified: validationGaps.length ? false : raw.source_verified }
			: {})
	};
	const obligation_id = shouldRecomputeId ? obligationIdOf(base) : (raw.obligation_id || obligationIdOf(base));
	const semantic_digest = semanticDigestOf(base);
	return {
		...base,
		obligation_id,
		semantic_digest,
		id: shouldRecomputeId ? obligation_id : (raw.id || obligation_id)
	};
}

/**
 * 按语义分隔独立的原子可验证结果：
 * - 保留条件与禁止结果的绑定（例如「失败时不得重复发送」不可拆成孤立条件和否定）；
 * - 识别时刻（06:30）、比例（16:9）等含冒号值，严禁把数字前缀拆成观察对象。
 */
function splitIndependentOutcomes(expectedText) {
	const raw = String(expectedText || '').trim();
	if (!raw) return [];
	const clauses = raw.split(/[\n；;]+/).map((s) => s.trim()).filter(Boolean);
	const out = [];
	for (const clause of clauses) {
		const sub = clause.split(/(?=(?:同时|并且|否则))/).map((s) => s.trim()).filter(Boolean);
		if (sub.length > 1) {
			for (const part of sub) {
				const cleaned = part.replace(/^(?:同时|并且)[，,]?\s*/, '').trim();
				if (cleaned) out.push(cleaned);
			}
		} else {
			out.push(clause);
		}
	}
	return [...new Set(out)];
}

function sanitizeDerivedObject(rawObj, outcome = '') {
	const cleaned = String(rawObj || '').trim();
	if (cleaned && !COMPOUND_OBJECT_RE.test(cleaned)) return cleaned;
	// 历史文本兜底：优先从结果短语中抽取单一观察载体，否则取首个原子片段
	const carrierHit = /(?:Toast提示|弹窗提示|提示语|提示框|歌曲列表|文件夹列表|播放列表|列表|进度条|封面|歌词|按钮|开关|图标|标题|状态)/.exec(String(outcome || ''));
	if (carrierHit) return carrierHit[0];
	const firstPart = cleaned.split(/、|与|和|\//).map((s) => s.trim()).find(Boolean);
	return firstPart || '目标状态';
}

/** 安全拆分「对象：目标」，排除时刻（06:30）、比例（16:9）及纯数字前缀。 */
function splitObjectAndTarget(outcome, defaultObject) {
	const text = String(outcome || '').trim();
	const colonMatch = /^([^:：\n]{1,20})\s*[:：]\s*(.+)$/.exec(text);
	if (colonMatch) {
		const prefix = colonMatch[1].trim();
		const rest = colonMatch[2].trim();
		const isTimeOrRatio = /\d$/.test(prefix) && /^\d/.test(rest);
		if (!isTimeOrRatio && !/^\d+$/.test(prefix)) {
			return { object: sanitizeDerivedObject(prefix, text), target: rest };
		}
	}
	return { object: sanitizeDerivedObject(defaultObject || '目标对象', text), target: text };
}

/**
 * 从已批准合同（及关联事实/证据/全局规则）推导逐条原子测试义务。
 * 优先 expected_items，其次 obligations，最后才走文本回退；
 * 仅新生成结构化合同（obligation_contract === 'v2' / strict_obligations）严禁走文本回退绕过检查，历史文本回退保持兼容。
 */
export function deriveObligationsFromContract(contract, context = {}) {
	if (!contract) return [];
	const factsById = context.factsById instanceof Map
		? context.factsById
		: new Map((context.facts || []).map((f) => [f.fact_id, f]));
	const evidenceById = context.evidenceById instanceof Map
		? context.evidenceById
		: new Map((context.evidence || []).map((e) => [e.id, e]));

	const factRefs = [...new Set(contract.fact_refs || [])];
	const linkedFacts = factRefs.map((id) => factsById.get(id)).filter(Boolean);
	const evidenceRefs = [...new Set(linkedFacts.flatMap((f) => f.evidence_refs || []))];
	const firstEv = evidenceRefs.map((id) => evidenceById.get(id)).find(Boolean);
	const sourceMeta = contract.sources?.[0]?.evidence?.[0] || (firstEv ? {
		evidence_id: firstEv.id,
		source: firstEv.source,
		location: firstEv.location,
		quote: firstEv.text?.slice(0, 160) || ''
	} : null);

	const sharedCtx = {
		fact_refs: factRefs,
		evidence_refs: evidenceRefs,
		source: sourceMeta,
		condition: contract.condition || '',
		trigger: contract.trigger || '',
		scope: contract.scope || '',
		defaultObject: contract.title || ''
	};

	const conflictMsg = String(contract.dedupe_conflict?.message || '').trim();
	const isStrictContract = Boolean(contract.obligation_contract === 'v2' || contract.strict_obligations === true || context.strictStructured === true);
	const withConflict = (obsList) => {
		if (!conflictMsg) return obsList;
		return obsList.map((ob) => normalizeObligation({
			...ob,
			unresolved: [ob.unresolved, conflictMsg].filter(Boolean).join('；'),
			blocking: true,
			source_type: 'needs_clarification'
		}, {
			...sharedCtx,
			defaultObject: '',
			strictStructured: Boolean(isStrictContract || ob.source_verified === false)
		}));
	};

	const explicitList = Array.isArray(contract.expected_items) && contract.expected_items.length
		? contract.expected_items
		: (Array.isArray(contract.obligations) && contract.obligations.length ? contract.obligations : null);

	if (explicitList) {
		const normCtx = isStrictContract ? { ...sharedCtx, defaultObject: '', strictStructured: true } : sharedCtx;
		return withConflict(explicitList.map((entry) => normalizeObligation(entry, normCtx)));
	}

	if (isStrictContract) {
		return withConflict([normalizeObligation({
			object: '',
			target: contract.expected || '',
			kind: 'ui_immediate',
			unresolved: '新生成结构化合同缺少有效 expected_items，禁止通过文本回退绕过来源核验',
			blocking: true,
			source_verified: false
		}, { ...sharedCtx, defaultObject: '', strictStructured: true })]);
	}

	// 从合同 expected 与独立恢复字段推导原子义务（历史与纯文本合同兼容回退）
	const outcomes = splitIndependentOutcomes(contract.expected || '');
	const items = outcomes.map((outcome) => {
		const { object: obj, target: tgt } = splitObjectAndTarget(outcome, contract.title || '目标对象');
		// 仅匹配带前后标识符边界的真实时间量词，避免把 m4s / mp4s / h264s / 3ds 等格式名或标识符误判为秒数
		const timeHit = /(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)(?![A-Za-z0-9_])/i.exec(tgt);
		const frameHit = /连续\s*(\d+)\s*帧/.exec(tgt);
		const delay_s = timeHit ? (/ms|毫秒/i.test(timeHit[2]) ? Number(timeHit[1]) / 1000 : Number(timeHit[1])) : 0;
		const frames = frameHit ? Number(frameHit[1]) : 0;
		const sinceHit = delay_s > 0
			? (/(?:自|从)([^\n，,。；;]{2,14}?)(?:起|后)/.exec(`${tgt} ${contract.expected || ''} ${contract.trigger || ''}`)?.[1]?.trim() || '')
			: '';
		return normalizeObligation({
			object: obj,
			target: tgt,
			kind: /0x[0-9A-Fa-f]+|[A-Z][A-Za-z0-9]*_[A-Za-z0-9_]+/.test(tgt) ? 'can_feedback' : 'ui_immediate',
			quote: sourceMeta?.quote || contract.expected || '',
			delay_s,
			since: sinceHit,
			frames,
			source_type: contract.source_type || 'explicit'
		}, sharedCtx);
	});

	if (contract.recovery && !items.some((i) => i.category === 'recovery')) {
		items.push(normalizeObligation({
			object: contract.title || '恢复状态',
			target: contract.recovery,
			kind: 'ui_immediate',
			category: 'recovery',
			quote: contract.recovery,
			source_type: contract.source_type || 'explicit'
		}, sharedCtx));
	}
	return withConflict(items);
}

/**
 * 按单份证据评估事实抽取状态，解决「evidence_refs 出现过即被当成整块完成」的缺陷（D06）。
 * 返回：Map<evidenceId, { status: 'completed'|'partial'|'failed'|'needs_clarification'|'pending', factCount, reason }>
 */
export function evaluateEvidenceExtractionState(evidenceItems = [], facts = [], extractionRecords = []) {
	const factsByEv = new Map();
	for (const f of facts) {
		for (const ref of f?.evidence_refs || []) {
			if (!factsByEv.has(ref)) factsByEv.set(ref, []);
			factsByEv.get(ref).push(f);
		}
	}
	const recordByEv = new Map((extractionRecords || []).map((r) => [r.evidence_id, r]));
	const stateMap = new Map();

	for (const ev of evidenceItems) {
		if (!ev?.id) continue;
		const evVersion = ev.sha256 || digestOf(ev.text || '');
		const rawRec = recordByEv.get(ev.id);
		const rec = rawRec && (!rawRec.evidence_version || rawRec.evidence_version === evVersion) ? rawRec : null;
		const linkedFacts = factsByEv.get(ev.id) || [];
		if (rec?.status === 'failed') {
			stateMap.set(ev.id, { status: 'failed', evidence_version: evVersion, factCount: linkedFacts.length, reason: rec.reason || '抽取失败待补全' });
			continue;
		}
		if (rec?.status === 'partial' || linkedFacts.some((f) => f.partial || f.incomplete)) {
			stateMap.set(ev.id, { status: 'partial', factCount: linkedFacts.length, reason: rec?.reason || '部分义务已抽取，仍有未展开内容' });
			continue;
		}
		if (linkedFacts.some((f) => f.needs_clarification || f.type === 'scope' && f.unresolved)) {
			stateMap.set(ev.id, { status: 'needs_clarification', factCount: linkedFacts.length, reason: '存在待确认条款' });
			continue;
		}
		// 若证据原文含多行/多条款（>=4行或>300字）且显式标记未完成或仅有 1 条概括事实且尚未展开表格
		if (rec?.status === 'completed') {
			stateMap.set(ev.id, { status: 'completed', factCount: linkedFacts.length, reason: '显式标记抽取完成' });
			continue;
		}
		if (linkedFacts.length === 0) {
			stateMap.set(ev.id, { status: 'pending', factCount: 0, reason: '尚未抽取' });
		} else if (ev.kind === 'table' && linkedFacts.length === 1 && /\|/.test(String(ev.text || '')) && String(ev.text || '').split('\n').length > 4) {
			stateMap.set(ev.id, { status: 'partial', factCount: 1, reason: '表格证据仅有单条概括事实，可能未展开行级义务' });
		} else {
			// 无显式 partial 标记时，检查多条款文本（含分号/否定/异常子句）是否被漏抽
			const evText = String(ev.text || '');
			const evSubClauses = splitIndependentOutcomes(evText).filter((s) => s.length >= 4);
			const joinedFacts = linkedFacts.map((f) => String(f.statement || '')).join(' ');
			const hasNegInEv = NEGATIVE_RE.test(evText);
			const hasNegInFacts = NEGATIVE_RE.test(joinedFacts);
			if (evSubClauses.length >= 2 && linkedFacts.length < evSubClauses.length && ((hasNegInEv && !hasNegInFacts) || joinedFacts.length < evText.length * 0.45)) {
				stateMap.set(ev.id, { status: 'partial', factCount: linkedFacts.length, reason: '证据包含多条独立义务或否定条款，当前事实未完整覆盖' });
			} else {
				stateMap.set(ev.id, { status: 'completed', factCount: linkedFacts.length, reason: '已抽取关联事实' });
			}
		}
	}
	return stateMap;
}
