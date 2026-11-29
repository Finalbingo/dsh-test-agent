#!/usr/bin/env node
import fs from 'node:fs';
import { validateDomainSkill, importDomainSkill } from '../domain-skills.js';
import { parseDbc } from '../signal-audit.js';

const [, , cmd, arg1, arg2, ...rest] = process.argv;
const dbcArg = [arg2, ...rest].find((a) => String(a || '').startsWith('--dbc='))?.slice(6) || '';
const dbc = dbcArg ? parseDbc(dbcArg) : null;

if (!cmd || cmd === '--help' || cmd === '-h') {
	console.log('用法:\n  node scripts/domain-skill-cli.mjs validate <skill.json> [--dbc=path]\n  node scripts/domain-skill-cli.mjs diff <old.json> <new.json>\n  node scripts/domain-skill-cli.mjs import <skill.json> <dataRoot> [--dbc=path]');
	process.exit(0);
}

if (cmd === 'validate') {
	const pkg = JSON.parse(fs.readFileSync(arg1, 'utf8'));
	const res = validateDomainSkill(pkg, { dbc });
	console.log(JSON.stringify(res, null, 2));
	process.exit(res.ok ? 0 : 1);
}

if (cmd === 'diff') {
	const oldPkg = JSON.parse(fs.readFileSync(arg1, 'utf8'));
	const newPkg = JSON.parse(fs.readFileSync(arg2, 'utf8'));
	const oldRules = new Set(oldPkg.rules || []);
	const newRules = new Set(newPkg.rules || []);
	const addedRules = [...newRules].filter((r) => !oldRules.has(r));
	const removedRules = [...oldRules].filter((r) => !newRules.has(r));
	const oldCheck = validateDomainSkill(oldPkg, { dbc });
	const newCheck = validateDomainSkill(newPkg, { dbc });
	console.log(JSON.stringify({
		version: `${oldPkg.version} -> ${newPkg.version}`,
		added_rules: addedRules,
		removed_rules: removedRules,
		old_validation: oldCheck,
		new_validation: newCheck
	}, null, 2));
	process.exit(newCheck.ok ? 0 : 1);
}

if (cmd === 'import') {
	const pkg = JSON.parse(fs.readFileSync(arg1, 'utf8'));
	const res = importDomainSkill(arg2, pkg, { dbc });
	console.log(JSON.stringify({ ok: true, id: res.skill.id, version: res.skill.version, checked: res.validation.checked }, null, 2));
	process.exit(0);
}

console.error(`未知命令: ${cmd}`);
process.exit(1);
