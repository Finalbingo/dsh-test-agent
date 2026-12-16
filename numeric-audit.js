/**
 * 轻量级通用数值语义解析与来源核验模块（B1-Q07）。
 * 消除模型通过自填 frames / delay_s 进行“数值自证”的漏洞，
 * 支持正负号、小数、单位量纲换算、比较符语义、帧数与时长隔离以及起点/对象核对。
 */
import crypto from 'node:crypto';

const STRIP_PATTERNS = [
	/0x[0-9A-Fa-f]+/g, // 十六进制报文/参数值
	/\bS\d{1,3}(?:[-.]\d+)?\.?/g, // 步骤锚点 S01 / S01-1
	/\b[TFECR]-\d{2,}\b/g, // 工件编号 T-0001 / F-0001 / E-0001 / C-0001 / R-0001
	/\bV\d+(?:\.\d+)+\b/gi, // 版本号 V1.2.0
	/\b\d+\.\d+\.\d+(?:\.\d+)*\b/g, // 章节号 3.2.1
	/[A-Za-z][A-Za-z0-9_]*\d[A-Za-z0-9_]*/g // 信号/标识符中的数字
];

const TIME_LITERAL_RE = /\b(\d{1,2}:\d{2}(?::\d{2})?)\b/g;

function extractTimeLiterals(text) {
	return Array.from(String(text || '').matchAll(TIME_LITERAL_RE), (m) => m[1]);
}

/** 剥离非业务数字，避免报文 ID、信号名、章节号和工件编号引起误报；同时将区间连字符（如 2%-100%）规整为波浪号避免误判负号。 */
export function stripNonBusinessNumbers(text) {
	let out = String(text || '');
	for (const pat of STRIP_PATTERNS) {
		out = out.replace(pat, ' ');
	}
	out = out.replace(/(\d+(?:\.\d+)?(?:\s*(?:%|℃|°C|ms|毫秒|s|秒|min|分钟|V|mV|A|mA|Hz|kHz|mm|px))?)\s*[-~～—]\s*(\d)/gi, '$1 ~ $2');
	return out;
}

const UNIT_DEFS = [
	{ re: /^(?:ms|毫秒)$/i, dimension: 'time', factor: 0.001, normUnit: 's' },
	{ re: /^(?:s|sec|秒)$/i, dimension: 'time', factor: 1, normUnit: 's' },
	{ re: /^(?:min|分钟)$/i, dimension: 'time', factor: 60, normUnit: 's' },
	{ re: /^(?:h|hr|小时)$/i, dimension: 'time', factor: 3600, normUnit: 's' },
	{ re: /^(?:帧|frames?)$/i, dimension: 'frames', factor: 1, normUnit: 'frames' },
	{ re: /^%$/, dimension: 'percent', factor: 1, normUnit: '%' },
	{ re: /^(?:℃|°C|度)$/i, dimension: 'temperature', factor: 1, normUnit: '℃' },
	{ re: /^mV$/i, dimension: 'voltage', factor: 0.001, normUnit: 'V' },
	{ re: /^V$/i, dimension: 'voltage', factor: 1, normUnit: 'V' },
	{ re: /^mA$/i, dimension: 'current', factor: 0.001, normUnit: 'A' },
	{ re: /^A$/i, dimension: 'current', factor: 1, normUnit: 'A' },
	{ re: /^kHz$/i, dimension: 'frequency', factor: 1000, normUnit: 'Hz' },
	{ re: /^Hz$/i, dimension: 'frequency', factor: 1, normUnit: 'Hz' },
	{ re: /^(?:km\/h|kph)$/i, dimension: 'speed', factor: 1, normUnit: 'km/h' },
	{ re: /^m\/s$/i, dimension: 'speed', factor: 3.6, normUnit: 'km/h' },
	{ re: /^(?:字节|bytes?|B)$/i, dimension: 'bytes', factor: 1, normUnit: 'bytes' },
	{ re: /^bits?$/i, dimension: 'bits', factor: 1, normUnit: 'bits' },
	{ re: /^px$/i, dimension: 'pixels', factor: 1, normUnit: 'px' },
	{ re: /^mm$/i, dimension: 'length', factor: 1, normUnit: 'mm' },
	{ re: /^dB$/i, dimension: 'decibel', factor: 1, normUnit: 'dB' }
];

