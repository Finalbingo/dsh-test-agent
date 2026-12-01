import { apiCall } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';

export function AssetCenterPage() {
	const { projectId, moduleId, projects, navigate, notify, bumpRevision } = useWorkspace();

	const [poolItems, setPoolItems] = React.useState([]);
	const [trashItems, setTrashItems] = React.useState([]);
	const [tab, setTab] = React.useState('pool'); // pool | trash
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');

	const loadAssets = React.useCallback(async () => {
		setLoading(true);
		try {
			const [poolRes, trashRes] = await Promise.all([
				apiCall('assets.pool.list', { project: projectId || undefined }).catch(() => ({ items: [] })),
				apiCall('assets.trashList', { project: projectId || undefined }).catch(() => ({ items: [] }))
			]);
			setPoolItems(Array.isArray(poolRes?.items) ? poolRes.items : []);
			setTrashItems(Array.isArray(trashRes?.items) ? trashRes.items : []);
		} catch (e) {
			notify(e.message || '加载资产库失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, notify]);

	React.useEffect(() => { loadAssets(); }, [loadAssets]);

	const handleImportToModule = async (item) => {
		if (!projectId) {
			notify('请先在顶部选择一个目标项目', 'warn');
			return;
		}
		setBusy(item.id || item.path);
		try {
			await apiCall('assets.pool.import', {
				project: projectId,
				module: moduleId || undefined,
				storage: item.storage || 'inbox',
				path: item.path
			});
			bumpRevision();
			notify(`已分配到当前模块：${item.name || item.path}`, 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleRestore = async (item) => {
		setBusy(item.path);
		try {
			await apiCall('assets.restore', { project: projectId || item.project_id, path: item.path, scope: item.scope || 'project' });
			await loadAssets();
			notify('资产已恢复', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const list = tab === 'pool' ? poolItems : trashItems;

	return h('div', null,
		h(KpiStrip, {
			items: [
				{ label: '资产池条目', value: poolItems.length, delta: '跨项目复用' },
				{ label: '回收站', value: trashItems.length, delta: '可恢复' },
				{ label: '当前目标项目', value: projects.find((p) => p.id === projectId)?.name || '未选', delta: moduleId || '—' },
				{ label: '状态', value: '就绪', delta: '支持一键分配到模块', tone: 'pass' }
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '全局资产库'),
				h('div', { style: { display: 'flex', gap: 8 } },
					h('div', { className: 'cts-subtabs' },
						h('button', { type: 'button', className: `cts-subtab${tab === 'pool' ? ' active' : ''}`, onClick: () => setTab('pool') }, `资产池 (${poolItems.length})`),
						h('button', { type: 'button', className: `cts-subtab${tab === 'trash' ? ' active' : ''}`, onClick: () => setTab('trash') }, `回收站 (${trashItems.length})`)
					),
					projectId ? h('button', { type: 'button', className: 'cts-btn', onClick: () => navigate('materials') }, '返回工位 1') : null
				)
			),
			loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 120 } }))
				: !list.length ? h(EmptyState, {
					title: tab === 'pool' ? '全局资产池暂无文件' : '回收站为空',
					detail: '在任意模块上传或放入收件箱的资料都会在这里统一索引。'
				}) : h('div', { className: 'cts-table-wrap' },
					h('table', { className: 'cts-table' },
						h('thead', null, h('tr', null, h('th', null, '名称 / 路径'), h('th', null, '来源存储'), h('th', { style: { textAlign: 'right' } }, '操作'))),
						h('tbody', null,
							list.slice(0, 200).map((item, idx) => h('tr', { key: item.id || item.path || idx },
								h('td', null,
									h('div', { style: { fontWeight: 500 } }, item.name || item.path),
									h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, item.path)
								),
								h('td', null, h('span', { className: 'cts-badge' }, item.storage || item.scope || 'pool')),
								h('td', { style: { textAlign: 'right' } },
									tab === 'pool'
										? h('button', {
											type: 'button', className: 'cts-btn sm primary',
											disabled: !projectId || busy === (item.id || item.path),
											onClick: () => handleImportToModule(item)
										}, '分配到当前模块')
										: h('button', {
											type: 'button', className: 'cts-btn sm',
											disabled: busy === item.path,
											onClick: () => handleRestore(item)
										}, '恢复')
								)
							))
						)
					)
				)
		)
	);
}
