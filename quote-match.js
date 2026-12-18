// 仅 NFKC 未覆盖的 CJK Radicals Supplement / 笔画等价字符（Unicode EquivalentUnifiedIdeograph）
const RADICAL_FOLDS = '\u2e81\u5382\u2e82\u4e5b\u2e83\u4e5a\u2e84\u4e59\u2e85\u4ebb\u2e86\u5182\u2e87\ud841\ude28\u2e88\u5200\u2e89' +
	'\u5202\u2e8a\u535c\u2e8b\u353e\u2e8e\u5140\u2e8f\u5c23\u2e90\u5c22\u2e91\ud846\udfc2\u2e92\u5df3\u2e93\u5e7a' +
	'\u2e94\u5f51\u2e95\ud86d\udf39\u2e96\u5fc4\u2e97\u5fc3\u2e98\u624c\u2e99\u6535\u2e9b\u65e1\u2e9c\u65e5\u2e9d' +
	'\u6708\u2e9e\u6b7a\u2ea0\u6c11\u2ea1\u6c35\u2ea2\u6c3a\u2ea3\u706c\u2ea6\u4e2c\u2ea7\u725b\u2ea8\u72ad\u2ea9' +
	'\u738b\u2eaa\ud853\udd14\u2eab\u76ee\u2eac\u793a\u2ead\u793b\u2eae\ud856\uded7\u2eaf\u7cf9\u2eb0\u7e9f\u2eb1' +
	'\u7f53\u2eb2\u7f52\u2eb3\u34c1\u2eb4\u5197\u2eb5\ud858\ude6b\u2eb6\u7f8a\u2eb7\ud858\udf4c\u2eb8\ud858\udf4b' +
	'\u2eb9\u8002\u2eba\u8080\u2ebb\u807f\u2ebc\u8089\u2ebd\ud85a\udd51\u2ec1\u864e\u2ec2\u8864\u2ec3\u8980\u2ec4' +
	'\u897f\u2ec5\u89c1\u2ec6\u89d2\u2ec7\ud85e\udcb2\u2ec8\u8ba0\u2ec9\u8d1d\u2eca\ud85f\udfb7\u2ecb\u8f66\u2ecf' +
	'\u9091\u2ed0\u9485\u2ed1\u9577\u2ed2\u9578\u2ed3\u957f\u2ed4\u95e8\u2ed5\ud863\ude0f\u2ed6\u961d\u2ed7\u96e8' +
	'\u2ed8\u9752\u2ed9\u97e6\u2eda\u9875\u2edb\u98ce\u2edc\u98de\u2edd\u98df\u2ede\ud865\ude7f\u2edf\u98e0\u2ee0' +
	'\u9963\u2ee1\ud866\udc10\u2ee2\u9a6c\u2ee3\u9aa8\u2ee4\u9b3c\u2ee5\u9c7c\u2ee6\u9e1f\u2ee7\u5364\u2ee8\u9ea6' +
	'\u2ee9\u9ec4\u2eea\u9efe\u2eeb\u6589\u2eec\u9f50\u2eed\u6b6f\u2eee\u9f7f\u2eef\u7adc\u2ef0\u9f99\u2ef1\u9f9c' +
	'\u2ef2\u4e80\u31c6\ud840\udccc\u31cf\u4e40\u31d0\u4e00\u31d1\u4e28\u31d4\u4e36\u31d5\ud840\udccd\u31d6\u4e5b' +
	'\u31d7\ud840\udcca\u31d8\ud840\udcce\u31d9\ud840\udd0c\u31da\u4e85\u31db\ud847\udfe8\u31dc\ud840\udccb\u31dd' +
	'\u4e40\u31de\ud840\udcd1\u31df\u4e5a\u31e0\u4e59\u31e1\ud840\udd0e';
const FOLDS = new Map();
{
	const chars = [...RADICAL_FOLDS];
	for (let i = 0; i < chars.length; i += 2) FOLDS.set(chars[i], chars[i + 1]);
}

export function normalizeQuoteText(text) {
	return [...String(text || '').replace(/【表格片段：[^】]*】/g, '').normalize('NFKC')]
		.map((char) => FOLDS.get(char) || char).join('')
		.replace(/[“”「」『』"]/g, '"')
		.replace(/[‘’']/g, "'")
		.replace(/[，,]/g, ',')
		.replace(/[：:]/g, ':')
		.replace(/[；;]/g, ';')
		.replace(/[（(]/g, '(')
		.replace(/[）)]/g, ')')
		.replace(/[【\[]/g, '[')
		.replace(/[】\]]/g, ']')
		.replace(/[|●○•]/g, '')
		.replace(/\s+/g, '')
		.toLowerCase();
}

/** 在证据的相邻片段中定位引文所在的连续片段区间；命中多处无法唯一归属时返回 null。 */
export function matchQuoteFragments(fragments, quote, fragmentId = '') {
	const list = Array.isArray(fragments) ? fragments : [];
	const q = normalizeQuoteText(quote);
	if (!q || !list.length) return null;
	let joined = '';
	const bounds = [];
	for (const [index, fragment] of list.entries()) {
		const part = normalizeQuoteText(fragment?.text);
		bounds.push([joined.length, joined.length + part.length, index]);
		joined += part;
	}
	const spans = new Map();
	for (let at = joined.indexOf(q); at >= 0; at = joined.indexOf(q, at + 1)) {
		const start = bounds.find(([lo, hi]) => at >= lo && at < hi);
		const end = bounds.find(([lo, hi]) => at + q.length > lo && at + q.length <= hi);
		if (start && end && end[2] >= start[2]) spans.set(`${start[2]}:${end[2]}`, [start[2], end[2]]);
	}
	let candidates = [...spans.values()];
	if (!candidates.length) return null;
	if (fragmentId) {
		const containing = candidates.filter(([start, end]) => list.slice(start, end + 1).some((entry) => entry?.id === fragmentId));
		const anchored = containing.filter(([start]) => list[start]?.id === fragmentId);
		candidates = anchored.length ? anchored : containing;
	}
	if (candidates.length !== 1) return null;
	const [start, end] = candidates[0];
	return list.slice(start, end + 1);
}
