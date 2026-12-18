import { REVIEW_STAGES } from './agent-roles.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_SNAPSHOTS = 5;
const MAX_CHAT_MESSAGES = 80;

export const COPILOT_TOOL_HELP = [
	'可用工具（调用时每行输出一个完整 JSON 对象，整轮只输出指令，不加说明或代码块围栏）：',
	'【只读查询与诊断 · L0 直接执行】',
	'{"tool":"workbench.inspect","args":{}}  → 查看当前模块全流程状态、产物数量、审查统计与阻塞原因',
	'{"tool":"project.summary","args":{}}  → 项目资料清单（PRD / 信号 / 设计文件）',
	'{"tool":"evidence.search","args":{"query":"关键词","limit":8}}  → 检索证据，返回 E-xxxx 编号与片段',
	'{"tool":"evidence.read","args":{"id":"E-0001","offset":0,"limit":4000}}  → 读取某条证据正文',
	'{"tool":"signal.lookup","args":{"name":"<信号名或报文名>"}}  → 在信号矩阵中查信号定义、方向与枚举',
	'{"tool":"design.search","args":{"query":"<控件名>","limit":10}}  → 在设计稿里按文字/控件名搜节点',
	'{"tool":"design.node","args":{"id":"pixso.x::node::123:456"}}  → 读一个设计节点详情',
	'{"tool":"history.search","args":{"query":"<功能名>"}}  → 查历史项目定义/用例',
	'{"tool":"artifact.query","args":{"kind":"points|cases|facts|features|questions","query":"关键词","status":"approved|draft|待修改|待证据","code":"审查错误码","ids":["C-0001"],"limit":20}}  → 筛选查看模块产物',
	'{"tool":"impact.analyze","args":{"path":"prd/xxx.pdf"}}  → 分析资料变更影响哪些事实、测试点与用例',
	'',
	'【资料准备与局部改写 · 内容改动保留撤销快照，删除、审批和批量操作须确认】',
	'{"tool":"materials.configure","args":{"paths":["prd/xxx.pdf","signals/xxx.xlsx"],"coverage_mode":"standard|exhaustive"}}  → 关联模块资料并更新覆盖模式',
	'{"tool":"evidence.build_and_bind","args":{}}  → 构建当前模块证据索引并自动推荐信号/UI绑定',
	'{"tool":"artifact.patch","args":{"kind":"points|cases","op":"add|update|delete","items":[{"id":"C-0001","patch":{"title":"...","precondition":"...","steps":["..."],"expected":"..."}}]}}  → 增删改指定测试点或用例',
	'{"tool":"artifact.batch_status","args":{"kind":"points|cases|contracts","action":"approve|reject","scope":"green_only|green_and_p0_passed|feature_group|inherit_outline|all_pending|ids","ids":["T-0001"],"feature_id":"FTR_001","reviewer":"评审人署名"}}  → 按红黄绿分流池/功能组批量签收或驳回条目',
	'{"tool":"review.batch_repair","args":{"case_ids":["C-0001"],"code":"PREPARE_NO_READBACK","limit":10}}  → 针对审查打回项自动生成修订并应用',
	'{"tool":"questions.resolve","args":{"resolutions":[{"id":"Q-0001","answer":"答复内容"}]}}  → 批量回答待决问题',
	'{"tool":"delivery.export","args":{"template":"standard|execution|zentao|jira"}}  → 导出当前模块用例 Excel 并返回下载链接',
	'{"tool":"copilot.undo","args":{}}  → 撤销助手在当前模块最近一次写入修改',
	'',
	'【流水线生成与端到端编排 · 增量 L1 / 覆盖或全量 L2 确认】',
	'{"tool":"pipeline.generate","args":{"kind":"facts|features|states|points|cases","replace":false,"coverage_mode":"standard|exhaustive","point_ids":["T-0001"]}}  → 运行单个生成阶段（可指定 point_ids 局部重跑）',
	'{"tool":"pipeline.review","args":{"stage":"cases","case_ids":[],"auto_repair":true}}  → 对用例发起独立质量审查（auto_repair=true 时自动对打回项执行一轮定向返修与增量复审）',
	'{"tool":"pipeline.autopilot","args":{"coverage_mode":"standard|exhaustive","include_review":false,"export_template":"standard"}}  → 端到端自动串联：建证据→抽事实→推绑定→产测试点→批量批准→展用例→(可选)审查→导出',
	'{"tool":"pipeline.steer","args":{"note":"对后续批次的具体纠偏指令","run_id":"可选"}}  → 对正在运行的前台或后台生成任务下发实时纠偏（下一批立即生效）',
	'{"tool":"pipeline.pause","args":{"run_id":"可选"}}  → 安全暂停正在运行的前台或后台生成任务（当前批完成后停止）',
	'',
	'规则：',
	'1. 遇到资料缺口、歧义或高风险决定时，输出一行：{"gate":{"question":"要问用户的一句话","options":["可选项1","可选项2"]}}',
	'2. 用户说“修这条 / 查这几条”时，优先结合首轮提供的【当前界面上下文】中的选中/勾选 ID，无需反复追问编号。',
	'3. 工具执行完拿到结果后直接用简洁中文总结结果与下一步建议，不要再输出 JSON。'
].join('\n');

