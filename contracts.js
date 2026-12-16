import { randomUUID } from 'node:crypto';
import { digestOf } from './artifacts.js';
import { evaluateContractEligibility, classifySceneType } from './scene-eligibility.js';
import { COMPOUND_OBJECT_RE, UNNAMED_DISPLAY_RE, deriveObligationsFromContract, detectPolarity, normalizeObligation } from './obligations.js';

export function contractBasis(contract, facts, evidence) {
	const factById = new Map(facts.map((item) => [item.fact_id, item]));
	const evidenceById = new Map(evidence.map((item) => [item.id, item]));
	const sources = contract.fact_refs.map((id) => {
		const fact = factById.get(id);
		if (!fact?.evidence_refs?.length) return null;
		const refs = fact.evidence_refs.map((ref) => evidenceById.get(ref));
		if (refs.some((ref) => !ref)) return null;
		return [id, fact.statement, refs.map((ref) => [ref.id, ref.source, ref.location, ref.sha256 || digestOf(ref.text)])];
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
			evidence: refs.map((ref) => ({
				id: ref.id, source: ref.source, location: ref.location,
				source_id: ref.source_id || '', version: ref.source_version || '',
				sha256: ref.sha256 || digestOf(ref.text), quote: ref.text || ''
			}))
		};
	});
}

function normalizeQuoteText(text) {
	return String(text || '')
		.replace(/【表格片段：[^】]*】/g, '')
		.normalize('NFKC')
		.replace(/[“”「」『』"]/g, '"')
		.replace(/[‘’']/g, "'")
		.replace(/[，,]/g, ',')
		.replace(/[：:]/g, ':')
		.replace(/[；;]/g, ';')
		.replace(/[（(]/g, '(')
		.replace(/[）)]/g, ')')
		.replace(/[【\[]/g, '[')
		.replace(/[】\]]/g, ']')
		.replace(/\s+/g, '')
		.toLowerCase();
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
	const list = Array.isArray(contract.expected_items) && contract.expected_items.length
		? contract.expected_items
		: (Array.isArray(contract.obligations) && contract.obligations.length ? contract.obligations : []);
	if (contract.obligation_contract === 'v2' && list.length === 0) {
		reasons.push('新生成结构化合同缺少有效 expected_items，禁止绕过来源核验');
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
			quoteHitEv = matchedEvs.find((ev) => quoteMatchesEvidence(rawQuote, ev.quote || '')) || null;
			if (!quoteHitEv) {
				gaps.push(`原文引文「${rawQuote.slice(0, 40)}」未在关联证据（${itemEvRefs.join('、')}）原文中逐字命中`);
			}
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

export function editContract(existing, patch, features, facts, evidence, approve, states) {
	const field = (key) => typeof patch[key] === 'string' ? patch[key].trim() : '';
	const featureId = field('feature_id');
	if (!features.some((item) => item.feature_id === featureId)) throw new Error('请选择现有功能点');
	const transition = field('transition_ref');
	if (transition && !states.some((machine) => machine.feature_id === featureId && machine.transitions.some((entry) => entry.transition_id === transition))) {
		throw new Error('请选择所属功能点中的状态转移');
	}
	const factIds = new Set(facts.map((item) => item.fact_id));
	const refs = [...new Set(Array.isArray(patch.fact_refs) ? patch.fact_refs : [])];
	if (refs.some((ref) => !factIds.has(ref))) throw new Error('存在无效的事实编号');
	const obligationContract = field('obligation_contract') || existing?.obligation_contract || '';
	const expectedItems = Array.isArray(patch.expected_items)
		? (obligationContract === 'v2'
			? verifyStructuredExpectedItems(patch.expected_items, {
				fact_refs: refs,
				condition: field('condition'),
				trigger: field('trigger'),
				scope: field('scope') || existing?.scope || '',
				expected: field('expected')
			}, facts, evidence, { recomputeId: false })
			: patch.expected_items.map((e) => normalizeObligation(e, { fact_refs: refs, condition: field('condition'), trigger: field('trigger'), scope: field('scope') || existing?.scope || '' })))
		: (Array.isArray(existing?.expected_items) ? existing.expected_items : undefined);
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
		rule_ids: [...new Set(Array.isArray(patch.rule_ids) ? patch.rule_ids.filter((id) =>
			['baseline', 'boundary', 'transition', 'combination', 'exception', 'timeout', 'recovery', 'permission', 'interaction'].includes(id)) : [])],
		// 完整规则引用另存：短名白名单只服务旧合同，不得丢弃带修订的 TKR ID。
		tkr_rule_refs: Array.isArray(patch.tkr_rule_refs) ? patch.tkr_rule_refs.filter((ref) => ref && typeof ref.rule_id === 'string')
			.map((ref) => ({ rule_id: ref.rule_id, revision: Number(ref.revision) || null })) : [],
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

export function contractPoints(contracts, context = {}) {
	const items = [];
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
				...(ob.condition && ob.condition !== (item?.condition || '') ? { condition: ob.condition } : {}),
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
		if (classifySceneType(item) === 'static_or_scope') continue;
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
		const point = {
			point_id: `T-${String(items.length + 1).padStart(4, '0')}`,
			requirement: item.title, feature_id: item.feature_id, condition: item.condition,
			action: item.trigger, expected: item.expected, fact_refs: [...(item.fact_refs || [])],
			transition_ref: item.transition_ref || '',
			scope: item.scope || '',
			source_type: item.source_type || 'explicit',
			...(item.dedupe_conflict ? { dedupe_conflict: item.dedupe_conflict } : {}),
			...(item.blocking ? { blocking: true } : {}),
			expected_items: expectedItems,
			contract_refs: [item.contract_id], priority: nextPriority, review_status: 'candidate'
		};
		items.push(point);
		byFull.set(fullKey, point);
		byFullObKey.set(fullKey, curObKey);
	}
	return items;
}
