import { useWorkspace, PIPELINE_STEPS, phaseToRoute } from '../store/workspace.js';

export function TopBar() {
	const {
		projects, projectId, moduleId, currentProject,
		route, navigate, selectScope, workbench, inModuleContext,
		isReadonly, isFrozen, drawer, setDrawer,
		liveRun, jobs
	} = useWorkspace();

	const activePhaseRoute = workbench?.phase ? phaseToRoute(workbench.phase) : '';
	const blockers = workbench?.blockers || [];
	const runningJobs = jobs.filter((j) => ['running', 'pausing', 'cancelling'].includes(j.status)).length;
	const queuedJobs = jobs.filter((j) => j.status === 'queued').length;

	const activeJob = !liveRun?.running
		? (jobs.find((j) => ['running', 'pausing', 'cancelling'].includes(j.status))
			|| jobs.find((j) => j.status === 'queued')
			|| null)
		: null;
	const bannerRun = liveRun?.running ? {
		label: liveRun.label || '生成中…',
		statText: `批次 ${liveRun.batch}${liveRun.total ? `/${liveRun.total}` : ''}`
			+ (liveRun.selectedCount ? ` · 新增 ${liveRun.addedCount ?? 0}` : ` · 已产出 ${liveRun.produced ?? 0} 条`),
		hasTotal: liveRun.total > 0,
		pct: liveRun.total > 0 ? Math.min(100, Math.round((liveRun.batch / liveRun.total) * 100)) : 35
	} : activeJob ? (() => {
		const prog = activeJob.progress || {};
		const batch = Number(prog.batchDone || 0);
		const total = Number(prog.batchTotal || 0);
		const queued = activeJob.status === 'queued';
		const pausing = activeJob.status === 'pausing';
		const cancelling = activeJob.status === 'cancelling';
		return {
			label: pausing
				? '正在安全暂停当前批次…'
				: cancelling
					? '正在取消后台任务…'
					: (prog.label || (queued
						? (activeJob.resume_pending ? '后台任务恢复排队中…' : '后台队列等待执行…')
						: (activeJob.resume_pending ? `后台任务从断点续跑中 (${activeJob.kind || '用例'})` : `后台生成 ${activeJob.kind || '用例'}`))),
			statText: pausing
				? `批次 ${batch}${total ? `/${total}` : ''} · 等待当前批落盘`
				: cancelling
					? `批次 ${batch}${total ? `/${total}` : ''} · 正在终止`
					: queued
						? (activeJob.resume_pending ? '重启/断点续跑排队中' : '排队中（刷新页面不中断）')
						: `批次 ${batch}${total ? `/${total}` : ''} · 已产出 ${prog.produced ?? 0} 条`,
			hasTotal: total > 0,
			pct: total > 0 ? Math.min(100, Math.round((batch / total) * 100)) : (queued ? 12 : 25)
		};
	})() : null;

	const hasStaleInStep = (stepKey) => {
		if (stepKey === 'testing') {
			return blockers.some((b) => ['OUTLINE_STALE', 'POINTS_STALE', 'CASES_STALE', 'CASE_GENERATION_FAILED'].includes(b.code));
		}
		if (stepKey === 'materials') {
			return blockers.some((b) => ['MATERIAL_SOURCE_MISSING', 'SOURCE_PARSE_FAILED'].includes(b.code));
		}
		if (stepKey === 'requirements') {
			return blockers.some((b) => ['CONTRACT_UNAPPROVED'].includes(b.code));
		}
		return false;
	};

	const modules = currentProject?.modules || [];

	return h('header', { className: 'cts-topbar' },
		h('div', { className: 'cts-topbar-inner' },
			// 左侧：品牌 + 项目/模块选择器
			h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' } },
				h('div', {
					className: 'cts-brand',
					onClick: () => navigate('projects'),
					title: '回到工作台总览'
				},
					h('div', { className: 'cts-brand-mark' }, h('div', { className: 'cts-brand-mark-inner' })),
					h('span', { className: 'cts-brand-title' }, 'CTS 工作台')
				),
				route === 'assets' ? h('button', {
					type: 'button',
					className: 'cts-btn sm',
					onClick: () => navigate('projects')
				}, '← 返回主页') : null,
				inModuleContext ? h('div', { className: 'cts-scope-group' },
					h('select', {
						className: 'cts-scope-select',
						value: projectId,
						onChange: (e) => {
							const nextPid = e.target.value;
							if (!nextPid) navigate('projects');
							else selectScope(nextPid);
						},
						'aria-label': '选择项目'
					},
						h('option', { value: '' }, '全部项目总览'),
						projects.map((p) => h('option', { key: p.id, value: p.id }, `${p.name}${p.readonly ? ' (只读)' : ''}`))
					),
					projectId ? h('select', {
						className: 'cts-scope-select',
						value: moduleId,
						onChange: (e) => selectScope(projectId, e.target.value, route === 'projects' ? 'materials' : route),
						'aria-label': '选择模块'
					},
						modules.map((m) => h('option', { key: m.id, value: m.id }, m.name || m.id))
					) : null
				) : null,
				inModuleContext && isReadonly ? h('span', { className: 'cts-badge warn' }, '只读基准') : null,
				inModuleContext && isFrozen ? h('span', { className: 'cts-badge pass' }, '已冻结交付') : null
			),

			// 中间：4 步线性工位导航（仅模块上下文中出现）
			inModuleContext ? h('nav', { className: 'cts-steps', 'aria-label': '测试流水线' },
				PIPELINE_STEPS.map((step) => {
					const active = route === step.key;
					const stale = hasStaleInStep(step.key);
					const isCurrentTarget = activePhaseRoute === step.key;
					return h('button', {
						key: step.key,
						type: 'button',
						className: `cts-step-btn${active ? ' active' : ''}`,
						onClick: () => navigate(step.key)
					},
						h('span', null, step.label),
						stale ? h('span', { className: 'cts-dot-indicator warn', title: '存在过期或阻断项' })
							: isCurrentTarget && !active ? h('span', { className: 'cts-dot-indicator accent', title: '当前推荐工位' }) : null
					);
				})
			) : null,

			// 右侧：按需抽屉开关与全局资产库
			h('div', { className: 'cts-top-actions' },
				h('button', {
					type: 'button',
					className: `cts-btn sm${route === 'assets' ? ' primary' : ''}`,
					onClick: () => navigate('assets', '', { fromModule: false })
				}, '资产库'),
				inModuleContext ? h('button', {
					type: 'button',
					className: `cts-btn sm joined${drawer === 'jobs' ? ' primary' : ''}`,
					onClick: () => setDrawer(drawer === 'jobs' ? null : 'jobs')
				},
					(liveRun?.running || runningJobs > 0 || queuedJobs > 0)
						? `任务 ${liveRun?.running ? '运行中' : `${runningJobs}运行/${queuedJobs}排队`}`
						: '后台任务'
				) : null,
				h('button', {
					type: 'button',
					className: `cts-btn sm joined${drawer === 'governance' ? ' primary' : ''}`,
					onClick: () => setDrawer(drawer === 'governance' ? null : 'governance')
				}, '日志 · 设置')
			)
		),
		bannerRun ? h('div', { className: 'cts-run-banner', role: 'status', 'aria-live': 'polite' },
			h('div', { className: 'cts-run-banner-inner' },
				h('div', { className: 'cts-run-meta' },
					h('span', { className: 'cts-run-dot', 'aria-hidden': 'true' }),
					h('strong', { className: 'cts-run-label' }, bannerRun.label),
					h('span', { className: 'font-mono tnum cts-run-stat' }, bannerRun.statText)
				),
				h('div', { className: 'cts-run-bar-wrap' },
					h('div', { className: 'cts-run-track' },
						h('div', { className: 'cts-run-fill', style: { width: `${bannerRun.pct}%` } })
					),
					h('span', { className: 'font-mono tnum cts-run-pct' }, bannerRun.hasTotal ? `${bannerRun.pct}%` : '处理中…')
				),
				h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setDrawer('jobs') }, '查看 / 纠偏')
			)
		) : null
	);
}