export const COPILOT_TOOL_LABELS = {
	'workbench.inspect': '诊断当前模块态势',
	'project.summary': '读取项目清单',
	'evidence.search': '检索证据',
	'evidence.read': '读取证据',
	'signal.lookup': '查询信号定义',
	'design.search': '查找设计节点',
	'design.node': '读取设计节点',
	'history.search': '查找历史用例',
	'artifact.query': '筛选模块产物',
	'impact.analyze': '分析变更影响面',
	'materials.configure': '配置模块资料与覆盖模式',
	'evidence.build_and_bind': '构建证据并推荐绑定',
	'artifact.patch': '修订模块条目',
	'artifact.batch_status': '批量审批条目',
	'review.batch_repair': '批量修复审查打回项',
	'questions.resolve': '批量裁决待决问题',
	'delivery.export': '导出用例 Excel',
	'copilot.undo': '撤销上次助手修改',
	'pipeline.generate': '运行生成流水线阶段',
	'pipeline.review': '执行独立质量审查',
	'pipeline.autopilot': '端到端自动流水线',
	'pipeline.steer': '下发实时纠偏指令',
	'pipeline.pause': '安全暂停当前生成任务'
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasText = (value) => typeof value === 'string' && value.trim() !== '';
const validIds = (value) => Array.isArray(value) && value.every(hasText);
const validKind = (kind) => ['points', 'cases'].includes(kind);

function validPatch(patch) {
	if (!isObject(patch)) return false;
	return Object.entries(patch).every(([key, value]) => {
		if (['review_status', '__proto__', 'constructor', 'prototype'].includes(key)) return false;
		if (['steps', 'restore_steps', 'fact_refs'].includes(key)) return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
		if (['step_items', 'expected_items', 'prepare_items', 'restore_items', 'deferred_items'].includes(key)) return Array.isArray(value) && value.every(isObject);
		if (key === 'signals') return Array.isArray(value);
		if (['title', 'point_id', 'requirement', 'action', 'condition', 'precondition', 'transition_ref', 'type', 'priority'].includes(key)) return typeof value === 'string';
		return true;
	});
}


export function copilotPatchIds(args) {
	return (Array.isArray(args.items) ? args.items : []).map((item) =>
		typeof item === 'string' ? item : item.id || item[args.kind === 'points' ? 'point_id' : 'case_id']);
}

function validToolArgs(tool, args) {
	for (const key of ['ids', 'point_ids', 'case_ids', 'paths']) {
		if (args[key] !== undefined && !validIds(args[key])) return false;
	}
	for (const key of ['replace', 'auto_repair', 'include_review', 're_review']) {
		if (args[key] !== undefined && typeof args[key] !== 'boolean') return false;
	}
	for (const key of ['limit', 'offset', 'repair_limit']) {
		if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] < (key === 'offset' ? 0 : 1))) return false;
	}
	if (args.coverage_mode !== undefined && !['standard', 'exhaustive'].includes(args.coverage_mode)) return false;
	switch (tool) {
		case 'artifact.patch': {
			const op = args.op ?? 'update';
			if (!validKind(args.kind) || !['add', 'update', 'delete'].includes(op) || !Array.isArray(args.items) || !args.items.length) return false;
			if (!args.items.every((item) => isObject(item) || (op === 'delete' && hasText(item)))) return false;
			if (op !== 'add' && !copilotPatchIds(args).every(hasText)) return false;
			if (op === 'delete') return true;
			return args.items.every((item) => validPatch(item.patch ?? item));
		}
		case 'artifact.batch_status':
			return ['points', 'cases', 'contracts'].includes(args.kind) && ['approve', 'reject'].includes(args.action)
				&& (args.scope === undefined || ['green_only', 'green_and_p0_passed', 'feature_group', 'inherit_outline', 'all_pending', 'ids', 'selected'].includes(args.scope))
				&& (!['ids', 'selected'].includes(args.scope) || args.ids?.length > 0)
				&& (args.scope !== 'feature_group' || hasText(args.feature_id));
		case 'questions.resolve':
			return Array.isArray(args.resolutions) && args.resolutions.length > 0
				&& args.resolutions.every((item) => isObject(item) && hasText(item.id) && hasText(item.answer));
		case 'pipeline.generate': return ['facts', 'features', 'states', 'points', 'cases'].includes(args.kind);
		case 'pipeline.review': return args.stage === undefined || Object.hasOwn(REVIEW_STAGES, args.stage);
		case 'pipeline.steer': return hasText(args.note);
		case 'materials.configure': return args.paths?.length > 0 || Boolean(args.coverage_mode);
		case 'design.search':
		case 'history.search': return hasText(args.query);
		case 'design.node': return hasText(args.id);
		case 'impact.analyze': return hasText(args.path);
		case 'signal.lookup': return hasText(args.name) || hasText(args.query);
		default: return true;
	}
}

