/**
 * 三源自动对齐引擎（B3 / S04 / T20）：
 * 跨批次按行为义务关联已确认协议依赖与 UI 图证，不受 25 条模型批次边界限制；
 * 仅唯一精确且未被拒绝且来源版本未过期时自动关联；纯 UI 义务绝不强填 signals[]。
 */
import { classifyProtocolRole } from './signal-audit.js';

function norm(v) {
	return String(v || '').replace(/[\s_-]/g, '').toLowerCase();
}

/**
 * 跨批次按行为义务对齐协议信号与 UI 控件。
 * @param {object[]} obligationsOrPoints 义务或测试点列表
 * @param {object} bindingsDoc bindings.json 文档
 * @param {object} signalBundle buildSignalIndex 返回的多索引对象
 * @param {object} [options] { enabledSources?: string[], sourceVersions?: object }
 */
export function alignObligationsWithSources(obligationsOrPoints = [], bindingsDoc = { items: [] }, signalBundle = null, options = {}) {
	const bindings = Array.isArray(bindingsDoc?.items) ? bindingsDoc.items : [];
	const boundByName = new Map();
	const rejectedKeys = new Set();
	for (const b of bindings) {
		const sName = String(b.subject?.name || '').trim();
		if (!sName) continue;
		if (b.status === 'rejected') {
			const rejList = Array.isArray(b.rejected_candidates) ? b.rejected_candidates : (b.rejected_target ? [{ target: b.rejected_target }] : []);
			for (const r of rejList) {
				rejectedKeys.add(`${sName}|${r.target?.message_id || ''}|${r.target?.name || ''}`);
			}
			continue;
		}
		if (b.status === 'bound' && b.target) {
			boundByName.set(sName, b);
		}
	}

	const aligned = [];
	for (const item of obligationsOrPoints) {
		const kind = String(item.kind || '');
		const expSignals = [...new Set([
			...(item.signals || []),
			item.signal,
			...(item.expected_items || []).flatMap((e) => [e?.signal, ...(e?.signals || [])])
		].filter(Boolean))];
		// 纯 UI 义务且未显式点名信号时，绝不强填 signals[]
		const isPureUi = (/^ui_|^state_observation|^static/.test(kind) || !(item.expected_items || []).some((e) => /^can_/.test(e.kind || '')))
			&& expSignals.length === 0
			&& !/[A-Z][A-Za-z0-9]*_[A-Za-z0-9_]+/.test(`${item.object || ''} ${item.target || ''} ${item.expected || ''}`);
		if (isPureUi) {
			aligned.push({
				id: item.obligation_id || item.point_id || item.id,
				mode: 'pure_ui',
				signals: [],
				candidates: [],
				needs_review: []
			});
			continue;
		}

		// 从跨批次绑定的全部信号中按 exact / normalized / fact_refs 查找
		const confirmedSignals = [];
		const candidateSignals = [];
		const needsReview = [];
		const tokens = new Set(expSignals);
		const expItemsText = (item.expected_items || []).map((e) => `${e?.object || ''} ${e?.target || ''} ${e?.signal || ''}`).join(' ');
		for (const m of `${item.object || ''} ${item.target || ''} ${item.expected || ''} ${item.action || ''} ${expItemsText}`.matchAll(/\b([A-Z][A-Za-z0-9]{2,}_[A-Za-z0-9_]+)\b/g)) {
			tokens.add(m[1]);
		}
		// 也包含跨批次 bindings 中 fact_ids 与当前行为义务 fact_refs 重合的已绑定信号
		const itemFactSet = new Set(item.fact_refs || []);
		for (const b of bindings) {
			if (b.kind === 'signal' && b.status === 'bound' && b.subject?.name && (b.subject?.fact_ids || []).some((fid) => itemFactSet.has(fid))) {
				tokens.add(b.subject.name);
			}
		}

		for (const tok of tokens) {
			const bound = boundByName.get(tok);
			if (bound) {
				// 校验绑定来源版本是否与当前启用版本一致
				const srcKey = bound.target?.source_rel || bound.target?.source || '';
				const curVer = options.sourceVersions?.[srcKey] ?? options.sourceVersions?.[bound.target?.source || ''];
				const boundVer = bound.target?.source_version || '';
				if (curVer && boundVer && curVer !== boundVer) {
					needsReview.push({ token: tok, reason: 'protocol_version_changed', detail: `绑定版本 ${boundVer} 与当前版本 ${curVer} 不一致` });
				} else {
					const role = classifyProtocolRole(bound.target.transmitter, `${item.target || ''} ${item.expected || ''}`);
					confirmedSignals.push({
						name: bound.target.name || tok,
						message: bound.target.message || '',
						message_id: bound.target.message_id || '',
						transmitter: bound.target.transmitter || '',
						direction: role.direction,
						business_role: role.business_role,
						evidence_ref: bound.evidence_ref || item.source?.evidence_id || ''
					});
				}
				continue;
			}
			if (signalBundle) {
				const exactHits = (signalBundle.byExact?.get(tok) || []).filter((c) => !rejectedKeys.has(`${tok}|${c.message_id || ''}|${c.name || ''}`));
				const normHits = (signalBundle.byNormalized?.get(norm(tok)) || []).filter((c) => !rejectedKeys.has(`${tok}|${c.message_id || ''}|${c.name || ''}`));
				if (exactHits.length === 1 && !signalBundle.collisions?.has(norm(tok))) {
					const hit = exactHits[0];
					const role = classifyProtocolRole(hit.transmitter, `${item.target || ''} ${item.expected || ''}`);
					confirmedSignals.push({
						name: hit.name,
						message: hit.message,
						message_id: hit.message_id,
						transmitter: hit.transmitter,
						direction: role.direction,
						business_role: role.business_role,
						evidence_ref: item.source?.evidence_id || ''
					});
				} else if (normHits.length > 0) {
					candidateSignals.push(...normHits.map((c) => ({ ...c, token: tok, reason: exactHits.length > 1 ? 'ambiguous_collision' : 'approximate_only' })));
					needsReview.push({ token: tok, reason: exactHits.length > 1 ? 'ambiguous_collision' : 'approximate_only' });
				} else {
					needsReview.push({ token: tok, reason: 'unmatched_or_rejected' });
				}
			}
		}
		aligned.push({
			id: item.obligation_id || item.point_id || item.id,
			mode: confirmedSignals.length ? 'protocol_aligned' : 'protocol_pending',
			signals: confirmedSignals,
			candidates: candidateSignals,
			needs_review: needsReview
		});
	}
	return aligned;
}
