import { apiCall } from '../api/rpc.js';
import { streamSse } from '../api/sse.js';
import { useWorkspace } from '../store/workspace.js';
import { MarkdownContent } from '../components/MarkdownViewer.js';

function SparkleIcon({ size = 26, gradId = 'ctsSparkGrad' }) {
	return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
		h('defs', null,
			h('linearGradient', { id: gradId, x1: '0%', y1: '0%', x2: '100%', y2: '100%' },
				h('stop', { offset: '0%', stopColor: '#2D5BFF' }),
				h('stop', { offset: '55%', stopColor: '#6D28D9' }),
				h('stop', { offset: '100%', stopColor: '#06B6D4' })
			)
		),
		h('path', {
			d: 'M12 2C12.7 7.1 16.9 11.3 22 12C16.9 12.7 12.7 16.9 12 22C11.3 16.9 7.1 12.7 2 12C7.1 11.3 11.3 7.1 12 2Z',
			fill: `url(#${gradId})`
		})
	);
}

const QUICK_PROMPTS = [
	'排查当前阻断项',
	'检查缺失测试用例',
	'解释当前模块关键信号'
];

export function CopilotDrawer() {
	const {
		projectId, moduleId, route, subTab, drawer, setDrawer, notify, refreshWorkbench, bumpRevision
	} = useWorkspace();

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
		if (!projectId) {
			updateMessages([]);
			return;
		}
		try {
			const res = await apiCall('chat.history', { project: projectId, module: moduleId });
			updateMessages(Array.isArray(res?.messages) ? res.messages : []);
		} catch {
			updateMessages([]);
		}
	}, [projectId, moduleId, updateMessages]);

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
				project: projectId || undefined,
				module: moduleId || undefined,
				ui_context: { view: route, tab: subTab },
				message: text
			}, (event, data) => {
				updateMessages((prev) => {
					const next = [...prev];
					const last = { ...next[next.length - 1] };
					if (event === 'text.delta') last.text += data.text || '';
					else if (event === 'final') last.text = data.text || last.text;
					else if (event === 'tool.start') last.tools = [...(last.tools || []), { callId: data.callId, tool: data.tool, done: false }];
					else if (event === 'tool.end') {
						last.tools = (last.tools || []).map((t) => t.callId === data.callId ? { ...t, done: true, summary: data.summary } : t);
					}
					next[next.length - 1] = last;
					return next;
				});
			}, ctrl.signal);
			await refreshWorkbench();
			bumpRevision();
		} catch (e) {
			if (!ctrl.signal.aborted) notify(e.message || 'Copilot 请求失败', 'fail');
		} finally {
			setRunning(false);
			if (projectId && messagesRef.current.length > 0) {
				apiCall('chat.save', { project: projectId, module: moduleId, messages: messagesRef.current }).catch(() => {});
			}
		}
	};

	const handleUndo = async () => {
		if (!projectId) return;
		try {
			await apiCall('copilot.undo', { project: projectId, module: moduleId });
			await refreshWorkbench();
			bumpRevision();
			notify('已撤销最近一次 Copilot 修改', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		}
	};

	const handleClear = async () => {
		if (!projectId) { updateMessages([]); return; }
		await apiCall('chat.clear', { project: projectId, module: moduleId }).catch(() => {});
		updateMessages([]);
	};

	return h(React.Fragment, null,
		open ? h('section', { className: 'cts-copilot-pop', 'aria-label': 'Copilot 助手' },
			h('div', { className: 'cts-copilot-head' },
				h('div', { className: 'cts-copilot-title-wrap' },
					h(SparkleIcon, { size: 18, gradId: 'ctsSparkHead' }),
					h('div', { style: { minWidth: 0 } },
						h('div', { style: { fontSize: 13, fontWeight: 600, lineHeight: 1.2 } }, 'Copilot'),
						h('div', { className: 'cts-copilot-sub font-mono' },
							projectId ? `${projectId} / ${moduleId || '默认'}` : '全局会话'
						)
					)
				),
				h('div', { style: { display: 'flex', gap: 4, alignItems: 'center', flexShrink: 0 } },
					h('button', { type: 'button', className: 'cts-btn sm', disabled: !projectId, onClick: handleUndo, title: '撤销最近一次工具修改' }, '撤销'),
					h('button', { type: 'button', className: 'cts-btn sm', onClick: handleClear, title: '清空对话' }, '清空'),
					h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setDrawer(null), title: '收起 (Esc)' }, '✕')
				)
			),
			h('div', { className: 'cts-copilot-body' },
				!messages.length ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5, lineHeight: 1.6 } },
					h('div', null, '可直接让我帮你排查阻断项、补齐缺失用例、解释信号定义或批量修改预期。'),
					h('div', { className: 'cts-copilot-chips' },
						QUICK_PROMPTS.map((q) => h('button', {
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
						: (m.text
							? h(MarkdownContent, { text: m.text, className: 'cts-md-chat' })
							: (running && i === messages.length - 1 ? h('div', { style: { color: 'var(--ink-secondary)' } }, '思考中…') : null))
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
			}, h(SparkleIcon, { size: 26, gradId: 'ctsSparkFab' }))
		)
	);
}