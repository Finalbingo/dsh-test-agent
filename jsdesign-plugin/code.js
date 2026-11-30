const api = typeof jsDesign !== 'undefined' ? jsDesign : figma;

const AUX_RE = /(?:cover|封面|更新日志|修改日志|更新记录|颜色规范|color|tbd|历史版本|废弃)/i;
const LEAF_SHAPES = { VECTOR: 1, LINE: 1, ELLIPSE: 1, POLYGON: 1, STAR: 1, BOOLEAN_OPERATION: 1 };

function boxOf(node) {
	const bb = node.absoluteBoundingBox || node.absoluteRenderBounds || null;
	if (bb && Number.isFinite(bb.x) && Number.isFinite(bb.y)) {
		return {
			x: Math.round(bb.x),
			y: Math.round(bb.y),
			width: Math.max(0, Math.round(bb.width || node.width || 0)),
			height: Math.max(0, Math.round(bb.height || node.height || 0))
		};
	}
	if (Number.isFinite(node.x) && Number.isFinite(node.y)) {
		return {
			x: Math.round(node.x),
			y: Math.round(node.y),
			width: Math.max(0, Math.round(node.width || 0)),
			height: Math.max(0, Math.round(node.height || 0))
		};
	}
	return null;
}

function propsOf(node) {
	try {
		const raw = node.componentProperties;
		if (!raw || typeof raw !== 'object') return null;
		const out = {};
		const keys = Object.keys(raw);
		for (let i = 0; i < keys.length; i += 1) {
			const k = keys[i];
			const v = raw[k];
			out[k] = v && typeof v === 'object' && 'value' in v ? v.value : v;
		}
		return Object.keys(out).length ? out : null;
	} catch (e) {
		return null;
	}
}

function uint8ToBase64(bytes) {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
	let out = '';
	for (let i = 0; i < bytes.length; i += 3) {
		const a = bytes[i];
		const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
		const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
		const triplet = (a << 16) | (b << 8) | c;
		out += chars[(triplet >> 18) & 63];
		out += chars[(triplet >> 12) & 63];
		out += i + 1 < bytes.length ? chars[(triplet >> 6) & 63] : '=';
		out += i + 2 < bytes.length ? chars[triplet & 63] : '=';
	}
	return out;
}

function inspectDoc() {
	const root = api.root || {};
	const children = root.children || [];
	const pages = children.map(function (p) { return { id: p.id, name: p.name || p.id }; });
	return {
		name: root.name || '即时设计原型',
		fileKey: api.fileKey || ('jsd:' + (root.name || 'doc') + ':' + ((pages[0] && pages[0].id) || 'root')),
		pages: pages
	};
}

async function dumpAllPages(includeShots) {
	const doc = inspectDoc();
	const pageTrees = [];
	const screenshots = {};
	let shotCount = 0;
	const rootChildren = (api.root && api.root.children) || [];
	for (let pi = 0; pi < rootChildren.length; pi += 1) {
		const page = rootChildren[pi];
		const nodes = [];
		const walk = function (node, parentId, inInstance) {
			const sub = node.children || [];
			if (inInstance && sub.length === 0 && LEAF_SHAPES[node.type]) return;
			let mainName = '';
			try { mainName = (node.mainComponent && node.mainComponent.name) || ''; } catch (e) {}
			nodes.push({
				id: node.id,
				type: node.type,
				name: node.name || '',
				parent: parentId,
				visible: node.visible !== false,
				box: boxOf(node),
				text: node.type === 'TEXT' ? String(node.characters || node.name || '') : '',
				componentKey: mainName || '',
				componentProperties: propsOf(node)
			});
			const nextInInst = inInstance || node.type === 'INSTANCE';
			for (let si = 0; si < sub.length; si += 1) walk(sub[si], node.id, nextInInst);
		};
		const tops = page.children || [];
		for (let ti = 0; ti < tops.length; ti += 1) {
			const top = tops[ti];
			walk(top, page.id, false);
			if (includeShots === true && shotCount < 5 && !AUX_RE.test(page.name || '') && !AUX_RE.test(top.name || '') && typeof top.exportAsync === 'function') {
				try {
					const bytes = await top.exportAsync({ format: 'PNG', useAbsoluteBounds: true, constraint: { type: 'WIDTH', value: 800 } });
					if (bytes && bytes.length) {
						screenshots[top.id] = uint8ToBase64(bytes);
						shotCount += 1;
					}
				} catch (e) {}
			}
		}
		pageTrees.push({ id: page.id, name: page.name || page.id, nodes: nodes });
	}
	return { document: doc, pageTrees: pageTrees, screenshots: screenshots };
}

function findNodeById(id) {
	if (typeof api.getNodeById === 'function') {
		try {
			const direct = api.getNodeById(id);
			if (direct) return direct;
		} catch (e) {}
	}
	const rootChildren = (api.root && api.root.children) || [];
	const stack = rootChildren.slice();
	while (stack.length) {
		const cur = stack.pop();
		if (!cur) continue;
		if (cur.id === id) return cur;
		const sub = cur.children;
		if (sub && sub.length) {
			for (let i = 0; i < sub.length; i += 1) stack.push(sub[i]);
		}
	}
	return null;
}

api.showUI(__html__, { width: 320, height: 255 });
api.ui.postMessage({ type: 'doc', document: inspectDoc() });

api.ui.onmessage = async function (msg) {
	if (!msg || typeof msg !== 'object') return;
	if (msg.type === 'inspect') {
		api.ui.postMessage({ type: 'doc', document: inspectDoc() });
	} else if (msg.type === 'dump_all') {
		try {
			const data = await dumpAllPages(msg.includeShots === true);
			api.ui.postMessage({ type: 'dump_result', cmd_id: msg.cmd_id, ok: true, data: data });
		} catch (err) {
			api.ui.postMessage({ type: 'dump_result', cmd_id: msg.cmd_id, ok: false, error: String((err && err.message) || err) });
		}
	} else if (msg.type === 'export_node') {
		try {
			const node = findNodeById(msg.node_id);
			if (!node || typeof node.exportAsync !== 'function') {
				throw new Error('未找到节点或该节点不支持导出');
			}
			if (node.type === 'PAGE' || node.type === 'CANVAS' || node.type === 'DOCUMENT') {
				throw new Error('请选择具体的画板或图层，不支持整页导出');
			}
			const scale = node.width > 1024 ? Math.max(0.25, Math.min(1, 1024 / node.width)) : 1;
			let bytes = null;
			const attempts = [
				{ format: 'PNG', useAbsoluteBounds: true, constraint: { type: 'SCALE', value: scale } },
				{ format: 'PNG', useAbsoluteBounds: true },
				{ format: 'PNG' }
			];
			for (let ai = 0; ai < attempts.length; ai += 1) {
				try {
					const out = await node.exportAsync(attempts[ai]);
					if (out && out.length >= 24 && out[0] === 0x89 && out[1] === 0x50 && out[2] === 0x4e && out[3] === 0x47) {
						bytes = out;
						break;
					}
				} catch (e) {}
			}
			if (!bytes || !bytes.length) throw new Error('节点导出有效 PNG 失败');
			api.ui.postMessage({ type: 'export_node_result', cmd_id: msg.cmd_id, ok: true, data: { png: uint8ToBase64(bytes) } });
		} catch (err) {
			api.ui.postMessage({ type: 'export_node_result', cmd_id: msg.cmd_id, ok: false, error: String((err && err.message) || err) });
		}
	}
};
