import { apiCall } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { SideDrawer } from '../components/ui.js';

const JOB_ACTION_MSG = {
	'jobs.pause': '已发送安全暂停请求',
	'jobs.cancel': '已取消后台任务',
	'jobs.resume': '已触发从断点续跑',
	'jobs.retryFailed': '已提交续跑未完成/失败项',
	'jobs.steer': '纠偏指令已下发'
};

export function JobsDrawer() {
	const {
		projectId, drawer, setDrawer, liveRun, steerLiveRun, pauseLiveRun,
		startGenerate, jobs, refreshJobs, refreshWorkbench, bumpRevision, notify,
		canEdit, isFrozen, isReadonly
	} = useWorkspace();

	const open = drawer === 'jobs';
	const [steerDraft, setSteerDraft] = React.useState('');
	const [jobSteerMap, setJobSteerMap] = React.useState({});
	const [busy, setBusy] = React.useState('');
	const resumeBlockReason = isReadonly
		? '当前项目为只读，无法续跑任务'
		: isFrozen
			? '当前交付包已冻结，如需续跑请先派生新草稿版本'
			: !canEdit
				? '当前上下文不可编辑，暂不可续跑'
				: '';

	React.useEffect(() => {
		if (open && projectId) refreshJobs(projectId);
	}, [open, projectId, refreshJobs]);

	const handleSteerLive = async () => {
		if (!steerDraft.trim()) return;
		setBusy('steerLive');
		try {
			await steerLiveRun(steerDraft);
			setSteerDraft('');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleJobAction = async (jobId, action, extra = {}) => {
		setBusy(`${action}-${jobId}`);
		try {
			await apiCall(action, { project: projectId, job_id: jobId, ...extra });
			await refreshJobs(projectId);
			await refreshWorkbench();
			bumpRevision();
			notify(JOB_ACTION_MSG[action] || '任务操作已执行', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	return h(SideDrawer, {
		open,
		title: '后台任务与实时纠偏',
		subtitle: '前台 SSE 实时流 · 单项目 FIFO 持久化队列',
		onClose: () => setDrawer(null)
	},
		h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
			// 前台实时生成监控
			liveRun ? (() => {
				const st = liveRun.running ? 'running' : liveRun.error ? 'error' : (liveRun.status || 'completed');
				const badgeCls = st === 'running' ? 'accent' : (st === 'partial' || st === 'stopped') ? 'warn' : (st === 'failed' || st === 'error') ? 'fail' : 'pass';
				const badgeLabel = st === 'running' ? '运行中' : st === 'partial' ? '部分完成' : st === 'stopped' ? '已暂停' : st === 'failed' ? '失败' : st === 'error' ? '已中断' : '已完成';
				const failedIds = liveRun.failedIds || [];
				const failures = liveRun.failures || [];
				return h('div', { className: 'cts-panel', style: { padding: 14 } },
					h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
						h('span', { style: { fontWeight: 600 } }, liveRun.label),
						h('span', { className: `cts-badge ${badgeCls}` }, badgeLabel)
					),
					h('div', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)', marginBottom: 10 } },
						`批次 ${liveRun.batch}${liveRun.total ? `/${liveRun.total}` : ''}` +
						(liveRun.selectedCount
							? ` · 模块总数 ${liveRun.produced} · 选中 ${liveRun.selectedCount} · 本次新增 ${liveRun.addedCount ?? liveRun.completedIds?.length ?? 0}${failedIds.length ? ` · 失败 ${failedIds.length}` : ''}`
							: ` · 已产出 ${liveRun.produced} 条${failedIds.length ? ` · 失败 ${failedIds.length}` : ''}`)
					),
					liveRun.error ? h('div', { className: 'cts-badge fail', style: { whiteSpace: 'normal', marginBottom: 10, padding: '6px 8px' } },
						`中断原因：${liveRun.error}`
					) : null,
					!liveRun.running && failedIds.length > 0 ? h('div', { style: { marginBottom: 10, padding: '8px 10px', border: '1px solid var(--border-hair)', background: 'var(--bg-canvas)', display: 'flex', flexDirection: 'column', gap: 6 } },
						h('div', { style: { fontSize: 11.5, fontWeight: 600, color: 'var(--state-fail)' } }, `失败明细 (${failedIds.length})`),
						failures.slice(0, 5).map((f) => h('div', { key: f.point_id, className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)', wordBreak: 'break-word' } },
							`${f.point_id}: ${f.error}`
						)),
						failures.length > 5 ? h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `…其余 ${failures.length - 5} 条`) : null,
						liveRun.kind === 'cases' ? h('button', {
							type: 'button',
							className: 'cts-btn sm primary',
							disabled: !canEdit,
							title: resumeBlockReason || undefined,
							onClick: () => startGenerate({ kind: 'cases', draft: false, point_ids: failedIds, auto_approve_selected: true }, { label: `仅重试失败项 (${failedIds.length} 条)` })
						}, `↻ 仅重试失败项 (${failedIds.length})`) : null
					) : null,
					liveRun.steerStatus ? h('div', { className: 'cts-badge pass', style: { marginBottom: 10 } }, `纠偏状态：${liveRun.steerStatus}`) : null,
					liveRun.running ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
						h('div', { style: { display: 'flex', gap: 6 } },
							h('input', {
								className: 'cts-input',
								value: steerDraft,
								onChange: (e) => setSteerDraft(e.target.value),
								placeholder: '中途插话纠偏（下一批立即生效）…'
							}),
							h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !steerDraft.trim() || busy === 'steerLive', onClick: handleSteerLive }, '发送纠偏')
						),
						h('button', { type: 'button', className: 'cts-btn sm danger', onClick: pauseLiveRun }, '⏸ 安全暂停本批')
					) : null
				);
			})() : null,

			// 后台 FIFO 队列
			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
				h('span', { className: 'cts-panel-title' }, `后台队列 (${jobs.length})`),
				h('button', { type: 'button', className: 'cts-btn sm', onClick: () => refreshJobs(projectId) }, '刷新')
			),
			!jobs.length ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5 } }, '当前项目暂无后台排队任务。')
				: (() => {
					const hasRunningJob = jobs.some((j) => ['running', 'pausing', 'cancelling'].includes(j.status));
					return jobs.slice().reverse().map((job) => {
						const prog = job.progress;
						const failedCount = prog?.failedCount ?? job.result?.failed_ids?.length ?? 0;
						const stoppedReason = job.error || job.result?.stopped || '';
						const pendingCount = Number(job.result?.missing || job.result?.pending_ids?.length || 0);
						const interrupted = job.status === 'completed' && Boolean(stoppedReason);
						const partialCompleted = job.status === 'completed' && !interrupted && (failedCount > 0 || pendingCount > 0);
						const badgeTone = interrupted || partialCompleted
							? 'warn'
							: (job.status === 'completed' ? 'pass' : job.status === 'failed' ? 'fail' : job.status === 'running' ? 'accent' : job.status === 'cancelled' ? '' : 'warn');
						const badgeText = job.status === 'running'
							? (job.resume_pending ? '续跑中' : '运行中')
							: job.status === 'queued'
								? (job.resume_pending ? '排队续跑' : '排队中')
								: job.status === 'pausing'
									? '暂停中…'
									: job.status === 'cancelling'
										? '取消中…'
										: job.status === 'paused'
											? '已暂停'
											: job.status === 'cancelled'
												? '已取消'
												: job.status === 'failed'
													? '失败'
													: job.status === 'completed'
														? (interrupted ? '已中断' : partialCompleted ? '部分完成' : '已完成')
														: job.status;
						const statusHint = job.status === 'queued'
							? (job.resume_pending
								? '已从断点/重启恢复并入队，等待执行'
								: (hasRunningJob ? '排队中，等待前序任务完成后自动执行' : '排队待调度，如未自动启动可点击触发续跑'))
							: job.status === 'pausing'
								? '正在等待当前批次安全落盘后暂停…'
								: job.status === 'cancelling'
									? '正在终止当前批次…'
									: '';
						// 后端 resumeJob 支持 paused/failed/queued 并会带 _resume_job 保留已落盘批次；completed 且有缺口/中断时走 jobs.retryFailed
						const canResume = ['paused', 'failed'].includes(job.status) || (job.status === 'queued' && !hasRunningJob);
						const canRetryCompleted = job.status === 'completed' && (Boolean(stoppedReason) || pendingCount > 0 || failedCount > 0);
						const jobBusy = busy.endsWith(`-${job.job_id}`);
						const actionBusy = (act) => busy === `${act}-${job.job_id}`;
						return h('div', { key: job.job_id, className: 'cts-panel', style: { padding: 12, display: 'flex', flexDirection: 'column', gap: 8 } },
							h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
								h('span', { className: 'font-mono', style: { fontSize: 12, fontWeight: 600 } }, `${job.job_id} · ${job.kind}`),
								h('span', { className: `cts-badge ${badgeTone}` }, badgeText)
							),
							prog ? h('div', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
								`${prog.label || ''} · 批次 ${prog.batchDone || 0}/${prog.batchTotal || '?'} · 产出 ${prog.produced || 0}${failedCount ? ` · 失败 ${failedCount}` : ''}${pendingCount ? ` · 剩余 ${pendingCount}` : ''}`
							) : null,
							statusHint ? h('div', { style: { fontSize: 11.5, color: 'var(--ink-secondary)' } }, statusHint) : null,
							stoppedReason ? h('div', { style: { fontSize: 12, color: 'var(--state-fail)' } }, `中断原因：${stoppedReason}`) : null,
							h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
								['running', 'pausing'].includes(job.status) ? h('button', {
									type: 'button',
									className: 'cts-btn sm',
									disabled: jobBusy || job.status === 'pausing',
									onClick: () => handleJobAction(job.job_id, 'jobs.pause')
								}, (actionBusy('jobs.pause') || job.status === 'pausing') ? '暂停中…' : '暂停') : null,
								['queued', 'running', 'paused', 'pausing', 'cancelling'].includes(job.status) ? h('button', {
									type: 'button',
									className: 'cts-btn sm danger',
									disabled: jobBusy || job.status === 'cancelling',
									onClick: () => handleJobAction(job.job_id, 'jobs.cancel')
								}, (actionBusy('jobs.cancel') || job.status === 'cancelling') ? '取消中…' : '取消') : null,
								canResume ? h('button', {
									type: 'button',
									className: 'cts-btn sm primary',
									disabled: jobBusy || !canEdit,
									title: resumeBlockReason || undefined,
									onClick: () => handleJobAction(job.job_id, 'jobs.resume')
								}, actionBusy('jobs.resume') ? '续跑中…' : (job.status === 'queued' ? '▶ 触发续跑' : '▶ 从断点续跑')) : null,
								canRetryCompleted ? h('button', {
									type: 'button',
									className: 'cts-btn sm primary',
									disabled: jobBusy || !canEdit,
									title: resumeBlockReason || undefined,
									onClick: () => handleJobAction(job.job_id, 'jobs.retryFailed')
								}, actionBusy('jobs.retryFailed') ? '提交中…' : '↻ 续跑未完成/失败项') : null
							),
							job.status === 'running' ? h('div', { style: { display: 'flex', gap: 6 } },
								h('input', {
									className: 'cts-input',
									disabled: jobBusy,
									value: jobSteerMap[job.job_id] || '',
									onChange: (e) => setJobSteerMap((prev) => ({ ...prev, [job.job_id]: e.target.value })),
									placeholder: '向该后台任务发送纠偏指令…'
								}),
								h('button', {
									type: 'button',
									className: 'cts-btn sm',
									disabled: jobBusy || !(jobSteerMap[job.job_id] || '').trim(),
									onClick: async () => {
										const note = (jobSteerMap[job.job_id] || '').trim();
										if (!note) return;
										await handleJobAction(job.job_id, 'jobs.steer', { note });
										setJobSteerMap((prev) => ({ ...prev, [job.job_id]: '' }));
									}
								}, actionBusy('jobs.steer') ? '发送中…' : '纠偏')
							) : null
						);
					});
				})()
		)
	);
}
