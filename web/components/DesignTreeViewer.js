import { apiCall, fileUrl, toArray } from '../api/rpc.js';
import { EmptyState } from './ui.js';

const NODE_ICONS = {
	FRAME: '▣',
	GROUP: '▾',
	TEXT: 'T',
	RECTANGLE: '▭',
	VECTOR: '◇',
	INSTANCE: '◈',
	SYMBOL: '◆',
	MASK: '▨'
};

export function DesignTreeViewer({ projectId, moduleId = '', title = 'UI 设计稿树状预览', onBack, notify }) {
	const [sources, setSources] = React.useState([]);
	const [loading, setLoading] = React.useState(true);
	const [openSources, setOpenSources] = React.useState({});
	const [openNodes, setOpenNodes] = React.useState({});
	const [childrenMap, setChildrenMap] = React.useState({});
	const [sel, setSel] = React.useState(null); // { source, id, name, node }
	const [nodeInfo, setNodeInfo] = React.useState(null);
	const [images, setImages] = React.useState({});
	const [renderBusy, setRenderBusy] = React.useState(false);
	const [renderErr, setRenderErr] = React.useState('');
	const [renderAllBusy, setRenderAllBusy] = React.useState(false);
	const [searchQuery, setSearchQuery] = React.useState('');
	const [searchHits, setSearchHits] = React.useState([]);

	const loadSources = React.useCallback(async () => {
		setLoading(true);
		try {
			const res = await apiCall('design.layerPages', { project: projectId, module: moduleId || undefined });
			const list = toArray(res?.sources);
			setSources(list);
			const open = {};
			for (const s of list) open[s.id] = true;
			setOpenSources(open);
		} catch (e) {
			notify?.(e.message || '读取设计稿图层树失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => { loadSources(); }, [loadSources]);

	const loadChildren = async (sourceId, nodeId) => {
		const key = `${sourceId}::${nodeId}`;
		if (childrenMap[key]) return;
		try {
			const res = await apiCall('design.layerChildren', {
				project: projectId,
				module: moduleId || undefined,
				parent: nodeId,
				source: sourceId
			});
			setChildrenMap((prev) => ({ ...prev, [key]: toArray(res?.children) }));
		} catch {
			// ignore
		}
	};

	const renderNodeImage = React.useCallback(async (sourceId, nodeId) => {
		const key = `${sourceId}::${nodeId}`;
		setRenderErr('');
		setRenderBusy(true);
		try {
			const res = await apiCall('design.renderNodes', {
				project: projectId,
				module: moduleId || undefined,
				source: sourceId,
				nodes: [nodeId]
			});
			const file = res?.rendered?.[nodeId] || toArray(res?.images)[0]?.file;
			if (file) {
				setImages((prev) => ({ ...prev, [key]: file }));
			} else {
				setRenderErr(res?.failed?.[nodeId] || '该节点暂无缓存截图，可点击右上角重新渲染');
			}
		} catch (e) {
			setRenderErr(e.message || '渲染节点截图失败');
		} finally {
			setRenderBusy(false);
		}
	}, [projectId, moduleId]);

	const selectNode = (sourceId, node) => {
		setSel({ source: sourceId, id: node.id, name: node.name || node.id, node });
		setNodeInfo(null);
		apiCall('design.nodeInfo', {
			project: projectId,
			module: moduleId || undefined,
			id: node.id,
			source: sourceId
		}).then((res) => setNodeInfo(res)).catch(() => {});

		const key = `${sourceId}::${node.id}`;
		if (!images[key] && node.type !== 'PAGE') {
			renderNodeImage(sourceId, node.id);
		} else {
			setRenderErr('');
		}
	};

	const toggleNode = (sourceId, node) => {
		const key = `${sourceId}::${node.id}`;
		const next = !openNodes[key];
		setOpenNodes((prev) => ({ ...prev, [key]: next }));
		if (next) loadChildren(sourceId, node.id);
	};

	const handleRenderAll = async () => {
		setRenderAllBusy(true);
		try {
			await apiCall('design.cachePreviews', { project: projectId, module: moduleId || undefined });
			notify?.('已触发全量画板补图任务', 'pass');
			if (sel) await renderNodeImage(sel.source, sel.id);
		} catch (e) {
			notify?.(e.message || '补图失败', 'fail');
		} finally {
			setRenderAllBusy(false);
		}
	};

	const handleSearch = async () => {
		if (!searchQuery.trim()) { setSearchHits([]); return; }
		try {
			const res = await apiCall('design.search', {
				project: projectId,
				module: moduleId || undefined,
				query: searchQuery.trim(),
				limit: 30
			});
			setSearchHits(toArray(res?.results));
		} catch (e) {
			notify?.(e.message, 'warn');
		}
	};

	const renderTreeChild = (sourceId, child, depth) => {
		const key = `${sourceId}::${child.id}`;
		const isOpen = Boolean(openNodes[key]);
		const kids = childrenMap[key] || [];
		const isSel = sel && sel.source === sourceId && sel.id === child.id;
		const icon = NODE_ICONS[child.type] || '·';

		return h('div', { key },
			h('div', {
				onClick: () => {
					selectNode(sourceId, child);
					if (child.hasChildren) toggleNode(sourceId, child);
				},
				style: {
					display: 'flex',
					alignItems: 'center',
					gap: 6,
					padding: '5px 8px',
					paddingLeft: 10 + depth * 14,
					cursor: 'pointer',
					fontSize: 12,
					borderBottom: '1px solid rgba(27,29,33,0.05)',
					background: isSel ? 'var(--accent-soft)' : 'transparent',
					fontWeight: isSel ? 600 : 400
				}
			},
				h('span', { className: 'font-mono', style: { width: 12, color: 'var(--ink-secondary)', flexShrink: 0 } },
					child.hasChildren ? (isOpen ? '▾' : '▸') : ' '
				),
				h('span', { className: 'font-mono', style: { color: 'var(--accent)', fontSize: 11, flexShrink: 0 } }, icon),
				h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: child.name },
					child.name || `(${String(child.type || 'node').toLowerCase()})`
				),
				(child.width || child.height) ? h('span', { className: 'font-mono tnum', style: { fontSize: 10.5, color: 'var(--ink-secondary)', flexShrink: 0 } },
					`${Math.round(child.width || 0)}×${Math.round(child.height || 0)}`
				) : null
			),
			isOpen && kids.length ? kids.map((k) => renderTreeChild(sourceId, k, depth + 1)) : null
		);
	};

	const selKey = sel ? `${sel.source}::${sel.id}` : '';
	const selImageFile = selKey ? images[selKey] : '';

	return h('main', { className: 'cts-main' },
		h('div', { className: 'cts-section-head' },
			h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
				onBack ? h('button', { type: 'button', className: 'cts-btn', onClick: onBack }, '← 返回') : null,
				h('h2', { className: 'cts-h2' }, title)
			),
			h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
				h('input', {
					className: 'cts-input',
					style: { width: 200 },
					value: searchQuery,
					onChange: (e) => setSearchQuery(e.target.value),
					onKeyDown: (e) => { if (e.key === 'Enter') handleSearch(); },
					placeholder: '搜索图层/控件名称…'
				}),
				h('button', { type: 'button', className: 'cts-btn', onClick: handleSearch }, '搜控件'),
				h('button', { type: 'button', className: 'cts-btn primary', disabled: renderAllBusy, onClick: handleRenderAll },
					renderAllBusy ? '补图中…' : '补齐全部画板图'
				)
			)
		),

		searchHits.length ? h('div', { className: 'cts-panel', style: { padding: 10, marginBottom: 14 } },
			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } },
				h('span', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `搜索命中 ${searchHits.length} 个控件`),
				h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setSearchHits([]) }, '收起')
			),
			h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
				searchHits.map((hit, idx) => {
					const nodeId = String(hit.entity_id || '').split('::').at(-1);
					return h('button', {
						key: hit.entity_id || idx,
						type: 'button',
						className: 'cts-btn sm',
						onClick: () => selectNode(hit.logical_file_id, { id: nodeId, name: hit.name || nodeId, type: hit.type || 'FRAME' })
					}, hit.name || nodeId);
				})
			)
		) : null,

		loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 260 } }))
			: !sources.length ? h(EmptyState, {
				title: '暂无已索引的设计稿',
				detail: '请通过即时设计桥接器或 Pixso MCP 导入设计稿后再查看图层树。'
			}) : h('div', { className: 'cts-split' },
				// 左侧：可递归展开的树状图层目录
				h('div', { className: 'cts-panel', style: { maxHeight: '72vh', overflowY: 'auto' } },
					sources.map((src) => {
						const srcOpen = Boolean(openSources[src.id]);
						const prov = src.provider === 'jsdesign' ? '即时设计' : 'Pixso';
						return h('div', { key: src.id, style: { borderBottom: '1px solid var(--border-hair)' } },
							h('div', {
								onClick: () => setOpenSources((prev) => ({ ...prev, [src.id]: !srcOpen })),
								style: { display: 'flex', alignItems: 'center', gap: 8, padding: '9px 12px', cursor: 'pointer', background: 'var(--bg-canvas)', fontWeight: 600 }
							},
								h('span', { className: 'font-mono' }, srcOpen ? '▾' : '▸'),
								h('span', { style: { flex: '1 1 auto' } }, src.name || src.id),
								h('span', { className: 'cts-badge accent' }, prov),
								h('span', { className: 'font-mono tnum', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `${toArray(src.pages).length} 页`)
							),
							srcOpen ? toArray(src.pages).map((pg) => {
								const pgKey = `${src.id}::${pg.id}`;
								const pgOpen = Boolean(openNodes[pgKey]);
								const kids = childrenMap[pgKey] || [];
								return h('div', { key: pgKey },
									h('div', {
										onClick: () => {
											selectNode(src.id, { ...pg, type: 'PAGE' });
											toggleNode(src.id, pg);
										},
										style: {
											display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px 6px 22px',
											cursor: 'pointer', fontSize: 12.5, borderTop: '1px solid rgba(27,29,33,0.06)',
											background: sel?.id === pg.id ? 'var(--accent-soft)' : 'transparent'
										}
									},
										h('span', { className: 'font-mono', style: { color: 'var(--ink-secondary)' } }, pgOpen ? '▾' : '▸'),
										h('span', { className: 'font-mono', style: { color: 'var(--accent)' } }, '▤'),
										h('span', { style: { flex: '1 1 auto', fontWeight: 500 } }, pg.name || pg.id),
										h('span', { className: 'font-mono tnum', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, pg.count ?? '')
									),
									pgOpen && kids.length ? kids.map((c) => renderTreeChild(src.id, c, 2)) : null
								);
							}) : null
						);
					})
				),

				// 右侧：节点信息与高清渲染图预览
				h('div', { className: 'cts-inspector' },
					h('div', { className: 'cts-panel-head' },
						h('span', { className: 'cts-panel-title' }, sel ? sel.name : '节点与画板预览'),
						sel && sel.node?.type !== 'PAGE' ? h('button', {
							type: 'button', className: 'cts-btn sm', disabled: renderBusy,
							onClick: () => renderNodeImage(sel.source, sel.id)
						}, renderBusy ? '渲染中…' : '重新补图') : null
					),
					h('div', { className: 'cts-inspector-body', style: { display: 'flex', flexDirection: 'column', gap: 12 } },
						!sel ? h('div', { style: { color: 'var(--ink-secondary)' } }, '点击左侧树状节点展开子图层，并实时查看对应画板或控件的渲染截图与节点元数据。')
							: h(React.Fragment, null,
								renderBusy ? h('div', { className: 'cts-skeleton', style: { height: 220 } })
									: renderErr ? h('div', { className: 'cts-badge fail' }, renderErr)
										: selImageFile ? h('img', {
											src: fileUrl({ project: projectId, path: selImageFile }),
											alt: sel.name,
											style: { width: '100%', maxHeight: '46vh', objectFit: 'contain', background: '#fff', border: '1px solid var(--border-hair)' }
										}) : h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, '选择具体画板或子图层以加载截图。'),
								h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 } },
									h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } },
										`节点 ID：${sel.id} · 类型：${nodeInfo?.type || sel.node?.type || '—'}`
									),
									nodeInfo?.path ? h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `路径：${nodeInfo.path}`) : null,
									nodeInfo?.text ? h('div', { style: { background: 'var(--bg-canvas)', padding: 8, border: '1px solid var(--border-hair)' } }, `文本内容：${nodeInfo.text}`) : null
								)
							)
					)
				)
			)
	);
}
