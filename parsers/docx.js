/**
 * .docx → blocks. A .docx is a ZIP with word/document.xml; we walk that XML
 * sequentially instead of building a DOM, which keeps this dependency-free.
 */
import { listEntries, readText } from './zip.js';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescapeXml(value) {
	return value
		.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
		.replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
		.replace(/&([a-z]+);/gi, (match, name) => ENTITIES[name] ?? match);
}

function textOf(fragment, onDeleted = null) {
	// 过滤 Word 修订删除块 (<w:del>) 与开启状态的删除线 (<w:strike>/<w:dstrike>)，防止废弃文本污染需求。
	const extractRuns = (xml) => {
		const pieces = [];
		const regex = /<w:(?:t|delText)(?:\s[^>]*)?>([\s\S]*?)<\/w:(?:t|delText)>|<w:tab\s*\/>|<w:br\s*\/>/g;
		let match;
		while ((match = regex.exec(xml)) !== null) {
			if (match[0] === '<w:tab/>' || match[0] === '<w:tab />') pieces.push('\t');
			else if (match[0].startsWith('<w:br')) pieces.push('\n');
			else pieces.push(unescapeXml(match[1]));
		}
		return pieces.join('');
	};
	const cleaned = String(fragment || '').replace(/<w:del\b[^>]*>[\s\S]*?<\/w:del>/g, (match) => {
		onDeleted?.(extractRuns(match));
		return '';
	});
	const isStruck = (rPr) => {
		if (!rPr) return false;
		const m = /<w:(?:d?strike)\b([^>]*)\/?>/.exec(rPr);
		if (!m) return false;
		const val = /w:val="([^"]+)"/.exec(m[1])?.[1];
		return val === undefined || !/^(?:0|false|off)$/i.test(val);
	};
	if (!/<w:r\b/.test(cleaned)) return extractRuns(cleaned).replace(/[ \t]+\n/g, '\n').trim();
	const out = [];
	let cursor = 0;
	for (const runMatch of cleaned.matchAll(/<w:r\b[^>]*>([\s\S]*?)<\/w:r>/g)) {
		if (runMatch.index > cursor) out.push(extractRuns(cleaned.slice(cursor, runMatch.index)));
		cursor = runMatch.index + runMatch[0].length;
		const rPr = /<w:rPr\b[^>]*>([\s\S]*?)<\/w:rPr>/.exec(runMatch[1])?.[1] || '';
		if (isStruck(rPr)) onDeleted?.(extractRuns(runMatch[1]));
		else out.push(extractRuns(runMatch[1]));
	}
	if (cursor < cleaned.length) out.push(extractRuns(cleaned.slice(cursor)));
	return out.join('').replace(/[ \t]+\n/g, '\n').trim();
}

/** styleId → { name, outlineLevel }, read from word/styles.xml. */
function styleMap(buffer, entries) {
	const xml = readText(buffer, entries, 'word/styles.xml');
	const map = new Map();
	if (!xml) return map;
	for (const match of xml.matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
		const name = /<w:name\s+w:val="([^"]+)"/.exec(match[2])?.[1] ?? '';
		const outline = /<w:outlineLvl\s+w:val="(\d+)"/.exec(match[2])?.[1];
		map.set(match[1], { name, outline: outline === undefined ? undefined : Number(outline) });
	}
	return map;
}

/** 0 = body text; 1..6 = heading depth; -1 = skip (table of contents). */
function headingLevel(paragraphXml, styles) {
	const styleId = /<w:pStyle\s+w:val="([^"]+)"/.exec(paragraphXml)?.[1];
	if (styleId !== undefined) {
		const style = styles.get(styleId);
		if (style) {
			if (/^toc\b/i.test(style.name) || /^toc\s*\d/i.test(style.name) || /目录/.test(style.name)) return -1;
			const named = /^heading\s*(\d)/i.exec(style.name);
			if (named) return Number(named[1]);
			if (style.outline !== undefined) return style.outline >= 9 ? 0 : Math.min(6, style.outline + 1);
		}
	}
	// Word writes outlineLvl 9 for ordinary body text.
	const outline = /<w:outlineLvl\s+w:val="(\d+)"/.exec(paragraphXml);
	if (outline) return Number(outline[1]) >= 9 ? 0 : Math.min(6, Number(outline[1]) + 1);
	return 0;
}

