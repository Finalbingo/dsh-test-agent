import { apiCall, toArray } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { SideDrawer } from '../components/ui.js';

const TERMINAL_STAGES = new Set(['completed', 'done', 'finished', 'partial', 'failed', 'error', 'aborted', 'stopped']);

function formatLocalWithTz(iso) {
	if (!iso) return '';
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return String(iso).replace('T', ' ').slice(0, 19);
	const pad = (n) => String(n).padStart(2, '0');
	const offMin = -d.getTimezoneOffset();
	const sign = offMin >= 0 ? '+' : '-';
	const tzH = Math.floor(Math.abs(offMin) / 60);
	const tzM = Math.abs(offMin) % 60;
	const tz = tzM ? `UTC${sign}${tzH}:${pad(tzM)}` : `UTC${sign}${tzH}`;
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} (${tz})`;
}

function aggregateRuns(rawItems) {
	const byRun = new Map();
	const list = [];
	for (const row of rawItems) {
		const key = row.run || row.id;
		const existing = byRun.get(key);
		if (!existing) {
			const entry = {
				...row,
				startedAt: row.stage === 'started' ? row.at : '',
				endedAt: TERMINAL_STAGES.has(row.stage) ? row.at : '',
				detailText: row.detail || ''
			};
			byRun.set(key, entry);
			list.push(entry);
		} else {
			if (row.stage === 'started') {
				if (!existing.startedAt || new Date(row.at) < new Date(existing.startedAt)) existing.startedAt = row.at;
			} else if (TERMINAL_STAGES.has(row.stage)) {
				if (!existing.endedAt || new Date(row.at) >= new Date(existing.endedAt)) {
					existing.stage = row.stage;
					existing.endedAt = row.at;
				}
				if (row.detail) existing.detailText = row.detail;
			} else if (!TERMINAL_STAGES.has(existing.stage)) {
				if (row.detail && !existing.detailText) existing.detailText = row.detail;
			}
		}
	}
	return list.map((it) => {
		let duration = '';
		if (it.startedAt && it.endedAt) {
			const ms = Math.max(0, new Date(it.endedAt).getTime() - new Date(it.startedAt).getTime());
			duration = ms >= 60000 ? `${(ms / 60000).toFixed(1)}m` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
		}
		return { ...it, duration };
	});
}

export function GovernanceDrawer() {
	const {
		projectId, moduleId, currentProject, route, drawer, setDrawer, notify, loadProjects
	} = useWorkspace();

	const inModule = Boolean(projectId && !['projects', 'assets'].includes(route));
	const activeProjectId = inModule ? projectId : '';
	const activeProject = inModule ? currentProject : null;

	const open = drawer === 'governance';
	const [tab, setTab] = React.useState('activity'); // activity | settings | skills
	const [activities, setActivities] = React.useState([]);
	const [nextCursor, setNextCursor] = React.useState(null);
	const [roleFilter, setRoleFilter] = React.useState('all'); // all | agent | platform | failed
	const [busy, setBusy] = React.useState('');
	const isStandalone = typeof window !== 'undefined' && Boolean(window.__CTS_STANDALONE__);
	const [llmCfg, setLlmCfg] = React.useState({ baseUrl: '', model: '', apiKey: '', hasKey: false, maskedKey: '', source: '' });
	const [pixsoMcp, setPixsoMcp] = React.useState({ url: '', defaultUrl: 'http://127.0.0.1:3667/mcp', source: 'default', probe: null });

	const loadPixsoMcpSetting = React.useCallback(async () => {
		try {
			const res = await apiCall('settings.status', {});
			const px = res?.pixso;
			if (px) {
				setPixsoMcp((prev) => ({
					...prev,
					url: px.mcpUrl || px.defaultMcpUrl || 'http://127.0.0.1:3667/mcp',
					defaultUrl: px.defaultMcpUrl || 'http://127.0.0.1:3667/mcp',
					source: px.mcpSource || 'default'
				}));
			}
		} catch {}
	}, []);

	const testPixsoMcp = React.useCallback(async () => {
		setBusy('testPixsoMcp');
		try {
			const res = await apiCall('design.mcp', { mode: 'local', project: activeProjectId || undefined });
			setPixsoMcp((prev) => ({ ...prev, probe: res }));
			if (res?.connected) {
				notify(res?.document?.name ? `已连接 Pixso：${res.document.name}` : '已连接本地 Pixso MCP', 'pass');
			} else {
				notify(res?.hint || res?.error || '未能连接本地 Pixso MCP', 'warn');
			}
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	}, [activeProjectId, notify]);

	const savePixsoMcp = async (nextUrl = pixsoMcp.url) => {
		setBusy('savePixsoMcp');
		try {
			const res = await apiCall('settings.pixsoMcp', { url: nextUrl });
			setPixsoMcp((prev) => ({
				...prev,
				url: res?.url || prev.defaultUrl,
				defaultUrl: res?.defaultUrl || prev.defaultUrl,
				source: res?.source || 'default',
				probe: null
			}));
			notify(nextUrl ? '本地 Pixso MCP 地址已保存' : '已恢复默认 Pixso MCP 地址', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const loadStandaloneLlm = React.useCallback(async () => {
		if (!isStandalone) return;
		try {
			const res = await fetch('/cts/standalone/llm');
			const data = await res.json();
			if (data?.ok && data.state) {
				setLlmCfg((prev) => ({
					...prev,
					baseUrl: data.state.baseUrl || '',
					model: data.state.model || '',
					hasKey: Boolean(data.state.hasKey),
					maskedKey: data.state.maskedKey || '',
					source: data.state.source || '',
					apiKey: ''
				}));
			}
		} catch {}
	}, [isStandalone]);

	const saveStandaloneLlm = async () => {
		setBusy('saveLlm');
		try {
			const res = await fetch('/cts/standalone/llm', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ baseUrl: llmCfg.baseUrl, model: llmCfg.model, apiKey: llmCfg.apiKey })
			});
			const data = await res.json();
			if (!data?.ok) throw new Error(data?.error || '保存失败');
			await loadStandaloneLlm();
			notify('模型接口配置已保存', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const loadActivities = React.useCallback(async (cursor = undefined, append = false) => {
		setBusy(append ? 'more' : 'refresh');
		try {
			const res = await apiCall('activity.list', {
				project: activeProjectId || undefined,
				module: activeProjectId ? (moduleId || undefined) : undefined,
				cursor
			});
			const rows = toArray(res?.items);
			setActivities((prev) => append ? [...prev, ...rows] : rows);
			setNextCursor(res?.next ?? null);
		} catch {
			if (!append) setActivities([]);
		} finally {
			setBusy('');
		}
	}, [projectId, moduleId]);

	React.useEffect(() => {
		if (open && tab === 'activity') loadActivities();
		if (open && tab === 'settings') {
			loadPixsoMcpSetting();
			if (isStandalone) loadStandaloneLlm();
		}
	}, [open, tab, loadActivities, isStandalone, loadStandaloneLlm, loadPixsoMcpSetting]);

	const handleAutoConfig = async () => {
		if (!projectId) return;
		setBusy('autoConfig');
		try {
			await apiCall('project.autoConfig', { project: projectId });
			await loadProjects();
			notify('已自动识别并更新项目质量配置', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const runs = React.useMemo(() => aggregateRuns(activities), [activities]);
	const completedCount = runs.filter((r) => ['completed', 'done', 'finished'].includes(r.stage)).length;
	const failedCount = runs.filter((r) => ['failed', 'error', 'aborted', 'stopped'].includes(r.stage)).length;
	const runningCount = runs.filter((r) => !TERMINAL_STAGES.has(r.stage)).length;
	const passRate = runs.length ? `${Math.round(((completedCount) / Math.max(1, completedCount + failedCount)) * 100)}%` : '—';

	const filteredRuns = React.useMemo(() => {
		if (roleFilter === 'all') return runs;
		if (roleFilter === 'failed') return runs.filter((r) => ['failed', 'error', 'aborted', 'stopped'].includes(r.stage));
		if (roleFilter === 'platform') return runs.filter((r) => r.role === 'platform');
		return runs.filter((r) => r.role && r.role !== 'platform');
	}, [runs, roleFilter]);

	const stageBadge = (stage) => {
		if (['completed', 'done', 'finished'].includes(stage)) return h('span', { className: 'cts-badge pass' }, '完成');
		if (stage === 'partial') return h('span', { className: 'cts-badge warn' }, '部分完成');
		if (['failed', 'error', 'aborted', 'stopped'].includes(stage)) return h('span', { className: 'cts-badge fail' }, '中断');
		return h('span', { className: 'cts-badge accent' }, '执行中');
	};

	return h(SideDrawer, {
		open,
		title: '活动日志与平台设置',
		subtitle: activeProjectId ? `${activeProject?.name || activeProjectId}` : '全局工作台',
		onClose: () => setDrawer(null)
	},
		h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
			h('div', { className: 'cts-subtabs' },
				h('button', { type: 'button', className: `cts-subtab${tab === 'activity' ? ' active' : ''}`, onClick: () => setTab('activity') }, `活动遥测 (${runs.length})`),
				h('button', { type: 'button', className: `cts-subtab${tab === 'settings' ? ' active' : ''}`, onClick: () => setTab('settings') }, '平台与项目配置'),
				h('button', { type: 'button', className: `cts-subtab${tab === 'skills' ? ' active' : ''}`, onClick: () => setTab('skills') }, '🔒 业务规则')
			),

			tab === 'activity' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
				// 3 列遥测概览
				h('div', { className: 'cts-tl-stats' },
					h('div', { className: 'cts-tl-stat' },
						h('div', { style: { fontSize: 10.5, color: 'var(--ink-secondary)' } }, '执行批次'),
						h('div', { className: 'font-mono tnum', style: { fontSize: 18, fontWeight: 600, marginTop: 4 } }, runs.length)
					),
					h('div', { className: 'cts-tl-stat' },
						h('div', { style: { fontSize: 10.5, color: 'var(--ink-secondary)' } }, '完成率'),
						h('div', { className: 'font-mono tnum', style: { fontSize: 18, fontWeight: 600, marginTop: 4, color: 'var(--state-pass)' } }, passRate)
					),
					h('div', { className: 'cts-tl-stat' },
						h('div', { style: { fontSize: 10.5, color: 'var(--ink-secondary)' } }, runningCount ? '进行中 / 异常' : '异常中断'),
						h('div', { className: 'font-mono tnum', style: { fontSize: 18, fontWeight: 600, marginTop: 4, color: failedCount ? 'var(--state-fail)' : 'var(--ink-primary)' } },
							runningCount ? `${runningCount} / ${failedCount}` : failedCount
						)
					)
				),

				// 筛选栏
				h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
					h('div', { className: 'cts-subtabs' },
						[
							['all', '全部'],
							['agent', 'Agent'],
							['platform', '平台'],
							['failed', '异常']
						].map(([k, lbl]) => h('button', {
							key: k, type: 'button',
							className: `cts-subtab${roleFilter === k ? ' active' : ''}`,
							style: { padding: '4px 10px', fontSize: 11.5 },
							onClick: () => setRoleFilter(k)
						}, lbl))
					),
					h('button', { type: 'button', className: 'cts-btn sm', disabled: busy === 'refresh', onClick: () => loadActivities() },
						busy === 'refresh' ? '刷新中…' : '刷新'
					)
				),

				// 精密时间轴
				!filteredRuns.length ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5, padding: '16px 0' } }, '当前筛选下暂无活动记录。')
					: h('div', { className: 'cts-timeline' },
						filteredRuns.map((act, i) => h('div', { key: act.id || i, className: 'cts-tl-item' },
							h('span', { className: `cts-tl-node ${act.stage || ''}` }),
							h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
								h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, act.action || '操作'),
								stageBadge(act.stage)
							),
							act.detailText ? h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)', marginTop: 4, wordBreak: 'break-word' } }, act.detailText) : null,
							h('div', { className: 'font-mono tnum', style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6, fontSize: 10.5, color: 'var(--ink-secondary)' } },
								h('span', null, formatLocalWithTz(act.endedAt || act.at)),
								act.duration ? h('span', { style: { color: 'var(--accent)' } }, `耗时 ${act.duration}`) : null,
								act.role ? h('span', null, act.role) : null,
								act.artifact ? h('span', null, act.artifact) : null
							)
						))
					),

				nextCursor !== null ? h('button', {
					type: 'button', className: 'cts-btn sm',
					disabled: busy === 'more',
					onClick: () => loadActivities(nextCursor, true)
				}, busy === 'more' ? '加载中…' : '加载更早记录') : null
			) : null,

			tab === 'settings' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
				isStandalone ? h('div', { className: 'cts-panel', style: { padding: 14, display: 'flex', flexDirection: 'column', gap: 8 } },
					h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
						h('span', { style: { fontWeight: 600 } }, '模型接口配置（独立网页版）'),
						h('span', { className: `cts-badge ${llmCfg.hasKey ? 'pass' : 'warn'}` },
							llmCfg.hasKey ? `已配置 (${llmCfg.maskedKey})` : '未配置 Key'
						)
					),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, 'Base URL（OpenAI 兼容接口）'),
					h('input', {
						className: 'cts-input font-mono',
						value: llmCfg.baseUrl,
						placeholder: 'https://api.deepseek.com/v1',
						onChange: (e) => setLlmCfg({ ...llmCfg, baseUrl: e.target.value })
					}),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, 'Model 名称'),
					h('input', {
						className: 'cts-input font-mono',
						value: llmCfg.model,
						placeholder: 'deepseek-chat',
						onChange: (e) => setLlmCfg({ ...llmCfg, model: e.target.value })
					}),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, 'API Key（留空则保留当前已存密钥）'),
					h('input', {
						type: 'password',
						className: 'cts-input font-mono',
						value: llmCfg.apiKey,
						placeholder: llmCfg.hasKey ? `当前已存：${llmCfg.maskedKey}` : 'sk-...',
						onChange: (e) => setLlmCfg({ ...llmCfg, apiKey: e.target.value })
					}),
					h('button', {
						type: 'button',
						className: 'cts-btn primary sm',
						disabled: busy === 'saveLlm',
						onClick: saveStandaloneLlm
					}, busy === 'saveLlm' ? '保存中…' : '保存模型配置')
				) : null,
				h('div', { className: 'cts-panel', style: { padding: 14, display: 'flex', flexDirection: 'column', gap: 8 } },
					h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
						h('span', { style: { fontWeight: 600 } }, '本地 Pixso MCP 配置'),
						h('span', { className: `cts-badge ${pixsoMcp.probe ? (pixsoMcp.probe.connected ? 'pass' : 'warn') : 'neutral'}` },
							pixsoMcp.probe
								? (pixsoMcp.probe.connected ? (pixsoMcp.probe.document?.name ? `已连接 · ${pixsoMcp.probe.document.name}` : '已连接（未开设计稿）') : '未连接')
								: (pixsoMcp.source === 'ui' ? '已自定义' : pixsoMcp.source === 'config' ? '配置文件' : '默认端口')
						)
					),
					h('label', { style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '本地 MCP 服务地址（Pixso 桌面端开启 Local MCP，默认 3667 端口）'),
					h('input', {
						className: 'cts-input font-mono',
						value: pixsoMcp.url,
						placeholder: pixsoMcp.defaultUrl || 'http://127.0.0.1:3667/mcp',
						onChange: (e) => setPixsoMcp((prev) => ({ ...prev, url: e.target.value }))
					}),
					pixsoMcp.probe && !pixsoMcp.probe.connected ? h('div', { style: { fontSize: 11.5, color: 'var(--state-warn)' } },
						pixsoMcp.probe.error || pixsoMcp.probe.hint || '请先打开 Pixso 桌面端并启用 Local MCP'
					) : null,
					pixsoMcp.probe?.connected && pixsoMcp.probe.hint ? h('div', { style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
						pixsoMcp.probe.hint
					) : null,
					h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
						h('button', {
							type: 'button',
							className: 'cts-btn primary sm',
							disabled: busy === 'savePixsoMcp',
							onClick: () => savePixsoMcp(pixsoMcp.url)
						}, busy === 'savePixsoMcp' ? '保存中…' : '保存地址'),
						h('button', {
							type: 'button',
							className: 'cts-btn sm',
							disabled: busy === 'testPixsoMcp',
							onClick: testPixsoMcp
						}, busy === 'testPixsoMcp' ? '检测中…' : '检测连接'),
						h('button', {
							type: 'button',
							className: 'cts-btn sm',
							disabled: busy === 'savePixsoMcp' || pixsoMcp.source === 'default',
							onClick: () => savePixsoMcp('')
						}, '恢复默认')
					)
				),
				h('div', { className: 'cts-panel', style: { padding: 14, display: 'flex', flexDirection: 'column', gap: 10 } },
					!activeProject ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5 } }, '当前处于全局工作台视图；进入具体项目模块后可在此查看或识别项目质量配置。')
						: h(React.Fragment, null,
							h('div', { style: { fontWeight: 600 } }, activeProject.name),
							h('pre', { className: 'font-mono', style: { margin: 0, fontSize: 11, background: 'var(--bg-canvas)', padding: 10, border: '1px solid var(--border-hair)', overflowX: 'auto' } },
								JSON.stringify(activeProject.quality || {}, null, 2)
							),
							h('button', { type: 'button', className: 'cts-btn primary sm', disabled: busy === 'autoConfig' || activeProject.readonly, onClick: handleAutoConfig },
								busy === 'autoConfig' ? '识别中…' : '自动识别项目质量配置'
							)
						)
				)
			) : null,

			tab === 'skills' ? h('div', { className: 'cts-lock-box' },
				h('div', { className: 'cts-badge warn', style: { marginBottom: 10 } }, '🔒 已锁定 · 暂未开放'),
				h('div', { className: 'font-display', style: { fontWeight: 600, fontSize: 14.5, marginBottom: 6 } }, '业务规则包（领域技能）暂不对外开放'),
				h('p', { style: { margin: 0, fontSize: 12.5, color: 'var(--ink-secondary)', lineHeight: 1.6 } },
					'该模块用于后续团队沉淀各功能点的测试判据与验收样例。当前版本已锁定隐藏，测试人员无需在此进行任何配置。'
				)
			) : null
		)
	);
}
