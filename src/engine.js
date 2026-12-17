'use strict';
/**
 * Local detection engine: spawns mihomo with a generated config,
 * measures latency via the external-controller delay endpoint (2 rounds),
 * then sequentially switches a selector group to look up exit IP info
 * through each alive node. Credentials live only in a 0600 temp config
 * that is deleted when the run ends; nothing credential-shaped is logged.
 */
const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const os = require('node:os');
const path = require('node:path');
const { dump } = require('./yaml');

const DEFAULT_TEST_URL = 'http://www.gstatic.com/generate_204';
const SELECTOR = '__proxyvitals__';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function httpJson({ host = '127.0.0.1', port, path: p, method = 'GET', headers = {}, body = null, timeoutMs = 7000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** GET an http:// URL through mihomo's mixed-port as an HTTP proxy. */
function proxyGetJson(mixedPort, url, timeoutMs) {
  const u = new URL(url);
  return httpJson({
    port: mixedPort,
    path: url, // absolute-URI form for HTTP proxies
    headers: { Host: u.host, 'User-Agent': 'ProxyVitals/0.1 (local health checker)' },
    timeoutMs,
  });
}

/** GET an https:// URL through mihomo's mixed-port via CONNECT + TLS. */
function proxyGetJsonHttps(mixedPort, url, timeoutMs) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(mixedPort, '127.0.0.1');
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('request timed out')); }, timeoutMs);
    const fail = (e) => { clearTimeout(timer); socket.destroy(); reject(e); };
    socket.once('error', fail);
    socket.once('connect', () => {
      socket.write(`CONNECT ${u.hostname}:443 HTTP/1.1\r\nHost: ${u.hostname}:443\r\n\r\n`);
      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        socket.removeListener('data', onData);
        const statusLine = buf.slice(0, idx).toString('utf8').split('\r\n')[0];
        if (!/ 200 /.test(statusLine)) return fail(new Error(`CONNECT failed: ${statusLine}`));
        const secure = tls.connect({ socket, servername: u.hostname }, () => {
          secure.write(
            `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.hostname}\r\n` +
            'User-Agent: ProxyVitals/0.1 (local health checker)\r\nConnection: close\r\n\r\n');
        });
        secure.once('error', fail);
        const chunks = [];
        secure.on('data', (c) => chunks.push(c));
        secure.once('end', () => {
          clearTimeout(timer);
          const raw = Buffer.concat(chunks).toString('utf8');
          const splitAt = raw.indexOf('\r\n\r\n');
          if (splitAt === -1) return reject(new Error('malformed HTTPS response'));
          const head = raw.slice(0, splitAt);
          let body = raw.slice(splitAt + 4);
          if (/transfer-encoding:\s*chunked/i.test(head)) {
            let out = '', rest = body;
            for (;;) {
              const nl = rest.indexOf('\r\n');
              if (nl === -1) break;
              const size = parseInt(rest.slice(0, nl), 16);
              if (!size) break;
              out += rest.slice(nl + 2, nl + 2 + size);
              rest = rest.slice(nl + 2 + size + 2);
            }
            body = out;
          }
          let json = null;
          try { json = JSON.parse(body); } catch { /* non-JSON */ }
          const status = Number((head.split('\r\n')[0].match(/ (\d{3}) /) || [])[1] || 0);
          resolve({ status, json, text: body });
        });
      };
      socket.on('data', onData);
    });
  });
}

async function pool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

function sanitize(text, secret) {
  let out = String(text || '');
  if (secret) out = out.split(secret).join('•••');
  return out.slice(-2000);
}

function classifyExit(data) {
  // ip-api.com fields: hosting / proxy / mobile flags.
  // hosting=true is a positive signal. hosting=false does NOT prove
  // residential (corporate/CDN ranges also report false), so we never
  // guess "residential" from this source.
  if (data.hosting === true) return 'hosting';
  return 'unknown';
}

