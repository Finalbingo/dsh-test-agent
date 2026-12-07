import { apiCall } from '../api/rpc.js';
import { streamSse } from '../api/sse.js';
import { useWorkspace } from '../store/workspace.js';
import { MarkdownContent } from '../components/MarkdownViewer.js';

function SparkleIcon({ size = 26, gradId = 'ctsSparkGrad' }) {
	return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
		h('defs', null,
			h('linearGradient', { id: gradId, x1: '0%', y1: '0%', x2: '100%', y2: '100%' },
				h('stop', { offset: '0%', stopColor: '#1D4ED8' }),
				h('stop', { offset: '55%', stopColor: '#2D5BFF' }),
				h('stop', { offset: '100%', stopColor: '#38BDF8' })
			)
		),
		h('path', {
			d: 'M12 2C12.7 7.1 16.9 11.3 22 12C16.9 12.7 12.7 16.9 12 22C11.3 16.9 7.1 12.7 2 12C7.1 11.3 11.3 7.1 12 2Z',
			fill: `url(#${gradId})`
		})
	);
}

const MODULE_PROMPTS = [
	'排查当前阻断项',
	'检查缺失测试用例',
	'解释当前模块关键信号'
];

const GLOBAL_PROMPTS = [
	'汇总所有项目与模块状态',
	'全局资产库里有哪些资料',
	'介绍一下工作台 4 个阶段怎么用'
];

