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

console.log('test-client-build: all assertions passed');