async function lookupExitIpApi(mixedPort, timeoutMs) {
  const url = 'http://ip-api.com/json/?fields=status,message,country,countryCode,regionName,city,isp,org,as,hosting,proxy,mobile,query';
  const res = await proxyGetJson(mixedPort, url, timeoutMs);
  if (!res.json || res.json.status !== 'success') {
    throw new Error('ip-api.com returned no data');
  }
  const d = res.json;
  const asnMatch = /^AS(\d+)/.exec(d.as || '');
  return {
    ip: d.query || null,
    country: d.country || null,
    countryCode: d.countryCode || null,
    region: d.regionName || null,
    city: d.city || null,
    isp: d.isp || d.org || null,
    asn: asnMatch ? `AS${asnMatch[1]}` : null,
    type: classifyExit(d),
    mobile: d.mobile === true,
    proxyFlag: d.proxy === true,
    source: 'ip-api.com (via this node)',
  };
}

async function lookupExitIpWho(mixedPort, timeoutMs) {
  // Fallback source: no hosting/residential signal, so type stays unknown.
  const res = await proxyGetJsonHttps(mixedPort, 'https://ipwho.is/', timeoutMs);
  if (!res.json || res.json.success !== true) throw new Error('ipwho.is returned no data');
  const d = res.json;
  const conn = d.connection || {};
  return {
    ip: d.ip || null,
    country: d.country || null,
    countryCode: d.country_code || null,
    region: d.region || null,
    city: d.city || null,
    isp: conn.isp || conn.org || null,
    asn: conn.asn ? `AS${conn.asn}` : null,
    type: 'unknown',
    mobile: false,
    proxyFlag: false,
    source: 'ipwho.is (via this node)',
  };
}

async function lookupExit(mixedPort, timeoutMs) {
  const primaryBudget = Math.max(1500, Math.floor(timeoutMs * 0.55));
  try {
    return await lookupExitIpApi(mixedPort, primaryBudget);
  } catch (primaryError) {
    try {
      return await lookupExitIpWho(mixedPort, Math.max(1500, timeoutMs - primaryBudget));
    } catch {
      throw primaryError;
    }
  }
}

/**
 * proxies: array of validated proxy objects (original fields, credentials included).
 * Returns { results: Map name -> result, meta }
 * result: { name, alive, successes, rounds, delays, medianMs, exit, exitNote }
 */
