import assert from 'node:assert/strict';
import { auditMutationSensitivity } from '../mutation-audit.js';

const strongCase = {
	case_id: 'C-STRONG',
	title: '报警弹窗与灯色校验',
	step_items: [
		{ id: 'S01', role: 'action', text: '在采集工具中注入 Sig_Warn=0x1' },
		{ id: 'S02', role: 'observe', text: '在仪表屏观察【故障灯】' }
	],
	expected_items: [
		{ id: 'E01', step_id: 'S02', object: '故障灯', target: '点亮红灯并弹出“系统故障”' }
	]
};

const weakCase = {
	case_id: 'C-WEAK',
	title: '超时显示检查',
	step_items: [{ id: 'S01', role: 'action', text: '断开报文' }],
	expected_items: [{ id: 'E01', object: '图标', target: '正常' }]
};

const res = auditMutationSensitivity([strongCase, weakCase]);
assert.equal(res.byCase.get('C-STRONG').kill_rate, 1);
assert.deepEqual(res.byCase.get('C-STRONG').survived, []);
assert.ok(res.byCase.get('C-WEAK').kill_rate < 1);
assert.ok(res.byCase.get('C-WEAK').survived.includes('MUTATION_SURVIVED_NO_OUTPUT_CHECK'));
assert.ok(res.byCase.get('C-WEAK').survived.includes('MUTATION_SURVIVED_VAGUE_TARGET'));
assert.ok(res.byCase.get('C-WEAK').survived.includes('MUTATION_SURVIVED_TIMEOUT_UNCHECKED'));
assert.equal(res.summary.weak_cases, 1);

console.log('test-mutation-audit ok');