export function KpiStrip({ items = [] }) {
	return h('section', { className: 'cts-kpi-band' },
		h('div', { className: 'cts-kpi-grid' },
			items.map((item, idx) => h('div', { key: idx, className: 'cts-kpi-cell' },
				h('div', { className: 'cts-kpi-label' }, item.label),
				h('div', { className: 'cts-kpi-row' },
					h('span', { className: 'cts-kpi-val' }, item.value ?? '—'),
					item.delta ? h('span', { className: `cts-kpi-delta ${item.tone || 'muted'}`, title: typeof item.delta === 'string' ? item.delta : undefined }, item.delta) : null
				)
			))
		)
	);
}

export function BlockerBanner() {
	const { workbench, route, navigate, setSubTab } = useWorkspace();
	const blockers = workbench?.blockers || [];
	const next = workbench?.next_action;
	if (!workbench || (!blockers.length && !next)) return null;

	const first = blockers[0];
	const tone = first && /FAIL|MISSING|BLOCKED/.test(first.code) ? 'fail' : blockers.length ? '' : 'accent';
	const nextTarget = next?.target || first?.target || {};
	const nextRoute = phaseToRoute(nextTarget.view || nextTarget.tab || workbench.phase);

	return h('div', { className: `cts-blocker ${tone}` },
		h('div', { className: 'cts-blocker-inner' },
			h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexWrap: 'wrap' } },
				h('span', { className: `cts-badge ${tone === 'fail' ? 'fail' : blockers.length ? 'warn' : 'accent'}` },
					blockers.length ? `阻断 ${blockers.length}` : '下一步'
				),
				h('span', { style: { fontSize: 12.5, fontWeight: 500 } },
					first ? first.reason : (next?.label || '就绪')
				),
				blockers.length > 1 ? h('span', { className: 'font-mono tnum', style: { fontSize: 11, color: 'var(--ink-secondary)' } },
					`另有 ${blockers.length - 1} 项待处理`
				) : null
			),
			next ? h('button', {
				type: 'button',
				className: 'cts-btn sm primary',
				onClick: () => {
					const dest = nextRoute || 'materials';
					const tab = nextTarget.tab || '';
					if (dest === route && dest === 'delivery') {
						document.getElementById('cts-delivery-packages')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
						return;
					}
					navigate(dest, tab);
					if (tab) setSubTab(tab);
				}
			}, first && next.label === first.reason ? '前往处理 →' : next.label) : null
		)
	);
}

