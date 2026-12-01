import { apiCall, uploadFile } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';
import { DesignTreeViewer } from '../components/DesignTreeViewer.js';

export function MaterialsStep() {
	const {
		projectId, moduleId, workbench, canEdit,
		refreshWorkbench, navigate, notify, revision, bumpRevision
	} = useWorkspace();

	const [rows, setRows] = React.useState([]);
	const [scopeVersion, setScopeVersion] = React.useState(0);
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');
	const [designTab, setDesignTab] = React.useState('jsdesign'); // jsdesign | pixso
	const [jsStatus, setJsStatus] = React.useState(null);
	const [pixsoStatus, setPixsoStatus] = React.useState(null);
	const [designStats, setDesignStats] = React.useState(null);
	const [treeOpen, setTreeOpen] = React.useState(false);

	const fileInputRef = React.useRef(null);

	const loadAll = React.useCallback(async () => {
		if (!projectId) return;
		setLoading(true);
		try {
			const [srcRes, scopeRes, dsRes, jsRes, pxRes] = await Promise.all([
				apiCall('sources.resolve', { project: projectId, module: moduleId || undefined }),
				apiCall('sources.view', { project: projectId, module: moduleId || undefined }).catch(() => null),
				apiCall('design.state', { project: projectId, module: moduleId || undefined }).catch(() => null),
				apiCall('design.jsdesign.status', { project: projectId }).catch(() => null),
				apiCall('design.oauthStatus', { project: projectId }).catch(() => null)
			]);
			setRows(Array.isArray(srcRes?.rows) ? srcRes.rows : []);
			setScopeVersion(scopeRes?.version ?? 0);
			setDesignStats(dsRes);
			setJsStatus(jsRes);
			setPixsoStatus(pxRes);
		} catch (e) {
			notify(e.message || '加载资料失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => { loadAll(); }, [loadAll, revision]);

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
		const file = e.target.files?.[0];
		if (!file || !canEdit) return;
		setBusy('upload');
		try {
			await uploadFile(file, { project: projectId, module: moduleId, scope: 'module' });
			await loadAll();
			await refreshWorkbench();
			notify(`已上传资料到当前模块：${file.name}`, 'pass');
		} catch (err) {
			notify(err.message, 'fail');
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
			await apiCall('design.importCurrent', { project: projectId, module: moduleId });
			await loadAll();
			await refreshWorkbench();
			notify('已触发导入当前 Pixso 文件到本模块', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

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
	const failedCount = rows.filter((r) => r.selected && /解析失败/.test(r.exclusion || '')).length;
	const evidenceCount = workbench?.basis?.evidence_items ?? 0;

	return h('div', null,
		h(KpiStrip, {
			items: [
				{ label: '已选本轮资料', value: selectedCount, delta: `共发现 ${rows.length} 份` },
				{ label: '已解析证据片段', value: evidenceCount, delta: evidenceCount ? '可追溯引用' : '待解析', tone: evidenceCount ? 'pass' : 'warn' },
				{ label: '解析异常文件', value: failedCount, delta: failedCount ? '需排查' : '正常', tone: failedCount ? 'fail' : 'pass' },
				{ label: 'UI 设计画板', value: designStats?.boards ?? 0, delta: `缺图 ${designStats?.missingAssets ?? 0}`, tone: (designStats?.missingAssets ?? 0) > 0 ? 'warn' : 'muted' }
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '资料范围与 UI 接入'),
				h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
					h('input', {
						ref: fileInputRef,
						type: 'file',
						accept: '.pdf,.doc,.docx,.md,.txt,.dbc,.xlsx,.csv,.arxml',
						style: { display: 'none' },
						onChange: handleUpload
					}),
					h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'upload', onClick: () => fileInputRef.current?.click() },
						busy === 'upload' ? '上传中…' : '+ 上传 PRD / 信号矩阵'
					),
					h('button', { type: 'button', className: 'cts-btn', onClick: () => navigate('assets', '', { fromModule: true }) }, '从全局资产库选用'),
					h('button', {
						type: 'button',
						className: 'cts-btn primary',
						disabled: !selectedCount || busy === 'evidence',
						onClick: handleBuildEvidence
					}, busy === 'evidence' ? '解析中…' : '解析资料并进入需求核对')
				)
			),

			h('div', { className: 'cts-split' },
				h('div', null,
					loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 120 } }))
						: !rows.length ? h(EmptyState, {
							title: '当前模块还没有需求资料',
							detail: '上传 PRD（docx/pdf/md）或 DBC/Excel 信号表，也可从全局资产库分配。',
							primaryLabel: '+ 上传 PRD / 信号矩阵',
							onPrimary: () => fileInputRef.current?.click(),
							secondaryLabel: '从全局资产库选用',
							onSecondary: () => navigate('assets', '', { fromModule: true })
						}) : h('div', { className: 'cts-table-wrap' },
							h('table', { className: 'cts-table' },
								h('thead', null,
									h('tr', null,
										h('th', { style: { width: 42 } }, '选用'),
										h('th', null, '文件路径'),
										h('th', null, '状态')
									)
								),
								h('tbody', null,
									rows.map((row) => h('tr', { key: row.path, onClick: () => toggleRow(row) },
										h('td', null,
											h('input', {
												type: 'checkbox',
												checked: Boolean(row.selected),
												disabled: !canEdit || busy === row.path,
												onChange: () => {}
											})
										),
										h('td', null,
											h('div', { className: 'font-mono', style: { fontSize: 12 } }, row.path),
											row.selected && row.exclusion ? h('div', { style: { fontSize: 11, color: 'var(--state-warn)', marginTop: 2 } }, row.exclusion) : null
										),
										h('td', null,
											row.selected
												? h('span', { className: 'cts-badge pass' }, '已选入本模块（已打标）')
												: h('span', { className: 'cts-badge' }, '未选入（Agent 不读取）')
										)
									))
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
								'固定桥接地址：http://127.0.0.1:38123/cts/api/jsdesign/bridge'
							),
							jsStatus?.document?.name ? h('div', { style: { fontSize: 12, color: 'var(--ink-secondary)' } },
								`当前画布：${jsStatus.document.name}`
							) : null,
							h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
								h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === 'jsdesign', onClick: handleImportJsDesign },
									busy === 'jsdesign' ? '导入中…' : '从即时设计导入到本模块'
								),
								h('button', { type: 'button', className: 'cts-btn sm', onClick: loadAll }, '刷新连接')
							)
						) : h(React.Fragment, null,
							h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
								h('span', { style: { fontSize: 12.5 } }, 'Pixso MCP 授权状态'),
								h('span', { className: `cts-badge ${pixsoStatus?.authorized ? 'pass' : 'warn'}` }, pixsoStatus?.authorized ? '已授权' : '未授权')
							),
							h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
								h('button', { type: 'button', className: 'cts-btn primary sm', disabled: !canEdit || busy === 'pixsoImport', onClick: handleImportPixsoCurrent },
									busy === 'pixsoImport' ? '导入中…' : '导入当前 Pixso 文件'
								),
								h('button', { type: 'button', className: 'cts-btn sm', disabled: busy === 'pixso', onClick: handlePixsoAuth }, '打开 Pixso 授权'),
								h('button', { type: 'button', className: 'cts-btn sm', onClick: loadAll }, '检测连接')
							)
						),
						h('div', { style: { borderTop: '1px solid var(--border-hair)', paddingTop: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
							h('span', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
								`画板 ${designStats?.boards ?? 0} · 缺图 ${designStats?.missingAssets ?? 0}`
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