export function CopilotDrawer() {
	const {
		projectId, moduleId, currentProject, currentModule, route, subTab, drawer, setDrawer, notify,
		refreshWorkbench, bumpRevision, liveRun, jobs, refreshJobs
	} = useWorkspace();

	const inModule = Boolean(projectId && !['projects', 'assets'].includes(route));
	const activeProjectId = inModule ? projectId : '';
	const activeModuleId = inModule ? moduleId : '';
	const activeBgJob = React.useMemo(
		() => (jobs || []).find((j) => ['running', 'queued', 'pausing'].includes(j.status)) || null,
		[jobs]
	);
	const activeRunCtx = liveRun?.running
		? { run_id: liveRun.runId || '', label: liveRun.label || liveRun.kind || '生成中', source: 'live' }
		: activeBgJob
			? { run_id: activeBgJob.job_id, label: activeBgJob.progress?.label || activeBgJob.kind || '后台任务', source: 'job' }
			: null;

	const open = drawer === 'copilot';
	const [messages, setMessages] = React.useState([]);
	const messagesRef = React.useRef([]);
	const [draft, setDraft] = React.useState('');
	const [running, setRunning] = React.useState(false);
	const abortRef = React.useRef(null);
	const listEndRef = React.useRef(null);

	const updateMessages = React.useCallback((updater) => {
		setMessages((prev) => {
			const next = typeof updater === 'function' ? updater(prev) : updater;
			messagesRef.current = next;
			return next;
		});
	}, []);

	const loadHistory = React.useCallback(async () => {
		try {
			const res = await apiCall('chat.history', { project: activeProjectId, module: activeModuleId });
			updateMessages(Array.isArray(res?.messages) ? res.messages : []);
		} catch {
			updateMessages([]);
		}
	}, [activeProjectId, activeModuleId, updateMessages]);

	React.useEffect(() => { loadHistory(); }, [loadHistory]);

	React.useEffect(() => {
		if (!open) return;
		listEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
	}, [open, messages]);

	React.useEffect(() => {
		if (!open) return undefined;
		const onKey = (e) => {
			if (e.key === 'Escape') setDrawer(null);
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [open, setDrawer]);

	const send = async (overrideText) => {
		const text = String(overrideText ?? draft).trim();
		if (!text || running) return;
		if (overrideText === undefined) setDraft('');
		const userMsg = { id: `u-${Date.now()}`, role: 'user', text };
		const agentMsg = { id: `a-${Date.now()}`, role: 'agent', text: '', tools: [] };
		updateMessages((prev) => [...prev, userMsg, agentMsg]);
		setRunning(true);
		const ctrl = new AbortController();
		abortRef.current = ctrl;
		try {
			await streamSse('/cts/api/chat', {
				project: activeProjectId || undefined,
				module: activeModuleId || undefined,
				ui_context: { view: route, tab: subTab, ...(activeRunCtx ? { active_run: activeRunCtx } : {}) },
				message: text
			}, (event, data) => {
				if (ctrl.signal.aborted) return;
				updateMessages((prev) => {
					const next = [...prev];
					const last = { ...next[next.length - 1] };
					if (event === 'text.delta') {
						last.text += data.text || '';
						last.status = '';
					} else if (event === 'final') {
						last.text = data.text || last.text;
						last.status = '';
					} else if (event === 'agent.status') {
						last.status = data?.label || '';
					} else if (event === 'tool.start') {
						last.status = '';
						last.tools = [...(last.tools || []), { callId: data.callId, tool: data.tool, done: false }];
					} else if (event === 'tool.progress') {
						last.status = data?.label || '';
						if (data?.callId) {
							last.tools = (last.tools || []).map((t) => t.callId === data.callId ? { ...t, summary: data?.label || t.summary } : t);
						}
					} else if (event === 'tool.end') {
						last.status = '';
						last.tools = (last.tools || []).map((t) => t.callId === data.callId ? { ...t, done: true, summary: data.summary } : t);
					} else if (event === 'gate.request') {
						last.status = '';
						last.gate = {
							gateId: data.gateId,
							title: data.title || '需要你确认',
							summary: data.summary || '',
							question: data.question || '',
							options: Array.isArray(data.options) && data.options.length ? data.options : ['确认', '取消'],
							answered: ''
						};
					} else if (event === 'gate.answered') {
						if (last.gate && last.gate.gateId === data.gateId) {
							last.gate = { ...last.gate, answered: data.answer || '已回复' };
						}
					}
					next[next.length - 1] = last;
					return next;
				});
			}, ctrl.signal);
			if (activeProjectId) {
				await refreshWorkbench();
				refreshJobs(activeProjectId);
				bumpRevision();
			}
		} catch (e) {
			if (!ctrl.signal.aborted) notify(e.message || 'Copilot 请求失败', 'fail');
		} finally {
			if (abortRef.current === ctrl) {
				abortRef.current = null;
				setRunning(false);
			}
			if (!ctrl.signal.aborted && messagesRef.current.length > 0) {
				apiCall('chat.save', { project: activeProjectId, module: activeModuleId, messages: messagesRef.current }).catch(() => {});
			}
		}
	};

	const handleUndo = async () => {
		if (!activeProjectId) return;
		try {
			await apiCall('copilot.undo', { project: activeProjectId, module: activeModuleId });
			await refreshWorkbench();
			bumpRevision();
			notify('已撤销最近一次 Copilot 修改', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		}
	};

	const handleClear = async () => {
		abortRef.current?.abort();
		abortRef.current = null;
		setRunning(false);
		updateMessages([]);
		await apiCall('chat.clear', { project: activeProjectId, module: activeModuleId }).catch(() => {});
	};

	const answerGate = async (gateId, choice) => {
		try {
			await apiCall('gate.answer', { project: activeProjectId, gate_id: gateId, answer: choice });
			updateMessages((prev) => prev.map((m) => (m.gate?.gateId === gateId ? { ...m, gate: { ...m.gate, answered: choice } } : m)));
		} catch (e) {
			notify(e.message || '提交确认失败', 'fail');
		}
	};

	const quickPrompts = inModule
		? (activeRunCtx ? ['后续批次把前置条件补齐点火状态', '帮我安全暂停当前生成任务', ...MODULE_PROMPTS.slice(0, 2)] : MODULE_PROMPTS)
		: GLOBAL_PROMPTS;
	const subtitle = inModule
		? `${currentProject?.name || activeProjectId} / ${currentModule?.name || activeModuleId || '默认'}`
		: '全局工作台 · 全项目与 UI 助手';

	return h(React.Fragment, null,
		open ? h('section', { className: 'cts-copilot-pop', 'aria-label': 'Copilot 助手' },
			h('div', { className: 'cts-copilot-head' },
				h('div', { className: 'cts-copilot-title-wrap' },
					h(SparkleIcon, { size: 18, gradId: 'ctsSparkHead' }),
					h('div', { style: { minWidth: 0 } },
						h('div', { style: { fontSize: 13, fontWeight: 600, lineHeight: 1.2 } }, 'Copilot'),
						h('div', { className: 'cts-copilot-sub' }, subtitle)
					)
				),
				h('div', { style: { display: 'flex', gap: 4, alignItems: 'center', flexShrink: 0 } },
					inModule ? h('button', { type: 'button', className: 'cts-btn sm', onClick: handleUndo, title: '撤销最近一次工具修改' }, '撤销') : null,
					h('button', { type: 'button', className: 'cts-btn sm', onClick: handleClear, title: '清空对话' }, '清空'),
					h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setDrawer(null), title: '收起 (Esc)' }, '✕')
				)
			),
			h('div', { className: 'cts-copilot-body' },
				!messages.length ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5, lineHeight: 1.6 } },
					h('div', null, inModule
						? '可直接让我帮你排查阻断项、补齐缺失用例、解释信号定义或批量修改预期。'
						: '当前处于全局模式，可直接询问所有项目概览、全局资产库资料或工作台功能用法。'),
					h('div', { className: 'cts-copilot-chips' },
						quickPrompts.map((q) => h('button', {
							key: q,
							type: 'button',
							className: 'cts-copilot-chip',
							onClick: () => send(q)
						}, q))
					)
				) : messages.map((m, i) => h('div', {
					key: m.id || i,
					className: `cts-copilot-msg ${m.role === 'user' ? 'user' : 'agent'}`
				},
					(m.tools || []).length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: m.text ? 6 : 0 } },
						(m.tools || []).map((t, ti) => h('span', { key: ti, className: 'cts-copilot-tool font-mono' },
							`${t.done ? '✓' : '…'} ${t.tool}${t.summary ? ` · ${t.summary}` : ''}`
						))
					) : null,
					m.role === 'user'
						? h('div', null, m.text)
						: h(React.Fragment, null,
							m.gate ? h('div', {
								style: {
									padding: '10px 12px',
									marginBottom: m.text ? 8 : 0,
									border: '1px solid var(--border-strong)',
									borderRadius: 8,
									background: 'var(--bg-canvas)'
								}
							},
								h('div', { style: { fontWeight: 600, fontSize: 12.5, marginBottom: 4 } }, m.gate.title),
								m.gate.summary ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 6 } }, m.gate.summary) : null,
								m.gate.question ? h('div', { style: { fontSize: 12, lineHeight: 1.5, marginBottom: 8 } }, m.gate.question) : null,
								m.gate.answered
									? h('div', { className: 'cts-badge pass' }, `已选择：${m.gate.answered}`)
									: h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
										m.gate.options.map((opt, oi) => h('button', {
											key: opt,
											type: 'button',
											className: oi === 0 ? 'cts-btn sm primary' : 'cts-btn sm',
											onClick: () => answerGate(m.gate.gateId, opt)
										}, opt))
									)
							) : null,
							m.text
								? h(MarkdownContent, { text: m.text, className: 'cts-md-chat' })
								: (!m.gate || m.gate.answered) && running && i === messages.length - 1
									? h('div', { style: { color: 'var(--ink-secondary)' } }, m.status || '思考中…')
									: null
						)
				)),
				h('div', { ref: listEndRef })
			),
			h('div', { className: 'cts-copilot-foot' },
				h('textarea', {
					className: 'cts-textarea',
					style: { minHeight: 54, maxHeight: 110 },
					value: draft,
					onChange: (e) => setDraft(e.target.value),
					onKeyDown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } },
					placeholder: '输入指令（Enter 发送，Shift+Enter 换行）…'
				}),
				h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
					running ? h('button', { type: 'button', className: 'cts-btn danger sm', onClick: () => abortRef.current?.abort() }, '停止生成')
						: h('span', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '写操作自动留存撤销点'),
					h('button', { type: 'button', className: 'cts-btn primary sm', disabled: running || !draft.trim(), onClick: () => send() }, running ? '执行中…' : '发送')
				)
			)
		) : null,

		h('div', { className: 'cts-spark-wrap' },
			!open ? h('span', { className: 'cts-spark-tip' }, 'Copilot 助手') : null,
			h('button', {
				type: 'button',
				className: `cts-spark-fab${open ? ' active' : ''}${running ? ' running' : ''}`,
				onClick: () => setDrawer(open ? null : 'copilot'),
				title: open ? '收起 Copilot' : '打开 Copilot',
				'aria-label': 'Copilot'
			}, h(SparkleIcon, { size: 24, gradId: 'ctsSparkFab' }))
		)
	);
}