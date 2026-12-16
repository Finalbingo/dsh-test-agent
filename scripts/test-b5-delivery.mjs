import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exportCases, EXPORT_TEMPLATES, save as saveArtifact } from '../artifacts.js';
import { exportDelivery } from '../delivery-export.js';
import { parseXlsx } from '../parsers/xlsx.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-b5-delivery-'));

try {
	const projectId = 'P-test-b5';
	await saveArtifact(tmpRoot, projectId, 'points', {
		version: 1,
		items: Array.from({ length: 30 }, (_, i) => ({
			point_id: `T-${String(i + 1).padStart(3, '0')}`,
			title: `合成测试点 ${i + 1}`,
			fact_refs: [`F-${String((i % 5) + 1).padStart(2, '0')}`],
			type: i % 3 === 0 ? '边界' : '功能',
		})),
	});
	await saveArtifact(tmpRoot, projectId, 'facts', {
		version: 1,
		items: Array.from({ length: 5 }, (_, i) => ({
			fact_id: `F-${String(i + 1).padStart(2, '0')}`,
			evidence_refs: [`E-${String(i + 1).padStart(2, '0')}`],
		})),
	});

	// 构造 30 条复杂合成用例（含 prepare_items, restore_items, expected_items, failure_policy, variant_id）
	const complexCases = Array.from({ length: 30 }, (_, i) => {
		const idx = String(i + 1).padStart(3, '0');
		const isPassive = i % 4 === 1;
		return {
			case_id: `C-${idx}`,
			point_id: `T-${idx}`,
			feature_id: `FEAT-${(i % 3) + 1}`,
			scenario_id: `SC-${idx}`,
			variant_id: i % 2 === 0 ? 'primary' : 'boundary',
			title: `复杂合成用例 ${idx}`,
			priority: i % 3 === 0 ? 'P0' : 'P1',
			type: i % 3 === 0 ? '边界' : '功能',
			precondition: `系统处于预设状态 ${i % 4}`,
			steps: [`1. 在【主控页面】点击【触发开关${idx}】`, `2. 观察状态变化与响应时限`],
			expected: `目标状态应在 1500ms 内切换为开启`,
			step_items: [
				{ role: 'action', text: `在【主控页面】点击【触发开关${idx}】` },
				{ role: 'observe', text: `在【主控页面】观察【状态指示${idx}】` },
			],
			expected_items: [
				{
					assertion_ref: `A-${idx}`,
					obligation_id: `OBL-${idx}`,
					kind: isPassive ? 'can_feedback' : 'ui_state',
					object: `状态指示${idx}`,
					target: '开启',
					observe: isPassive ? '被动总线采集' : '界面状态读取',
				},
			],
			prepare_items: [
				{
					key: 'p1',
					object: '供电与模式',
					target: 'ACTIVE',
					establish: '通过电源控制切至 ON 档',
					read_back: '确认状态灯常亮',
					on_failure: '中止当前用例并记录环境异常',
				},
			],
			restore_items: [
				{
					key: 'r1',
					baseline: '关闭状态',
					text: `将【触发开关${idx}】复位至关闭`,
					read_back: '确认指示灯熄灭',
					on_failure: '执行整机软复位',
				},
			],
			failure_policy: '单步失败后立即执行恢复并标记阻塞',
			signals: isPassive ? ['Sig_Demo_Feedback'] : [],
			basis: `依据章节 3.${(i % 5) + 1}`,
			source_reference: `F-${String((i % 5) + 1).padStart(2, '0')}`,
			case_digest: `dig-${idx}`,
			review_conclusion: '通过',
			review_comment: '合成验收通过',
		};
	});

	console.log('=== [1] 验证 EXPORT_TEMPLATES.execution 精简执行视图与追溯信息表拆分 ===');
	assert.ok(EXPORT_TEMPLATES.execution, 'EXPORT_TEMPLATES 必须包含 execution 模板');
	const execKeys = EXPORT_TEMPLATES.execution.columns.map((c) => c.key);
	assert.ok(!execKeys.includes('source_reference') && !execKeys.includes('feature_id'), '精简执行视图不应包含内部追溯字段');

	const execRes = await exportCases(tmpRoot, projectId, complexCases, 'MOD-A', '模块A', '', 7, 'basis-exec', [], {
		template: 'execution',
	});
	const execParsed = parseXlsx(fs.readFileSync(execRes));
	const sheetNames = execParsed.map((s) => s.name);
	assert.ok(sheetNames.includes('测试用例'), '缺少 测试用例 工作表');
	assert.ok(sheetNames.includes('准备与恢复明细'), '缺少 准备与恢复明细 工作表');
	assert.ok(sheetNames.includes('追溯信息'), '缺少 追溯信息 工作表');
	assert.ok(sheetNames.includes('评审基线'), '缺少 评审基线 工作表');

	const mainSheet = execParsed.find((s) => s.name === '测试用例');
	assert.equal(mainSheet.rows.length - 1, 30, '测试用例主表应导出全部 30 条');
	assert.equal(mainSheet.rows[0].includes('评审结论'), true, '精简执行视图应保留评审结论列以兼容回流');

	const traceSheet = execParsed.find((s) => s.name === '追溯信息');
	assert.equal(traceSheet.rows.length - 1, 30, '追溯信息表应包含 30 条记录');
	assert.ok(traceSheet.rows[1].includes('OBL-001'), '追溯信息表应包含义务/判据ID');
	assert.ok(traceSheet.rows[1].includes('FEAT-1'), '追溯信息表应包含功能点ID');

	const prepRestoreSheet = execParsed.find((s) => s.name === '准备与恢复明细');
	assert.equal(prepRestoreSheet.rows.length - 1, 60, '30 条用例每条 1 准备 + 1 恢复应导出 60 行');

	console.log('=== [2] 验证 standard 完整模板保持向后兼容 ===');
	const stdRes = await exportCases(tmpRoot, projectId, complexCases, 'MOD-A', '模块A', '', 7, 'basis-std', [], {
		template: 'standard',
	});
	const stdParsed = parseXlsx(fs.readFileSync(stdRes));
	const stdMain = stdParsed.find((s) => s.name === '测试用例');
	assert.equal(stdMain.rows[0].length, EXPORT_TEMPLATES.standard.columns.length);
	assert.equal(stdMain.rows.length - 1, 30);

	console.log('=== [3] 验证四格式导出（xlsx/html/json/md）用例 ID 完全一致 ===');
	const deliveryRes = await exportDelivery(tmpRoot, projectId, {
		project: projectId,
		module: 'MOD-A',
		moduleName: '模块A',
		imagesDir: path.join(tmpRoot, 'images'),
		design_evidence_applicable: false,
		cases: { version: 7, items: complexCases },
		accounting: [],
	}, execRes);

	try {
		for (const filePath of [deliveryRes.xlsx, deliveryRes.html, deliveryRes.json, deliveryRes.md]) {
			assert.ok(fs.existsSync(filePath), `交付文件缺少 ${filePath}`);
		}
		const xlsxSheets = parseXlsx(fs.readFileSync(deliveryRes.xlsx));
		const xlsxMain = xlsxSheets.find((s) => s.name === '测试用例');
		const xlsxIds = xlsxMain.rows.slice(1).map((r) => r[0]);
		const jsonDoc = JSON.parse(fs.readFileSync(deliveryRes.json, 'utf8'));
		const mdText = fs.readFileSync(deliveryRes.md, 'utf8');
		const htmlText = fs.readFileSync(deliveryRes.html, 'utf8');
		const expectedIds = complexCases.map((c) => c.case_id);
		assert.deepEqual(xlsxIds, expectedIds, 'XLSX 用例 ID 集合必须一致');
		assert.deepEqual(jsonDoc.cases.items.map((c) => c.case_id), expectedIds, 'JSON 用例 ID 集合必须一致');
		for (const cid of expectedIds) {
			assert.ok(mdText.includes(cid), `Markdown 缺少 ${cid}`);
			assert.ok(htmlText.includes(cid), `HTML 缺少 ${cid}`);
		}
	} finally {
		fs.rmSync(deliveryRes.dir, { recursive: true, force: true });
	}

	console.log('ALL B5 DELIVERY & BLIND KIT TESTS PASSED');
} finally {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
}
