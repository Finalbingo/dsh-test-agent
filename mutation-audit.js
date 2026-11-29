/**
 * 反向变异敏感度验证（纯确定性静态分析，零大模型开销）：
 * 模拟 5 类产品故障变异（状态翻转、空屏/无显示、超时未收到、自发自收、文字/灯色错），
 * 检查每条用例的预期是否足够具体以捕捉故障。
 */

const VAGUE_RE = /^(?:正常|成功|正确|有效|符合预期|符合要求|按要求|按规范|按定义|无异常|显示正常)$/;
const CONCRETE_RE = /(?:0x[0-9a-f]+|=|\d+\s*(?:ms|s|秒|帧|%|℃|km\/h)|[“「【][^”」】]{2,}[”」】]|红灯|黄灯|绿灯|蓝灯|白灯|灰灯|常亮|闪烁|熄灭|灭|亮|开启|关闭|打开|隐藏|消失|弹出|返回)/i;

export function auditMutationSensitivity(cases = []) {
	const byCase = new Map();
	let totalKill = 0;
	let weakCases = 0;

	for (const item of cases) {
		const id = item.case_id || '';
		const assertions = item.expected_items || [];
		const steps = item.step_items || [];
		const survived = [];

		// 1. 输出观察检查：是否只有注入没有独立输出观察
		const hasObserve = assertions.some((e) => e.step_id) || steps.some((s) => s.role === 'observe');
		if (!hasObserve) survived.push('MUTATION_SURVIVED_NO_OUTPUT_CHECK');

		// 2. 模糊目标检查：模拟状态翻转/空屏/文字灯色错时，空泛预期无法报错
		const targets = assertions.length ? assertions.map((e) => String(e.target || '').trim()) : [String(item.expected || '').trim()];
		const allVague = targets.length > 0 && targets.every((t) => !t || (VAGUE_RE.test(t) && !CONCRETE_RE.test(t)));
		if (allVague) survived.push('MUTATION_SURVIVED_VAGUE_TARGET');

		// 3. 超时/延迟分支检查：有 delay_s 或“超时”触发时，预期是否写出明确时间/回退态
		const hasTimeoutTrigger = assertions.some((e) => Number(e.delay_s) > 0) || /超时|延迟|丢失/.test(`${item.title || ''} ${item.precondition || ''}`);
		const hasConcreteTimeoutOutcome = targets.some((t) => /\d+\s*(?:ms|s|秒)|回退|保持|熄灭|隐藏|默认|超时|提示/.test(t));
		if (hasTimeoutTrigger && !hasConcreteTimeoutOutcome) survived.push('MUTATION_SURVIVED_TIMEOUT_UNCHECKED');

		const killRate = Number(((3 - survived.length) / 3).toFixed(2));
		totalKill += killRate;
		if (survived.length > 0) weakCases += 1;
		byCase.set(id, { kill_rate: killRate, survived });
	}

	const total = cases.length;
	return {
		byCase,
		summary: {
			total,
			avg_kill_rate: total ? Number((totalKill / total).toFixed(2)) : 1,
			weak_cases: weakCases
		}
	};
}
