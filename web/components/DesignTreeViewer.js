import { apiCall, fileUrl, toArray } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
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

export function DesignTreeViewer({ projectId, moduleId = '', sourceId = '', sourceName = '', title = 'UI 设计稿树状预览', onBack, notify }) {
	const { projects, setConfirmModal } = useWorkspace();
	const [sources, setSources] = React.useState([]);
	const [showAllSources, setShowAllSources] = React.useState(!sourceId);
	const [loading, setLoading] = React.useState(true);
	const [openSources, setOpenSources] = React.useState({});
	const [openNodes, setOpenNodes] = React.useState({});
	const [childrenMap, setChildrenMap] = React.useState({});
	const [sel, setSel] = React.useState(null); // { source, id, name, node, layer }
	const [nodeInfo, setNodeInfo] = React.useState(null);
	const [images, setImages] = React.useState({});
	const [renderBusy, setRenderBusy] = React.useState(false);
	const [renderErr, setRenderErr] = React.useState('');
	const [renderAllBusy, setRenderAllBusy] = React.useState(false);
	const [searchQuery, setSearchQuery] = React.useState('');
	const [searchHits, setSearchHits] = React.useState([]);
	const [previewWidth, setPreviewWidth] = React.useState(0);
	const previewRef = React.useRef(null);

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

	const renderNodeImage = React.useCallback(async (sourceId, boardId) => {
		if (!boardId) return;
		const key = `${sourceId}::${boardId}`;
		setRenderErr('');
		setRenderBusy(true);
		try {
			const res = await apiCall('design.renderNodes', {
				project: projectId,
				module: moduleId || undefined,
				source: sourceId,
				nodes: [boardId]
			});
			const file = res?.rendered?.[boardId] || toArray(res?.images)[0]?.file;
			if (file) {
				setImages((prev) => ({ ...prev, [key]: file }));
			} else {
				setRenderErr(res?.failed?.[boardId] || '该画板暂无缓存截图，可点击右上角重新补图');
			}
		} catch (e) {
			setRenderErr(e.message || '渲染画板截图失败');
		} finally {
			setRenderBusy(false);
		}
	}, [projectId, moduleId]);

	const selectNode = (sourceId, node, layer = null) => {
		const board = layer || (node.type !== 'PAGE' ? node : null);
		setSel({ source: sourceId, id: node.id, name: node.name || node.id, node, layer: board });
		setNodeInfo(null);
		apiCall('design.nodeInfo', {
			project: projectId,
			module: moduleId || undefined,
			id: node.id,
			source: sourceId
		}).then((res) => setNodeInfo(res)).catch(() => {});

		const boardId = board?.id || '';
		const key = boardId ? `${sourceId}::${boardId}` : '';
		if (boardId && !images[key]) {
			renderNodeImage(sourceId, boardId);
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

	const previewId = sel?.layer?.id || (sel?.node?.type !== 'PAGE' ? sel?.id : '');
	const selKey = sel && previewId ? `${sel.source}::${previewId}` : '';
	const selImageFile = selKey ? images[selKey] : '';
	const layer = sel?.layer;
	const unit = sel?.node;
	const hasLayerBounds = Boolean(layer?.width > 0 && layer?.height > 0);

	React.useEffect(() => {
		const el = previewRef.current;
		if (!el || typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(([entry]) => setPreviewWidth(entry.contentRect.width));
		observer.observe(el);
		return () => observer.disconnect();
	}, [selImageFile, hasLayerBounds]);

	const visibleSources = React.useMemo(() => {
		if (showAllSources || (!sourceId && !sourceName)) return sources;
		const exact = sources.filter((s) => s.id === sourceId || (sourceName && s.name === sourceName));
		return exact.length ? exact : sources;
	}, [sources, showAllSources, sourceId, sourceName]);

	const visibleSourceIds = React.useMemo(() => new Set(visibleSources.map((s) => s.id)), [visibleSources]);

	const handleRenderAll = () => {
		const projName = projects?.find((p) => p.id === projectId)?.name;
		const targetDesc = projectId === '__pool__' ? '全局资产池' : (projName || '当前项目');
		const scopeDesc = visibleSources.map((s) => `${s.name || s.id}（${toArray(s.pages).length} 页）`).join('、') || '当前全部设计稿';
		setConfirmModal({
			title: '确认补齐画板截图',
			message: `将在「${targetDesc}」范围触发画板截图缓存，涉及设计稿：${scopeDesc}。是否继续？`,
			confirmLabel: '开始补图',
			onConfirm: async () => {
				setRenderAllBusy(true);
				try {
					const payload = projectId === '__pool__'
						? { scope: 'pool' }
						: { project: projectId, module: moduleId || undefined };
					await apiCall('design.cachePreviews', payload);
					notify?.('已触发画板补图任务', 'pass');
					if (sel && previewId) await renderNodeImage(sel.source, previewId);
				} catch (e) {
					notify?.(e.message || '补图失败', 'fail');
				} finally {
					setRenderAllBusy(false);
				}
			}
		});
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
			const all = toArray(res?.results);
			setSearchHits(showAllSources ? all : all.filter((hit) => !hit.logical_file_id || visibleSourceIds.has(hit.logical_file_id)));
		} catch (e) {
			notify?.(e.message, 'warn');
		}
	};

	const renderTreeChild = (sourceId, child, depth, topLayer = child) => {
		const key = `${sourceId}::${child.id}`;
		const isOpen = Boolean(openNodes[key]);
		const kids = childrenMap[key] || [];
		const isSel = sel && sel.source === sourceId && sel.id === child.id;
		const icon = NODE_ICONS[child.type] || '·';

		return h('div', { key },
			h('div', {
				onClick: () => {
					selectNode(sourceId, child, topLayer);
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
			isOpen && kids.length ? kids.map((k) => renderTreeChild(sourceId, k, depth + 1, topLayer)) : null
		);
	};

	const renderBoardPreview = () => {
		if (!selImageFile) return null;
		const imageUrl = fileUrl({ project: projectId, path: selImageFile });
		const imgEl = h('img', { src: imageUrl, alt: layer?.name || sel?.name || previewId });
		const showSelection = Boolean(hasLayerBounds && unit && layer && unit.id !== layer.id && [unit.x, unit.y, layer.x, layer.y].every(Number.isFinite));

		let labelStyle = null;
		let zoomBox = '';
		let zoomStyle = null;
		if (showSelection) {
			const left = 100 * (unit.x - layer.x) / layer.width;
			const right = 100 * (unit.x + Math.max(1, unit.width) - layer.x) / layer.width;
			const top = 100 * (unit.y - layer.y) / layer.height;
			const bottom = 100 * (unit.y + Math.max(1, unit.height) - layer.y) / layer.height;
			if (right > 0 && left < 100 && bottom > 0 && top < 100) {
				labelStyle = {
					top: `clamp(4px, ${top}%, calc(100% - 24px))`,
					...(right < 50 ? { left: `calc(${right}% + 6px)` } : left > 50 ? { right: `calc(${100 - left}% + 6px)` } : { left: '6px' })
				};
				const isSmallOnScreen = previewWidth > 0
					? (Math.max(unit.width, unit.height) / layer.width) * previewWidth < 56
					: Math.max(unit.width, unit.height) < Math.max(layer.width, layer.height) * 0.25;
				if (isSmallOnScreen) {
					const size = Math.min(layer.width, layer.height, Math.max(28, unit.width * 2.8, unit.height * 2.8));
					const zx = Math.max(layer.x, Math.min(unit.x + (unit.width - size) / 2, layer.x + layer.width - size));
					const zy = Math.max(layer.y, Math.min(unit.y + (unit.height - size) / 2, layer.y + layer.height - size));
					zoomBox = `${zx} ${zy} ${size} ${size}`;
					zoomStyle = left < 50 ? { right: 8 } : { left: 8 };
				}
			}
		}

		const outline = showSelection ? h('rect', {
			x: unit.x, y: unit.y, width: Math.max(1, unit.width), height: Math.max(1, unit.height),
			fill: 'rgba(45, 91, 255, 0.20)', stroke: '#2D5BFF', strokeWidth: 3, vectorEffect: 'non-scaling-stroke'
		}) : null;

		if (!hasLayerBounds) return h('div', { className: 'cts-design-stage' }, imgEl);

		return h('div', {
			ref: previewRef,
			className: 'cts-design-stage',
			style: { width: `min(100%, ${layer.width}px)` }
		},
			imgEl,
			showSelection ? h('svg', {
				className: 'cts-design-overlay',
				'aria-hidden': true,
				viewBox: `${layer.x} ${layer.y} ${layer.width} ${layer.height}`,
				preserveAspectRatio: 'none'
			}, outline) : null,
			labelStyle ? h('span', { className: 'cts-design-label', style: labelStyle, 'aria-hidden': true }, unit.name || unit.type) : null,
			zoomBox ? h('svg', {
				className: 'cts-design-zoom',
				style: zoomStyle,
				viewBox: zoomBox,
				role: 'img',
				'aria-label': `局部放大：${unit.name || unit.type}`
			},
				h('image', { href: imageUrl, x: layer.x, y: layer.y, width: layer.width, height: layer.height, preserveAspectRatio: 'none' }),
				outline
			) : null
		);
	};

	const selectedSource = sources.find((s) => s.id === sel?.source);
	const infoFields = nodeInfo ? [
		['名称', nodeInfo.name || sel?.name || ''],
		['设计稿', selectedSource?.name || ''],
		['类型', nodeInfo.type || nodeInfo.kind || sel?.node?.type || ''],
		['路径', nodeInfo.path || ''],
		['位置', nodeInfo.x !== undefined ? `${Math.round(nodeInfo.x)}, ${Math.round(nodeInfo.y)}` : ''],
		['尺寸', nodeInfo.w !== undefined ? `${Math.round(nodeInfo.w)} × ${Math.round(nodeInfo.h)}` : (nodeInfo.width ? `${Math.round(nodeInfo.width)} × ${Math.round(nodeInfo.height)}` : '')],
		['子节点', nodeInfo.children !== undefined ? String(nodeInfo.children) : ''],
		['文本', nodeInfo.text || ''],
		['字体', nodeInfo.fontSize ? `${nodeInfo.fontFamily || ''} ${Math.round(nodeInfo.fontSize)}px`.trim() : ''],
		['GUID', nodeInfo.id || nodeInfo.nodeId || sel?.id || '']
	].filter((row) => row[1] !== '') : [];

	return h('main', { className: 'cts-main' },
		h('div', { className: 'cts-section-head' },
			h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
				onBack ? h('button', { type: 'button', className: 'cts-btn', onClick: onBack }, '← 返回') : null,
				h('h2', { className: 'cts-h2' }, title),
				sourceId && sources.length > 1 ? h('button', {
					type: 'button', className: 'cts-btn sm',
					onClick: () => setShowAllSources((v) => !v)
				}, showAllSources ? '仅看当前设计稿' : `显示全部 ${sources.length} 份`) : null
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
						title: hit.name || nodeId,
						style: { maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block' },
						onClick: () => selectNode(hit.logical_file_id, { id: nodeId, name: hit.name || nodeId, type: hit.type || 'FRAME' })
					}, hit.name || nodeId);
				})
			)
		) : null,

		loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 260 } }))
			: !visibleSources.length ? h(EmptyState, {
				title: '暂无已索引的设计稿',
				detail: '请通过即时设计桥接器或 Pixso MCP 导入设计稿后再查看图层树。'
			}) : h('div', { className: 'cts-split' },
				h('div', { className: 'cts-panel', style: { maxHeight: '74vh', overflowY: 'auto' } },
					visibleSources.map((src) => {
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
											selectNode(src.id, { ...pg, type: 'PAGE' }, null);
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
									pgOpen && kids.length ? kids.map((c) => renderTreeChild(src.id, c, 2, c)) : null
								);
							}) : null
						);
					})
				),

				h('div', { className: 'cts-inspector' },
					h('div', { className: 'cts-panel-head' },
						h('span', { className: 'cts-panel-title' }, sel ? (layer && unit && unit.id !== layer.id ? `${layer.name} › ${unit.name}` : sel.name) : '画板定位与节点预览'),
						sel && previewId ? h('button', {
							type: 'button', className: 'cts-btn sm', disabled: renderBusy,
							onClick: () => renderNodeImage(sel.source, previewId)
						}, renderBusy ? '渲染中…' : '重新补图') : null
					),
					h('div', { className: 'cts-inspector-body', style: { display: 'flex', flexDirection: 'column', gap: 12 } },
						!sel ? h('div', { style: { color: 'var(--ink-secondary)' } }, '点击左侧树状节点展开子图层：选画板看整图，选子控件会在画板大图上高亮定位框并自动弹出局部放大预览。')
							: h(React.Fragment, null,
								renderBusy ? h('div', { className: 'cts-skeleton', style: { height: 220 } })
									: renderErr ? h('div', { className: 'cts-badge fail', style: { whiteSpace: 'normal' } }, renderErr)
										: selImageFile ? renderBoardPreview()
											: h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, '选择具体画板或子图层以加载画板大图与定位预览。'),
								infoFields.length ? h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 10, display: 'grid', gridTemplateColumns: '64px minmax(0, 1fr)', gap: '4px 10px', fontSize: 11.5 } },
									infoFields.map(([k, v]) => h(React.Fragment, { key: k },
										h('span', { style: { color: 'var(--ink-secondary)' } }, k),
										h('span', { className: 'font-mono', style: { wordBreak: 'break-all' } }, String(v))
									))
								) : null
							)
					)
				)
			)
	);
}
