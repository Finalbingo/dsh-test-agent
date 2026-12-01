import { apiCall, toArray } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { SideDrawer } from '../components/ui.js';

export function GovernanceDrawer() {
	const {
		projectId, currentProject, drawer, setDrawer, notify, refreshMatchedSkills, loadProjects
	} = useWorkspace();

	const open = drawer === 'governance';
	const [tab, setTab] = React.useState('skills'); // skills | settings | activity
	const [skills, setSkills] = React.useState([]);
	const [skillJson, setSkillJson] = React.useState('');
	const [testResult, setTestResult] = React.useState(null);
	const [activities, setActivities] = React.useState([]);
	const [busy, setBusy] = React.useState('');

	const loadSkills = React.useCallback(async () => {
		try {
			const res = await apiCall('domainSkills.list', {});
			setSkills(Array.isArray(res?.skills) ? res.skills : (Array.isArray(res?.items) ? res.items : []));
		} catch {
			setSkills([]);
		}
	}, []);

	const loadActivities = React.useCallback(async () => {
		try {
			const res = await apiCall('activity.list', { project: projectId || undefined, limit: 40 });
			setActivities(Array.isArray(res?.items) ? res.items : []);
		} catch {
			setActivities([]);
		}
	}, [projectId]);

	React.useEffect(() => {
		if (!open) return;
		if (tab === 'skills') loadSkills();
		if (tab === 'activity') loadActivities();
	}, [open, tab, loadSkills, loadActivities]);

	const handleTestSkill = async () => {
		if (!skillJson.trim()) return;
		setBusy('testSkill');
		try {
			const parsed = JSON.parse(skillJson);
			const res = await apiCall('domainSkills.test', { skill: parsed });
			setTestResult(res);
			notify(res?.passed ? '样例自测全部通过，可发布' : '样例自测未全部通过', res?.passed ? 'pass' : 'warn');
		} catch (e) {
			notify(e.message || 'JSON 解析或自测失败', 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleImportSkill = async () => {
		if (!testResult?.passed) {
			notify('请先通过样例自测再发布', 'warn');
			return;
		}
		setBusy('importSkill');
		try {
			const parsed = JSON.parse(skillJson);
			await apiCall('domainSkills.import', { skill: parsed });
			setSkillJson('');
			setTestResult(null);
			await loadSkills();
			await refreshMatchedSkills();
			notify('领域技能包已发布', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleToggleSkill = async (id, status) => {
		setBusy(id);
		try {
			await apiCall('domainSkills.toggle', { id, status, gray_projects: status === 'gray' && projectId ? [projectId] : undefined });
			await loadSkills();
			await refreshMatchedSkills();
			notify(`已切换为 ${status}`, 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleRollbackSkill = async (id, targetVersion) => {
		setBusy(id);
		try {
			await apiCall('domainSkills.rollback', { id, target_version: targetVersion });
			await loadSkills();
			await refreshMatchedSkills();
			notify(`已回滚至 v${targetVersion}`, 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleAutoConfig = async () => {
		if (!projectId) return;
		setBusy('autoConfig');
		try {
			await apiCall('project.autoConfig', { project: projectId });
			await loadProjects();
			notify('已自动识别并更新项目质量配置', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	return h(SideDrawer, {
		open,
		title: '领域技能治理与平台设置',
		subtitle: '业务知识沉淀 · 项目质量模板 · 活动日志',
		onClose: () => setDrawer(null)
	},
		h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
			h('div', { className: 'cts-subtabs' },
				h('button', { type: 'button', className: `cts-subtab${tab === 'skills' ? ' active' : ''}`, onClick: () => setTab('skills') }, `领域技能 (${skills.length})`),
				h('button', { type: 'button', className: `cts-subtab${tab === 'settings' ? ' active' : ''}`, onClick: () => setTab('settings') }, '项目配置'),
				h('button', { type: 'button', className: `cts-subtab${tab === 'activity' ? ' active' : ''}`, onClick: () => setTab('activity') }, '活动日志')
			),

			tab === 'skills' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
				h('div', { className: 'cts-panel', style: { padding: 12, display: 'flex', flexDirection: 'column', gap: 8 } },
					h('div', { style: { fontWeight: 600, fontSize: 12.5 } }, '导入技能包（须先通过样例自测）'),
					h('textarea', {
						className: 'cts-textarea font-mono',
						style: { fontSize: 11 },
						value: skillJson,
						onChange: (e) => { setSkillJson(e.target.value); setTestResult(null); },
						placeholder: '粘贴领域技能包 JSON…'
					}),
					testResult ? h('div', { className: `cts-badge ${testResult.passed ? 'pass' : 'fail'}` },
						testResult.passed ? '✓ 样例自测全部通过' : `✗ 自测失败：${toArray(testResult.errors).join('；')}`
					) : null,
					h('div', { style: { display: 'flex', gap: 8 } },
						h('button', { type: 'button', className: 'cts-btn sm', disabled: !skillJson.trim() || busy === 'testSkill', onClick: handleTestSkill }, '1. 运行样例自测'),
						h('button', { type: 'button', className: 'cts-btn sm primary', disabled: !testResult?.passed || busy === 'importSkill', onClick: handleImportSkill }, '2. 确认发布')
					)
				),
				skills.map((sk) => h('div', { key: sk.id, className: 'cts-panel', style: { padding: 12, display: 'flex', flexDirection: 'column', gap: 6 } },
					h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
						h('span', { style: { fontWeight: 600 } }, sk.title || sk.id),
						h('span', { className: `cts-badge ${sk.status === 'active' ? 'pass' : sk.status === 'gray' ? 'accent' : 'warn'}` }, `${sk.status} · v${sk.version || 1}`)
					),
					h('div', { className: 'font-mono', style: { fontSize: 11, color: 'var(--ink-secondary)' } },
						`责任人：${sk.owner || '未指定'} · 匹配：${toArray(sk.match_patterns).join(', ') || '通用'}`
					),
					h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 } },
						['active', 'gray', 'disabled'].map((st) => h('button', {
							key: st,
							type: 'button',
							className: `cts-btn sm${sk.status === st ? ' primary' : ''}`,
							disabled: busy === sk.id,
							onClick: () => handleToggleSkill(sk.id, st)
						}, st === 'active' ? '全量启用' : st === 'gray' ? '灰度本项' : '停用')),
						toArray(sk.history).length ? h('button', {
							type: 'button',
							className: 'cts-btn sm',
							disabled: busy === sk.id,
							onClick: () => handleRollbackSkill(sk.id, toArray(sk.history)[0].version)
						}, `回滚至 v${toArray(sk.history)[0].version}`) : null
					)
				))
			) : null,

			tab === 'settings' ? h('div', { className: 'cts-panel', style: { padding: 14, display: 'flex', flexDirection: 'column', gap: 10 } },
				!currentProject ? h('div', { style: { color: 'var(--ink-secondary)' } }, '请先选择一个项目')
					: h(React.Fragment, null,
						h('div', { style: { fontWeight: 600 } }, currentProject.name),
						h('pre', { className: 'font-mono', style: { margin: 0, fontSize: 11, background: 'var(--bg-canvas)', padding: 10, border: '1px solid var(--border-hair)', overflowX: 'auto' } },
							JSON.stringify(currentProject.quality || {}, null, 2)
						),
						h('button', { type: 'button', className: 'cts-btn primary sm', disabled: busy === 'autoConfig' || currentProject.readonly, onClick: handleAutoConfig },
							busy === 'autoConfig' ? '识别中…' : '自动识别项目质量配置'
						)
					)
			) : null,

			tab === 'activity' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
				!activities.length ? h('div', { style: { color: 'var(--ink-secondary)', fontSize: 12.5 } }, '暂无活动记录。')
					: activities.map((act, i) => h('div', { key: act.id || i, className: 'cts-panel', style: { padding: 10 } },
						h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12 } },
							h('span', { style: { fontWeight: 500 } }, act.label || act.action),
							h('span', { className: 'font-mono', style: { fontSize: 10.5, color: 'var(--ink-secondary)' } }, act.status || '')
						),
						act.at ? h('div', { className: 'font-mono', style: { fontSize: 10.5, color: 'var(--ink-secondary)', marginTop: 2 } }, act.at) : null
					))
			) : null
		)
	);
}
