import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { acquire, verifyLockOwner } from '../lock.js';
import { commitWithLockGuard } from '../artifact-commit.js';
import { loadProtocolContext } from '../protocol-context.js';

const execFileAsync = promisify(execFile);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-b6-lock-'));

try {
	console.log('=== [1] lock.js ownerId 校验与防误删保护 ===');
	const key = 'P-b6__M-main';
	const releaseA = await acquire(tmpRoot, key);
	assert.ok(releaseA.ownerId, 'acquire 必须返回 ownerId');
	assert.equal(await verifyLockOwner(tmpRoot, key, releaseA.ownerId), true);

	// 模拟锁文件被其他持有者 B 接管
	const lockPath = path.join(tmpRoot, 'locks', `${key}.lock`);
	fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ownerId: 'owner-B-takeover', at: Date.now() }), 'utf8');

	await assert.rejects(
		() => verifyLockOwner(tmpRoot, key, releaseA.ownerId),
		(err) => err?.code === 'LOCK_LOST'
	);

	// A 释放时不得误删 B 的锁
	await releaseA();
	assert.equal(fs.existsSync(lockPath), true, '旧持有者释放时不得误删新持有者的锁');
	assert.equal(await verifyLockOwner(tmpRoot, key, 'owner-B-takeover'), true);
	fs.rmSync(lockPath, { force: true });

	console.log('=== [2] artifact-commit.js 锁丢失拦截 ===');
	const releaseC = await acquire(tmpRoot, key);
	const outFile = path.join(tmpRoot, 'target.json');
	fs.writeFileSync(outFile, '{"version":1}', 'utf8');

	// 正常持有锁可提交
	const committed = await commitWithLockGuard({
		dataRoot: tmpRoot,
		lockKey: key,
		ownerId: releaseC.ownerId,
		commit: async () => {
			fs.writeFileSync(outFile, '{"version":2}', 'utf8');
			return 'ok';
		},
	});
	assert.equal(committed, 'ok');
	assert.equal(fs.readFileSync(outFile, 'utf8'), '{"version":2}');

	// 模拟锁被抢占后，commitWithLockGuard 必须拒绝执行 commit 且保留 version 2
	fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ownerId: 'owner-D', at: Date.now() }), 'utf8');
	let commitCalled = false;
	await assert.rejects(
		() => commitWithLockGuard({
			dataRoot: tmpRoot,
			lockKey: key,
			ownerId: releaseC.ownerId,
			commit: async () => {
				commitCalled = true;
				fs.writeFileSync(outFile, '{"version":999}', 'utf8');
			},
		}),
		(err) => err?.code === 'LOCK_LOST'
	);
	assert.equal(commitCalled, false, '锁丢失时不得调用 commit 回调');
	assert.equal(fs.readFileSync(outFile, 'utf8'), '{"version":2}', '目标文件不得被滞后写入覆盖');
	fs.rmSync(lockPath, { force: true });

	console.log('=== [3] protocol-context.js 独立模块加载 ===');
	const projId = 'P-b6-proto';
	const projDir = path.join(tmpRoot, 'projects', projId);
	fs.mkdirSync(projDir, { recursive: true });
	const noCap = loadProtocolContext({
		root: tmpRoot,
		projectId: projId,
		hasCapability: () => false,
		declaredSource: () => 'demo.dbc',
	});
	assert.deepEqual(noCap, { protocolRequired: false, dbc: null, dbcError: '' });

	const missingDbc = loadProtocolContext({
		root: tmpRoot,
		projectId: projId,
		hasCapability: (c) => c === 'protocol',
		declaredSource: (k) => (k === 'dbc' ? 'missing.dbc' : ''),
	});
	assert.equal(missingDbc.protocolRequired, true);
	assert.equal(missingDbc.dbc, null);
	assert.ok(missingDbc.dbcError.includes('不存在'));

	fs.writeFileSync(path.join(projDir, 'valid.dbc'), 'BO_ 256 MSG_DEMO: 8 ECU\n SG_ DemoSig : 0|8@1+ (1,0) [0|255] "" Vector__XXX\n', 'utf8');
	const validDbc = loadProtocolContext({
		root: tmpRoot,
		projectId: projId,
		hasCapability: (c) => c === 'protocol',
		declaredSource: (k) => (k === 'dbc' ? 'valid.dbc' : ''),
	});
	assert.equal(validDbc.protocolRequired, true);
	assert.equal(validDbc.dbcError, '');
	assert.ok(validDbc.dbc?.signalCount >= 1 && validDbc.dbc?.messages?.size >= 1, '应正确解析 DBC 信号');

	console.log('=== [4] 语法检查 ===');
	for (const f of ['index.js', 'lock.js', 'protocol-context.js', 'artifact-commit.js']) {
		const { stdout } = await execFileAsync('node', ['--check', path.resolve(f)]);
		assert.equal(stdout, '');
	}

	console.log('ALL B6 LOCK & MODULAR EXTRACTION TESTS PASSED');
} finally {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
}
