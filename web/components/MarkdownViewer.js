function highlightText(str, query) {
	const raw = String(str ?? '');
	const q = String(query || '').trim();
	if (!q || !raw) return raw;
	const lower = raw.toLowerCase();
	const qLower = q.toLowerCase();
	const parts = [];
	let idx = 0;
	let pos = lower.indexOf(qLower, idx);
	if (pos === -1) return raw;
	while (pos !== -1) {
		if (pos > idx) parts.push(raw.slice(idx, pos));
		parts.push(h('mark', { key: `${pos}-${parts.length}`, className: 'cts-md-mark' }, raw.slice(pos, pos + q.length)));
		idx = pos + q.length;
		pos = lower.indexOf(qLower, idx);
	}
	if (idx < raw.length) parts.push(raw.slice(idx));
	return parts;
}

function renderInline(text, query) {
	const src = String(text ?? '').replace(/<!--[\s\S]*?-->/g, '');
	if (!src) return null;
	const nodes = [];
	const tokenRe = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
	let last = 0;
	let m;
	let seq = 0;
	while ((m = tokenRe.exec(src)) !== null) {
		if (m.index > last) {
			nodes.push(h(React.Fragment, { key: `t-${seq++}` }, highlightText(src.slice(last, m.index), query)));
		}
		if (m[1] !== undefined) {
			nodes.push(h('code', { key: `c-${seq++}`, className: 'cts-md-inline-code' }, highlightText(m[1], query)));
		} else if (m[2] !== undefined) {
			nodes.push(h('strong', { key: `b-${seq++}` }, highlightText(m[2], query)));
		} else if (m[3] !== undefined) {
			nodes.push(h('em', { key: `i-${seq++}` }, highlightText(m[3], query)));
		} else if (m[4] !== undefined && m[5] !== undefined) {
			const href = m[5].trim();
			if (/^https?:\/\//i.test(href)) {
				nodes.push(h('a', {
					key: `a-${seq++}`,
					href,
					target: '_blank',
					rel: 'noopener noreferrer',
					className: 'cts-md-link'
				}, highlightText(m[4], query)));
			} else {
				nodes.push(h(React.Fragment, { key: `u-${seq++}` }, highlightText(`${m[4]} (${href})`, query)));
			}
		}
		last = tokenRe.lastIndex;
	}
	if (last < src.length) {
		nodes.push(h(React.Fragment, { key: `t-${seq++}` }, highlightText(src.slice(last), query)));
	}
	return nodes.length === 1 ? nodes[0] : nodes;
}

function splitTableRow(line) {
	const trimmed = String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '');
	return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSep(line) {
	return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(String(line || ''));
}

