/**
 * LLM Provider 共享并发预算、错误分类与指数退避重试控制。
 * 同一 provider 共享并发槽位，避免多模块/多批次同时触发限流风暴。
 */

const providerPools = new Map();

/**
 * 将底层调用异常分类为标准化错误类型，决定重试策略。
 * - rate_limit: 429 / 限流 / 配额超限 -> 指数退避重试
 * - timeout: 超时 / 网络中断 / SSE 断流 -> 重试
 * - empty_response: 模型返回空文本 -> 可重试一次
 * - format_error: JSON 解析或结构校验失败 -> 交由上层语义处理，不在此层盲目重试
 * - business_error: 鉴权、参数非法、权限等业务错误 -> 零重试立即抛出
 */
export function classifyProviderError(err) {
	if (!err) return 'business_error';
	const status = Number(err.status ?? err.statusCode ?? err.cause?.status ?? 0);
	const code = String(err.code || err.cause?.code || '').toUpperCase();
	const msg = String(err.message || err).toLowerCase();

	if (status === 429 || code === 'RATE_LIMIT' || /rate.?limit|too many requests|429|quota/.test(msg)) {
		return 'rate_limit';
	}
	if (
		status === 408 || status === 504 ||
		['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_BODY_TIMEOUT', 'LLM_ABORTED', 'STREAM_DROPPED'].includes(code) ||
		/timeout|timed out|socket hang up|econnreset|sse.*drop|stream.*abort|network/.test(msg)
	) {
		return 'timeout';
	}
	if (code === 'EMPTY_RESPONSE' || /empty response|空响应|返回为空/.test(msg)) {
		return 'empty_response';
	}
	if (code === 'FORMAT_ERROR' || code === 'INVALID_JSON' || err instanceof SyntaxError || /unexpected token|json/.test(msg)) {
		return 'format_error';
	}
	if (status >= 500 && status < 600) {
		return 'timeout';
	}
	return 'business_error';
}

function getPool(providerKey, maxConcurrent) {
	const key = String(providerKey || 'default');
	let pool = providerPools.get(key);
	if (!pool) {
		pool = { active: 0, limit: maxConcurrent, queue: [] };
		providerPools.set(key, pool);
	}
	if (Number.isInteger(maxConcurrent) && maxConcurrent > 0) {
		pool.limit = maxConcurrent;
	}
	return pool;
}

async function acquireSlot(pool) {
	if (pool.active < pool.limit) {
		pool.active += 1;
		return;
	}
	await new Promise((resolve) => pool.queue.push(resolve));
	pool.active += 1;
}

function releaseSlot(pool) {
	pool.active = Math.max(0, pool.active - 1);
	const next = pool.queue.shift();
	if (next) next();
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 在共享 provider 并发池与错误退避策略下执行一次模型调用。
 */
export async function runWithProviderBudget(provider, fn, options = {}) {
	const maxConcurrent = Number.isInteger(options.maxConcurrent) && options.maxConcurrent > 0 ? options.maxConcurrent : 4;
	const maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0 ? options.maxRetries : 2;
	const baseDelayMs = Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0 ? options.baseDelayMs : 300;
	const sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
	const retryableTypes = new Set(options.retryableTypes || ['rate_limit', 'timeout', 'empty_response']);

	const pool = getPool(provider, maxConcurrent);
	let attempt = 0;

	for (;;) {
		await acquireSlot(pool);
		try {
			return await fn();
		} catch (err) {
			const category = classifyProviderError(err);
			err.providerErrorCategory = category;
			if (!retryableTypes.has(category) || attempt >= maxRetries) {
				throw err;
			}
			attempt += 1;
			const waitMs = baseDelayMs * Math.pow(2, attempt - 1);
			if (waitMs > 0) await sleep(waitMs);
		} finally {
			releaseSlot(pool);
		}
	}
}
