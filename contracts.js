import { randomUUID } from 'node:crypto';
import { digestOf } from './artifacts.js';
import { normalizeQuoteText, matchQuoteFragments } from './quote-match.js';
import { evaluateContractEligibility, classifySceneType } from './scene-eligibility.js';
import { COMPOUND_OBJECT_RE, UNNAMED_DISPLAY_RE, deriveObligationsFromContract, detectPolarity, normalizeObligation } from './obligations.js';
import { obligationConflictPairs, conflictTarget, conditionRange, conditionsOverlap } from './case-structure.js';

export function contractBasis(contract, facts, evidence) {
	const factById = new Map(facts.map((item) => [item.fact_id, item]));
	const evidenceById = new Map(evidence.map((item) => [item.id, item]));
	const sources = contract.fact_refs.map((id) => {
		const fact = factById.get(id);
		if (!fact?.evidence_refs?.length) return null;
		const refs = fact.evidence_refs.map((ref) => evidenceById.get(ref));
		if (refs.some((ref) => !ref || (ref.validity && ref.validity !== 'active'))) return null;
		return [id, fact.statement, refs.map((ref) => [ref.id, ref.source, ref.location, ref.sha256 || digestOf(ref.text)]),
			...(fact.source_quotes?.length ? [fact.source_quotes] : []),
			...(fact.human_decision?.sources?.length ? [fact.human_decision.sources] : [])];
	});
	return sources.length && sources.every(Boolean) ? digestOf(sources) : null;
}

/** Verbatim source rows: a contract must carry the quote it was approved on. */
export function contractSources(contract, facts, evidence) {
	const factById = new Map(facts.map((item) => [item.fact_id, item]));
	const evidenceById = new Map(evidence.map((item) => [item.id, item]));
	return (contract.fact_refs || []).map((id) => {
		const fact = factById.get(id);
		const refs = (fact?.evidence_refs || []).map((ref) => evidenceById.get(ref)).filter(Boolean);
		return {
			fact_id: id,
			statement: fact?.statement || '',
			evidence: refs.map((ref) => {
				const factQuotes = (fact?.source_quotes || []).filter((entry) => entry.evidence_id === ref.id && entry.sha256 === ref.sha256);
				if (ref.fragments && !factQuotes.length && fact?.statement) {
					const span = matchQuoteFragments(ref.fragments, fact.statement);
					if (span) factQuotes.push({ fragment_id: span[0].id, ...(span.length > 1 ? { fragment_ids: span.map((entry) => entry.id) } : {}), quote: fact.statement });
				}
				return {
					id: ref.id, source: ref.source, location: ref.location,
					source_id: ref.source_id || '', version: ref.source_version || '',
					sha256: ref.sha256 || digestOf(ref.text), quote: ref.text || '',
					...(ref.validity ? { validity: ref.validity } : {}),
					...(ref.fragments ? { fragments: ref.fragments, revision_constraints: ref.revision_constraints || [], fact_quotes: factQuotes } : {})
				};
			})
		};
	});
}

