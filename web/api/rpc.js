export function toArray(val) {
	if (Array.isArray(val)) return val;
	return val == null || val === '' ? [] : [val];
}

export function toTextLines(val) {
	if (Array.isArray(val)) {
		return val
			.map((x) => (typeof x === 'string' ? x : (x?.text || x?.action || x?.expected || x?.description || String(x ?? ''))).trim())
			.filter(Boolean);
	}
	if (typeof val === 'string') {
		return val.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
	}
	return [];
}

export function normalizeApiError(err, status = 0) {
	const msg = err instanceof Error ? err.message : String(err || '请求失败');
	return {
		message: msg,
		status,
		isLockConflict: /另一个操作写入|请稍后再试/.test(msg),
		isFrozenError: /已冻结|只读|frozen|readonly/i.test(msg),
		retryable: status >= 500 || /另一个操作写入|network|fetch/i.test(msg)
	};
}

export async function apiCall(action, payload = {}, opts = {}) {
	const res = await fetch('/cts/api', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action, ...payload }),
		signal: opts.signal
	});
	let data = {};
	try {
		data = await res.json();
	} catch {
		data = {};
	}
	if (!res.ok || data.ok === false) {
		const normalized = normalizeApiError(data.error || `请求失败 (${res.status})`, res.status);
		const error = new Error(normalized.message);
		Object.assign(error, normalized);
		throw error;
	}
	return data.state !== undefined ? data.state : data;
}

export async function uploadFile(file, fields = {}) {
	const headers = {
		'x-filename': encodeURIComponent(file.name),
		'x-scope': String(fields.scope || 'pool')
	};
	if (fields.project) headers['x-project'] = String(fields.project);
	if (fields.module) headers['x-module'] = String(fields.module);
	if (fields.dir) headers['x-dir'] = String(fields.dir);
	const res = await fetch('/cts/api/upload', { method: 'POST', headers, body: file });
	let data = {};
	try {
		data = await res.json();
	} catch {
		data = {};
	}
	if (!res.ok || data.ok === false) {
		throw new Error(data.error || `上传失败 (${res.status})`);
	}
	return data.state !== undefined ? data.state : data;
}

export function fileUrl(params = {}) {
	const qs = new URLSearchParams();
	const next = { ...params };
	if (next.project === '__pool__') {
		delete next.project;
		const rel = String(next.path || '').replace(/^\/+/, '');
		next.path = rel.startsWith('__pool__/') ? rel : `__pool__/${rel}`;
	}
	for (const [k, v] of Object.entries(next)) {
		if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
	}
	return `/cts/file?${qs.toString()}`;
}

export async function waitDesignPreview(params = {}, onProgress) {
	while (true) {
		const job = await apiCall('design.previewStatus', params);
		if (!job) return null;
		onProgress?.(job);
		if (!job.running) {
			if (job.phase === 'error' || job.error) throw new Error(job.error || 'Pixso 导入失败');
			return job;
		}
		await new Promise((r) => setTimeout(r, 1000));
	}
}

export function downloadUrl(params = {}) {
	const qs = new URLSearchParams();
	for (const [k, v] of Object.entries(params)) {
		if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
	}
	return `/cts/api/download?${qs.toString()}`;
}
