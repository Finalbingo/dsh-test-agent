import { apiCall, toArray, uploadFile } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';

const fmtSize = (bytes) => bytes ? (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`) : '';

function isDesignAsset(asset) {
	return Boolean(asset && (
		asset.dir === 'design' || asset.mcp || asset.storage === 'mcp-project' ||
		/design|设计|pixso|原型|画板/i.test(String(asset.kind || '')) ||
		/\.(pix|fig|sketch|png|jpe?g|webp|svg)$/i.test(String(asset.name || ''))
	));
}

function isSignalAsset(asset) {
	return Boolean(asset && !isDesignAsset(asset) && (
		asset.dir === 'signals' ||
		/信号|矩阵|dbc|协议/i.test(String(asset.kind || '')) ||
		/\.(xlsx|dbc|arxml|ldf)$/i.test(String(asset.name || ''))
	));
}

function isPrdAsset(asset) {
	return Boolean(asset && !isDesignAsset(asset) && (
		asset.dir === 'prd' ||
		/prd|需求|文档/i.test(String(asset.kind || '')) ||
		/\.(pdf|docx?|md|markdown|txt)$/i.test(String(asset.name || ''))
	));
}

function canPreviewAsset(asset) {
	return isDesignAsset(asset) || isSignalAsset(asset) || isPrdAsset(asset);
}

function AssetPreviewView({ kind, assets, initialAsset, projectId, onBack }) {
	const [activeId, setActiveId] = React.useState(initialAsset?.id || assets[0]?.id || '');
	const [sideQuery, setSideQuery] = React.useState('');
	const [contentQuery, setContentQuery] = React.useState('');
	const [pdfView, setPdfView] = React.useState('native'); // native | text
	const [matrixMode, setMatrixMode] = React.useState('matrix'); // matrix | sheets
	const [activeSheet, setActiveSheet] = React.useState('');
	const [sheetPage, setSheetPage] = React.useState(1);
	const [loading, setLoading] = React.useState(false);
	const [err, setErr] = React.useState('');
	const [data, setData] = React.useState(null);

	const activeAsset = assets.find((a) => (a.id || a.path) === activeId) || assets[0] || null;

	const resolvePreviewPayload = (asset) => {
		if (!asset) return null;
		const copies = toArray(asset.copies);
		const projCopy = (projectId ? copies.find((c) => (c.project_id || c.project) === projectId) : null)
			|| copies.find((c) => (c.project_id || c.project) && c.storage !== 'inbox');
		if (projCopy) {
			return { scope: 'project', project: projCopy.project_id || projCopy.project, path: projCopy.path || asset.path || `${asset.dir || kind}/${asset.name}` };
		}
		if (asset.scope === 'global') {
			return { scope: 'global', path: asset.path || asset.name };
		}
		const inboxCopy = copies.find((c) => c.storage === 'inbox');
		return { scope: 'pool', path: inboxCopy?.path || asset.path || `${asset.dir || kind}/${asset.name}` };
	};

	React.useEffect(() => {
		setContentQuery('');
		setPdfView('native');
		setMatrixMode('matrix');
		setActiveSheet('');
		setSheetPage(1);
	}, [activeId]);

	React.useEffect(() => {
		if (!activeAsset) { setData(null); return; }
		const payload = resolvePreviewPayload(activeAsset);
		if (!payload) return;
		let alive = true;
		setLoading(true);
		setErr('');
		apiCall('assets.preview', {
			...payload,
			mode: kind === 'signals' && matrixMode === 'sheets' ? 'sheets' : 'auto',
			sheet: activeSheet || undefined,
			page: sheetPage
		})
			.then((res) => { if (alive) setData(res); })
			.catch((e) => { if (alive) { setErr(e.message || '预览加载失败'); setData(null); } })
			.finally(() => { if (alive) setLoading(false); });
		return () => { alive = false; };
	}, [activeId, matrixMode, activeSheet, sheetPage]);

	const filteredSide = assets.filter((a) => !sideQuery.trim() || String(a.name || a.path || '').toLowerCase().includes(sideQuery.trim().toLowerCase()));
	const q = contentQuery.trim().toLowerCase();

	const renderContent = () => {
		if (loading) return h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 220 } }));
		if (err) return h('div', { className: 'cts-empty', style: { color: 'var(--state-fail)' } }, err);
		if (!data) return h('div', { className: 'cts-empty' }, '请在左侧选择一个文件');

		if (data.kind === 'pdf' && pdfView === 'native' && data.fileUrl) {
			return h('div', { className: 'cts-panel', style: { height: '72vh' } },
				h('iframe', { src: data.fileUrl, title: data.name || 'PDF 预览', style: { width: '100%', height: '100%', border: 0 } })
			);
		}
		if (data.kind === 'markdown') {
			const lines = String(data.text || '').split('\n');
			const shown = q ? lines.filter((l) => l.toLowerCase().includes(q)).join('\n') : String(data.text || '');
			return h('div', { className: 'cts-panel', style: { padding: 18, maxHeight: '72vh', overflowY: 'auto' } },
				h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'var(--font-body)', fontSize: 13, lineHeight: 1.65 } }, shown || '未匹配到内容')
			);
		}
		if (data.kind === 'blocks' || (data.kind === 'pdf' && pdfView === 'text')) {
			const allBlocks = toArray(data.blocks);
			const shown = q ? allBlocks.filter((b) => String(b.text || '').toLowerCase().includes(q)) : allBlocks;
			return h('div', { className: 'cts-panel', style: { padding: 18, maxHeight: '72vh', overflowY: 'auto' } },
				!shown.length ? h('div', { style: { color: 'var(--ink-secondary)' } }, q ? '未找到包含该关键词的段落' : '该文档未提取到文本（若为扫描版 PDF，请切回「原版 PDF」查看）')
					: shown.slice(0, 800).map((b, idx) => h(b.kind === 'heading' ? ((b.level || 1) <= 2 ? 'h3' : 'h4') : 'p', {
						key: idx,
						style: { margin: '0 0 8px', fontWeight: b.kind === 'heading' ? 600 : 400 }
					}, b.text))
			);
		}
		if (data.kind === 'matrix') {
			const allSigs = toArray(data.signals);
			const filtered = q
				? allSigs.filter((s) => [s.message, s.message_id, s.transmitter, s.name, s.description, s.valueDesc].some((v) => String(v || '').toLowerCase().includes(q)))
				: allSigs;
			return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
				h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
					h('span', { className: 'cts-badge accent' }, `报文 ${data.messagesCount || 0}`),
					h('span', { className: 'cts-badge' }, `信号 ${data.totalSignals || allSigs.length}`),
					q ? h('span', { className: 'cts-badge pass' }, `命中 ${filtered.length} 条`) : null
				),
				h('div', { className: 'cts-table-wrap', style: { maxHeight: '66vh', overflowY: 'auto' } },
					h('table', { className: 'cts-table' },
						h('thead', null, h('tr', null,
							h('th', null, '报文 / ID'), h('th', null, '发送方'), h('th', null, '信号名'),
							h('th', null, '中文描述'), h('th', null, '范围 / 初始值'), h('th', null, '枚举值表')
						)),
						h('tbody', null, filtered.slice(0, 250).map((s, idx) => h('tr', { key: `${s.message_id}-${s.name}-${idx}` },
							h('td', null, h('div', { style: { fontWeight: 600 } }, s.message || '—'), h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, s.message_id || '')),
							h('td', { className: 'font-mono', style: { fontSize: 11.5 } }, s.transmitter || '—'),
							h('td', { className: 'font-mono', style: { fontSize: 11.5, color: 'var(--accent)' } }, s.name || '—'),
							h('td', null, s.description || '—'),
							h('td', { className: 'font-mono', style: { fontSize: 11 } }, s.range || s.initValue || '—'),
							h('td', { style: { fontSize: 11.5, maxWidth: 260 } }, s.valueDesc || '—')
						)))
					)
				)
			);
		}
		if (data.kind === 'sheets') {
			const totalPages = Math.max(1, data.totalPages || 1);
			const rows = toArray(data.rows);
			const filteredRows = q ? rows.filter((r) => toArray(r).some((c) => String(c ?? '').toLowerCase().includes(q))) : rows;
			return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
				h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 } },
					h('div', { className: 'cts-subtabs' }, toArray(data.sheetNames).map((sn) => h('button', {
						key: sn, type: 'button',
						className: `cts-subtab${data.activeSheet === sn ? ' active' : ''}`,
						onClick: () => { setActiveSheet(sn); setSheetPage(1); }
					}, sn))),
					h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
						h('span', { className: 'font-mono tnum', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, `第 ${data.page}/${totalPages} 页 · 共 ${data.totalRows} 行`),
						h('button', { type: 'button', className: 'cts-btn sm', disabled: sheetPage <= 1, onClick: () => setSheetPage((p) => Math.max(1, p - 1)) }, '上一页'),
						h('button', { type: 'button', className: 'cts-btn sm', disabled: sheetPage >= totalPages, onClick: () => setSheetPage((p) => Math.min(totalPages, p + 1)) }, '下一页')
					)
				),
				h('div', { className: 'cts-table-wrap', style: { maxHeight: '64vh', overflow: 'auto' } },
					h('table', { className: 'cts-table' },
						h('tbody', null, filteredRows.map((row, rIdx) => h('tr', { key: rIdx },
							toArray(row).slice(0, 18).map((cell, cIdx) => h(rIdx === 0 && sheetPage === 1 ? 'th' : 'td', { key: cIdx, style: { maxWidth: 240, fontSize: 12 } }, String(cell ?? '')))
						)))
					)
				)
			);
		}
		return h('div', { className: 'cts-empty' }, data.message || '暂不支持在线预览该格式');
	};

	return h('main', { className: 'cts-main' },
		h('div', { className: 'cts-section-head' },
			h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
				h('button', { type: 'button', className: 'cts-btn', onClick: onBack }, '← 返回资产库'),
				h('h2', { className: 'cts-h2' }, activeAsset?.name || '资产预览'),
				data?.bytes ? h('span', { className: 'cts-badge' }, fmtSize(data.bytes)) : null
			),
			h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
				data?.kind === 'pdf' ? h('div', { className: 'cts-subtabs' },
					h('button', { type: 'button', className: `cts-subtab${pdfView === 'native' ? ' active' : ''}`, onClick: () => setPdfView('native') }, '原版 PDF'),
					h('button', { type: 'button', className: `cts-subtab${pdfView === 'text' ? ' active' : ''}`, onClick: () => setPdfView('text') }, '结构化阅读')
				) : null,
				kind === 'signals' && data?.ext === '.xlsx' && toArray(data?.sheetNames).length > 0 && (data?.kind === 'matrix' || data?.hasMatrix) ? h('div', { className: 'cts-subtabs' },
					h('button', { type: 'button', className: `cts-subtab${data?.kind === 'matrix' ? ' active' : ''}`, onClick: () => setMatrixMode('matrix') }, '结构化信号'),
					h('button', { type: 'button', className: `cts-subtab${data?.kind === 'sheets' ? ' active' : ''}`, onClick: () => setMatrixMode('sheets') }, '原始 Sheet')
				) : null,
				!(data?.kind === 'pdf' && pdfView === 'native') ? h('input', {
					className: 'cts-input',
					style: { width: 220 },
					value: contentQuery,
					onChange: (e) => setContentQuery(e.target.value),
					placeholder: kind === 'signals' ? '搜信号名 / 0xID / 描述…' : '搜文档关键词…'
				}) : null
			)
		),
		h('div', { style: { display: 'grid', gridTemplateColumns: '260px minmax(0, 1fr)', gap: 16, alignItems: 'start' } },
			h('div', { className: 'cts-panel' },
				h('div', { className: 'cts-panel-head' },
					h('input', { className: 'cts-input', value: sideQuery, onChange: (e) => setSideQuery(e.target.value), placeholder: `筛选 (${assets.length})…` })
				),
				h('div', { style: { maxHeight: '66vh', overflowY: 'auto' } },
					filteredSide.map((a) => {
						const aid = a.id || a.path;
						const active = (activeAsset?.id || activeAsset?.path) === aid;
						return h('button', {
							key: aid, type: 'button',
							style: {
								width: '100%', textAlign: 'left', padding: '10px 12px', border: 0,
								borderBottom: '1px solid var(--border-hair)',
								background: active ? 'var(--accent-soft)' : 'transparent',
								cursor: 'pointer'
							},
							onClick: () => setActiveId(aid)
						},
							h('div', { style: { fontWeight: active ? 600 : 500, fontSize: 12.5, wordBreak: 'break-all' } }, a.name || a.path),
							h('div', { className: 'font-mono', style: { fontSize: 10.5, color: 'var(--ink-secondary)', marginTop: 2 } }, fmtSize(a.bytes) || a.kind || '')
						);
					})
				)
			),
			h('div', null, renderContent())
		)
	);
}

function DesignPreviewView({ asset, onBack, notify }) {
	const copy = toArray(asset?.copies).find((c) => c.project_id) || toArray(asset?.copies)[0] || {};
	const targetProject = copy.project_id || '__pool__';
	const [sources, setSources] = React.useState([]);
	const [loading, setLoading] = React.useState(true);
	const [selectedNode, setSelectedNode] = React.useState(null);
	const [imgUrl, setImgUrl] = React.useState('');
	const [imgBusy, setImgBusy] = React.useState(false);
	const [imgErr, setImgErr] = React.useState('');

	React.useEffect(() => {
		setLoading(true);
		apiCall('design.layerPages', { project: targetProject })
			.then((res) => setSources(toArray(res?.sources)))
			.catch((e) => notify(e.message || '读取设计稿画板失败', 'fail'))
			.finally(() => setLoading(false));
	}, [targetProject, notify]);

	const loadBoardImage = async (sourceId, nodeId, name) => {
		setSelectedNode({ sourceId, nodeId, name });
		setImgUrl('');
		setImgErr('');
		setImgBusy(true);
		try {
			const res = await apiCall('design.renderNodes', { project: targetProject, source: sourceId, nodes: [nodeId] });
			const first = toArray(res?.images)[0] || res?.rendered?.[nodeId] || res?.files?.[0];
			const url = first?.url || first?.fileUrl || (first?.file ? `/cts/api/file?project=${encodeURIComponent(targetProject)}&path=${encodeURIComponent(first.file)}` : '');
			if (url) setImgUrl(url);
			else setImgErr(res?.errors?.[0]?.message || '画板尚未缓存或导出失败');
		} catch (e) {
			setImgErr(e.message || '画板渲染失败');
		} finally {
			setImgBusy(false);
		}
	};

	return h('main', { className: 'cts-main' },
		h('div', { className: 'cts-section-head' },
			h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
				h('button', { type: 'button', className: 'cts-btn', onClick: onBack }, '← 返回资产库'),
				h('h2', { className: 'cts-h2' }, `设计稿画板 · ${asset?.name || ''}`)
			)
		),
		loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 220 } }))
			: !sources.length ? h(EmptyState, { title: '未索引到画板数据', detail: '该设计稿可能尚未导入画板结构，可在工位 1 重新导入或补图。' })
				: h('div', { className: 'cts-split' },
					h('div', { className: 'cts-panel', style: { maxHeight: '72vh', overflowY: 'auto', padding: 12 } },
						sources.map((src) => h('div', { key: src.id, style: { marginBottom: 14 } },
							h('div', { style: { fontWeight: 600, fontSize: 12.5, marginBottom: 6 } }, src.name || src.id),
							toArray(src.pages).map((pg) => h('div', { key: pg.id, style: { marginBottom: 8, paddingLeft: 8, borderLeft: '1px solid var(--border-hair)' } },
								h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 4 } }, pg.name),
								h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
									toArray(pg.boards || pg.children).map((bd) => h('button', {
										key: bd.id, type: 'button',
										className: `cts-btn sm${selectedNode?.nodeId === bd.id ? ' primary' : ''}`,
										onClick: () => loadBoardImage(src.id, bd.id, bd.name)
									}, bd.name || bd.id))
								)
							))
						))
					),
					h('div', { className: 'cts-inspector' },
						h('div', { className: 'cts-panel-head' },
							h('span', { className: 'cts-panel-title' }, selectedNode?.name || '画板预览'),
							selectedNode ? h('button', { type: 'button', className: 'cts-btn sm', disabled: imgBusy, onClick: () => loadBoardImage(selectedNode.sourceId, selectedNode.nodeId, selectedNode.name) }, '重新补图') : null
						),
						h('div', { className: 'cts-inspector-body' },
							!selectedNode ? h('div', { style: { color: 'var(--ink-secondary)' } }, '点击左侧任意画板查看高清渲染图。')
								: imgBusy ? h('div', { className: 'cts-skeleton', style: { height: 240 } })
									: imgErr ? h('div', { className: 'cts-badge fail' }, imgErr)
										: imgUrl ? h('img', { src: imgUrl, alt: selectedNode.name, style: { width: '100%', maxHeight: '60vh', objectFit: 'contain', background: '#fff', border: '1px solid var(--border-hair)' } }) : null
						)
					)
				)
	);
}

export function AssetCenterPage() {
	const { projectId, moduleId, projects, currentProject, navigate, notify, bumpRevision, setConfirmModal } = useWorkspace();

	const [poolItems, setPoolItems] = React.useState([]);
	const [globalItems, setGlobalItems] = React.useState([]);
	const [trashItems, setTrashItems] = React.useState([]);
	const [tab, setTab] = React.useState('pool'); // pool | global | trash
	const [kindFilter, setKindFilter] = React.useState('all');
	const [search, setSearch] = React.useState('');
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');
	const [previewState, setPreviewState] = React.useState(null); // { type: 'doc'|'design', kind, asset }
	const fileRef = React.useRef(null);

	const hasModuleContext = Boolean(projectId && moduleId);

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
			setTrashItems([...toArray(projTrashRes?.items), ...toArray(globalTrashRes?.items)]);
		} catch (e) {
			notify(e.message || '加载资产库失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, notify]);

	React.useEffect(() => { loadAssets(); }, [loadAssets]);

	const openPreview = (asset) => {
		if (isDesignAsset(asset)) {
			setPreviewState({ type: 'design', asset });
		} else {
			setPreviewState({ type: 'doc', kind: isSignalAsset(asset) ? 'signals' : 'prd', asset });
		}
	};

	const handleImportToModule = async (item) => {
		const targetMod = moduleId || currentProject?.modules?.[0]?.id;
		if (!projectId || !targetMod) {
			notify('请先进入具体项目与模块后再分配', 'warn');
			return;
		}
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
			notify(`已分配到模块：${item.name || copy.path || item.path}`, 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleTrash = (item) => {
		const copy = toArray(item.copies).find((c) => c.project_id) || item;
		if (!copy.project_id && item.scope !== 'global') {
			notify('收件箱暂不支持直接删除', 'warn');
			return;
		}
		setConfirmModal({
			title: '移入回收站',
			message: `确认将「${item.name || copy.path}」移入回收站？移入后可随时恢复。`,
			danger: true,
			confirmLabel: '移入回收站',
			onConfirm: async () => {
				try {
					await apiCall('assets.trash', {
						scope: item.scope === 'global' ? 'global' : 'project',
						project: copy.project_id || undefined,
						path: copy.path || item.path
					});
					await loadAssets();
					notify('已移入回收站', 'pass');
				} catch (e) {
					notify(e.message, 'fail');
				}
			}
		});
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
			if (tab === 'pool' && kindFilter !== 'all') {
				if (kindFilter === 'design' && !isDesignAsset(item)) return false;
				if (kindFilter === 'signals' && !isSignalAsset(item)) return false;
				if (kindFilter === 'prd' && !isPrdAsset(item)) return false;
			}
			if (!q) return true;
			const copyPath = toArray(item.copies).map((c) => c.path).join(' ');
			return `${item.name || ''} ${item.path || ''} ${copyPath} ${item.original_path || ''}`.toLowerCase().includes(q);
		});
	}, [rawList, tab, kindFilter, search]);

	if (previewState?.type === 'doc') {
		const sameKind = rawList.filter((a) => (previewState.kind === 'signals' ? isSignalAsset(a) : isPrdAsset(a)));
		return h(AssetPreviewView, {
			kind: previewState.kind,
			assets: sameKind.length ? sameKind : [previewState.asset],
			initialAsset: previewState.asset,
			projectId,
			onBack: () => setPreviewState(null)
		});
	}

	if (previewState?.type === 'design') {
		return h(DesignPreviewView, {
			asset: previewState.asset,
			onBack: () => setPreviewState(null),
			notify
		});
	}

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
				{ label: '浏览模式', value: hasModuleContext ? '模块上下文' : '全局浏览', delta: hasModuleContext ? (projects.find((p) => p.id === projectId)?.name || '') : '点击任意资产直接预览', tone: 'pass' }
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
					hasModuleContext ? h('button', { type: 'button', className: 'cts-btn primary', onClick: () => navigate('materials') }, '返回工位 1') : null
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
						h('option', { value: 'signals' }, '信号/协议'),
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
								h('th', null, '资产名称 / 路径（点击可预览）'),
								h('th', null, '归属与来源'),
								h('th', { style: { textAlign: 'right' } }, '操作')
							)
						),
						h('tbody', null,
							list.slice(0, 200).map((item, idx) => {
								const copy = toArray(item.copies)[0] || item;
								const prov = providerLabel(item);
								const itemKey = item.id || item.trash || copy.path || item.path || idx;
								const previewable = tab !== 'trash' && canPreviewAsset(item);
								const hasProjCopy = toArray(item.copies).some((c) => c.project_id) || item.scope === 'global';
								return h('tr', { key: itemKey },
									h('td', null,
										h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
											previewable
												? h('button', {
													type: 'button',
													style: { border: 0, background: 'transparent', padding: 0, cursor: 'pointer', fontWeight: 600, color: 'var(--accent)', textAlign: 'left', font: 'inherit' },
													onClick: () => openPreview(item)
												}, item.name || copy.path || item.path)
												: h('span', { style: { fontWeight: 500 } }, item.name || item.original_path || copy.path || item.path),
											prov ? h('span', { className: 'cts-badge accent' }, prov) : null,
											item.kind ? h('span', { className: 'cts-badge' }, item.kind) : null,
											item.bytes ? h('span', { className: 'font-mono', style: { fontSize: 10.5, color: 'var(--ink-secondary)' } }, fmtSize(item.bytes)) : null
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
									h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
										tab === 'trash'
											? h('button', { type: 'button', className: 'cts-btn sm primary', disabled: busy === (item.trash || item.path), onClick: () => handleRestore(item) }, '恢复')
											: h('div', { style: { display: 'inline-flex', gap: 6 } },
												previewable ? h('button', { type: 'button', className: 'cts-btn sm primary', onClick: () => openPreview(item) }, '预览') : null,
												hasModuleContext ? h('button', {
													type: 'button', className: 'cts-btn sm',
													disabled: busy === (item.id || copy.path || item.path),
													onClick: () => handleImportToModule(item)
												}, '分配到当前模块') : null,
												hasProjCopy ? h('button', { type: 'button', className: 'cts-btn sm danger', onClick: () => handleTrash(item) }, '删除') : null
											)
									)
								);
							})
						)
					)
				)
		)
	);
}