function classifyUnit(rawUnit) {
	const u = String(rawUnit || '').trim();
	if (!u) return { unit: '', dimension: 'scalar', factor: 1, normUnit: '' };
	for (const def of UNIT_DEFS) {
		if (def.re.test(u)) {
			return { unit: u, dimension: def.dimension, factor: def.factor, normUnit: def.normUnit };
		}
	}
	return { unit: u, dimension: `unit:${u.toLowerCase()}`, factor: 1, normUnit: u.toLowerCase() };
}

function normalizeOperator(prefixOp, suffixOp) {
	const pre = String(prefixOp || '').trim();
	const suf = String(suffixOp || '').trim();
	if (/^(?:>=|≥|不少于|至少|大于等于|不低于)$/.test(pre)) return '>=';
	if (/^(?:<=|≤|不超过|至多|最多|小于等于|不高于)$/.test(pre)) return '<=';
	if (/^(?:>|大于|超过|高于)$/.test(pre)) return '>';
	if (/^(?:<|小于|低于)$/.test(pre)) return '<';
	if (/^(?:=|==|等于|为|达到)$/.test(pre)) return '=';
	if (/^(?:以内|之内|内)$/.test(suf)) return '<=';
	if (/^(?:及以上|以上)$/.test(suf)) return '>=';
	if (/^(?:及以下|以下)$/.test(suf)) return '<=';
	return '';
}

const TOKEN_RE = /(>=|<=|==|[><≥≤=]|大于等于|小于等于|不少于|不超过|不低于|不高于|至少|至多|最多|大于|超过|高于|小于|低于|等于)?\s*(-?\d+(?:\.\d+)?)\s*(ms|毫秒|sec|秒|min|分钟|小时|hr|h|s|帧|frames?|%|℃|°C|mV|V|mA|A|kHz|Hz|km\/h|kph|m\/s|字节|bytes?|bits?|px|mm|dB)?\s*(以内|之内|内|及以上|及以下|以上|以下)?/gi;

/** 提取文本中的业务数值语义令牌（含位置索引、正负号、小数、单位、量纲、比较符；先保护时钟时间点）。 */
export function extractNumericTokens(text) {
	const withoutTime = String(text || '').replace(TIME_LITERAL_RE, ' ');
	const cleaned = stripNonBusinessNumbers(withoutTime);
	const tokens = [];
	for (const m of cleaned.matchAll(TOKEN_RE)) {
		const rawNum = m[2];
		const value = Number(rawNum);
		if (!Number.isFinite(value)) continue;
		const unitInfo = classifyUnit(m[3]);
		const operator = normalizeOperator(m[1], m[4]);
		// 统一换算到基准单位并保留 6 位小数精度消除浮点尾差
		const baseValue = Math.round(value * unitInfo.factor * 1e6) / 1e6;
		tokens.push({
			index: tokens.length,
			raw: rawNum,
			full: m[0].trim(),
			value,
			baseValue,
			sign: value < 0 ? -1 : 1,
			unit: unitInfo.unit,
			dimension: unitInfo.dimension,
			normUnit: unitInfo.normUnit,
			operator
		});
	}
	return tokens;
}

/**
 * 严格校验边界输入（P1-8.1）：不允许任意 boundary_basis 文字授权任意数字（如 0%~100% 填 9999%）。
 * 必须基于上游同量纲边界值及明确步长/偏移规则复算通过。
 */
/**
 * 严格校验边界输入（R05）：
 * 1) 模型自填的 boundary_basis 或 boundary_step 不得单独作为可信数值依据（禁止 9999% + 步长9899% 自证）；
 * 2) 若 boundary_basis 提及明确物理单位且与目标或上游边界量纲冲突（如 % vs 秒），直接拦截；
 * 3) 可信步长仅来自上游来源声明（point.step / point.resolution / 上游原文步长）或默认最小精度相邻步进（1 / 0.1 / 0.01）；
 * 4) 远端异常输入须使用 numeric_role === 'robustness_input' 且具备可追溯设计规范引用 robustness_source_ref。
 */
