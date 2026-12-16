import fsSync from 'node:fs';
import path from 'node:path';
import { parseDbc } from './signal-audit.js';

/**
 * 统一加载项目协议上下文（从 index.js 抽取的独立模块）。
 * 依据项目能力配置与已声明协议源文件返回 { protocolRequired, dbc, dbcError }。
 */
export function loadProtocolContext({ root, projectId, hasCapability, declaredSource }) {
	const dbcRel = typeof declaredSource === 'function' ? declaredSource('dbc') : '';
	const protocolRequired = Boolean(typeof hasCapability === 'function' && hasCapability('protocol') && dbcRel);
	if (!protocolRequired) return { protocolRequired: false, dbc: null, dbcError: '' };
	const dbcFile = path.join(root, 'projects', projectId, dbcRel);
	if (!fsSync.existsSync(dbcFile)) {
		return { protocolRequired: true, dbc: null, dbcError: `声明的协议文件不存在：${dbcRel}` };
	}
	try {
		return { protocolRequired: true, dbc: parseDbc(dbcFile), dbcError: '' };
	} catch (error) {
		return { protocolRequired: true, dbc: null, dbcError: `协议文件解析失败：${error.message}` };
	}
}