export function FunnelStrip({ stages = [] }) {
	const max = Math.max(1, ...stages.map((s) => Number(s.count) || 0));
	const opacities = [0.92, 0.74, 0.56, 0.38, 0.24];
	return h('div', { style: { overflowX: 'auto' } },
		h('div', { className: 'cts-funnel-grid' },
			stages.map((s, idx) => {
				const count = Number(s.count) || 0;
				const pct = Math.round((count / max) * 100);
				const prev = idx > 0 ? (Number(stages[idx - 1].count) || 0) : 0;
				const conv = idx > 0 && prev > 0 ? ((count / prev) * 100).toFixed(1) : null;
				return h('div', { key: s.name || idx, className: 'cts-funnel-col' },
					h('div', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, s.name),
					h('div', { className: 'font-mono tnum', style: { marginTop: 10, fontSize: 22, fontWeight: 500, textAlign: 'right', lineHeight: 1 } },
						count.toLocaleString('en-US')
					),
					h('div', {
						className: 'font-mono tnum',
						style: { marginTop: 4, fontSize: 11, textAlign: 'right', color: conv !== null ? 'var(--accent)' : 'var(--ink-secondary)' }
					}, conv !== null ? `${conv}%` : '— 基线'),
					h('div', { className: 'cts-funnel-bar-box' },
						h('div', {
							className: 'cts-funnel-bar',
							style: { height: `${pct}%`, background: `rgba(45, 91, 255, ${opacities[idx] ?? 0.3})` }
						})
					)
				);
			})
		)
	);
}

export function SideDrawer({ open, title, subtitle, onClose, children }) {
	if (!open) return null;
	return h('div', {
		className: 'cts-drawer-backdrop',
		onClick: (e) => { if (e.target === e.currentTarget) onClose(); }
	},
		h('aside', { className: 'cts-drawer', role: 'dialog', 'aria-label': title },
			h('div', { className: 'cts-drawer-head' },
				h('div', null,
					h('div', { className: 'font-display', style: { fontWeight: 600, fontSize: 15 } }, title),
					subtitle ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 2 } }, subtitle) : null
				),
				h('button', { type: 'button', className: 'cts-btn sm', onClick: onClose }, '关闭')
			),
			h('div', { className: 'cts-drawer-body' }, children)
		)
	);
}

