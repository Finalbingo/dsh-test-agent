export async function streamSse(url, payload, onEvent, signal) {
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(payload),
		signal
	});
	if (!response.ok || !response.body) {
		let msg = `请求失败 (${response.status})`;
		try {
			const json = await response.json();
			if (json?.error) msg = json.error;
		} catch {
			// ignore
		}
		throw new Error(msg);
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let idx = buffer.indexOf('\n\n');
		while (idx !== -1) {
			const block = buffer.slice(0, idx);
			buffer = buffer.slice(idx + 2);
			let event = 'message';
			let data = '';
			for (const line of block.split('\n')) {
				if (line.startsWith('event:')) event = line.slice(6).trim();
				else if (line.startsWith('data:')) data += line.slice(5).trim();
			}
			if (data !== '') {
				let parsed;
				let valid = false;
				try {
					parsed = JSON.parse(data);
					valid = true;
				} catch {
					// 仅忽略畸形 JSON 帧，绝不吞掉业务事件抛出的异常
				}
				if (valid) onEvent(event, parsed);
			}
			idx = buffer.indexOf('\n\n');
		}
	}
}
