import assert from 'node:assert/strict';
import { parsePdf } from '../parsers/pdf.js';
import { mergeFacts } from '../artifacts.js';
import { contractConflicts, editContract, prepareGeneratedContract, quoteMatchesEvidence } from '../contracts.js';
import { auditStructuredDisplayDrift, pendingAssertions, renderAuthoritativeExpected } from '../case-structure.js';
import { evaluateCaseQuality } from '../case-quality.js';

function samplePdf(mark = true) {
	const instructions = [
		'BT /F1 12 Tf 20 185 Td (3.) Tj ET BT /F1 11 Tf 42 185 Td (Removed) Tj ET',
		mark ? '0 g 42 189 48 0.7 re f' : '',
		'BT /F1 12 Tf 20 165 Td (Active rule) Tj ET',
		'BT /F1 12 Tf 100 165 Td (Retired rule) Tj ET',
		mark ? '0 g 100 169 87 0.7 re f' : '',
		'BT /F1 12 Tf 20 150 Td (Valid) Tj ET BT /F1 11 Tf 56 150 Td (Expired) Tj ET',
		mark ? '0 g 55.997 154 51 0.7 re f' : '',
		'1 1 0 rg 20 162 67 13 re f',
		'0 0 0 RG 0.6 w 20 164 m 86 164 l S',
		'20 89 m 20 140 l S 96 89 m 96 140 l S 150 89 m 150 140 l S 219 89 m 219 140 l S',
		'20 140 m 219 140 l S 20 105 m 219 105 l S 20 89 m 219 89 l S',
		'BT /F1 12 Tf 28 125 Td (Mode) Tj ET BT /F1 12 Tf 172 125 Td (Unit) Tj ET',
		'BT /F1 12 Tf 28 110 Td (setting) Tj ET',
		'BT /F1 12 Tf 28 94 Td (Next row) Tj ET',
		'20 10 m 20 80 l S 96 10 m 96 80 l S 219 10 m 219 80 l S',
		'BT /F1 12 Tf 100 69 Td (\\225) Tj 16 0 Td (First wrapped) Tj ET',
		'BT /F1 12 Tf 116 53 Td (continuation) Tj ET',
		'BT /F1 12 Tf 100 37 Td (\\225) Tj 16 0 Td (Another entry) Tj ET',
		'BT /F1 12 Tf 125 21 Td (Other column) Tj ET'
	].join('\n');
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
		'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
		'<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>',
		`<< /Length ${Buffer.byteLength(instructions)} >>\nstream\n${instructions}\nendstream`
	];
	let pdf = '%PDF-1.4\n';
	const offsets = [];
	for (const [index, body] of objects.entries()) {
		offsets.push(Buffer.byteLength(pdf));
		pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
	}
	const xref = Buffer.byteLength(pdf);
	pdf += 'xref\n0 6\n0000000000 65535 f \n';
	pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
	pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf);
}

const withStrike = await parsePdf(samplePdf());
const withoutStrike = await parsePdf(samplePdf(false));
assert(withStrike.some((block) => block.kind === 'deleted' && block.text === 'Retired rule' && block.page === 1));
assert(withStrike.some((block) => !['deleted', 'pending'].includes(block.kind) && block.text.includes('Active rule')));
assert(withStrike.some((block) => block.kind === 'deleted' && block.text === 'Expired'));
assert(withStrike.some((block) => block.kind === 'deleted' && block.text === 'Removed'));
assert(!withStrike.some((block) => block.text.includes('3.')));
assert(withStrike.some((block) => !['deleted', 'pending'].includes(block.kind) && block.text.includes('Valid')));
assert(withStrike.some((block) => block.rows?.some((row) => row[0] === 'Mode setting' && row[1] === '' && row[2] === 'Unit')));
assert(withStrike.some((block) => block.rows?.some((row) => row[0] === 'Next row')));
assert(withStrike.some((block) => block.rows?.some((row) => row[1]?.includes('First wrapped continuation'))));
assert(withStrike.some((block) => block.rows?.some((row) => row[1]?.endsWith('Another entry'))));
assert(withoutStrike.some((block) => !['deleted', 'pending'].includes(block.kind) && block.text.includes('Retired rule')));

const evidence = {
	id: 'E-0001', source: 'prd/source.pdf', source_version: 'source-v1', sha256: 'text-v1', validity: 'active',
	text: '接通后显示可用。\n断开后显示离线。', fragments: [
		{ id: 'one', text: '接通后显示可用。', page: 3 },
		{ id: 'two', text: '断开后显示离线。', page: 3 }
	]
};
const [fact] = mergeFacts([], { facts: [{
	type: 'rule', statement: '接通反馈', evidence_refs: [evidence.id],
	source_quotes: [{ evidence_id: evidence.id, quote: '接通后显示可用' }]
}] }, new Set([evidence.id]), { evidenceById: new Map([[evidence.id, evidence]]) });
fact.fact_id = 'F-0001';
assert.equal(fact.source_quotes[0].fragment_id, 'one');
const contract = {
	contract_id: 'A', feature_id: 'feature-one', title: '连接反馈', condition: '入口可操作', trigger: '接通', expected: '显示可用',
	fact_refs: ['F-0001'], expected_items: [{
		kind: 'ui_immediate', object: '连接状态', target: '显示可用', quote: '接通后显示可用', fact_refs: ['F-0001'], evidence_refs: ['E-0001']
	}]
};
const prepare = (row, source = evidence) => prepareGeneratedContract(row, [fact], [source]);
const approved = prepare(contract);
assert.equal(approved.blocking, false);
assert.equal(approved.expected_items[0].source.fragment_id, 'one');
assert.equal(prepare({ ...contract, expected_items: [{ ...contract.expected_items[0], quote: '断开后显示离线' }] }).blocking, true);
assert.equal(prepare(contract, { ...evidence, validity: 'deleted' }).blocking, true);
assert.equal(prepare(contract, { ...evidence, revision_constraints: [{ target: '连接状态' }] }).blocking, true);
const features = [{ feature_id: contract.feature_id }];
assert.throws(() => editContract({ ...approved, expected_items: [{ ...approved.expected_items[0], unresolved: '触发时点未确认' }] },
	approved, features, [fact], [evidence], false, []), /不能只清除待确认/);