export function EvidenceModal() {
	const { evidenceModal, setEvidenceModal } = useWorkspace();
	if (!evidenceModal) return null;
	const { id, loading, data, error } = evidenceModal;
	const item = data?.item || data;

	return h('div', {
		className: 'cts-modal-backdrop',
		onClick: (e) => { if (e.target === e.currentTarget) setEvidenceModal(null); }
	},
		h('div', { className: 'cts-modal', role: 'dialog', 'aria-label': `证据原文 ${id}` },
			h('div', { className: 'cts-panel-head' },
				h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
					h('span', { className: 'cts-badge accent' }, id),
					item?.source ? h('span', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `${item.source} · ${item.location || ''}`) : null
				),
				h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setEvidenceModal(null) }, '关闭')
			),
			h('div', { style: { padding: 16, overflowY: 'auto', flex: '1 1 auto' } },
				loading ? h('div', { className: 'cts-skeleton', style: { height: 64 } })
					: error ? h('div', { className: 'cts-badge fail' }, error)
						: h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'var(--font-body)', fontSize: 13, lineHeight: 1.6 } },
							item?.text || JSON.stringify(item, null, 2)
						)
			)
		)
	);
}

export function ConfirmModal() {
	const { confirmModal, setConfirmModal } = useWorkspace();
	if (!confirmModal) return null;
	return h('div', {
		className: 'cts-modal-backdrop',
		onClick: (e) => { if (e.target === e.currentTarget) setConfirmModal(null); }
	},
		h('div', { className: 'cts-modal', role: 'dialog' },
			h('div', { className: 'cts-panel-head' },
				h('span', { className: 'cts-panel-title' }, confirmModal.title || '确认操作'),
				h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setConfirmModal(null), title: '关闭' }, '✕')
			),
			h('div', { style: { padding: 16, fontSize: 13 } }, confirmModal.message),
			h('div', { style: { padding: '12px 16px', borderTop: '1px solid var(--border-hair)', display: 'flex', justifyContent: 'flex-end', gap: 8 } },
				h('button', { type: 'button', className: 'cts-btn', onClick: () => setConfirmModal(null) }, '取消'),
				h('button', {
					type: 'button',
					className: `cts-btn ${confirmModal.danger ? 'danger' : 'primary'}`,
					onClick: async () => {
						const fn = confirmModal.onConfirm;
						setConfirmModal(null);
						if (fn) await fn();
					}
				}, confirmModal.confirmLabel || '确认')
			)
		)
	);
}

export function ToastHost() {
	const { toasts, dismissToast } = useWorkspace();
	if (!toasts.length) return null;
	return h('div', { className: 'cts-toast-host', 'aria-live': 'polite' },
		toasts.map((t) => h('div', { key: t.id, className: `cts-toast ${t.tone || 'info'}` },
			h('span', null, t.message),
			h('button', {
				type: 'button',
				className: 'cts-btn sm',
				style: { border: 0, padding: '2px 6px' },
				onClick: () => dismissToast(t.id)
			}, '×')
		))
	);
}

export function EmptyState({ title, detail, primaryLabel, onPrimary, secondaryLabel, onSecondary }) {
	return h('div', { className: 'cts-empty' },
		h('div', { className: 'font-display', style: { fontWeight: 600, fontSize: 15 } }, title),
		detail ? h('p', { style: { margin: '6px 0 16px', color: 'var(--ink-secondary)', fontSize: 12.5 } }, detail) : null,
		h('div', { style: { display: 'inline-flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' } },
			primaryLabel && onPrimary ? h('button', { type: 'button', className: 'cts-btn primary', onClick: onPrimary }, primaryLabel) : null,
			secondaryLabel && onSecondary ? h('button', { type: 'button', className: 'cts-btn', onClick: onSecondary }, secondaryLabel) : null
		)
	);
}

export function StatusFooter() {
	const { workbench, currentProject, currentModule, matchedSkillsCount, inModuleContext, route } = useWorkspace();
	const basis = workbench?.basis;
	return h('footer', { className: 'cts-footer' },
		h('div', { className: 'cts-footer-inner' },
			h('span', null,
				inModuleContext && currentProject
					? `CTS Ledger · ${currentProject.name} / ${currentModule?.name || ''} · ECSM ${basis?.frozen ? `v${basis.frozen}` : '草稿'}`
					: `CTS Workbench · ${route === 'assets' ? '全局资产库' : '项目总览'}`
			),
			h('span', { className: 'tnum' },
				inModuleContext && basis
					? `命中领域技能 ${matchedSkillsCount} 个 · 证据 ${basis.evidence_items ?? 0} · 测试点 ${basis.points ?? 0} · 用例 ${basis.cases ?? 0}`
					: '全局上下文'
			)
		)
	);
}
