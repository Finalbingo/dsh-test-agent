/**
 * One writer per project. Two sessions editing the same artefacts would silently
 * overwrite each other; a lock file makes the second caller wait instead.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const WAIT_MS = 150;
const TIMEOUT_MS = 15000;
const STALE_MS = 10 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function lockFile(dataRoot, projectId) {
	return path.join(dataRoot, 'locks', `${projectId}.lock`);
}

/** 校验当前进程是否仍持有指定锁的 ownerId；锁已丢失或被接管时抛出 LOCK_LOST。 */
export async function verifyLockOwner(dataRoot, projectId, ownerId) {
	if (!ownerId) return true;
	const file = lockFile(dataRoot, projectId);
	try {
		const raw = await fs.readFile(file, 'utf8');
		const info = JSON.parse(raw);
		if (info?.ownerId !== ownerId) {
			const err = new Error('写入锁所有权已丢失（锁已被其他操作接管），已中止提交');
			err.code = 'LOCK_LOST';
			throw err;
		}
		return true;
	} catch (err) {
		if (err?.code === 'LOCK_LOST') throw err;
		const lost = new Error('写入锁文件已不存在，已中止提交');
		lost.code = 'LOCK_LOST';
		throw lost;
	}
}

export async function acquire(dataRoot, projectId, options = {}) {
	const file = lockFile(dataRoot, projectId);
	const staleMs = Number.isFinite(options.staleMs) && options.staleMs > 0 ? options.staleMs : STALE_MS;
	const heartbeatMs = Number.isFinite(options.heartbeatMs) && options.heartbeatMs > 0 ? options.heartbeatMs : 30000;
	await fs.mkdir(path.dirname(file), { recursive: true });
	const started = Date.now();
	const ownerId = crypto.randomUUID();
	for (;;) {
		try {
			await fs.writeFile(file, JSON.stringify({ pid: process.pid, ownerId, at: Date.now() }), { flag: 'wx' });
			let timer = null;
			if (heartbeatMs > 0 && options.disableHeartbeat !== true) {
				timer = setInterval(async () => {
					try {
						const raw = await fs.readFile(file, 'utf8');
						const info = JSON.parse(raw);
						if (info?.ownerId !== ownerId) {
							clearInterval(timer);
							return;
						}
						const now = new Date();
						await fs.utimes(file, now, now).catch(() => {});
					} catch {
						// 锁已不存在时静默停止续期
					}
				}, heartbeatMs);
				if (typeof timer.unref === 'function') timer.unref();
			}
			const release = async () => {
				if (timer) clearInterval(timer);
				try {
					const raw = await fs.readFile(file, 'utf8');
					const info = JSON.parse(raw);
					if (info?.ownerId && info.ownerId !== ownerId) return;
					await fs.unlink(file).catch(() => {});
				} catch {
					// 锁已不存在时安全忽略
				}
			};
			release.ownerId = ownerId;
			return release;
		} catch (error) {
			if (error.code !== 'EEXIST') throw error;
			const stat = await fs.stat(file).catch(() => null);
			let ownerExited = false;
			if (stat) {
				try {
					const { pid } = JSON.parse(await fs.readFile(file, 'utf8'));
					if (Number.isInteger(pid) && pid > 0) process.kill(pid, 0);
				} catch (readError) {
					ownerExited = readError.code === 'ESRCH';
				}
			}
			if (stat && (ownerExited || Date.now() - stat.mtimeMs > staleMs)) {
				const latest = await fs.stat(file).catch(() => null);
				if (latest?.ino !== stat.ino || latest?.mtimeMs !== stat.mtimeMs) continue;
				await fs.unlink(file).catch(() => {});
				continue;
			}
			if (Date.now() - started > TIMEOUT_MS) {
				throw new Error('该项目正在被另一个操作写入，请稍后再试');
			}
			await sleep(WAIT_MS);
		}
	}
}

export async function withLock(dataRoot, projectId, work) {
	const release = await acquire(dataRoot, projectId);
	try {
		return await work();
	} finally {
		await release();
	}
}
