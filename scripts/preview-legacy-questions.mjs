import fs from 'node:fs';
import path from 'node:path';
import { load, planLegacyQuestions } from '../questions.js';
import { readJsonSafeSync } from '../artifacts.js';
import { resolveModule } from '../scope.js';

const [root] = process.argv.slice(2);
if (!root) throw new Error('用法：node scripts/preview-legacy-questions.mjs 数据根目录');
const projects = [];
const totals = { records: 0, assigned: 0, ambiguous: 0, unmatched: 0, conflicts: 0 };
for (const project of fs.readdirSync(path.join(root, 'artifacts'), { withFileTypes: true })) {
	if (!project.isDirectory()) continue;
	const id = project.name;
	const history = load(root, id);
	if (!history.items.length) continue;
	const meta = readJsonSafeSync(path.join(root, 'projects', id, 'project.json'), null);
	const modules = meta?.modules?.length ? meta.modules.map((item) => item.id) : [resolveModule(meta)];
	const records = planLegacyQuestions(root, id, modules, history);
	const counts = { records: records.length, assigned: 0, ambiguous: 0, unmatched: 0, conflicts: 0 };
	for (const record of records) {
		counts[record.module ? 'assigned' : record.candidates.length ? 'ambiguous' : 'unmatched']++;
		if (record.conflict) counts.conflicts++;
	}
	for (const key of Object.keys(totals)) totals[key] += counts[key];
	projects.push({ project: id, name: meta?.name || id, counts, records });
}
console.log(JSON.stringify({ totals, projects }, null, 2));
