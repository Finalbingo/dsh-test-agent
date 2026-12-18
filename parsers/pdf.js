/**
 * PDF → blocks.
 *
 * Primary path is macOS PDFKit through `osascript`: it handles embedded CID
 * fonts and CJK correctly. When that is unavailable (non-macOS, restricted
 * shell) we fall back to a small stream/CMap reader that works for text PDFs.
 */
import { execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { readPdfLayout } from './pdf-layout.js';

const PAGE_NOISE = /^\s*(\d+\s*\/\s*\d+|第\s*\d+\s*页.*|Page\s+\d+(\s+of\s+\d+)?)\s*$/i;
// 编号后必须跟真实标题才算章节；表格单元格里的 "3.3" "8.1.2" 不是标题，否则章节栈会被表格污染。
// 分隔符可省（"8.2版本信息"），否则这类正文标题会被当成普通段落丢掉。
const HEADING = /^(\d+(?:\.\d+){0,4})[、.\s]*([A-Za-z\u4e00-\u9fa5])/;
const TOC_LINE = /(?:\.{4,}|…{2,}|·{4,})\s*\d+\s*$/;
const TOC_HEADER = /^(?:\d+(?:\.\d+){0,2}[、.]*)?(?:目录|TableofContents|Contents)$/i;
const REVISION_HEADER = /^(?:\d+(?:\.\d+){0,2}[、.]*)?(?:文档|文件)?(?:修订|修改|变更|更改|更新|版本)(?:记录|历史|履历|说明|日志|信息|控制)?(?:$|拟制|修订人|修改人|修订章节|修订内容|版本|日期)|^(?:Revision|Change|Version|Document)(?:History|Log|Record|Control)s?$/i;
const REVISION_ITEM = /(?:新增|修改|更新|删除|补充|调整|优化|修正|变更|修订|取消|增加|添加|完善|删减|更正|改写|信号更新|定义修改|需求定|系统需求|V\d+\.\d+)/i;

function nativeText(filePath) {
	if (process.platform !== 'darwin') return null;
	const script = [
		'ObjC.import("PDFKit");',
		`var url = $.NSURL.fileURLWithPath(${JSON.stringify(filePath)});`,
		'var doc = $.PDFDocument.alloc.initWithURL(url);',
		'if (doc.isNil()) { throw new Error("cannot open pdf"); }',
		'var total = doc.pageCount;',
		'var out = [];',
		'for (var i = 0; i < total; i++) {',
		'  var page = doc.pageAtIndex(i);',
		'  out.push("[[PAGE:" + (i + 1) + "]]");',
		'  if (page && !page.isNil()) out.push(ObjC.unwrap(page.string) || "");',
		'}',
		'out.join("\\n");'
	].join('\n');
	try {
		const output = execFileSync('osascript', ['-l', 'JavaScript', '-e', script], {
			encoding: 'utf8',
			timeout: 30000,
			maxBuffer: 32 * 1024 * 1024
		});
		return output.replace(/\r\n?/g, '\n');
	} catch {
		return null;
	}
}

function externalPdfText(filePath) {
	if (!filePath) return null;
	// 1. 优先尝试 pdftotext（Poppler，Windows/Linux/macOS 通用）
	try {
		const out = execFileSync('pdftotext', ['-layout', filePath, '-'], {
			encoding: 'utf8',
			timeout: 30000,
			maxBuffer: 32 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'ignore']
		});
		if (out && out.trim().length > 40) return out.replace(/\r\n?/g, '\n');
	} catch {}
	// 2. 自动探测 Python + 常见 PDF 库（fitz / pypdf / PyPDF2 / pdfplumber），按页输出
	const pyScript = [
		'import sys, io',
		'sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")',
		'p = sys.argv[1]',
		'pages = None',
		'try:',
		'    import fitz',
		'    doc = fitz.open(p)',
		'    pages = [pg.get_text("text") or "" for pg in doc]',
		'except Exception: pass',
		'if pages is None:',
		'    for mod_name in ("pypdf", "PyPDF2"):',
		'        try:',
		'            m = __import__(mod_name)',
		'            r = m.PdfReader(p)',
		'            pages = [(pg.extract_text() or "") for pg in r.pages]',
		'            break',
		'        except Exception: pass',
		'if pages is None:',
		'    try:',
		'        import pdfplumber',
		'        with pdfplumber.open(p) as pdf:',
		'            pages = [(pg.extract_text() or "") for pg in pdf.pages]',
		'    except Exception: pass',
		'if not pages: sys.exit(2)',
		'for i, t in enumerate(pages, 1):',
		'    print(f"[[PAGE:{i}]]")',
		'    print(t)'
	].join('\n');
	const candidates = [
		...(process.env.CTS_PYTHON ? [[process.env.CTS_PYTHON, []]] : []),
		...(process.platform === 'win32'
			? [['python', []], ['py', ['-3']], ['python3', []]]
			: [['python3', []], ['python', []]])
	];
	for (const [cmd, prefix] of candidates) {
		try {
			const out = execFileSync(cmd, [...prefix, '-c', pyScript, filePath], {
				encoding: 'utf8',
				timeout: 30000,
				maxBuffer: 32 * 1024 * 1024,
				stdio: ['ignore', 'pipe', 'ignore']
			});
			if (out && out.trim().length > 40) return out.replace(/\r\n?/g, '\n');
		} catch {}
	}
	return null;
}

