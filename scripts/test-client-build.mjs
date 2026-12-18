import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const code = fs.readFileSync(path.join(rootDir, 'client.js'), 'utf8');

let loadedModule = null;
const noop = () => {};
const mockReact = {
	createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
	createContext: (val) => ({ Provider: 'Provider', _default: val }),
	useContext: (ctx) => ctx._default,
	useState: (init) => [typeof init === 'function' ? init() : init, noop],
	useEffect: noop,
	useCallback: (fn) => fn,
	useMemo: (fn) => fn(),
	useRef: (init) => ({ current: init }),
	Fragment: 'Fragment',
	Component: class Component { constructor(p) { this.props = p; } }
};

const sandbox = {
	window: {
		__ModuleLoader__: {
			load(mod) {
				loadedModule = mod;
			}
		}
	},
	localStorage: {
		getItem: () => '',
		setItem: noop,
		removeItem: noop
	},
	fetch: async () => ({ ok: true, json: async () => ({ ok: true, state: { projects: [] } }) }),
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval
};
sandbox.globalThis = sandbox;

vm.runInNewContext(code, sandbox, { filename: 'client.js' });

assert.ok(loadedModule, 'client.js 应调用 window.__ModuleLoader__.load');
assert.equal(loadedModule.id, 'dsh-cts-agent');

const plugin = loadedModule.factory((name) => {
	assert.equal(name, 'react');
	return mockReact;
});
assert.deepEqual(Array.from(plugin.inject), ['slots']);
assert.equal(typeof plugin.apply, 'function');

const injected = [];
const registered = [];
plugin.apply({
	slots: {
		inject(slot, fn) {
			injected.push(slot);
			fn();
		},
		register(meta, comp) {
			registered.push({ meta, comp });
			return { meta, comp };
		}
	}
});

assert.deepEqual(injected, ['main', 'sidebar.panellist']);
assert.equal(registered.length, 2);
assert.equal(registered[0].meta.key, 'cts-agent');
assert.equal(registered[1].meta.id, 'cts-agent');
assert.equal(registered[1].meta.label(), '测试 Agent');

const tree = registered[0].comp();
assert.ok(tree && tree.type, 'main 插槽组件应可正常渲染虚拟节点');

// 回归校验：SSE 回调抛出的业务 error 绝不能被 JSON 解析 try/catch 吞掉
const { streamSse } = await import('../web/api/sse.js');
const origFetch = globalThis.fetch;
try {
	const enc = new TextEncoder();
	globalThis.fetch = async () => ({
		ok: true,
		body: new ReadableStream({
			start(c) {
				c.enqueue(enc.encode('event: error\ndata: {"message":"请选择要整理的功能"}\n\n'));
				c.close();
			}
		})
	});
	await assert.rejects(
		() => streamSse('/cts/api/generate', {}, (ev, data) => {
			if (ev === 'error') throw new Error(data.message);
		}),
		/请选择要整理的功能/
	);
} finally {
	globalThis.fetch = origFetch;
}

// 回归校验：已落盘 expected 为数组的历史用例不会导致 lint() 崩溃，applyPatch 统一存为字符串
const { lint, applyPatch } = await import('../artifacts.js');
const arrayCase = {
	case_id: 'C-0007',
	point_id: 'T-0007',
	steps: ['S1. 打开页面并触发告警'],
	expected: ['显示红色告警图标', '持续 3s'],
	basis: 'F-0001'
};
const lintErrors = lint([arrayCase], new Set(['T-0007']), new Set(['F-0001']));
assert.ok(!lintErrors.some((e) => e.code === 'EXPECTED_EMPTY' || e.code === 'LINT_ITEM_ERROR'), 'array expected should not crash lint');
const patchedDoc = { items: [{ ...arrayCase }] };
const patched = applyPatch(patchedDoc, 'C-0007', { expected: ['第一行', '第二行'] }, 'cases');
assert.equal(patched.expected, '第一行\n第二行');

