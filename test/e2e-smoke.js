'use strict';
/**
 * End-to-end smoke test with a real mihomo binary and fake nodes only:
 * a DIRECT node (alive) and an HTTP proxy at 127.0.0.1:9 (dead).
 * Usage: MIHOMO_BIN=/path/to/mihomo node test/e2e-smoke.js
 * Exits non-zero on any failure. Skips (exit 0 with message) if no binary.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.PORT = '0'; // server module reads env at load; we listen manually below
const { server } = require('../src/server');

const SAMPLE = `proxies:
  - name: Local-Direct
    type: direct
  - name: Dead-Node
    type: http
    server: 127.0.0.1
    port: 9
proxy-groups:
  - name: PROXY
    type: select
    proxies: [Local-Direct, Dead-Node]
rules:
  - MATCH,PROXY
`;

function findMihomo() {
  const candidates = [
    process.env.MIHOMO_BIN,
    path.join(__dirname, '..', 'bin', 'mihomo'),
    'mihomo',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      execFileSync(c, ['-v'], { stdio: 'pipe', timeout: 5000 });
      return c;
    } catch { /* try next */ }
  }
  return null;
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  console.log('  ok -', msg);
}

async function main() {
  const bin = findMihomo();
  if (!bin) {
    console.log('SKIP: no mihomo binary found (set MIHOMO_BIN). Unit tests still cover parser/scoring/export.');
    return;
  }
  process.env.MIHOMO_BIN = bin;
  console.log('Using mihomo:', bin);

  const tmpBefore = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('proxyvitals-'));

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await (await fetch(base + '/api/health')).json();
    assert(health.ok === true, 'GET /api/health');

    const home = await (await fetch(base + '/')).text();
    assert(home.includes('ProxyVitals'), 'GET / serves UI');

    const imp = await (await fetch(base + '/api/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ yaml: SAMPLE }),
    })).json();
    assert(imp.sessionId, 'import returns sessionId');
    assert(imp.report.summary.total === 2, 'import parsed 2 nodes');
    assert(imp.report.summary.valid === 2, 'both sample nodes valid');

    console.log('Running health check (dead node: 2 rounds x up to 5s)...');
    const t0 = Date.now();
    const test = await (await fetch(base + '/api/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: imp.sessionId, exitLookup: true }),
    })).json();
    console.log(`  health check took ${((Date.now() - t0) / 1000).toFixed(1)}s, meta:`, JSON.stringify(test.meta));
    assert(!test.error, 'test run has no error' + (test.error ? ': ' + test.error : ''));

    const direct = test.nodes.find((n) => n.name === 'Local-Direct');
    const dead = test.nodes.find((n) => n.name === 'Dead-Node');
    assert(direct.alive === true, `DIRECT node alive (${direct.successes}/${direct.rounds}, median ${direct.medianMs} ms)`);
    assert(dead.alive === false && dead.successes === 0, 'dead node marked Dead after both rounds');
    assert(dead.score === 0, 'dead node score 0');
    assert(direct.score > 0 && direct.breakdown.length === 4, `alive node scored ${direct.score} with 4-part breakdown`);
    if (direct.exit) {
      console.log(`  exit via DIRECT: ${direct.exit.ip} ${direct.exit.city}, ${direct.exit.country} ` +
        `${direct.exit.asn} ${direct.exit.isp} type=${direct.exit.type}`);
      assert(direct.exit.ip, 'exit IP recorded');
    } else {
      console.log('  exit lookup returned unknown:', direct.exitNote);
    }
    assert(test.summary.alive === 1 && test.summary.dead === 1, 'summary 1 alive / 1 dead');

    const exported = await (await fetch(`${base}/api/export?sessionId=${imp.sessionId}&mode=full`)).text();
    assert(exported.includes('Local-Direct'), 'cleaned export keeps alive node');
    assert(!exported.includes('Dead-Node'), 'cleaned export removes dead node and group reference');
    assert(exported.includes('MATCH,PROXY'), 'cleaned export preserves rules section');

    // Exported config must load in mihomo.
    const tmpFile = path.join(os.tmpdir(), `proxyvitals-export-check-${process.pid}.yaml`);
    fs.writeFileSync(tmpFile, exported, { mode: 0o600 });
    try {
      execFileSync(bin, ['-t', '-d', os.tmpdir(), '-f', tmpFile], { stdio: 'pipe', timeout: 15000 });
      assert(true, 'exported config passes `mihomo -t`');
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }

    const tmpAfter = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('proxyvitals-'));
    assert(tmpAfter.length <= tmpBefore.length, 'temp config dirs cleaned up after run');

    console.log('\nE2E SMOKE TEST PASSED');
  } finally {
    server.close();
  }
}

main().catch((e) => {
  console.error('\nE2E SMOKE TEST FAILED:', e.message);
  process.exit(1);
});