function parseMarkdownBlocks(text) {
	const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
	const blocks = [];
	const toc = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];
		const trimmed = line.trim();

		if (!trimmed) {
			i += 1;
			continue;
		}

		// 标准 Markdown 排版隐藏 HTML 注释块
		if (/^<!--/.test(trimmed)) {
			if (/-->\s*$/.test(trimmed)) {
				i += 1;
				continue;
			}
			i += 1;
			while (i < lines.length && !/-->/.test(lines[i])) i += 1;
			if (i < lines.length) i += 1;
			continue;
		}

		// 围栏代码块
		const fenceMatch = /^```([^\s`]*)\s*$/.exec(trimmed);
		if (fenceMatch) {
			const lang = fenceMatch[1] || '';
			const codeLines = [];
			i += 1;
			while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
				codeLines.push(lines[i]);
				i += 1;
			}
			if (i < lines.length) i += 1;
			blocks.push({ type: 'code', lang, content: codeLines.join('\n') });
			continue;
		}

		// 标题 H1-H6
		const headMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
		if (headMatch) {
			const level = Math.min(4, headMatch[1].length);
			const title = headMatch[2].trim();
			const id = `md-h-${toc.length + 1}`;
			toc.push({ id, level, title });
			blocks.push({ type: 'heading', id, level, text: title });
			i += 1;
			continue;
		}

		// 分割线
		if (/^\s*(?:[-*_]){3,}\s*$/.test(line)) {
			blocks.push({ type: 'hr' });
			i += 1;
			continue;
		}

		// GFM 表格
		if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
			const headers = splitTableRow(line);
			const rows = [];
			i += 2;
			while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
				rows.push(splitTableRow(lines[i]));
				i += 1;
			}
			blocks.push({ type: 'table', headers, rows });
			continue;
		}

		// 引用块
		if (/^\s*>\s?/.test(line)) {
			const quoteLines = [];
			while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
				quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
				i += 1;
			}
			blocks.push({ type: 'quote', lines: quoteLines });
			continue;
		}

		// 无序列表
		if (/^\s*[-*+]\s+/.test(line)) {
			const items = [];
			while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
				items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
				i += 1;
			}
			blocks.push({ type: 'ul', items });
			continue;
		}

		// 有序列表
		if (/^\s*\d+[.)]\s+/.test(line)) {
			const items = [];
			while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
				items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ''));
				i += 1;
			}
			blocks.push({ type: 'ol', items });
			continue;
		}

		// 普通段落
		const para = [];
		while (
			i < lines.length &&
			lines[i].trim() &&
			!/^<!--/.test(lines[i].trim()) &&
			!/^(#{1,4})\s+/.test(lines[i]) &&
			!/^\s*```/.test(lines[i]) &&
			!/^\s*>\s?/.test(lines[i]) &&
			!/^\s*[-*+]\s+/.test(lines[i]) &&
			!/^\s*\d+[.)]\s+/.test(lines[i]) &&
			!/^\s*(?:[-*_]){3,}\s*$/.test(lines[i]) &&
			!(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))
		) {
			para.push(lines[i].trimEnd());
			i += 1;
		}
		blocks.push({ type: 'p', text: para.join('\n') });
	}

	return { blocks, toc };
}

function renderMarkdownBlocks(blocks, q = '') {
	return blocks.map((b, idx) => {
		if (b.type === 'heading') {
			const tag = b.level === 1 ? 'h1' : b.level === 2 ? 'h2' : b.level === 3 ? 'h3' : 'h4';
			return h(tag, { key: idx, 'data-md-id': b.id, className: `cts-md-h cts-md-h${b.level}` }, renderInline(b.text, q));
		}
		if (b.type === 'hr') return h('hr', { key: idx, className: 'cts-md-hr' });
		if (b.type === 'code') {
			return h('div', { key: idx, className: 'cts-md-code-wrap' },
				b.lang ? h('div', { className: 'cts-md-code-lang' }, b.lang) : null,
				h('pre', { className: 'cts-md-code' }, highlightText(b.content, q))
			);
		}
		if (b.type === 'quote') {
			return h('blockquote', { key: idx, className: 'cts-md-quote' },
				b.lines.map((ql, qi) => h('div', { key: qi }, renderInline(ql, q)))
			);
		}
		if (b.type === 'ul' || b.type === 'ol') {
			return h(b.type, { key: idx, className: 'cts-md-list' },
				b.items.map((it, li) => h('li', { key: li }, renderInline(it, q)))
			);
		}
		if (b.type === 'table') {
			return h('div', { key: idx, className: 'cts-table-wrap', style: { margin: '10px 0' } },
				h('table', { className: 'cts-table' },
					h('thead', null, h('tr', null, b.headers.map((hd, hi) => h('th', { key: hi }, renderInline(hd, q))))),
					h('tbody', null, b.rows.map((row, ri) => h('tr', { key: ri },
						b.headers.map((_, ci) => h('td', { key: ci }, renderInline(row[ci] || '', q)))
					)))
				)
			);
		}
		return h('p', { key: idx, className: 'cts-md-p' }, renderInline(b.text, q));
	});
}

export function MarkdownContent({ text, query = '', className = '' }) {
	const src = String(text || '');
	const { blocks } = React.useMemo(() => parseMarkdownBlocks(src), [src]);
	const q = String(query || '').trim();
	if (!blocks.length) return null;
	return h('div', { className: `cts-md-body ${className}`.trim() }, renderMarkdownBlocks(blocks, q));
}

export function MarkdownViewer({ text, query = '' }) {
	const [rawMode, setRawMode] = React.useState(false);
	const [tocOpen, setTocOpen] = React.useState(true);
	const [copied, setCopied] = React.useState(false);
	const scrollRef = React.useRef(null);

	const src = String(text || '');
	const { blocks, toc } = React.useMemo(() => parseMarkdownBlocks(src), [src]);
	const q = String(query || '').trim();

	const hitCount = React.useMemo(() => {
		if (!q) return 0;
		const lower = src.toLowerCase();
		const qLower = q.toLowerCase();
		let cnt = 0;
		let pos = lower.indexOf(qLower);
		while (pos !== -1) {
			cnt += 1;
			pos = lower.indexOf(qLower, pos + qLower.length);
		}
		return cnt;
	}, [src, q]);

	const handleCopy = async () => {
		try {
			await navigator.clipboard.writeText(src);
			setCopied(true);
			setTimeout(() => setCopied(false), 1800);
		} catch {
			setCopied(false);
		}
	};

	const jumpToHeading = (id) => {
		const container = scrollRef.current;
		if (!container) return;
		const el = container.querySelector(`[data-md-id="${id}"]`);
		if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
	};

	return h('div', { className: 'cts-panel cts-md-shell' },
		h('div', { className: 'cts-md-toolbar' },
			h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
				h('span', { className: 'cts-badge font-mono tnum' }, `${src.length} 字`),
				toc.length ? h('span', { className: 'cts-badge font-mono tnum' }, `${toc.length} 节`) : null,
				q ? h('span', { className: `cts-badge ${hitCount ? 'pass' : 'warn'} font-mono tnum` }, hitCount ? `命中 ${hitCount} 处` : '未命中') : null
			),
			h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
				toc.length >= 2 && !rawMode ? h('button', {
					type: 'button',
					className: 'cts-btn sm',
					onClick: () => setTocOpen((v) => !v)
				}, tocOpen ? '收起目录' : '展开目录') : null,
				h('button', {
					type: 'button',
					className: `cts-btn sm${rawMode ? '' : ' primary'}`,
					onClick: () => setRawMode(false)
				}, '排版阅读'),
				h('button', {
					type: 'button',
					className: `cts-btn sm${rawMode ? ' primary' : ''}`,
					onClick: () => setRawMode(true)
				}, '原文源码'),
				h('button', {
					type: 'button',
					className: 'cts-btn sm',
					onClick: handleCopy
				}, copied ? '已复制 ✓' : '复制原文')
			)
		),
		rawMode
			? h('div', { ref: scrollRef, className: 'cts-md-scroll' },
				h('pre', { className: 'cts-md-raw' }, highlightText(src, q) || '（空文档）')
			)
			: h('div', { className: 'cts-md-layout' },
				h('div', { ref: scrollRef, className: 'cts-md-scroll cts-md-body' },
					!blocks.length ? h('div', { style: { color: 'var(--ink-secondary)' } }, '（空文档）')
						: renderMarkdownBlocks(blocks, q)
				),
				toc.length >= 2 && tocOpen ? h('aside', { className: 'cts-md-toc' },
					h('div', { className: 'cts-md-toc-title' }, '文档目录'),
					h('div', { className: 'cts-md-toc-list' },
						toc.map((t) => h('button', {
							key: t.id,
							type: 'button',
							className: `cts-md-toc-item lv${t.level}`,
							title: t.title,
							onClick: () => jumpToHeading(t.id)
						}, t.title))
					)
				) : null
			)
	);
}
