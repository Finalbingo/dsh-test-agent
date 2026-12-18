import { apiCall, fileUrl, toArray, toTextLines } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { EmptyState } from '../components/ui.js';

export function TestingStep() {
	const {
		projectId, moduleId, currentModule, workbench, canEdit, liveRun,
		subTab, setSubTab, refreshWorkbench, startGenerate,
		navigate, notify, openEvidence, pointIdsFilter, setPointIdsFilter,
		refreshJobs, setDrawer, revision, bumpRevision
	} = useWorkspace();

	const tab = ['outline', 'points', 'cases'].includes(subTab) ? subTab : 'cases';
	const [art, setArt] = React.useState(null);
	const [outlineView, setOutlineView] = React.useState(null);
	const [selectedOutlineFeatures, setSelectedOutlineFeatures] = React.useState(null);
	const [outlineScopeOpen, setOutlineScopeOpen] = React.useState(false);
	const [outlineScopeQuery, setOutlineScopeQuery] = React.useState('');
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');
	const [search, setSearch] = React.useState('');
	const [filterMode, setFilterMode] = React.useState('all'); // all | gaps | issues | pilot
	const [l3Filter, setL3Filter] = React.useState('all');
	const [page, setPage] = React.useState(1);
	const [selectedPointIds, setSelectedPointIds] = React.useState([]);
	const [activeItem, setActiveItem] = React.useState(null);
	const [activeAnchor, setActiveAnchor] = React.useState(null);
	const [zoomImg, setZoomImg] = React.useState(null);

	// 完整编辑态（同时支持用例与测试点全字段编辑）
	const [editingId, setEditingId] = React.useState('');
	const [draft, setDraft] = React.useState({});
	const [deferOpen, setDeferOpen] = React.useState(false);
	const [deferDraft, setDeferDraft] = React.useState({ reason: '', owner: '', reviewer: '测试工程师', impact: '' });

	// UI 视觉配图候选 & 控件搜索
	const [imgCandidates, setImgCandidates] = React.useState([]);
	const [imgGap, setImgGap] = React.useState({ role: '预期界面参考', step: 1 });
	const [imgLoading, setImgLoading] = React.useState(false);
	const [ctrlQuery, setCtrlQuery] = React.useState('');
	const [ctrlHits, setCtrlHits] = React.useState([]);

	const loadedRef = React.useRef(false);
	const loadAll = React.useCallback(async () => {
		if (!projectId) return;
		if (!loadedRef.current) setLoading(true);
		try {
			const [res, ovRes] = await Promise.all([
				apiCall('artifacts.load', { project: projectId, module: moduleId }),
				apiCall('outline.view', { project: projectId, module: moduleId }).catch(() => null)
			]);
			setArt(res);
			setOutlineView(ovRes);
			loadedRef.current = true;
			setActiveItem((prev) => {
				if (!prev) return null;
				const id = prev.case_id || prev.point_id;
				const list = prev.case_id ? (res?.cases?.items || []) : (res?.points?.items || []);
				return list.find((x) => (x.case_id || x.point_id) === id) || prev;
			});
		} catch (e) {
			notify(e.message || '加载测试数据失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => { loadAll(); }, [loadAll, revision]);
	React.useEffect(() => {
		loadedRef.current = false;
		setCtrlQuery('');
		setCtrlHits([]);
		setImgCandidates([]);
		setSearch('');
		setActiveItem(null);
		setEditingId('');
		setDeferOpen(false);
		setActiveAnchor(null);
	}, [projectId, moduleId]);
	React.useEffect(() => { setPage(1); }, [tab, filterMode, l3Filter, search]);
	React.useEffect(() => { setActiveAnchor(null); }, [activeItem?.case_id, activeItem?.point_id, tab]);

	const points = art?.points?.items || [];
	const cases = art?.cases?.items || [];
	const outline = outlineView?.outline || art?.outline?.items?.[0] || null;
	const eligibleFeatures = toArray(outlineView?.features);
	const outlineFeatureNames = outline?.feature_names || {};
	const failedPoints = art?.delivery?.failedPoints || [];
	const scopedGaps = art?.delivery?.scopedGaps || {};
	const triageCases = art?.triage?.cases || {};
	const pointQualityMap = art?.pointQuality || {};
	const casesStale = Boolean(
		cases.length > 0 && (
			toArray(workbench?.stale).some((s) => s.code === 'CASES_STALE') ||
			toArray(workbench?.artifacts).find((a) => a.key === 'cases')?.stale ||
			(outlineView && outlineView.points_current && outlineView.cases_current === false)
		)
	);
	const caseByPoint = React.useMemo(
		() => casesStale ? new Set() : new Set(cases.map((c) => c.point_id)),
		[cases, casesStale]
	);

	const startEdit = (item) => {
		if (tab === 'points') {
			setEditingId(item.point_id);
			setDraft({
				requirement: item.requirement || '',
				condition: item.condition || '',
				action: item.action || '',
				expected: item.expected || '',
				priority: item.priority || 'P1',
				type: item.type || '',
				transition_ref: item.transition_ref || '',
				fact_refs: toArray(item.fact_refs).join(', ')
			});
		} else {
			setEditingId(item.case_id);
			setDraft({
				title: item.title || '',
				priority: item.priority || 'P1',
				precondition: item.precondition || toTextLines(item.preconditions).join('\n'),
				steps: toTextLines(item.steps).join('\n'),
				expected: toTextLines(item.expected).join('\n'),
				signals: toArray(item.signals).join(', '),
				basis: item.basis || '',
				prepare_detail: item.prepare_detail || '',
				verification: item.verification || '',
				failure_policy: item.failure_policy || '',
				restore_steps: toTextLines(item.restore_steps).join('\n'),
				expected_items: toArray(item.expected_items).map((entry) => ({ ...entry }))
			});
		}
	};

	const saveEdit = async () => {
		if (!editingId) return;
		setBusy('saveEdit');
		try {
			const isContractDerived = tab === 'points' && toArray(activeItem?.contract_refs).length > 0;
			const patch = tab === 'points'
				? (isContractDerived
					? { priority: draft.priority, type: draft.type }
					: {
						requirement: draft.requirement,
						condition: draft.condition,
						action: draft.action,
						expected: draft.expected,
						priority: draft.priority,
						type: draft.type,
						transition_ref: draft.transition_ref,
						fact_refs: String(draft.fact_refs || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean)
					})
				: {
					title: String(draft.title || '').trim(),
					priority: draft.priority,
					precondition: draft.precondition,
					steps: String(draft.steps || '').split('\n').map((s) => s.trim()).filter(Boolean),
					expected: String(draft.expected || '').trim(),
					signals: String(draft.signals || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean),
					basis: draft.basis,
					prepare_detail: draft.prepare_detail,
					verification: draft.verification,
					failure_policy: draft.failure_policy,
					restore_steps: String(draft.restore_steps || '').split('\n').map((s) => s.trim()).filter(Boolean),
					...(toArray(draft.expected_items).length ? { expected_items: toArray(draft.expected_items) } : {})
				};
			await apiCall('artifact.update', { project: projectId, module: moduleId, kind: tab, id: editingId, patch });
			setEditingId('');
			await loadAll();
			await refreshWorkbench();
			notify('修改已保存', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleBuildOutline = async () => {
		setBusy('outline');
		try {
			const [viewRes, wbRes] = await Promise.all([
				apiCall('outline.view', { project: projectId, module: moduleId }).catch(() => ({ version: 0, features: [] })),
				apiCall('workbench.state', { project: projectId, module: moduleId }).catch(() => null)
			]);
			const allEligible = toArray(viewRes?.features).map((f) => f.id).filter(Boolean);
			if (!allEligible.length) {
				notify('当前冻结基线中暂无已批准需求合同的功能点，请先在需求核对中批准合同并冻结基线', 'warn', 6000);
				return;
			}
			const eligibleSet = new Set(allEligible);
			const preferred = selectedOutlineFeatures === null
				? (defaultOutlineScope.length ? defaultOutlineScope : allEligible)
				: selectedOutlineFeatures;
			const scope = preferred.filter((id) => eligibleSet.has(id));
			if (!scope.length) {
				notify('请至少勾选 1 个功能点再生成测试大纲', 'warn', 5000);
				setOutlineScopeOpen(true);
				return;
			}
			const modelDigest = viewRes?.model_digest || wbRes?.basis?.model_digest || '';
			await apiCall('outline.save', {
				project: projectId,
				module: moduleId,
				version: viewRes?.version ?? 0,
				model_digest: modelDigest,
				scope,
				budget: 10000
			});
			await loadAll();
			await refreshWorkbench();
			notify('测试大纲已生成，请核对后批准', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleApproveOutline = async () => {
		setBusy('outline');
		try {
			const [viewRes, wbRes] = await Promise.all([
				apiCall('outline.view', { project: projectId, module: moduleId }),
				apiCall('workbench.state', { project: projectId, module: moduleId })
			]);
			await apiCall('outline.approve', {
				project: projectId,
				module: moduleId,
				version: viewRes?.version ?? 0,
				model_digest: viewRes?.model_digest || wbRes?.basis?.model_digest || '',
				reviewer: '测试工程师'
			});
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

	const handleGeneratePoints = () => {
		if (!outline || outline.status !== 'approved') {
			notify('请先在「大纲」页签生成并批准测试大纲', 'warn', 5000);
			setSubTab('outline');
			return;
		}
		startGenerate({
			kind: 'points',
			draft: false,
			require_outline: true,
			outline_digest: outlineView?.digest || undefined
		}, { label: '从已批准大纲生成测试点', onDone: loadAll });
	};

	const handlePilotCases = (targetIds = selectedPointIds, labelPrefix = '试跑生成用例') => {
		const picked = toArray(targetIds).filter(Boolean);
		if (!picked.length) return;
		startGenerate({
			kind: 'cases',
			draft: false,
			...(casesStale ? { replace: true } : {}),
			outline_digest: outlineView?.digest || undefined,
			point_ids: picked,
			auto_approve_selected: true
		}, {
			label: `${labelPrefix} (${picked.length} 条)`,
			baselineCount: casesStale ? 0 : cases.length,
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
			const params = {
				draft: false,
				...(casesStale ? { replace: true } : {}),
				...(outlineView?.digest ? { outline_digest: outlineView.digest } : {}),
				...(onlySelected && selectedPointIds.length ? { point_ids: selectedPointIds, auto_approve_selected: true } : {})
			};
			await apiCall('jobs.enqueue', { project: projectId, module: moduleId, kind: 'cases', draft: false, replace: casesStale, params });
			await refreshJobs(projectId);
			notify('已启动全量生成（顶部可看实时进度，刷新页面不中断）', 'pass');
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

	const handleApproveAllPoints = async () => {
		setBusy('approveAllPoints');
		try {
			const res = await apiCall('points.approveAll', { project: projectId, module: moduleId });
			await loadAll();
			await refreshWorkbench();
			const approved = Number(res?.approved || 0);
			const skipped = Number(res?.skipped || 0);
			notify(
				approved > 0
					? `已批准 ${approved} 条测试点${skipped > 0 ? `（跳过 ${skipped} 条非必需项）` : ''}`
					: '没有待批准的测试点',
				approved > 0 ? 'pass' : 'info'
			);
		} catch (e) {
			notify(e.message || '批量批准失败', 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleDecision = async (kind, id, decision) => {
		setBusy(id);
		try {
			const payload = { project: projectId, module: moduleId, kind, id };
			if (kind === 'cases' && decision === 'approve') {
				payload.human_signoff = true;
				payload.reviewer = '测试工程师';
				payload.comment = '在线人工复核通过';
			}
			await apiCall(decision === 'approve' ? 'artifact.approve' : 'artifact.reject', payload);
			await loadAll();
			await refreshWorkbench();
			notify(decision === 'approve' ? (kind === 'cases' ? '已记录评审并批准' : '已批准') : '已驳回', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleSaveDeferral = async (pointItem) => {
		const reason = String(deferDraft.reason || '').trim();
		const owner = String(deferDraft.owner || '').trim();
		const reviewer = String(deferDraft.reviewer || '').trim();
		if (!reason || !owner || !reviewer) {
			notify('请填写延期原因、责任人和评审人', 'warn');
			return;
		}
		setBusy(`defer-${pointItem.point_id}`);
		try {
			await apiCall('deferral.save', {
				project: projectId,
				module: moduleId,
				point_id: pointItem.point_id,
				outline_digest: outlineView?.digest || '',
				reason,
				owner,
				reviewer,
				impact: String(deferDraft.impact || '').trim()
			});
			setDeferOpen(false);
			setDeferDraft({ reason: '', owner: '', reviewer: '测试工程师', impact: '' });
			await loadAll();
			await refreshWorkbench();
			notify(`已为 ${pointItem.point_id} 登记正式延期`, 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleRegenerate = async (kind, id) => {
		setBusy(`regen-${id}`);
		try {
			await apiCall('artifact.regenerate', { project: projectId, module: moduleId, kind, id });
			await loadAll();
			await refreshWorkbench();
			notify('单条记录已重新生成', 'pass');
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
			const res = await apiCall('cases.imageCandidates', { project: projectId, module: moduleId, id: caseItem.case_id, role, step });
			const list = toArray(res?.candidates);
			setImgCandidates(list);
			if (!list.length) {
				notify('未自动匹配到候选 UI 图，可在下方输入控件名搜索挂图', 'info');
			}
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
			setImgCandidates([]);
			await loadAll();
			notify(`已挂图：${cand.name || cand.node_id}`, 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const removeCaseImage = async (caseId, fig) => {
		setBusy('rmImg');
		try {
			await apiCall('cases.images', {
				project: projectId, module: moduleId, id: caseId,
				remove: { file: fig.file, step: fig.step, step_id: fig.step_id, expected_id: fig.expected_id, role: fig.role }
			});
			await loadAll();
			notify('已移除配图', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const searchDesignControls = async () => {
		if (!ctrlQuery.trim()) return;
		try {
			const res = await apiCall('design.search', { project: projectId, module: moduleId, query: ctrlQuery.trim(), limit: 10 });
			setCtrlHits(toArray(res?.results));
		} catch (e) {
			notify(e.message, 'warn');
		}
	};

	const jumpToPoint = (pointId) => {
		const found = points.find((p) => p.point_id === pointId);
		setSubTab('points');
		setEditingId('');
		if (found) setActiveItem(found);
	};

	const pendingApprovePoints = React.useMemo(
		() => points.filter((p) => p.review_status !== 'approved' && (!p.classification || p.classification === 'required')).length,
		[points]
	);

	const l3Options = React.useMemo(
		() => Array.from(new Set(cases.map((c) => c.prd_l3).filter(Boolean))),
		[cases]
	);

	const triageById = triageCases?.byId || {};
	const redIds = React.useMemo(() => {
		const s = new Set(toArray(triageCases?.red));
		for (const [k, v] of Object.entries(triageById)) {
			if (v?.bucket === 'red') s.add(k);
		}
		return s;
	}, [triageCases, triageById]);
	const yellowIds = React.useMemo(() => {
		const s = new Set(toArray(triageCases?.yellow));
		for (const [k, v] of Object.entries(triageById)) {
			if (v?.bucket === 'yellow') s.add(k);
		}
		return s;
	}, [triageCases, triageById]);

	const filteredCases = React.useMemo(() => {
		const q = search.trim().toLowerCase();
		return cases.filter((c) => {
			if (filterMode === 'pilot' && pointIdsFilter.length && !pointIdsFilter.includes(c.point_id)) return false;
			if (filterMode === 'gaps' && !scopedGaps[c.case_id]) return false;
			if (filterMode === 'issues' && !redIds.has(c.case_id)) return false;
			if (l3Filter !== 'all' && (c.prd_l3 || '') !== l3Filter) return false;
			if (!q) return true;
			return `${c.case_id} ${c.title || ''} ${c.point_id || ''} ${c.prd_l3 || ''} ${c.prd_l4 || ''} ${c.prd_l5 || ''} ${c.prd_clause || ''} ${toTextLines(c.expected).join(' ')} ${toArray(c.signals).join(' ')}`.toLowerCase().includes(q);
		});
	}, [cases, filterMode, l3Filter, pointIdsFilter, scopedGaps, redIds, search]);

	const filteredPoints = React.useMemo(() => {
		const q = search.trim().toLowerCase();
		if (!q) return points;
		return points.filter((p) => `${p.point_id} ${p.requirement || ''} ${p.title || ''} ${p.condition || ''} ${p.action || ''} ${p.expected || ''}`.toLowerCase().includes(q));
	}, [points, search]);

	const filteredOutlineItems = React.useMemo(() => {
		const items = toArray(outline?.items);
		const q = search.trim().toLowerCase();
		if (!q) return items;
		return items.filter((row) => {
			const fname = outlineFeatureNames[row.feature_id] || '';
			return `${row.scenario_id || ''} ${row.feature_id || ''} ${fname} ${row.requirement || ''} ${row.condition || ''} ${row.action || ''} ${row.expected || ''} ${toArray(row.rule_ids).join(' ')}`.toLowerCase().includes(q);
		});
	}, [outline, outlineFeatureNames, search]);

	const pilotMatchedCount = React.useMemo(() => {
		if (!pointIdsFilter.length) return 0;
		const filterSet = new Set(pointIdsFilter);
		return cases.filter((c) => filterSet.has(c.point_id)).length;
	}, [cases, pointIdsFilter]);

	const retryableFailures = React.useMemo(() => {
		const map = new Map();
		if (!casesStale) {
			for (const f of failedPoints) {
				if (f?.point_id && !map.has(f.point_id)) {
					map.set(f.point_id, { point_id: f.point_id, error: f.error || '生成失败' });
				}
			}
		}
		if (liveRun?.kind === 'cases') {
			for (const f of toArray(liveRun.failures)) {
				if (f?.point_id && !map.has(f.point_id) && !caseByPoint.has(f.point_id)) {
					map.set(f.point_id, { point_id: f.point_id, error: f.error || '生成失败' });
				}
			}
		}
		return Array.from(map.values());
	}, [failedPoints, liveRun, caseByPoint, casesStale]);

	const gapsCount = Object.keys(scopedGaps).length;
	const outlineRowByScenario = React.useMemo(() => {
		const map = new Map();
		for (const r of toArray(outlineView?.rows)) {
			if (r?.scenario_id) map.set(r.scenario_id, r);
		}
		return map;
	}, [outlineView]);
	const activeList = tab === 'outline' ? filteredOutlineItems : tab === 'points' ? filteredPoints : filteredCases;
	const testPageSize = 80;
	const testTotalPages = Math.max(1, Math.ceil(activeList.length / testPageSize));
	const testSafePage = Math.min(page, testTotalPages);
	const pagedActiveList = activeList.slice((testSafePage - 1) * testPageSize, testSafePage * testPageSize);

	const renderCaseDetails = (item) => {
		const gaps = toArray(scopedGaps[item.case_id]);
		const preItems = toArray(item.prepare_items?.length ? item.prepare_items : item.precondition_items);
		const allExpected = toArray(item.expected_items);
		const expItems = allExpected.filter((entry) => !entry.unresolved);
		const defItems = [...toArray(item.deferred_items), ...allExpected.filter((entry) => entry.unresolved)];
		const restoreItems = toArray(item.restore_items);
		const restoreSteps = toTextLines(item.restore_steps);
		const stepItems = toArray(item.step_items);
		const stepLines = toTextLines(item.steps);
		const expLines = toTextLines(item.expected);
		const rawFigures = toArray(item.image_refs).filter((f) => f && f.role !== '信号参考' && f.role !== '需求参考');
		const seenFigures = new Set();
		const figures = rawFigures.filter((f) => {
			const k = `${f.file || ''}|${f.role || ''}|${f.step || ''}`;
			if (seenFigures.has(k)) return false;
			seenFigures.add(k);
			return true;
		});
		const caseTriage = triageById[item.case_id];
		const isRed = redIds.has(item.case_id);
		const isYellow = yellowIds.has(item.case_id);
		const sourceRefs = Array.from(new Set([
			...toArray(item.evidence_refs),
			...String(item.source_reference || '').split(/[;,\s]+/).map((s) => s.trim()).filter((s) => /^E-/i.test(s))
		]));

		return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
			// 门禁分桶提示
			item.review_status !== 'approved' && (isRed || isYellow) ? h('div', {
				className: `cts-badge ${isRed ? 'fail' : 'warn'}`,
				style: { whiteSpace: 'normal', padding: '6px 10px' }
			}, toArray(caseTriage?.reasons).length
				? `${isRed ? '阻断项' : '复核提示'}：${toArray(caseTriage.reasons).join('；')}`
				: (isRed ? '阻断项：存在未通过校验的问题，请先核查修复' : '提示：建议人工重点复核判据与配图')
			) : null,

			// 审核意见卡片
			(item.review_conclusion || item.review_comment || item.reviewer || item.reviewed_at) ? h('div', {
				style: { border: '1px solid var(--border-hair)', padding: '8px 10px', background: 'var(--bg-canvas)', fontSize: 12 }
			},
				h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 } },
					h('span', null, '评审记录'),
					item.review_conclusion ? h('span', { className: `cts-badge ${item.review_status === 'approved' ? 'pass' : 'warn'}` }, item.review_conclusion) : null
				),
				item.review_comment ? h('div', { style: { marginTop: 4 } }, item.review_comment) : null,
				(item.reviewer || item.reviewed_at) ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 4 } },
					`${item.reviewer || ''}${item.reviewed_at ? ` · ${String(item.reviewed_at).slice(0, 10)}` : ''}`
				) : null
			) : null,

			// 标题与元信息
			h('div', null,
				h('div', { style: { fontWeight: 600, fontSize: 14.5, lineHeight: 1.4 } }, item.title),
				h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
					item.priority ? h('span', { className: 'cts-badge' }, item.priority) : null,
					item.type ? h('span', { className: 'cts-badge' }, item.type) : null,
					item.case_role ? h('span', { className: 'cts-badge font-mono' }, item.case_role) : null,
					(item.prd_l3 || item.prd_l4 || item.prd_l5) ? h('span', { className: 'cts-badge' },
						[currentModule?.name || item.module, item.prd_l3, item.prd_l4, item.prd_l5].filter(Boolean).join(' › ')
					) : null,
					item.prd_clause ? h('span', { className: 'cts-badge font-mono' }, `PRD §${item.prd_clause}${item.prd_page ? ` (p.${item.prd_page})` : ''}`) : null,
					item.feature_id ? h('span', { className: 'cts-badge' }, item.feature_id) : null,
					item.point_id ? h('button', { type: 'button', className: 'cts-btn sm', onClick: () => jumpToPoint(item.point_id) }, `测试点 ${item.point_id}`) : null,
					item.variant_action ? h('span', { className: 'cts-badge' }, `触发：${item.variant_action}`) : null
				)
			),

			// 前置 / 准备 / 判定 / 失败处理 / 依据 / 待验证信号 / 控件
			(item.precondition || toTextLines(item.preconditions).length) ? h('div', { style: { fontSize: 12.5 } },
				h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '前置条件'),
				h('div', { style: { whiteSpace: 'pre-wrap' } }, item.precondition || toTextLines(item.preconditions).join('\n'))
			) : null,
			preItems.length ? h('div', { style: { border: '1px solid var(--border-hair)', padding: 8, background: 'var(--bg-canvas)' } },
				h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 4 } }, `结构化初态 (${preItems.length})`),
				preItems.map((p, idx) => h('div', { key: p.id || idx, className: 'font-mono', style: { fontSize: 11, marginBottom: 4, whiteSpace: 'pre-wrap' } },
					[p.object, p.target && `目标：${p.target}`, p.establish && `建立：${p.establish}`, p.read_back && `读回：${p.read_back}`, p.on_failure && `失败：${p.on_failure}`].filter(Boolean).join(' · ')
				))
			) : null,
			item.prepare_detail ? h('div', { style: { fontSize: 12.5 } }, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '准备：'), item.prepare_detail) : null,
			item.verification ? h('div', { style: { fontSize: 12.5 } }, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '判定方式：'), item.verification) : null,
			item.failure_policy ? h('div', { style: { fontSize: 12.5 } }, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '失败处理：'), item.failure_policy) : null,
			item.basis ? h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, h('strong', null, '依据：'), item.basis) : null,
			toArray(item.signals).length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' } },
				h('span', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginRight: 4 } }, '待验证信号：'),
				toArray(item.signals).map((sig, i) => h('span', { key: i, className: 'cts-badge font-mono' }, sig))
			) : null,
			toArray(item.controls).length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' } },
				h('span', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginRight: 4 } }, '关联控件：'),
				toArray(item.controls).map((ctrl, i) => h('span', { key: i, className: 'cts-badge' },
					`${ctrl.name || ctrl.node_id || ''}${ctrl.page ? ` (${ctrl.page})` : ''}`
				))
			) : null,

			// 逐项判据卡片 (expected_items)
			expItems.length ? h('div', null,
				h('div', { style: { fontSize: 11.5, fontWeight: 600, marginBottom: 6 } }, `逐项判据 (${expItems.length}) · 点击聚焦对应步骤`),
				h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
					expItems.map((entry, idx) => {
						const isAct = activeAnchor?.idx === idx;
						return h('div', {
							key: entry.id || idx,
							onClick: () => setActiveAnchor(isAct ? null : {
								idx,
								triggerId: entry.trigger_step_id || '',
								observeId: entry.observe_step_id || '',
								trigger: entry.trigger_step_index ?? entry.trigger,
								observe: entry.step_index ?? entry.observe
							}),
							style: {
								border: `1px solid ${isAct ? 'var(--accent)' : 'var(--border-hair)'}`,
								background: isAct ? 'var(--accent-soft)' : 'var(--bg-canvas)',
								padding: '8px 10px',
								cursor: 'pointer'
							}
						},
							h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 4 } },
								h('strong', { style: { fontSize: 12 } }, entry.object || `判据 ${idx + 1}`),
								entry.kind ? h('span', { className: 'cts-badge' }, entry.kind) : null,
								entry.signal ? h('span', { className: 'cts-badge font-mono' }, entry.signal) : null,
								entry.assertion_ref ? h('span', { className: 'cts-badge' }, entry.assertion_ref) : null,
								Number(entry.frames) > 0 ? h('span', { className: 'cts-badge warn' }, `连续 ${entry.frames} 帧`) : null,
								Number(entry.delay_s) > 0 ? h('span', { className: 'cts-badge warn' }, `${entry.delay_s}s 窗口${entry.since ? ` (${entry.since})` : ''}`) : null,
								entry.unresolved ? h('span', { className: 'cts-badge fail' }, entry.unresolved) : null,
								entry.evidence_ref ? (/^E-[A-Za-z0-9_-]+$/i.test(String(entry.evidence_ref).trim())
									? h('button', {
										type: 'button', className: 'cts-btn sm',
										onClick: (e) => { e.stopPropagation(); openEvidence(entry.evidence_ref); }
									}, entry.evidence_ref)
									: h('span', { className: 'cts-badge' }, entry.evidence_ref)
								) : null
							),
							h('div', { style: { fontSize: 12.5 } }, entry.target || '')
						);
					})
				)
			) : null,

			// 操作步骤 + 预期结果（有逐项判据时不重复平铺纯文本预期）
			h('div', null,
				h('div', { style: { fontSize: 11.5, fontWeight: 600, marginBottom: 4 } }, `操作步骤 (${stepLines.length})`),
				stepLines.map((s, i) => {
					const sid = stepItems[i]?.id || '';
					const hitTrigger = Boolean(activeAnchor && ((sid && activeAnchor.triggerId === sid) || activeAnchor.trigger === i + 1 || activeAnchor.trigger === `S0${i + 1}`));
					const hitObserve = Boolean(activeAnchor && ((sid && activeAnchor.observeId === sid) || activeAnchor.observe === i + 1 || activeAnchor.observe === `S0${i + 1}`));
					const hit = hitTrigger || hitObserve;
					const displayStep = /^(?:S\d+|\d+)[.、\s]/i.test(s) ? s : `${i + 1}. ${s}`;
					return h('div', {
						key: sid || i,
						style: {
							fontSize: 12.5, padding: '4px 6px', marginBottom: 2,
							background: hit ? 'var(--accent-soft)' : 'transparent',
							borderLeft: hit ? '2px solid var(--accent)' : '2px solid transparent'
						}
					},
						hit ? h('span', { className: 'cts-badge accent', style: { marginRight: 6, fontSize: 10, padding: '1px 5px' } }, hitObserve ? '观察' : '触发') : null,
						displayStep
					);
				})
			),
			!allExpected.length ? h('div', null,
				h('div', { style: { fontSize: 11.5, fontWeight: 600, marginBottom: 4 } }, `预期结果 (${expLines.length})`),
				expLines.map((ex, i) => h('div', { key: i, style: { fontSize: 12.5, color: 'var(--ink-primary)', marginBottom: 3 } }, `${i + 1}. ${ex}`))
			) : null,

			// 恢复步骤
			(restoreItems.length || restoreSteps.length) ? h('div', { style: { border: '1px solid var(--border-hair)', padding: 8, background: 'var(--bg-canvas)' } },
				h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 4 } }, '恢复步骤'),
				restoreItems.length
					? restoreItems.map((r, i) => h('div', { key: r.id || i, style: { fontSize: 12, marginBottom: 3 } },
						`${r.id || i + 1}. ${r.text}${r.baseline ? `（基线：${r.baseline}）` : ''}${r.read_back ? ` · 读回：${r.read_back}` : ''}${r.on_failure ? ` · 失败：${r.on_failure}` : ''}`
					))
					: restoreSteps.map((r, i) => h('div', { key: i, style: { fontSize: 12 } }, `${i + 1}. ${r}`))
			) : null,

			// 待裁决判据
			defItems.length ? h('div', { style: { border: '1px solid var(--state-warn)', padding: 8, background: 'var(--state-warn-soft)' } },
				h('strong', { style: { fontSize: 11, color: 'var(--state-warn)', display: 'block', marginBottom: 4 } }, `待裁决判据 (${defItems.length})`),
				defItems.map((d, i) => h('div', { key: d.id || i, style: { fontSize: 12, marginBottom: 3 } }, `${d.object}：${d.target}（${d.unresolved || ''}）`))
			) : null,

			// 证据溯源
			sourceRefs.length ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
				h('span', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '原文溯源：'),
				sourceRefs.map((eid) => h('button', { key: eid, type: 'button', className: 'cts-btn sm', onClick: () => openEvidence(eid) }, eid))
			) : null,

			// UI 视觉配图与候选挂图
			h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 12 } },
				h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, gap: 6, flexWrap: 'wrap' } },
					h('span', { style: { fontSize: 11.5, fontWeight: 600 } }, `UI 配图 (${figures.length} 张)${gaps.length ? ` · 待补 ${gaps.length} 处` : ''}`),
					canEdit ? h('button', {
						type: 'button', className: 'cts-btn sm',
						onClick: () => loadCandidatesForCase(item, gaps[0]?.role || '预期界面参考', gaps[0]?.step || Math.max(1, stepLines.length))
					}, imgLoading ? '加载候选中…' : '挑选候选 UI 图') : null
				),
				figures.length ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 } },
					figures.map((fig, idx) => h('div', { key: idx, style: { border: '1px solid var(--border-hair)', padding: 6, background: 'var(--bg-canvas)', minWidth: 0, overflow: 'hidden' } },
						h('img', {
							src: fileUrl({ project: projectId, path: fig.file }),
							alt: fig.name || 'UI 图',
							style: { width: '100%', height: 90, objectFit: 'contain', display: 'block', background: '#fff', cursor: 'zoom-in' },
							onClick: () => setZoomImg(fileUrl({ project: projectId, path: fig.file }))
						}),
						h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4, gap: 4, minWidth: 0 } },
							h('span', { className: 'font-mono', style: { fontSize: 10, color: 'var(--ink-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 } },
								`${fig.role || ''}${fig.step ? ` S${fig.step}` : ''} · ${fig.name || fig.file}`
							),
							canEdit ? h('button', { type: 'button', className: 'cts-btn sm danger', style: { padding: '1px 5px', fontSize: 10, flexShrink: 0 }, onClick: () => removeCaseImage(item.case_id, fig) }, '移除') : null
						)
					))
				) : h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, '暂无配图，可点击「挑选候选 UI 图」或搜索设计控件。'),

				canEdit ? h('div', { style: { display: 'flex', gap: 6, marginTop: 8, minWidth: 0 } },
					h('input', { className: 'cts-input', style: { flex: 1, minWidth: 0 }, value: ctrlQuery, onChange: (e) => setCtrlQuery(e.target.value), placeholder: '按控件名称搜索设计稿节点…' }),
					h('button', { type: 'button', className: 'cts-btn sm', style: { flexShrink: 0 }, onClick: searchDesignControls }, '搜控件')
				) : null,

				ctrlHits.length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 } },
					ctrlHits.map((hit, i) => {
						const nid = String(hit.entity_id || '').split('::').at(-1);
						return h('button', {
							key: i, type: 'button', className: 'cts-btn sm',
							onClick: () => applyCandidateImage(item, { source_id: hit.logical_file_id, node_id: nid, name: hit.name })
						}, `挂图：${hit.name || nid}`);
					})
				) : null,

				imgCandidates.length ? h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border-hair)' } },
					h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 6 } }, `候选画板 (${imgGap.role} · S${imgGap.step})，点击批量应用：`),
					h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 180, overflowY: 'auto' } },
						imgCandidates.slice(0, 10).map((cand, idx) => h('button', {
							key: idx, type: 'button', className: 'cts-btn sm',
							style: { justifyContent: 'space-between', width: '100%' },
							disabled: busy === 'applyImg',
							onClick: () => applyCandidateImage(item, cand)
						}, h('span', null, cand.name || cand.node_id), h('span', { className: 'font-mono', style: { color: 'var(--accent)' } }, '应用')))
					)
				) : null
			)
		);
	};

	const openUpstreamContract = (contractId) => {
		if (!contractId) return;
		try { sessionStorage.setItem('cts.nb.focusContract', contractId); } catch {}
		navigate('requirements');
	};

	const renderPointDetails = (item) => {
		const qualityWarnings = toArray(pointQualityMap[item.point_id]);
		const contractRefs = toArray(item.contract_refs);
		const approvalLabel = item.review_status === 'approved'
			? (item.reviewed_at ? '已人工批准' : '自动/继承批准（建议复核）')
			: '待评审';
		return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
			h('div', { style: { fontWeight: 600, fontSize: 14.5 } }, item.requirement || item.title || item.objective),
			h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
				item.priority ? h('span', { className: 'cts-badge' }, item.priority) : null,
				item.type ? h('span', { className: 'cts-badge' }, item.type) : null,
				item.feature_id ? h('span', { className: 'cts-badge font-mono' }, item.feature_id) : null,
				item.classification ? h('span', { className: 'cts-badge' }, item.classification) : null,
				item.transition_ref ? h('span', { className: 'cts-badge' }, `状态转移 ${item.transition_ref}`) : null,
				h('span', { className: `cts-badge ${item.review_status === 'approved' ? (item.reviewed_at ? 'pass' : 'accent') : 'warn'}` }, approvalLabel)
			),
			contractRefs.length ? h('div', { style: { border: '1px solid var(--border-hair)', padding: '8px 10px', background: 'var(--bg-canvas)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
				h('span', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, `受冻结需求合同 (${contractRefs.join(', ')}) 约束，场景与来源需在上游修订`),
				h('button', { type: 'button', className: 'cts-btn sm primary', onClick: () => openUpstreamContract(contractRefs[0]) }, canEdit ? '前往需求合同修订 →' : '查看上游需求合同 →')
			) : null,
			qualityWarnings.length ? h('div', { className: 'cts-badge warn', style: { whiteSpace: 'normal', padding: '6px 8px' } },
				`质量提示：${qualityWarnings.join(' · ')}`
			) : null,
			item.condition ? h('div', { style: { fontSize: 12.5 } }, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '触发条件'), item.condition) : null,
			item.action ? h('div', { style: { fontSize: 12.5 } }, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '测试动作'), item.action) : null,
			item.expected ? h('div', { style: { fontSize: 12.5 } }, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '预期结果'), item.expected) : null,
			item.verification ? h('div', { style: { fontSize: 12.5 } }, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '判定方式'), item.verification) : null,
			item.recovery ? h('div', { style: { fontSize: 12.5 } }, h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block' } }, '恢复条件'), item.recovery) : null,
			toArray(item.expected_items).length ? h('div', null,
				h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)', display: 'block', marginBottom: 4 } }, `结构化判据 (${toArray(item.expected_items).length})`),
				toArray(item.expected_items).map((ex, i) => h('div', { key: i, style: { border: '1px solid var(--border-hair)', padding: '6px 8px', background: 'var(--bg-canvas)', fontSize: 11.5, marginBottom: 4 } },
					h('div', { style: { fontWeight: 600 } }, `${ex.object || `判据 ${i + 1}`}${ex.kind ? ` · ${ex.kind}` : ''}`),
					ex.target ? h('div', null, ex.target) : null,
					ex.unresolved ? h('div', { style: { color: 'var(--state-fail)' } }, `未解决：${ex.unresolved}`) : null
				))
			) : null,
			toArray(item.fact_refs).length ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } },
				`来源事实：${toArray(item.fact_refs).join(', ')}`
			) : null,
			toArray(item.contract_refs).length ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } },
				`关联需求合同：${toArray(item.contract_refs).join(', ')}`
			) : null,
			(item.source?.quote || item.source?.evidence_id || item.source?.location) ? h('div', { style: { border: '1px solid var(--border-hair)', padding: 8, background: 'var(--bg-canvas)', fontSize: 12 } },
				h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, gap: 6 } },
					h('strong', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `原文摘录${item.source?.location ? ` · ${item.source.location}` : ''}`),
					item.source?.evidence_id ? h('button', { type: 'button', className: 'cts-btn sm', onClick: () => openEvidence(item.source.evidence_id) }, `查看原文 ${item.source.evidence_id}`) : null
				),
				item.source?.quote || null
			) : null,
			canEdit && item.review_status === 'approved' && outlineView?.digest ? h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 } },
				h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
					h('span', { style: { fontSize: 11.5, color: 'var(--ink-secondary)' } }, '若因台架能力或需求缺口暂无法生成用例，可登记正式延期裁决'),
					h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setDeferOpen((v) => !v) }, deferOpen ? '收起延期 ▲' : '登记正式延期 ▼')
				),
				deferOpen ? h('div', { style: { border: '1px solid var(--border-hair)', background: 'var(--bg-canvas)', padding: 10, display: 'flex', flexDirection: 'column', gap: 8 } },
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '延期原因 *'),
					h('textarea', { className: 'cts-textarea', value: deferDraft.reason, placeholder: '例如：PRD 未给出超时阈值且 DBC 接收节点待确认', onChange: (e) => setDeferDraft({ ...deferDraft, reason: e.target.value }) }),
					h('div', { style: { display: 'flex', gap: 8 } },
						h('div', { style: { flex: 1 } },
							h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '责任人 *'),
							h('input', { className: 'cts-input', value: deferDraft.owner, placeholder: '例如：系统/台架负责人', onChange: (e) => setDeferDraft({ ...deferDraft, owner: e.target.value }) })
						),
						h('div', { style: { flex: 1 } },
							h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '评审人 *'),
							h('input', { className: 'cts-input', value: deferDraft.reviewer, onChange: (e) => setDeferDraft({ ...deferDraft, reviewer: e.target.value }) })
						)
					),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '影响范围（选填）'),
					h('input', { className: 'cts-input', value: deferDraft.impact, placeholder: '例如：仅影响超时保持分支，不影响正常车速显示', onChange: (e) => setDeferDraft({ ...deferDraft, impact: e.target.value }) }),
					h('button', {
						type: 'button', className: 'cts-btn sm primary',
						disabled: busy === `defer-${item.point_id}`,
						onClick: () => handleSaveDeferral(item)
					}, busy === `defer-${item.point_id}` ? '提交中…' : '确认登记正式延期')
				) : null
			) : null
		);
	};

	const defaultOutlineScope = React.useMemo(
		() => toArray(outline?.scope).length ? toArray(outline.scope) : eligibleFeatures.map((f) => f.id),
		[outline, eligibleFeatures]
	);
	const activeOutlineScope = selectedOutlineFeatures === null ? defaultOutlineScope : selectedOutlineFeatures;
	const activeOutlineScopeSet = React.useMemo(() => new Set(activeOutlineScope), [activeOutlineScope]);

	const toggleOutlineFeature = (fid) => {
		const base = new Set(activeOutlineScope);
		if (base.has(fid)) base.delete(fid);
		else base.add(fid);
		setSelectedOutlineFeatures(Array.from(base));
	};

	const renderOutlineScopePanel = () => {
		if (!outlineScopeOpen || !eligibleFeatures.length) return null;
		const q = outlineScopeQuery.trim().toLowerCase();
		const list = q
			? eligibleFeatures.filter((f) => `${f.id} ${f.name || ''}`.toLowerCase().includes(q))
			: eligibleFeatures;
		return h('div', { style: { border: '1px solid var(--border-hair)', background: 'var(--bg-canvas)', padding: 12, marginBottom: 12 } },
			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' } },
				h('input', {
					className: 'cts-input',
					style: { width: 240 },
					value: outlineScopeQuery,
					onChange: (e) => setOutlineScopeQuery(e.target.value),
					placeholder: '搜索功能编号或名称…'
				}),
				h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
					h('span', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
						`已选 ${activeOutlineScope.length}/${eligibleFeatures.length}`
					),
					h('button', {
						type: 'button', className: 'cts-btn sm',
						onClick: () => setSelectedOutlineFeatures(eligibleFeatures.map((f) => f.id))
					}, '全选'),
					h('button', {
						type: 'button', className: 'cts-btn sm',
						onClick: () => setSelectedOutlineFeatures([])
					}, '清空')
				)
			),
			h('div', { style: { maxHeight: 200, overflowY: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 6 } },
				list.map((f) => h('label', {
					key: f.id,
					style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer', padding: '4px 6px', border: '1px solid var(--border-hair)', background: 'var(--bg-surface)' }
				},
					h('input', {
						type: 'checkbox',
						checked: activeOutlineScopeSet.has(f.id),
						onChange: () => toggleOutlineFeature(f.id)
					}),
					h('span', { className: 'font-mono', style: { fontSize: 11, color: 'var(--accent)' } }, f.id),
					h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: f.name }, f.name || f.id)
				))
			)
		);
	};

	return h('div', null,
		// 紧凑单行状态带（保留更多垂直空间给测试表与完整检视器）
		h('div', { style: { borderBottom: '1px solid var(--border-hair)', background: 'var(--bg-canvas)' } },
			h('div', { className: 'cts-container font-mono tnum', style: { padding: '8px 28px', display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--ink-secondary)' } },
				h('span', null, `大纲：${outline?.items?.length || 0} (${outline?.status === 'approved' ? '已批准' : '待批准'})`),
				h('span', null, `测试点：${points.length}（待生成 ${Math.max(0, points.length - caseByPoint.size)}）`),
				h('span', { style: casesStale ? { color: 'var(--state-warn)' } : undefined },
					`测试用例：${cases.length}${casesStale ? '（基于旧测试点）' : ''}${!casesStale && failedPoints.length ? ` · 失败 ${failedPoints.length}` : ''}`
				),
				h('span', { style: { color: gapsCount ? 'var(--state-warn)' : 'var(--state-pass)' } }, `待补 UI 图：${gapsCount}`)
			)
		),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '测试设计与用例'),
				h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
					tab === 'points' ? h(React.Fragment, null,
						h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit, onClick: handleGeneratePoints }, '生成测试点'),
						h('button', {
							type: 'button',
							className: `cts-btn${pendingApprovePoints > 0 ? ' primary' : ''}`,
							disabled: !canEdit || !pendingApprovePoints || busy === 'approveAllPoints',
							onClick: handleApproveAllPoints
						}, busy === 'approveAllPoints' ? '批准中…' : pendingApprovePoints > 0 ? `✓ 一键批准全部测试点 (${pendingApprovePoints})` : '✓ 测试点已全部批准'),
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

			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, gap: 10, flexWrap: 'wrap' } },
				h('div', { className: 'cts-subtabs' },
					h('button', { type: 'button', className: `cts-subtab${tab === 'outline' ? ' active' : ''}`, onClick: () => { setSubTab('outline'); setActiveItem(null); setEditingId(''); } }, `大纲 (${outline?.items?.length || 0})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'points' ? ' active' : ''}`, onClick: () => { setSubTab('points'); setActiveItem(null); setEditingId(''); } }, `测试点 (${points.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'cases' ? ' active' : ''}`, onClick: () => { setSubTab('cases'); setActiveItem(null); setEditingId(''); } }, `测试用例 (${cases.length})`)
				),
				h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
					tab === 'cases' ? h('select', { className: 'cts-select', style: { width: 195 }, value: filterMode, onChange: (e) => setFilterMode(e.target.value) },
						h('option', { value: 'all' }, `全部用例 (${cases.length})`),
						pointIdsFilter.length ? h('option', { value: 'pilot' }, `本轮试跑结果 (${pilotMatchedCount}/${pointIdsFilter.length})`) : null,
						h('option', { value: 'gaps' }, `待补 UI 图 (${gapsCount})`),
						h('option', { value: 'issues' }, `待修正质量项 (${redIds.size})`)
					) : null,
					tab === 'cases' && l3Options.length > 0 ? h('select', { className: 'cts-select', style: { width: 155 }, value: l3Filter, onChange: (e) => setL3Filter(e.target.value) },
						h('option', { value: 'all' }, `全部三级模块 (${l3Options.length})`),
						l3Options.map((l3) => h('option', { key: l3, value: l3 }, l3))
					) : null,
					h('input', { className: 'cts-input', style: { width: 220 }, value: search, onChange: (e) => setSearch(e.target.value), placeholder: '搜索编号 / 标题 / 信号 / 预期…' })
				)
			),

			tab === 'outline' ? h('div', { className: 'cts-panel', style: { padding: 16 } },
				!outline ? h('div', null,
					h('div', { style: { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, marginBottom: 10, fontSize: 12, flexWrap: 'wrap' } },
						eligibleFeatures.length > 0 ? h('button', {
							type: 'button', className: 'cts-btn sm',
							onClick: () => setOutlineScopeOpen((v) => !v)
						}, `功能范围：${activeOutlineScope.length}/${eligibleFeatures.length}${outlineScopeOpen ? ' ▲' : ' ▼'}`) : null
					),
					renderOutlineScopePanel(),
					h(EmptyState, {
						title: '尚未生成测试大纲',
						detail: workbench?.basis?.frozen
							? `ECSM v${workbench.basis.frozen} 已冻结，共 ${eligibleFeatures.length} 个已批准合同功能点可纳入大纲。`
							: '请先在需求核对中冻结需求基线，再生成测试大纲。',
						primaryLabel: busy === 'outline' ? '生成中…' : '生成测试大纲',
						onPrimary: handleBuildOutline
					})
				) : h('div', null,
					h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 8, flexWrap: 'wrap' } },
						h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
							h('span', { className: `cts-badge ${outline.status === 'approved' ? 'pass' : 'accent'}` }, `状态：${outline.status === 'approved' ? '已批准' : '草稿'}`),
							h('span', { className: 'cts-badge font-mono tnum' }, `纳入功能 ${toArray(outline.scope).length || eligibleFeatures.length} · 场景 ${toArray(outline.items).length}`),
							(outlineView?.stale || outlineView?.branchesStale) ? h('span', { className: 'cts-badge warn' }, '基线已更新，建议刷新大纲') : null,
							outline.reviewer ? h('span', { className: 'cts-badge font-mono' }, `评审：${outline.reviewer}${outline.reviewed_at ? ` · ${String(outline.reviewed_at).slice(0, 10)}` : ''}`) : null
						),
						h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
							eligibleFeatures.length > 0 ? h('button', {
								type: 'button', className: 'cts-btn sm',
								onClick: () => setOutlineScopeOpen((v) => !v)
							}, `功能范围：${activeOutlineScope.length}/${eligibleFeatures.length}${outlineScopeOpen ? ' ▲' : ' ▼'}`) : null,
							h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit || busy === 'outline', onClick: handleBuildOutline }, '基于最新基线刷新大纲'),
							outline.status !== 'approved' ? h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === 'outline', onClick: handleApproveOutline }, '批准大纲并进入测试点') : null
						)
					),
					(outline.environment || outline.risk || toArray(outline.outside).length > 0) ? h('div', {
						style: { border: '1px solid var(--border-hair)', background: 'var(--bg-canvas)', padding: '8px 12px', marginBottom: 12, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }
					},
						outline.environment ? h('div', null, `测试环境：${outline.environment}`) : null,
						outline.risk ? h('div', null, `风险说明：${outline.risk}`) : null,
						toArray(outline.outside).length > 0 ? h('div', { style: { color: 'var(--ink-secondary)' } },
							`未纳入本轮范围 (${toArray(outline.outside).length})：${toArray(outline.outside).map((o) => o.name || o.id).join('、')}`
						) : null
					) : null,
					renderOutlineScopePanel(),
					h('div', { className: 'cts-table-wrap' },
						h('table', { className: 'cts-table' },
							h('thead', null, h('tr', null,
								h('th', { style: { width: 110 } }, '场景编号'),
								h('th', { style: { width: 180 } }, '所属功能'),
								h('th', null, '测试需求 · 条件 / 动作 / 预期'),
								h('th', { style: { width: 130 } }, '规则'),
								h('th', { style: { width: 120 } }, '覆盖对账')
							)),
							h('tbody', null,
								pagedActiveList.map((row, idx) => {
									const cov = outlineRowByScenario.get(row.scenario_id);
									const covLabel = ({ covered: '已覆盖', case_missing: '缺用例', case_incomplete: '判据未全', deferred: '已延期', missing: '未生成' }[cov?.state] || cov?.state || '—');
									const covTone = cov?.state === 'covered' ? 'pass' : cov?.state === 'deferred' ? 'accent' : (cov?.state ? 'warn' : '');
									return h('tr', { key: row.scenario_id || idx },
										h('td', { className: 'font-mono', style: { fontSize: 11.5 } },
											h('div', null, row.scenario_id || `S-${idx + 1}`),
											row.priority ? h('div', { style: { fontSize: 10, color: 'var(--ink-secondary)' } }, row.priority) : null
										),
										h('td', { style: { fontWeight: 500 } },
											h('div', null, outlineFeatureNames[row.feature_id] || row.feature_id || '—'),
											row.feature_id && outlineFeatureNames[row.feature_id] ? h('div', { className: 'font-mono', style: { fontSize: 10.5, color: 'var(--ink-secondary)' } }, row.feature_id) : null
										),
										h('td', null,
											h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 3 } },
												h('span', { style: { fontWeight: 500 } }, row.requirement || row.title || '—'),
												row.budget_exceeded ? h('span', { className: 'cts-badge warn' }, '超预算未纳入') : null,
												row.open_question ? h('span', { className: 'cts-badge fail' }, '待澄清') : null
											),
											h('div', { style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
												[row.condition && `前置：${row.condition}`, row.action && `动作：${row.action}`, row.expected && `预期：${row.expected}`].filter(Boolean).join(' ｜ ') || '—'
											),
											(row.rule_reason || row.verification || row.recovery) ? h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 2 } },
												[row.rule_reason, row.verification && `判定：${row.verification}`, row.recovery && `恢复：${row.recovery}`].filter(Boolean).join(' · ')
											) : null
										),
										h('td', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, toArray(row.rule_ids).join(', ') || '—'),
										h('td', null,
											cov ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
												h('span', { className: `cts-badge ${covTone}` }, covLabel),
												cov.assertions_required ? h('span', { className: 'font-mono tnum', style: { fontSize: 10.5, color: 'var(--ink-secondary)' } },
													`断言 ${cov.assertions_covered ?? 0}/${cov.assertions_required}`
												) : null
											) : '—'
										)
									);
								})
							)
						)
					),
					testTotalPages > 1 ? h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, marginTop: 10 } },
						h('span', { className: 'font-mono tnum', style: { color: 'var(--ink-secondary)' } },
							`第 ${testSafePage}/${testTotalPages} 页 · 共 ${filteredOutlineItems.length} 条`
						),
						h('div', { style: { display: 'flex', gap: 6 } },
							h('button', { type: 'button', className: 'cts-btn sm', disabled: testSafePage <= 1, onClick: () => setPage((p) => Math.max(1, p - 1)) }, '上一页'),
							h('button', { type: 'button', className: 'cts-btn sm', disabled: testSafePage >= testTotalPages, onClick: () => setPage((p) => Math.min(testTotalPages, p + 1)) }, '下一页')
						)
					) : null
				)
			) : null,

			tab === 'cases' && casesStale ? h('div', {
				className: 'cts-panel',
				style: { padding: '8px 14px', marginBottom: 12, borderColor: 'var(--state-warn)', background: 'var(--bg-canvas)', fontSize: 12, color: 'var(--ink-secondary)' }
			}, '提示：当前展示的测试用例来自旧版测试点，不计入新版测试点覆盖；重新试跑或后台排队生成时将自动归档旧用例并生成新版。') : null,

			tab === 'cases' && retryableFailures.length > 0 ? h('div', {
				className: 'cts-panel',
				style: { padding: '10px 14px', marginBottom: 14, borderColor: 'var(--state-warn)', background: 'var(--bg-canvas)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }
			},
				h('div', { style: { fontSize: 12, display: 'flex', flexDirection: 'column', gap: 2 } },
					h('strong', { style: { color: 'var(--state-warn)' } }, `有 ${retryableFailures.length} 条测试点生成用例失败`),
					h('span', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } },
						retryableFailures.slice(0, 3).map((f) => `${f.point_id}: ${f.error}`).join(' ｜ ') + (retryableFailures.length > 3 ? ` …等 ${retryableFailures.length} 条` : '')
					)
				),
				h('button', {
					type: 'button', className: 'cts-btn sm primary', disabled: !canEdit,
					onClick: () => handlePilotCases(retryableFailures.map((f) => f.point_id), '重试失败测试点')
				}, `↻ 仅重试失败项 (${retryableFailures.length})`)
			) : null,

			tab !== 'outline' ? (
				loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 180 } }))
					: (tab === 'points' ? !filteredPoints.length : !filteredCases.length) ? h(EmptyState, {
						title: tab === 'points' ? '暂无测试点' : '当前筛选下无测试用例',
						detail: tab === 'points' ? '确认测试大纲后，点击生成测试点。' : '可在「测试点」页勾选前 20 条试跑，或切换筛选条件。',
						primaryLabel: tab === 'points' ? '生成测试点' : '查看全部用例',
						onPrimary: tab === 'points'
							? handleGeneratePoints
							: () => { setFilterMode('all'); setSearch(''); }
					}) : h('div', { className: 'cts-split' },
						h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
							h('div', { className: 'cts-table-wrap' },
								h('table', { className: 'cts-table' },
									h('thead', null,
										h('tr', null,
											tab === 'points' ? h('th', { style: { width: 38 } }, '选') : null,
											h('th', { style: { width: 92 } }, '编号'),
											h('th', null, tab === 'points' ? '功能 · 条件 / 动作' : '标题 · 所属测试点'),
											h('th', { style: { width: 100 } }, '状态')
										)
									),
									h('tbody', null,
										pagedActiveList.map((item) => {
										const id = tab === 'points' ? item.point_id : item.case_id;
										const isSel = activeItem && (tab === 'points' ? activeItem.point_id : activeItem.case_id) === id;
										const hasGap = tab === 'cases' && Boolean(scopedGaps[id]);
										return h('tr', {
											key: id,
											className: isSel ? 'selected' : '',
											onClick: () => {
												setActiveItem(item);
												setEditingId('');
												setDeferOpen(false);
												setActiveAnchor(null);
												setImgCandidates([]);
												setCtrlHits([]);
											}
										},
											tab === 'points' ? h('td', { onClick: (e) => e.stopPropagation() },
												h('input', { type: 'checkbox', checked: selectedPointIds.includes(id), onChange: () => togglePointCheck(id) })
											) : null,
											h('td', { className: 'font-mono', style: { fontSize: 11.5 } },
												h('div', null, id),
												item.priority ? h('div', { style: { fontSize: 10, color: 'var(--ink-secondary)' } }, item.priority) : null
											),
											h('td', null,
												h('div', { style: { fontWeight: 500 } }, tab === 'points' ? (item.requirement || item.title || item.objective || '未命名') : (item.title || '未命名')),
												h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 2 } },
													tab === 'points'
														? [item.condition, item.action].filter(Boolean).join(' → ')
														: [
															[item.prd_l3, item.prd_l4].filter(Boolean).join(' › '),
															item.prd_clause ? `§${item.prd_clause}` : '',
															item.feature_id,
															item.point_id
														].filter(Boolean).join(' · ')
												)
											),
											h('td', null,
												tab === 'points'
													? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
														caseByPoint.has(id) ? h('span', { className: 'cts-badge pass' }, '已生成') : h('span', { className: 'cts-badge' }, '待生成'),
														item.review_status === 'approved' ? h('span', { className: 'cts-badge pass' }, '已批') : null
													)
													: h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
														h('span', { className: `cts-badge ${item.review_status === 'approved' ? 'pass' : redIds.has(id) ? 'fail' : 'warn'}` },
															item.review_status === 'approved' ? '已签收' : redIds.has(id) ? '阻断' : '待核'
														),
														hasGap ? h('span', { className: 'cts-badge warn' }, '缺 UI 图') : null
													)
											)
										);
									})
								)
							)
							),
							testTotalPages > 1 ? h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 } },
								h('span', { className: 'font-mono tnum', style: { color: 'var(--ink-secondary)' } },
									`第 ${testSafePage}/${testTotalPages} 页 · 共 ${activeList.length} 条`
								),
								h('div', { style: { display: 'flex', gap: 6 } },
									h('button', { type: 'button', className: 'cts-btn sm', disabled: testSafePage <= 1, onClick: () => setPage((p) => Math.max(1, p - 1)) }, '上一页'),
									h('button', { type: 'button', className: 'cts-btn sm', disabled: testSafePage >= testTotalPages, onClick: () => setPage((p) => Math.min(testTotalPages, p + 1)) }, '下一页')
								)
							) : null
						),

						h('div', { className: 'cts-inspector' },
							h('div', { className: 'cts-panel-head' },
								h('span', { className: 'cts-panel-title' },
									activeItem ? (tab === 'points' ? activeItem.point_id : activeItem.case_id) : '完整详情检视器'
								),
								activeItem && canEdit ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
									h('button', {
										type: 'button',
										className: 'cts-btn sm',
										onClick: (e) => {
											e.stopPropagation();
											if (editingId) {
												setEditingId('');
												setDraft({});
											} else {
												startEdit(activeItem);
											}
										}
									}, editingId ? '取消编辑' : '编辑'),
									h('button', { type: 'button', className: 'cts-btn sm', disabled: busy.startsWith('regen-'), onClick: () => handleRegenerate(tab, tab === 'points' ? activeItem.point_id : activeItem.case_id) }, '重写'),
									h('button', {
										type: 'button',
										className: 'cts-btn sm primary',
										disabled: busy === (tab === 'points' ? activeItem.point_id : activeItem.case_id) || (tab === 'points' && activeItem.review_status === 'approved' && Boolean(activeItem.reviewed_at)),
										onClick: () => handleDecision(tab, tab === 'points' ? activeItem.point_id : activeItem.case_id, 'approve')
									}, tab === 'cases' ? '评审并批准' : (activeItem.review_status === 'approved' && activeItem.reviewed_at ? '已批准' : '批准'))
								) : null
							),
							h('div', { className: 'cts-inspector-body' },
								!activeItem ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5 } },
									'点击左侧任意测试点或用例，在此查看全部结构化字段、逐项判据、触发/观察步骤锚点、原文溯源及 UI 配图。'
								) : editingId ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
									tab === 'points' ? (() => {
										const contractLocked = toArray(activeItem?.contract_refs).length > 0;
										return h(React.Fragment, null,
											contractLocked ? h('div', { style: { border: '1px solid var(--state-warn)', padding: '8px 10px', background: 'var(--bg-canvas)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
												h('span', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, '该测试点派生自已冻结需求合同，仅可改优先级与类型；场景/动作/预期请回上游合同修订。'),
												h('button', { type: 'button', className: 'cts-btn sm primary', onClick: () => openUpstreamContract(activeItem.contract_refs[0]) }, '前往需求合同修订 →')
											) : null,
											h('div', { style: { display: 'flex', gap: 8 } },
												h('div', { style: { flex: 1 } },
													h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '优先级'),
													h('select', { className: 'cts-select', value: draft.priority || 'P1', onChange: (e) => setDraft({ ...draft, priority: e.target.value }) },
														['P0', 'P1', 'P2', 'P3'].map((p) => h('option', { key: p, value: p }, p))
													)
												),
												h('div', { style: { flex: 1 } },
													h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '测试类型'),
													h('input', { className: 'cts-input', value: draft.type || '', onChange: (e) => setDraft({ ...draft, type: e.target.value }) })
												)
											),
											h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `功能${contractLocked ? '（合同锁定）' : ''}`),
											h('input', { className: 'cts-input', disabled: contractLocked, value: draft.requirement || '', onChange: (e) => setDraft({ ...draft, requirement: e.target.value }) }),
											h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `条件${contractLocked ? '（合同锁定）' : ''}`),
											h('textarea', { className: 'cts-textarea', disabled: contractLocked, value: draft.condition || '', onChange: (e) => setDraft({ ...draft, condition: e.target.value }) }),
											h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `动作${contractLocked ? '（合同锁定）' : ''}`),
											h('textarea', { className: 'cts-textarea', disabled: contractLocked, value: draft.action || '', onChange: (e) => setDraft({ ...draft, action: e.target.value }) }),
											h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `预期${contractLocked ? '（合同锁定）' : ''}`),
											h('textarea', { className: 'cts-textarea', disabled: contractLocked, value: draft.expected || '', onChange: (e) => setDraft({ ...draft, expected: e.target.value }) }),
											h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `状态转移引用 (transition_ref)${contractLocked ? '（合同锁定）' : ''}`),
											h('input', { className: 'cts-input font-mono', disabled: contractLocked, value: draft.transition_ref || '', onChange: (e) => setDraft({ ...draft, transition_ref: e.target.value }) }),
											h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `来源事实编号 (fact_refs，逗号分隔)${contractLocked ? '（合同锁定）' : ''}`),
											h('input', { className: 'cts-input font-mono', disabled: contractLocked, value: draft.fact_refs || '', onChange: (e) => setDraft({ ...draft, fact_refs: e.target.value }) })
										);
									})() : h(React.Fragment, null,
										h('div', { style: { display: 'flex', gap: 8 } },
											h('div', { style: { flex: 1 } },
												h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '标题'),
												h('input', { className: 'cts-input', value: draft.title || '', onChange: (e) => setDraft({ ...draft, title: e.target.value }) })
											),
											h('div', { style: { width: 96 } },
												h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '优先级'),
												h('select', { className: 'cts-select', value: draft.priority || 'P1', onChange: (e) => setDraft({ ...draft, priority: e.target.value }) },
													['P0', 'P1', 'P2', 'P3'].map((p) => h('option', { key: p, value: p }, p))
												)
											)
										),
										h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '前置条件'),
										h('textarea', { className: 'cts-textarea', value: draft.precondition || '', onChange: (e) => setDraft({ ...draft, precondition: e.target.value }) }),
										h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '准备细节 (prepare_detail)'),
										h('input', { className: 'cts-input', value: draft.prepare_detail || '', onChange: (e) => setDraft({ ...draft, prepare_detail: e.target.value }) }),
										h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '操作步骤（每行一条）'),
										h('textarea', { className: 'cts-textarea', value: draft.steps || '', onChange: (e) => setDraft({ ...draft, steps: e.target.value }) }),
										h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '预期结果（每行一条）'),
										h('textarea', { className: 'cts-textarea', value: draft.expected || '', onChange: (e) => setDraft({ ...draft, expected: e.target.value }) }),
										h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '待验证信号（逗号分隔）'),
										h('input', { className: 'cts-input', value: draft.signals || '', onChange: (e) => setDraft({ ...draft, signals: e.target.value }) }),
										h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '判定方式'),
										h('textarea', { className: 'cts-textarea', value: draft.verification || '', onChange: (e) => setDraft({ ...draft, verification: e.target.value }) }),
										h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '失败处理 (failure_policy)'),
										h('input', { className: 'cts-input', value: draft.failure_policy || '', onChange: (e) => setDraft({ ...draft, failure_policy: e.target.value }) }),
										h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '设计依据 (basis)'),
										h('input', { className: 'cts-input', value: draft.basis || '', onChange: (e) => setDraft({ ...draft, basis: e.target.value }) }),
										h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '恢复步骤（每行一条）'),
										h('textarea', { className: 'cts-textarea', value: draft.restore_steps || '', onChange: (e) => setDraft({ ...draft, restore_steps: e.target.value }) }),
										toArray(draft.expected_items).length ? h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 8 } },
											h('div', { style: { fontSize: 11.5, fontWeight: 600, color: 'var(--ink-secondary)' } }, `结构化逐项判据 (${toArray(draft.expected_items).length}) · 审批按此校验并同步文本`),
											toArray(draft.expected_items).map((entry, idx) => h('div', { key: entry.id || idx, style: { border: '1px solid var(--border-hair)', padding: 8, background: 'var(--bg-canvas)', display: 'flex', flexDirection: 'column', gap: 6 } },
												h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--accent)' } }, `${entry.id || `#${idx + 1}`}${entry.kind ? ` · ${entry.kind}` : ''}`),
												h('label', { style: { fontSize: 10.5, color: 'var(--ink-secondary)' } }, '对象 (object)'),
												h('input', {
													className: 'cts-input',
													value: entry.object || '',
													onChange: (e) => {
														const next = toArray(draft.expected_items).map((it, i) => i === idx ? { ...it, object: e.target.value } : it);
														setDraft({ ...draft, expected_items: next });
													}
												}),
												h('label', { style: { fontSize: 10.5, color: 'var(--ink-secondary)' } }, '预期目标 (target)'),
												h('input', {
													className: 'cts-input',
													value: entry.target || '',
													onChange: (e) => {
														const next = toArray(draft.expected_items).map((it, i) => i === idx ? { ...it, target: e.target.value } : it);
														setDraft({ ...draft, expected_items: next });
													}
												})
											))
										) : null
									),
									h('button', { type: 'button', className: 'cts-btn primary', disabled: busy === 'saveEdit', onClick: saveEdit }, '保存修改')
								) : tab === 'points' ? renderPointDetails(activeItem) : renderCaseDetails(activeItem)
							)
						)
					)
			) : null
		),

		tab === 'points' && selectedPointIds.length > 0 ? h('div', { className: 'cts-sticky-bar' },
			h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
				h('span', { className: 'cts-badge accent' }, `已选 ${selectedPointIds.length} 条测试点`),
				h('span', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, '建议先小批试跑验证质量，再全量后台排队')
			),
			h('div', { style: { display: 'flex', gap: 8 } },
				h('button', { type: 'button', className: 'cts-btn primary', disabled: !canEdit, onClick: () => handlePilotCases() }, `⚡ 试跑生成用例 (${selectedPointIds.length})`),
				h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'enqueue', onClick: () => handleEnqueueCases(true) }, '+ 后台排队跑'),
				h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setSelectedPointIds([]) }, '清空')
			)
		) : null,

		zoomImg ? h('div', {
			className: 'cts-modal-backdrop',
			onClick: () => setZoomImg(null)
		},
			h('div', { className: 'cts-modal', style: { width: 'min(900px, 92vw)', padding: 12 } },
				h('img', { src: zoomImg, alt: 'UI 放大预览', style: { width: '100%', maxHeight: '78vh', objectFit: 'contain' } })
			)
		) : null
	);
}