function verifyBoundaryInput(tok, upstreamTokens, entry, point = null, options = {}) {
	const role = entry?.numeric_role;
	if (entry?.kind !== 'test_input') return false;
	if (role === 'robustness_input') {
		const ref = String(entry?.robustness_source_ref || '').trim();
		if (!ref || !upstreamTokens.length) return false;
		// 仅信任显式声明的鲁棒性/异常测试规范，严禁普通功能 factId / evidenceId 为任意异常数值背书
		const policyMap = new Map();
		for (const r of [...(options.robustnessPolicies || []), ...(point?.robustness_rules || [])]) {
			if (typeof r === 'string' && r.trim()) {
				policyMap.set(r.trim(), { id: r.trim() });
			} else if (r && typeof r === 'object' && String(r.id || '').trim()) {
				policyMap.set(String(r.id).trim(), r);
			}
		}
		const matched = policyMap.get(ref);
		if (!matched) return false;
		if (tok.dimension !== 'scalar' && matched.allow_cross_dimension !== true) {
			if (matched.dimension && matched.dimension !== tok.dimension) return false;
			if (!matched.dimension && upstreamTokens.every((u) => u.dimension !== 'scalar' && u.dimension !== tok.dimension)) {
				return false;
			}
		}
		return true;
	}
	if (role !== 'boundary_input') return false;
	const basis = String(entry?.boundary_basis || '').trim();
	if (!basis) return false;

	// 检查 boundary_basis 是否出现与目标或上游冲突的物理单位（如 9999% + 步长9899秒）
	const basisUnitTokens = extractNumericTokens(basis);
	for (const bt of basisUnitTokens) {
		if (bt.dimension !== 'scalar' && tok.dimension !== 'scalar' && bt.dimension !== tok.dimension) {
			return false;
		}
		if (bt.dimension !== 'scalar' && upstreamTokens.every((u) => u.dimension !== 'scalar' && u.dimension !== bt.dimension)) {
			return false;
		}
	}

	const candidates = upstreamTokens.filter((src) => src.dimension === tok.dimension || tok.dimension === 'scalar' || src.dimension === 'scalar');
	if (!candidates.length) return false;

	// 仅信任上游来源显式声明的步长，不信任模型自填的巨大偏移量
	let trustedStepBase = Number(point?.step ?? point?.resolution);
	let trustedStepRaw = Number(point?.step ?? point?.resolution);
	if (!Number.isFinite(trustedStepBase) || trustedStepBase <= 0) {
		const upText = [point?.source?.quote, point?.requirement, point?.expected].filter(Boolean).join(' ');
		const upStepMatch = /(?:步长|精度|分度值|step)\s*[:=：]?\s*(\d+(?:\.\d+)?)\s*(ms|毫秒|sec|秒|min|分钟|小时|hr|h|s|帧|frames?|%|℃|°C|mV|V|mA|A|kHz|Hz|km\/h|kph|m\/s|字节|bytes?|bits?|px|mm|dB)?/i.exec(upText);
		if (upStepMatch) {
			const uInfo = classifyUnit(upStepMatch[2] || tok.unit);
			if (uInfo.dimension === tok.dimension || tok.dimension === 'scalar' || uInfo.dimension === 'scalar') {
				trustedStepRaw = Number(upStepMatch[1]);
				trustedStepBase = trustedStepRaw * uInfo.factor;
			}
		}
	}
	if (!Number.isFinite(trustedStepBase) || trustedStepBase <= 0) {
		const tokUnitInfo = classifyUnit(tok.unit);
		const decimals = (String(tok.raw).split('.')[1] || '').length;
		trustedStepRaw = decimals >= 2 ? 0.01 : (decimals === 1 ? 0.1 : 1);
		trustedStepBase = trustedStepRaw * tokUnitInfo.factor;
	}

	return candidates.some((src) => {
		if (src.dimension === tok.dimension) {
			const diff = Math.abs(tok.baseValue - src.baseValue);
			return APPROX_NUM_EQ(diff, 0) || APPROX_NUM_EQ(diff, trustedStepBase);
		}
		const diff = Math.abs(tok.value - src.value);
		return APPROX_NUM_EQ(diff, 0) || APPROX_NUM_EQ(diff, trustedStepRaw);
	});
}