export function parseCopilotActions(text) {
	const reply = text.trim();
	if (!reply.startsWith('{') || !reply.endsWith('}')) return [];
	let values;
	try {
		values = [JSON.parse(reply)];
	} catch {
		const lines = reply.split('\n').map((line) => line.trim()).filter(Boolean);
		// 多条指令逐行编码，混有自然语言或围栏的整轮内容作为回复展示。
		if (!lines.every((line) => line.startsWith('{') && line.endsWith('}'))) {
			if (lines.length > 1) return [];
			throw new Error('工具指令不是合法 JSON');
		}
		try {
			values = lines.map((line) => JSON.parse(line));
		} catch {
			throw new Error('工具指令不是合法 JSON');
		}
	}
	if (values.every((value) => !Object.hasOwn(value, 'tool') && !Object.hasOwn(value, 'gate'))) return [];
	return values.map((value) => {
		if (Object.hasOwn(value, 'gate') && Object.keys(value).length === 1 && isObject(value.gate)
			&& hasText(value.gate.question) && (value.gate.options === undefined || validIds(value.gate.options))) return { gate: value.gate };
		const args = value.args === undefined ? {} : value.args;
		if (!hasText(value.tool) || !Object.hasOwn(COPILOT_TOOL_LABELS, value.tool)) throw new Error('未知工具或提问格式无效');
		if (!Object.keys(value).every((key) => key === 'tool' || key === 'args') || !isObject(args) || !validToolArgs(value.tool, args)) {
			throw new Error(`工具 ${value.tool} 的参数不合法`);
		}
		return { tool: value.tool, args };
	});
}

