import { apiCall } from '../api/rpc.js';
import { streamSse } from '../api/sse.js';

const WorkspaceContext = React.createContext(null);

export const PIPELINE_STEPS = [
	{ key: 'materials', num: '01', label: '资料与设计' },
	{ key: 'requirements', num: '02', label: '需求核对' },
	{ key: 'testing', num: '03', label: '测试与用例' },
	{ key: 'delivery', num: '04', label: '质量与交付' }
];

export function phaseToRoute(phase) {
	if (!phase || ['materials', 'evidence', 'module', 'center'].includes(phase)) return 'materials';
	if (['ecsm', 'model', 'upstream', 'facts', 'features', 'states', 'bindings', 'contracts', 'contract_review', 'freeze'].includes(phase)) return 'requirements';
	if (['design', 'outline', 'points', 'cases'].includes(phase)) return 'testing';
	if (phase === 'delivery') return 'delivery';
	return 'materials';
}

export function WorkspaceProvider({ children }) {
	const [projects, setProjects] = React.useState([]);
	const [projectId, setProjectId] = React.useState(() => localStorage.getItem('cts.nb.project') || '');
	const [moduleId, setModuleId] = React.useState(() => localStorage.getItem('cts.nb.module') || '');
	const [route, setRoute] = React.useState(() => localStorage.getItem('cts.nb.route') || 'projects');
	const [assetFromModule, setAssetFromModule] = React.useState(false);
	const [subTab, setSubTab] = React.useState('');
	const [workbench, setWorkbench] = React.useState(null);
	const [loadingWb, setLoadingWb] = React.useState(false);

	// 抽屉与全局弹窗
	const [drawer, setDrawer] = React.useState(null); // null | 'copilot' | 'jobs' | 'governance'
	const [evidenceModal, setEvidenceModal] = React.useState(null); // { id, data, loading, error }
	const [confirmModal, setConfirmModal] = React.useState(null);
	const [toasts, setToasts] = React.useState([]);

	// 全局筛选联动（如 20 条试跑完成后跳转到用例页自动过滤）
	const [pointIdsFilter, setPointIdsFilter] = React.useState([]);

	// 前台 SSE 生成态
	const [liveRun, setLiveRun] = React.useState(null);
	const runAbortRef = React.useRef(null);
	const wbSeqRef = React.useRef(0);
	const skillsSeqRef = React.useRef(0);

	// 后台 FIFO 队列
	const [jobs, setJobs] = React.useState([]);
	const [matchedSkillsCount, setMatchedSkillsCount] = React.useState(0);

	// 资源刷新版本号（工位监听各自按需刷新）
	const [revision, setRevision] = React.useState(0);

	const notify = React.useCallback((message, tone = 'info', duration = 4500) => {
		const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
		setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
		if (duration > 0) {
			setTimeout(() => {
				setToasts((prev) => prev.filter((t) => t.id !== id));
			}, duration);
		}
	}, []);

	const dismissToast = React.useCallback((id) => {
		setToasts((prev) => prev.filter((t) => t.id !== id));
	}, []);

	const currentProject = React.useMemo(
		() => projects.find((p) => p.id === projectId) || null,
		[projects, projectId]
	);

	const currentModule = React.useMemo(() => {
		if (!currentProject) return null;
		return (currentProject.modules || []).find((m) => m.id === moduleId) || currentProject.modules?.[0] || null;
	}, [currentProject, moduleId]);

	const isReadonly = Boolean(currentProject?.readonly);
	const isFrozen = workbench?.state === 'frozen';
	const canEdit = Boolean(currentProject && currentModule && !isReadonly && !isFrozen);
	const inModuleContext = Boolean(projectId) && route !== 'projects' && (route !== 'assets' || assetFromModule);

	const loadProjects = React.useCallback(async () => {
		try {
			const res = await apiCall('state', {});
			const list = Array.isArray(res?.projects) ? res.projects : [];
			setProjects(list);
			return list;
		} catch (e) {
			notify(e.message || '加载项目列表失败', 'fail');
			return [];
		}
	}, [notify]);

	const refreshWorkbench = React.useCallback(async (pid = projectId, mid = moduleId) => {
		const seq = ++wbSeqRef.current;
		if (!pid) {
			setWorkbench(null);
			return null;
		}
		setLoadingWb(true);
		try {
			const res = await apiCall('workbench.state', { project: pid, module: mid || undefined });
			if (seq !== wbSeqRef.current) return null;
			setWorkbench(res);
			return res;
		} catch (e) {
			if (seq === wbSeqRef.current) notify(e.message || '获取工作台状态失败', 'fail');
			return null;
		} finally {
			if (seq === wbSeqRef.current) setLoadingWb(false);
		}
	}, [projectId, moduleId, notify]);

	const refreshJobs = React.useCallback(async (pid = projectId) => {
		if (!pid) { setJobs([]); return []; }
		try {
			const res = await apiCall('jobs.status', { project: pid });
			const items = Array.isArray(res?.jobs) ? res.jobs : (Array.isArray(res?.items) ? res.items : []);
			setJobs(items);
			return items;
		} catch {
			return [];
		}
	}, [projectId]);

	const refreshMatchedSkills = React.useCallback(async (pid = projectId, mid = moduleId) => {
		const seq = ++skillsSeqRef.current;
		if (!pid) { setMatchedSkillsCount(0); return; }
		try {
			const res = await apiCall('domainSkills.previewMatch', { project: pid, module: mid || undefined });
			if (seq !== skillsSeqRef.current) return;
			setMatchedSkillsCount(Array.isArray(res?.matched) ? res.matched.length : 0);
		} catch {
			if (seq === skillsSeqRef.current) setMatchedSkillsCount(0);
		}
	}, [projectId, moduleId]);

	const bumpRevision = React.useCallback(() => {
		setRevision((r) => r + 1);
	}, []);

	// 初始化加载项目
	React.useEffect(() => {
		loadProjects().then((list) => {
			if (projectId && !list.some((p) => p.id === projectId)) {
				setProjectId('');
				setModuleId('');
				setRoute('projects');
			}
		});
	}, []);

	// 持久化当前选择与刷新状态
	React.useEffect(() => {
		if (projectId) localStorage.setItem('cts.nb.project', projectId);
		else localStorage.removeItem('cts.nb.project');
	}, [projectId]);

	React.useEffect(() => {
		if (moduleId) localStorage.setItem('cts.nb.module', moduleId);
		else localStorage.removeItem('cts.nb.module');
	}, [moduleId]);

	React.useEffect(() => {
		localStorage.setItem('cts.nb.route', route);
	}, [route]);

	React.useEffect(() => {
		if (!projectId) {
			wbSeqRef.current += 1;
			skillsSeqRef.current += 1;
			setWorkbench(null);
			setJobs([]);
			setMatchedSkillsCount(0);
			return;
		}
		setWorkbench(null);
		refreshWorkbench(projectId, moduleId);
		refreshJobs(projectId);
		refreshMatchedSkills(projectId, moduleId);
	}, [projectId, moduleId]);

	// 仅当存在活跃后台任务时启用 2.5s 轮询
	const hasActiveJobs = React.useMemo(
		() => jobs.some((j) => ['queued', 'running', 'pausing', 'cancelling'].includes(j.status)),
		[jobs]
	);

	React.useEffect(() => {
		if (!projectId || !hasActiveJobs) return;
		const timer = setInterval(() => {
			refreshJobs(projectId);
		}, 2500);
		return () => clearInterval(timer);
	}, [projectId, hasActiveJobs, refreshJobs]);

	const prevActiveJobsRef = React.useRef(false);
	React.useEffect(() => {
		if (prevActiveJobsRef.current && !hasActiveJobs && projectId) {
			refreshWorkbench(projectId, moduleId);
			bumpRevision();
		}
		prevActiveJobsRef.current = hasActiveJobs;
	}, [hasActiveJobs, projectId, moduleId, refreshWorkbench, bumpRevision]);

	const lastJobProducedRef = React.useRef('');
	React.useEffect(() => {
		const sig = jobs
			.filter((j) => ['running', 'pausing'].includes(j.status))
			.map((j) => `${j.job_id}:${j.progress?.produced ?? 0}`)
			.join('|');
		if (sig && lastJobProducedRef.current && sig !== lastJobProducedRef.current) {
			bumpRevision();
		}
		lastJobProducedRef.current = sig;
	}, [jobs, bumpRevision]);

	const selectScope = React.useCallback((nextPid, nextMid = '', nextRoute = '') => {
		const proj = projects.find((p) => p.id === nextPid);
		const resolvedMid = nextMid || proj?.modules?.[0]?.id || '';
		setProjectId(nextPid);
		setModuleId(resolvedMid);
		setPointIdsFilter([]);
		setAssetFromModule(false);
		if (nextRoute) setRoute(nextRoute);
		else if (route === 'projects' || route === 'assets') setRoute('materials');
	}, [projects, route]);

	const navigate = React.useCallback((nextRoute, nextSubTab = '', opts = {}) => {
		if (nextRoute === 'assets') setAssetFromModule(Boolean(opts?.fromModule));
		else if (nextRoute === 'projects') setAssetFromModule(false);
		setRoute(nextRoute);
		if (nextSubTab) setSubTab(nextSubTab);
	}, []);

	const openEvidence = React.useCallback(async (evidenceId) => {
		if (!projectId || !evidenceId) return;
		setEvidenceModal({ id: evidenceId, loading: true, data: null, error: '' });
		try {
			const res = await apiCall('evidence.read', { project: projectId, module: moduleId || undefined, id: evidenceId });
			setEvidenceModal({ id: evidenceId, loading: false, data: res, error: '' });
		} catch (e) {
			setEvidenceModal({ id: evidenceId, loading: false, data: null, error: e.message || '读取证据失败' });
		}
	}, [projectId, moduleId]);

	const startGenerate = React.useCallback(async (params = {}, opts = {}) => {
		if (!projectId) return null;
		if (runAbortRef.current && !runAbortRef.current.signal.aborted) {
			notify('当前已有生成任务正在运行，请等待完成或在右上角「任务」抽屉中暂停', 'warn');
			return null;
		}
		const ctrl = new AbortController();
		runAbortRef.current = ctrl;
		const label = opts.label || params.kind || '生成中';
		const baselineCount = Math.max(0, Number(opts.baselineCount || 0));
		setLiveRun({
			running: true,
			status: 'running',
			runId: '',
			kind: params.kind || '',
			label,
			batch: 0,
			total: 0,
			baselineCount,
			produced: baselineCount,
			addedCount: 0,
			selectedCount: Array.isArray(params.point_ids) ? params.point_ids.length : 0,
			completedIds: [],
			failedIds: [],
			failures: [],
			steerStatus: '',
			steerText: '',
			error: ''
		});
		let finalResult = null;
		let sawTerminal = false;
		let producedCount = 0;
		let endStatus = 'completed';
		let endCompletedIds = [];
		let endFailedIds = [];
		try {
			await streamSse('/cts/api/generate', {
				project: projectId,
				module: moduleId || undefined,
				...params
			}, (event, data) => {
				if (runAbortRef.current !== ctrl) return;
				if (event === 'run.start') {
					setLiveRun((prev) => prev ? { ...prev, runId: data.run_id || data.runId || '' } : prev);
				} else if (event === 'phase') {
					setLiveRun((prev) => prev ? {
						...prev,
						batch: data.step ?? prev.batch,
						total: data.total ?? prev.total,
						label: data.label || prev.label
					} : prev);
				} else if (event === 'artifact.updated') {
					const prevCount = producedCount;
					if (typeof data.count === 'number') producedCount = data.count;
					setLiveRun((prev) => prev ? {
						...prev,
						produced: typeof data.count === 'number' ? data.count : prev.produced,
						addedCount: typeof data.count === 'number' ? Math.max(0, data.count - (prev.baselineCount || 0)) : prev.addedCount
					} : prev);
					if (typeof data.count === 'number' && data.count > prevCount) {
						bumpRevision();
					}
				} else if (event === 'progress') {
					if (typeof data.produced === 'number') producedCount = data.produced;
					setLiveRun((prev) => prev ? {
						...prev,
						batch: data.batch ?? prev.batch,
						total: data.total ?? prev.total,
						produced: data.produced ?? prev.produced,
						label: data.message || prev.label
					} : prev);
				} else if (event === 'steer.applied') {
					setLiveRun((prev) => prev ? { ...prev, steerStatus: `第 ${data.batch || prev.batch || '?'} 批已生效` } : prev);
				} else if (event === 'done' || event === 'run.end') {
					sawTerminal = true;
					finalResult = data;
					if (typeof data?.count === 'number') {
						producedCount = data.count;
					}
					const completedIds = Array.isArray(data?.completed_ids) ? data.completed_ids : [];
					const failureMap = new Map();
					const failureKey = (entry) => entry?.variant_key || (entry?.variant_id ? `${entry.point_id}::${entry.variant_id}` : entry?.point_id);
					for (const f of (Array.isArray(data?.failed_variants) && data.failed_variants.length ? data.failed_variants : (Array.isArray(data?.failures) ? data.failures : []))) {
						const key = failureKey(f);
						if (f?.point_id && key && !failureMap.has(key)) {
							failureMap.set(key, { point_id: f.point_id, variant_id: f.variant_id || '', variant_key: key, kind: f.kind || 'failed', error: f.error || f.reason || f.code || '生成失败' });
						}
					}
					for (const d of (Array.isArray(data?.dropped_details) ? data.dropped_details : [])) {
						const key = failureKey(d);
						if (d?.point_id && key && !failureMap.has(key)) {
							failureMap.set(key, { point_id: d.point_id, variant_id: d.variant_id || '', variant_key: key, kind: 'rejected', error: d.reason || d.error || d.code || '被过滤' });
						}
					}
					const failedIds = Array.from(new Set([
						...(Array.isArray(data?.failed_ids) ? data.failed_ids : []),
						...[...failureMap.values()].map((entry) => entry.point_id)
					]));
					const failures = failureMap.size
						? [...failureMap.values()]
						: failedIds.map((pid) => ({ point_id: pid, variant_id: '', variant_key: pid, error: '生成失败' }));
					const pendingVariants = Array.isArray(data?.pending_variants) ? data.pending_variants : [];
					endCompletedIds = completedIds;
					endFailedIds = failedIds;
					endStatus = data?.stopped
						? 'stopped'
						: (failedIds.length > 0 && completedIds.length === 0 && producedCount === 0)
							? 'failed'
							: (failedIds.length > 0 || failures.length > 0 || pendingVariants.length > 0 || data?.partial || data?.gap_flag)
								? 'partial'
								: 'completed';
					setLiveRun((prev) => prev ? {
						...prev,
						produced: typeof data?.count === 'number' ? data.count : prev.produced,
						addedCount: completedIds.length || (typeof data?.count === 'number' ? Math.max(0, data.count - (prev.baselineCount || 0)) : prev.addedCount),
						status: endStatus,
						partial: data?.partial ?? endStatus === 'partial',
						gapFlag: Boolean(data?.gap_flag || failures.length || pendingVariants.length),
						pendingVariants,
						completedIds,
						failedIds,
						failures
					} : prev);
				} else if (event === 'error') {
					throw new Error(data.message || data.error || '生成失败');
				}
			}, ctrl.signal);
			if (runAbortRef.current !== ctrl) return null;
			if (!sawTerminal && producedCount === 0) {
				throw new Error('生成未返回任何有效结果，请检查前置条件或后端日志');
			}
			setLiveRun((prev) => prev ? { ...prev, running: false, status: endStatus } : null);
			await refreshWorkbench(projectId, moduleId);
			bumpRevision();
			if (opts.onDone) opts.onDone(finalResult);
			if (endStatus === 'partial') {
				notify(`${label}部分完成：成功 ${endCompletedIds.length || producedCount} 条，失败 ${endFailedIds.length} 条`, 'warn', 6000);
			} else if (endStatus === 'failed') {
				notify(`${label}失败：共 ${endFailedIds.length} 条未生成`, 'fail', 6000);
			} else if (endStatus === 'stopped') {
				notify(`${label}已安全暂停`, 'warn');
			} else {
				notify(`${label}完成`, 'pass');
			}
			return finalResult;
		} catch (e) {
			if (runAbortRef.current !== ctrl) return null;
			if (ctrl.signal.aborted) {
				setLiveRun((prev) => prev ? { ...prev, running: false, error: '已中止' } : null);
				return null;
			}
			setLiveRun((prev) => prev ? { ...prev, running: false, error: e.message } : null);
			notify(e.message || '生成失败', 'fail');
			return null;
		} finally {
			if (runAbortRef.current === ctrl) runAbortRef.current = null;
		}
	}, [projectId, moduleId, refreshWorkbench, bumpRevision, notify]);

	const steerLiveRun = React.useCallback(async (note) => {
		if (!liveRun?.runId) return;
		const clean = String(note || '').trim();
		if (!clean) return;
		await apiCall('generate.steer', { run_id: liveRun.runId, note: clean });
		setLiveRun((prev) => prev ? { ...prev, steerStatus: '下一批生效', steerText: clean } : prev);
		notify('纠偏指令已下发，将在下一批生效', 'pass');
	}, [liveRun, notify]);

	const pauseLiveRun = React.useCallback(async () => {
		if (!liveRun?.runId) return;
		await apiCall('generate.pause', { run_id: liveRun.runId });
		notify('已请求安全暂停，当前批完成后停止', 'warn');
	}, [liveRun, notify]);

	const value = {
		projects, projectId, moduleId, currentProject, currentModule,
		route, subTab, setSubTab, navigate, selectScope, assetFromModule, setAssetFromModule, inModuleContext,
		workbench, loadingWb, refreshWorkbench,
		isReadonly, isFrozen, canEdit,
		drawer, setDrawer,
		evidenceModal, setEvidenceModal, openEvidence,
		confirmModal, setConfirmModal,
		toasts, notify, dismissToast,
		pointIdsFilter, setPointIdsFilter,
		liveRun, setLiveRun, startGenerate, steerLiveRun, pauseLiveRun,
		jobs, hasActiveJobs, refreshJobs,
		matchedSkillsCount, refreshMatchedSkills,
		revision, bumpRevision,
		loadProjects
	};

	return h(WorkspaceContext.Provider, { value }, children);
}

export function useWorkspace() {
	return React.useContext(WorkspaceContext);
}
