import { apiCall, toArray } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';

const PAGE_SIZE = 80;

function missingContractFields(c) {
	return !String(c?.expected || '').trim() ? ['可观察预期'] : [];
}

export function RequirementsStep() {
	const {
		projectId, moduleId, workbench, canEdit, liveRun,
		refreshWorkbench, startGenerate, navigate, notify,
		openEvidence, setConfirmModal, revision, bumpRevision
	} = useWorkspace();
	const isGenerating = Boolean(liveRun?.running);

	const [tab, setTab] = React.useState('contracts'); // contracts | questions | facts | features | states | bindings
	const [ecsmData, setEcsmData] = React.useState(null);
	const [artData, setArtData] = React.useState(null);
	const [questions, setQuestions] = React.useState([]);
	const [legacyQuestions, setLegacyQuestions] = React.useState([]);
	const [conflicts, setConflicts] = React.useState([]);
	const [bindings, setBindings] = React.useState([]);
	const [selected, setSelected] = React.useState(null);
	const [answerText, setAnswerText] = React.useState('');
	const [search, setSearch] = React.useState('');
	const [contractFilter, setContractFilter] = React.useState('all'); // all | incomplete | draft | approved
	const [page, setPage] = React.useState(1);

	const [editingContractId, setEditingContractId] = React.useState('');
	const [contractDraft, setContractDraft] = React.useState({});

	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');
	const [pilotOpen, setPilotOpen] = React.useState(false);
	const [pilotBatches, setPilotBatches] = React.useState(1);
	const [pilotSection, setPilotSection] = React.useState('');
	const [remainingBatches, setRemainingBatches] = React.useState({ facts: 0, features: 0 });
	const [conflictsVersion, setConflictsVersion] = React.useState(0);
	const [conflictSuggestions, setConflictSuggestions] = React.useState([]);
	const [bindingStats, setBindingStats] = React.useState(null);
	const [conflictDraft, setConflictDraft] = React.useState({ conclusion: '', rationale: '', reviewer: '需求评审人' });
	const pendingFocusContractRef = React.useRef('');

	const loadedRef = React.useRef(false);
	const loadSeqRef = React.useRef(0);
	const loadAll = React.useCallback(async () => {
		const seq = ++loadSeqRef.current;
		if (!projectId) return;
		if (!loadedRef.current) setLoading(true);
		try {
			const [ecsmRes, artRes, qRes, cRes, bRes] = await Promise.all([
				apiCall('ecsm.view', { project: projectId, module: moduleId }).catch(() => null),
				apiCall('artifacts.load', { project: projectId, module: moduleId }).catch(() => null),
				apiCall('questions.list', { project: projectId, module: moduleId }).catch(() => ({ items: [] })),
				apiCall('conflicts.view', { project: projectId, module: moduleId }).catch(() => ({ items: [] })),
				apiCall('binding.list', { project: projectId, module: moduleId }).catch(() => ({ items: [] }))
			]);
			if (seq !== loadSeqRef.current) return;
			setEcsmData(ecsmRes);
			setArtData(artRes);
			setQuestions(toArray(qRes?.document?.items || qRes?.items));
			setLegacyQuestions(toArray(qRes?.legacy));
			setConflicts(toArray(cRes?.items));
			setConflictsVersion(cRes?.version ?? 0);
			setConflictSuggestions(toArray(cRes?.suggestions));
			setBindings(toArray(bRes?.document?.items || bRes?.items));
			setBindingStats(bRes?.stats || null);
			loadedRef.current = true;
			let focusId = '';
			try {
				focusId = sessionStorage.getItem('cts.nb.focusContract') || '';
				if (focusId) sessionStorage.removeItem('cts.nb.focusContract');
			} catch {}
			if (focusId) {
				pendingFocusContractRef.current = focusId;
				setTab('contracts');
				setContractFilter('all');
				setSearch(focusId);
			}
			setSelected((prev) => {
				if (focusId) {
					return toArray(ecsmRes?.model?.inputs?.contracts?.items).find((x) => x.contract_id === focusId) || null;
				}
				if (!prev) return null;
				if (prev.contract_id) {
					return toArray(ecsmRes?.model?.inputs?.contracts?.items).find((x) => x.contract_id === prev.contract_id) || null;
				}
				return prev;
			});
		} catch (e) {
			if (seq === loadSeqRef.current) notify(e.message || '加载需求数据失败', 'fail');
		} finally {
			if (seq === loadSeqRef.current) setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => {
		loadedRef.current = false;
		setQuestions([]);
		setLegacyQuestions([]);
		setSelected(null);
		setAnswerText('');
		return () => { loadSeqRef.current += 1; };
	}, [projectId, moduleId]);
	React.useEffect(() => { loadAll(); }, [loadAll, revision]);
	React.useEffect(() => {
		setPage(1);
		setEditingContractId('');
		if (pendingFocusContractRef.current) {
			const targetId = pendingFocusContractRef.current;
			pendingFocusContractRef.current = '';
			const found = toArray(ecsmData?.model?.inputs?.contracts?.items).find((x) => x.contract_id === targetId);
			if (found) {
				setSelected(found);
				return;
			}
		}
		setSelected(null);
	}, [tab, contractFilter, search]);

	const contracts = toArray(ecsmData?.model?.inputs?.contracts?.items);
	const facts = toArray(artData?.facts?.items);
	const features = toArray(artData?.features?.items);
	const states = toArray(artData?.states?.items);

	const factById = React.useMemo(() => new Map(facts.map((f) => [f.fact_id, f])), [facts]);
	const featureById = React.useMemo(() => new Map(features.map((f) => [f.feature_id, f])), [features]);
	const ecsmFeatureMap = React.useMemo(
		() => new Map(toArray(ecsmData?.model?.features).map((f) => [f.feature_id, f])),
		[ecsmData]
	);
	const changedStateSet = React.useMemo(() => new Set(toArray(ecsmData?.changedStateSources)), [ecsmData]);
	const contractTriageById = artData?.triage?.contracts?.byId || {};

	const incompleteContracts = React.useMemo(
		() => contracts.filter((c) => c.status !== 'approved' && missingContractFields(c).length > 0),
		[contracts]
	);
	const unapprovedContracts = contracts.filter((c) => c.status !== 'approved').length;
	const pendingQuestions = questions.filter((q) => q.status !== 'answered' && q.status !== 'dismissed').length;
	const openConflicts = conflicts.filter((c) => c.status === 'open').length;

	const issueAndQuestions = React.useMemo(() => [
		...conflicts.map((c) => ({ ...c, _kind: 'conflict' })),
		...questions.map((q) => ({ ...q, _kind: 'question' }))
	], [conflicts, questions]);

	const handleGenerateStage = (kind, label, nextTab, extraPayload = {}) => {
		const payload = { kind, ...extraPayload };
		if (kind === 'contracts') {
			const featureIds = features.map((f) => f.feature_id).filter(Boolean);
			if (!featureIds.length) {
				notify('请先归纳功能点再生成需求合同', 'warn');
				return;
			}
			payload.feature_ids = featureIds;
		}
		startGenerate(payload, {
			label,
			onDone: (res) => {
				if (kind === 'facts' || kind === 'features') {
					const rem = typeof res?.remaining_batches === 'number' ? res.remaining_batches : 0;
					setRemainingBatches((prev) => ({ ...prev, [kind]: rem }));
					if (res?.skipped_completed) {
						notify('当前范围已全部覆盖，无需续跑', 'info');
					} else if (res?.pilot && rem > 0) {
						notify(`${label}完成，剩余 ${rem} 批可一键续跑`, 'pass', 5000);
					}
				}
				if (nextTab) setTab(nextTab);
				loadAll();
			}
		});
	};

	const handleApproveAllContracts = async () => {
		setBusy('approveAll');
		try {
			const res = await apiCall('contracts.approveAll', { project: projectId, module: moduleId });
			const approvedCount = toArray(res?.approved).length;
			const blockedList = toArray(res?.blocked);
			await loadAll();
			await refreshWorkbench();
			if (blockedList.length) {
				setSelected(null);
				setEditingContractId('');
				setContractFilter('incomplete');
				setTab('contracts');
				notify(`已批准 ${approvedCount} 条合规合同；另有 ${blockedList.length} 条因缺必填项未批准，已自动筛选展示`, 'warn', 6500);
			} else {
				notify(`已批准全部 ${approvedCount} 条需求合同`, 'pass');
			}
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const startEditContract = (c) => {
		setEditingContractId(c.contract_id);
		setContractDraft({
			title: c.title || '',
			feature_id: c.feature_id || '',
			transition_ref: c.transition_ref || '',
			rule_ids: toArray(c.rule_ids).join(', '),
			fact_refs: toArray(c.fact_refs).join(', '),
			condition: c.condition || '',
			trigger: c.trigger || '',
			expected: c.expected || '',
			verification: c.verification || '',
			interactions: c.interactions || '',
			recovery: c.recovery || ''
		});
	};

	const handleSaveContract = async (item, overrides = {}, approve = false) => {
		setBusy(item.contract_id);
		try {
			const normalizedOverrides = { ...overrides };
			if (typeof normalizedOverrides.fact_refs === 'string') {
				normalizedOverrides.fact_refs = Array.from(new Set(
					normalizedOverrides.fact_refs.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)
				));
			}
			if (typeof normalizedOverrides.rule_ids === 'string') {
				normalizedOverrides.rule_ids = Array.from(new Set(
					normalizedOverrides.rule_ids.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)
				));
			}
			const patch = {
				feature_id: item.feature_id,
				transition_ref: item.transition_ref || '',
				fact_refs: toArray(item.fact_refs),
				title: item.title || '',
				trigger: item.trigger || '',
				condition: item.condition || '',
				expected: item.expected || '',
				rule_ids: toArray(item.rule_ids),
				tkr_rule_refs: toArray(item.tkr_rule_refs),
				verification: item.verification || '',
				interactions: item.interactions || '',
				recovery: item.recovery || '',
				...normalizedOverrides
			};
			await apiCall('contracts.save', {
				project: projectId,
				module: moduleId,
				id: item.contract_id,
				patch,
				approve
			});
			setEditingContractId('');
			await loadAll();
			await refreshWorkbench();
			notify(approve ? '合同已修订并批准' : '合同草稿已保存', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleDeleteContract = (item) => {
		setConfirmModal({
			title: '排除该合同条目',
			message: `确认从需求合同中移除「${item.title || item.contract_id}」？（适用于文档用途说明等非可测行为条目）`,
			danger: true,
			confirmLabel: '确认排除',
			onConfirm: async () => {
				setBusy(item.contract_id);
				try {
					await apiCall('artifact.delete', { project: projectId, module: moduleId, kind: 'contracts', id: item.contract_id });
					if (selected?.contract_id === item.contract_id) setSelected(null);
					setEditingContractId('');
					await loadAll();
					await refreshWorkbench();
					notify('已从需求合同中排除', 'pass');
				} catch (e) {
					notify(e.message, 'fail');
				} finally {
					setBusy('');
				}
			}
		});
	};

	const handleFreezeEcsm = async () => {
		setBusy('freeze');
		try {
			await apiCall('ecsm.freeze', { project: projectId, module: moduleId });
			await refreshWorkbench();
			bumpRevision();
			notify('需求基线（ECSM）已冻结，可进入测试设计', 'pass');
			navigate('testing');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleAnswerQuestion = async (qid, value = answerText) => {
		const ans = String(value || '').trim();
		if (!ans) return;
		setBusy(qid);
		try {
			await apiCall('questions.answer', { project: projectId, module: moduleId, id: qid, answer: ans });
			setAnswerText('');
			await loadAll();
			await refreshWorkbench();
			notify('已保存澄清答复', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleDismissQuestion = async (qid) => {
		setBusy(qid);
		try {
			await apiCall('questions.dismiss', { project: projectId, module: moduleId, id: qid });
			await loadAll();
			await refreshWorkbench();
			notify('已忽略该问题', 'info');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleResolveConflict = async (conflictId) => {
		const conclusion = String(conflictDraft.conclusion || '').trim();
		const reviewer = String(conflictDraft.reviewer || '').trim();
		if (!conclusion || !reviewer) {
			notify('请填写裁决结论与评审人', 'warn');
			return;
		}
		setBusy(conflictId);
		try {
			await apiCall('conflict.save', {
				project: projectId,
				module: moduleId,
				version: conflictsVersion,
				id: conflictId,
				conclusion,
				rationale: String(conflictDraft.rationale || '').trim(),
				reviewer
			});
			setConflictDraft({ conclusion: '', rationale: '', reviewer });
			await loadAll();
			await refreshWorkbench();
			notify('冲突裁决已保存', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleBindingAction = async (bindingId, action, candidateIndex = 0) => {
		setBusy(bindingId);
		try {
			await apiCall(action, { project: projectId, module: moduleId, binding_id: bindingId, candidate: candidateIndex });
			await loadAll();
			notify(action === 'binding.confirm' ? '已确认信号绑定' : '已驳回绑定', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleSuggestBindings = async () => {
		setBusy('suggest');
		try {
			await apiCall('binding.suggest', { project: projectId, module: moduleId });
			await loadAll();
			notify('已重新匹配信号绑定建议', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const primaryAction = !facts.length
		? { label: isGenerating ? `${liveRun?.label || '生成中'}…` : '1. 抽取产品事实', onClick: () => handleGenerateStage('facts', '抽取产品事实', 'facts'), disabled: !canEdit || isGenerating }
		: !features.length
			? { label: isGenerating ? `${liveRun?.label || '生成中'}…` : '2. 归纳功能点', onClick: () => handleGenerateStage('features', '归纳功能点', 'features'), disabled: !canEdit || isGenerating }
			: !contracts.length
				? { label: isGenerating ? `${liveRun?.label || '生成中'}…` : '3. 生成需求合同', onClick: () => handleGenerateStage('contracts', '生成需求合同', 'contracts'), disabled: !canEdit || isGenerating }
				: unapprovedContracts > 0
					? { label: `4. 一键批准合规合同 (${unapprovedContracts})`, onClick: handleApproveAllContracts, disabled: !canEdit || busy === 'approveAll' }
					: { label: busy === 'freeze' ? '冻结中…' : '5. 冻结需求基线并进入测试', onClick: handleFreezeEcsm, disabled: !canEdit || !facts.length || !features.length || busy === 'freeze' };

	const rawList = tab === 'contracts' ? contracts
		: tab === 'questions' ? issueAndQuestions
			: tab === 'facts' ? facts
				: tab === 'features' ? features
					: tab === 'states' ? states
						: bindings;

	const filteredList = React.useMemo(() => {
		const q = search.trim().toLowerCase();
		return rawList.filter((item) => {
			if (tab === 'contracts') {
				const miss = missingContractFields(item);
				if (contractFilter === 'incomplete' && !(item.status !== 'approved' && miss.length > 0)) return false;
				if (contractFilter === 'draft' && item.status === 'approved') return false;
				if (contractFilter === 'approved' && item.status !== 'approved') return false;
			}
			if (!q) return true;
			const id = item.contract_id || item.id || item.fact_id || item.feature_id || item.binding_id || '';
			const subj = item.subject?.name || '';
			const tgt = item.target?.name || item.target?.message || '';
			const text = `${id} ${item.title || ''} ${item.question || ''} ${item.statement || ''} ${item.name || ''} ${item.summary || ''} ${item.trigger || ''} ${item.expected || ''} ${subj} ${tgt}`;
			return text.toLowerCase().includes(q);
		});
	}, [rawList, tab, contractFilter, search]);

	const totalPages = Math.max(1, Math.ceil(filteredList.length / PAGE_SIZE));
	const safePage = Math.min(page, totalPages);
	const pagedList = filteredList.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

	const renderFactCards = (factIds, title = '关联产品事实') => {
		const refs = toArray(factIds);
		if (!refs.length) return null;
		return h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 10 } },
			h('div', { style: { fontSize: 11, fontWeight: 600, color: 'var(--ink-secondary)', marginBottom: 6 } }, `${title} (${refs.length})`),
			h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
				refs.map((fid) => {
					const f = factById.get(fid);
					return h('div', { key: fid, style: { border: '1px solid var(--border-hair)', background: 'var(--bg-canvas)', padding: '8px 10px' } },
						h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 4, flexWrap: 'wrap' } },
							h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
								h('span', { className: 'cts-badge accent' }, fid),
								f?.type ? h('span', { className: 'cts-badge' }, f.type) : null
							),
							h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
								toArray(f?.evidence_refs).map((eid) => h('button', {
									key: eid, type: 'button', className: 'cts-btn sm',
									onClick: () => openEvidence(eid)
								}, `原文 ${eid}`))
							)
						),
						h('div', { style: { fontSize: 12.5, lineHeight: 1.55 } }, f?.statement || '（未在当前事实列表找到正文）')
					);
				})
			)
		);
	};

	const renderInspectorBody = () => {
		if (!selected) {
			return h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5 } },
				'点击左侧任意条目，在此查看完整结构化字段、状态转移、绑定报文/枚举、关联事实正文及原文证据溯源。'
			);
		}

		// 1. 需求合同详情与编辑
		if (tab === 'contracts') {
			if (editingContractId === selected.contract_id) {
				return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '合同标题'),
					h('input', { className: 'cts-input', value: contractDraft.title || '', onChange: (e) => setContractDraft({ ...contractDraft, title: e.target.value }) }),
					h('div', { style: { display: 'flex', gap: 8 } },
						h('div', { style: { flex: 1 } },
							h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '状态转移引用 (transition_ref)'),
							h('input', { className: 'cts-input font-mono', value: contractDraft.transition_ref || '', onChange: (e) => setContractDraft({ ...contractDraft, transition_ref: e.target.value }) })
						),
						h('div', { style: { flex: 1 } },
							h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '规则标签 (rule_ids，逗号分隔)'),
							h('input', { className: 'cts-input font-mono', value: contractDraft.rule_ids || '', placeholder: 'baseline, transition', onChange: (e) => setContractDraft({ ...contractDraft, rule_ids: e.target.value }) })
						)
					),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '前置条件 (condition) *'),
					h('textarea', { className: 'cts-textarea', value: contractDraft.condition || '', onChange: (e) => setContractDraft({ ...contractDraft, condition: e.target.value }) }),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '触发动作 (trigger) *'),
					h('textarea', { className: 'cts-textarea', value: contractDraft.trigger || '', onChange: (e) => setContractDraft({ ...contractDraft, trigger: e.target.value }) }),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '可观察预期 (expected) *'),
					h('textarea', { className: 'cts-textarea', value: contractDraft.expected || '', onChange: (e) => setContractDraft({ ...contractDraft, expected: e.target.value }) }),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '判定方式 (verification)'),
					h('input', { className: 'cts-input', value: contractDraft.verification || '', onChange: (e) => setContractDraft({ ...contractDraft, verification: e.target.value }) }),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '交互联动 (interactions)'),
					h('input', { className: 'cts-input', value: contractDraft.interactions || '', onChange: (e) => setContractDraft({ ...contractDraft, interactions: e.target.value }) }),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '恢复条件 (recovery)'),
					h('input', { className: 'cts-input', value: contractDraft.recovery || '', onChange: (e) => setContractDraft({ ...contractDraft, recovery: e.target.value }) }),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '关联事实编号 (fact_refs，逗号分隔)'),
					h('input', { className: 'cts-input font-mono', value: contractDraft.fact_refs || '', placeholder: '例如 F-0039, F-0045', onChange: (e) => setContractDraft({ ...contractDraft, fact_refs: e.target.value }) }),
					h('div', { style: { display: 'flex', gap: 8, paddingTop: 4 } },
						h('button', { type: 'button', className: 'cts-btn sm', disabled: busy === selected.contract_id, onClick: () => handleSaveContract(selected, contractDraft, false) }, '保存草稿'),
						h('button', { type: 'button', className: 'cts-btn sm primary', disabled: busy === selected.contract_id, onClick: () => handleSaveContract(selected, contractDraft, true) }, '保存并批准')
					)
				);
			}
			const miss = missingContractFields(selected);
			const feat = featureById.get(selected.feature_id);
			const contractTriage = contractTriageById[selected.contract_id];
			return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
				h('div', { style: { fontSize: 14, fontWeight: 600 } }, selected.title),
				miss.length ? h('div', { className: 'cts-badge fail', style: { whiteSpace: 'normal', padding: '6px 8px' } },
					canEdit
						? `缺失必填项：${miss.join('、')}。点击右上角「修订」补齐，或点「排除」移除非测试条目。`
						: `缺失必填项：${miss.join('、')}（当前版本已冻结或只读，需派生新版本后修订）。`
				) : null,
				toArray(contractTriage?.reasons).length ? h('div', { className: `cts-badge ${contractTriage.bucket === 'red' ? 'fail' : 'warn'}`, style: { whiteSpace: 'normal', padding: '6px 8px' } },
					`门禁提示：${toArray(contractTriage.reasons).join('；')}`
				) : null,
				h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
					h('span', { className: 'cts-badge accent' }, `${selected.feature_id || '—'}${feat?.name ? ` · ${feat.name}` : ''}`),
					selected.transition_ref ? h('span', { className: 'cts-badge' }, `转移 ${selected.transition_ref}`) : null,
					toArray(selected.rule_ids).map((r) => h('span', { key: r, className: 'cts-badge' }, r)),
					toArray(selected.tkr_rule_refs).map((r, i) => h('span', { key: i, className: 'cts-badge font-mono' }, `${r.rule_id || r}${r.revision ? `@${r.revision}` : ''}`)),
					selected.approved_at ? h('span', { className: 'cts-badge pass font-mono' }, `批准于 ${String(selected.approved_at).slice(0, 10)}`) : null
				),
				h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12.5 } },
					h('div', null, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '前置条件'), selected.condition || '—'),
					h('div', null, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '触发动作'), selected.trigger || '—'),
					h('div', { style: { color: selected.expected ? 'var(--ink-primary)' : 'var(--state-fail)' } },
						h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '可观察预期'),
						selected.expected || '（缺失）'
					),
					selected.verification ? h('div', null, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '判定方式'), selected.verification) : null,
					selected.interactions ? h('div', null, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '交互联动'), selected.interactions) : null,
					selected.recovery ? h('div', null, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '恢复条件'), selected.recovery) : null
				),
				renderFactCards(selected.fact_refs, '依据的产品事实与原文'),
				selected.status !== 'approved' ? h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 12 } },
					h('button', {
						type: 'button', className: 'cts-btn primary sm',
						disabled: !canEdit || busy === selected.contract_id,
						onClick: () => handleSaveContract(selected, {}, true)
					}, '批准该需求合同')
				) : null
			);
		}

		// 2. 冲突与待澄清问题
		if (tab === 'questions') {
			const isConflict = selected._kind === 'conflict';
			return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
				h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
					h('span', { className: `cts-badge ${isConflict ? 'fail' : 'accent'}` }, isConflict ? `冲突 · ${selected.kind || 'conflict'}` : `问题 · ${selected.kind || ''}`),
					selected.scope ? h('span', { className: 'cts-badge' }, selected.scope) : null,
					selected.contract_id ? h('span', { className: 'cts-badge font-mono' }, selected.contract_id) : null,
					selected.ref ? h('span', { className: 'cts-badge font-mono' }, selected.ref) : null,
					selected.subject ? h('span', { className: 'cts-badge' }, selected.subject) : null,
					h('span', { className: 'cts-badge' }, selected.status || 'open'),
					selected.applied ? h('span', { className: 'cts-badge pass' }, '已回写事实') : null
				),
				h('div', { style: { fontSize: 13.5, fontWeight: 600, lineHeight: 1.5 } },
					selected.reason || selected.question || selected.title || selected.detail || selected.description || '—'
				),
				isConflict && selected.related ? h('div', { style: { border: '1px solid var(--border-hair)', padding: 8, background: 'var(--bg-canvas)', fontSize: 12 } },
					h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 4 } }, `对照合同 · ${selected.related.id || ''}`),
					h('div', { style: { fontWeight: 500 } }, selected.related.title || ''),
					selected.related.expected ? h('div', { style: { color: 'var(--ink-secondary)', marginTop: 2 } }, `预期：${selected.related.expected}`) : null
				) : null,
				isConflict && (toArray(selected.points).length || toArray(selected.cases).length) ? h('div', { className: 'font-mono', style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
					`受影响下游：测试点 ${toArray(selected.points).length} 条 · 用例 ${toArray(selected.cases).length} 条`
				) : null,
				toArray(selected.evidence_refs).length ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
					h('span', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '相关证据：'),
					toArray(selected.evidence_refs).map((eid) => h('button', { key: eid, type: 'button', className: 'cts-btn sm', onClick: () => openEvidence(eid) }, eid))
				) : null,
				isConflict && selected.conclusion ? h('div', { style: { border: '1px solid var(--border-hair)', padding: 8, background: 'var(--state-pass-soft)', fontSize: 12.5 } },
					h('div', { style: { fontWeight: 600 } }, `裁决结论：${selected.conclusion}`),
					selected.rationale ? h('div', { style: { marginTop: 4 } }, `依据：${selected.rationale}`) : null,
					(selected.reviewer || selected.resolved_at) ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 4 } },
						`${selected.reviewer || ''}${selected.resolved_at ? ` · ${String(selected.resolved_at).slice(0, 10)}` : ''}`
					) : null
				) : null,
				isConflict && selected.status === 'open' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--border-hair)', paddingTop: 10 } },
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '裁决结论 *'),
					h('textarea', { className: 'cts-textarea', value: conflictDraft.conclusion, onChange: (e) => setConflictDraft({ ...conflictDraft, conclusion: e.target.value }), placeholder: '填写最终采信的需求口径或处理结论…' }),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '裁决依据（选填）'),
					h('input', { className: 'cts-input', value: conflictDraft.rationale, onChange: (e) => setConflictDraft({ ...conflictDraft, rationale: e.target.value }), placeholder: '例如：以最新版 PRD v1.2 第 4.2 节为准' }),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '评审人 *'),
					h('input', { className: 'cts-input', value: conflictDraft.reviewer, onChange: (e) => setConflictDraft({ ...conflictDraft, reviewer: e.target.value }) }),
					h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === selected.id, onClick: () => handleResolveConflict(selected.id) }, '提交冲突裁决')
				) : null,
				selected.answer ? h('div', { style: { border: '1px solid var(--border-hair)', padding: 8, background: 'var(--state-pass-soft)', fontSize: 12.5 } },
					h('div', null, `已答复：${selected.answer}`),
					(selected.answeredAt || selected.dismissedAt) ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 4 } },
						String(selected.answeredAt || selected.dismissedAt).slice(0, 10)
					) : null
				) : null,
				!isConflict && selected.status !== 'answered' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--border-hair)', paddingTop: 10 } },
					toArray(selected.options).length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
						toArray(selected.options).map((opt, idx) => h('button', {
							key: idx, type: 'button', className: 'cts-btn sm',
							disabled: !canEdit || busy === selected.id,
							onClick: () => handleAnswerQuestion(selected.id, opt)
						}, opt))
					) : null,
					h('textarea', { className: 'cts-textarea', value: answerText, onChange: (e) => setAnswerText(e.target.value), placeholder: '或输入自定义澄清答复…' }),
					h('div', { style: { display: 'flex', gap: 8 } },
						h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || !answerText.trim() || busy === selected.id, onClick: () => handleAnswerQuestion(selected.id) }, '提交答复'),
						h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit || busy === selected.id, onClick: () => handleDismissQuestion(selected.id) }, '忽略')
					)
				) : null
			);
		}

		// 3. 产品事实详情
		if (tab === 'facts') {
			const ownerFeatures = features.filter((f) => toArray(f.fact_refs).includes(selected.fact_id));
			return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
				h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
					h('span', { className: 'cts-badge font-mono' }, selected.fact_id),
					h('span', { className: 'cts-badge' }, selected.type || 'fact'),
					selected.review_status ? h('span', { className: `cts-badge ${selected.review_status === 'approved' ? 'pass' : 'warn'}` }, selected.review_status) : null,
					ownerFeatures.length
						? ownerFeatures.map((f) => h('span', { key: f.feature_id, className: 'cts-badge' }, `${f.feature_id} ${f.name}`))
						: h('span', { className: 'cts-badge warn' }, '未归属功能点')
				),
				h('div', { style: { fontSize: 13.5, lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, selected.statement),
				selected.human_decision ? h('div', { style: { border: '1px solid var(--border-hair)', padding: 8, background: 'var(--bg-canvas)', fontSize: 12 } },
					h('strong', { style: { display: 'block', marginBottom: 4 } }, '人工澄清定论'),
					selected.human_decision.question ? h('div', { style: { color: 'var(--ink-secondary)' } }, `问题：${selected.human_decision.question}`) : null,
					selected.human_decision.answer ? h('div', null, `定论：${selected.human_decision.answer}`) : null
				) : null,
				toArray(selected.evidence_refs).length ? h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 10 } },
					h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 6 } }, '原文证据溯源（点击弹窗查看 PDF/DBC 原文）'),
					h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
						toArray(selected.evidence_refs).map((eid) => h('button', {
							key: eid, type: 'button', className: 'cts-btn sm',
							onClick: () => openEvidence(eid)
						}, `查看原文 ${eid}`))
					)
				) : null
			);
		}

		// 4. 功能点详情（展开全部关联事实正文与原文按钮）
		if (tab === 'features') {
			const ef = ecsmFeatureMap.get(selected.feature_id);
			return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
				h('div', { style: { fontSize: 14, fontWeight: 600 } }, selected.name),
				ef ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
					h('span', { className: 'cts-badge font-mono tnum' }, `状态机 ${toArray(ef.states).length} 状态 / ${toArray(ef.transitions).length} 转移`),
					ef.impact ? h('span', { className: 'cts-badge accent font-mono tnum' }, `影响测试点 ${ef.impact.points ?? 0} · 用例 ${ef.impact.cases ?? 0}`) : null
				) : null,
				selected.summary ? h('div', { style: { fontSize: 12.5, color: 'var(--ink-secondary)', whiteSpace: 'pre-wrap', lineHeight: 1.55 } }, selected.summary) : null,
				renderFactCards(selected.fact_refs, '归纳依据的产品事实')
			);
		}

		// 5. 状态机详情（完整状态列表 + 状态转移卡片 + 校验问题）
		if (tab === 'states') {
			const feat = featureById.get(selected.feature_id);
			const stateList = toArray(selected.states);
			const transList = toArray(selected.transitions);
			const issueList = toArray(selected.issues);
			const rejectedList = toArray(selected.rejected);
			const stateStale = changedStateSet.has(selected.feature_id);
			return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
				h('div', null,
					h('div', { style: { fontSize: 14, fontWeight: 600 } }, selected.name || feat?.name || selected.feature_id),
					h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 2 } },
						`${selected.feature_id} · ${stateList.length} 个状态 · ${transList.length} 条转移`
					)
				),
				stateStale ? h('div', { className: 'cts-badge warn', style: { whiteSpace: 'normal', padding: '6px 8px' } }, '上游产品事实已变更，建议重新推导该功能的状态机') : null,
				issueList.length ? h('div', { className: 'cts-badge warn', style: { whiteSpace: 'normal', padding: '6px 8px', flexDirection: 'column', alignItems: 'flex-start' } },
					issueList.map((iss, i) => h('div', { key: i }, `⚠ ${iss.code || ''}: ${iss.message || iss}`))
				) : null,
				stateList.length ? h('div', null,
					h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 6 } }, `状态定义 (${stateList.length})`),
					h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
						stateList.map((st, i) => h('div', { key: st.state_id || i, style: { border: '1px solid var(--border-hair)', padding: '6px 8px', background: 'var(--bg-canvas)', fontSize: 12 } },
							h('div', { style: { fontWeight: 600 } }, st.state_id ? h('span', { className: 'font-mono', style: { color: 'var(--accent)', marginRight: 6 } }, st.state_id) : null, st.name || st),
							st.entry ? h('div', { style: { fontSize: 11.5, color: 'var(--ink-secondary)' } }, `进入：${st.entry}`) : null,
							st.exit ? h('div', { style: { fontSize: 11.5, color: 'var(--ink-secondary)' } }, `离开：${st.exit}`) : null,
							toArray(st.evidence_refs).length ? h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 } },
								toArray(st.evidence_refs).map((eid) => h('button', { key: eid, type: 'button', className: 'cts-btn sm', onClick: () => openEvidence(eid) }, eid))
							) : null
						))
					)
				) : null,
				transList.length ? h('div', null,
					h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 6 } }, `状态转移 (${transList.length})`),
					h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
						transList.map((tr, i) => h('div', { key: tr.transition_id || i, style: { border: '1px solid var(--border-hair)', padding: '8px 10px', fontSize: 12 } },
							h('div', { className: 'font-mono', style: { fontWeight: 600, color: 'var(--accent)', marginBottom: 4 } },
								`${tr.transition_id || `TR-${i + 1}`} · ${tr.from} → ${tr.to}`
							),
							tr.trigger ? h('div', null, `触发：${tr.trigger}`) : null,
							toArray(tr.conditions).length ? h('div', { style: { color: 'var(--ink-secondary)' } }, `条件：${toArray(tr.conditions).join('；')}`) : null,
							toArray(tr.actions).length ? h('div', null, `动作：${toArray(tr.actions).join('；')}`) : null,
							toArray(tr.unbound_signals).length ? h('div', { style: { color: 'var(--state-fail)', fontSize: 11.5, marginTop: 3 } },
								`未绑定信号：${toArray(tr.unbound_signals).join('、')}`
							) : null,
							toArray(tr.evidence_refs).length ? h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 } },
								toArray(tr.evidence_refs).map((eid) => h('button', { key: eid, type: 'button', className: 'cts-btn sm', onClick: () => openEvidence(eid) }, eid))
							) : null
						))
					)
				) : null,
				rejectedList.length ? h('div', null,
					h('strong', { style: { fontSize: 11, color: 'var(--state-warn)', display: 'block', marginBottom: 6 } }, `被过滤的非法转移 (${rejectedList.length})`),
					rejectedList.map((rj, i) => h('div', { key: i, style: { fontSize: 11.5, color: 'var(--ink-secondary)', padding: '4px 6px', borderBottom: '1px solid var(--border-hair)' } },
						`${rj.from || '?'} → ${rj.to || '?'}：${rj.reason || '不合法'}`
					))
				) : null
			);
		}

		// 6. 信号与控件绑定详情（完整 subject / target / candidates / 事实正文）
		const subj = selected.subject || {};
		const tgt = selected.target || {};
		const cands = toArray(selected.candidates);
		return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
			h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
				h('span', { className: 'cts-badge' }, selected.kind === 'signal' ? '协议信号绑定' : 'UI 控件绑定'),
				h('span', { className: `cts-badge ${selected.status === 'bound' ? 'pass' : 'warn'}` }, selected.status),
				selected.method ? h('span', { className: 'cts-badge font-mono' }, selected.method) : null,
				typeof selected.confidence === 'number' ? h('span', { className: 'cts-badge font-mono tnum' }, `置信度 ${Math.round(selected.confidence * 100)}%`) : null
			),
			h('div', { style: { fontSize: 14, fontWeight: 600 } }, subj.name || selected.binding_id),
			subj.page ? h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, `需求页面上下文：${subj.page}`) : null,
			(selected.decided_by || selected.decided_at) ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } },
				`人工裁决：${selected.decided_by || '—'}${selected.decided_at ? ` · ${String(selected.decided_at).slice(0, 10)}` : ''}`
			) : null,
			tgt && Object.keys(tgt).length ? h('div', { style: { border: '1px solid var(--border-hair)', padding: 10, background: 'var(--bg-canvas)', fontSize: 12 } },
				h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 4 } }, '已绑定目标'),
				tgt.message ? h('div', { className: 'font-mono' }, `报文：${tgt.message} (${tgt.message_id || ''})`) : null,
				tgt.valueDesc ? h('div', { style: { marginTop: 4 } }, `枚举值：${tgt.valueDesc}`) : null,
				tgt.name ? h('div', null, `节点：${tgt.name}${tgt.page ? ` · ${tgt.page}` : ''}${tgt.board ? ` / ${tgt.board}` : ''}`) : null
			) : null,
			selected.rejected_target ? h('div', { style: { fontSize: 11.5, color: 'var(--state-fail)' } },
				`已驳回目标：${selected.rejected_target.message || selected.rejected_target.name || JSON.stringify(selected.rejected_target)}`
			) : null,
			cands.length ? h('div', null,
				h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 4 } }, `候选匹配 (${cands.length})`),
				cands.slice(0, 8).map((c, i) => h('div', { key: i, style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, padding: '4px 6px', borderBottom: '1px solid var(--border-hair)' } },
					h('span', { className: 'font-mono', style: { fontSize: 11 } },
						`${c.message ? `${c.name || ''} · ${c.message} (${c.message_id || ''})` : `${c.name || c.node_id || ''} (${[c.page, c.board].filter(Boolean).join(' / ')})`}${typeof c.score === 'number' ? ` · ${c.score.toFixed(2)}` : ''}`
					),
					canEdit ? h('button', { type: 'button', className: 'cts-btn sm', disabled: busy === selected.binding_id, onClick: () => handleBindingAction(selected.binding_id, 'binding.confirm', i) }, '选此项') : null
				))
			) : null,
			renderFactCards(subj.fact_ids, '引用该对象的事实'),
			h('div', { style: { display: 'flex', gap: 8, borderTop: '1px solid var(--border-hair)', paddingTop: 12 } },
				h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === selected.binding_id, onClick: () => handleBindingAction(selected.binding_id, 'binding.confirm', 0) }, '确认首项'),
				h('button', { type: 'button', className: 'cts-btn danger sm', disabled: !canEdit || busy === selected.binding_id, onClick: () => handleBindingAction(selected.binding_id, 'binding.reject', 0) }, '驳回')
			)
		);
	};

	const emptyGuide = () => {
		if (tab === 'contracts' && contractFilter !== 'all') {
			return {
				title: '当前筛选下没有需求合同',
				detail: '可切回「全部合同」查看其他条目。',
				primaryLabel: '显示全部合同',
				onPrimary: () => { setContractFilter('all'); setSearch(''); }
			};
		}
		if (tab === 'features' && facts.length) {
			return {
				title: '尚未归纳功能点',
				detail: `已有 ${facts.length} 条产品事实，点击下方按钮归纳功能点。`,
				primaryLabel: '归纳功能点',
				onPrimary: () => handleGenerateStage('features', '归纳功能点', 'features')
			};
		}
		if (tab === 'states' && features.length) {
			return {
				title: '尚未推导状态机',
				detail: `已有 ${features.length} 个功能点，可从事实与功能推导状态机与状态转移。`,
				primaryLabel: '推导状态机',
				onPrimary: () => handleGenerateStage('states', '推导状态机', 'states')
			};
		}
		if (tab === 'contracts' && features.length) {
			return {
				title: '尚未生成需求合同',
				detail: `已有 ${features.length} 个功能点，点击下方按钮生成待核对的需求合同。`,
				primaryLabel: '生成需求合同',
				onPrimary: () => handleGenerateStage('contracts', '生成需求合同', 'contracts')
			};
		}
		if (tab === 'bindings' && facts.length) {
			return {
				title: '尚未匹配信号绑定',
				detail: '可基于已抽取事实与 DBC 协议自动建议控件信号绑定。',
				primaryLabel: '自动建议信号绑定',
				onPrimary: handleSuggestBindings
			};
		}
		return {
			title: !facts.length ? '尚未抽取产品事实' : '当前视图暂无条目',
			detail: !facts.length ? '如果已完成资料解析，点击下方按钮先抽取产品事实。' : '请先完成前置阶段生成或切换其他页签查看。',
			primaryLabel: !facts.length ? '抽取产品事实' : '归纳功能点',
			onPrimary: !facts.length
				? () => handleGenerateStage('facts', '抽取产品事实', 'facts')
				: () => handleGenerateStage('features', '归纳功能点', 'features')
		};
	};

	const contractsKpiDelta = !contracts.length
		? '待生成'
		: incompleteContracts.length
			? `缺字段 ${incompleteContracts.length} · 待批 ${unapprovedContracts}`
			: unapprovedContracts > 0
				? `待确认 ${unapprovedContracts}`
				: '全部已批准';
	const contractsKpiTone = !contracts.length || incompleteContracts.length || unapprovedContracts > 0 ? 'warn' : 'pass';

	return h('div', null,
		h(KpiStrip, {
			items: [
				{ label: '需求合同', value: contracts.length, delta: contractsKpiDelta, tone: contractsKpiTone },
				{ label: '事实 / 功能 / 状态机', value: `${facts.length} / ${features.length} / ${states.length}`, delta: 'ECSM 底座' },
				{ label: '冲突 / 待澄清', value: `${openConflicts} / ${pendingQuestions}`, delta: (openConflicts + pendingQuestions) ? '建议核对' : '已清零', tone: (openConflicts + pendingQuestions) ? 'warn' : 'pass' },
				{ label: '基线版本', value: workbench?.basis?.frozen ? `v${workbench.basis.frozen}` : '草稿', delta: workbench?.basis?.frozen ? '已冻结' : '未冻结', tone: workbench?.basis?.frozen ? 'pass' : 'muted' }
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '需求核对与基线冻结'),
				h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
					features.length > 0 && contracts.length > 0 ? h('button', {
						type: 'button', className: 'cts-btn',
						disabled: !canEdit || !facts.length || !features.length || busy === 'freeze',
						onClick: handleFreezeEcsm
					}, busy === 'freeze' ? '冻结中…' : '冻结需求基线') : null,
					h('button', {
						type: 'button',
						className: 'cts-btn primary',
						disabled: primaryAction.disabled,
						onClick: primaryAction.onClick
					}, primaryAction.label)
				)
			),

			h('div', { className: 'cts-rail-wrap' },
				h('div', { className: 'cts-rail-track' },
					[
						{ key: 'facts', idx: '01', name: '产品事实', count: facts.length, meta: facts.length ? '已抽取' : '待抽取', tone: facts.length ? 'pass' : 'warn' },
						{ key: 'features', idx: '02', name: '功能点', count: features.length, meta: features.length ? '已归纳' : '待归纳', tone: features.length ? 'pass' : 'warn' },
						{ key: 'bindings', idx: '03', name: '信号绑定', count: bindings.length, meta: bindings.length ? '已映射' : '待匹配', tone: bindings.length ? 'pass' : '' },
						{ key: 'states', idx: '04', name: '状态机', count: states.length, meta: states.length ? '已推导' : '待推导', tone: states.length ? 'pass' : '' },
						{ key: 'contracts', idx: '05', name: '需求合同', count: contracts.length, meta: contracts.length ? (unapprovedContracts ? `待批 ${unapprovedContracts}` : '全部批准') : '待生成', tone: contracts.length && !unapprovedContracts ? 'pass' : 'warn' }
					].map((step) => h('button', {
						key: step.key,
						type: 'button',
						className: `cts-rail-step${tab === step.key ? ' active' : ''}`,
						onClick: () => { setTab(step.key); setSelected(null); setEditingContractId(''); }
					},
						h('div', { className: 'cts-rail-head' },
							h('span', null, h('span', { className: 'cts-rail-idx' }, step.idx), step.name),
							h('span', { className: `cts-rail-dot ${step.tone}` })
						),
						h('div', { className: 'cts-rail-body' },
							h('span', { className: 'cts-rail-num' }, step.count),
							h('span', { className: 'cts-rail-meta' }, step.meta)
						)
					))
				),
				h('button', {
					type: 'button',
					className: `cts-rail-alert${(openConflicts + pendingQuestions) ? '' : ' pass'}${tab === 'questions' ? ' active' : ''}`,
					onClick: () => { setTab('questions'); setSelected(null); setEditingContractId(''); }
				},
					h('div', { className: 'cts-rail-head' },
						h('span', { style: { fontWeight: 600, color: tab === 'questions' ? 'var(--accent)' : (openConflicts + pendingQuestions) ? 'var(--state-warn)' : 'var(--state-pass)' } }, '⚠ 冲突与问题'),
						h('span', { className: `cts-rail-dot ${(openConflicts + pendingQuestions) ? 'warn' : 'pass'}` })
					),
					h('div', { className: 'cts-rail-body' },
						h('span', { className: 'cts-rail-num' }, issueAndQuestions.length),
						h('span', { className: 'cts-rail-meta' }, (openConflicts + pendingQuestions) ? `待处理 ${openConflicts + pendingQuestions}` : '已清零')
					)
				)
			),

			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, gap: 10, flexWrap: 'wrap' } },
				h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
					tab === 'facts' && facts.length > 0 ? h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit, onClick: () => handleGenerateStage('facts', '重抽产品事实', 'facts') }, '重抽事实') : null,
					tab === 'features' && facts.length > 0 ? h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit, onClick: () => handleGenerateStage('features', '重归纳功能点', 'features') }, '重归纳功能') : null,
					(tab === 'facts' || (tab === 'features' && facts.length > 0)) ? h(React.Fragment, null,
						h('button', {
							type: 'button',
							className: 'cts-btn sm',
							onClick: () => setPilotOpen((v) => !v)
						}, `⚡ 试跑 / 续跑 ${pilotOpen ? '▴' : '▾'}`),
						remainingBatches[tab] > 0 ? h('button', {
							type: 'button',
							className: 'cts-btn sm primary',
							disabled: !canEdit,
							onClick: () => handleGenerateStage(tab, tab === 'facts' ? '续跑剩余产品事实' : '续跑剩余功能点', tab, { replace: false })
						}, `▶ 续跑剩余 (${remainingBatches[tab]} 批)`) : null
					) : null,
					tab === 'bindings' && facts.length > 0 ? h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit || busy === 'suggest', onClick: handleSuggestBindings }, busy === 'suggest' ? '匹配中…' : '建议信号绑定') : null,
					tab === 'states' && facts.length > 0 ? h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit, onClick: () => handleGenerateStage('states', '推导状态机', 'states') }, states.length ? '重推状态机' : '推导状态机') : null,
					tab === 'contracts' && features.length > 0 ? h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit, onClick: () => handleGenerateStage('contracts', '重生成需求合同', 'contracts') }, '重生成合同') : null,
					tab === 'contracts' ? h('select', { className: 'cts-select', style: { width: 170 }, value: contractFilter, onChange: (e) => setContractFilter(e.target.value) },
						h('option', { value: 'all' }, `全部合同 (${contracts.length})`),
						h('option', { value: 'incomplete' }, `缺必填项 (${incompleteContracts.length})`),
						h('option', { value: 'draft' }, `待确认 (${unapprovedContracts})`),
						h('option', { value: 'approved' }, `已批准 (${contracts.length - unapprovedContracts})`)
					) : null
				),
				h('input', { className: 'cts-input', style: { width: 220 }, value: search, onChange: (e) => setSearch(e.target.value), placeholder: '搜索编号 / 标题 / 动作…' })
			),

			pilotOpen && (tab === 'facts' || (tab === 'features' && facts.length > 0)) ? h('div', { className: 'cts-pilot-bar' },
				h('span', { className: 'cts-pilot-tag' }, tab === 'facts' ? '事实试跑' : '功能试跑'),
				h('div', { className: 'cts-pilot-field' },
					h('span', null, '批次'),
					h('div', { className: 'cts-seg' },
						[1, 2, 3].map((n) => h('button', {
							key: n,
							type: 'button',
							className: `cts-seg-btn${pilotBatches === n ? ' active' : ''}`,
							onClick: () => setPilotBatches(n)
						}, `${n} 批`))
					)
				),
				h('input', {
					className: 'cts-input',
					style: { width: 200, height: 28, fontSize: 12 },
					value: pilotSection,
					onChange: (e) => setPilotSection(e.target.value),
					placeholder: '按章节关键词试跑（可选）'
				}),
				h('div', { className: 'cts-pilot-actions' },
					h('button', {
						type: 'button',
						className: 'cts-btn sm primary',
						disabled: !canEdit || isGenerating,
						onClick: () => handleGenerateStage(
							tab,
							`${tab === 'facts' ? '试跑提取事实' : '试跑归纳功能'} (${pilotBatches} 批)`,
							tab,
							{ max_batches: pilotBatches, replace: false, ...(pilotSection.trim() ? { section_filter: pilotSection.trim() } : {}) }
						)
					}, `⚡ 试跑 ${pilotBatches} 批`),
					h('button', {
						type: 'button',
						className: 'cts-btn sm',
						disabled: !canEdit || isGenerating,
						onClick: () => handleGenerateStage(tab, tab === 'facts' ? '续跑剩余产品事实' : '续跑剩余功能点', tab, { replace: false })
					}, `▶ 续跑剩余${remainingBatches[tab] > 0 ? ` (${remainingBatches[tab]} 批)` : ''}`)
				)
			) : null,

			tab === 'bindings' && bindingStats ? h('div', {
				className: 'cts-badge font-mono tnum',
				style: { display: 'flex', width: '100%', padding: '6px 10px', marginBottom: 12, gap: 12, flexWrap: 'wrap' }
			},
				`绑定总计 ${bindingStats.total ?? bindings.length} · 已绑定 ${bindingStats.bound ?? 0} · 歧义 ${bindingStats.ambiguous ?? 0} · 未匹配 ${bindingStats.unmatched ?? 0}${bindingStats.signalRate != null ? ` · 信号绑定率 ${Math.round(bindingStats.signalRate)}%` : ''}${bindingStats.controlRate != null ? ` · 控件绑定率 ${Math.round(bindingStats.controlRate)}%` : ''}`
			) : null,

			tab === 'questions' && legacyQuestions.length > 0 ? h('details', { className: 'cts-panel', style: { padding: 10, marginBottom: 12 } },
				h('summary', null, `项目历史问题（${legacyQuestions.length} 条待确认归属或处理冲突）`),
				h('ul', null, legacyQuestions.map(({ legacyId, question, candidates, existing, conflict }) => h('li', { key: legacyId },
					h('strong', null, question.id || legacyId), ` · ${question.question || question.subject}`,
					h('div', null, `${conflict ? '处理记录冲突' : candidates.length ? '多个模块匹配' : '未找到归属'} · ${question.status || 'open'}${candidates.length ? ` · ${candidates.join('、')}` : ''}`),
					question.answer ? h('div', null, `原答复：${question.answer}`) : null,
					conflict ? h('div', null, `模块处理记录：${existing.status}${existing.answer ? ` · ${existing.answer}` : ''}`) : null
				)))
			) : null,

			tab === 'questions' && conflictSuggestions.length > 0 ? h('div', {
				className: 'cts-badge warn',
				style: { display: 'flex', width: '100%', padding: '8px 12px', marginBottom: 12, whiteSpace: 'normal' }
			}, `系统检测到 ${conflictSuggestions.length} 条潜在合同冲突/缺项建议：${conflictSuggestions.slice(0, 3).map((s) => `${s.contract_id || ''} ${s.reason || ''}`).join('；')}${conflictSuggestions.length > 3 ? '…' : ''}`) : null,

			loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 140 } }))
				: !filteredList.length ? h(EmptyState, emptyGuide())
					: h('div', { className: 'cts-split' },
						h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
							h('div', { className: 'cts-table-wrap' },
								h('table', { className: 'cts-table' },
									h('thead', null,
										h('tr', null,
											h('th', { style: { width: 100 } }, '编号'),
											h('th', null, '内容与关联摘要'),
											h('th', { style: { width: 112 } }, '状态')
										)
									),
									h('tbody', null,
										pagedList.map((item, idx) => {
											const id = item.contract_id || item.id || item.fact_id || item.feature_id || item.binding_id || String(idx);
											const isSel = selected && (selected.contract_id || selected.id || selected.fact_id || selected.feature_id || selected.binding_id) === id;
											let label = item.title || item.reason || item.question || item.statement || item.name;
											let sub = '';
											if (tab === 'bindings') {
												const tgtLabel = item.target?.message ? `${item.target.message} (${item.target.message_id || ''})` : (item.target?.name || '未绑定');
												label = `${item.subject?.name || id} → ${tgtLabel}`;
												sub = item.kind === 'signal' ? '协议信号' : 'UI 控件';
											} else if (tab === 'states') {
												const feat = featureById.get(item.feature_id);
												label = item.name || feat?.name || item.feature_id;
												sub = `${toArray(item.states).length} 状态 · ${toArray(item.transitions).length} 转移${toArray(item.issues).length ? ` · ${toArray(item.issues).length} 校验提示` : ''}`;
											} else if (tab === 'features') {
												sub = `${toArray(item.fact_refs).length} 条事实${item.summary ? ` · ${String(item.summary).slice(0, 60)}` : ''}`;
											} else if (tab === 'facts') {
												sub = `原文：${toArray(item.evidence_refs).join(', ') || '无'}`;
											} else if (tab === 'contracts') {
												sub = [item.feature_id, toArray(item.rule_ids).join(', ')].filter(Boolean).join(' · ');
											} else if (tab === 'questions') {
												sub = item._kind === 'conflict' ? `冲突 · ${item.contract_id || ''}` : `${item.kind || '问题'}${item.subject ? ` · ${item.subject}` : ''}`;
											}
											const miss = tab === 'contracts' ? missingContractFields(item) : [];
											const status = item.status || item.type || (item.states ? `${toArray(item.states).length}状态` : 'pending');
											const tone = /approved|confirmed|answered|bound/.test(status) ? 'pass' : (/open|rejected|unmatched/.test(status) || miss.length) ? 'fail' : 'warn';
											return h('tr', {
												key: id,
												className: isSel ? 'selected' : '',
												onClick: () => { setSelected(item); setEditingContractId(''); }
											},
												h('td', { className: 'font-mono', style: { fontSize: 11.5 } }, id),
												h('td', null,
													h('div', { style: { fontWeight: 500 } }, label),
													sub ? h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 2 } }, sub) : null,
													miss.length ? h('div', { style: { fontSize: 11, color: 'var(--state-fail)', marginTop: 2 } }, `缺：${miss.join('、')}`) : null
												),
												h('td', null, h('span', { className: `cts-badge ${tone}` }, miss.length ? '缺项' : status))
											);
										})
									)
								)
							),
							totalPages > 1 ? h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 } },
								h('span', { className: 'font-mono tnum', style: { color: 'var(--ink-secondary)' } },
									`第 ${safePage}/${totalPages} 页 · 共 ${filteredList.length} 条`
								),
								h('div', { style: { display: 'flex', gap: 6 } },
									h('button', { type: 'button', className: 'cts-btn sm', disabled: safePage <= 1, onClick: () => setPage((p) => Math.max(1, p - 1)) }, '上一页'),
									h('button', { type: 'button', className: 'cts-btn sm', disabled: safePage >= totalPages, onClick: () => setPage((p) => Math.min(totalPages, p + 1)) }, '下一页')
								)
							) : null
						),

						h('div', { className: 'cts-inspector' },
							h('div', { className: 'cts-panel-head' },
								h('span', { className: 'cts-panel-title' }, selected ? (selected.contract_id || selected.id || selected.fact_id || selected.feature_id || selected.binding_id) : '完整详情'),
								tab === 'contracts' && selected && canEdit ? h('div', { style: { display: 'flex', gap: 6 } },
									h('button', {
										type: 'button', className: 'cts-btn sm',
										onClick: () => editingContractId === selected.contract_id ? setEditingContractId('') : startEditContract(selected)
									}, editingContractId === selected.contract_id ? '取消编辑' : '修订'),
									h('button', {
										type: 'button', className: 'cts-btn sm danger',
										disabled: busy === selected.contract_id,
										onClick: () => handleDeleteContract(selected)
									}, '排除')
								) : null
							),
							h('div', { className: 'cts-inspector-body' }, renderInspectorBody())
						)
					)
		)
	);
}