assert.equal(quoteMatchesEvidence('支持车载模式', '|  | 支持⻋载模式 |'), true);
const wrapped = {
	id: 'E-0002', source: 'prd/source.pdf', source_version: 'source-v1', sha256: 'text-v2', validity: 'active',
	text: '| 状态 | 展示 |\n|  | 支持切换\n|  | 循环模式。 |', fragments: [
		{ id: 'r0', text: '| 状态 | 展示 |', page: 4 },
		{ id: 'r1', text: '|  | 支持切换', page: 4 },
		{ id: 'r2', text: '|  | 循环模式。 |', page: 4 }
	]
};
const wrappedMap = new Map([[wrapped.id, wrapped]]);
const [wrappedFact] = mergeFacts([], { facts: [{
	type: 'rule', statement: '支持切换循环模式', evidence_refs: [wrapped.id],
	source_quotes: [{ evidence_id: wrapped.id, fragment_id: 'r1', quote: '支持切换循环模式。' }]
}] }, new Set([wrapped.id]), { evidenceById: wrappedMap });
wrappedFact.fact_id = 'F-0002';
assert.equal(wrappedFact.source_quotes[0].fragment_id, 'r1');
assert.deepEqual(wrappedFact.source_quotes[0].fragment_ids, ['r1', 'r2']);
const [unquoted] = mergeFacts([], { facts: [{
	type: 'rule', statement: '支持暂停', evidence_refs: [wrapped.id],
	source_quotes: [{ evidence_id: wrapped.id, quote: '支持暂停' }]
}] }, new Set([wrapped.id]), { evidenceById: wrappedMap });
assert.equal(unquoted.source_quotes, undefined);
const wrappedContract = {
	contract_id: 'W-1', feature_id: 'feature-wrapped', title: '循环模式', condition: '入口可操作', trigger: '切换', expected: '支持切换循环模式',
	fact_refs: ['F-0002'], expected_items: [{
		kind: 'ui_immediate', object: '循环模式', target: '支持切换循环模式', quote: '支持切换循环模式。', fact_refs: ['F-0002'], evidence_refs: ['E-0002']
	}]
};
const wrappedApproved = prepareGeneratedContract(wrappedContract, [wrappedFact], [wrapped]);
assert.equal(wrappedApproved.blocking, false);
assert.equal(wrappedApproved.expected_items[0].source.fragment_id, 'r1');
assert.equal(prepareGeneratedContract({ ...wrappedContract, expected_items: [{ ...wrappedContract.expected_items[0], quote: '状态展示' }] },
	[wrappedFact], [wrapped]).blocking, true);

const opposite = { ...contract, contract_id: 'B', feature_id: 'feature-two', title: '相反结果',
	expected_items: [{ ...contract.expected_items[0], target: '不显示可用' }] };
assert.deepEqual([...contractConflicts([contract, opposite]).keys()].sort(), ['A', 'B']);
assert.equal(contractConflicts([contract, { ...opposite, condition: '入口锁定' }]).size, 0);
assert.equal(contractConflicts([{ ...contract, condition: '浓度>=30%' }, { ...opposite, condition: '浓度<=30%' }]).size, 2);
assert.equal(contractConflicts([{ ...contract, condition: '浓度>30%' }, { ...opposite, condition: '浓度<=30%' }]).size, 0);

const displayCase = {
	case_id: 'C-001', point_id: 'P-1', structured: true, steps: ['1. 在操作台执行动作'],
	expected_items: [
		{ id: 'first', object: '状态', target: '开启', text: '状态：开启' },
		{ id: 'pending', object: '提示', target: '展示文字', text: '提示：展示文字', unresolved: '文案未确定' },
		{ id: 'last', object: '灯光', target: '常亮', text: '灯光：常亮' }
	],
	expected: 'S01-1. 状态：开启\nS01-1. 提示：展示文字\nS01-1. 灯光：常亮'
};
assert.equal(auditStructuredDisplayDrift(displayCase).length, 0);
assert.doesNotMatch(renderAuthoritativeExpected(displayCase), /提示/);
assert.equal(pendingAssertions(displayCase)[0].id, 'pending');
const driftedCase = { ...displayCase, expected: '状态：关闭\n灯光：常亮' };
assert(auditStructuredDisplayDrift(driftedCase).some((item) => item.code === 'DISPLAY_DRIFT_EXPECTED'));
const result = evaluateCaseQuality([driftedCase, { ...displayCase, case_id: 'C-002' }], { pointIds: new Set(['P-1']) });
assert.equal(result.systemDefects.length, 0);
assert(result.results[0].hardDefects.some((item) => item.code === 'DISPLAY_DRIFT_EXPECTED'));
assert(!result.results[1].hardDefects.some((item) => item.code === 'DISPLAY_DRIFT_EXPECTED'));
assert.equal(result.results[1].hasClarify, true);
assert.equal(result.results[1].approvalEligible, false);
console.log('删除线、表格空列、原文归属、跨片段引文、跨功能冲突、待裁决与逐例质量归属通过');
