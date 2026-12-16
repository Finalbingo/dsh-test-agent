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
	const [currentPkg, setCurrentPkg] = React.useState(null);
	const [auditData, setAuditData] = React.useState(null);
	const [summaryInfo, setSummaryInfo] = React.useState(null);
	const [downloads, setDownloads] = React.useState([]);
	const [exportMeta, setExportMeta] = React.useState(null);
	const [selectedPkgId, setSelectedPkgId] = React.useState('');
	const [exportTemplate, setExportTemplate] = React.useState(() => {
		try { return localStorage.getItem('cts.nb.exportTemplate') || 'standard'; } catch { return 'standard'; }
	});
	const [loading, setLoading] = React.useState(false);
	const [busy, setBusy] = React.useState('');
	const loadSeqRef = React.useRef(0);

	const loadAll = React.useCallback(async () => {
		const seq = ++loadSeqRef.current;
		if (!projectId) return;
		setLoading(true);
		try {
			const [artRes, pkgRes] = await Promise.all([
				apiCall('artifacts.load', { project: projectId, module: moduleId }).catch(() => null),
				apiCall('package.list', { project: projectId, module: moduleId }).catch(() => ({ items: [] }))
			]);
			if (seq !== loadSeqRef.current) return;
			setArt(artRes);
			setPkgList(toArray(pkgRes?.packages || pkgRes?.items));
			setCurrentPkg(pkgRes?.current || null);
		} catch (e) {
			if (seq === loadSeqRef.current) notify(e.message || '加载交付数据失败', 'fail');
		} finally {
			if (seq === loadSeqRef.current) setLoading(false);
		}
	}, [projectId, moduleId, notify]);

	React.useEffect(() => {
		loadSeqRef.current += 1;
		setArt(null);
		setPkgList([]);
		setCurrentPkg(null);
		setDownloads([]);
		setExportMeta(null);
		setSelectedPkgId('');
	}, [projectId, moduleId]);

	React.useEffect(() => { loadAll(); }, [loadAll, revision]);

	const cases = art?.cases?.items || [];
	const points = art?.points?.items || [];
	const facts = art?.facts?.items || [];
	const approvedCases = cases.filter((c) => c.review_status === 'approved').length;
	const triageCases = art?.triage?.cases || {};
	const triageCounts = triageCases.counts || {};
	const greenCount = triageCounts.green ?? toArray(triageCases.green).length;
	const deliveryInfo = art?.delivery || {};
	const latestPkg = currentPkg || (pkgList.length ? pkgList[pkgList.length - 1] : null);
	const orderedPkgs = [...pkgList].reverse();
	const frozenPkg = currentPkg?.status === 'frozen'
		? currentPkg
		: (isFrozen ? orderedPkgs.find((p) => p.status === 'frozen') || null : null);
	const isFrozenDelivery = Boolean(isFrozen || currentPkg?.status === 'frozen');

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
			if (sumRes) setSummaryInfo(sumRes);
			await loadAll();
			notify('AI 质量审阅已完成', 'pass');
		} catch (e) {
			notify(e.message, 'fail');
		} finally {
			setBusy('');
		}
	};

	const handleFreezePackage = async () => {
		if (deliveryInfo?.blocker) {
			notify(`存在门禁阻断，暂不可冻结：${deliveryInfo.blocker.message || deliveryInfo.blocker.step}`, 'warn', 6000);
			return;
		}
		setBusy('freeze');
		try {
			await apiCall('package.freeze', { project: projectId, module: moduleId, note: '工作台交付冻结' });
			setDownloads([]);
			setExportMeta(null);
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
			setDownloads([]);
			setExportMeta(null);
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
		if (isFrozenDelivery && !frozenPkg?.package_id) {
			notify('未找到当前冻结交付包版本，请刷新页面后重试', 'warn');
			return;
		}
		setBusy('export');
		try {
			if (isFrozenDelivery) {
				const res = await apiCall('package.export', {
					project: projectId,
					module: moduleId,
					package_id: frozenPkg.package_id,
					export_template: exportTemplate,
					bundle: true
				});
				const files = res?.downloads || res?.files || [];
				setDownloads(Array.isArray(files) ? files : []);
				setExportMeta({
					count: res?.count ?? frozenPkg?.artifacts?.cases?.count ?? cases.length,
					status: 'frozen',
					packageId: frozenPkg.package_id,
					version: frozenPkg.version ?? null,
					bench_verified: Boolean(res?.bench_verified ?? frozenPkg?.bench_verified)
				});
				notify(`已生成正式交付包 ${frozenPkg.package_id}（xlsx / html / json / md）`, 'pass');
			} else {
				const res = await apiCall('artifacts.exportBundle', { project: projectId, module: moduleId, export_template: exportTemplate });
				const files = res?.files || res?.downloads || [];
				setDownloads(Array.isArray(files) ? files : []);
				setExportMeta(res ? {
					count: res.count,
					status: res.status || 'candidate',
					packageId: '',
					version: null,
					bench_verified: Boolean(res.bench_verified)
				} : null);
				notify('已生成候选评审包（xlsx / html / json / md）', 'pass');
			}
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
				{ label: '可绿灯签收', value: greenCount, delta: `红 ${triageCounts.red ?? 0} · 黄 ${triageCounts.yellow ?? 0}`, tone: (triageCounts.red ?? 0) > 0 ? 'warn' : 'pass' },
				{
					label: '交付包版本',
					value: (loading && !art && !latestPkg) ? '加载中…' : (latestPkg?.version ? `v${latestPkg.version}` : '未冻结'),
					delta: isFrozen ? '已冻结' : '草稿态',
					tone: isFrozen ? 'pass' : 'muted'
				}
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
					h('select', {
						className: 'cts-select',
						'aria-label': '导出模板选择',
						style: { width: 'auto', minWidth: 168, height: 32, fontSize: 12 },
						value: exportTemplate,
						onChange: (e) => {
							const v = e.target.value;
							setExportTemplate(v);
							try { localStorage.setItem('cts.nb.exportTemplate', v); } catch {}
						}
					},
						h('option', { value: 'standard' }, '标准归档模板 (29列 standard)'),
						h('option', { value: 'execution' }, '执行精简模板 (14列 execution)')
					),
					h('button', {
						type: 'button',
						className: 'cts-btn primary',
						disabled: loading || (!cases.length && !(frozenPkg?.artifacts?.cases?.count > 0)) || busy === 'export' || (isFrozenDelivery && !frozenPkg?.package_id),
						onClick: handleExportBundle
					},
						busy === 'export' ? '导出中…' : (isFrozenDelivery ? '导出正式交付包 (xlsx/html/json/md)' : '导出候选评审包 (xlsx/html/json/md)')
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

					// 质量门禁与交付体检
					h('div', { className: 'cts-panel' },
						h('div', { className: 'cts-panel-head' },
							h('span', { className: 'cts-panel-title' }, '质量门禁与交付体检'),
							h('span', { className: `cts-badge ${isFrozen ? 'pass' : (deliveryInfo.blocker ? 'warn' : 'pass')}` },
								isFrozen ? '已冻结基线' : (deliveryInfo.blocker ? '存在门禁阻断' : '门禁检查就绪')
							)
						),
						h('div', { style: { padding: 14, display: 'flex', flexDirection: 'column', gap: 10 } },
							isFrozen ? h('div', { className: 'cts-badge pass', style: { whiteSpace: 'normal', padding: '8px 10px', width: '100%' } },
								'当前交付包已签字冻结并可导出；如需继续调整用例或重新评审，请先点击右上角「派生新草稿版本」。'
							) : (deliveryInfo.blocker ? h('div', { className: 'cts-badge fail', style: { whiteSpace: 'normal', padding: '8px 10px', width: '100%' } },
								`阻断项 (${deliveryInfo.blocker.step || 'gate'})：${deliveryInfo.blocker.message || '请先处理阻断问题'}`
							) : null),
							h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
								h('span', { className: 'cts-badge pass font-mono tnum' }, `已签收 ${triageCounts.approved ?? approvedCases}`),
								h('span', { className: 'cts-badge accent font-mono tnum' }, `绿灯待签 ${greenCount}`),
								h('span', { className: `cts-badge ${(triageCounts.yellow ?? 0) > 0 ? 'warn' : ''} font-mono tnum` }, `黄灯复核 ${triageCounts.yellow ?? 0}`),
								h('span', { className: `cts-badge ${(triageCounts.red ?? 0) > 0 ? 'fail' : ''} font-mono tnum` }, `红灯阻断 ${triageCounts.red ?? 0}`),
								deliveryInfo.assertions ? h('span', { className: 'cts-badge font-mono tnum' },
									`断言覆盖 ${deliveryInfo.assertions.covered ?? 0}/${deliveryInfo.assertions.required ?? 0}${deliveryInfo.assertions.deferred ? `（延期 ${deliveryInfo.assertions.deferred}）` : ''}`
								) : null,
								(deliveryInfo.missingCases || 0) > 0 ? h('span', { className: 'cts-badge warn font-mono tnum' }, `缺用例 ${deliveryInfo.missingCases}`) : null,
								(deliveryInfo.incompleteCases || 0) > 0 ? h('span', { className: 'cts-badge warn font-mono tnum' }, `判据未全 ${deliveryInfo.incompleteCases}`) : null,
								(deliveryInfo.deferralsPending || 0) > 0 ? h('span', { className: 'cts-badge warn font-mono tnum' }, `待批延期 ${deliveryInfo.deferralsPending}`) : null,
								(deliveryInfo.staleImages || 0) > 0 ? h('span', { className: 'cts-badge warn font-mono tnum' }, `过期配图 ${deliveryInfo.staleImages}`) : null,
								(deliveryInfo.failedPoints || 0) > 0 ? h('span', { className: 'cts-badge fail font-mono tnum' }, `失败测试点 ${deliveryInfo.failedPoints}`) : null,
								(deliveryInfo.droppedPoints || 0) > 0 ? h('span', { className: 'cts-badge warn font-mono tnum' }, `被过滤测试点 ${deliveryInfo.droppedPoints}`) : null,
								deliveryInfo.first_review?.denominator ? h('span', { className: 'cts-badge font-mono tnum' },
									`一次通过 ${deliveryInfo.first_review.passed ?? 0}/${deliveryInfo.first_review.denominator}（退回 ${deliveryInfo.first_review.returned ?? 0}）`
								) : null
							)
						)
					),

					// 导出下载列表
					downloads.length ? h('div', { className: 'cts-panel' },
						h('div', { className: 'cts-panel-head' },
							h('span', { className: 'cts-panel-title' }, exportMeta?.status === 'frozen' ? '本轮导出文件 · 正式冻结交付' : '本轮导出文件 · 候选评审'),
							exportMeta ? h('span', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
								`${exportMeta.packageId ? `${exportMeta.packageId}${exportMeta.version ? ` (v${exportMeta.version})` : ''} · ` : ''}共 ${exportMeta.count ?? cases.length} 条 · ${exportMeta.status === 'frozen' ? '正式冻结 (frozen)' : exportMeta.status === 'candidate' ? '候选评审 (candidate)' : (exportMeta.status || 'draft')}${exportMeta.bench_verified ? ' · 台架已验' : ''}`
							) : null
						),
						h('div', { style: { padding: 14, display: 'flex', gap: 10, flexWrap: 'wrap' } },
							downloads.map((d, idx) => h('a', {
								key: idx,
								className: 'cts-btn sm primary',
								href: d.url || downloadUrl({ project: projectId, file: d.file || d.path }),
								...(d.name ? { download: d.name } : {})
							}, `下载 ${d.label || d.key || d.format || d.name || '文件'}`))
						)
					) : null,

					// AI 交付总结 / 信号审计结果
					(summaryInfo?.summary || auditData) ? h('div', { className: 'cts-panel', style: { padding: 16 } },
						summaryInfo?.counts ? h('div', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)', marginBottom: 8 } },
							`审阅统计：${Object.entries(summaryInfo.counts).map(([k, v]) => `${k} ${v}`).join(' · ')}${summaryInfo.versions ? ` ｜ 版本大纲 v${summaryInfo.versions.outline || 0} / 点 v${summaryInfo.versions.points || 0} / 用例 v${summaryInfo.versions.cases || 0}` : ''}`
						) : null,
						summaryInfo?.summary ? h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'var(--font-body)', fontSize: 12.5 } }, summaryInfo.summary) : null,
						auditData ? h('div', { className: 'font-mono', style: { fontSize: 12, marginTop: summaryInfo?.summary ? 12 : 0 } },
							`信号审计：识别 ${auditData.seen ?? 0} 项 · DBC 匹配 ${auditData.known ?? 0} 项 · 未知 ${auditData.unknown ?? 0} 项 · 可重映射 ${auditData.remappable ?? 0} 项 · 新增问题 ${auditData.created ?? 0} 条${toArray(auditData.samples).length ? `（样例：${toArray(auditData.samples).slice(0, 5).join(', ')}）` : ''}`
						) : null
					) : null,

					// 历史冻结版本记录
					orderedPkgs.length ? (() => {
						const activePkg = orderedPkgs.find((p) => p.package_id === selectedPkgId) || null;
						return h('div', { id: 'cts-delivery-packages', style: { display: 'flex', flexDirection: 'column', gap: 12 } },
							h('div', { className: 'cts-table-wrap' },
								h('table', { className: 'cts-table' },
									h('thead', null, h('tr', null,
										h('th', null, '交付包 ID'),
										h('th', null, '版本'),
										h('th', null, '需求基线'),
										h('th', null, '产物快照'),
										h('th', null, '备注'),
										h('th', null, '状态'),
										h('th', null, '冻结时间')
									)),
									h('tbody', null,
										orderedPkgs.map((pkg) => {
											const snap = pkg.artifacts || {};
											const snapText = ['facts', 'points', 'cases'].filter((k) => snap[k]).map((k) => `${k}:${snap[k].count ?? 0}`).join(' · ');
											const isSel = selectedPkgId === pkg.package_id;
											return h('tr', {
												key: pkg.package_id,
												className: isSel ? 'selected' : '',
												onClick: () => setSelectedPkgId(isSel ? '' : pkg.package_id)
											},
												h('td', { className: 'font-mono' }, pkg.package_id),
												h('td', { className: 'font-mono tnum' }, `v${pkg.version}`),
												h('td', { className: 'font-mono tnum' }, pkg.ecsm?.version ? `v${pkg.ecsm.version}` : '—'),
												h('td', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)' } }, snapText || '—'),
												h('td', { style: { fontSize: 12, color: 'var(--ink-secondary)' } }, pkg.note || '—'),
												h('td', null, h('span', { className: `cts-badge ${pkg.status === 'frozen' ? 'pass' : 'warn'}` }, pkg.status)),
												h('td', { className: 'font-mono tnum', style: { color: 'var(--ink-secondary)' } }, pkg.frozen_at || '—')
											);
										})
									)
								)
							),
							activePkg ? h('div', { className: 'cts-panel', style: { padding: 14, display: 'flex', flexDirection: 'column', gap: 8 } },
								h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
									h('span', { style: { fontWeight: 600, fontSize: 13 } }, `交付包快照明细 · ${activePkg.package_id} (v${activePkg.version})`),
									h('button', { type: 'button', className: 'cts-btn sm', onClick: () => setSelectedPkgId('') }, '收起')
								),
								h('div', { className: 'font-mono tnum', style: { fontSize: 11.5, color: 'var(--ink-secondary)' } },
									`状态：${activePkg.status} · 需求基线：${activePkg.ecsm?.version ? `v${activePkg.ecsm.version}` : '—'} · 冻结时间：${activePkg.frozen_at || '—'}${activePkg.note ? ` · 备注：${activePkg.note}` : ''}`
								),
								activePkg.artifacts ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
									Object.entries(activePkg.artifacts).map(([k, v]) => h('span', { key: k, className: 'cts-badge font-mono tnum' },
										`${k}: ${v?.count ?? 0}${v?.digest ? ` (${String(v.digest).slice(0, 8)})` : ''}`
									))
								) : null
							) : null
						);
					})() : null
				)
		)
	);
}
