import { apiCall, toArray, uploadFile, waitDesignPreview } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';
import { DesignTreeViewer } from '../components/DesignTreeViewer.js';
import { MarkdownViewer } from '../components/MarkdownViewer.js';

const fmtSize = (bytes) => bytes ? (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`) : '';

function isDesignAsset(asset) {
	return Boolean(asset && (
		asset.dir === 'design' || asset.mcp || asset.storage === 'mcp-project' ||
		/design|设计|pixso|原型|画板/i.test(String(asset.kind || '')) ||
		/\.(pix|fig|sketch|png|jpe?g|webp|svg)$/i.test(String(asset.name || ''))
	));
}

function isSignalAsset(asset) {
	return Boolean(asset && !isDesignAsset(asset) && !/\.(pdf|docx?|md|markdown|txt)$/i.test(String(asset.name || '')) && (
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

function assetCategory(asset) {
	if (isDesignAsset(asset)) return 'design';
	if (/\.(pdf|docx?|md|markdown|txt)$/i.test(String(asset?.name || ''))) return 'prd';
	if (isSignalAsset(asset)) return 'signals';
	if (isPrdAsset(asset)) return 'prd';
	return 'other';
}

function fileFormatLabel(asset) {
	if (asset?.provider === 'jsdesign') return '即时设计';
	if (asset?.provider === 'pixso' || asset?.mcp) return 'Pixso';
	const name = String(asset?.name || asset?.path || '');
	const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1];
	return ext ? ext.toUpperCase() : (asset?.kind || 'FILE');
}

function AssetPreviewView({ kind, assets, initialAsset, projectId, onBack }) {
	const [activeId, setActiveId] = React.useState(initialAsset?.id || assets[0]?.id || '');
	const [sideQuery, setSideQuery] = React.useState('');
	const [contentQuery, setContentQuery] = React.useState('');
	const [pdfView, setPdfView] = React.useState('native');
	const [matrixMode, setMatrixMode] = React.useState('matrix');
	const [activeSheet, setActiveSheet] = React.useState('');
	const [sheetPage, setSheetPage] = React.useState(1);
	const [loading, setLoading] = React.useState(false);
	const [err, setErr] = React.useState('');
	const [pdfErr, setPdfErr] = React.useState(false);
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
		setPdfErr(false);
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
			return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
				pdfErr ? h('div', { className: 'cts-badge warn', style: { justifyContent: 'space-between', padding: '8px 10px' } },
					h('span', null, '内置 PDF 查看器加载受限，可切到「结构化阅读」或新窗口打开。'),
					h('button', { type: 'button', className: 'cts-btn sm primary', onClick: () => setPdfView('text') }, '切到结构化阅读')
				) : null,
				h('div', { className: 'cts-panel', style: { height: '72vh' } },
					h('iframe', {
						src: data.fileUrl,
						title: data.name || 'PDF 预览',
						style: { width: '100%', height: '100%', border: 0 },
						onError: () => setPdfErr(true)
					})
				)
			);
		}
		if (data.kind === 'markdown') {
			return h(MarkdownViewer, { text: data.text, query: contentQuery });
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
				data?.kind === 'pdf' ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
					h('div', { className: 'cts-subtabs' },
						h('button', { type: 'button', className: `cts-subtab${pdfView === 'native' ? ' active' : ''}`, onClick: () => setPdfView('native') }, '原版 PDF'),
						h('button', { type: 'button', className: `cts-subtab${pdfView === 'text' ? ' active' : ''}`, onClick: () => setPdfView('text') }, `结构化阅读 (${toArray(data?.blocks).length}段)`)
					),
					data?.fileUrl ? h('a', { className: 'cts-btn sm', href: data.fileUrl, target: '_blank', rel: 'noopener' }, '新窗口打开') : null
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

export function AssetCenterPage() {
	const {
		projectId, moduleId, currentProject, assetFromModule,
		navigate, notify, bumpRevision, setConfirmModal, setDrawer
	} = useWorkspace();

	const [poolItems, setPoolItems] = React.useState([]);
	const [globalItems, setGlobalItems] = React.useState([]);
	const [trashItems, setTrashItems] = React.useState([]);
	const [tab, setTab] = React.useState('pool'); // pool | global | trash
	const [kindFilter, setKindFilter] = React.useState('all');
	const [search, setSearch] = React.useState('');
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');
	const [previewState, setPreviewState] = React.useState(null); // { type: 'doc'|'design', kind, asset }
	const [addOpen, setAddOpen] = React.useState(false);
	const [jsStatus, setJsStatus] = React.useState(null);
	const [pixsoStatus, setPixsoStatus] = React.useState(null);
	const fileRef = React.useRef(null);

	// 严格界定：只有从模块内部跳转到资产中心，才算模块上下文，才出现「分配到当前模块」
	const canAssignToModule = Boolean(assetFromModule && projectId && moduleId);

	const loadAssets = React.useCallback(async () => {
		setLoading(true);
		try {
			const [poolRes, globalTrashRes, inboxTrashRes, projTrashRes, jsRes, pxRes] = await Promise.all([
				apiCall('assets.pool.list', { project: canAssignToModule ? projectId : undefined }).catch(() => ({ assets: [], global: [] })),
				apiCall('assets.trashList', { scope: 'global' }).catch(() => ({ items: [] })),
				apiCall('assets.trashList', { scope: 'inbox' }).catch(() => ({ items: [] })),
				projectId ? apiCall('assets.trashList', { scope: 'project', project: projectId }).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
				apiCall('design.jsdesign.status', {}).catch(() => null),
				apiCall('design.mcp', { mode: 'local' }).catch(() => null)
			]);
			setPoolItems(toArray(poolRes?.assets || poolRes?.items));
			setGlobalItems(toArray(poolRes?.global));
			setTrashItems([...toArray(projTrashRes?.items), ...toArray(inboxTrashRes?.items), ...toArray(globalTrashRes?.items)]);
			setJsStatus(jsRes);
			setPixsoStatus(pxRes);
		} catch (e) {
			notify(e.message || '加载资产库失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, canAssignToModule, notify]);

	React.useEffect(() => { loadAssets(); }, [loadAssets]);

	const openPreview = (asset) => {
		if (isDesignAsset(asset)) {
			const copy = toArray(asset.copies).find((c) => c.project_id) || toArray(asset.copies)[0] || {};
			const sourceId = String(copy.path || asset.path || '').replace(/^design\//, '');
			setPreviewState({ type: 'design', asset, targetProject: copy.project_id || '__pool__', sourceId });
		} else {
			setPreviewState({ type: 'doc', kind: isSignalAsset(asset) ? 'signals' : 'prd', asset });
		}
	};

	const handleUploadDocOrSignal = async (e) => {
		const file = e.target.files?.[0];
		if (!file) return;
		setBusy('uploadPool');
		try {
			await uploadFile(file, { scope: 'pool' });
			await loadAssets();
			notify(`已收进资产池：${file.name}`, 'pass');
		} catch (err) {
			notify(err.message, 'fail');
		} finally {
			setBusy('');
			if (fileRef.current) fileRef.current.value = '';
		}
	};

	const handleImportJsDesignPool = async () => {
		setBusy('jsdesign');
		try {
			await apiCall('design.jsdesign.import', { scope: 'pool' });
			await loadAssets();
			notify('即时设计稿已导入全局资产池，可树状预览', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleImportPixsoPool = async () => {
		setBusy('pixsoImport');
		try {
			const started = await apiCall('design.importCurrent', { scope: 'pool' });
			const finalJob = started?.running
				? await waitDesignPreview({ scope: 'pool' })
				: started;
			await loadAssets();
			const name = finalJob?.source ? `「${finalJob.source}」` : '当前 Pixso 文件';
			const shotInfo = finalJob?.total ? `（截图 ${finalJob.done ?? 0}/${finalJob.total}）` : '';
			notify(`已导入 ${name} 到资产池${shotInfo}`, finalJob?.failed ? 'warn' : 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handlePixsoAuth = async () => {
		setBusy('pixso');
		try {
			const res = await apiCall('design.openAuthorize', {});
			if (res?.url) window.open(res.url, '_blank', 'noopener');
			notify('已打开 Pixso 授权页，授权后可直接在资产池/模块导入', 'info');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleImportToModule = async (item) => {
		if (!canAssignToModule) return;
		const copy = toArray(item.copies)[0] || item;
		setBusy(item.id || copy.path || item.path);
		try {
			await apiCall('assets.pool.import', {
				project: projectId,
				module: moduleId,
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

	const handleTrash = (item) => {
		const isMcpCopy = (c) => Boolean(c?.storage === 'mcp-pool' || c?.storage === 'mcp-project' || item.mcp);
		const copies = item.scope === 'global'
			? [{ storage: 'global', path: item.path }]
			: (toArray(item.copies).length ? toArray(item.copies) : [item]);
		const hasMcp = copies.some(isMcpCopy);
		setConfirmModal({
			title: hasMcp ? '移除设计稿资产' : '移入回收站',
			message: hasMcp
				? `确认从资产库移除设计稿「${item.name || copies[0]?.path}」？（共 ${copies.length} 个位置）`
				: `确认将「${item.name || copies[0]?.path}」移入回收站？移入后可随时恢复。`,
			danger: true,
			confirmLabel: hasMcp ? '确认移除' : '移入回收站',
			onConfirm: async () => {
				try {
					let removed = 0;
					const errors = [];
					for (const copy of copies) {
						try {
							if (copy.storage === 'global') {
								await apiCall('assets.trash', { scope: 'global', path: copy.path || item.path });
							} else if (isMcpCopy(copy)) {
								const sourceId = String(copy.path || item.path || '').replace(/^design\//, '');
								const targetProj = copy.storage === 'mcp-pool' || !copy.project_id ? '__pool__' : copy.project_id;
								await apiCall('design.sourceVisibility', { project: targetProj, source: sourceId, restore: false });
							} else if (copy.storage === 'inbox' || !copy.project_id) {
								await apiCall('assets.trash', { scope: 'inbox', path: copy.path || item.path });
							} else {
								await apiCall('assets.trash', { scope: 'project', project: copy.project_id, path: copy.path || item.path });
							}
							removed += 1;
						} catch (err) {
							errors.push(err?.message || String(err));
						}
					}
					if (!removed && errors.length) throw new Error(errors[0]);
					await loadAssets();
					notify(errors.length ? `已处理 ${removed} 处，另有 ${errors.length} 处跳过（${errors[0]}）` : (hasMcp ? '已移除设计稿资产' : '已移入回收站'), errors.length ? 'warn' : 'pass');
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

	const rawList = tab === 'pool' ? poolItems : tab === 'global' ? globalItems : trashItems;
	const list = React.useMemo(() => {
		const q = search.trim().toLowerCase();
		return rawList.filter((item) => {
			if (tab !== 'trash' && kindFilter !== 'all') {
				if (assetCategory(item) !== kindFilter) return false;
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
			projectId: canAssignToModule ? projectId : '',
			onBack: () => setPreviewState(null)
		});
	}

	if (previewState?.type === 'design') {
		return h(DesignTreeViewer, {
			projectId: previewState.targetProject,
			sourceId: previewState.sourceId || '',
			sourceName: previewState.asset?.name || '',
			title: `UI 设计稿树状预览 · ${previewState.asset?.name || ''}`,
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
				{ label: '资产池条目', value: poolItems.length, delta: 'PRD · 信号矩阵 · 设计稿' },
				{ label: '全局共享', value: globalItems.length, delta: '内置/共享资料' },
				{ label: '回收站', value: trashItems.length, delta: '可恢复' },
				{
					label: '当前模式',
					value: canAssignToModule ? '模块选用' : '全局资产库',
					delta: canAssignToModule ? `${currentProject?.name || ''} / ${moduleId}` : '上传资料 · 接入UI · 树状预览',
					tone: 'pass'
				}
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '全局资产库'),
				h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
					h('button', { type: 'button', className: 'cts-btn primary', onClick: () => setAddOpen((v) => !v) },
						addOpen ? '收起上传 / 接入' : '+ 上传资料 / 接入 UI'
					),
					h('button', { type: 'button', className: 'cts-btn', onClick: loadAssets }, '刷新'),
					canAssignToModule ? h('button', { type: 'button', className: 'cts-btn', onClick: () => navigate('materials') }, '← 返回当前模块') : null,
					h('button', { type: 'button', className: 'cts-btn', onClick: () => navigate('projects') }, '← 返回项目总览')
				)
			),

			addOpen ? h('div', { className: 'cts-split', style: { marginBottom: 18 } },
				h('div', { className: 'cts-panel', style: { padding: 14, display: 'flex', flexDirection: 'column', gap: 10 } },
					h('div', { style: { fontWeight: 600 } }, '1. 上传 PRD 文档 / 信号矩阵（进入资产池）'),
					h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, '支持 .pdf / .docx / .md / .txt 与 .dbc / .xlsx / .arxml'),
					h('input', { ref: fileRef, type: 'file', accept: '.pdf,.doc,.docx,.md,.txt,.dbc,.xlsx,.csv,.arxml', style: { display: 'none' }, onChange: handleUploadDocOrSignal }),
					h('div', null,
						h('button', { type: 'button', className: 'cts-btn primary sm', disabled: busy === 'uploadPool', onClick: () => fileRef.current?.click() },
							busy === 'uploadPool' ? '上传中…' : '选择文档 / 信号文件上传'
						)
					)
				),
				h('div', { className: 'cts-panel', style: { padding: 14, display: 'flex', flexDirection: 'column', gap: 10 } },
					h('div', { style: { fontWeight: 600 } }, '2. 接入 UI 设计稿（仅 Pixso MCP 与即时设计桥接器）'),
					h('div', { className: 'font-mono', style: { fontSize: 11, padding: '6px 8px', background: 'var(--bg-canvas)', border: '1px solid var(--border-hair)' } },
						`即时设计桥接地址：http://127.0.0.1:38123/cts/api/jsdesign/bridge  |  本地 Pixso MCP：${pixsoStatus?.url || 'http://127.0.0.1:3667/mcp'}`
					),
					h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
						h('span', { className: `cts-badge ${jsStatus?.connected ? 'pass' : 'warn'}` }, `即时设计：${jsStatus?.connected ? '已连接' : '未连接'}`),
						h('button', { type: 'button', className: 'cts-btn sm primary', disabled: busy === 'jsdesign', onClick: handleImportJsDesignPool },
							busy === 'jsdesign' ? '导入中…' : '导入即时设计到资产池'
						),
						h('span', { className: `cts-badge ${pixsoStatus?.connected ? 'pass' : 'warn'}` }, `Pixso MCP：${pixsoStatus?.connected ? '已连接' : '未连接'}`),
						h('button', { type: 'button', className: 'cts-btn sm primary', disabled: busy === 'pixsoImport', onClick: handleImportPixsoPool },
							busy === 'pixsoImport' ? '导入中…' : '导入当前 Pixso 到资产池'
						),
						h('button', { type: 'button', className: 'cts-btn sm', onClick: loadAssets }, '刷新连接'),
						h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setDrawer('governance') }, '配置 MCP 地址')
					)
				)
			) : null,

			h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 10, flexWrap: 'wrap' } },
				h('div', { className: 'cts-subtabs' },
					h('button', { type: 'button', className: `cts-subtab${tab === 'pool' ? ' active' : ''}`, onClick: () => setTab('pool') }, `资产池 (${poolItems.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'global' ? ' active' : ''}`, onClick: () => setTab('global') }, `全局共享 (${globalItems.length})`),
					h('button', { type: 'button', className: `cts-subtab${tab === 'trash' ? ' active' : ''}`, onClick: () => setTab('trash') }, `回收站 (${trashItems.length})`)
				),
				h('input', { className: 'cts-input', style: { width: 240 }, value: search, onChange: (e) => setSearch(e.target.value), placeholder: '搜索文件名 / 路径…' })
			),

			tab !== 'trash' ? (() => {
				const counts = { all: rawList.length, prd: 0, signals: 0, design: 0, other: 0 };
				for (const item of rawList) counts[assetCategory(item)] += 1;
				const cats = [
					{ key: 'all', label: '全部', count: counts.all },
					{ key: 'prd', label: '需求文档', count: counts.prd },
					{ key: 'signals', label: '信号/协议', count: counts.signals },
					{ key: 'design', label: 'UI 设计稿', count: counts.design },
					...(counts.other ? [{ key: 'other', label: '其他', count: counts.other }] : [])
				];
				return h('div', { className: 'cts-asset-pills' },
					cats.map((c) => h('button', {
						key: c.key,
						type: 'button',
						className: `cts-asset-pill${kindFilter === c.key ? ' active' : ''}`,
						onClick: () => setKindFilter(c.key)
					},
						h('span', null, c.label),
						h('span', { className: 'cts-asset-pill-count tnum' }, c.count)
					))
				);
			})() : null,

			loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 120 } }))
				: !list.length ? h(EmptyState, {
					title: tab === 'pool' ? '资产池暂无匹配条目' : tab === 'global' ? '全局共享目录为空' : '回收站为空',
					detail: '点击右上角「+ 上传资料 / 接入 UI」即可上传文档/信号或接入即时设计/Pixso。'
				}) : (() => {
					const renderCard = (item, idx) => {
						const copy = toArray(item.copies)[0] || item;
						const prov = providerLabel(item);
						const cat = assetCategory(item);
						const fmt = fileFormatLabel(item);
						const iconText = prov ? 'UI' : String(fmt || 'FILE').slice(0, 4);
						const itemKey = item.id || item.trash || copy.path || item.path || idx;
						const previewable = tab !== 'trash' && canPreviewAsset(item);
						const canDelete = item.kind !== 'Skill' && (toArray(item.copies).length > 0 || item.scope === 'global');
						const displayName = item.name || item.original_path || copy.path || item.path;
						const rawPath = copy.path || item.original_path || item.path || '';
						const metaParts = [
							prov || fmt,
							item.bytes ? fmtSize(item.bytes) : null,
							copy.storage || item.scope || 'pool'
						].filter(Boolean);
						const projNames = toArray(item.projects).map((p) => p.name || p.id).filter(Boolean);
						const projTone = (name) => {
							let sum = 0;
							for (let i = 0; i < name.length; i += 1) sum += name.charCodeAt(i);
							return `c${sum % 4}`;
						};
						const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
						return h('div', {
							key: itemKey,
							className: `cts-asset-card${previewable ? ' clickable' : ''}`,
							title: rawPath ? `${displayName}\n${rawPath}` : displayName,
							onClick: previewable ? () => openPreview(item) : undefined
						},
							h('div', { className: 'cts-asset-card-main' },
								h('div', { className: `cts-asset-icon ${cat}` }, iconText),
								h('div', { className: 'cts-asset-card-info' },
									h('div', { className: 'cts-asset-title' }, displayName),
									h('div', { className: 'cts-asset-meta' }, metaParts.join(' · '))
								)
							),
							projNames.length ? h('div', { className: 'cts-asset-projs', title: `关联项目：${projNames.join('、')}` },
								projNames.slice(0, 3).map((name, i) => h('span', { key: `${name}-${i}`, className: `cts-asset-proj-chip ${projTone(name)}` },
									h('span', { className: 'cts-asset-proj-dot' }),
									h('span', { className: 'cts-asset-proj-name' }, name)
								)),
								projNames.length > 3 ? h('span', { className: 'cts-asset-proj-chip more font-mono tnum' }, `+${projNames.length - 3}`) : null
							) : null,
							h('div', { className: 'cts-asset-foot' },
								previewable ? h('span', { className: 'cts-asset-meta', style: { marginTop: 0 } }, isDesignAsset(item) ? '点击查看结构' : '点击预览') : null,
								h('div', { className: 'cts-asset-actions' },
									tab === 'trash'
										? h('button', { type: 'button', className: 'cts-asset-link primary', disabled: busy === (item.trash || item.path), onClick: stop(() => handleRestore(item)) }, '恢复')
										: h(React.Fragment, null,
											canAssignToModule ? h('button', {
												type: 'button', className: 'cts-asset-link primary',
												disabled: busy === (item.id || copy.path || item.path),
												onClick: stop(() => handleImportToModule(item))
											}, '分配到模块') : null,
											canDelete ? h('button', { type: 'button', className: 'cts-asset-link danger', onClick: stop(() => handleTrash(item)) }, '删除') : null
										)
								)
							)
						);
					};

					const capped = list.slice(0, 200);
					if (tab !== 'trash' && kindFilter === 'all') {
						const groups = [
							{ key: 'prd', title: '需求文档 (PRD / Markdown / Word / PDF)' },
							{ key: 'signals', title: '信号与协议矩阵 (DBC / Excel / ARXML)' },
							{ key: 'design', title: 'UI 设计稿 (即时设计 / Pixso / 图像)' },
							{ key: 'other', title: '其他资料' }
						];
						return h('div', null,
							groups.map((g) => {
								const items = capped.filter((it) => assetCategory(it) === g.key);
								if (!items.length) return null;
								return h('section', { key: g.key, className: 'cts-asset-group' },
									h('div', { className: 'cts-asset-group-head' },
										h('span', null, g.title),
										h('span', { className: 'cts-asset-group-line' }),
										h('span', { className: 'font-mono tnum' }, `${items.length} 项`)
									),
									h('div', { className: 'cts-asset-grid' }, items.map(renderCard))
								);
							})
						);
					}
					return h('div', { className: 'cts-asset-grid' }, capped.map(renderCard));
				})()
		)
	);
}