/** 按目标、影响范围和审批状态确定是否需要用户确认。 */
export function assessToolConfirmation(name, args = {}, context = {}) {
	if (name === 'pipeline.autopilot') {
		const mode = args.coverage_mode === 'exhaustive' ? '全覆盖模式' : '标准模式';
		const reviewText = args.include_review ? '含独立审查' : '跳过逐条审查（更快）';
		return {
			level: 'L2',
			title: '确认启动端到端自动流水线',
			question: `将按「${mode} / ${reviewText}」依次执行：构建证据 → 提取事实 → 推荐绑定 → 生成并批准测试点 → 展开用例 → 导出 Excel。是否立即开始？`,
			options: ['确认执行', '改为标准模式执行', '取消'],
			summary: `模式：${mode} · ${reviewText} · 导出模板：${args.export_template || 'standard'}`
		};
	}
	if (name === 'pipeline.generate') {
		const kind = String(args.kind || '');
		const replace = Boolean(args.replace);
		const isSubset = Array.isArray(args.point_ids) && args.point_ids.length > 0;
		const existingCount = Number(context.counts?.[kind] || 0);
		if (replace) {
			return {
				level: 'L2',
				title: `确认覆盖重跑 ${kind}`,
				question: `当前模块已有 ${existingCount} 条 ${kind}，开启 replace=true 将覆盖重跑${isSubset ? '指定条目' : '整个阶段'}（耗时与额度较高）。是否继续？`,
				options: ['确认覆盖重跑', '改为增量补跑（保留已有）', '取消'],
				summary: `阶段：${kind} · 现有 ${existingCount} 条 · 覆盖模式`
			};
		}
	}
	if (name === 'pipeline.review') {
		const targetCount = Array.isArray(args.case_ids) && args.case_ids.length > 0
			? args.case_ids.length
			: Number(context.counts?.cases || 0);
		if (targetCount > 60 || args.auto_repair) {
			return {
				level: 'L2',
				title: '确认大批量独立审查',
				question: `本次将对 ${targetCount} 条用例调用质量审查 Agent${args.auto_repair ? '并自动写入返修结果' : ''}。是否继续？`,
				options: ['确认审查全部', '仅审查前 20 条抽检', '取消'],
				summary: `待审查用例：${targetCount} 条`
			};
		}
	}
	if (name === 'artifact.patch') {
		const items = Array.isArray(args.items) ? args.items : [];
		const op = String(args.op || 'update');
		if (op === 'delete' || items.length > 3 || !context.explicitTargets || context.touchesApproved) {
			const verb = op === 'delete' ? '删除' : op === 'add' ? '新增' : '修改';
			const ids = op === 'add' ? [] : copilotPatchIds(args).filter(Boolean);
			const targets = ids.length ? ` · 编号：${ids.slice(0, 8).join('、')}${ids.length > 8 ? '等' : ''}` : '';
			return {
				level: 'L2',
				title: `确认${verb} ${items.length} 条 ${args.kind || '条目'}`,
				question: `本次将${verb} ${items.length} 条记录${context.touchesApproved ? '，包含已审批条目' : ''}。操作前会自动保存撤销快照。是否确认应用？`,
				options: ['确认应用', '取消'],
				summary: `对象：${args.kind || 'cases'} · 操作：${verb} · 数量：${items.length} 条${targets}`
			};
		}
	}
	if (['artifact.batch_status', 'questions.resolve', 'materials.configure', 'evidence.build_and_bind', 'pipeline.pause', 'pipeline.steer', 'copilot.undo'].includes(name)) {
		const label = COPILOT_TOOL_LABELS[name];
		return {
			level: 'L2',
			title: `确认${label}`,
			question: `是否对当前模块执行「${label}」？`,
			options: ['确认执行', '取消'],
			summary: label
		};
	}
	if (name === 'review.batch_repair') {
		const limit = Math.min(args.limit || 5, 20, args.case_ids?.length || 20);
		if (!args.case_ids?.length || Math.min(args.case_ids.length, limit) > 3 || !context.explicitTargets) {
			return {
				level: 'L2',
				title: `确认批量修复打回用例（最多 ${limit} 条）`,
				question: `将针对${args.code ? `问题码 ${args.code} 的` : '选定的'}打回用例自动生成修复并落盘（最多 ${limit} 条，支持一键撤销）。是否继续？`,
				options: ['确认批量修复', '仅修复前 3 条试水', '取消'],
				summary: `筛选：${args.code || '指定用例'} · 上限：${limit} 条`
			};
		}
	}
	return null;
}

