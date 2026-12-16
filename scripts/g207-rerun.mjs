import fs from 'node:fs';
const BASE = 'http://127.0.0.1:3721';
const PROJECT = 'P-9138bb306b';
const ART_ROOT = `/Users/Admin/Documents/CTS-testagent/artifacts/${PROJECT}`;
const MODULES = [
  { id: 'M-main', name: '系统设置' },
  { id: 'M-d27fba', name: '蓝牙电话' },
  { id: 'M-0373cb', name: '车载音乐' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(action, payload) {
  const res = await fetch(`${BASE}/cts/api`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, project: PROJECT, ...payload }),
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(`${action} failed: ${data.error || res.status}`);
  }
  return data.state ?? data;
}

async function generateSse(moduleId, kind, extra = {}) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(`${BASE}/cts/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project: PROJECT,
        module: moduleId,
        kind,
        concurrency: 8,
        ...extra,
      }),
    });
    if (!res.ok) throw new Error(`${kind} HTTP ${res.status}`);
    const text = await res.text();
    const events = [];
    for (const block of text.split(/\n\n+/)) {
      const evMatch = /^event:\s*(.+)$/m.exec(block);
      const dataMatch = /^data:\s*(.+)$/m.exec(block);
      if (evMatch && dataMatch) {
        let parsed = dataMatch[1];
        try { parsed = JSON.parse(dataMatch[1]); } catch {}
        events.push({ event: evMatch[1].trim(), data: parsed });
      }
    }
    const errEv = events.find((e) => e.event === 'error');
    if (errEv) {
      const msg = JSON.stringify(errEv.data);
      if (/429|rate_limit|gateway_queue_full/i.test(msg) && attempt < 4) {
        console.log(`[${moduleId}] ${kind} hit 429, retrying in ${attempt * 5}s (attempt ${attempt}/4)...`);
        await sleep(attempt * 5000);
        continue;
      }
      throw new Error(`${kind} error: ${msg}`);
    }
    const endEv = [...events].reverse().find((e) => e.event === 'run.end');
    return { end: endEv?.data || {} };
  }
}

async function runModule(mod) {
  const tag = `[${mod.name}/${mod.id}]`;
  const t0 = Date.now();
  const log = (msg) => console.log(`${tag} (+${((Date.now() - t0) / 1000).toFixed(1)}s) ${msg}`);

  const contractsDoc = JSON.parse(fs.readFileSync(`${ART_ROOT}/${mod.id}/contracts.json`, 'utf8'));
  const approvedContracts = (contractsDoc.items || []).filter((c) => c.status === 'approved');
  const scope = [...new Set(approvedContracts.map((c) => c.feature_id))];
  const outView = await api('outline.view', { module: mod.id });
  const modelDigest = outView.model_digest;
  log(`contracts=${contractsDoc.items?.length} (approved=${approvedContracts.length}), scope=${scope.length}, outVer=${outView.version}`);

  log('1/4 outline.save + outline.approve...');
  const savedOut = await api('outline.save', {
    module: mod.id,
    version: outView.version,
    model_digest: modelDigest,
    scope,
    budget: 1000,
  });
  await api('outline.approve', {
    module: mod.id,
    version: savedOut.version,
    model_digest: modelDigest,
    reviewer: 'AI-Auto',
  });
  log(`outline approved: version=${savedOut.version}`);

  log('2/4 points (replace: true, draft: false)...');
  const ptsRes = await generateSse(mod.id, 'points', { replace: true, draft: false });
  log(`points done: count=${ptsRes.end.count}`);

  log('3/4 approve all points...');
  const appPts = await api('artifact.approveBatch', { module: mod.id, kind: 'points', scope: 'all_pending' });
  log(`points approved: count=${appPts.approved?.length || 0}`);

  log('4/4 cases (replace: true)...');
  const caseRes = await generateSse(mod.id, 'cases', { replace: true, draft: false });
  log(`cases done: count=${caseRes.end.count}, dropped=${caseRes.end.dropped || 0}, missing=${caseRes.end.missing || 0}`);
  return { module: mod.id, name: mod.name, points: ptsRes.end.count, cases: caseRes.end.count };
}

Promise.all(MODULES.map(runModule))
  .then((results) => {
    console.log('\n=== ALL 3 MODULES COMPLETE ===');
    console.log(JSON.stringify(results, null, 2));
  })
  .catch((err) => {
    console.error('RERUN FAILED:', err);
    process.exit(1);
  });
