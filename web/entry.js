import { WorkspaceProvider, useWorkspace } from './store/workspace.js';
import { TopBar, BlockerBanner, StatusFooter, EvidenceModal, ConfirmModal, ToastHost } from './components/ui.js';
import { ProjectsHome } from './pages/ProjectsHome.js';
import { MaterialsStep } from './pages/MaterialsStep.js';
import { RequirementsStep } from './pages/RequirementsStep.js';
import { TestingStep } from './pages/TestingStep.js';
import { DeliveryStep } from './pages/DeliveryStep.js';
import { AssetCenterPage } from './pages/AssetCenterPage.js';
import { CopilotDrawer } from './drawers/CopilotDrawer.js';
import { JobsDrawer } from './drawers/JobsDrawer.js';
import { GovernanceDrawer } from './drawers/GovernanceDrawer.js';

function WorkbenchShell() {
	const { projectId, route } = useWorkspace();

	const renderPage = () => {
		if (route === 'assets') return h(AssetCenterPage);
		if (!projectId || route === 'projects') return h(ProjectsHome);
		if (route === 'materials') return h(MaterialsStep);
		if (route === 'requirements') return h(RequirementsStep);
		if (route === 'testing') return h(TestingStep);
		if (route === 'delivery') return h(DeliveryStep);
		return h(ProjectsHome);
	};

	return h('div', { className: 'cts-root' },
		h('style', null, NORTHBEAM_CSS),
		h(TopBar),
		projectId && route !== 'projects' && route !== 'assets' ? h(BlockerBanner) : null,
		h('div', { className: 'cts-scroll' }, renderPage()),
		h(StatusFooter),
		h(CopilotDrawer),
		h(JobsDrawer),
		h(GovernanceDrawer),
		h(EvidenceModal),
		h(ConfirmModal),
		h(ToastHost)
	);
}

function Page() {
	return h(WorkspaceProvider, null, h(WorkbenchShell));
}

class Boundary extends React.Component {
	constructor(props) {
		super(props);
		this.state = { error: null };
	}
	static getDerivedStateFromError(error) {
		return { error };
	}
	render() {
		if (this.state.error) {
			return h('div', { style: { padding: 24, fontFamily: 'monospace', color: '#C63749' } },
				`CTS 工作台渲染异常：${this.state.error.message}`,
				h('div', { style: { marginTop: 12 } },
					h('button', { type: 'button', onClick: () => this.setState({ error: null }) }, '重新加载工作台')
				)
			);
		}
		return this.props.children;
	}
}

function Icon({ size }) {
	const edge = size || 18;
	return h('svg', { viewBox: '0 0 24 24', width: edge, height: edge, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', 'aria-hidden': true },
		h('rect', { x: 4, y: 4.5, width: 16, height: 15, rx: 0 }),
		h('path', { d: 'M8 10h5M8 13.5h3' }),
		h('path', { d: 'M13.5 15.5l1.6-2.6 1.6 4 1.6-3' })
	);
}

const PANEL_ID = 'cts-agent';

export function apply(ctx) {
	ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(Boundary, null, h(Page))));
	ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
		name: 'sidebar.panellist',
		id: PANEL_ID,
		order: 12,
		label: () => '测试 Agent'
	}, Icon));
}