function moduleDataDir(root, projectId, moduleId) {
	const safeMod = String(moduleId || 'M-main').replace(/[^a-zA-Z0-9._-]/g, '_');
	return path.join(root, 'artifacts', projectId, 'modules', safeMod);
}

/** 保存模块级撤销快照（仅备份指定 kinds，最多保留最近 MAX_SNAPSHOTS 份） */
export async function saveCopilotSnapshot(root, projectId, moduleId, { label, kinds, files }) {
	const snapDir = path.join(moduleDataDir(root, projectId, moduleId), 'copilot-snapshots');
	await fs.mkdir(snapDir, { recursive: true });
	const id = `S-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
	const snapshot = {
		id,
		at: new Date().toISOString(),
		label: String(label || '助手修改'),
		kinds: Array.isArray(kinds) ? kinds : Object.keys(files || {}),
		files: files || {}
	};
	await fs.writeFile(path.join(snapDir, `${id}.json`), JSON.stringify(snapshot, null, 2), 'utf8');
	const entries = (await fs.readdir(snapDir)).filter((name) => name.endsWith('.json')).sort();
	while (entries.length > MAX_SNAPSHOTS) {
		const oldest = entries.shift();
		if (oldest) await fs.unlink(path.join(snapDir, oldest)).catch(() => {});
	}
	return { snapshot_id: id, label: snapshot.label, at: snapshot.at, kinds: snapshot.kinds };
}

/** 取出并消费最近一次撤销快照 */
export async function popLatestCopilotSnapshot(root, projectId, moduleId) {
	const snapDir = path.join(moduleDataDir(root, projectId, moduleId), 'copilot-snapshots');
	let entries = [];
	try {
		entries = (await fs.readdir(snapDir)).filter((name) => name.endsWith('.json')).sort();
	} catch {
		return null;
	}
	if (entries.length === 0) return null;
	const latestFile = path.join(snapDir, entries[entries.length - 1]);
	const raw = await fs.readFile(latestFile, 'utf8');
	const parsed = JSON.parse(raw);
	await fs.unlink(latestFile).catch(() => {});
	return parsed;
}

/** 模块级/全局对话历史读取 */
export async function loadModuleChat(root, projectId, moduleId) {
	const file = projectId
		? path.join(moduleDataDir(root, projectId, moduleId), 'copilot-chat.json')
		: path.join(root, 'global-copilot-chat.json');
	try {
		const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
		return {
			updatedAt: parsed.updatedAt || null,
			messages: Array.isArray(parsed.messages) ? parsed.messages.slice(-MAX_CHAT_MESSAGES) : []
		};
	} catch {
		return { updatedAt: null, messages: [] };
	}
}

/** 模块级/全局对话历史持久化 */
export async function saveModuleChat(root, projectId, moduleId, messages) {
	const dir = projectId ? moduleDataDir(root, projectId, moduleId) : root;
	const file = projectId ? path.join(dir, 'copilot-chat.json') : path.join(root, 'global-copilot-chat.json');
	await fs.mkdir(dir, { recursive: true });
	const trimmed = (Array.isArray(messages) ? messages : []).slice(-MAX_CHAT_MESSAGES).map((m) => ({
		id: m.id,
		role: m.role,
		text: String(m.text || '').slice(0, 12000),
		at: m.at || new Date().toISOString(),
		...(Array.isArray(m.tools) && m.tools.length ? {
			tools: m.tools.slice(-12).map((t) => ({
				callId: t.callId,
				tool: t.tool,
				ok: t.ok,
				running: false,
				summary: String(t.summary || '').slice(0, 300),
				meta: t.meta || null
			}))
		} : {}),
		...(m.undo ? { undo: m.undo } : {}),
		...(m.download ? { download: m.download } : {})
	}));
	await fs.writeFile(file, JSON.stringify({
		updatedAt: new Date().toISOString(),
		messages: trimmed
	}, null, 2), 'utf8');
}