// 回归校验：saveArtifact 通过 meta 保留 points 的来源元数据（source_kind / source_ecsm_digest / source_outline_digest）
const os = await import('node:os');
const { save: saveArtifact, load: loadArtifact } = await import('../artifacts.js');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-meta-'));
try {
	await saveArtifact(tmpRoot, 'P-test', 'points', {
		version: 1,
		items: [{ point_id: 'T-0001', review_status: 'candidate' }],
		meta: { source_kind: 'contracts', source_ecsm_digest: 'ecsm-123', source_outline_digest: 'out-456' }
	});
	const loadedPts = await loadArtifact(tmpRoot, 'P-test', 'points');
	assert.equal(loadedPts.source_kind, 'contracts');
	assert.equal(loadedPts.source_ecsm_digest, 'ecsm-123');
	assert.equal(loadedPts.source_outline_digest, 'out-456');
} finally {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// 回归校验：构建出的 client.js 中 DeliveryStep 冻结态走 package.export，JobsDrawer 续跑与禁用态对齐后端
{
	const stateQueue = [];
	let stateIdx = 0;
	let mockCtxValue = {};
	const apiCalls = [];
	const hooksReact = {
		...mockReact,
		createContext: (val) => ({ Provider: 'Provider', _default: val }),
		useContext: () => mockCtxValue,
		useState: (init) => {
			const val = stateIdx < stateQueue.length
				? stateQueue[stateIdx]
				: (typeof init === 'function' ? init() : init);
			stateIdx += 1;
			return [val, noop];
		}
	};
	const findNodes = (node, pred, out = []) => {
		if (!node || typeof node !== 'object') return out;
		if (Array.isArray(node)) { node.forEach((n) => findNodes(n, pred, out)); return out; }
		if (pred(node)) out.push(node);
		if (node.children) findNodes(node.children, pred, out);
		return out;
	};
	const textOf = (node) => {
		if (node == null || typeof node === 'boolean') return '';
		if (typeof node === 'string' || typeof node === 'number') return String(node);
		if (Array.isArray(node)) return node.map(textOf).join('');
		return textOf(node.children);
	};

	let uiMod = null;
	const uiStorage = new Map();
	const uiSandbox = {
		window: { __ModuleLoader__: { load(m) { uiMod = m; } } },
		localStorage: { getItem: (key) => uiStorage.get(key), setItem: (key, value) => uiStorage.set(key, value), removeItem: (key) => uiStorage.delete(key) },
		fetch: async (_url, opts) => {
			apiCalls.push(JSON.parse(opts.body));
			return {
				ok: true,
				json: async () => ({ ok: true, state: { count: 594, downloads: [], files: [], status: 'candidate' } })
			};
		},
		setTimeout, clearTimeout, setInterval, clearInterval
	};
	uiSandbox.globalThis = uiSandbox;
	vm.runInNewContext(code, uiSandbox, { filename: 'client.js' });
	const uiRegs = [];
	uiMod.factory(() => hooksReact).apply({
		slots: {
			inject: (_s, fn) => fn(),
			register: (meta, comp) => { uiRegs.push({ meta, comp }); return { meta, comp }; }
		}
	});
	// 从 Boundary -> Page -> WorkspaceProvider -> WorkbenchShell 取出组件引用
	const boundaryVnode = uiRegs[0].comp();
	const pageVnode = new boundaryVnode.type({ ...boundaryVnode.props, children: boundaryVnode.children[0] }).render();
	const providerVnode = pageVnode.type();
	mockCtxValue = { projectId: 'P-1', moduleId: 'M-1', route: 'delivery', jobs: [], workbench: {} };
	stateIdx = 0;
	stateQueue.length = 0;
	const shellVnode = providerVnode.children[0].type();
	const compMap = new Map();
	for (const n of findNodes(shellVnode, (x) => typeof x.type === 'function')) {
		compMap.set(n.type.name, n.type);
	}
	const DeliveryStepComp = compMap.get('DeliveryStep');
	const JobsDrawerComp = compMap.get('JobsDrawer');
	assert.ok(DeliveryStepComp && JobsDrawerComp, '应能从 client.js 解析 DeliveryStep 与 JobsDrawer');

	// 1. DeliveryStep 冻结态点击导出必须走 package.export
	const frozenPkg = { package_id: 'PKG-001-12345678', version: 1, status: 'frozen', artifacts: { cases: { count: 594 } } };
	mockCtxValue = {
		projectId: 'P-1', moduleId: 'M-1', workbench: {}, isFrozen: true, isReadonly: false, canEdit: false,
		refreshWorkbench: async () => {}, navigate: noop, notify: noop, revision: 0, bumpRevision: noop
	};
	stateQueue.splice(0, stateQueue.length, { cases: { items: [{ case_id: 'C-1' }] }, points: { items: [] }, facts: { items: [] }, delivery: {} }, [frozenPkg], frozenPkg);
	stateIdx = 0;
	const frozenTree = DeliveryStepComp();
	const frozenBtn = findNodes(frozenTree, (n) => n.type === 'button' && textOf(n).includes('导出正式交付包'))[0];
	assert.ok(frozenBtn && !frozenBtn.props.disabled, '冻结态导出正式交付包按钮应可用');
	await frozenBtn.props.onClick();
	assert.deepEqual(apiCalls.at(-1), {
		action: 'package.export', project: 'P-1', module: 'M-1', package_id: 'PKG-001-12345678', export_template: 'standard', bundle: true
	});

	const templateSelect = findNodes(frozenTree, (n) => n.props?.['aria-label'] === '导出模板选择')[0];
	assert.equal(templateSelect.props.value, 'standard');
	templateSelect.props.onChange({ target: { value: 'execution' } });

	// 2. DeliveryStep 草稿态点击导出仍走 artifacts.exportBundle
	mockCtxValue = { ...mockCtxValue, isFrozen: false, canEdit: true };
	stateQueue.splice(0, stateQueue.length, { cases: { items: [{ case_id: 'C-1' }] }, points: { items: [] }, facts: { items: [] }, delivery: {} }, [], null);
	stateIdx = 0;
	const draftTree = DeliveryStepComp();
	assert.equal(findNodes(draftTree, (n) => n.props?.['aria-label'] === '导出模板选择')[0].props.value, 'execution');
	const draftBtn = findNodes(draftTree, (n) => n.type === 'button' && textOf(n).includes('导出候选评审包'))[0];
	assert.ok(draftBtn && !draftBtn.props.disabled, '草稿态导出候选评审包按钮应可用');
	await draftBtn.props.onClick();
	assert.deepEqual(apiCalls.at(-1), { action: 'artifacts.exportBundle', project: 'P-1', module: 'M-1', export_template: 'execution' });

	// 3. JobsDrawer：无 failedCount 的 failed 任务、paused、孤立 queued 均有续跑入口，冻结态全部禁用
	const sampleJobs = [
		{ job_id: 'J-fail0', kind: 'cases', status: 'failed', error: '服务重启中断' },
		{ job_id: 'J-pause', kind: 'cases', status: 'paused', progress: { label: '生成中', batchDone: 2, batchTotal: 5, produced: 8 } },
		{ job_id: 'J-queue', kind: 'cases', status: 'queued', resume_pending: true },
		{ job_id: 'J-stop', kind: 'cases', status: 'completed', result: { stopped: '暂停', missing: 3 } }
	];
	mockCtxValue = {
		projectId: 'P-1', drawer: 'jobs', setDrawer: noop, liveRun: null, steerLiveRun: noop, pauseLiveRun: noop,
		startGenerate: noop, jobs: sampleJobs, refreshJobs: async () => [], refreshWorkbench: async () => {},
		bumpRevision: noop, notify: noop, canEdit: true, isFrozen: false, isReadonly: false
	};
	stateQueue.length = 0;
	stateIdx = 0;
	const jobsTree = JobsDrawerComp();
	const resumeBtns = findNodes(jobsTree, (n) => n.type === 'button' && textOf(n).includes('从断点续跑'));
	const triggerBtn = findNodes(jobsTree, (n) => n.type === 'button' && textOf(n).includes('触发续跑'))[0];
	const retryBtn = findNodes(jobsTree, (n) => n.type === 'button' && textOf(n).includes('续跑未完成/失败项'))[0];
	assert.equal(resumeBtns.length, 2, 'failed（即使 failedCount=0）与 paused 均应提供断点续跑按钮');
	assert.ok(triggerBtn && !triggerBtn.props.disabled, '无运行中任务时孤立 queued 应可触发续跑');
	assert.ok(retryBtn && !retryBtn.props.disabled, 'completed 带缺口应可重试未完成项');
	await resumeBtns[0].props.onClick();
	assert.equal(apiCalls.at(-1).action, 'jobs.resume');

	mockCtxValue = { ...mockCtxValue, canEdit: false, isFrozen: true };
	stateIdx = 0;
	const frozenJobsTree = JobsDrawerComp();
	const frozenResumeBtns = findNodes(frozenJobsTree, (n) => n.type === 'button' && (textOf(n).includes('续跑') || textOf(n).includes('重试')));
	assert.ok(frozenResumeBtns.length >= 4 && frozenResumeBtns.every((b) => b.props.disabled === true), '冻结态下所有续跑按钮必须禁用');
}

console.log('test-client-build: all assertions passed');
