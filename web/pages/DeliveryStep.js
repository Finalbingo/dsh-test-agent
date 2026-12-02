import { apiCall, downloadUrl, toArray } from '../api/rpc.js';
import { useWorkspace } from '../store/workspace.js';
import { KpiStrip, FunnelStrip } from '../components/ui.js';

export function DeliveryStep() {
	const {
		projectId, moduleId, workbench, isFrozen, isReadonly, canEdit,
		refreshWorkbench, navigate, notify, revision, bumpRevision
	} = useWorkspace();

	const [art, setArt] = React.useState(null);
	const [pkgList, setPkgList] = React.useState([]);
	const [auditData, setAuditData] = React.useState(null);
	const [summaryText, setSummaryText] = React.useState('');
	const [downloads, setDownloads] = React.useState([]);
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');

	const loadAll = React.useCallback(async () => {
		if (!projectId) return;
		setLoading(true);
		try {
			const [artRes, pkgRes] = await Promise.all([
				apiCall('artifacts.load', { project: projectId, module: moduleId }).catch(() => null),
				apiCall('package.list', { project: projectId, module: moduleId }).catch(() => ({ items: [] }))
			]);
			setArt(artRes);
			setPkgList(toArray(pkgRes?.packages || pkgRes?.items));
		} catch (e) {
			notify(e.message || '加载交付数据失败', 'fail');
		} finally {
			setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => { loadAll(); }, [loadAll, revision]);

	const cases = art?.cases?.items || [];
	const points = art?.points?.items || [];
	const facts = art?.facts?.items || [];
	const approvedCases = cases.filter((c) => c.review_status === 'approved').length;
	const triageCases = art?.triage?.cases || {};
	const greenCount = (triageCases.green || []).length;

	const funnelStages = [
		{ name: '证据片段', count: workbench?.basis?.evidence_items ?? 0 },
		{ name: '产品事实', count: facts.length },
		{ name: '测试点', count: points.length },
		{ name: '生成用例', count: cases.length },
		{ name: '已签收绿灯', count: approvedCases }
	];

	const handleHumanSignoff = async () => {
		setBusy('signoff');
		try {
			const res = await apiCall('review.humanSignoff', { project: projectId, module: moduleId, kind: 'cases', scope: 'green_and_p0_passed' });
			const approvedList = toArray(res?.approved);
			const blockedList = toArray(res?.blocked);
			await loadAll();
			await refreshWorkbench();
			bumpRevision();
			if (approvedList.length > 0 && blockedList.length > 0) {
				notify(`已签收 ${approvedList.length} 条绿灯用例；另有 ${blockedList.length} 条因阻断或待补项未签收，请前往测试用例复核`, 'warn', 6500);
			} else if (approvedList.length > 0) {
				notify(`已成功签收 ${approvedList.length} 条绿灯用例`, 'pass');
			} else {
				notify(`本次签收 0 条：${blockedList.length ? `${blockedList.length} 条存在阻断或待补项，` : ''}请前往「测试与用例」逐条复核或补齐`, 'warn', 6500);
			}
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleRunAudit = async () => {
		setBusy('audit');
		try {
			const res = await apiCall('signals.audit', { project: projectId, module: moduleId });
			setAuditData(res);
			notify('信号门禁审计已完成', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleRunAgentsReview = async () => {
		setBusy('agents');
		try {
			await apiCall('agents.run', { project: projectId, module: moduleId, stage: 'cases' });
			const sumRes = await apiCall('agent.review.deliverySummary', { project: projectId, module: moduleId }).catch(() => null);
			if (sumRes?.summary) setSummaryText(sumRes.summary);
			await loadAll();
			notify('AI 质量审阅已完成', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleFreezePackage = async () => {
		setBusy('freeze');
		try {
			await apiCall('package.freeze', { project: projectId, module: moduleId, note: '工作台交付冻结' });
			await loadAll();
			await refreshWorkbench();
			bumpRevision();
			notify('交付包已冻结，现可导出正式包', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleForkPackage = async () => {
		setBusy('fork');
		try {
			await apiCall('package.fork', { project: projectId, module: moduleId, note: '派生新修订版本' });
			await loadAll();
			await refreshWorkbench();
			bumpRevision();
			notify('已派生新草稿版本，恢复可编辑状态', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleExportBundle = async () => {
		setBusy('export');
		try {
			const res = await apiCall('artifacts.exportBundle', { project: projectId, module: moduleId });
			const files = res?.files || res?.downloads || [];
			setDownloads(Array.isArray(files) ? files : []);
			notify('已生成多格式交付包（xlsx / html / json / md）', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	return h('div', null,
		h(KpiStrip, {
			items: [
				{ label: '用例总规模', value: cases.length, delta: `测试点 ${points.length}` },
				{ label: '已签收用例', value: approvedCases, delta: cases.length ? `${Math.round((approvedCases / cases.length) * 100)}%` : '0%', tone: approvedCases === cases.length && cases.length > 0 ? 'pass' : 'warn' },
				{ label: '可绿灯签收', value: greenCount, delta: '门禁自动评估' },
				{ label: '交付包版本', value: pkgList.length ? `v${pkgList[0].version || pkgList.length}` : '未冻结', delta: isFrozen ? '已冻结' : '草稿态', tone: isFrozen ? 'pass' : 'muted' }
			]
		}),
		h('main', { className: 'cts-main' },
			h('div', { className: 'cts-section-head' },
				h('h2', { className: 'cts-h2' }, '质量体检与交付'),
				h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
					h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'audit', onClick: handleRunAudit }, busy === 'audit' ? '审计中…' : '信号硬核对'),
					h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'agents', onClick: handleRunAgentsReview }, busy === 'agents' ? '审阅中…' : 'AI 质量审阅'),
					h('button', { type: 'button', className: 'cts-btn', disabled: !canEdit || busy === 'signoff', onClick: handleHumanSignoff }, busy === 'signoff' ? '签收中…' : '一键绿灯签收'),
					isFrozen
						? (!isReadonly ? h('button', { type: 'button', className: 'cts-btn', disabled: busy === 'fork', onClick: handleForkPackage }, '派生新草稿版本') : null)
						: h('button', { type: 'button', className: 'cts-btn primary', disabled: !canEdit || !cases.length || busy === 'freeze', onClick: handleFreezePackage },
							busy === 'freeze' ? '冻结中…' : '冻结交付包'
						),
					h('button', { type: 'button', className: 'cts-btn primary', disabled: !cases.length || busy === 'export', onClick: handleExportBundle },
						busy === 'export' ? '导出中…' : '导出交付包 (xlsx/html/json/md)'
					)
				)
			),

			loading ? h('div', { className: 'cts-panel', style: { padding: 16 } }, h('div', { className: 'cts-skeleton', style: { height: 140 } }))
				: h('div', { style: { display: 'flex', flexDirection: 'column', gap: 20 } },
					// 5 阶质量漏斗
					h('div', { className: 'cts-panel' },
						h('div', { className: 'cts-panel-head' },
							h('span', { className: 'cts-panel-title' }, '端到端转化漏斗'),
							h('button', { type: 'button', className: 'cts-btn sm', onClick: () => navigate('testing', 'cases') }, '回到用例核对')
						),
						h(FunnelStrip, { stages: funnelStages })
					),

					// 导出下载列表
					downloads.length ? h('div', { className: 'cts-panel' },
						h('div', { className: 'cts-panel-head' }, h('span', { className: 'cts-panel-title' }, '本轮导出文件')),
						h('div', { style: { padding: 14, display: 'flex', gap: 10, flexWrap: 'wrap' } },
							downloads.map((d, idx) => h('a', {
								key: idx,
								className: 'cts-btn sm primary',
								href: d.url || downloadUrl({ project: projectId, file: d.file || d.path }),
								target: '_blank',
								rel: 'noopener'
							}, `下载 ${d.key || d.format || d.name || '文件'}`))
						)
					) : null,

					// AI 交付总结 / 信号审计结果
					(summaryText || auditData) ? h('div', { className: 'cts-panel', style: { padding: 16 } },
						summaryText ? h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'var(--font-body)', fontSize: 12.5 } }, summaryText) : null,
						auditData ? h('div', { className: 'font-mono', style: { fontSize: 12, marginTop: summaryText ? 12 : 0 } },
							`信号审计：识别 ${auditData.seen ?? 0} 项 · DBC 匹配 ${auditData.known ?? 0} 项 · 未知 ${auditData.unknown ?? 0} 项${toArray(auditData.samples).length ? `（样例：${toArray(auditData.samples).slice(0, 5).join(', ')}）` : ''}`
						) : null
					) : null,

					// 历史冻结版本记录
					pkgList.length ? h('div', { className: 'cts-table-wrap' },
						h('table', { className: 'cts-table' },
							h('thead', null, h('tr', null, h('th', null, '交付包 ID'), h('th', null, '版本'), h('th', null, '状态'), h('th', null, '冻结时间'))),
							h('tbody', null,
								pkgList.map((pkg) => h('tr', { key: pkg.package_id },
									h('td', { className: 'font-mono' }, pkg.package_id),
									h('td', { className: 'font-mono tnum' }, `v${pkg.version}`),
									h('td', null, h('span', { className: `cts-badge ${pkg.status === 'frozen' ? 'pass' : 'warn'}` }, pkg.status)),
									h('td', { className: 'font-mono tnum', style: { color: 'var(--ink-secondary)' } }, pkg.frozen_at || '—')
								))
							)
						)
					) : null
				)
		)
	);
}
