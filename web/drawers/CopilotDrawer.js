import { apiCall } from '../api/rpc.js';
import { streamSse } from '../api/sse.js';
import { useWorkspace } from '../store/workspace.js';
import { SideDrawer } from '../components/ui.js';

export function CopilotDrawer() {
	const {
		projectId, moduleId, drawer, setDrawer, notify, refreshWorkbench, bumpRevision
	} = useWorkspace();

	const open = drawer === 'copilot';
	const [messages, setMessages] = React.useState([]);
	const [draft, setDraft] = React.useState('');
	const [running, setRunning] = React.useState(false);
	const abortRef = React.useRef(null);

	const loadHistory = React.useCallback(async () => {
		if (!open || !projectId) return;
		try {
			const res = await apiCall('chat.history', { project: projectId, module: moduleId });
			setMessages(Array.isArray(res?.messages) ? res.messages : []);
		} catch {
			setMessages([]);
		}
	}, [open, projectId, moduleId]);

	React.useEffect(() => { loadHistory(); }, [loadHistory]);

	const send = async () => {
		const text = draft.trim();
		if (!text || running) return;
		setDraft('');
		const userMsg = { id: `u-${Date.now()}`, role: 'user', text };
		const agentMsg = { id: `a-${Date.now()}`, role: 'agent', text: '', tools: [] };
		setMessages((prev) => [...prev, userMsg, agentMsg]);
		setRunning(true);
		const ctrl = new AbortController();
		abortRef.current = ctrl;
		try {
			await streamSse('/cts/api/chat', {
				project: projectId || undefined,
				module: moduleId || undefined,
				message: text
			}, (event, data) => {
				setMessages((prev) => {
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
		if (!projectId) { setMessages([]); return; }
		await apiCall('chat.clear', { project: projectId, module: moduleId }).catch(() => {});
		setMessages([]);
	};

	return h(SideDrawer, {
		open,
		title: 'Copilot 副驾驶',
		subtitle: projectId ? `${projectId} / ${moduleId || '默认'}` : '全局会话',
		onClose: () => setDrawer(null)
	},
		h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', gap: 12 } },
			h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
				h('button', { type: 'button', className: 'cts-btn sm', disabled: !projectId, onClick: handleUndo }, '撤销上次工具修改'),
				h('button', { type: 'button', className: 'cts-btn sm', onClick: handleClear }, '清空对话')
			),
			h('div', { style: { flex: '1 1 auto', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10, padding: '4px 0' } },
				!messages.length ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5 } },
					'可直接让 Copilot 帮你：补齐缺失用例、排查阻断项、解释信号定义或批量修改预期。'
				) : messages.map((m, i) => h('div', {
					key: m.id || i,
					style: {
						padding: 10,
						border: '1px solid var(--border-hair)',
						background: m.role === 'user' ? 'var(--bg-canvas)' : 'var(--bg-surface)'
					}
				},
					h('div', { className: 'font-mono', style: { fontSize: 10.5, color: 'var(--ink-secondary)', marginBottom: 4 } },
						m.role === 'user' ? '你' : 'CTS AGENT'
					),
					(m.tools || []).map((t, ti) => h('div', { key: ti, className: 'font-mono', style: { fontSize: 11, color: 'var(--accent)', marginBottom: 4 } },
						`${t.done ? '✓' : '…'} ${t.tool}${t.summary ? ` · ${t.summary}` : ''}`
					)),
					h('div', { style: { whiteSpace: 'pre-wrap', fontSize: 12.5 } }, m.text || (running && i === messages.length - 1 ? '思考中…' : ''))
				))
			),
			h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 } },
				h('textarea', {
					className: 'cts-textarea',
					value: draft,
					onChange: (e) => setDraft(e.target.value),
					onKeyDown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } },
					placeholder: '输入指令（Enter 发送，Shift+Enter 换行）…'
				}),
				h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
					running ? h('button', { type: 'button', className: 'cts-btn danger sm', onClick: () => abortRef.current?.abort() }, '停止生成')
						: h('span', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '工具写操作自动留存撤销点'),
					h('button', { type: 'button', className: 'cts-btn primary sm', disabled: running || !draft.trim(), onClick: send }, running ? '执行中…' : '发送')
				)
			)
		)
	);
}