function decodeLatin(buffer) {
	return buffer.toString('latin1');
}

/** Every Flate-decoded stream in the file, as UTF-16-ish Latin-1 text. */
function inflatedStreams(buffer) {
	const source = decodeLatin(buffer);
	const streams = [];
	const regex = /stream\r?\n/g;
	let match;
	while ((match = regex.exec(source)) !== null) {
		const start = match.index + match[0].length;
		const end = source.indexOf('endstream', start);
		if (end < 0) continue;
		const dict = source.slice(Math.max(0, match.index - 400), match.index);
		const raw = buffer.subarray(start, end);
		let text = null;
		if (/FlateDecode/.test(dict)) {
			try {
				text = zlib.inflateSync(raw).toString('latin1');
			} catch {
				try {
					text = zlib.inflateRawSync(raw).toString('latin1');
				} catch {
					text = null;
				}
			}
		} else if (/stream/.test(dict) && !/Image|DCTDecode|JPXDecode|CCITTFaxDecode/.test(dict)) {
			text = raw.toString('latin1');
		}
		if (text) streams.push(text);
		regex.lastIndex = end;
	}
	return streams;
}

/** Glyph code → unicode from every ToUnicode CMap found in the streams. */
function buildCMap(streams) {
	const map = new Map();
	const put = (code, value) => {
		if (!map.has(code)) map.set(code, value);
	};
	for (const stream of streams) {
		if (!stream.includes('beginbfchar') && !stream.includes('beginbfrange')) continue;
		for (const block of stream.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
			for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
				put(parseInt(pair[1], 16).toString(), String.fromCharCode(...pair[2].match(/.{4}/g).map((hex) => parseInt(hex, 16))));
			}
		}
		for (const block of stream.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
			for (const range of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
				const from = parseInt(range[1], 16);
				const to = parseInt(range[2], 16);
				const base = parseInt(range[3], 16);
				for (let code = from; code <= to && code - from < 65535; code += 1) put(String(code), String.fromCharCode(base + (code - from)));
			}
		}
	}
	return map;
}

function decodeLiteral(value) {
	return value.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (match, escape) => {
		const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
		if (escape in simple) return simple[escape];
		return String.fromCharCode(parseInt(escape, 8));
	});
}

/** Codes are 2-byte in Identity-H fonts, 1-byte otherwise; decide per string. */
function mapCodes(bytes, cmap) {
	if (bytes.length >= 2 && cmap.size > 0) {
		let mapped = 0;
		const twoByte = [];
		for (let index = 0; index + 1 < bytes.length; index += 2) {
			const code = String((bytes[index] << 8) | bytes[index + 1]);
			if (cmap.has(code)) mapped += 1;
			twoByte.push(cmap.get(code) ?? '');
		}
		if (mapped * 2 >= bytes.length / 2) return twoByte.join('');
	}
	return [...bytes].map((byte) => cmap.get(String(byte)) ?? (byte >= 32 && byte < 127 ? String.fromCharCode(byte) : '')).join('');
}

