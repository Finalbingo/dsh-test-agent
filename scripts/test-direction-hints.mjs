import assert from 'node:assert/strict';
import { buildExhaustiveExpansionHints } from '../artifacts.js';
import { enterProjectConfig } from '../scope.js';

// S2c：离散展开的方向只能来自矩阵发送方 vs 被测节点，不能同时索要请求与反馈两类用例。
const index = new Map([['bcm_st', { name: 'BCM_St', transmitter: 'BCM', valueDesc: '0x0:关闭/0x1:开启/0x2:告警/0x3:故障' }]]);
const batch = [{ fact_id: 'F-0001', statement: '状态由 BCM_St 上报，取值 0x0:关闭/0x1:开启/0x2:告警/0x3:故障' }];
const hint = (config) => {
	enterProjectConfig(config);
	const [text] = buildExhaustiveExpansionHints(batch, index, []);
	return text || '';
};

const feedback = hint({ dut_node: 'IVI' });
assert.match(feedback, /按对端反馈方向展开/, '对端发送的信号必须按反馈方向展开');
assert.ok(!/触发请求/.test(feedback), '不得再索要请求用例');
assert.equal(hint({ dut_node: 'BCM' }).includes('按请求方向展开'), true, '被测方发送的信号按请求方向展开');
assert.match(hint({}), /收发方向待核/, '未声明被测节点时方向标待核');

console.log('direction-hints ok');
