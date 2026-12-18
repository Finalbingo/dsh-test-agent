import { fileURLToPath } from 'node:url';

const identity = [1, 0, 0, 1, 0, 0];
const position = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
function multiply(a, b) {
	const [x, y] = position(a, b[4], b[5]);
	return [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
		a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], x, y];
}

function pageRules(operators, annotations, ops) {
	let matrix = identity;
	let lineWidth = 1;
	const stack = [], horizontal = [], vertical = [], strikes = [];
	const add = (x0, y0, x1, y1, width = 0) => {
		const [x, y] = position(matrix, x0, y0);
		const [right, top] = position(matrix, x1, y1);
		const w = Math.abs(right - x), h = Math.abs(top - y);
		if (w > 3 && h + width < 2) horizontal.push([Math.min(x, right), Math.max(x, right), (y + top) / 2]);
		if (h > 5 && w + width < 2) vertical.push([(x + right) / 2, Math.min(y, top), Math.max(y, top)]);
	};
	operators.fnArray.forEach((op, i) => {
		const args = operators.argsArray[i];
		if (op === ops.save || op === ops.paintFormXObjectBegin) {
			stack.push({ matrix, lineWidth });
			if (op === ops.paintFormXObjectBegin && args?.[0]) matrix = multiply(matrix, args[0]);
		} else if (op === ops.restore || op === ops.paintFormXObjectEnd) {
			({ matrix, lineWidth } = stack.pop() || { matrix: identity, lineWidth: 1 });
		} else if (op === ops.transform) matrix = multiply(matrix, args);
		else if (op === ops.setLineWidth) lineWidth = args[0];
		else if (op === ops.constructPath) {
			const [paint, paths, bounds] = args;
			if (!bounds || paint === ops.endPath) return;
			if (paint === ops.fill || paint === ops.eoFill) {
				add(...bounds);
			} else if (paint === ops.stroke || paint === ops.closeStroke) {
				// 只识别独立的线段，避免用带斜线的路径外框判定文本删除。
				if (paths?.[0]?.length === 6) add(...bounds, lineWidth * Math.max(Math.hypot(matrix[0], matrix[1]), Math.hypot(matrix[2], matrix[3])));
			}
		}
	});
	for (const annotation of annotations) {
		if (annotation.subtype !== 'StrikeOut') continue;
		const quads = annotation.quadPoints;
		if (quads?.length && quads.length % 8 === 0 && typeof quads[0] === 'number') {
			for (let i = 0; i < quads.length; i += 8) {
				const x = [quads[i], quads[i + 2], quads[i + 4], quads[i + 6]];
				const y = [quads[i + 1], quads[i + 3], quads[i + 5], quads[i + 7]];
				strikes.push([Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)]);
			}
		} else if (annotation.rect) strikes.push(annotation.rect);
	}
	return { horizontal, vertical, strikes };
}

function splitRun(item, rules, row) {
	const [a, b, c, d, x, y] = item.transform;
	const end = x + item.width;
	if (Math.abs(b) > 0.1 || Math.abs(c) > 0.1 || a <= 0 || d <= 0) {
		return [{ x, end, text: item.str, status: 'pending' }];
	}
	// 字宽累加与线段端点会有小数误差，边界相接不能把相邻正文的末字拆成待核。
	const overlaps = (lo, hi) => {
		const width = Math.min(end, hi) - Math.max(x, lo);
		if (width <= 0 || width > 0.01) return width > 0;
		return !row.some((next) => next !== item && Math.abs(next.transform[4] - lo) < 0.01
			&& Math.abs(end - lo) < 0.01 && next.transform[4] + next.width <= hi + 0.01);
	};
	const strikes = rules.horizontal.filter(([lo, hi, mid]) => overlaps(lo, hi) && mid > y + d * 0.24 && mid < y + d * 0.51)
		.map(([lo, hi]) => [lo, hi]);
	for (const [lo, bottom, hi, top] of rules.strikes) {
		if (y + d * 0.36 >= bottom && y + d * 0.36 <= top && overlaps(lo, hi)) strikes.push([lo, hi]);
	}
	if (!strikes.length || !item.str.trim()) return [{ x, end, text: item.str, status: 'active' }];
	if (strikes.some(([lo, hi]) => lo <= x + d * 0.14 && hi >= end - d * 0.14)) {
		return [{ x, end, text: item.str, status: 'deleted' }];
	}
	const chars = [...item.str];
	const widths = chars.map((char) => /[\u3000-\u9fff\uff01-\uff60]/u.test(char) ? 1 : /[\s.,;ilI]/.test(char) ? 0.3 : 0.56);
	const scale = item.width / widths.reduce((sum, width) => sum + width, 0);
	const result = [];
	let left = x;
	chars.forEach((char, index) => {
		const right = left + widths[index] * scale;
		const overlap = Math.max(...strikes.map(([lo, hi]) => Math.min(right, hi) - Math.max(left, lo)));
		const status = overlap >= (right - left) * 0.85 ? 'deleted' : overlap > 0 ? 'pending' : 'active';
		const prior = result.at(-1);
		if (prior?.status === status) { prior.text += char; prior.end = right; }
		else result.push({ x: left, end: right, text: char, status });
		left = right;
	});
	return result;
}