function textFromContent(content, cmap) {
	const out = [];
	// (literal) Tj / [ (a) -120 (b) ] TJ / <hex> Tj
	for (const match of content.matchAll(/\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>/g)) {
		const token = match[0];
		if (token.startsWith('(')) {
			const raw = decodeLiteral(token.slice(1, -1));
			out.push(mapCodes(Buffer.from(raw, 'latin1'), cmap));
		} else {
			const hex = token.slice(1, -1).replace(/\s+/g, '');
			if (hex.length % 2 !== 0) continue;
			const bytes = Buffer.from(hex, 'hex');
			out.push(mapCodes(bytes, cmap));
		}
		if (/\b(T\*|Td|TD|ET)$/.test(content.slice(match.index + token.length, match.index + token.length + 12))) out.push('\n');
	}
	return out.join('');
}

function jsText(buffer) {
	const streams = inflatedStreams(buffer);
	const cmap = buildCMap(streams);
	const pieces = [];
	for (const stream of streams) {
		if (!stream.includes('BT') || (!stream.includes('Tj') && !stream.includes('TJ'))) continue;
		const text = textFromContent(stream, cmap);
		if (text.trim() !== '') pieces.push(text);
	}
	return pieces.join('\n');
}

/** Plain text → blocks. PDFs carry no heading marks, so numbering is the signal. */
export function textToBlocks(raw, { layout = false } = {}) {
	// 只缝合「确定断在半截」的换行：上行以下划线结尾，或中间夹一行单独的下划线。
	// 其余跨行缝合会拿相邻表格单元格造词（上一格的名字 + 下一格的单位），一律不缝。
	const stitched = String(raw || '')
		.replace(/\r\n?/g, '\n')
		.replace(/\b([A-Za-z][A-Za-z0-9]{1,24})\s*\n\s*_\s*\n\s*([A-Za-z0-9_]{2,40})\b/g, '$1_$2')
		.replace(/\b([A-Za-z][A-Za-z0-9_]{1,24}_)\s*\n\s*([A-Za-z0-9_]{2,40})\b/g, '$1$2');
	const lines = stitched.split('\n');
	const blocks = [];
	const stack = [];
	let pending = '';
	/** 连续短行＝PDF 表格单元格片段：跨列交错时行序不等于阅读顺序，只能原样带出，不能缝成句子。 */
	let fragments = [];
	let revision = null;
	const location = () => stack.filter(Boolean).join(' / ');
	// A line that ends mid-sentence is usually a wrapped continuation.
	const continues = (previous, next) => previous !== ''
		&& !/[。；：！？…）】」』:;.!?]$/.test(previous)
		&& previous.length < 60
		&& !/^\p{L}{1,18}\s*[:：]/u.test(next)
		&& !(layout && /^[●○•]|^(?:备注|异常处理|触发方式|前置条件|执行操作|退出方式)$/.test(next))
		&& !/^[0-9（(【\-*•第]/.test(next);
	let currentPage = 0;
	const pageTag = () => (currentPage > 0 ? { page: currentPage } : {});
	const emit = (line) => { if (continues(pending, line)) pending += line; else { flush(); pending = line; } };
	const flush = () => {
		if (pending !== '') blocks.push({ kind: 'para', text: pending, location: location(), ...pageTag() });
		pending = '';
	};
	const flushFragments = () => {
		// 连续 4 行以上、平均每行不超过 14 字＝表格片段密度，正文断行不会这么短。
		const average = fragments.reduce((sum, line) => sum + line.length, 0) / Math.max(1, fragments.length);
		if (fragments.length >= 4 && average <= 14) {
			flush();
			blocks.push({ kind: 'table', text: fragments.join('\n'), location: location(), ...pageTag() });
		} else for (const line of fragments) emit(line);
		fragments = [];
	};
	const flushRevision = () => {
		if (revision && revision.rows.length) blocks.push({ kind: 'revision', text: [revision.header, ...revision.rows].join('\n'), location: location(), ...pageTag() });
		revision = null;
		revItem = 0;
	};

	let skipSection = ''; // 'revision' | 'toc' | ''
	let tocSeq = '';
	let revisionFrom = ''; // 修订记录夹在目录页里时，读完记录要回到目录态，否则目录条目会全部变成正文标题
	let revItem = 0; // 修订表格的单元格会折行：编号逐个 +1 的长行是同一条修订内容，不是新章节
	/** 目录是文档自己给出的编号索引：编号在里面才算真章节，正文表格的序号列不在里面。 */
	const tocNumbers = new Map();
	const tocDepths = new Set();
	let lastTop = ''; // 已接受的一级编号：比它小的一级数字不可能是新章节（章节号只会往前走）
	const tocTitle = (text) => String(text)
		.replace(/^\d+(?:\.\d+){0,4}[\s、.]*/, '')
		.replace(/(?:\s*(?:\.{4,}|…{2,}|·{4,})\s*\d+|\s+\d{1,4})$/, '')
		.replace(/[、.\s：:]+$/, '').trim();
	// 目录条目自身也会折行（"3.1 文档目的和" + "产品价值"）：下一行不是编号、不是页码时并进来。
	const mergedToc = (index, line) => {
		const next = String(lines[index + 1] || '').trim();
			return next && next.length <= 14 && !/^\d/.test(next) && !PAGE_NOISE.test(next) && !TOC_LINE.test(next)
				? `${line} ${next}` : line;
	};
	const noteToc = (num, text) => {
		if (!tocNumbers.has(num)) tocNumbers.set(num, tocTitle(text).slice(0, 40));
		tocDepths.add(num.split('.').length);
	};
	/** 目录页的标题与正文标题字面相同，只能靠位置区分：下一行有效内容是真句子（超过短行阈值）才算正文开头。 */
	const followingProse = (index) => {
		for (let j = index + 1; j < lines.length; j += 1) {
			const next = lines[j].trim();
			if (next === '' || PAGE_NOISE.test(next) || TOC_LINE.test(next)) continue;
			return next.length > 18;
		}
		return false;
	};
	/** 目录是编号递增的遍历；编号回到相同或更小值＝正文从第一章重新排起。 */
	const numberOrder = (left, right) => {
		const a = left.split('.').map(Number);
		const b = right.split('.').map(Number);
		for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
			const diff = (a[i] || 0) - (b[i] || 0);
			if (diff !== 0) return diff;
		}
		return 0;
	};
	// Pass 1：预扫描整篇目录，防止目录页之前的修订记录条目在 tocNumbers 为空时冒充一级章节。
	let preInToc = false;
	let preTocSeq = '';
	for (let i = 0; i < lines.length; i += 1) {
		const rawLine = String(lines[i] || '').replace(/\u0000/g, '').trim();
		if (!rawLine || PAGE_NOISE.test(rawLine)) continue;
		const cmp = rawLine.replace(/\s+/g, '').replace(/[：:]$/, '');
		if (TOC_HEADER.test(cmp)) { preInToc = true; preTocSeq = ''; continue; }
		if (TOC_LINE.test(rawLine)) {
			const m = /^(\d+(?:\.\d+){0,4})/.exec(rawLine);
			if (m) { noteToc(m[1], mergedToc(i, rawLine)); preTocSeq = m[1]; }
			continue;
		}
		if (preInToc) {
			const m = HEADING.exec(rawLine);
			if (m && /\s+\d{1,4}$/.test(rawLine)) { noteToc(m[1], mergedToc(i, rawLine)); preTocSeq = m[1]; continue; }
			if (m && preTocSeq && numberOrder(m[1], preTocSeq) > 0 && rawLine.length <= 60) {
				noteToc(m[1], mergedToc(i, rawLine)); preTocSeq = m[1]; continue;
			}
			if (rawLine.length > 24 || (m && preTocSeq && numberOrder(m[1], preTocSeq) <= 0)) preInToc = false;
		}
	}
	for (let index = 0; index < lines.length; index += 1) {
		const raw = lines[index];
		const pageMark = /^\s*\[\[PAGE:(\d+)\]\]\s*$/.exec(raw);
		if (pageMark) {
			flushFragments();
			flush();
			currentPage = Number(pageMark[1]);
			continue;
		}
		const line = (layout ? raw.normalize('NFKC') : raw).replace(/\u0000/g, '').trim();
		if (line === '' || PAGE_NOISE.test(line)) {
			flushFragments();
			flush();
			continue;
		}
		// 跳过散落的目录条目行（如 "1.2 功能说明 ........ 15"），避免污染章节栈与正文事实
		if (TOC_LINE.test(line)) {
			flushFragments();
			flush();
			const numbered = /^(\d+(?:\.\d+){0,4})/.exec(line);
			if (skipSection === 'toc' && numbered) {
				tocSeq = numbered[1];
				noteToc(numbered[1], mergedToc(index, line));
			}
			continue;
		}
		const compact = line.replace(/\s+/g, '').replace(/[：:]$/, '');
		if (layout && /^\|.*\|$/.test(line)) {
			flushFragments();
			flush();
			const cells = line.slice(1, -1).split('|').map((cell) => cell.trim());
			if (skipSection === 'revision') revision.rows.push(cells.filter(Boolean).join(' '));
			else if (!skipSection) blocks.push({ kind: 'table-row', rows: [cells], text: cells.join(' | '), location: location(), ...pageTag() });
			continue;
		}
		if (TOC_HEADER.test(compact)) {
			flushFragments();
			flush();
			flushRevision();
			skipSection = 'toc';
			tocSeq = '';
			continue;
		}
	// 「8.2 版本信息」这类小节名撞了修订表头词：下面紧跟更深一级编号＝真章节，不能被修订态吞掉。
	const childAhead = (num, index) => {
		for (let j = index + 1; j < Math.min(lines.length, index + 7); j += 1) {
			const next = /^(\d+(?:\.\d+){0,4})/.exec(lines[j].trim());
			if (next && next[1].startsWith(num + '.')) return true;
		}
		return false;
	};
	const numberedSelf = /^(\d+(?:\.\d+){0,4})[、.\s]/.exec(line);
	if (compact.length <= 60 && REVISION_HEADER.test(compact) && !(numberedSelf && childAhead(numberedSelf[1], index))
		&& !(layout && numberedSelf && /^(?:\d+\.)+\d+$/.test(numberedSelf[1]) && !/修订|修改|变更|revision|change/i.test(compact))) {
			// 目录页里「8.2 版本信息」这类条目会被当成修订表头：先按目录条目记账，别把真章节名丢了。
			if (skipSection === 'toc') {
				const numbered = /^(\d+(?:\.\d+){0,4})[、.\s]*(\S.*)$/.exec(line);
				if (numbered) { noteToc(numbered[1], mergedToc(index, line)); tocSeq = numbered[1]; }
			}
			flushFragments();
			flush();
			flushRevision();
			revisionFrom = skipSection === 'toc' ? 'toc' : '';
			revItem = 0;
			skipSection = 'revision';
			revision = { header: line, rows: [] };
			continue;
		}

		/** 目录条目是文档自己写的章节名：正文里同编号行的标题和它完全不搭＝表格序号列，不是章节。 */
		const sameTitle = (tocText, bodyText) => {
			const a = String(tocText || '').replace(/\s+/g, '');
			const b = String(bodyText || '').replace(/\s+/g, '');
			if (!a || !b) return true;
			if (a.startsWith(b) || b.startsWith(a)) return true;
			let shared = 0;
			while (shared < Math.min(a.length, b.length) && a[shared] === b[shared]) shared += 1;
			return shared >= 3;
		};
		const heading = HEADING.exec(line);
		const looksHeading = heading && line.length <= 60 && !/[。；;，,、：:]$/.test(line);
		if (looksHeading) {
			const level = Math.min(6, heading[1].split('.').length);
			// 目录页里偶发不带点线的子标题行（末尾纯页码），留在 toc 跳过态
			if (skipSection === 'toc' && /\s+\d{1,4}$/.test(line)) {
				noteToc(heading[1], mergedToc(index, line));
				continue;
			}
			if (skipSection === 'revision') {
				// 修订记录条目长得像编号小节：按行内容判定，不再要求一级标题，否则记录后的正文会被整段吞掉。
				const body = line.slice(heading[1].length).replace(/^[\s、.]+/, '');
				const first = Number(heading[1].split('.')[0]);
				// 编号连续 +1、后面不跟正文句子的一级行＝同一个修订单元格的下一项，不是新章节。
				const listed = level === 1 && revItem > 0 && first === revItem + 1 && !followingProse(index);
				// 每个版本的修订内容各自从 1 编号：带日期/版本号的那一行是新版本条目，编号要重新起算。
				const restartedList = level === 1 && first === 1 && revision.rows.length > 0
					&& /\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}|V\d+(\.\d+)+/i.test(revision.rows[revision.rows.length - 1] || '')
					&& !followingProse(index);
				const indexedSection = tocNumbers.has(heading[1])
					&& sameTitle(tocNumbers.get(heading[1]).normalize('NFKC'), tocTitle(line));
				const releaseEntry = REVISION_ITEM.test(body) || /\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}|V\d+(\.\d+)+/i.test(body) || listed || restartedList;
				if (layout ? !indexedSection && (tocNumbers.size >= 3 || level > 1 || releaseEntry) : releaseEntry) {
					revision.rows.push(line);
					if (level === 1) revItem = first;
					continue;
				}
				skipSection = revisionFrom;
				flushRevision();
				revisionFrom = '';
			}
			if (skipSection === 'toc') {
				const restarted = tocSeq !== '' && numberOrder(heading[1], tocSeq) <= 0;
				if (restarted || followingProse(index)) skipSection = '';
				else { tocSeq = heading[1]; noteToc(heading[1], mergedToc(index, line)); continue; }
			}
			const depth = heading[1].split('.').length;
			const indexed = tocNumbers.size >= 3 ? tocNumbers : null;
			const headingBody = line.slice(heading[1].length).replace(/^[\s、.]+/, '');
			// 目录里没有这个编号、或一级编号往回走、或未入目录的一级修订条款＝非章节标题；没有目录的文档只按编号单调递增与修订词判。
			const bogus = (depth === 1 && ((indexed && !indexed.has(heading[1])) || (lastTop !== '' && numberOrder(heading[1], lastTop) < 0)
					|| (!(indexed && indexed.has(heading[1])) && REVISION_ITEM.test(headingBody))))
				|| (depth === 2 && indexed && tocDepths.has(2) && !indexed.has(heading[1]))
				|| (indexed && indexed.has(heading[1]) && !sameTitle(indexed.get(heading[1]), tocTitle(line)));
			if (bogus) {
				flushFragments();
				emit(line);
				continue;
			}
			if (depth === 1) lastTop = heading[1];
			flushFragments();
			flush();
			stack.length = Math.max(0, level - 1);
			stack[level - 1] = line;
			blocks.push({ kind: 'heading', level, text: line, location: location(), ...pageTag() });
			continue;
		}
		if (skipSection === 'revision') {
			revision.rows.push(line);
			continue;
		}
		if (skipSection) {
			flushFragments();
			flush();
			// 目录页只放标题和页码：这里出现整句正文＝已经在正文区（"目录"标题误判），跳过态作废
			if (line.length > 18) skipSection = '';
			else continue;
		}
		if (line.length <= 18) {
			fragments.push(line);
			continue;
		}
		flushFragments();
		emit(line);
	}
	flushFragments();
	flushRevision();
	flush();
	if (tocNumbers.size >= 3) {
		// 目录是文档自己的编号索引，单独成块带出，供导出分类列定章节名。
		blocks.push({ kind: 'toc', text: [...tocNumbers].filter(([, title]) => title).map(([num, title]) => `${num} ${title}`).join('\n'), location: '章节目录' });
	}
	return blocks;
}

const layoutCache = new Map();

export async function parsePdf(buffer, extension, filePath) {
	const digest = createHash('sha256').update(buffer).digest('hex');
	const cached = layoutCache.get(digest);
	if (cached) return cached;
	try {
		const { text, archived } = await readPdfLayout(buffer);
		const blocks = textToBlocks(text, { layout: true });
		const result = [...blocks, ...archived].map((block) => ({ ...block, layout: true }));
		if (result.length) {
			if (layoutCache.size >= 12) layoutCache.delete(layoutCache.keys().next().value);
			layoutCache.set(digest, result);
			return result;
		}
	} catch {
		// 后备文本仍可查阅，版面和删除状态未经核验。
	}
	const native = filePath ? (nativeText(filePath) || externalPdfText(filePath)) : null;
	const text = native && native.trim().length > 40 ? native : jsText(buffer);
	if (text.trim().length === 0) {
		throw new Error('PDF 里没有可抽取的文字（可能是扫描件）；请提供文字版 PDF 或转成 docx');
	}
	return textToBlocks(text).map((block) => ({ ...block, kind: 'pending', layout: true }));
}