const APPROX_NUM_EQ = (a, b) => Math.abs(a - b) <= 1e-6;

/** 判断判据数值令牌与来源数值令牌是否语义兼容。 */
function isTokenCompatible(targetTok, sourceTok) {
	// 帧数与时间属于不同量纲，严禁互换（如连续3帧 != 3s / 300ms）
	if (targetTok.dimension !== sourceTok.dimension) {
		// 若其中一方无单位（scalar）而另一方有单位，仅在数值与符号完全一致时可视作同一数字引用
		if (targetTok.dimension === 'scalar' || sourceTok.dimension === 'scalar') {
			if (!APPROX_NUM_EQ(targetTok.value, sourceTok.value)) return { ok: false, reason: 'value_mismatch' };
		} else {
			return { ok: false, reason: 'dimension_mismatch' };
		}
	} else {
		if (!APPROX_NUM_EQ(targetTok.baseValue, sourceTok.baseValue)) {
			return { ok: false, reason: 'value_mismatch' };
		}
	}
	// 符号冲突检查（如 -5 vs 5）
	if (targetTok.sign !== sourceTok.sign) return { ok: false, reason: 'sign_mismatch' };
	// 比较符冲突检查（如 <= 不得改写为 <，>= 不得改写为 >）
	if (targetTok.operator && sourceTok.operator && targetTok.operator !== sourceTok.operator) {
		return { ok: false, reason: 'operator_mismatch' };
	}
	const converted = targetTok.dimension === sourceTok.dimension
		&& targetTok.unit && sourceTok.unit
		&& targetTok.unit.toLowerCase() !== sourceTok.unit.toLowerCase();
	return { ok: true, converted };
}

function normalizeSince(s) {
	return String(s || '').trim().replace(/[\s，,。；;：:]+/g, '');
}

/**
 * 审计单条用例的数值保真度，绝不使用用例自身生成的 frames/delay_s 为自己背书。
 * @param {object} item 用例对象
 * @param {object|null} point 来源测试点
 * @param {{ evidenceTexts?: string[], atPrefix?: string }} [options]
 */
