import { apiCall, toArray, uploadFile } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';

export function AssetCenterPage() {
	const { projectId, moduleId, projects, currentProject, navigate, notify, bumpRevision } = useWorkspace();

	const [poolItems, setPoolItems] = React.useState([]);
	const [globalItems, setGlobalItems] = React.useState([]);
	const [trashItems, setTrashItems] = React.useState([]);
	const [tab, setTab] = React.useState('pool'); // pool | global | trash
	const [kindFilter, setKindFilter] = React.useState('all');
	const [search, setSearch] = React.useState('');
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');
	const fileRef = React.useRef(null);

	const loadAssets = React.useCallback(async () => {
		setLoading(true);
		try {
			const [poolRes, globalTrashRes, projTrashRes] = await Promise.all([
				apiCall('assets.pool.list', { project: projectId || undefined }).catch(() => ({ assets: [], global: [] })),
				apiCall('assets.trashList', { scope: 'global' }).catch(() => ({ items: [] })),
				projectId
					? apiCall('assets.trashList', { scope: 'project', project: projectId }).catch(() => ({ items: [] }))
					: Promise.resolve({ items: [] })
			]);
			setPoolItems(toArray(poolRes?.assets || poolRes?.items));
			setGlobalItems(toArray(poolRes?.global));
			setTrashItems([
				...toArray(projTrashRes?.items),
				...toArray(globalTrashRes?.items)
			]);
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
		const targetMod = moduleId || currentProject?.modules?.[0]?.id;
		const copy = toArray(item.copies)[0] || item;
		setBusy(item.id || copy.path || item.path);
		try {
			await apiCall('assets.pool.import', {
				project: projectId,
				module: targetMod,
				storage: copy.storage || item.storage || 'inbox',
				source_project: copy.project_id || '',
				path: copy.path || item.path,
				asset_hash: item.hash || ''
			});
			await loadAssets();
			bumpRevision();
			notify(`已分配到当前模块：${item.name || copy.path || item.path}`, 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleRestore = async (item) => {
		setBusy(item.trash || item.path);
		try {
			await apiCall('assets.restore', {
				scope: item.scope || 'global',
				project: item.project_id || projectId || undefined,
				trash: item.trash
			});
			await loadAssets();
			notify('资产已恢复', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleUploadGlobal = async (e) => {
		const file = e.target.files?.[0];
		if (!file) return;
		setBusy('uploadGlobal');
		try {
			await uploadFile(file, { scope: 'global' });
			await loadAssets();
			notify(`已上传到全局资产：${file.name}`, 'pass');
		} catch (err) {
			notify(err.message, 'fail');
		} finally {
			setBusy('');
			if (fileRef.current) fileRef.current.value = '';
		}
	};

	const rawList = tab === 'pool' ? poolItems : tab === 'global' ? globalItems : trashItems;
	const list = React.useMemo(() => {
		const q = search.trim().toLowerCase();
		return rawList.filter((item) => {
			if (tab === 'pool' && kindFilter !== 'all' && item.kind !== kindFilter) return false;
			if (!q) return true;
			const copyPath = toArray(item.copies).map((c) => c.path).join(' ');
			return `${item.name || ''} ${item.path || ''} ${copyPath} ${item.original_path || ''}`.toLowerCase().includes(q);
		});
	}, [rawList, tab, kindFilter, search]);

	const providerLabel = (item) => {
		if (item.provider === 'jsdesign') return '即时设计';
		if (item.provider === 'pixso' || item.mcp) return 'Pixso';
		return '';
	};

	return h('div', null,
		h(KpiStrip, {
			items: [
				{ label: '资产池条目', value: poolItems.length, delta: '跨项目文档/信号/设计稿' },
				{ label: '全局共享资产', value: globalItems.length, delta: 'global 目录' },
				{ label: '回收站', value: trashItems.length, delta: '可一键恢复' },
				{ label: '当前目标项目', value: projects.find((p) => p.id === projectId)?.name || '未选', delta: moduleId || '—', tone: projectId ? 'pass' : 'muted' }
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '全局资产库'),
				h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
					h('input', { ref: fileRef, type: 'file', style: { display: 'none' }, onChange: handleUploadGlobal }),
					h('button', { type: 'button', className: 'cts-btn', disabled: busy === 'uploadGlobal', onClick: () => fileRef.current?.click() },
						busy === 'uploadGlobal' ? '上传中…' : '+ 上传全局资产'
					),
					h('button', { type: 'button', className: 'cts-btn', onClick: loadAssets }, '刷新'),
					projectId ? h('button', { type: 'button', className: 'cts-btn primary', onClick: () => navigate('materials') }, '返回工位 1') : null
				)
			),

			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, gap: 10, flexWrap: 'wrap' } },
				h('div', { className: 'cts-subtabs' },
					h('button', { type: 'button', className: `cts-subtab${tab === 'pool' ? ' active' : ''}`, onClick: () => setTab('pool') }, `资产池 (${poolItems.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'global' ? ' active' : ''}`, onClick: () => setTab('global') }, `全局共享 (${globalItems.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'trash' ? ' active' : ''}`, onClick: () => setTab('trash') }, `回收站 (${trashItems.length})`)
				),
				h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
					tab === 'pool' ? h('select', { className: 'cts-select', style: { width: 130 }, value: kindFilter, onChange: (e) => setKindFilter(e.target.value) },
						h('option', { value: 'all' }, '全部类型'),
						h('option', { value: 'prd' }, '需求文档'),
						h('option', { value: 'signal' }, '信号/协议'),
						h('option', { value: 'design' }, '设计稿')
					) : null,
					h('input', { className: 'cts-input', style: { width: 220 }, value: search, onChange: (e) => setSearch(e.target.value), placeholder: '搜索文件名 / 路径…' })
				)
			),

			loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 120 } }))
				: !list.length ? h(EmptyState, {
					title: tab === 'pool' ? '资产池暂无匹配条目' : tab === 'global' ? '全局共享目录为空' : '回收站为空',
					detail: '在任意项目上传、从 Pixso/即时设计导入，或直接点击右上角上传全局资产，都会汇总到这里。'
				}) : h('div', { className: 'cts-table-wrap' },
					h('table', { className: 'cts-table' },
						h('thead', null,
							h('tr', null,
								h('th', null, '资产名称 / 路径'),
								h('th', null, '来源与关联'),
								h('th', { style: { textAlign: 'right' } }, '操作')
							)
						),
						h('tbody', null,
							list.slice(0, 200).map((item, idx) => {
								const copy = toArray(item.copies)[0] || item;
								const prov = providerLabel(item);
								const itemKey = item.id || item.trash || copy.path || item.path || idx;
								return h('tr', { key: itemKey },
									h('td', null,
										h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
											h('span', { style: { fontWeight: 500 } }, item.name || item.original_path || copy.path || item.path),
											prov ? h('span', { className: 'cts-badge accent' }, prov) : null,
											item.kind ? h('span', { className: 'cts-badge' }, item.kind) : null
										),
										h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)', marginTop: 2 } },
											copy.path || item.original_path || item.path || ''
										)
									),
									h('td', null,
										h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
											h('span', { className: 'cts-badge' }, copy.storage || item.scope || 'pool'),
											toArray(item.projects).slice(0, 3).map((p) => h('span', { key: p.id, className: 'cts-badge pass' }, p.name || p.id))
										)
									),
									h('td', { style: { textAlign: 'right' } },
										tab === 'pool'
											? h('button', {
												type: 'button',
												className: 'cts-btn sm primary',
												disabled: !projectId || busy === (item.id || copy.path || item.path),
												onClick: () => handleImportToModule(item)
											}, '分配到当前模块')
											: tab === 'trash'
												? h('button', {
													type: 'button',
													className: 'cts-btn sm',
													disabled: busy === (item.trash || item.path),
													onClick: () => handleRestore(item)
												}, '恢复')
												: h('span', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, '全局生效')
									)
								);
							})
						)
					)
				)
		)
	);
}
