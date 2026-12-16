import { verifyLockOwner } from './lock.js';

/**
 * 带锁所有权校验的安全工件提交器（从 index.js 抽取的独立模块）。
 * 1) 提交前先验证当前仍持有 lockOwnerId；
 * 2) 向 commit 回调注入原子发布阶段可复用的 lockCheck，配合 artifacts.save 临界区二次校验与版本号校验，
 *    彻底消除锁校验后、写入前暂停导致旧数据覆写新版磁盘数据的竞态。
 */
export async function commitWithLockGuard({ dataRoot, lockKey, ownerId, commit }) {
	const lockCheck = ownerId ? () => verifyLockOwner(dataRoot, lockKey, ownerId) : null;
	if (lockCheck) await lockCheck();
	return await commit(lockCheck);
}