export function auditCaseNumerics(item, point, options = {}) {
	const findings = [];
	const stats = {
		total_assertions_with_numbers: 0,
		supported: 0,
		converted_ok: 0,
		conflict: 0,
		self_authored: 0,
		insufficient: 0
	};
	if (!point) return { findings, stats };

	const expectedText = Array.isArray(point.expected)
		? point.expected.map((v) => String(v ?? '').trim()).filter(Boolean).join('\n')
		: String(point.expected ?? '').trim();

	const upstreamSegments = [
		point.source?.quote || '',
		point.requirement || '',
		point.condition || '',
		point.action || '',
		expectedText,
		point.recovery || '',
		...(point.expected_items || []).map((e) => `${e.quote || ''} ${e.target || ''} ${e.since || ''}`),
		...(options.evidenceTexts || [])
	];
	const upstreamCorpus = upstreamSegments.filter(Boolean).join(' ');
	const upstreamTokens = extractNumericTokens(upstreamCorpus);

	// 从测试点 expected_items 提取上游明确规定的 frames 与 delay_s
	for (const pe of point.expected_items || []) {
		if (pe.frames != null && Number(pe.frames) > 0) {
			upstreamTokens.push({
				raw: String(pe.frames), full: `${pe.frames}帧`,
				value: Number(pe.frames), baseValue: Number(pe.frames), sign: 1,
				unit: '帧', dimension: 'frames', normUnit: 'frames', operator: ''
			});
		}
		if (pe.delay_s != null && Number(pe.delay_s) > 0) {
			upstreamTokens.push({
				raw: String(pe.delay_s), full: `${pe.delay_s}s`,
				value: Number(pe.delay_s), baseValue: Number(pe.delay_s), sign: 1,
				unit: 's', dimension: 'time', normUnit: 's', operator: ''
			});
		}
	}

	const pointChecklist = new Map((point.expected_items || []).filter((e) => e.id).map((e) => [e.id, e]));
	const atPrefix = options.atPrefix || '';

	for (const entry of item.expected_items || []) {
		const at = `${atPrefix}expected_items[${entry.id || ''}]`;
		const origin = entry.assertion_ref ? pointChecklist.get(entry.assertion_ref) : null;
		const targetTokens = extractNumericTokens(entry.target || '');

		// 检查模型自填 frames / delay_s 却在上游无依据的情况
		if (entry.frames != null && Number(entry.frames) > 0) {
			const hasFrameSupport = (origin && Number(origin.frames) === Number(entry.frames))
				|| upstreamTokens.some((s) => s.dimension === 'frames' && APPROX_NUM_EQ(s.baseValue, Number(entry.frames)))
				|| upstreamTokens.some((s) => s.dimension === 'scalar' && APPROX_NUM_EQ(s.value, Number(entry.frames)) && /帧/.test(upstreamCorpus));
			if (!hasFrameSupport) {
				stats.self_authored += 1;
				findings.push({
					at,
					assertion_ref: entry.assertion_ref || '',
					field: `${at}.frames`,
					code: 'NUMBER_UNSUPPORTED',
					classification: 'self_authored',
					severity: 'error',
					disposition: 'repair',
					message: `判据自填连续 ${entry.frames} 帧，但上游需求与测试点未提供该帧数依据（禁止数值自证）`
				});
			}
		}
		if (entry.delay_s != null && Number(entry.delay_s) > 0) {
			const hasDelaySupport = (origin && APPROX_NUM_EQ(Number(origin.delay_s), Number(entry.delay_s)))
				|| upstreamTokens.some((s) => s.dimension === 'time' && APPROX_NUM_EQ(s.baseValue, Number(entry.delay_s)))
				|| upstreamTokens.some((s) => s.dimension === 'scalar' && APPROX_NUM_EQ(s.value, Number(entry.delay_s)));
			if (!hasDelaySupport) {
				stats.self_authored += 1;
				findings.push({
					at,
					assertion_ref: entry.assertion_ref || '',
					field: `${at}.delay_s`,
					code: 'NUMBER_UNSUPPORTED',
					classification: 'self_authored',
					severity: 'error',
					disposition: 'repair',
					message: `判据自填 ${entry.delay_s}s 时限，但上游需求与测试点未提供该时限依据（禁止数值自证）`
				});
			}
			// 起点冲突检查：上游明确写了计时起点且与判据起点不一致
			if (origin?.since && entry.since) {
				const a = normalizeSince(origin.since);
				const b = normalizeSince(entry.since);
				if (a && b && a !== b && !a.includes(b) && !b.includes(a)) {
					stats.conflict += 1;
					findings.push({
						at,
						assertion_ref: entry.assertion_ref || '',
						field: `${at}.since`,
						code: 'NUMBER_UNSUPPORTED',
						classification: 'conflict',
						severity: 'error',
						disposition: 'repair',
						message: `计时起点不一致：来源规定自「${origin.since}」起，判据写为「${entry.since}」`
					});
				}
			}
		}

		const entryTimes = extractTimeLiterals(entry.target);
		const originTimes = origin?.target ? extractTimeLiterals(origin.target) : [];
		if (origin?.target && (originTimes.length > 0 || entryTimes.length > 0)) {
			const timeOk = originTimes.length === entryTimes.length && originTimes.every((t, i) => t === entryTimes[i]);
			if (!timeOk) {
				stats.conflict += 1;
				findings.push({
					at,
					assertion_ref: entry.assertion_ref || '',
					field: `${at}.target`,
					code: 'NUMBER_UNSUPPORTED',
					classification: 'conflict',
					severity: 'error',
					disposition: 'repair',
					message: `时间点字面量不一致：来源「${origin.target}」，判据「${entry.target}」`
				});
				continue;
			}
		}

		// 若来源目标与判据目标均含数值，强制校验数值出现位置、顺序、量纲、比较符及语义骨架一致（禁止数字集合相同即放行）
		const originNums = origin?.target ? extractNumericTokens(origin.target) : [];
		if (origin?.target && originNums.length > 0 && targetTokens.length > 0) {
			const eq = targetsSemanticallyEquivalent(origin.target, entry.target, {
				obligationId: entry.obligation_id || origin.obligation_id || origin.id || '',
				evidenceVersion: entry.evidence_version || origin.evidence_version || point.source?.version || '',
				object: entry.object || origin.object || '',
				kind: entry.kind || origin.kind || '',
				delay_s: entry.delay_s ?? origin.delay_s ?? '',
				since: entry.since || origin.since || '',
				signal: entry.signal || origin.signal || '',
				direction: entry.direction || origin.direction || '',
				contentDigest: entry.content_digest,
				equivalenceDecisions: options.equivalenceDecisions
			});
			if (!eq.ok) {
				stats.conflict += 1;
				findings.push({
					at,
					assertion_ref: entry.assertion_ref || '',
					field: `${at}.target`,
					code: 'NUMBER_UNSUPPORTED',
					classification: 'conflict',
					severity: 'error',
					disposition: 'repair',
					message: `数值位置/顺序/量纲或语义与来源不一致（${eq.reason}）：来源「${origin.target}」，判据「${entry.target}」`
				});
				continue;
			}
		}

		if (!targetTokens.length) continue;
		stats.total_assertions_with_numbers += 1;
		// 区分合法边界输入推导与产品预期值：
		// 仅当 numeric_role==='boundary_input' 且 kind==='test_input' 且能基于上游明确边界/步长复算验证时放行；
		// 任何期望/观察判据（ui_*/can_*/state_observation/expected_value）不得借 boundary_input 放行未有依据的数值。
		const isValidBoundaryInput = (entry.numeric_role === 'boundary_input' || entry.numeric_role === 'robustness_input')
			&& entry.kind === 'test_input'
			&& targetTokens.every((tok) => verifyBoundaryInput(tok, upstreamTokens, entry, point, options));

		// 若该判据挂接了来源清单项，则优先在 origin 的文本中找依据，再回退到整个点语料
		const originCorpusTokens = origin
			? extractNumericTokens(`${origin.quote || ''} ${origin.target || ''}`)
			: [];
		if (origin?.frames) {
			originCorpusTokens.push({
				raw: String(origin.frames), full: `${origin.frames}帧`,
				value: Number(origin.frames), baseValue: Number(origin.frames), sign: 1,
				unit: '帧', dimension: 'frames', normUnit: 'frames', operator: ''
			});
		}
		if (origin?.delay_s) {
			originCorpusTokens.push({
				raw: String(origin.delay_s), full: `${origin.delay_s}s`,
				value: Number(origin.delay_s), baseValue: Number(origin.delay_s), sign: 1,
				unit: 's', dimension: 'time', normUnit: 's', operator: ''
			});
		}

		const pool = originCorpusTokens.length ? originCorpusTokens : upstreamTokens;
		const unsupported = [];
		let anyConverted = false;
		let conflictReason = '';

		for (const tok of targetTokens) {
			let matched = false;
			let tokReason = '';
			for (const src of pool) {
				const res = isTokenCompatible(tok, src);
				if (res.ok) {
					matched = true;
					if (res.converted) anyConverted = true;
					break;
				}
				if (!tokReason || res.reason !== 'value_mismatch') tokReason = res.reason;
			}
			// 若 origin 语料未命中但全局 point 语料恰好有（兼容未拆分多源），再兜底查一次 upstreamTokens
			if (!matched && originCorpusTokens.length && upstreamTokens.length > originCorpusTokens.length) {
				for (const src of upstreamTokens) {
					const res = isTokenCompatible(tok, src);
					if (res.ok) {
						matched = true;
						if (res.converted) anyConverted = true;
						break;
					}
					if (!tokReason || res.reason !== 'value_mismatch') tokReason = res.reason;
				}
			}
			if (!matched) {
				unsupported.push(tok);
				conflictReason = tokReason || 'no_source';
			}
		}

		if (unsupported.length === 0) {
			if (anyConverted) stats.converted_ok += 1;
			else stats.supported += 1;
		} else if (isValidBoundaryInput) {
			stats.supported += 1;
		} else {
			const hasUpstreamNum = pool.length > 0;
			if (hasUpstreamNum || conflictReason === 'dimension_mismatch' || conflictReason === 'sign_mismatch' || conflictReason === 'operator_mismatch') {
				stats.conflict += 1;
			} else {
				stats.insufficient += 1;
			}
			const desc = unsupported.map((t) => t.full).join('、');
			findings.push({
				at,
				assertion_ref: entry.assertion_ref || '',
				field: `${at}.target`,
				code: 'NUMBER_UNSUPPORTED',
				classification: hasUpstreamNum ? 'conflict' : 'insufficient',
				severity: 'error',
				disposition: hasUpstreamNum ? 'repair' : 'clarify_requirement',
				message: `原文无此数值或量纲/比较语义不匹配：${desc}（目标：${entry.target}）`
			});
		}
	}

	return { findings, stats };
}

