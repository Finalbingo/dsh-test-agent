import { apiCall, toArray } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';

export function RequirementsStep() {
	const {
		projectId, moduleId, workbench, canEdit,
		refreshWorkbench, startGenerate, navigate, notify,
		openEvidence, revision, bumpRevision
	} = useWorkspace();

	const [tab, setTab] = React.useState('contracts'); // contracts | questions | facts | features | states | bindings
	const [ecsmData, setEcsmData] = React.useState(null);
	const [artData, setArtData] = React.useState(null);
	const [questions, setQuestions] = React.useState([]);
	const [conflicts, setConflicts] = React.useState([]);
	const [bindings, setBindings] = React.useState([]);
	const [selected, setSelected] = React.useState(null);
	const [answerText, setAnswerText] = React.useState('');
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');

	const loadAll = React.useCallback(async () => {
		if (!projectId) return;
		setLoading(true);
		try {
			const [ecsmRes, artRes, qRes, cRes, bRes] = await Promise.all([
				apiCall('ecsm.view', { project: projectId, module: moduleId }).catch(() => null),
				apiCall('artifacts.load', { project: projectId, module: moduleId }).catch(() => null),
				apiCall('questions.list', { project: projectId, module: moduleId }).catch(() => ({ items: [] })),
				apiCall('conflicts.view', { project: projectId, module: moduleId }).catch(() => ({ items: [] })),
				apiCall('binding.list', { project: projectId, module: moduleId }).catch(() => ({ items: [] }))
			]);
			setEcsmData(ecsmRes);
			setArtData(artRes);
			setQuestions(toArray(qRes?.items));
			setConflicts(toArray(cRes?.items));
			setBindings(toArray(bRes?.items));
		} catch (e) {
			notify(e.message || '加载需求数据失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => { loadAll(); }, [loadAll, revision]);

	const contracts = toArray(ecsmData?.model?.inputs?.contracts?.items);
	const facts = toArray(artData?.facts?.items);
	const features = toArray(artData?.features?.items);
	const states = toArray(artData?.states?.items);
	const unapprovedContracts = contracts.filter((c) => c.status !== 'approved').length;
	const pendingQuestions = questions.filter((q) => q.status !== 'answered' && q.status !== 'dismissed').length;
	const openConflicts = conflicts.filter((c) => c.status === 'open').length;

	const handleGenerateStage = (kind, label, nextTab) => {
		const payload = { kind };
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
			onDone: () => {
				if (nextTab) setTab(nextTab);
				loadAll();
			}
		});
	};

	const handleApproveAllContracts = async () => {
		setBusy('approveAll');
		try {
			await apiCall('contracts.approveAll', { project: projectId, module: moduleId });
			await loadAll();
			await refreshWorkbench();
			notify('全部需求合同已批准', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleApproveContract = async (contractId) => {
		setBusy(contractId);
		try {
			await apiCall('contracts.save', { project: projectId, module: moduleId, id: contractId, approve: true });
			await loadAll();
			await refreshWorkbench();
			notify('需求合同已批准', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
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

	const handleAnswerQuestion = async (qid) => {
		if (!answerText.trim()) return;
		setBusy(qid);
		try {
			await apiCall('questions.answer', { project: projectId, module: moduleId, id: qid, answer: answerText.trim() });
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

	const handleBindingAction = async (bindingId, action) => {
		setBusy(bindingId);
		try {
			await apiCall(action, { project: projectId, module: moduleId, id: bindingId });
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

	// 按当前阶段计算唯一主操作
	const primaryAction = !facts.length
		? { label: '1. 抽取产品事实', onClick: () => handleGenerateStage('facts', '抽取产品事实', 'facts'), disabled: !canEdit }
		: !features.length
			? { label: '2. 归纳功能点', onClick: () => handleGenerateStage('features', '归纳功能点', 'features'), disabled: !canEdit }
			: !contracts.length
				? { label: '3. 生成需求合同', onClick: () => handleGenerateStage('contracts', '生成需求合同', 'contracts'), disabled: !canEdit }
				: unapprovedContracts > 0
					? { label: `4. 一键批准合同 (${unapprovedContracts})`, onClick: handleApproveAllContracts, disabled: !canEdit || busy === 'approveAll' }
					: { label: busy === 'freeze' ? '冻结中…' : '5. 冻结需求基线并进入测试', onClick: handleFreezeEcsm, disabled: !canEdit || !facts.length || !features.length || busy === 'freeze' };

	const currentList = tab === 'contracts' ? contracts
		: tab === 'questions' ? questions
			: tab === 'facts' ? facts
				: tab === 'features' ? features
					: tab === 'states' ? states
						: bindings;

	const emptyGuide = () => {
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
		: unapprovedContracts > 0
			? `待确认 ${unapprovedContracts}`
			: '全部已批准';
	const contractsKpiTone = !contracts.length ? 'warn' : unapprovedContracts > 0 ? 'warn' : 'pass';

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
					facts.length > 0 ? h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit, onClick: () => handleGenerateStage('states', '推导状态机', 'states') },
						states.length ? '重推状态机' : '推导状态机'
					) : null,
					facts.length > 0 ? h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'suggest', onClick: handleSuggestBindings },
						busy === 'suggest' ? '匹配中…' : '建议信号绑定'
					) : null,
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

			// 4 阶段推进状态条
			h('div', { className: 'cts-panel', style: { padding: '8px 14px', marginBottom: 14, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 } },
				h('span', { className: `cts-badge ${facts.length ? 'pass' : 'warn'}` }, `① 事实 (${facts.length})`),
				h('span', { style: { color: 'var(--ink-secondary)' } }, '→'),
				h('span', { className: `cts-badge ${features.length ? 'pass' : 'warn'}` }, `② 功能 (${features.length})`),
				h('span', { style: { color: 'var(--ink-secondary)' } }, '→'),
				h('span', { className: `cts-badge ${states.length ? 'pass' : ''}` }, `③ 状态机 (${states.length})`),
				h('span', { style: { color: 'var(--ink-secondary)' } }, '→'),
				h('span', { className: `cts-badge ${contracts.length && !unapprovedContracts ? 'pass' : 'warn'}` }, `④ 合同 (${contracts.length})`),
				h('span', { style: { marginLeft: 'auto', display: 'inline-flex', gap: 6 } },
					facts.length > 0 ? h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit, onClick: () => handleGenerateStage('facts', '重抽产品事实', 'facts') }, '重抽事实') : null,
					facts.length > 0 ? h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit, onClick: () => handleGenerateStage('features', '重归纳功能点', 'features') }, '重归纳功能') : null,
					features.length > 0 ? h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit, onClick: () => handleGenerateStage('contracts', '重生成需求合同', 'contracts') }, '重生成合同') : null
				)
			),

			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, gap: 10, flexWrap: 'wrap' } },
				h('div', { className: 'cts-subtabs', style: { flexWrap: 'wrap' } },
					h('button', { type: 'button', className: `cts-subtab${tab === 'contracts' ? ' active' : ''}`, onClick: () => { setTab('contracts'); setSelected(null); } }, `需求合同 (${contracts.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'questions' ? ' active' : ''}`, onClick: () => { setTab('questions'); setSelected(null); } }, `冲突与问题 (${questions.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'facts' ? ' active' : ''}`, onClick: () => { setTab('facts'); setSelected(null); } }, `事实 (${facts.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'features' ? ' active' : ''}`, onClick: () => { setTab('features'); setSelected(null); } }, `功能 (${features.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'states' ? ' active' : ''}`, onClick: () => { setTab('states'); setSelected(null); } }, `状态机 (${states.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'bindings' ? ' active' : ''}`, onClick: () => { setTab('bindings'); setSelected(null); } }, `信号绑定 (${bindings.length})`)
				)
			),

			loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 140 } }))
				: !currentList.length ? h(EmptyState, emptyGuide())
					: h('div', { className: 'cts-split' },
						h('div', { className: 'cts-table-wrap' },
							h('table', { className: 'cts-table' },
								h('thead', null,
									h('tr', null,
										h('th', { style: { width: 96 } }, '编号'),
										h('th', null, '内容摘要'),
										h('th', { style: { width: 88 } }, '状态')
									)
								),
								h('tbody', null,
									currentList.slice(0, 200).map((item, idx) => {
										const id = item.contract_id || item.id || item.fact_id || item.feature_id || item.binding_id || String(idx);
										const isSel = selected && (selected.contract_id || selected.id || selected.fact_id || selected.feature_id || selected.binding_id) === id;
										const label = item.title || item.question || item.statement || item.name || `${item.control || ''} → ${item.signal || ''}`;
										const status = item.status || item.type || (item.states ? `${toArray(item.states).length}状态` : 'pending');
										const tone = /approved|confirmed|answered/.test(status) ? 'pass' : /open|rejected/.test(status) ? 'fail' : 'warn';
										return h('tr', { key: id, className: isSel ? 'selected' : '', onClick: () => setSelected(item) },
											h('td', { className: 'font-mono', style: { fontSize: 11.5 } }, id),
											h('td', null, label),
											h('td', null, h('span', { className: `cts-badge ${tone}` }, status))
										);
									})
								)
							)
						),

						h('div', { className: 'cts-inspector' },
							h('div', { className: 'cts-panel-head' },
								h('span', { className: 'cts-panel-title' }, selected ? (selected.contract_id || selected.id || selected.fact_id || selected.feature_id || selected.binding_id) : '完整详情')
							),
							h('div', { className: 'cts-inspector-body' },
								!selected ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5 } }, '点击左侧任意条目查看完整结构、状态转移、绑定信号或原文证据溯源。')
									: h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
										h('div', { style: { fontSize: 13.5, fontWeight: 600 } }, selected.title || selected.question || selected.statement || selected.name || selected.control),
										selected.summary || selected.detail ? h('div', { style: { fontSize: 12.5, color: 'var(--ink-secondary)', whiteSpace: 'pre-wrap' } }, selected.summary || selected.detail) : null,
										selected.signal ? h('div', { className: 'font-mono', style: { fontSize: 12 } }, `信号：${selected.signal} · 报文：${selected.message || '—'} · 方向：${selected.direction || '—'}`) : null,
										toArray(selected.scenarios).length ? h('div', null,
											h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 4 } }, `场景 (${toArray(selected.scenarios).length})`),
											toArray(selected.scenarios).map((sc, i) => h('div', { key: i, style: { fontSize: 12, padding: '4px 6px', border: '1px solid var(--border-hair)', marginBottom: 4 } },
												typeof sc === 'string' ? sc : `${sc.title || sc.name || ''}：${sc.expected || sc.condition || ''}`
											))
										) : null,
										toArray(selected.states).length ? h('div', null,
											h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 4 } }, `状态 (${toArray(selected.states).length}) / 转移 (${toArray(selected.transitions).length})`),
											toArray(selected.transitions).map((tr, i) => h('div', { key: i, className: 'font-mono', style: { fontSize: 11, marginBottom: 3 } },
												`${tr.transition_id || ''} · ${tr.from} → ${tr.to} (${tr.event || tr.trigger || ''})`
											))
										) : null,
										toArray(selected.fact_refs).length ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } },
											`关联事实：${toArray(selected.fact_refs).join(', ')}`
										) : null,
										toArray(selected.evidence_refs).length ? h('div', null,
											h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 6 } }, '原文证据溯源（点击查看）'),
											h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
												toArray(selected.evidence_refs).map((eid) => h('button', {
													key: eid,
													type: 'button',
													className: 'cts-btn sm',
													onClick: () => openEvidence(eid)
												}, eid))
											)
										) : null,
										tab === 'contracts' && selected.status !== 'approved' ? h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 12 } },
											h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === selected.contract_id, onClick: () => handleApproveContract(selected.contract_id) }, '批准该需求合同')
										) : null,
										tab === 'questions' && selected.status !== 'answered' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--border-hair)', paddingTop: 12 } },
											h('textarea', { className: 'cts-textarea', value: answerText, onChange: (e) => setAnswerText(e.target.value), placeholder: '输入澄清答复…' }),
											h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || !answerText.trim() || busy === selected.id, onClick: () => handleAnswerQuestion(selected.id) }, '提交答复')
										) : null,
										tab === 'bindings' ? h('div', { style: { display: 'flex', gap: 8, borderTop: '1px solid var(--border-hair)', paddingTop: 12 } },
											h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === selected.binding_id, onClick: () => handleBindingAction(selected.binding_id, 'binding.confirm') }, '确认绑定'),
											h('button', { type: 'button', className: 'cts-btn danger sm', disabled: !canEdit || busy === selected.binding_id, onClick: () => handleBindingAction(selected.binding_id, 'binding.reject') }, '驳回')
										) : null
									)
							)
						)
					)
		)
	);
}
