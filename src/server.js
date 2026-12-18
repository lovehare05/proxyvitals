'use strict';
/**
 * ProxyVitals local server. Zero dependencies (node:http only).
 * Binds 127.0.0.1 by default. Imported configs live only in memory;
 * credentials are never logged and never returned by the API
 * (the cleaned-YAML export is the user's own file, downloaded locally).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parseConfig, YamlError } = require('./yaml');
const { validateProxies, scoreNode, buildCleanedYaml } = require('./core');
const { runHealthCheck, DEFAULT_TEST_URL } = require('./engine');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 2 * 1024 * 1024;
const SESSION_TTL_MS = 30 * 60 * 1000;

const sessions = new Map(); // id -> { doc, report, results, meta, createdAt }
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.createdAt > SESSION_TTL_MS) sessions.delete(id);
}, 60 * 1000).unref();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('Request body too large (max 2 MB).')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const text = await readBody(req);
  try { return JSON.parse(text || '{}'); } catch { throw new Error('Invalid JSON body.'); }
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(filePath).pipe(res);
}

async function handleImport(req, res) {
  const { yaml } = await readJson(req);
  if (typeof yaml !== 'string' || yaml.trim() === '') {
    return sendJson(res, 400, { error: 'Paste or upload a Clash/mihomo YAML config first.' });
  }
  let doc;
  try {
    doc = parseConfig(yaml);
  } catch (e) {
    if (e instanceof YamlError) return sendJson(res, 400, { error: `YAML parse error: ${e.message}` });
    throw e;
  }
  const report = validateProxies(doc.proxies);
  const sessionId = crypto.randomBytes(16).toString('hex');
  sessions.set(sessionId, { doc, report, results: null, meta: null, createdAt: Date.now() });
  sendJson(res, 200, {
    sessionId,
    report,
    ignoredSections: doc.ignoredSections,
    hasProxyGroups: Array.isArray(doc.proxyGroups) && doc.proxyGroups.length > 0,
  });
}

async function handleTest(req, res) {
  const { sessionId, exitLookup = true, testUrl } = await readJson(req);
  const session = sessions.get(sessionId);
  if (!session) return sendJson(res, 404, { error: 'Session expired or not found — import the config again.' });
  if (session.report.fatal) return sendJson(res, 400, { error: session.report.fatal });

  const validIndexes = new Set(session.report.nodes.filter((n) => n.status !== 'error').map((n) => n.index));
  const toTest = session.doc.proxies.filter((_, i) => validIndexes.has(i));
  if (toTest.length === 0) return sendJson(res, 400, { error: 'No valid nodes to test. Fix the import errors first.' });
  if (testUrl && !/^https?:\/\//.test(testUrl)) return sendJson(res, 400, { error: 'Test URL must start with http:// or https://.' });

  let outcome;
  try {
    outcome = await runHealthCheck(toTest, {
      exitLookup: exitLookup !== false,
      testUrl: testUrl || DEFAULT_TEST_URL,
    });
  } catch (e) {
    return sendJson(res, 500, { error: e.message });
  }
  session.results = outcome.results;
  session.meta = { ...outcome.meta, checkedAt: new Date().toISOString() };

  const byName = new Map(toTest.map((p) => [String(p.name), p]));
  const nodes = session.report.nodes.map((n) => {
    const r = outcome.results.get(n.name);
    if (!r) return { ...n, tested: false, score: null, breakdown: null };
    const { total, breakdown } = scoreNode(byName.get(n.name) || {}, r);
    return {
      ...n,
      tested: true,
      alive: r.alive,
      successes: r.successes,
      rounds: r.rounds,
      delays: r.delays,
      medianMs: r.medianMs,
      exit: r.exit,
      exitNote: r.exitNote,
      score: total,
      breakdown,
    };
  });
  const aliveNodes = nodes.filter((n) => n.tested && n.alive);
  sendJson(res, 200, {
    meta: session.meta,
    nodes,
    summary: {
      total: nodes.length,
      tested: nodes.filter((n) => n.tested).length,
      alive: aliveNodes.length,
      dead: nodes.filter((n) => n.tested && !n.alive).length,
      hosting: aliveNodes.filter((n) => n.exit && n.exit.type === 'hosting').length,
      residential: aliveNodes.filter((n) => n.exit && n.exit.type === 'residential').length,
      unknownExit: aliveNodes.filter((n) => !n.exit || n.exit.type === 'unknown').length,
      avgLatencyMs: aliveNodes.length
        ? Math.round(aliveNodes.reduce((a, n) => a + (n.medianMs || 0), 0) / aliveNodes.length)
        : null,
    },
  });
}

function handleExport(req, res, url) {
  const session = sessions.get(url.searchParams.get('sessionId') || '');
  if (!session) return sendJson(res, 404, { error: 'Session expired or not found — import the config again.' });
  const mode = url.searchParams.get('mode') === 'proxies' ? 'proxies' : 'full';

  // Remove: dead nodes + entries that failed validation.
  const remove = new Set();
  for (const n of session.report.nodes) if (n.status === 'error') remove.add(n.name);
  if (session.results) {
    for (const r of session.results.values()) if (!r.alive) remove.add(r.name);
  } else if (mode === 'full') {
    return sendJson(res, 400, { error: 'Run the health check first, or export the proxies-only list of valid entries.' });
  }
  const yaml = buildCleanedYaml(session.doc, remove, mode);
  const filename = mode === 'proxies' ? 'proxyvitals-proxies.yaml' : 'proxyvitals-cleaned.yaml';
  res.writeHead(200, {
    'Content-Type': 'text/yaml; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
  });
  res.end(yaml);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, app: 'proxyvitals', version: '0.1.0' });
    }
    if (req.method === 'POST' && url.pathname === '/api/import') return await handleImport(req, res);
    if (req.method === 'POST' && url.pathname === '/api/test') return await handleTest(req, res);
    if (req.method === 'GET' && url.pathname === '/api/export') return handleExport(req, res, url);
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(req, res, url.pathname);
    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    // Never log request bodies or config contents.
    console.error(`[proxyvitals] ${req.method} ${url.pathname} failed: ${e.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal error. Check the server console.' });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`ProxyVitals running at http://${HOST}:${PORT} (local only by default)`);
    console.log('Imported configs stay in memory; credentials are never logged.');
  });
}

module.exports = { server };