const TARGET_NEG_RE = /(?:禁止|不得|不可|不能|不应|不允许|不触发|不发送|不弹出|不显示|拒绝|阻止|屏蔽|忽略|无效)/;

function cleanTargetText(v) {
	return String(v || '').normalize('NFKC').replace(/[\s，,。；;：:、()（）【】[\]「」"'！!？?]/g, '').toLowerCase();
}

/**
 * 服务端确定性计算人工等价裁决内容摘要（R1.1-03）：
 * 绑定核心语义身份（义务ID、来源版本、双端目标、对象、判据类型、时限、计时起点、信号及方向），
 * 排除导出时间、空白标点与审批状态，绝不信任客户端/模型自报摘要。
 */
export function computeEquivalenceDigest(spec = {}) {
	const payload = {
		obligation_id: String(spec.obligation_id || spec.obligationId || '').trim(),
		evidence_version: String(spec.evidence_version || spec.evidenceVersion || '').trim(),
		expected_target: cleanTargetText(spec.expected_target ?? spec.expectedTarget ?? ''),
		actual_target: cleanTargetText(spec.actual_target ?? spec.actualTarget ?? ''),
		object: cleanTargetText(spec.object || ''),
		kind: String(spec.kind || '').trim(),
		delay_s: spec.delay_s === undefined || spec.delay_s === null || spec.delay_s === '' ? '' : Number(spec.delay_s),
		since: cleanTargetText(spec.since || ''),
		signal: String(spec.signal || '').trim(),
		direction: String(spec.direction || '').trim()
	};
	return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function buildOrderSkeleton(str) {
	let idxTime = 0;
	let s = String(str || '').replace(TIME_LITERAL_RE, () => `#T${idxTime++}#`);
	let idxNum = 0;
	s = stripNonBusinessNumbers(s);
	s = s.replace(TOKEN_RE, () => `#N${idxNum++}#`);
	return cleanTargetText(s);
}

/**
 * 通用目标语义等价校验（P0-01 + P1-8.2：禁止硬编码反义词表、禁止子串包含、禁止数字集合乱序放行）：
 * 1) 极性一致；
 * 2) 时钟/时间点字面量数量与顺序一致（如 06:30 vs 30:06）；
 * 3) 数值出现数量、顺序、正负号、量纲（禁止时间与无量纲混用）与比较符逐位一致（仅允许对应位置同量纲换算）；
 * 4) 数值替换为位置占位符后的文本骨架一致（如「从#N0#变为#N1#」）；
 * 5) 或存在绑定了义务ID、双端目标、完整证据版本、摘要及裁决人/依据的有效人工等价裁决。
 */
export function targetsSemanticallyEquivalent(expectedTarget, actualTarget, options = {}) {
	const expStr = String(expectedTarget || '').trim();
	const actStr = String(actualTarget || '').trim();
	if (!expStr || !actStr) return { ok: false, reason: 'target_empty' };

	// 1. 极性检查
	if (TARGET_NEG_RE.test(expStr) !== TARGET_NEG_RE.test(actStr)) {
		return { ok: false, reason: 'polarity_mismatch' };
	}

	// 2. 严格人工等价裁决（R1.1-03：服务端确定性摘要强制校验，彻底移除空摘要豁免）
	if (Array.isArray(options.equivalenceDecisions) && options.obligationId) {
		const expNorm = cleanTargetText(expStr);
		const actNorm = cleanTargetText(actStr);
		const evVer = String(options.evidenceVersion || '').trim();
		if (evVer) {
			const serverDigest = computeEquivalenceDigest({
				obligation_id: options.obligationId,
				evidence_version: evVer,
				expected_target: expStr,
				actual_target: actStr,
				object: options.object || '',
				kind: options.kind || '',
				delay_s: options.delay_s ?? '',
				since: options.since || '',
				signal: options.signal || '',
				direction: options.direction || ''
			});
			const callerDigestValid = options.contentDigest === undefined || String(options.contentDigest).trim() === serverDigest;
			const dec = callerDigestValid && options.equivalenceDecisions.find((d) => d
				&& d.approved === true
				&& d.decided_by === 'human'
				&& d.obligation_id === options.obligationId
				&& cleanTargetText(d.expected_target) === expNorm
				&& cleanTargetText(d.actual_target) === actNorm
				&& Boolean(String(d.evidence_version || '').trim())
				&& d.evidence_version === evVer
				&& Boolean(String(d.reviewer || '').trim())
				&& Boolean(String(d.basis || '').trim())
				&& d.content_digest === serverDigest);
			if (dec) return { ok: true, reason: 'human_equivalence_approved' };
		}
	}

	// 3. 时钟/时间点字面量顺序校验（防止 06:30 被拆成 6 与 30 后放行 30:06）
	const expTimes = extractTimeLiterals(expStr);
	const actTimes = extractTimeLiterals(actStr);
	if (expTimes.length !== actTimes.length || expTimes.some((t, i) => t !== actTimes[i])) {
		return { ok: false, reason: 'time_literal_mismatch' };
	}

	// 4. 逐位数值、单位量纲与比较符检查（禁止跨位置或跨量纲乱序匹配）
	const expNums = extractNumericTokens(expStr);
	const actNums = extractNumericTokens(actStr);
	if (expNums.length !== actNums.length) {
		return { ok: false, reason: 'numeric_count_mismatch' };
	}
	for (let i = 0; i < expNums.length; i += 1) {
		const en = expNums[i];
		const an = actNums[i];
		if (en.sign !== an.sign || !APPROX_NUM_EQ(en.baseValue, an.baseValue)) {
			return { ok: false, reason: 'numeric_order_or_value_mismatch' };
		}
		if (en.dimension !== an.dimension) {
			return { ok: false, reason: 'dimension_mismatch' };
		}
		if (en.operator !== an.operator) {
			return { ok: false, reason: 'operator_mismatch' };
		}
	}

	// 5. 规范化字面等价或位置骨架等价（如 1.5秒 与 1500毫秒 替换为 #N0# 后骨架完全一致）
	if (cleanTargetText(expStr) === cleanTargetText(actStr)) {
		return { ok: true, reason: 'exact_match' };
	}
	if ((expNums.length > 0 || expTimes.length > 0) && buildOrderSkeleton(expStr) === buildOrderSkeleton(actStr)) {
		return { ok: true, reason: 'ordered_unit_converted_match' };
	}
	return { ok: false, reason: 'target_mismatch' };
}
