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

	const totalModules = projects.reduce((sum, p) => sum + (p.modules?.length || 0), 0);
	const writableCount = projects.filter((p) => !p.readonly).length;
	const readonlyCount = projects.length - writableCount;

	const handleCreateProject = async (e) => {
		e.preventDefault();
		const trimmed = name.trim();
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

			creating ? h('form', { className: 'cts-panel', style: { padding: 16, marginBottom: 20 }, onSubmit: handleCreateProject },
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

			!projects.length ? h(EmptyState, {
				title: '尚未创建任何测试项目',
				detail: '先创建一个项目与模块，随后上传 PRD、DBC 信号矩阵或关联设计稿。',
				primaryLabel: '+ 新建第一个项目',
				onPrimary: () => setCreating(true)
			}) : h('div', { className: 'cts-table-wrap' },
				h('table', { className: 'cts-table' },
					h('thead', null,
						h('tr', null,
							h('th', null, '项目名称'),
							h('th', null, '属性'),
							h('th', null, '模块（点击直达工位）'),
							h('th', { style: { textAlign: 'right' } }, '操作')
						)
					),
					h('tbody', null,
						projects.map((p) => h('tr', { key: p.id, className: p.id === projectId ? 'selected' : '' },
							h('td', null,
								h('div', { style: { fontWeight: 600 } }, p.name),
								h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } }, p.id)
							),
							h('td', null,
								p.readonly
									? h('span', { className: 'cts-badge warn' }, '只读基准')
									: h('span', { className: 'cts-badge pass' }, '可编辑')
							),
							h('td', null,
								h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
									(p.modules || []).map((m) => h('button', {
										key: m.id,
										type: 'button',
										className: 'cts-btn sm',
										onClick: () => selectScope(p.id, m.id, 'testing')
									}, m.name || m.id)),
									!p.readonly ? (addingModFor === p.id
										? h('div', { style: { display: 'inline-flex', gap: 4 } },
											h('input', {
												className: 'cts-input',
												style: { width: 130, padding: '3px 8px' },
												value: newModName,
												onChange: (e) => setNewModName(e.target.value),
												placeholder: '新模块名'
											}),
											h('button', { type: 'button', className: 'cts-btn sm primary', disabled: busy, onClick: () => handleAddModule(p.id) }, '确定'),
											h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setAddingModFor('') }, '取消')
										)
										: h('button', { type: 'button', className: 'cts-btn sm', onClick: () => { setAddingModFor(p.id); setNewModName(''); } }, '+ 模块')
									) : null
								)
							),
							h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
								h('button', {
									type: 'button',
									className: 'cts-btn sm primary',
									onClick: () => selectScope(p.id, p.modules?.[0]?.id || '', 'materials')
								}, '进入工作台'),
								!p.readonly ? h('button', {
									type: 'button',
									className: 'cts-btn sm danger joined',
									onClick: () => handleDeleteProject(p)
								}, '删除') : null
							)
						))
					)
				)
			)
		)
	);
}