export function quoteMatchesEvidence(quote, evidenceText) {
	const q = normalizeQuoteText(quote);
	const core = q.replace(/[，,。；;：:、（）()【】[\]「」“”"'！!？?\-_.·]/g, '');
	if (!q || core.length < 2) return false;
	const ev = normalizeQuoteText(evidenceText);
	return Boolean(ev && ev.includes(q));
}

export function contractObligationSetKey(contract, context = {}) {
	const hasExplicitList = Boolean(
		(Array.isArray(contract?.expected_items) && contract.expected_items.length)
		|| (Array.isArray(contract?.obligations) && contract.obligations.length)
	);
	const titleNorm = normalizeContractText(contract?.title || '');
	const obs = deriveObligationsFromContract(contract, context);
	const sigs = obs.map((ob) => {
		const objNorm = normalizeContractText(ob.object || '');
		// 旧版纯文本合同在无冒号拆分时以标题兜底 object，同 fullKey 不同标题不构成不同义务集合冲突
		const effectiveObj = (!hasExplicitList && titleNorm && objNorm === titleNorm) ? '' : objNorm;
		return JSON.stringify({
			explicit: hasExplicitList,
			condition: normalizeContractText(ob.condition || ''),
			trigger: normalizeContractText(ob.trigger || ''),
			object: effectiveObj,
			target: normalizeContractText(ob.target || ''),
			kind: String(ob.kind || ''),
			polarity: ob.polarity || detectPolarity(ob.target),
			signals: Array.isArray(ob.signals) ? ob.signals.slice().sort() : (ob.signal ? [ob.signal] : []),
			direction: String(ob.direction || ''),
			variant_id: String(ob.variant_id || ''),
			frames: Number(ob.frames) || 0,
			delay_s: Number(ob.delay_s) || 0,
			since: normalizeContractText(ob.since || ''),
			scope: normalizeContractText(ob.scope || '')
		});
	}).sort();
	return digestOf(sigs);
}

export function contractBlockingReasons(contract) {
	if (!contract) return [];
	const reasons = [];
	if (contract.dedupe_conflict) {
		reasons.push(contract.dedupe_conflict.message || '合同去重存在同键异义务冲突');
	}
	if (contract.condition_conflict) {
		reasons.push(contract.condition_conflict.message || contract.condition_conflict || '同一观察对象存在互斥条件分支冲突');
	}
	const list = Array.isArray(contract.expected_items) && contract.expected_items.length
		? contract.expected_items
		: (Array.isArray(contract.obligations) && contract.obligations.length ? contract.obligations : []);
	if (contract.obligation_contract === 'v2' && list.length === 0) {
		reasons.push('新生成结构化合同缺少有效 expected_items，禁止绕过来源核验');
	}
	const hasFactRefs = (Array.isArray(contract.fact_refs) && contract.fact_refs.some(Boolean))
		|| list.some((entry) => Array.isArray(entry?.fact_refs) && entry.fact_refs.some(Boolean));
	if (contract.obligation_contract === 'v2' && list.length > 0 && !hasFactRefs) {
		reasons.push('新生成结构化合同缺少事实来源引用（fact_refs），禁止绕过来源核验');
	}
	for (const entry of list) {
		if (!entry) continue;
		if (entry.blocking || entry.unresolved) {
			const label = entry.object ? `「${entry.object}」` : '';
			reasons.push(String(entry.unresolved || `存在未解决阻断项${label}`).trim());
		}
	}
	if (contract.blocking && reasons.length === 0) {
		reasons.push(String(contract.unresolved || '合同存在未解决阻断项').trim());
	}
	return [...new Set(reasons.filter(Boolean))];
}

/** 跨功能查找同一条件、触发和观察对象上的互斥预期，无法证明重叠的保留给人工裁决。 */
export function contractConflicts(contracts) {
	const slots = new Map();
	const byId = new Map();
	for (const contract of contracts) {
		for (const item of contract.expected_items || []) {
			if (item.blocking || item.unresolved || !item.object || !item.target) continue;
			const condition = item.condition || contract.condition || '';
			const trigger = item.trigger || contract.trigger || '';
			const range = conditionRange(condition);
			const target = conflictTarget(item.target);
			const key = JSON.stringify([
				trigger, item.object, item.scope || contract.scope || '', item.kind || '', item.signal || '', item.direction || '',
				item.variant_id || '', item.since || '', item.delay_s || 0, item.frames || 0, target.family
			].map(normalizeQuoteText));
			const others = slots.get(key) || [];
			for (const other of others) {
				if (other.value === target.value || !conditionsOverlap(range, other.range)) continue;
				const reason = `「${item.object}」在重叠条件下有互斥预期：${other.title} ／ ${contract.title}`;
				for (const id of [contract.contract_id, other.id]) {
					if (!byId.has(id)) byId.set(id, new Set());
					byId.get(id).add(reason);
				}
			}
			others.push({ id: contract.contract_id, title: contract.title, value: target.value, range, condition });
			slots.set(key, others);
		}
	}
	return byId;
}

export function markContractDedupeConflict(contract, conflicting) {
	const conflictId = conflicting?.contract_id || '';
	const conflictTitle = conflicting?.title || '';
	const message = `合同去重冲突：与「${conflictTitle || conflictId || '已有合同'}」主键相同但义务集合不一致，禁止静默合并`;
	contract.dedupe_conflict = {
		kind: 'same_key_diff_obligations',
		conflicting_contract_id: conflictId,
		conflicting_title: conflictTitle,
		message
	};
	contract.blocking = true;
	const reasons = contractBlockingReasons(contract);
	if (reasons.length) contract.blocking_reasons = reasons;
	return contract;
}

function verifyStructuredExpectedItems(rawItems, entry, facts, evidence, options = {}) {
	const contractFactRefs = Array.isArray(entry?.fact_refs) ? entry.fact_refs.filter(Boolean) : [];
	const contractFactSet = new Set(contractFactRefs);
	const validFactIds = options.validFactIds instanceof Set ? options.validFactIds : null;
	const recomputeId = Boolean(options.recomputeId);
	const sources = contractSources({ fact_refs: contractFactRefs }, facts, evidence);
	const evidenceByFact = new Map();
	for (const row of sources) {
		const evMap = new Map();
		for (const ev of row.evidence || []) {
			if (ev?.id) evMap.set(ev.id, ev);
		}
		evidenceByFact.set(row.fact_id, evMap);
	}
	const sharedCtx = {
		condition: typeof entry?.condition === 'string' ? entry.condition.trim() : '',
		trigger: typeof entry?.trigger === 'string' ? entry.trigger.trim() : '',
		scope: typeof entry?.scope === 'string' ? entry.scope.trim() : '',
		strictStructured: true,
		recomputeId
	};

	if (!Array.isArray(rawItems) || rawItems.length === 0) {
		return [normalizeObligation({
			object: '',
			target: String(entry?.expected || '').trim(),
			kind: 'ui_immediate',
			unresolved: '新生成合同的结构化义务清单（expected_items）为空，禁止绕过引文核验',
			blocking: true,
			source_verified: false
		}, { ...sharedCtx, recomputeId: true })];
	}

	return rawItems.map((rawItem) => {
		const item = rawItem && typeof rawItem === 'object' ? rawItem : {};
		const rawObj = String(item.object || '').trim();
		const rawTgt = String(item.target || '').trim();
		const rawQuote = String(item.quote || item.source?.quote || '').trim();
		const itemFactRefs = [...new Set((Array.isArray(item.fact_refs)
			? item.fact_refs
			: (item.fact_ref ? [item.fact_ref] : [])).map((v) => String(v || '').trim()).filter(Boolean))];
		const itemEvRefs = [...new Set([
			...(Array.isArray(item.evidence_refs) ? item.evidence_refs : []),
			...(item.evidence_ref ? [item.evidence_ref] : []),
			...(item.source?.evidence_id ? [item.source.evidence_id] : []),
			...(item.source?.id ? [item.source.id] : [])
		].map((v) => String(v || '').trim()).filter(Boolean))];

		const gaps = [];
		if (typeof item.unresolved === 'string' && item.unresolved.trim()) {
			gaps.push(item.unresolved.trim());
		}
		if (!rawObj) gaps.push('缺少单一具体观察对象');
		else if (COMPOUND_OBJECT_RE.test(rawObj)) gaps.push(`观察对象「${rawObj}」包含多个对象，原文不足以安全拆分，需人工核定`);
		else if (UNNAMED_DISPLAY_RE.test(rawObj)) gaps.push(`观察对象「${rawObj}」过于泛化，原文未点名具体载体`);
		if (!rawTgt) gaps.push(`对象「${rawObj || '未命名'}」缺少明确可判定结果`);
		const rawKind = String(item.kind || '').trim();
		if (rawObj && /^can_(request|feedback)$/.test(rawKind)) {
			const hasProtoIdent = Boolean((Array.isArray(item.signals) && item.signals.length > 0)
				|| (typeof item.signal === 'string' && item.signal.trim())
				|| /[A-Za-z][A-Za-z0-9_]{2,}|0x[0-9A-Fa-f]{2,}/.test(`${rawObj} ${rawTgt}`));
			if (!hasProtoIdent) {
				gaps.push(`判据 kind 标为 ${rawKind} 但缺少协议信号标识符，若为界面或本地状态请改标 ui_immediate 或 ui_feedback`);
			}
		}

		const allowedEvMap = new Map();
		if (itemFactRefs.length === 0) {
			gaps.push('缺少义务级来源事实编号（fact_refs）');
		} else {
			for (const fid of itemFactRefs) {
				const factEvs = evidenceByFact.get(fid);
				if (!contractFactSet.has(fid) || (validFactIds && !validFactIds.has(fid)) || !factEvs) {
					gaps.push(`事实引用「${fid}」未在本合同或本批可用事实中登记`);
					continue;
				}
				for (const [eid, ev] of factEvs.entries()) allowedEvMap.set(eid, ev);
			}
		}

		const matchedEvs = [];
		if (itemEvRefs.length === 0) {
			gaps.push('缺少义务级来源证据编号（evidence_refs）');
		} else {
			for (const eid of itemEvRefs) {
				const ev = allowedEvMap.get(eid);
				if (!ev) {
					gaps.push(`证据引用「${eid}」不属于所关联事实「${itemFactRefs.join('、') || '空'}」的真实证据`);
				} else {
					matchedEvs.push(ev);
				}
			}
		}

		const declaredVersion = String(item.evidence_version || item.source?.version || '').trim();
		if (declaredVersion && matchedEvs.length > 0) {
			const versionMatched = matchedEvs.some((ev) => {
				const actualVer = String(ev.version || ev.sha256 || '').trim();
				return actualVer && actualVer === declaredVersion;
			});
			if (!versionMatched) {
				gaps.push(`声明的证据版本「${declaredVersion}」与实际证据版本不一致`);
			}
		}

		let quoteHitEv = null;
		if (!rawQuote) {
			gaps.push('缺少非空逐字原文引文（quote）');
		} else if (matchedEvs.length > 0) {
			quoteHitEv = matchedEvs.find((ev) => (!ev.validity || ev.validity === 'active') &&
				quoteMatchesEvidence(rawQuote, ev.quote || '')) || null;
			if (!quoteHitEv) {
				gaps.push(`原文引文「${rawQuote.slice(0, 40)}」未在关联证据（${itemEvRefs.join('、')}）现行原文中逐字命中`);
			}
		}
		let fragment;
		if (quoteHitEv?.fragments) {
			const linked = itemFactRefs.flatMap((id) => evidenceByFact.get(id)?.get(quoteHitEv.id)?.fact_quotes || []);
			const origin = linked.find((entry) => quoteMatchesEvidence(rawQuote, entry.quote));
			const ids = origin ? (origin.fragment_ids?.length ? origin.fragment_ids : [origin.fragment_id]) : [];
			const positions = ids.map((id) => quoteHitEv.fragments.findIndex((entry) => entry.id === id));
			const contiguous = positions.length > 0 && positions.every((pos, index) => pos >= 0 && (index === 0 || pos === positions[index - 1] + 1));
			const span = contiguous ? positions.map((pos) => quoteHitEv.fragments[pos]) : null;
			if (!span || !quoteMatchesEvidence(rawQuote, span.map((entry) => entry.text).join('\n'))) {
				gaps.push('原文引文未绑定到关联事实的现行原文片段');
			} else fragment = span[0];
			const constraint = quoteHitEv.revision_constraints?.find(({ target }) =>
				[fragment?.location, rawQuote, rawObj].some((value) => quoteMatchesEvidence(target, value)));
			if (constraint) gaps.push(`修订记录与正文仍有冲突：${constraint.target}`);
		}

		const primaryEv = quoteHitEv || matchedEvs[0] || null;
		const actualVersion = primaryEv ? String(primaryEv.version || primaryEv.sha256 || '') : '';
		const actualSource = primaryEv ? {
			evidence_id: primaryEv.id,
			id: primaryEv.id,
			source: primaryEv.source,
			location: primaryEv.location,
			source_id: primaryEv.source_id || '',
			version: actualVersion,
			sha256: primaryEv.sha256 || '',
			...(fragment ? { fragment_id: fragment.id, page: fragment.page } : {}),
			quote: rawQuote || primaryEv.quote || ''
		} : null;

		let delay_s = item.delay_s;
		if (delay_s === undefined || delay_s === null || delay_s === '') {
			const timeHit = /(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)(?![A-Za-z0-9_])/i.exec(rawTgt);
			delay_s = timeHit ? (/ms|毫秒/i.test(timeHit[2]) ? Number(timeHit[1]) / 1000 : Number(timeHit[1])) : 0;
		}

		const hasGap = Boolean(item.blocking || gaps.length > 0);
		const sanitizedItem = { ...item };
		if (recomputeId) {
			delete sanitizedItem.id;
			delete sanitizedItem.obligation_id;
		}
		return normalizeObligation({
			...sanitizedItem,
			object: rawObj,
			target: rawTgt,
			fact_refs: itemFactRefs,
			evidence_refs: itemEvRefs,
			evidence_version: actualVersion,
			source: actualSource,
			quote: rawQuote,
			delay_s,
			unresolved: [...new Set(gaps)].join('；'),
			blocking: hasGap,
			source_verified: !hasGap,
			source_type: hasGap ? 'needs_clarification' : (item.source_type || 'explicit')
		}, sharedCtx);
	});
}

/**
 * 仅对新合同生成路径强制引文契约：
 * - 若携带 expected_items：逐项核验来源/版本/引文/单一对象并标记 v2；
 * - 若未带 expected_items（无论复合或普通标题）：一律标 v2 阻断，禁止借旧文本回退绕过来源核验；
 * - 历史旧版纯文本合同不走本函数，通过 editContract 保持向后兼容。
 */
export function prepareGeneratedContract(entry, facts = [], evidence = [], options = {}) {
	if (!entry) return entry;
	if (entry.expected_items === undefined) {
		const rawTitle = String(entry.title || '').trim();
		const isCompound = COMPOUND_OBJECT_RE.test(rawTitle);
		const blockedMissing = normalizeObligation({
			object: rawTitle,
			target: String(entry.expected || '').trim(),
			condition: String(entry.condition || '').trim(),
			trigger: String(entry.trigger || '').trim(),
			scope: String(entry.scope || '').trim(),
			kind: 'ui_immediate',
			unresolved: isCompound
				? `新生成合同复合标题「${rawTitle}」缺少带来源的结构化 expected_items，禁止猜测拆分`
				: `新生成合同「${rawTitle || '未命名'}」缺少带来源的结构化 expected_items，禁止绕过引文契约`,
			blocking: true,
			source_verified: false
		}, { strictStructured: true, recomputeId: true });
		return {
			...entry,
			obligation_contract: 'v2',
			expected_items: [blockedMissing],
			blocking: true
		};
	}
	const verifiedItems = verifyStructuredExpectedItems(entry.expected_items, entry, facts, evidence, {
		...options,
		recomputeId: true
	});
	return {
		...entry,
		obligation_contract: 'v2',
		expected_items: verifiedItems,
		blocking: verifiedItems.some((item) => item.blocking)
	};
}

export function editContract(existing, patch, features, facts, evidence, approve, states, contracts = []) {
	// 未提供的字段沿用既有合同：局部补丁（如仅改 feature_id）不得清空事实引用、条件或其他已批准内容。
	const field = (key) => (Object.prototype.hasOwnProperty.call(patch, key) && typeof patch[key] === 'string')
		? patch[key].trim()
		: (typeof existing?.[key] === 'string' ? existing[key].trim() : '');
	const featureId = field('feature_id');
	if (!features.some((item) => item.feature_id === featureId)) throw new Error('请选择现有功能点');
	const transition = field('transition_ref');
	if (transition && !states.some((machine) => machine.feature_id === featureId && machine.transitions.some((entry) => entry.transition_id === transition))) {
		throw new Error('请选择所属功能点中的状态转移');
	}
	const factIds = new Set(facts.map((item) => item.fact_id));
	const refs = [...new Set([...(existing?.fact_refs || []), ...(Array.isArray(patch.fact_refs) ? patch.fact_refs : [])])];
	if (refs.some((ref) => !factIds.has(ref))) throw new Error('存在无效的事实编号');
	const linkedEvidence = new Set(facts.filter((fact) => refs.includes(fact.fact_id)).flatMap((fact) => fact.evidence_refs || []));
	const requiresFragments = evidence.some((item) => linkedEvidence.has(item.id) && item.fragments?.length);
	const obligationContract = requiresFragments || existing?.obligation_contract === 'v2' ? 'v2' : (field('obligation_contract') || existing?.obligation_contract || '');
	const rawExpectedItems = Array.isArray(patch.expected_items) ? patch.expected_items : existing?.expected_items;
	const expectedItems = Array.isArray(rawExpectedItems)
		? (obligationContract === 'v2'
			? verifyStructuredExpectedItems(rawExpectedItems, {
				fact_refs: refs,
				condition: field('condition'),
				trigger: field('trigger'),
				scope: field('scope') || existing?.scope || '',
				expected: field('expected')
			}, facts, evidence, { recomputeId: false })
			: rawExpectedItems.map((e) => normalizeObligation(e, { fact_refs: refs, condition: field('condition'), trigger: field('trigger'), scope: field('scope') || existing?.scope || '' })))
		: undefined;
	// 顶层与判据级 fact_refs 双向补齐，避免只写一侧导致来源丢失。
	const itemFactRefs = (expectedItems || []).flatMap((entry) => Array.isArray(entry.fact_refs) ? entry.fact_refs : [])
		.filter((ref) => factIds.has(ref));
	if (itemFactRefs.length) {
		for (const ref of itemFactRefs) if (!refs.includes(ref)) refs.push(ref);
	}
	const derivedExpected = expectedItems?.length
		? expectedItems.map((e) => (e.object && e.target ? `${e.object}：${e.target}` : (e.target || e.object))).filter(Boolean).join('；')
		: '';
	const dedupeConflict = patch.dedupe_conflict !== undefined ? (patch.dedupe_conflict || null) : (existing?.dedupe_conflict || null);
	const contract = {
		contract_id: existing?.contract_id || 'RC-' + randomUUID(),
		feature_id: featureId,
		transition_ref: transition,
		fact_refs: refs,
		title: field('title'),
		type: field('type') || existing?.type || '',
		trigger: field('trigger'),
		condition: field('condition'),
		expected: field('expected') || derivedExpected,
		rule_ids: [...new Set((Array.isArray(patch.rule_ids) ? patch.rule_ids : (existing?.rule_ids || [])).filter((id) =>
			['baseline', 'boundary', 'transition', 'combination', 'exception', 'timeout', 'recovery', 'permission', 'interaction'].includes(id)))],
		// 完整规则引用另存：短名白名单只服务旧合同，不得丢弃带修订的 TKR ID。
		tkr_rule_refs: (Array.isArray(patch.tkr_rule_refs) ? patch.tkr_rule_refs : (existing?.tkr_rule_refs || [])).filter((ref) => ref && typeof ref.rule_id === 'string')
			.map((ref) => ({ rule_id: ref.rule_id, revision: Number(ref.revision) || null })),
		verification: field('verification'),
		interactions: field('interactions'),
		recovery: field('recovery'),
		scope: field('scope') || existing?.scope || '',
		source_type: field('source_type') || existing?.source_type || 'explicit',
		...(obligationContract ? { obligation_contract: obligationContract } : {}),
		...(dedupeConflict ? { dedupe_conflict: dedupeConflict } : {}),
		expected_items: expectedItems,
		obligations: Array.isArray(patch.obligations) ? patch.obligations : existing?.obligations,
		priority: ['P0', 'P1', 'P2'].includes(field('priority')) ? field('priority') : (existing?.priority || ''),
		status: 'draft'
	};
	const blockingReasons = contractBlockingReasons(contract);
	// 清除语义缺口需要换到已经核验的来源，或应用带来源版本的事实裁决。
	for (const prior of existing?.expected_items || []) {
		if (!prior.unresolved && !prior.blocking) continue;
		const remaining = (expectedItems || []).find((entry) => entry.id === prior.id || entry.object === prior.object);
		if (remaining?.blocking || remaining?.unresolved) continue;
		const resolved = remaining?.source_verified && (remaining.source?.fragment_id || remaining.source?.evidence_id)
			&& (remaining.source?.fragment_id !== prior.source?.fragment_id ||
				remaining.source?.evidence_id !== prior.source?.evidence_id ||
				remaining.source?.sha256 !== prior.source?.sha256 ||
				remaining.fact_refs.some((id) => {
					const decision = facts.find((fact) => fact.fact_id === id)?.human_decision;
					return decision?.sources?.some((source) => source.id === remaining.source.evidence_id && source.sha256 === remaining.source.sha256);
				}));
		if (!resolved) throw new Error(`「${prior.object || prior.id || '判据'}」仍需现行证据或事实裁决，不能只清除待确认标记`);
	}
	const overlaps = contractConflicts([...contracts.filter((entry) => entry.contract_id !== contract.contract_id), contract]).get(contract.contract_id);
	if (overlaps) blockingReasons.push(...overlaps);
	if (blockingReasons.length) {
		contract.blocking = true;
		contract.blocking_reasons = blockingReasons;
	}
	const elig = evaluateContractEligibility(contract, { factIds });
	// 草稿缺字段不是无声的：列表和确认动作都要点名缺哪一项。
	contract.missing_fields = elig.missingFields;
	contract.scene_type = elig.sceneType;
	if (!contract.title) throw new Error('请输入合同名称');
	if (approve) {
		if (!elig.ok) throw new Error(elig.redReasons[0] || ('请补齐' + elig.missingFields.join('、')));
		if (blockingReasons.length > 0) throw new Error('合同存在未解决阻塞项，禁止批准：' + blockingReasons.join('；'));
		const basis = contractBasis(contract, facts, evidence);
		if (!basis) throw new Error('确认前，请关联来源有效的事实并核对原文');
		contract.status = 'approved';
		contract.basis = basis;
		contract.sources = contractSources(contract, facts, evidence);
		contract.approved_at = new Date().toISOString();
	}
	return contract;
}

const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 };

export function derivePriority(contract) {
	if (['P0', 'P1', 'P2'].includes(contract?.priority)) return contract.priority;
	const rules = Array.isArray(contract?.rule_ids) ? contract.rule_ids : [];
	if (rules.some((id) => ['boundary', 'exception', 'timeout', 'recovery'].includes(id))) return 'P2';
	if (rules.some((id) => ['interaction', 'permission'].includes(id))) return 'P1';
	return 'P0';
}

function normalizeContractText(text) {
	return String(text || '').normalize('NFKC').replace(/[\s，。；：、（）()【】\[\]「」“”"'！!？?]|(?<!\d)\.(?!\d)/g, '').toLowerCase();
}

export function contractDedupeKey(item) {
	const fid = String(item?.feature_id || '').trim();
	const fullKey = JSON.stringify([fid, item?.transition_ref || '', item?.condition || '', item?.trigger || '', item?.expected || ''].map(normalizeContractText));
	const normTitle = normalizeContractText(item?.title || '');
	const titleKey = normTitle ? JSON.stringify([fid, normTitle]) : '';
	return { fullKey, titleKey };
}


const NON_TESTABLE_FACT_TYPES = new Set(['signal', 'scope', 'term', 'terms', 'glossary', 'revision', 'revision_log', 'metadata', 'overview', 'chapter', 'section']);
const contractFactIds = (contract) => {
	const refs = new Set();
	for (const ref of contract?.fact_refs || []) if (ref) refs.add(String(ref));
	for (const entry of [...(contract?.expected_items || []), ...(contract?.obligations || [])]) {
		for (const ref of entry?.fact_refs || []) if (ref) refs.add(String(ref));
		if (entry?.fact_ref) refs.add(String(entry.fact_ref));
	}
	return refs;
};

/**
 * 全链路完整性对账：facts → features → contracts → points → cases。
 * 只做缺口定位与分类，不自动补配、不修改工件、不改变审批。
 */
export function auditChain({ facts = [], features = [], contracts = [], points = [], cases = [], approvals = null, featureReconciliation = null } = {}) {
	const nonTestable = (fact) => NON_TESTABLE_FACT_TYPES.has(String(fact?.type || fact?.fact_type || '').toLowerCase());
	const factById = new Map(facts.map((fact) => [fact.fact_id, fact]));
	const featureRefs = new Set(features.flatMap((feature) => (feature.fact_refs || []).map(String)));
	const unassignedFacts = facts.filter((fact) => !featureRefs.has(String(fact.fact_id)));
	const testableUnassigned = unassignedFacts.filter((fact) => !nonTestable(fact));
	const nonTestableUnassigned = unassignedFacts.filter(nonTestable);
	const contractsByFeature = new Map();
	for (const contract of contracts) {
		const key = String(contract.feature_id || '');
		if (!contractsByFeature.has(key)) contractsByFeature.set(key, []);
		contractsByFeature.get(key).push(contract);
	}
	const factsWithoutContract = [];
	const coveredApproved = [];
	const coveredUnapproved = [];
	const contractsWithoutFactRefs = [];
	const contractStatus = { approved: 0, draft: 0, blocked: 0 };
	const contractText = (contract) => [contract.title, contract.condition, contract.trigger, contract.expected, contract.scope,
		...((contract.expected_items || []).map((entry) => `${entry.object || ''} ${entry.target || ''} ${entry.quote || ''}`)),
		...((contract.obligations || []).map((entry) => `${entry.object || ''} ${entry.target || ''}`))].join(' ').replace(/\s+/g, '');
	for (const contract of contracts) {
		const refs = contractFactIds(contract);
		const reasons = contractBlockingReasons(contract);
		if (refs.size === 0) contractsWithoutFactRefs.push({ contract_id: contract.contract_id || '', feature_id: contract.feature_id || '', title: contract.title || '' });
		const approved = contract.status === 'approved' && reasons.length === 0;
		if (approved) contractStatus.approved += 1;
		else contractStatus.draft += 1;
		if (reasons.length) contractStatus.blocked += 1;
		for (const ref of refs) {
			const bucket = approved ? coveredApproved : coveredUnapproved;
			bucket.push(ref);
		}
	}
	const coveredApprovedSet = new Set(coveredApproved);
	const coveredAnySet = new Set([...coveredApproved, ...coveredUnapproved]);
	for (const feature of features) {
		const featureContracts = contractsByFeature.get(String(feature.feature_id || '')) || [];
		const featureText = featureContracts.map(contractText).join(' ');
		for (const ref of feature.fact_refs || []) {
			const factId = String(ref);
			const fact = factById.get(factId);
			if (!fact || nonTestable(fact)) continue;
			if (coveredApprovedSet.has(factId)) continue;
			const reason = coveredUnapproved ? (coveredAnySet.has(factId) ? 'unapproved' : (featureContracts.length === 0 ? 'no_contract' : 'reference_missing')) : 'no_contract';
			const statement = String(fact.statement || '').replace(/\s+/g, '');
			const snippet = statement.length >= 8 ? statement.slice(0, 12) : statement;
			const mentionOnly = !coveredAnySet.has(factId) && featureContracts.length > 0 && snippet.length > 0 && featureText.includes(snippet);
			factsWithoutContract.push({
				fact_id: factId,
				feature_id: feature.feature_id || '',
				reason: reason === 'no_contract' && mentionOnly ? 'reference_missing' : reason,
				status: coveredAnySet.has(factId) ? 'contract_not_approved' : 'no_contract_ref'
			});
		}
	}
	const pointIds = new Set(points.map((point) => point.point_id));
	const pointFactRefs = new Set(points.flatMap((point) => (point.fact_refs || []).map(String)));
	const pointsWithBlocking = points.filter((point) => point.blocking || point.blocking_reasons?.length || (point.expected_items || []).some((entry) => entry.blocking || entry.unresolved));
	const pointsWithoutExpected = points.filter((point) => !point.expected_items?.length && !String(point.expected || '').trim());
	const casesByPoint = new Map();
	for (const item of cases) {
		const key = String(item.point_id || '');
		if (!casesByPoint.has(key)) casesByPoint.set(key, []);
		casesByPoint.get(key).push(item);
	}
	const pointsWithoutCases = points.filter((point) => !casesByPoint.has(String(point.point_id || '')));
	const casesWithEmptyExpected = cases.filter((item) => !String(item.expected || '').trim() && !(item.expected_items || []).some((entry) => entry && !entry.blocking && !entry.unresolved && String(entry.target || '').trim()));
	const casesWithPending = cases.filter((item) => (item.expected_items || []).some((entry) => entry.pending || entry.unresolved || entry.blocking) || item.needs_clarification || item.pending_items?.length);
	const factsWithoutPoints = [...pointFactRefs].filter((ref) => !factById.has(ref));
	const stages = {
		facts: { total: facts.length, testable: facts.filter((fact) => !nonTestable(fact)).length, non_testable: facts.filter(nonTestable).length },
		features: { total: features.length, unassigned_testable: testableUnassigned.length, unassigned_non_testable: nonTestableUnassigned.length,
			named_gaps: Array.isArray(featureReconciliation?.named_gaps) ? featureReconciliation.named_gaps : [] },
		contracts: { total: contracts.length, ...contractStatus, without_fact_refs: contractsWithoutFactRefs.length,
			facts_without_contract: factsWithoutContract.length,
			by_reason: factsWithoutContract.reduce((acc, entry) => { acc[entry.reason] = (acc[entry.reason] || 0) + 1; return acc; }, {}) },
		points: { total: points.length, without_expected: pointsWithoutExpected.length, blocking: pointsWithBlocking.length,
			orphan_fact_refs: factsWithoutPoints.length },
		cases: { total: cases.length, points_without_cases: pointsWithoutCases.length, empty_expected: casesWithEmptyExpected.length, with_pending: casesWithPending.length }
	};
	let firstMissingStage = '';
	if (testableUnassigned.length) firstMissingStage = 'features';
	else if (factsWithoutContract.length || contractsWithoutFactRefs.length) firstMissingStage = 'contracts';
	else if (pointsWithoutExpected.length || pointsWithoutCases.length || points.length === 0) firstMissingStage = pointsWithoutCases.length && cases.length ? 'cases' : 'points';
	else if (casesWithEmptyExpected.length) firstMissingStage = 'cases';
	return {
		stages,
		first_missing_stage: firstMissingStage || null,
		unassigned_facts: testableUnassigned.map((fact) => ({ fact_id: fact.fact_id, type: fact.type || fact.fact_type || '' })),
		non_testable_unassigned: nonTestableUnassigned.map((fact) => ({ fact_id: fact.fact_id, type: fact.type || fact.fact_type || '' })),
		facts_without_contract: factsWithoutContract,
		contracts_without_fact_refs: contractsWithoutFactRefs,
		points_without_cases: pointsWithoutCases.map((point) => point.point_id).filter(Boolean),
		cases_with_empty_expected: casesWithEmptyExpected.map((item) => item.case_id || item.point_id).filter(Boolean),
		cases_with_pending: casesWithPending.map((item) => item.case_id || item.point_id).filter(Boolean),
		stale_approvals: Array.isArray(approvals?.stale) ? approvals.stale : []
	};
}

export function contractPoints(contracts, context = {}) {
	const items = [];
	const crossConflicts = contractConflicts(contracts);
	const byFull = new Map();
	const byFullObKey = new Map();
	const toPointExpected = (item, derived, hasExplicitList, conflictMsg = '') => {
		const isV2 = item?.obligation_contract === 'v2';
		return derived.map((ob) => {
			const unresolved = [ob.unresolved, conflictMsg].filter(Boolean).join('；');
			const blocking = Boolean(ob.blocking || unresolved);
			return {
				id: ob.id || ob.obligation_id,
				obligation_id: ob.obligation_id,
				semantic_digest: ob.semantic_digest,
				kind: ob.kind,
				object: ob.object,
				target: ob.target,
				condition: ob.condition || item?.condition || '',
				trigger: ob.trigger || item?.trigger || '',
				scope: ob.scope || item?.scope || '',
				polarity: ob.polarity,
				source_type: blocking ? 'needs_clarification' : ob.source_type,
				...(isV2 ? { fact_refs: ob.fact_refs || [], evidence_refs: ob.evidence_refs || [] } : {}),
				signal: ob.signal || '',
				...(ob.signals?.length ? { signals: ob.signals } : {}),
				direction: ob.direction || '',
				variant_id: ob.variant_id || '',
				evidence_version: ob.evidence_version || '',
				source: ob.source || null,
				...(hasExplicitList ? {} : { derived_from_text: true }),
				quote: ob.source?.quote || ob.quote || '',
				frames: ob.frames || 0,
				delay_s: ob.delay_s || 0,
				since: ob.since || '',
				unresolved,
				blocking
			};
		});
	};
	for (const item of contracts) {
		if (classifySceneType(item) === 'static_or_scope') {
			if (Array.isArray(context.skipped)) context.skipped.push({ contract_id: item.contract_id || '', reason: 'static_or_scope', title: item.title || '' });
			continue;
		}
		const hasExplicitList = Boolean((Array.isArray(item.expected_items) && item.expected_items.length) || (Array.isArray(item.obligations) && item.obligations.length));
		const derived = deriveObligationsFromContract(item, context);
		const expectedItems = toPointExpected(item, derived, hasExplicitList);
		const { fullKey } = contractDedupeKey(item);
		const previous = byFull.get(fullKey);
		const nextPriority = derivePriority(item);
		const curObKey = contractObligationSetKey(item, context);
		if (previous) {
			if (curObKey === byFullObKey.get(fullKey)) {
				previous.fact_refs = [...new Set([...previous.fact_refs, ...(item.fact_refs || [])])];
				previous.contract_refs.push(item.contract_id);
				const seenOb = new Set((previous.expected_items || []).map((e) => e.obligation_id || e.id));
				for (const ei of expectedItems) {
					if (!seenOb.has(ei.obligation_id || ei.id)) {
						previous.expected_items.push(ei);
						seenOb.add(ei.obligation_id || ei.id);
					}
				}
				if ((PRIORITY_RANK[nextPriority] ?? 9) < (PRIORITY_RANK[previous.priority] ?? 9)) {
					previous.priority = nextPriority;
				}
				continue;
			}
			const conflictMsg = `合同去重冲突：与「${previous.requirement || previous.point_id}」主键相同但义务集合不一致，禁止静默合并`;
			const conflictExpected = toPointExpected(item, derived, hasExplicitList, conflictMsg);
			const conflictPoint = {
				point_id: `T-${String(items.length + 1).padStart(4, '0')}`,
				requirement: item.title, feature_id: item.feature_id, condition: item.condition,
				action: item.trigger, expected: item.expected, fact_refs: [...(item.fact_refs || [])],
				transition_ref: item.transition_ref || '',
				scope: item.scope || '',
				source_type: 'needs_clarification',
				dedupe_conflict: {
					kind: 'same_key_diff_obligations',
					conflicting_point_id: previous.point_id,
					message: conflictMsg
				},
				blocking: true,
				expected_items: conflictExpected,
				contract_refs: [item.contract_id], priority: nextPriority, review_status: 'candidate'
			};
			items.push(conflictPoint);
			continue;
		}
		const conflictPairs = obligationConflictPairs(expectedItems);
		const splitByCondition = conflictPairs.length > 0 && conflictPairs.every((pair) => pair.splittable);
		const unresolvedConflictPairs = conflictPairs.filter((pair) => !pair.splittable);
		if (unresolvedConflictPairs.length) {
			const conflictIds = new Set(unresolvedConflictPairs.flatMap((pair) => [pair.a, pair.b]));
			for (const entry of expectedItems) {
				if (conflictIds.has(entry.id) || conflictIds.has(entry.assertion_ref)) {
					entry.blocking = true;
					entry.unresolved = [entry.unresolved, `同一观察窗存在无法证明互斥前提的冲突预期（${unresolvedConflictPairs.map((p) => `${p.target_a} / ${p.target_b}`).join('；')}）`].filter(Boolean).join('；');
				}
			}
		}
		const globalReasons = [];
		if (item.dedupe_conflict) globalReasons.push(item.dedupe_conflict.message || '合同去重存在同键异义务冲突');
		if (item.condition_conflict) globalReasons.push(item.condition_conflict.message || item.condition_conflict || '同一观察对象存在互斥条件分支冲突');
		for (const reason of crossConflicts.get(item.contract_id) || []) globalReasons.push(reason);
		if (item.obligation_contract === 'v2' && expectedItems.length === 0) globalReasons.push('新生成结构化合同缺少有效 expected_items，禁止绕过来源核验');
		const entryBlocked = (entry) => Boolean(entry.blocking || entry.unresolved);
		const hasAnyBlocked = expectedItems.some(entryBlocked);
		if (item.blocking && !hasAnyBlocked) globalReasons.push(String(item.unresolved || '合同存在未解决阻断项').trim());
		const hasAnyClear = expectedItems.some((entry) => !entryBlocked(entry));
		// 混合合同：无独立来源的“确定”义务不得借拆分脱离阻断范围。
		if (hasAnyBlocked && hasAnyClear) {
			for (const entry of expectedItems) {
				if (entryBlocked(entry)) continue;
				const hasOwnSource = Boolean((Array.isArray(entry.fact_refs) && entry.fact_refs.some(Boolean))
					|| (Array.isArray(entry.evidence_refs) && entry.evidence_refs.some(Boolean)));
				if (!hasOwnSource) {
					entry.blocking = true;
					entry.source_type = 'needs_clarification';
					entry.unresolved = [entry.unresolved, '义务缺少独立来源引用，禁止脱离阻断独立生成'].filter(Boolean).join('；');
				}
			}
		}
		const splitByBool = hasAnyBlocked && expectedItems.some((entry) => !entryBlocked(entry));
		const makePoint = (label, group) => {
			const groupConflictPairs = unresolvedConflictPairs.filter((pair) => group.some((entry) => entry.id === pair.a || entry.id === pair.b || entry.assertion_ref === pair.a || entry.assertion_ref === pair.b));
			const groupReasons = [...new Set([
				...globalReasons,
				...group.filter(entryBlocked).map((entry) => String(entry.unresolved || (entry.object ? `存在未解决阻断项「${entry.object}」` : '存在未解决阻断项')).trim()),
				...groupConflictPairs.map((p) => `条件冲突：${p.object} 同时要求「${p.target_a}」与「${p.target_b}」`)
			].filter(Boolean))];
			const blocked = groupReasons.length > 0;
			return {
				point_id: `T-${String(items.length + 1).padStart(4, '0')}`,
				requirement: label ? `${item.title}（${label}）` : item.title, feature_id: item.feature_id, condition: group[0]?.condition || item.condition,
				action: item.trigger, expected: item.expected, fact_refs: [...new Set([...(item.fact_refs || []), ...group.flatMap((entry) => entry.fact_refs || [])])],
				transition_ref: item.transition_ref || '',
				scope: item.scope || '',
				source_type: group.some((entry) => entry.source_type === 'needs_clarification') || blocked ? 'needs_clarification' : (item.source_type || 'explicit'),
				...(item.dedupe_conflict ? { dedupe_conflict: item.dedupe_conflict } : {}),
				...(blocked ? { blocking: true, blocking_reasons: groupReasons } : {}),
				parent_contract_ref: item.contract_id,
				expected_items: group,
				contract_refs: [item.contract_id], priority: nextPriority, review_status: 'candidate'
			};
		};
		let point;
		if (splitByCondition || splitByBool) {
			const groups = new Map();
			for (const entry of expectedItems) {
				const condKey = splitByCondition ? String(entry.condition || '') : '';
				const bucket = splitByBool ? (entryBlocked(entry) ? 'blocked' : 'clear') : '';
				const key = JSON.stringify([condKey, bucket]);
				if (!groups.has(key)) groups.set(key, { conditionText: condKey, blocked: bucket === 'blocked', entries: [] });
				groups.get(key).entries.push(entry);
			}
			for (const groupInfo of groups.values()) {
				const tags = [];
				if (splitByCondition) tags.push(`前提：${groupInfo.conditionText || '默认'}`);
				if (splitByBool) tags.push(groupInfo.blocked ? '未决待裁决' : '可独立验证');
				const split = makePoint(tags.join('·'), groupInfo.entries);
				items.push(split);
			}
			byFull.set(fullKey, items[items.length - groups.size]);
			byFullObKey.set(fullKey, curObKey);
			continue;
		}
		point = makePoint('', expectedItems);
		items.push(point);
		byFull.set(fullKey, point);
		byFullObKey.set(fullKey, curObKey);
	}
	return items;
}
