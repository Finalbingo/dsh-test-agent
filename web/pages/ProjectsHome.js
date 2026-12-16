import { apiCall } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, EmptyState } from '../components/ui.js';

export function ProjectsHome() {
	const {
		projects, projectId, selectScope, loadProjects,
		navigate, notify, setConfirmModal
	} = useWorkspace();

	const [creating, setCreating] = React.useState(false);
	const [name, setName] = React.useState('');
	const [modName, setModName] = React.useState('主模块');
	const [busy, setBusy] = React.useState(false);

	const [addingModFor, setAddingModFor] = React.useState('');
	const [newModName, setNewModName] = React.useState('');
	const [scopeFilter, setScopeFilter] = React.useState('all'); // all | writable | readonly
	const [search, setSearch] = React.useState('');

	const totalModules = projects.reduce((sum, p) => sum + (p.modules?.length || 0), 0);
	const writableCount = projects.filter((p) => !p.readonly).length;
	const readonlyCount = projects.length - writableCount;

	const filteredProjects = React.useMemo(() => {
		const q = search.trim().toLowerCase();
		return projects.filter((p) => {
			if (scopeFilter === 'writable' && p.readonly) return false;
			if (scopeFilter === 'readonly' && !p.readonly) return false;
			if (!q) return true;
			const modNames = (p.modules || []).map((m) => `${m.name || ''} ${m.id || ''}`).join(' ');
			return `${p.name || ''} ${p.id || ''} ${modNames}`.toLowerCase().includes(q);
		});
	}, [projects, scopeFilter, search]);

	const handleCreateProject = async (e) => {
		e.preventDefault();
		const trimmed = name.trim();
		if (!trimmed) {
			notify('请输入项目名称', 'warn');
			return;
		}
		if (!trimmed) return;
		const dup = projects.find((p) => String(p.name || '').trim() === trimmed);
		if (dup) {
			notify(`已存在同名项目「${trimmed}」，可直接点击进入，避免重复创建`, 'warn');
			return;
		}
		setBusy(true);
		try {
			const res = await apiCall('project.create', { name: trimmed, module: modName.trim() || '主模块' });
			await loadProjects();
			setName('');
			setCreating(false);
			if (res?.project?.id) {
				selectScope(res.project.id, res.project.modules?.[0]?.id || '', 'materials');
			}
			notify('项目已创建', 'pass');
		} catch (err) {
			notify(err.message, 'fail');
		} finally {
			setBusy(false);
		}
	};

	const handleAddModule = async (pid) => {
		if (!newModName.trim()) return;
		setBusy(true);
		try {
			const res = await apiCall('module.create', { project: pid, name: newModName.trim() });
			await loadProjects();
			setAddingModFor('');
			setNewModName('');
			if (res?.module?.id) selectScope(pid, res.module.id, 'materials');
			notify('模块已创建', 'pass');
		} catch (err) {
			notify(err.message, 'fail');
		} finally {
			setBusy(false);
		}
	};

	const handleDeleteProject = (proj) => {
		setConfirmModal({
			title: '删除项目',
			message: `确认删除项目「${proj.name}」？此操作不可撤销。`,
			danger: true,
			confirmLabel: '确认删除',
			onConfirm: async () => {
				try {
					await apiCall('project.delete', { project: proj.id });
					await loadProjects();
					if (projectId === proj.id) selectScope('', '', 'projects');
					notify('项目已删除', 'pass');
				} catch (err) {
					notify(err.message, 'fail');
				}
			}
		});
	};

	return h('div', null,
		h(KpiStrip, {
			items: [
				{ label: '项目总数', value: projects.length, delta: '全部工作区' },
				{ label: '可编辑项目', value: writableCount, delta: '活跃中', tone: 'pass' },
				{ label: '模块总数', value: totalModules, delta: '按模块独立流水线' },
				{ label: '只读基准', value: readonlyCount, delta: '回归参照' }
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '项目与模块总览'),
				h('div', { style: { display: 'flex', gap: 8 } },
					h('button', { type: 'button', className: 'cts-btn', onClick: () => navigate('assets') }, '打开全局资产库'),
					h('button', { type: 'button', className: 'cts-btn primary', onClick: () => setCreating((v) => !v) }, creating ? '收起新建' : '+ 新建项目')
				)
			),

			creating ? h('form', { className: 'cts-panel', style: { padding: 16, marginBottom: 20 }, noValidate: true, onSubmit: handleCreateProject },
				h('div', { style: { display: 'grid', gridTemplateColumns: '2fr 1.5fr auto', gap: 10, alignItems: 'end' } },
					h('div', null,
						h('label', { style: { display: 'block', fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 4 } }, '项目名称'),
						h('input', { className: 'cts-input', value: name, onChange: (e) => setName(e.target.value), placeholder: '输入项目名称', required: true })
					),
					h('div', null,
						h('label', { style: { display: 'block', fontSize: 11, color: 'var(--ink-secondary)', marginBottom: 4 } }, '初始模块名称'),
						h('input', { className: 'cts-input', value: modName, onChange: (e) => setModName(e.target.value), placeholder: '例如：主控模块' })
					),
					h('button', { type: 'submit', className: 'cts-btn primary', disabled: busy }, busy ? '创建中…' : '创建并进入')
				)
			) : null,

			projects.length > 0 ? h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 16 } },
				h('div', { className: 'cts-asset-pills', style: { marginBottom: 0 } },
					[
						{ key: 'all', label: '全部', count: projects.length },
						{ key: 'writable', label: '可编辑', count: writableCount },
						{ key: 'readonly', label: '只读基准', count: readonlyCount }
					].map((c) => h('button', {
						key: c.key,
						type: 'button',
						className: `cts-asset-pill${scopeFilter === c.key ? ' active' : ''}`,
						onClick: () => setScopeFilter(c.key)
					},
						h('span', null, c.label),
						h('span', { className: 'cts-asset-pill-count tnum' }, c.count)
					))
				),
				h('input', {
					className: 'cts-input',
					style: { width: 220 },
					value: search,
					onChange: (e) => setSearch(e.target.value),
					placeholder: '搜索项目或模块…'
				})
			) : null,

			!projects.length ? h(EmptyState, {
				title: '尚未创建任何测试项目',
				detail: '先创建一个项目与模块，随后上传 PRD、DBC 信号矩阵或关联设计稿。',
				primaryLabel: '+ 新建第一个项目',
				onPrimary: () => setCreating(true)
			}) : !filteredProjects.length ? h(EmptyState, {
				title: '没有匹配的项目',
				detail: '可清空搜索条件或切换筛选标签查看全部项目。',
				primaryLabel: '显示全部项目',
				onPrimary: () => { setScopeFilter('all'); setSearch(''); }
			}) : h('div', { className: 'cts-asset-grid' },
				filteredProjects.map((p) => {
					const mods = p.modules || [];
					const firstModId = mods[0]?.id || '';
					const modTone = (str) => {
						let sum = 0;
						const s = String(str || '');
						for (let i = 0; i < s.length; i += 1) sum += s.charCodeAt(i);
						return `c${sum % 4}`;
					};
					const stop = (fn) => (e) => { e.stopPropagation(); fn(e); };
					const metaText = [
						p.readonly ? '只读基准' : '可编辑',
						`${mods.length} 个模块`,
						p.updatedAt ? `更新 ${String(p.updatedAt).slice(0, 10)}` : null
					].filter(Boolean).join(' · ');

					return h('div', {
						key: p.id,
						className: `cts-asset-card clickable${p.id === projectId ? ' selected' : ''}`,
						title: `${p.name}\n${p.id}`,
						onClick: () => selectScope(p.id, firstModId, 'materials')
					},
						h('div', { className: 'cts-asset-card-main' },
							h('div', { className: `cts-asset-icon${p.readonly ? '' : ' prd'}` }, p.readonly ? 'REF' : 'PRJ'),
							h('div', { className: 'cts-asset-card-info' },
								h('div', { className: 'cts-asset-title' }, p.name),
								h('div', { className: 'cts-asset-meta' }, metaText)
							)
						),
						h('div', { className: 'cts-asset-projs', onClick: (e) => e.stopPropagation() },
							mods.map((m) => h('button', {
								key: m.id,
								type: 'button',
								className: `cts-asset-proj-chip ${modTone(m.name || m.id)}`,
								title: `直达「${m.name || m.id}」测试工位`,
								onClick: stop(() => selectScope(p.id, m.id, 'testing'))
							},
								h('span', { className: 'cts-asset-proj-dot' }),
								h('span', { className: 'cts-asset-proj-name' }, m.name || m.id)
							)),
							!p.readonly ? (addingModFor === p.id
								? h('div', { style: { display: 'inline-flex', gap: 4, alignItems: 'center', width: '100%', marginTop: 4 } },
									h('input', {
										className: 'cts-input',
										style: { flex: 1, minWidth: 100, padding: '3px 8px', fontSize: 12 },
										value: newModName,
										onChange: (e) => setNewModName(e.target.value),
										placeholder: '新模块名',
										autoFocus: true
									}),
									h('button', { type: 'button', className: 'cts-btn sm primary', disabled: busy, onClick: stop(() => handleAddModule(p.id)) }, '确定'),
									h('button', { type: 'button', className: 'cts-btn sm', onClick: stop(() => setAddingModFor('')) }, '取消')
								)
								: h('button', {
									type: 'button',
									className: 'cts-asset-proj-chip add',
									onClick: stop(() => { setAddingModFor(p.id); setNewModName(''); })
								}, '+ 模块')
							) : null
						),
						h('div', { className: 'cts-asset-foot' },
							h('span', { className: 'cts-asset-meta', style: { marginTop: 0 } }, '点击进入工作台'),
							h('div', { className: 'cts-asset-actions' },
								h('button', {
									type: 'button',
									className: 'cts-asset-link primary',
									onClick: stop(() => selectScope(p.id, firstModId, 'materials'))
								}, '进入工作台'),
								!p.readonly ? h('button', {
									type: 'button',
									className: 'cts-asset-link danger',
									onClick: stop(() => handleDeleteProject(p))
								}, '删除') : null
							)
						)
					);
				})
			)
		)
	);
}
