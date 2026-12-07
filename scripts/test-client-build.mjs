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

console.log('test-client-build: all assertions passed');
