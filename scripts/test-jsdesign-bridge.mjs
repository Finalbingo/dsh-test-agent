import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { apply as activate, normalizeJsDesignPng } from '../index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-jsdesign-bridge-'));

try {
	const projDir = path.join(tmp, 'projects', 'P-JSD');
	fs.mkdirSync(projDir, { recursive: true });
	fs.writeFileSync(path.join(projDir, 'project.json'), JSON.stringify({
		id: 'P-JSD',
		name: '即时设计测试项目',
		modules: [{ id: 'M-1', name: '仪表', keywords: ['指示灯'] }],
		quality: { sources: {} }
	}, null, 2));

	const routes = new Map();
	const cfg = { dataDir: tmp, provider: 'mock', model: 'mock-flash' };
	await activate({
		config: cfg,
		get: () => null,
		effect: (fn) => fn(),
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		connection: { requestRejection: () => undefined },
		tools: { register: () => () => {} },
		webServer: { register: ({ path: p, handler }) => { routes.set(p, handler); return () => {}; } }
	}, cfg);

	const invokeRaw = async (routePath, method, body) => {
		const baseRoute = routePath.split('?')[0];
		const handler = routes.get(baseRoute);
		assert.ok(handler, `路由未注册: ${baseRoute}`);
		const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
		const req = Object.assign(Readable.from(chunks), {
			method,
			url: routePath,
			headers: { 'content-type': 'application/json' }
		});
		const out = [];
		const headers = {};
		let statusCode = 200;
		await new Promise((resolve) => handler(req, {
			get statusCode() { return statusCode; },
			set statusCode(v) { statusCode = v; },
			setHeader(k, v) { headers[k.toLowerCase()] = v; },
			writeHead(c) { statusCode = c; },
			write(c) { out.push(Buffer.from(c)); return true; },
			end(c) { if (c) out.push(Buffer.from(c)); resolve(); },
			once() {}, on() {}
		}));
		return { statusCode, headers, buffer: Buffer.concat(out) };
	};
	const invoke = async (routePath, method, body) => {
		const res = await invokeRaw(routePath, method, body);
		const text = res.buffer.toString('utf8');
		return { statusCode: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null };
	};

	// 1. CORS 预检
	const opt = await invoke('/cts/api/jsdesign/bridge', 'OPTIONS');
	assert.equal(opt.statusCode, 204);
	assert.equal(opt.headers['access-control-allow-origin'], '*');

	// 2. 插件心跳上报文档
	const doc = {
		name: 'G207仪表-即时设计',
		fileKey: 'jsd-demo-1',
		pages: [{ id: 'p-log', name: '更新日志' }, { id: 'p-ind', name: '指示灯' }]
	};
	const p1 = await invoke('/cts/api/jsdesign/bridge', 'POST', { op: 'poll', session_id: 's-demo', document: doc });
	assert.equal(p1.json.ok, true);
	assert.equal(p1.json.cmd, null);

	// 3. 查询连接状态
	const st = await invoke('/cts/api', 'POST', { action: 'design.jsdesign.status', project: 'P-JSD', module: 'M-1' });
	assert.equal(st.json.ok, true);
	assert.equal(st.json.state.connected, true);
	assert.equal(st.json.state.fixedPort, 38123);
	assert.equal(st.json.state.document.name, 'G207仪表-即时设计');

	// 4. 触发一键导入，并模拟插件轮询领指令 + 回传节点树与画板截图
	const importPromise = invoke('/cts/api', 'POST', { action: 'design.jsdesign.import', project: 'P-JSD', module: 'M-1' });
	await new Promise((r) => setTimeout(r, 30));
	const p2 = await invoke('/cts/api/jsdesign/bridge', 'POST', { op: 'poll', session_id: 's-demo', document: doc });
	assert.equal(p2.json.cmd?.op, 'dump_all');

	// 最小 1x1 合法 PNG base64
	const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
	const dumpRes = await invoke('/cts/api/jsdesign/bridge', 'POST', {
		op: 'result',
		cmd_id: p2.json.cmd.cmd_id,
		ok: true,
		data: {
			document: doc,
			pageTrees: [
				{
					id: 'p-log',
					name: '更新日志',
					nodes: [
						{ id: 'b-log', type: 'FRAME', name: '修改日志', parent: 'p-log', visible: true, box: { x: 0, y: 0, width: 800, height: 600 } },
						{ id: 'n-old', type: 'INSTANCE', name: '位置灯', parent: 'b-log', visible: true, box: { x: 20, y: 20, width: 32, height: 32 }, componentKey: 'light/位置灯' }
					]
				},
				{
					id: 'p-ind',
					name: '指示灯',
					nodes: [
						{ id: 'b-ind', type: 'FRAME', name: '指示灯总览', parent: 'p-ind', visible: true, box: { x: 0, y: 0, width: 1200, height: 900 } },
						{ id: 'n-pos', type: 'INSTANCE', name: '位置灯', parent: 'b-ind', visible: true, box: { x: 50, y: 100, width: 40, height: 40 }, componentKey: 'light/位置灯' },
						{ id: 'n-spl', type: 'GROUP', name: 'spl88', parent: 'b-ind', visible: true, box: { x: 50, y: 200, width: 40, height: 40 } },
						{ id: 'n-spl-txt', type: 'TEXT', name: '自动大灯指示灯', parent: 'b-ind', visible: true, box: { x: 110, y: 208, width: 140, height: 24 }, text: '自动大灯指示灯' }
					]
				}
			],
			screenshots: { 'b-ind': tinyPng }
		}
	});
	assert.equal(dumpRes.json.ok, true);

	const imp = await importPromise;
	assert.equal(imp.json.ok, true, imp.json.error || JSON.stringify(imp.json));
	assert.equal(imp.json.state.pages, 2);
	assert.equal(imp.json.state.shots, 1);

	// 5. 验证 ui.boards 与 ui.match 复用同一套降噪 & 邻近文本索引
	const bRes = await invoke('/cts/api', 'POST', { action: 'ui.boards', project: 'P-JSD', module: 'M-1' });
	assert.ok((bRes.json.state.boards || []).some((b) => b.id === 'b-ind'));

	const m1 = await invoke('/cts/api', 'POST', { action: 'ui.match', project: 'P-JSD', module: 'M-1', name: '位置灯', text: '观察【位置灯】' });
	assert.equal(m1.json.state.candidates[0]?.node_id, 'n-pos');

	const m2 = await invoke('/cts/api', 'POST', { action: 'ui.match', project: 'P-JSD', module: 'M-1', name: '自动大灯指示灯', text: '观察【自动大灯指示灯】' });
	assert.ok(m2.json.state.candidates.some((c) => c.node_id === 'n-spl'), '即时设计导出的无名节点也必须享受坐标邻近文本吸附');

	// 6. 验证 provider === 'jsdesign' 透传与 design.renderNodes 走 export_node（不触碰 Pixso）
	const lp = await invoke('/cts/api', 'POST', { action: 'design.layerPages', project: 'P-JSD', module: 'M-1' });
	assert.equal(lp.json.ok, true);
	const jsdSource = (lp.json.state.sources || []).find((s) => s.id === imp.json.state.sourceId);
	assert.equal(jsdSource?.provider, 'jsdesign');

	const renderPromise = invoke('/cts/api', 'POST', {
		action: 'design.renderNodes',
		project: 'P-JSD',
		module: 'M-1',
		source: imp.json.state.sourceId,
		nodes: ['n-pos']
	});
	await new Promise((r) => setTimeout(r, 30));
	const p3 = await invoke('/cts/api/jsdesign/bridge', 'POST', { op: 'poll', session_id: 's-demo', document: doc });
	assert.equal(p3.json.cmd?.op, 'export_node');
	assert.equal(p3.json.cmd?.node_id, 'n-pos');
	const shotRes = await invoke('/cts/api/jsdesign/bridge', 'POST', {
		op: 'result',
		cmd_id: p3.json.cmd.cmd_id,
		ok: true,
		data: { png: tinyPng }
	});
	assert.equal(shotRes.json.ok, true);
	const rr = await renderPromise;
	assert.equal(rr.json.ok, true);
	assert.ok(rr.json.state.rendered['n-pos'], '即时设计按需补图应成功落盘 PNG');
	assert.equal(Object.keys(rr.json.state.failed || {}).length, 0);

	// 7. 验证未分配到任何项目的资产池（__pool__）设计稿也可直接查看画板与补图
	const poolImpPromise = invoke('/cts/api', 'POST', { action: 'design.jsdesign.import', scope: 'pool' });
	await new Promise((r) => setTimeout(r, 30));
	const p4 = await invoke('/cts/api/jsdesign/bridge', 'POST', { op: 'poll', session_id: 's-demo', document: doc });
	assert.equal(p4.json.cmd?.op, 'dump_all');
	await invoke('/cts/api/jsdesign/bridge', 'POST', {
		op: 'result',
		cmd_id: p4.json.cmd.cmd_id,
		ok: true,
		data: {
			document: doc,
			pageTrees: [{ id: 'p-ind', name: '指示灯', nodes: [{ id: 'b-ind', type: 'FRAME', name: '指示灯总览', parent: 'p-ind', visible: true, box: { x: 0, y: 0, width: 1200, height: 900 } }] }],
			screenshots: { 'b-ind': tinyPng }
		}
	});
	const poolImp = await poolImpPromise;
	assert.equal(poolImp.json.ok, true);
	const poolState = await invoke('/cts/api', 'POST', { action: 'design.state', project: '__pool__' });
	assert.equal(poolState.json.ok, true);
	const poolImages = await invoke('/cts/api', 'POST', { action: 'design.images', project: '__pool__' });
	assert.equal(poolImages.json.ok, true);
	const poolPages = await invoke('/cts/api', 'POST', { action: 'design.layerPages', project: '__pool__' });
	assert.equal(poolPages.json.ok, true);
	assert.ok((poolPages.json.state.sources || []).some((s) => s.id === poolImp.json.state.sourceId && s.provider === 'jsdesign'));
	const poolKids = await invoke('/cts/api', 'POST', { action: 'design.layerChildren', project: '__pool__', parent: 'p-ind', source: poolImp.json.state.sourceId });
	assert.equal(poolKids.json.ok, true);
	assert.ok((poolKids.json.state.children || []).some((c) => c.id === 'b-ind'));
	const poolInfo = await invoke('/cts/api', 'POST', { action: 'design.nodeInfo', project: '__pool__', id: 'b-ind', source: poolImp.json.state.sourceId });
	assert.equal(poolInfo.json.ok, true);
	const poolRender = await invoke('/cts/api', 'POST', { action: 'design.renderNodes', project: '__pool__', source: poolImp.json.state.sourceId, nodes: ['b-ind'], cacheOnly: true });
	assert.equal(poolRender.json.ok, true);
	const renderedRel = poolRender.json.state.rendered['b-ind'];
	assert.ok(renderedRel, '资产池设计稿应能直接读取画板截图');
	const fileResp = await invokeRaw(`/cts/file?path=${encodeURIComponent(`__pool__/${renderedRel}`)}`, 'GET');
	assert.equal(fileResp.statusCode, 200);
	assert.equal(fileResp.headers['content-type'], 'image/png');
	assert.ok(fileResp.buffer.length > 0);

	// 8. 验证 normalizeJsDesignPng 自动裁除对称白边并拦截无效 PNG
	assert.throws(() => normalizeJsDesignPng(Buffer.alloc(18)), /有效 PNG/);
	const makeWhiteMarginPng = (W, H, L, T, R, B) => {
		const raw = Buffer.alloc(H * (W * 4 + 1), 255);
		for (let y = 0; y < H; y += 1) {
			raw[y * (W * 4 + 1)] = 0;
			if (y >= T && y < H - B) {
				for (let x = L; x < W - R; x += 1) {
					const o = y * (W * 4 + 1) + 1 + x * 4;
					raw[o] = 10; raw[o + 1] = 20; raw[o + 2] = 30; raw[o + 3] = 255;
				}
			}
		}
		const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
		const chunk = (t, d) => {
			const l = Buffer.alloc(4); l.writeUInt32BE(d.length, 0);
			return Buffer.concat([l, Buffer.from(t), d, Buffer.alloc(4)]);
		};
		return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
	};
	const paddedPng = makeWhiteMarginPng(1024, 400, 128, 56, 128, 56);
	const cropped = normalizeJsDesignPng(paddedPng, 1920, 720);
	assert.equal(cropped.readUInt32BE(16), 768);
	assert.equal(cropped.readUInt32BE(20), 288);

	console.log('test-jsdesign-bridge ok');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
