import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateDomainSkill, importDomainSkill, listDomainSkills, rollbackDomainSkill, toggleDomainSkill, matchDomainSkills, formatDomainSkillPrompt } from '../domain-skills.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-domain-skills-'));

try {
	const goodCase = {
		prepare_items: [{ id: 'P01', text: '确认初始状态', object: '功能开关', target: '关闭', establish: '在设置屏核对状态', read_back: '在设置屏观察【功能开关】为关闭', on_failure: '停止' }],
		steps: ['1. 在设置屏单击【功能开关】', '2. 在设置屏观察【功能开关】'],
		step_items: [
			{ id: 'S01', role: 'action', text: '在设置屏单击【功能开关】' },
			{ id: 'S02', role: 'observe', text: '在设置屏观察【功能开关】' }
		],
		expected_items: [
			{ id: 'E01', trigger_step_id: 'S01', step_id: 'S02', kind: 'ui_immediate', object: '功能开关', target: '切换为开启', evidence_ref: 'F-1' }
		],
		restore_steps: ['1. 在设置屏单击【功能开关】恢复关闭'],
		restore_items: [{ id: 'R01', text: '在设置屏单击【功能开关】恢复关闭', baseline: 'P01', read_back: '在设置屏观察【功能开关】为关闭', on_failure: '停止' }]
	};

	const pkgV1 = {
		id: 'generic_toggle_skill',
		version: '1.0.0',
		owner: 'QA-Owner',
		title: '通用开关判据规范',
		match_patterns: ['功能开关'],
		rules: ['开关操作后必须观察控件状态变化'],
		examples: [{ kind: 'positive', case: goodCase }]
	};

	// 1. 合法包校验与导入
	assert.equal(validateDomainSkill(pkgV1).ok, true);
	importDomainSkill(tmp, pkgV1);
	assert.equal(listDomainSkills(tmp).length, 1);

	// 2. 坏样例必须拦截导入
	const badPkg = {
		...pkgV1,
		version: '1.0.1',
		examples: [{
			kind: 'positive',
			case: {
				...goodCase,
				expected_items: [{ id: 'E01', trigger_step_id: 'S01', step_id: 'S02', kind: 'ui_immediate', object: '功能开关', target: '按修改后定义显示', evidence_ref: 'F-1' }]
			}
		}]
	};
	assert.throws(() => importDomainSkill(tmp, badPkg), /未通过自检/, '正例含软预期必须拒绝导入');

	// 3. 升级与回滚
	importDomainSkill(tmp, { ...pkgV1, version: '2.0.0', rules: ['v2 规则'] });
	assert.equal(listDomainSkills(tmp)[0].version, '2.0.0');
	rollbackDomainSkill(tmp, 'generic_toggle_skill');
	assert.equal(listDomainSkills(tmp)[0].version, '1.0.0');

	// 4. 声明式按需匹配与提示词注入 + 灰度/停用/多版本回滚
	const valRes = validateDomainSkill(pkgV1);
	assert.equal(valRes.exampleResults?.length, 1);
	assert.equal(valRes.exampleResults[0].ok, true);

	importDomainSkill(tmp, { ...pkgV1, version: '3.0.0', rules: ['v3 规则'] });
	assert.equal(listDomainSkills(tmp)[0].history?.length >= 2, true);
	rollbackDomainSkill(tmp, 'generic_toggle_skill', '1.0.0');
	assert.equal(listDomainSkills(tmp)[0].version, '1.0.0');

	toggleDomainSkill(tmp, 'generic_toggle_skill', { status: 'gray', gray_projects: ['P-ALPHA'] });
	assert.equal(matchDomainSkills(tmp, '点击功能开关', { projectId: 'P-ALPHA' }).length, 1);
	assert.equal(matchDomainSkills(tmp, '点击功能开关', { projectId: 'P-BETA' }).length, 0);

	toggleDomainSkill(tmp, 'generic_toggle_skill', { status: 'disabled' });
	assert.equal(matchDomainSkills(tmp, '点击功能开关', { projectId: 'P-ALPHA' }).length, 0);

	toggleDomainSkill(tmp, 'generic_toggle_skill', { status: 'active' });
	const matched = matchDomainSkills(tmp, '点击功能开关');
	assert.equal(matched.length, 1);
	assert.ok(formatDomainSkillPrompt(matched).includes('generic_toggle_skill@1.0.0'));
	assert.equal(matchDomainSkills(tmp, '无关文本').length, 0);

	console.log('test-domain-skills ok');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