function tableBlocks(tableXml, onDeleted) {
	const rows = [];
	let prevRow = [];
	let rowIndex = 0;
	for (const rowMatch of tableXml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
		rowIndex += 1;
		const cells = [];
		let colIdx = 0;
		for (const cellMatch of rowMatch[1].matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
			const cellXml = cellMatch[1];
			const tcPr = /<w:tcPr\b[^>]*>([\s\S]*?)<\/w:tcPr>/.exec(cellXml)?.[1] || '';
			const span = Math.max(1, Number(/<w:gridSpan\s+w:val="(\d+)"/.exec(tcPr)?.[1] || 1));
			const vMergeMatch = /<w:vMerge\b([^>]*)\/?>/.exec(tcPr);
			const vMergeVal = vMergeMatch ? (/w:val="([^"]+)"/.exec(vMergeMatch[1])?.[1] || 'continue') : '';
			let txt = textOf(cellXml, (value) => onDeleted(value, rowIndex, colIdx + 1)).replace(/\n/g, ' ');
			if (vMergeMatch && vMergeVal !== 'restart' && txt === '' && prevRow[colIdx]) {
				txt = prevRow[colIdx];
			}
			for (let s = 0; s < span; s += 1) {
				cells.push(s === 0 ? txt : '');
				colIdx += 1;
			}
		}
		if (cells.some((cell) => cell !== '')) {
			rows.push(cells);
			prevRow = cells;
		}
	}
	return rows;
}

/** @returns {Array<{kind:string, level?:number, text?:string, rows?:string[][], location:string}>} */
export function parseDocx(buffer) {
	const entries = listEntries(buffer);
	const xml = readText(buffer, entries, 'word/document.xml');
	if (xml === null) throw new Error('docx 里找不到 word/document.xml');
	const bodyMatch = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/.exec(xml);
	const body = bodyMatch ? bodyMatch[1] : xml;

	const styles = styleMap(buffer, entries);
	const blocks = [];
	const deleted = [];
	const stack = [];
	let paragraph = 0;
	let table = 0;
	const recordDeleted = (value, position) => {
		const text = value.trim();
		if (text) deleted.push({ kind: 'deleted', layout: true, text, location: [...stack.filter(Boolean), position].join(' / ') });
	};
	const tocEntries = []; // 目录段落的「编号 + 标题」是文档自报的章节索引，单独成块带出
	// Split around tables so paragraphs inside cells are not read twice.
	const segments = body.split(/<w:tbl\b[^>]*>/);
	const leading = segments.shift() ?? '';
	const flushParagraphs = (fragment) => {
		for (const match of fragment.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
			const paragraphXml = match[1];
			paragraph += 1;
			const text = textOf(paragraphXml, (value) => recordDeleted(value, `段落 ${paragraph}`));
			if (text === '') continue;
			const level = headingLevel(paragraphXml, styles);
			if (level < 0) {
				const entry = /^(\d+(?:\.\d+){0,5})[、.\s]+(\S.*?)\s*$/.exec(text.replace(/[.·…	]+\d+\s*$/, '').trim());
				if (entry) tocEntries.push(`${entry[1]} ${entry[2]}`);
				continue;
			}
			if (level > 0) {
				stack.length = Math.max(0, level - 1);
				stack[level - 1] = text;
				blocks.push({ kind: 'heading', level, text, location: stack.filter(Boolean).join(' / ') });
			} else {
				blocks.push({ kind: 'para', text, location: stack.filter(Boolean).join(' / ') });
			}
		}
	};
	flushParagraphs(leading);
	for (const segment of segments) {
		const end = segment.indexOf('</w:tbl>');
		if (end < 0) {
			flushParagraphs(segment);
			continue;
		}
		table += 1;
		const rows = tableBlocks(segment.slice(0, end), (value, row, col) => recordDeleted(value, `表 ${table} 行 ${row} 列 ${col}`));
		if (rows.length > 0) blocks.push({ kind: 'table', rows, location: stack.filter(Boolean).join(' / ') });
		flushParagraphs(segment.slice(end + '</w:tbl>'.length));
	}
	if (tocEntries.length >= 3) {
		blocks.push({ kind: 'toc', text: [...new Set(tocEntries)].join('\n'), location: '章节目录' });
	}
	return [...blocks, ...deleted];
}
