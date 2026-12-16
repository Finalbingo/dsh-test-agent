import { apiCall, uploadFile, toArray, waitDesignPreview } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';
import { DesignTreeViewer } from '../components/DesignTreeViewer.js';

function classifyPoolAsset(item) {
	const name = String(item?.name || item?.path || '').toLowerCase();
	const kind = String(item?.kind || '');
	if (item?.mcp || item?.dir === 'design' || /设计|UI/i.test(kind) || /\.(png|jpe?g|webp|svg|pix)$/i.test(name)) return 'design';
	if (/\.(md|markdown|pdf|docx?|txt|html?)$/i.test(name)) return 'prd';
	if (item?.dir === 'signals' || /信号|协议|矩阵/i.test(kind) || /\.(dbc|arxml|ldf|xlsx|xls|csv)$/i.test(name)) return 'signals';
	return 'prd';
}

export function MaterialsStep() {
	const {
		projectId, moduleId, workbench, canEdit,
		refreshWorkbench, navigate, notify, revision, bumpRevision, setDrawer
	} = useWorkspace();

	const [rows, setRows] = React.useState([]);
	const [scopeVersion, setScopeVersion] = React.useState(0);
	const [scopeUnresolved, setScopeUnresolved] = React.useState([]);
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');
	const [designTab, setDesignTab] = React.useState('jsdesign'); // jsdesign | pixso
	const [jsStatus, setJsStatus] = React.useState(null);
	const [pixsoStatus, setPixsoStatus] = React.useState(null);
	const [designStats, setDesignStats] = React.useState(null);
	const [boardsList, setBoardsList] = React.useState([]);
	const [treeOpen, setTreeOpen] = React.useState(false);

	// 页内资产库多选下拉状态
	const [pickerOpen, setPickerOpen] = React.useState(false);
	const [pickerLoading, setPickerLoading] = React.useState(false);
	const [poolAssets, setPoolAssets] = React.useState([]);
	const [pickerSelected, setPickerSelected] = React.useState([]);
	const [pickerCat, setPickerCat] = React.useState('all'); // all | prd | signals | design
	const [pickerQuery, setPickerQuery] = React.useState('');

	const fileInputRef = React.useRef(null);
	const pickerRef = React.useRef(null);

	const loadAll = React.useCallback(async () => {
		if (!projectId) return;
		setLoading(true);
		try {
			const [srcRes, scopeRes, dsRes, boardsRes, jsRes, pxRes] = await Promise.all([
				apiCall('sources.resolve', { project: projectId, module: moduleId || undefined }),
				apiCall('sources.view', { project: projectId, module: moduleId || undefined }).catch(() => null),
				apiCall('design.state', { project: projectId, module: moduleId || undefined }).catch(() => null),
				apiCall('ui.boards', { project: projectId, module: moduleId || undefined }).catch(() => null),
				apiCall('design.jsdesign.status', { project: projectId }).catch(() => null),
				apiCall('design.mcp', { project: projectId, mode: 'local' }).catch(() => null)
			]);
			setRows(Array.isArray(srcRes?.rows) ? srcRes.rows : []);
			setScopeVersion(scopeRes?.version ?? 0);
			setScopeUnresolved(Array.isArray(scopeRes?.unresolved) ? scopeRes.unresolved : []);
			setDesignStats(dsRes);
			setBoardsList(Array.isArray(boardsRes?.boards) ? boardsRes.boards : []);
			setJsStatus(jsRes);
			setPixsoStatus(pxRes);
		} catch (e) {
			notify(e.message || '加载资料失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => { loadAll(); }, [loadAll, revision]);

	React.useEffect(() => {
		if (!pickerOpen) return undefined;
		const onDown = (e) => {
			if (pickerRef.current && !pickerRef.current.contains(e.target)) setPickerOpen(false);
		};
		const onKey = (e) => {
			if (e.key === 'Escape') setPickerOpen(false);
		};
		document.addEventListener('mousedown', onDown);
		window.addEventListener('keydown', onKey);
		return () => {
			document.removeEventListener('mousedown', onDown);
			window.removeEventListener('keydown', onKey);
		};
	}, [pickerOpen]);

	const openAssetPicker = async () => {
		if (pickerOpen) {
			setPickerOpen(false);
			return;
		}
		setPickerOpen(true);
		setPickerLoading(true);
		try {
			const res = await apiCall('assets.pool.list', { project: projectId });
			const poolList = toArray(res?.assets || res?.items).map((it, idx) => ({
				...it,
				_key: it.id || it.hash || it.path || `pool-${idx}`
			}));
			const globalList = toArray(res?.global).map((it, idx) => ({
				...it,
				storage: 'global',
				_key: `global:${it.id || it.path || idx}`
			}));
			setPoolAssets([...poolList, ...globalList]);
		} catch (e) {
			notify(e.message || '加载资产库失败', 'fail');
		} finally {
			setPickerLoading(false);
		}
	};

	const togglePickerItem = (key) => {
		setPickerSelected((prev) => prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]);
	};

	const handleBatchImportFromPool = async () => {
		if (!canEdit || !pickerSelected.length) return;
		const pickedItems = poolAssets.filter((it) => pickerSelected.includes(it._key));
		if (!pickedItems.length) return;
		setBusy('poolImport');
		let okCount = 0;
		let failCount = 0;
		for (const item of pickedItems) {
			const copy = toArray(item.copies)[0] || item;
			try {
				await apiCall('assets.pool.import', {
					project: projectId,
					module: moduleId,
					storage: copy.storage || item.storage || 'inbox',
					source_project: copy.project_id || '',
					path: copy.path || item.path,
					asset_hash: item.hash || ''
				});
				okCount += 1;
			} catch {
				failCount += 1;
			}
		}
		setBusy('');
		setPickerSelected([]);
		setPickerOpen(false);
		await loadAll();
		await refreshWorkbench();
		bumpRevision();
		if (failCount === 0) notify(`已导入 ${okCount} 份资料到当前模块`, 'pass');
		else notify(`导入完成：成功 ${okCount} 份，失败 ${failCount} 份`, okCount ? 'warn' : 'fail');
	};

	const inferRole = (p) => {
		const low = String(p || '').toLowerCase();
		if (low.startsWith('design/')) return 'design';
		if (low.startsWith('signals/') || /\.(dbc|xlsx|csv|arxml)$/.test(low)) return 'interface';
		return 'requirement';
	};

	const toggleRow = async (row) => {
		if (!canEdit) return;
		const items = rows
			.filter((r) => (r.path === row.path ? !r.selected : r.selected))
			.map((r) => ({ path: r.path, role: r.role || inferRole(r.path) }));
		if (!items.length) {
			notify('至少保留 1 份本轮资料；如需替换请先勾选其他资料', 'warn');
			return;
		}
		setBusy(row.path);
		try {
			await apiCall('sources.save', { project: projectId, module: moduleId, version: scopeVersion, items, mode: 'selected' });
			await loadAll();
			await refreshWorkbench();
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleUpload = async (e) => {
		const files = Array.from(e.target.files || []);
		if (!files.length || !canEdit) return;
		setBusy('upload');
		let okCount = 0;
		let lastErr = '';
		try {
			for (const file of files) {
				try {
					await uploadFile(file, { project: projectId, module: moduleId, scope: 'module' });
					okCount += 1;
				} catch (err) {
					lastErr = err.message;
				}
			}
			await loadAll();
			await refreshWorkbench();
			if (okCount === files.length) {
				notify(files.length === 1 ? `已上传资料到当前模块：${files[0].name}` : `已上传 ${okCount} 份资料到当前模块`, 'pass');
			} else {
				notify(`上传 ${okCount}/${files.length} 份${lastErr ? `（${lastErr}）` : ''}`, okCount ? 'warn' : 'fail');
			}
		} finally {
			setBusy('');
			if (fileInputRef.current) fileInputRef.current.value = '';
		}
	};

	const handleBuildEvidence = async () => {
		setBusy('evidence');
		try {
			await apiCall('evidence.build', { project: projectId, module: moduleId });
			await refreshWorkbench();
			bumpRevision();
			notify('资料解析完成，证据库已更新', 'pass');
			navigate('requirements');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleImportJsDesign = async () => {
		setBusy('jsdesign');
		try {
			await apiCall('design.jsdesign.import', { project: projectId, module: moduleId });
			await loadAll();
			await refreshWorkbench();
			notify('即时设计稿已导入并建立索引', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleRenderMissing = async () => {
		setBusy('render');
		try {
			await apiCall('design.cachePreviews', { project: projectId, module: moduleId });
			await loadAll();
			notify('已触发缺失画板补图渲染', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handlePixsoAuth = async () => {
		setBusy('pixso');
		try {
			const res = await apiCall('design.openAuthorize', { project: projectId });
			if (res?.url) window.open(res.url, '_blank', 'noopener');
			notify('已打开 Pixso 授权页，完成后请检测连接', 'info');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleImportPixsoCurrent = async () => {
		setBusy('pixsoImport');
		try {
			const started = await apiCall('design.importCurrent', { project: projectId, module: moduleId });
			const finalJob = started?.running
				? await waitDesignPreview({ project: projectId, module: moduleId })
				: started;
			await loadAll();
			await refreshWorkbench();
			const name = finalJob?.source ? `「${finalJob.source}」` : '当前 Pixso 文件';
			const shotInfo = finalJob?.total ? `（截图 ${finalJob.done ?? 0}/${finalJob.total}）` : '';
			notify(`已导入 ${name} 到本模块${shotInfo}`, finalJob?.failed ? 'warn' : 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const filteredPoolAssets = React.useMemo(() => {
		const q = pickerQuery.trim().toLowerCase();
		return poolAssets.filter((it) => {
			if (pickerCat !== 'all' && classifyPoolAsset(it) !== pickerCat) return false;
			if (!q) return true;
			const copy = toArray(it.copies)[0] || it;
			return `${it.name || ''} ${copy.path || it.path || ''} ${it.kind || ''}`.toLowerCase().includes(q);
		});
	}, [poolAssets, pickerCat, pickerQuery]);

	if (treeOpen) {
		return h(DesignTreeViewer, {
			projectId,
			moduleId,
			title: '当前模块 UI 设计稿树状预览',
			onBack: () => setTreeOpen(false),
			notify
		});
	}

	const selectedCount = rows.filter((r) => r.selected).length;
	const failedCount = rows.filter((r) => /解析失败/.test(r.exclusion || r.error || '')).length;
	const evidenceCount = workbench?.basis?.evidence_items ?? 0;
	const pendingRenderCount = Array.isArray(designStats?.pending) ? designStats.pending.length : 0;
	const missingBoardCount = boardsList.filter((b) => !b.preview && !b.hasPreview && !b.image && b.missingAsset).length || pendingRenderCount;
	const roleLabel = (role) => ({ requirement: '需求', interface: '接口', design: '设计', reference: '参考' }[role] || role || '参考');
	const tagScopeLabel = (scope) => ({ module: '本模块', shared: '共享', other_module: '其他模块', untagged: '未打标' }[scope] || scope || '');

	return h('div', null,
		h(KpiStrip, {
			items: [
				{ label: '已选本轮资料', value: selectedCount, delta: `共发现 ${rows.length} 份` },
				{ label: '已解析证据片段', value: evidenceCount, delta: evidenceCount ? '可追溯引用' : '待解析', tone: evidenceCount ? 'pass' : 'warn' },
				{ label: '解析异常文件', value: failedCount, delta: failedCount ? '需排查' : '正常', tone: failedCount ? 'fail' : 'pass' },
				{ label: 'UI 设计画板', value: boardsList.length, delta: `待渲染 ${missingBoardCount}`, tone: missingBoardCount > 0 ? 'warn' : (boardsList.length ? 'pass' : 'muted') }
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '资料范围与 UI 接入'),
				h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
					h('input', {
						ref: fileInputRef,
						type: 'file',
						multiple: true,
						accept: '.pdf,.doc,.docx,.md,.txt,.dbc,.xlsx,.xls,.csv,.arxml,.png,.jpg,.jpeg,.webp',
						style: { display: 'none' },
						onChange: handleUpload
					}),
					h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'upload', onClick: () => fileInputRef.current?.click() },
						busy === 'upload' ? '上传中…' : '+ 上传本地资料（可多选）'
					),
					h('div', { className: 'cts-picker-wrap', ref: pickerRef },
						h('button', {
							type: 'button',
							className: `cts-btn${pickerOpen ? ' primary' : ''}`,
							disabled: !canEdit,
							onClick: openAssetPicker
						}, `从资产库选择 ${pickerOpen ? '▴' : '▾'}`),
						pickerOpen ? h('div', { className: 'cts-picker-pop' },
							h('div', { className: 'cts-picker-head' },
								h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
									[
										{ key: 'all', label: '全部' },
										{ key: 'prd', label: '需求文档' },
										{ key: 'signals', label: '信号/协议' },
										{ key: 'design', label: 'UI 设计' }
									].map((c) => h('button', {
										key: c.key,
										type: 'button',
										className: `cts-asset-pill${pickerCat === c.key ? ' active' : ''}`,
										style: { padding: '3px 9px', fontSize: 11.5 },
										onClick: () => setPickerCat(c.key)
									}, c.label))
								),
								h('input', {
									className: 'cts-input',
									style: { height: 28, fontSize: 12 },
									value: pickerQuery,
									onChange: (e) => setPickerQuery(e.target.value),
									placeholder: '搜索文件名或路径…'
								})
							),
							h('div', { className: 'cts-picker-list' },
								pickerLoading ? h('div', { style: { padding: 16, textAlign: 'center', fontSize: 12, color: 'var(--ink-secondary)' } }, '加载资产库中…')
									: !filteredPoolAssets.length ? h('div', { style: { padding: 16, textAlign: 'center', fontSize: 12, color: 'var(--ink-secondary)' } }, '没有匹配的资产条目')
										: filteredPoolAssets.map((it) => {
											const checked = pickerSelected.includes(it._key);
											const cat = classifyPoolAsset(it);
											const copy = toArray(it.copies)[0] || it;
											const catTag = ({ prd: 'PRD', signals: '信号', design: 'UI' })[cat] || '资料';
											return h('label', {
												key: it._key,
												className: `cts-picker-item${checked ? ' checked' : ''}`
											},
												h('input', {
													type: 'checkbox',
													checked,
													onChange: () => togglePickerItem(it._key)
												}),
												h('span', { className: `cts-badge ${cat === 'prd' ? 'accent' : cat === 'signals' ? 'pass' : 'warn'}` }, catTag),
												h('div', { style: { flex: 1, minWidth: 0 } },
													h('div', { style: { fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, it.name || copy.path || it.path),
													h('div', { className: 'font-mono', style: { fontSize: 10.5, color: 'var(--ink-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
														copy.path || it.path || ''
													)
												)
											);
										})
							),
							h('div', { className: 'cts-picker-foot' },
								h('span', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)' } }, `已选 ${pickerSelected.length} 项`),
								h('div', { style: { display: 'flex', gap: 6 } },
									pickerSelected.length > 0 ? h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setPickerSelected([]) }, '清空') : null,
									h('button', {
										type: 'button',
										className: 'cts-btn sm primary',
										disabled: !pickerSelected.length || busy === 'poolImport',
										onClick: handleBatchImportFromPool
									}, busy === 'poolImport' ? '导入中…' : `导入所选 (${pickerSelected.length})`)
								)
							)
						) : null
					),
					h('button', {
						type: 'button',
						className: 'cts-btn primary',
						disabled: !selectedCount || busy === 'evidence',
						onClick: handleBuildEvidence
					}, busy === 'evidence' ? '解析中…' : '解析资料并进入需求核对')
				)
			),

			scopeUnresolved.length > 0 ? h('div', {
				className: 'cts-badge warn',
				style: { display: 'flex', width: '100%', padding: '8px 12px', marginBottom: 12, whiteSpace: 'normal' }
			}, `提示：当前有 ${scopeUnresolved.length} 条已提取事实引用了未选入或已变更的证据，建议重新解析资料以保持追溯一致。`) : null,

			h('div', { className: 'cts-split' },
				h('div', null,
					loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 120 } }))
						: !rows.length ? h(EmptyState, {
							title: '当前模块还没有需求资料',
							detail: '上传 PRD（docx/pdf/md）或 DBC/Excel 信号表，也可直接从上方「从资产库选择」多选导入。',
							primaryLabel: '+ 上传本地资料（可多选）',
							onPrimary: () => fileInputRef.current?.click(),
							secondaryLabel: '从资产库选择',
							onSecondary: openAssetPicker
						}) : h('div', { className: 'cts-table-wrap' },
							h('table', { className: 'cts-table' },
								h('thead', null,
									h('tr', null,
										h('th', { style: { width: 42 } }, '选用'),
										h('th', null, '文件路径与用途'),
										h('th', { style: { width: 78 } }, '证据数'),
										h('th', { style: { width: 136 } }, '状态')
									)
								),
								h('tbody', null,
									rows.map((row) => {
										const warnText = [row.exclusion, row.design_issue, row.error].filter(Boolean).join(' · ');
										return h('tr', { key: row.path, onClick: () => toggleRow(row) },
											h('td', null,
												h('input', {
													type: 'checkbox',
													checked: Boolean(row.selected),
													disabled: !canEdit || busy === row.path,
													onChange: () => {}
												})
											),
											h('td', null,
												h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
													h('span', { className: 'font-mono', style: { fontSize: 12, fontWeight: 500 } }, row.path),
													h('span', { className: 'cts-badge' }, roleLabel(row.role || row.usage || inferRole(row.path))),
													row.tag_scope ? h('span', { className: 'cts-badge' }, tagScopeLabel(row.tag_scope)) : null,
													row.used ? h('span', { className: 'cts-badge pass' }, '已参与') : null
												),
												warnText ? h('div', { style: { fontSize: 11, color: 'var(--state-warn)', marginTop: 3 } }, warnText) : null
											),
											h('td', { className: 'font-mono tnum', style: { fontSize: 12, color: 'var(--ink-secondary)' } }, row.items ?? 0),
											h('td', null,
												row.selected
													? h('span', { className: 'cts-badge pass' }, '已选入本模块')
													: h('span', { className: 'cts-badge' }, '未选入')
											)
										);
									})
								)
							)
						)
				),

				// 右：UI 设计稿仅通过 Pixso MCP 与即时设计桥接器接入 + 树状预览入口
				h('div', { className: 'cts-panel' },
					h('div', { className: 'cts-panel-head' },
						h('span', { className: 'cts-panel-title' }, 'UI 设计稿接入（MCP / 桥接器）'),
						h('div', { className: 'cts-subtabs' },
							h('button', { type: 'button', className: `cts-subtab${designTab === 'jsdesign' ? ' active' : ''}`, onClick: () => setDesignTab('jsdesign') }, '即时设计桥接'),
							h('button', { type: 'button', className: `cts-subtab${designTab === 'pixso' ? ' active' : ''}`, onClick: () => setDesignTab('pixso') }, 'Pixso MCP')
						)
					),
					h('div', { style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 12 } },
						designTab === 'jsdesign' ? h(React.Fragment, null,
							h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
								h('span', { style: { fontSize: 12.5 } }, '即时设计插件桥接状态'),
								h('span', { className: `cts-badge ${jsStatus?.connected ? 'pass' : 'warn'}` }, jsStatus?.connected ? '已连接' : '未连接')
							),
							h('div', { className: 'font-mono', style: { fontSize: 11, padding: '8px 10px', background: 'var(--bg-canvas)', border: '1px solid var(--border-hair)' } },
								jsStatus?.url || '固定桥接地址：http://127.0.0.1:38123/cts/api/jsdesign/bridge'
							),
							jsStatus?.document?.name ? h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } },
								`当前画布：${jsStatus.document.name}`
							) : null,
							!jsStatus?.connected && jsStatus?.hint ? h('div', { style: { fontSize: 11.5, color: 'var(--ink-secondary)' } }, jsStatus.hint) : null,
							Array.isArray(jsStatus?.importedSources) && jsStatus.importedSources.length ? h('div', { style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
								`已导入：${jsStatus.importedSources.map((s) => s.name || s.id).join('、')}`
							) : null,
							h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
								h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === 'jsdesign', onClick: handleImportJsDesign },
									busy === 'jsdesign' ? '导入中…' : '从即时设计导入到本模块'
								),
								h('button', { type: 'button', className: 'cts-btn sm', onClick: loadAll }, '刷新连接')
							)
						) : h(React.Fragment, null,
							h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
								h('span', { style: { fontSize: 12.5 } }, '本地 Pixso MCP 状态'),
								h('span', { className: `cts-badge ${pixsoStatus?.connected ? 'pass' : 'warn'}` },
									pixsoStatus?.connected ? '已连接' : '未连接'
								)
							),
							h('div', { className: 'font-mono', style: { fontSize: 11, padding: '8px 10px', background: 'var(--bg-canvas)', border: '1px solid var(--border-hair)' } },
								pixsoStatus?.url || 'http://127.0.0.1:3667/mcp'
							),
							pixsoStatus?.document?.name ? h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } },
								`当前设计稿：${pixsoStatus.document.name}`
							) : null,
							!pixsoStatus?.connected || pixsoStatus?.hint ? h('div', { style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
								pixsoStatus?.hint || pixsoStatus?.error || '请开启 Pixso 桌面端并启用 Local MCP（默认 3667 端口）'
							) : null,
							h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
								h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === 'pixsoImport', onClick: handleImportPixsoCurrent },
									busy === 'pixsoImport' ? '导入中…' : '导入当前 Pixso 文件'
								),
								h('button', { type: 'button', className: 'cts-btn sm', onClick: loadAll }, '刷新连接'),
								h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setDrawer('governance') }, '配置 MCP 地址')
							)
						),
						h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
							h('span', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
								`画板 ${boardsList.length} · 待渲染 ${missingBoardCount}`
							),
							h('div', { style: { display: 'flex', gap: 6 } },
								h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setTreeOpen(true) }, '树状浏览设计稿'),
								h('button', { type: 'button', className: 'cts-btn sm', disabled: !canEdit || busy === 'render', onClick: handleRenderMissing },
									busy === 'render' ? '补图中…' : '补齐缺失画板图'
								)
							)
						)
					)
				)
			)
		)
	);
}