async function runHealthCheck(proxies, opts = {}) {
  const {
    mihomoBin = process.env.MIHOMO_BIN || 'mihomo',
    testUrl = DEFAULT_TEST_URL,
    timeoutMs = 5000,
    concurrency = 8,
    exitLookup = true,
    exitTimeoutMs = 8000,
    onProgress = null,
  } = opts;

  if (!Array.isArray(proxies) || proxies.length === 0) {
    throw new Error('No valid proxies to test.');
  }
  const names = proxies.map((p) => String(p.name));
  if (new Set(names).size !== names.length) throw new Error('Duplicate proxy names cannot be tested.');
  const selectorName = names.includes(SELECTOR) ? SELECTOR + '_group' : SELECTOR;

  const [mixedPort, controllerPort] = await Promise.all([freePort(), freePort()]);
  const secret = crypto.randomBytes(24).toString('hex');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyvitals-'));
  fs.chmodSync(tmpDir, 0o700);
  const configPath = path.join(tmpDir, 'config.yaml');

  const config = {
    'mixed-port': mixedPort,
    'allow-lan': false,
    'bind-address': '127.0.0.1',
    mode: 'rule',
    'log-level': 'warning',
    ipv6: false,
    'external-controller': `127.0.0.1:${controllerPort}`,
    secret,
    proxies,
    'proxy-groups': [{ name: selectorName, type: 'select', proxies: names }],
    rules: [`MATCH,${selectorName}`],
  };
  fs.writeFileSync(configPath, dump(config), { mode: 0o600 });

  const auth = { Authorization: `Bearer ${secret}` };
  let child = null;
  let childLog = '';
  const started = Date.now();

  const cleanup = async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((r) => child.once('exit', r)),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
  };

  try {
    // Pre-flight: let mihomo validate the generated config first.
    await new Promise((resolve, reject) => {
      execFile(mihomoBin, ['-t', '-d', tmpDir, '-f', configPath], { timeout: 15000 }, (err, stdout, stderr) => {
        if (err) {
          if (err.code === 'ENOENT') {
            reject(new Error(`mihomo binary not found ("${mihomoBin}"). Install mihomo or set MIHOMO_BIN.`));
          } else {
            reject(new Error('mihomo rejected the generated config. First error lines:\n' +
              sanitize((stderr || stdout || err.message).split('\n').filter(Boolean).slice(0, 6).join('\n'), secret)));
          }
        } else resolve();
      });
    });

    child = spawn(mihomoBin, ['-d', tmpDir, '-f', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { childLog = (childLog + d).slice(-4000); });
    child.stderr.on('data', (d) => { childLog = (childLog + d).slice(-4000); });
    let spawnError = null;
    child.on('error', (e) => { spawnError = e; });

    // Wait for controller readiness (poll /version, no fixed sleep).
    let version = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(`Failed to start mihomo: ${spawnError.message}`);
      if (child.exitCode !== null) {
        throw new Error('mihomo exited during startup:\n' +
          sanitize(childLog.split('\n').filter(Boolean).slice(-6).join('\n'), secret));
      }
      try {
        const r = await httpJson({ port: controllerPort, path: '/version', headers: auth, timeoutMs: 1000 });
        if (r.status === 200 && r.json) { version = r.json.version || null; break; }
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 120));
    }
    if (!version) throw new Error('mihomo controller did not become ready within 10s.');

    // Latency: 2 rounds, concurrency-capped, dead only if both fail.
    const delays = new Map(names.map((n) => [n, []]));
    for (let round = 1; round <= 2; round++) {
      await pool(names, concurrency, async (name) => {
        const p = `/proxies/${encodeURIComponent(name)}/delay?url=${encodeURIComponent(testUrl)}&timeout=${timeoutMs}`;
        try {
          const r = await httpJson({ port: controllerPort, path: p, headers: auth, timeoutMs: timeoutMs + 3000 });
          if (r.status === 200 && r.json && typeof r.json.delay === 'number') {
            delays.get(name).push(r.json.delay);
          }
        } catch { /* failed round */ }
        if (onProgress) onProgress({ phase: 'latency', round, name });
      });
    }

    const results = new Map();
    for (const name of names) {
      const ds = delays.get(name);
      results.set(name, {
        name,
        alive: ds.length > 0,
        successes: ds.length,
        rounds: 2,
        delays: ds,
        medianMs: median(ds),
        exit: null,
        exitNote: null,
      });
    }

    // Exit quality: sequential selector switching (never parallel with delay tests).
    if (exitLookup) {
      for (const name of names) {
        const result = results.get(name);
        if (!result.alive) continue;
        try {
          const sw = await httpJson({
            port: controllerPort,
            path: `/proxies/${encodeURIComponent(selectorName)}`,
            method: 'PUT',
            headers: { ...auth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name }),
            timeoutMs: 3000,
          });
          if (sw.status !== 204 && sw.status !== 200) throw new Error(`selector switch returned ${sw.status}`);
          result.exit = await lookupExit(mixedPort, exitTimeoutMs);
        } catch (e) {
          result.exit = null;
          result.exitNote = `Exit lookup failed (${e.message}); exit quality unknown, not guessed.`;
        }
        if (onProgress) onProgress({ phase: 'exit', name });
      }
    } else {
      for (const result of results.values()) {
        if (result.alive) result.exitNote = 'Exit lookup disabled for this run; exit quality unknown.';
      }
    }

    return {
      results,
      meta: {
        mihomoVersion: version,
        testUrl,
        timeoutMs,
        durationMs: Date.now() - started,
        exitLookup,
      },
    };
  } finally {
    await cleanup();
  }
}

module.exports = { runHealthCheck, DEFAULT_TEST_URL, _internals: { median, classifyExit } };