function readPage(items, rules, page) {
	const rows = [];
	const archived = [];
	for (const item of items.filter((entry) => entry.str?.trim()).sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4])) {
		const y = item.transform[5];
		let row = rows.at(-1);
		if (!row || Math.abs(row.y - y) > Math.max(1.5, item.height * 0.24)) {
			row = { y, height: item.height, runs: [] };
			rows.push(row);
		}
		row.runs.push(item);
	}
	const layoutRows = rows.map(({ y, height, runs }) => {
		const fragments = runs.flatMap((item) => splitRun(item, rules, runs));
		const edges = [...new Set(rules.vertical.filter(([, lo, hi]) => y > lo && y < hi).map(([x]) => Math.round(x)))].sort((a, b) => a - b);
		const ordered = fragments.sort((a, b) => a.x - b.x);
		const inGrid = edges.length >= 3 && ordered[0].x >= edges[0] - 2 && ordered.at(-1).end <= edges.at(-1) + 2;
		const cells = Array(inGrid ? edges.length - 1 : 1).fill('');
		let cell = 0;
		let prev;
		let table = inGrid;
		let lastArchive;
		for (const part of ordered) {
			if (inGrid) {
				while (cell + 1 < cells.length && part.x >= edges[cell + 1] - 0.5) cell += 1;
				if (prev && part.x - prev.end > 1.3 && cells[cell]) cells[cell] += ' ';
			} else if (prev) {
				const gap = part.x - prev.end;
				if (gap > 21) { cells.push(''); cell += 1; table = true; }
				else if (gap > 1.3 && cells[cell]) cells[cell] += ' ';
			}
			if (part.status === 'active') {
				cells[cell] += part.text;
				lastArchive = null;
			} else {
				if (lastArchive?.kind === part.status && part.x - prev.end < 3) lastArchive.text += part.text;
				else {
					lastArchive = { page, location: `第 ${page} 页 · x=${part.x.toFixed(1)} y=${y.toFixed(1)}`, text: part.text, kind: part.status };
					archived.push(lastArchive);
				}
				if (cells[cell] && !cells[cell].endsWith(' ')) cells[cell] += ' ';
			}
			prev = part;
		}
		const active = ordered.filter((part) => part.status === 'active');
		// 删除整项后孤立的列表标记不再提供正文；仍在原位置隔断上下两项。
		if (ordered.some((part) => part.status === 'deleted') && /^(?:[●○•]|\d+[.、])$/.test(cells.join('').trim())) cells.fill('');
		const bullet = /^[●○•]$/.test(active[0]?.text.trim());
		return { y, height, start: active[bullet ? 1 : 0]?.x, end: active.at(-1)?.end,
			clean: active.length === ordered.length, activeStart: ordered[0].status === 'active', edges: inGrid ? edges : [], table, cells: cells.map((value) => value.trim()) };
	});
	const grouped = [];
	for (const row of layoutRows) {
		const prior = grouped.at(-1);
		const filled = row.cells.flatMap((text, index) => text ? [index] : []);
		const column = filled[0];
		const current = row.cells[column];
		const previous = prior?.cells[column];
		// 跨页大单元格可能没有上下边框，项目符号后的悬挂缩进与右侧折行位置可共同定位续行。
		if (filled.length === 1 && previous && row.edges.length && prior.edges.join() === row.edges.join()
			&& prior.y - row.y <= 1.8 * Math.max(prior.height, row.height)
			&& !/[。！？；：.!?;:]$/.test(previous) && !/^(?:[●○•]|\d+[.、]|[\p{L}]{1,12}\s*[:：])/u.test(current)) {
			const [left, right] = row.edges.slice(column, column + 2);
			const limits = rules.horizontal.filter(([x0, x1]) => x0 <= left + 2 && x1 >= right - 2).map(([, , y]) => y);
			const closed = limits.some((y) => y > prior.y) && limits.some((y) => y < row.y);
			const wrapped = /^[●○•]\s*\S/.test(previous) && prior.clean && row.activeStart
				&& Math.abs(row.start - prior.start) < 1.5 && Math.abs(right - prior.end) <= 2.2 * row.height;
			if ((closed || wrapped) && !limits.some((y) => y >= row.y && y <= prior.y)) {
				prior.end = row.end;
				prior.clean &&= row.clean;
				prior.cells[column] += ' ' + current;
				prior.y = row.y;
				continue;
			}
		}
		grouped.push(row);
	}
	const lines = grouped.map(({ table, cells }) => cells.some(Boolean)
		? (table ? `| ${cells.map((value) => value.replaceAll('|', '｜')).join(' | ')} |` : cells[0]) : '');
	return { lines, archived };
}

export async function readPdfLayout(buffer) {
	const { getDocument, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
	const base = new URL('./', import.meta.resolve('pdfjs-dist/package.json'));
	const documentTask = getDocument({
		data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: true,
		cMapUrl: fileURLToPath(new URL('cmaps/', base)), standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', base)),
		verbosity: 0
	});
	try {
		const doc = await documentTask.promise;
		const pages = [], archived = [];
		for (let number = 1; number <= doc.numPages; number += 1) {
			const page = await doc.getPage(number);
			const [text, operators, annotations] = await Promise.all([page.getTextContent(), page.getOperatorList(), page.getAnnotations()]);
			const result = readPage(text.items, pageRules(operators, annotations, OPS), number);
			pages.push(`[[PAGE:${number}]]`, ...result.lines);
			archived.push(...result.archived);
			if (!text.items.some((item) => item.str?.trim())) archived.push({
				page: number, location: `第 ${number} 页`, kind: 'pending', text: '此页没有文字层，需核对原版面或补充可解析资料。'
			});
			page.cleanup();
		}
		return { text: pages.join('\n'), archived };
	} finally {
		await documentTask.destroy();
	}
}
