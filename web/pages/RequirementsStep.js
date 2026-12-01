import { apiCall, toArray } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';

export function RequirementsStep() {
	const {
		projectId, moduleId, workbench, canEdit,
		refreshWorkbench, startGenerate, navigate, notify,
		openEvidence, revision, bumpRevision
	} = useWorkspace();

	const [tab, setTab] = React.useState('contracts'); // contracts | questions | facts | bindings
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
			setQuestions(Array.isArray(qRes?.items) ? qRes.items : []);
			setConflicts(Array.isArray(cRes?.items) ? cRes.items : []);
			setBindings(Array.isArray(bRes?.items) ? bRes.items : []);
		} catch (e) {
			notify(e.message || '加载需求数据失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => { loadAll(); }, [loadAll, revision]);

	const contracts = ecsmData?.model?.inputs?.contracts?.items || [];
	const facts = artData?.facts?.items || [];
	const features = artData?.features?.items || [];
	const unapprovedContracts = contracts.filter((c) => c.status !== 'approved').length;
	const pendingQuestions = questions.filter((q) => q.status !== 'answered' && q.status !== 'dismissed').length;
	const openConflicts = conflicts.filter((c) => c.status === 'open').length;

	const handleGenerateUpstream = () => {
		startGenerate({ kind: 'facts' }, {
			label: '抽取产品事实与需求草稿',
			onDone: () => loadAll()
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

	const currentList = tab === 'contracts' ? contracts
		: tab === 'questions' ? questions
			: tab === 'facts' ? facts
				: bindings;

	return h('div', null,
		h(KpiStrip, {
			items: [
				{ label: '需求合同', value: contracts.length, delta: unapprovedContracts ? `待确认 ${unapprovedContracts}` : '全部已批准', tone: unapprovedContracts ? 'warn' : 'pass' },
				{ label: '产品事实 / 功能', value: `${facts.length} / ${features.length}`, delta: 'ECSM 底座' },
				{ label: '冲突 / 待澄清', value: `${openConflicts} / ${pendingQuestions}`, delta: (openConflicts + pendingQuestions) ? '建议核对' : '已清零', tone: (openConflicts + pendingQuestions) ? 'warn' : 'pass' },
				{ label: '基线版本', value: workbench?.basis?.frozen ? `v${workbench.basis.frozen}` : '草稿', delta: workbench?.basis?.frozen ? '已冻结' : '未冻结', tone: workbench?.basis?.frozen ? 'pass' : 'muted' }
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '工位 2 · 需求核对与基线冻结'),
				h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
					h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit, onClick: handleGenerateUpstream },
						facts.length ? '重新抽取事实草稿' : '抽取需求草稿'
					),
					unapprovedContracts > 0 ? h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'approveAll', onClick: handleApproveAllContracts },
						busy === 'approveAll' ? '处理中…' : `一键批准合同 (${unapprovedContracts})`
					) : null,
					h('button', {
						type: 'button',
						className: 'cts-btn primary',
						disabled: !canEdit || !facts.length || busy === 'freeze',
						onClick: handleFreezeEcsm
					}, busy === 'freeze' ? '冻结中…' : '冻结需求基线并进入测试')
				)
			),

			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, gap: 10, flexWrap: 'wrap' } },
				h('div', { className: 'cts-subtabs' },
					h('button', { type: 'button', className: `cts-subtab${tab === 'contracts' ? ' active' : ''}`, onClick: () => { setTab('contracts'); setSelected(null); } }, `需求合同 (${contracts.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'questions' ? ' active' : ''}`, onClick: () => { setTab('questions'); setSelected(null); } }, `冲突与问题 (${questions.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'facts' ? ' active' : ''}`, onClick: () => { setTab('facts'); setSelected(null); } }, `事实条目 (${facts.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'bindings' ? ' active' : ''}`, onClick: () => { setTab('bindings'); setSelected(null); } }, `信号绑定 (${bindings.length})`)
				),
				tab === 'bindings' ? h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit || busy === 'suggest', onClick: handleSuggestBindings },
					busy === 'suggest' ? '匹配中…' : '自动建议信号绑定'
				) : null
			),

			loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 140 } }))
				: !currentList.length ? h(EmptyState, {
					title: tab === 'facts' ? '尚未抽取需求事实' : '当前视图暂无条目',
					detail: '如果已完成工位 1 资料解析，点击下方按钮抽取需求事实与合同。',
					primaryLabel: '抽取需求草稿',
					onPrimary: handleGenerateUpstream
				}) : h('div', { className: 'cts-split' },
					// 左表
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
									const id = item.contract_id || item.id || item.fact_id || item.binding_id || String(idx);
									const isSel = selected && (selected.contract_id || selected.id || selected.fact_id || selected.binding_id) === id;
									const label = item.title || item.question || item.statement || `${item.control || item.name || ''} → ${item.signal || ''}`;
									const status = item.status || item.type || 'pending';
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

					// 右检视器
					h('div', { className: 'cts-inspector' },
						h('div', { className: 'cts-panel-head' },
							h('span', { className: 'cts-panel-title' }, selected ? (selected.contract_id || selected.id || selected.fact_id || selected.binding_id) : '条目详情')
						),
						h('div', { className: 'cts-inspector-body' },
							!selected ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5 } }, '点击左侧任意条目查看完整内容、原文证据溯源或进行确认。')
								: h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
									h('div', { style: { fontSize: 13, fontWeight: 600 } }, selected.title || selected.question || selected.statement || selected.control),
									selected.summary || selected.detail ? h('div', { style: { fontSize: 12.5, color: 'var(--ink-secondary)', whiteSpace: 'pre-wrap' } }, selected.summary || selected.detail) : null,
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
