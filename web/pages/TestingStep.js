import { apiCall, fileUrl, toArray, toTextLines } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';

export function TestingStep() {
	const {
		projectId, moduleId, workbench, canEdit,
		subTab, setSubTab, refreshWorkbench, startGenerate,
		navigate, notify, openEvidence, pointIdsFilter, setPointIdsFilter,
		refreshJobs, setDrawer, revision, bumpRevision
	} = useWorkspace();

	const tab = ['outline', 'points', 'cases'].includes(subTab) ? subTab : 'cases';
	const [art, setArt] = React.useState(null);
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');
	const [search, setSearch] = React.useState('');
	const [filterMode, setFilterMode] = React.useState('all'); // all | gaps | issues | failed | pilot
	const [selectedPointIds, setSelectedPointIds] = React.useState([]);
	const [activeItem, setActiveItem] = React.useState(null);

	// 用例编辑态
	const [editingCase, setEditingCase] = React.useState(null);
	const [editTitle, setEditTitle] = React.useState('');
	const [editPre, setEditPre] = React.useState('');
	const [editSteps, setEditSteps] = React.useState('');
	const [editExpected, setEditExpected] = React.useState('');

	// UI 视觉配图候选
	const [imgCandidates, setImgCandidates] = React.useState([]);
	const [imgGap, setImgGap] = React.useState({ role: '预期界面参考', step: 1 });
	const [imgLoading, setImgLoading] = React.useState(false);

	const loadAll = React.useCallback(async () => {
		if (!projectId) return;
		setLoading(true);
		try {
			const res = await apiCall('artifacts.load', { project: projectId, module: moduleId });
			setArt(res);
		} catch (e) {
			notify(e.message || '加载测试数据失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => { loadAll(); }, [loadAll, revision]);

	const points = art?.points?.items || [];
	const cases = art?.cases?.items || [];
	const outline = art?.outline?.items?.[0] || null;
	const failedPoints = art?.delivery?.failedPoints || [];
	const scopedGaps = art?.delivery?.scopedGaps || {};
	const triageCases = art?.triage?.cases || {};
	const caseByPoint = React.useMemo(() => new Set(cases.map((c) => c.point_id)), [cases]);

	const startEditCase = (c) => {
		setEditingCase(c.case_id);
		setEditTitle(c.title || '');
		setEditPre(toTextLines(c.preconditions).join('\n'));
		setEditSteps(toTextLines(c.steps).join('\n'));
		setEditExpected(toTextLines(c.expected).join('\n'));
	};

	const saveEditCase = async () => {
		if (!editingCase) return;
		setBusy('saveCase');
		try {
			await apiCall('artifact.update', {
				project: projectId,
				module: moduleId,
				kind: 'cases',
				id: editingCase,
				patch: {
					title: editTitle.trim(),
					preconditions: editPre.split('\n').map((s) => s.trim()).filter(Boolean),
					steps: editSteps.split('\n').map((s) => s.trim()).filter(Boolean),
					expected: editExpected.split('\n').map((s) => s.trim()).filter(Boolean)
				}
			});
			setEditingCase(null);
			await loadAll();
			await refreshWorkbench();
			notify('用例已保存', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleApproveOutline = async () => {
		setBusy('outline');
		try {
			await apiCall('outline.approve', { project: projectId, module: moduleId });
			await loadAll();
			await refreshWorkbench();
			notify('测试大纲已批准，可生成测试点', 'pass');
			setSubTab('points');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const selectFirst20Pending = () => {
		const pending = points.filter((p) => !caseByPoint.has(p.point_id)).slice(0, 20).map((p) => p.point_id);
		const fallback = pending.length ? pending : points.slice(0, 20).map((p) => p.point_id);
		setSelectedPointIds(fallback);
		notify(`已勾选 ${fallback.length} 条测试点用于试跑`, 'info');
	};

	const togglePointCheck = (pid) => {
		setSelectedPointIds((prev) => prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid]);
	};

	const handlePilotCases = () => {
		if (!selectedPointIds.length) return;
		const picked = [...selectedPointIds];
		startGenerate({
			kind: 'cases',
			point_ids: picked,
			auto_approve_selected: true
		}, {
			label: `试跑生成用例 (${picked.length} 条)`,
			onDone: () => {
				setPointIdsFilter(picked);
				setFilterMode('pilot');
				setSubTab('cases');
				setSelectedPointIds([]);
				loadAll();
			}
		});
	};

	const handleEnqueueCases = async (onlySelected = false) => {
		setBusy('enqueue');
		try {
			const params = onlySelected && selectedPointIds.length
				? { point_ids: selectedPointIds, auto_approve_selected: true }
				: {};
			await apiCall('jobs.enqueue', { project: projectId, module: moduleId, kind: 'cases', params });
			await refreshJobs(projectId);
			setDrawer('jobs');
			notify('已加入后台 FIFO 任务队列', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handlePointOp = async (action, label) => {
		setBusy(action);
		try {
			await apiCall(action, { project: projectId, module: moduleId });
			await loadAll();
			await refreshWorkbench();
			notify(`${label}完成`, 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleCaseDecision = async (caseId, decision) => {
		setBusy(caseId);
		try {
			await apiCall(decision === 'approve' ? 'artifact.approve' : 'artifact.reject', {
				project: projectId, module: moduleId, kind: 'cases', id: caseId
			});
			await loadAll();
			await refreshWorkbench();
			notify(decision === 'approve' ? '用例已批准' : '已驳回用例', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleRegenerateCase = async (caseId) => {
		setBusy(`regen-${caseId}`);
		try {
			await apiCall('artifact.regenerate', { project: projectId, module: moduleId, kind: 'cases', id: caseId });
			await loadAll();
			await refreshWorkbench();
			notify('单条用例已重新生成', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleAutoImages = async () => {
		setBusy('autoImg');
		try {
			await apiCall('cases.imageAuto', { project: projectId, module: moduleId });
			await loadAll();
			bumpRevision();
			notify('自动 UI 配图完成', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const loadCandidatesForCase = async (caseItem, role = '预期界面参考', step = 1) => {
		setImgLoading(true);
		setImgGap({ role, step });
		try {
			const res = await apiCall('cases.imageCandidates', {
				project: projectId, module: moduleId, id: caseItem.case_id, role, step
			});
			setImgCandidates(Array.isArray(res?.candidates) ? res.candidates : []);
		} catch (e) {
			setImgCandidates([]);
			notify(e.message, 'warn');
		} finally {
			setImgLoading(false);
		}
	};

	const applyCandidateImage = async (caseItem, cand) => {
		const node = `${cand.source_id}/${cand.node_id}`;
		setBusy('applyImg');
		try {
			const preview = await apiCall('cases.imageBatchPreview', {
				project: projectId, module: moduleId, id: caseItem.case_id, role: imgGap.role, step: imgGap.step, node
			});
			await apiCall('cases.imageBatchApply', {
				project: projectId, module: moduleId, id: caseItem.case_id, role: imgGap.role, step: imgGap.step, node, basis: preview.basis
			});
			await loadAll();
			notify(`已挂图：${cand.name || cand.node_id}`, 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	// 过滤用例列表
	const filteredCases = React.useMemo(() => {
		const q = search.trim().toLowerCase();
		return cases.filter((c) => {
			if (filterMode === 'pilot' && pointIdsFilter.length && !pointIdsFilter.includes(c.point_id)) return false;
			if (filterMode === 'gaps' && !scopedGaps[c.case_id]) return false;
			if (filterMode === 'issues' && !(triageCases?.red || []).includes(c.case_id)) return false;
			if (!q) return true;
			return `${c.case_id} ${c.title || ''} ${toTextLines(c.expected).join(' ')}`.toLowerCase().includes(q);
		});
	}, [cases, filterMode, pointIdsFilter, scopedGaps, triageCases, search]);

	const filteredPoints = React.useMemo(() => {
		const q = search.trim().toLowerCase();
		if (!q) return points;
		return points.filter((p) => `${p.point_id} ${p.title || ''} ${p.feature || ''}`.toLowerCase().includes(q));
	}, [points, search]);

	const gapsCount = Object.keys(scopedGaps).length;

	return h('div', null,
		h(KpiStrip, {
			items: [
				{ label: '测试大纲', value: outline?.items?.length || 0, delta: outline?.status === 'approved' ? '已批准' : '待批准', tone: outline?.status === 'approved' ? 'pass' : 'warn' },
				{ label: '测试点总数', value: points.length, delta: `未生成用例 ${Math.max(0, points.length - caseByPoint.size)}` },
				{ label: '已生成用例', value: cases.length, delta: failedPoints.length ? `失败 ${failedPoints.length}` : '生成正常', tone: failedPoints.length ? 'fail' : 'pass' },
				{ label: '待补 UI 界面图', value: gapsCount, delta: gapsCount ? '可自动/候选挂图' : '已齐全', tone: gapsCount ? 'warn' : 'pass' }
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '工位 3 · 测试设计与用例工作台'),
				h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
					tab === 'points' ? h(React.Fragment, null,
						h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit, onClick: () => startGenerate({ kind: 'points' }, { label: '生成测试点', onDone: loadAll }) }, '生成测试点'),
						h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || !points.length, onClick: selectFirst20Pending }, '☑ 选前 20 条未生成项'),
						h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'points.dedupe', onClick: () => handlePointOp('points.dedupe', '测试点去重') }, '去重')
					) : null,
					tab === 'cases' ? h(React.Fragment, null,
						h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'autoImg', onClick: handleAutoImages }, busy === 'autoImg' ? '配图中…' : '自动匹配 UI 图'),
						h('button', { type: 'button', className: 'cts-btn primary', disabled: !canEdit || !points.length, onClick: () => handleEnqueueCases(false) }, '+ 全量后台排队生成')
					) : null,
					h('button', { type: 'button', className: 'cts-btn', onClick: () => navigate('delivery') }, '前往质量与交付 →')
				)
			),

			// 子 Tab 与筛选栏
			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, gap: 10, flexWrap: 'wrap' } },
				h('div', { className: 'cts-subtabs' },
					h('button', { type: 'button', className: `cts-subtab${tab === 'outline' ? ' active' : ''}`, onClick: () => { setSubTab('outline'); setActiveItem(null); } }, `大纲 (${outline?.items?.length || 0})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'points' ? ' active' : ''}`, onClick: () => { setSubTab('points'); setActiveItem(null); } }, `测试点 (${points.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'cases' ? ' active' : ''}`, onClick: () => { setSubTab('cases'); setActiveItem(null); } }, `测试用例 (${cases.length})`)
				),
				h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
					tab === 'cases' ? h('select', {
						className: 'cts-select',
						style: { width: 160 },
						value: filterMode,
						onChange: (e) => setFilterMode(e.target.value)
					},
						h('option', { value: 'all' }, `全部用例 (${cases.length})`),
						pointIdsFilter.length ? h('option', { value: 'pilot' }, `本轮试跑结果 (${pointIdsFilter.length})`) : null,
						h('option', { value: 'gaps' }, `待补 UI 图 (${gapsCount})`),
						h('option', { value: 'issues' }, `待修正质量项 (${(triageCases?.red || []).length})`)
					) : null,
					h('input', {
						className: 'cts-input',
						style: { width: 220 },
						value: search,
						onChange: (e) => setSearch(e.target.value),
						placeholder: '搜索编号 / 标题 / 预期…'
					})
				)
			),

			// 大纲子视图
			tab === 'outline' ? h('div', { className: 'cts-panel', style: { padding: 16 } },
				!outline ? h(EmptyState, {
					title: '尚未生成测试大纲',
					detail: '请先在工位 2 冻结需求基线，再生成测试大纲。',
					primaryLabel: '生成测试大纲',
					onPrimary: () => startGenerate({ kind: 'outline' }, { label: '生成测试大纲', onDone: loadAll })
				}) : h('div', null,
					h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 } },
						h('span', { className: 'cts-badge accent' }, `状态：${outline.status}`),
						outline.status !== 'approved' ? h('button', {
							type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === 'outline', onClick: handleApproveOutline
						}, '批准大纲并进入测试点') : null
					),
					h('div', { className: 'cts-table-wrap' },
						h('table', { className: 'cts-table' },
							h('thead', null, h('tr', null, h('th', null, '功能模块'), h('th', null, '覆盖维度'))),
							h('tbody', null,
								(outline.items || []).map((row, idx) => h('tr', { key: idx },
									h('td', { style: { fontWeight: 500 } }, row.feature || row.name || row.title),
									h('td', { style: { color: 'var(--ink-secondary)' } }, toTextLines(row.dimensions || row.points).join(' · ') || row.summary || '—')
								))
							)
						)
					)
				)
			) : null,

			// 测试点与测试用例：7:5 左表右检视
			tab !== 'outline' ? (
				loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 180 } }))
					: (tab === 'points' ? !filteredPoints.length : !filteredCases.length) ? h(EmptyState, {
						title: tab === 'points' ? '暂无测试点' : '当前筛选下无测试用例',
						detail: tab === 'points' ? '确认测试大纲后，点击生成测试点。' : '可在「测试点」页勾选前 20 条试跑，或切换筛选条件。',
						primaryLabel: tab === 'points' ? '生成测试点' : '查看全部用例',
						onPrimary: tab === 'points'
							? () => startGenerate({ kind: 'points' }, { label: '生成测试点', onDone: loadAll })
							: () => { setFilterMode('all'); setSearch(''); }
					}) : h('div', { className: 'cts-split' },
						// 左表
						h('div', { className: 'cts-table-wrap' },
							h('table', { className: 'cts-table' },
								h('thead', null,
									h('tr', null,
										tab === 'points' ? h('th', { style: { width: 38 } }, '选') : null,
										h('th', { style: { width: 92 } }, '编号'),
										h('th', null, '标题'),
										h('th', { style: { width: 96 } }, tab === 'points' ? '用例状态' : '门禁 / 配图')
									)
								),
								h('tbody', null,
									(tab === 'points' ? filteredPoints : filteredCases).slice(0, 200).map((item) => {
										const id = tab === 'points' ? item.point_id : item.case_id;
										const isSel = activeItem && (tab === 'points' ? activeItem.point_id : activeItem.case_id) === id;
										const hasGap = tab === 'cases' && Boolean(scopedGaps[id]);
										return h('tr', {
											key: id,
											className: isSel ? 'selected' : '',
											onClick: () => {
												setActiveItem(item);
												setEditingCase(null);
												setImgCandidates([]);
											}
										},
											tab === 'points' ? h('td', { onClick: (e) => e.stopPropagation() },
												h('input', { type: 'checkbox', checked: selectedPointIds.includes(id), onChange: () => togglePointCheck(id) })
											) : null,
											h('td', { className: 'font-mono', style: { fontSize: 11.5 } }, id),
											h('td', null,
												h('div', { style: { fontWeight: 500 } }, item.title || item.objective || '未命名'),
												item.feature ? h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 2 } }, item.feature) : null
											),
											h('td', null,
												tab === 'points'
													? (caseByPoint.has(id) ? h('span', { className: 'cts-badge pass' }, '已生成') : h('span', { className: 'cts-badge' }, '待生成'))
													: h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
														h('span', { className: `cts-badge ${item.review_status === 'approved' ? 'pass' : 'warn'}` }, item.review_status === 'approved' ? '已签收' : '待核'),
														hasGap ? h('span', { className: 'cts-badge warn' }, '缺 UI 图') : null
													)
											)
										);
									})
								)
							)
						),

						// 右侧检视器
						h('div', { className: 'cts-inspector' },
							h('div', { className: 'cts-panel-head' },
								h('span', { className: 'cts-panel-title' },
									activeItem ? (tab === 'points' ? activeItem.point_id : activeItem.case_id) : '条目检视器'
								),
								activeItem && tab === 'cases' && canEdit ? h('div', { style: { display: 'flex', gap: 6 } },
									h('button', { type: 'button', className: 'cts-btn sm', onClick: () => editingCase === activeItem.case_id ? setEditingCase(null) : startEditCase(activeItem) },
										editingCase === activeItem.case_id ? '取消编辑' : '编辑'
									),
									h('button', { type: 'button', className: 'cts-btn sm', disabled: busy === `regen-${activeItem.case_id}`, onClick: () => handleRegenerateCase(activeItem.case_id) }, '重写'),
									h('button', { type: 'button', className: 'cts-btn sm primary', disabled: busy === activeItem.case_id, onClick: () => handleCaseDecision(activeItem.case_id, 'approve') }, '批准')
								) : null
							),
							h('div', { className: 'cts-inspector-body' },
								!activeItem ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5 } },
									'点击左侧列表任意条目，可在此直接编辑步骤预期、溯源原文证据（E-xxxx）或挑选 UI 候选画板图。'
								) : tab === 'points' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
									h('div', { style: { fontWeight: 600, fontSize: 14 } }, activeItem.title || activeItem.objective),
									activeItem.precondition ? h('div', { style: { fontSize: 12.5, color: 'var(--ink-secondary)' } }, `前置：${activeItem.precondition}`) : null,
									activeItem.expected ? h('div', { style: { fontSize: 12.5 } }, `预期：${activeItem.expected}`) : null,
									toArray(activeItem.fact_refs).length ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } },
										`关联事实：${toArray(activeItem.fact_refs).join(', ')}`
									) : null
								) : editingCase === activeItem.case_id ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
									h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '标题'),
									h('input', { className: 'cts-input', value: editTitle, onChange: (e) => setEditTitle(e.target.value) }),
									h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '前置条件（每行一条）'),
									h('textarea', { className: 'cts-textarea', value: editPre, onChange: (e) => setEditPre(e.target.value) }),
									h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '操作步骤（每行一条）'),
									h('textarea', { className: 'cts-textarea', value: editSteps, onChange: (e) => setEditSteps(e.target.value) }),
									h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '预期结果（每行一条）'),
									h('textarea', { className: 'cts-textarea', value: editExpected, onChange: (e) => setEditExpected(e.target.value) }),
									h('button', { type: 'button', className: 'cts-btn primary', disabled: busy === 'saveCase', onClick: saveEditCase }, '保存修改')
								) : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
									h('div', { style: { fontWeight: 600, fontSize: 14 } }, activeItem.title),
									toTextLines(activeItem.preconditions).length ? h('div', null,
										h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 4 } }, '前置条件'),
										toTextLines(activeItem.preconditions).map((p, i) => h('div', { key: i, style: { fontSize: 12.5 } }, `• ${p}`))
									) : null,
									h('div', null,
										h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 4 } }, '操作步骤'),
										toTextLines(activeItem.steps).map((s, i) => h('div', { key: i, style: { fontSize: 12.5, marginBottom: 3 } }, `${i + 1}. ${s}`))
									),
									h('div', null,
										h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 4 } }, '预期结果'),
										toTextLines(activeItem.expected).map((ex, i) => h('div', { key: i, style: { fontSize: 12.5, color: 'var(--state-pass)', marginBottom: 3 } }, `✓ ${ex}`))
									),
									toArray(activeItem.evidence_refs).length ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
										toArray(activeItem.evidence_refs).map((eid) => h('button', { key: eid, type: 'button', className: 'cts-btn sm', onClick: () => openEvidence(eid) }, eid))
									) : null,

									// UI 视觉配图区域
									h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 12 } },
										h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
											h('span', { style: { fontSize: 11.5, fontWeight: 600 } }, `UI 配图 (${toArray(activeItem.image_refs).length} 张)`),
											canEdit ? h('button', { type: 'button', className: 'cts-btn sm', onClick: () => loadCandidatesForCase(activeItem, '预期界面参考', Math.max(1, toTextLines(activeItem.steps).length)) },
												imgLoading ? '加载候选中…' : '挑选候选 UI 图'
											) : null
										),
										toArray(activeItem.image_refs).length ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 } },
											toArray(activeItem.image_refs).map((fig, idx) => h('div', { key: idx, style: { border: '1px solid var(--border-hair)', padding: 6, background: 'var(--bg-canvas)' } },
												h('img', {
													src: fileUrl({ project: projectId, path: fig.file }),
													alt: fig.name || 'UI 图',
													style: { width: '100%', height: 90, objectFit: 'contain', display: 'block', background: '#fff' }
												}),
												h('div', { className: 'font-mono', style: { fontSize: 10, color: 'var(--ink-secondary)', marginTop: 4 } }, `${fig.role || ''} · ${fig.name || fig.file}`)
											))
										) : h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, '暂无配图，可点右上角挑选候选画板。'),

										imgCandidates.length ? h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border-hair)' } },
											h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 6 } }, '候选画板（点击即批量应用到同特征缺图步骤）'),
											h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 200, overflowY: 'auto' } },
												imgCandidates.slice(0, 8).map((cand, idx) => h('button', {
													key: idx,
													type: 'button',
													className: 'cts-btn sm',
													style: { justifyContent: 'space-between', width: '100%' },
													disabled: busy === 'applyImg',
													onClick: () => applyCandidateImage(activeItem, cand)
												},
													h('span', null, cand.name || cand.node_id),
													h('span', { className: 'font-mono', style: { color: 'var(--accent)' } }, '应用')
												))
											)
										) : null
									)
								)
							)
						)
					)
			) : null
		),

		// 勾选测试点吸顶批处理条
		tab === 'points' && selectedPointIds.length > 0 ? h('div', { className: 'cts-sticky-bar' },
			h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
				h('span', { className: 'cts-badge accent' }, `已选 ${selectedPointIds.length} 条测试点`),
				h('span', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, '建议先小批试跑验证质量，再全量后台排队')
			),
			h('div', { style: { display: 'flex', gap: 8 } },
				h('button', { type: 'button', className: 'cts-btn primary', disabled: !canEdit, onClick: handlePilotCases }, `⚡ 试跑生成用例 (${selectedPointIds.length})`),
				h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'enqueue', onClick: () => handleEnqueueCases(true) }, '+ 后台排队跑'),
				h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setSelectedPointIds([]) }, '清空')
			)
		) : null
	);
}
