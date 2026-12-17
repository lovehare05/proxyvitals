'use strict';
const { dump } = require('./yaml');

const KNOWN_TYPES = new Set([
  'ss', 'ssr', 'vmess', 'vless', 'trojan', 'hysteria', 'hysteria2', 'tuic',
  'wireguard', 'http', 'socks5', 'snell', 'anytls', 'ssh', 'mieru', 'masque',
  'direct', 'reject', 'dns', 'relay',
]);
const NO_SERVER_TYPES = new Set(['direct', 'reject', 'dns']);
const CREDENTIAL_FIELDS = ['uuid', 'password', 'psk', 'token', 'private-key', 'username', 'auth-str', 'obfs-password'];
const CREDENTIAL_REQUIRED = {
  vless: ['uuid'], vmess: ['uuid'], trojan: ['password'],
  hysteria: ['auth-str'], hysteria2: ['password'], tuic: ['uuid', 'password'],
  ss: ['password', 'cipher'], ssr: ['password', 'cipher'], snell: ['psk'],
  anytls: ['password'],
};

function hasCredential(node) {
  return CREDENTIAL_FIELDS.some((f) => node[f] !== undefined && node[f] !== null && node[f] !== '');
}

function isPlaintext(node) {
  const t = String(node.type || '').toLowerCase();
  if ((t === 'http' || t === 'socks5') && node.tls !== true) return true;
  if (t === 'vmess' && node.tls !== true) return true;
  if (t === 'vless' && node.tls !== true && !node['reality-opts']) return true;
  return false;
}

function maskServer(server) {
  if (!server) return '';
  const s = String(server);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    const p = s.split('.');
    return `${p[0]}.${p[1]}.•••.•••`;
  }
  if (s.includes(':')) return s.split(':')[0] + ':•••'; // ipv6-ish
  const parts = s.split('.');
  if (parts.length >= 3) return '•••.' + parts.slice(-2).join('.');
  if (s.length <= 4) return '•••';
  return s.slice(0, 2) + '•••' + s.slice(-2);
}

/**
 * Validate parsed proxies. Returns report safe to send to the browser:
 * no credential values, server masked + raw server (address only, local UI toggle).
 */
function validateProxies(proxies) {
  const errors = [];
  const nodes = [];
  if (!Array.isArray(proxies)) {
    return {
      ok: false,
      fatal: proxies === null || proxies === undefined
        ? 'No top-level "proxies:" section found.'
        : '"proxies:" is not a list.',
      nodes, summary: { total: 0, valid: 0, warnings: 0, errors: 0, duplicates: 0, protocols: {} },
    };
  }
  if (proxies.length === 0) {
    return {
      ok: false, fatal: '"proxies:" list is empty.', nodes,
      summary: { total: 0, valid: 0, warnings: 0, errors: 0, duplicates: 0, protocols: {} },
    };
  }

  const nameCounts = new Map();
  for (const p of proxies) {
    if (p && typeof p === 'object' && p.name) {
      nameCounts.set(String(p.name), (nameCounts.get(String(p.name)) || 0) + 1);
    }
  }
  const duplicates = [...nameCounts.entries()].filter(([, c]) => c > 1).map(([n]) => n);
  const protocols = {};

  proxies.forEach((p, idx) => {
    const nodeErrors = [];
    const nodeWarnings = [];
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      nodes.push({
        index: idx, name: `(entry ${idx + 1})`, type: '', server: '', serverMasked: '',
        port: null, credential: 'missing', status: 'error',
        errors: ['Entry is not a mapping (expected name/type/server/port).'], warnings: [],
      });
      return;
    }
    const name = p.name !== undefined && p.name !== null ? String(p.name) : '';
    const type = p.type !== undefined && p.type !== null ? String(p.type).toLowerCase() : '';
    if (!name) nodeErrors.push('Missing "name".');
    if (name && nameCounts.get(name) > 1) nodeErrors.push(`Duplicate name "${name}" (${nameCounts.get(name)} entries).`);
    if (!type) nodeErrors.push('Missing "type".');
    else if (!KNOWN_TYPES.has(type)) nodeWarnings.push(`Unknown proxy type "${type}" — mihomo may reject it.`);
    if (type) protocols[type] = (protocols[type] || 0) + 1;

    let port = null;
    if (!NO_SERVER_TYPES.has(type)) {
      if (!p.server) nodeErrors.push('Missing "server".');
      if (p.port === undefined || p.port === null || p.port === '') nodeErrors.push('Missing "port".');
      else {
        port = Number(p.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          nodeErrors.push(`Invalid port "${p.port}" (must be 1–65535).`);
          port = null;
        }
      }
    } else if (p.port !== undefined) {
      port = Number(p.port) || null;
    }

    const required = CREDENTIAL_REQUIRED[type] || [];
    for (const f of required) {
      if (p[f] === undefined || p[f] === null || p[f] === '') {
        nodeWarnings.push(`Missing "${f}" — this protocol normally needs it.`);
      }
    }
    if (p['skip-cert-verify'] === true) {
      nodeWarnings.push('skip-cert-verify is on: TLS certificate is not verified.');
    }
    if (isPlaintext(p)) {
      nodeWarnings.push('No TLS: traffic to this node is not encrypted by the proxy protocol.');
    }

    nodes.push({
      index: idx,
      name: name || `(entry ${idx + 1})`,
      type,
      server: p.server ? String(p.server) : '',
      serverMasked: maskServer(p.server),
      port,
      credential: hasCredential(p) ? 'present' : 'missing',
      status: nodeErrors.length ? 'error' : nodeWarnings.length ? 'warning' : 'ok',
      errors: nodeErrors,
      warnings: nodeWarnings,
    });
    errors.push(...nodeErrors);
  });

  const summary = {
    total: nodes.length,
    valid: nodes.filter((n) => n.status !== 'error').length,
    warnings: nodes.filter((n) => n.warnings.length > 0).length,
    errors: nodes.filter((n) => n.status === 'error').length,
    duplicates: duplicates.length,
    protocols,
  };
  return { ok: summary.errors === 0, fatal: null, nodes, duplicates, summary };
}

/* ---------- health score (transparent formula) ---------- */

const COUNTRY_CODES = new Set(('US JP KR HK TW SG DE FR GB NL CA AU CH SE NO FI DK ES IT PL CZ AT BE IE PT GR TR RU UA IN ID MY TH VN PH NZ BR MX AR CL ZA AE IL EG NG KE').split(' '));

function nameCountryCode(name) {
  const tokens = String(name || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean);
  for (const t of tokens) if (COUNTRY_CODES.has(t)) return t;
  return null;
}

/**
 * result: { alive, successes, rounds, medianMs, exit: {type, countryCode,...}|null, exitNote }
 * Returns { total, breakdown: [{label, points, max, reason}] }
 */
function scoreNode(node, result) {
  if (!result || !result.alive) {
    return {
      total: 0,
      breakdown: [{
        label: 'Dead', points: 0, max: 100,
        reason: `Both latency test rounds failed — node marked Dead, score 0.`,
      }],
    };
  }
  const breakdown = [];

  const stability = Math.round((result.successes / result.rounds) * 35 * 10) / 10;
  breakdown.push({
    label: 'Stability', points: stability, max: 35,
    reason: `${result.successes}/${result.rounds} latency rounds succeeded.`,
  });

  const ms = result.medianMs;
  let latencyPts;
  if (ms === null || ms === undefined) latencyPts = 0;
  else if (ms <= 200) latencyPts = 25;
  else if (ms >= 1000) latencyPts = 0;
  else latencyPts = Math.round(25 * (1000 - ms) / 800 * 10) / 10;
  breakdown.push({
    label: 'Latency', points: latencyPts, max: 25,
    reason: ms === null || ms === undefined
      ? 'No successful latency measurement.'
      : `Median latency ${ms} ms (≤200 ms = full marks, 1000 ms = 0).`,
  });

  const exit = result.exit || null;
  let exitPts, exitReason;
  if (!exit) {
    exitPts = 12.5;
    exitReason = result.exitNote || 'Exit quality unknown (lookup did not return data) — half marks, not guessed.';
  } else if (exit.type === 'residential') {
    exitPts = 25;
    exitReason = `Residential exit (${exit.isp || 'ISP unknown'}).`;
  } else if (exit.type === 'hosting') {
    exitPts = 5;
    exitReason = `Hosting/datacenter exit (${exit.isp || 'ISP unknown'}).`;
  } else {
    exitPts = 12.5;
    exitReason = `Exit type unknown (${exit.isp || 'ISP unknown'}); source did not confirm residential — half marks, not guessed.`;
  }
  if (exit && exit.countryCode) {
    const named = nameCountryCode(node.name);
    if (named && named !== exit.countryCode) {
      const deducted = Math.min(5, exitPts);
      exitPts -= deducted;
      exitReason += ` Exit country ${exit.countryCode} does not match node name (${named}): −${deducted}.`;
    }
  }
  breakdown.push({ label: 'Exit quality', points: exitPts, max: 25, reason: exitReason });

  let safety = 15;
  const safetyReasons = [];
  if (node['skip-cert-verify'] === true) {
    safety -= 7;
    safetyReasons.push('skip-cert-verify on (−7): certificate not verified');
  }
  if (isPlaintext(node)) {
    safety -= 8;
    safetyReasons.push('no TLS (−8): proxy traffic not encrypted');
  }
  safety = Math.max(0, safety);
  breakdown.push({
    label: 'Config safety', points: safety, max: 15,
    reason: safetyReasons.length ? safetyReasons.join('; ') + '.' : 'Encrypted transport, certificate verification on.',
  });

  const total = Math.round(breakdown.reduce((a, b) => a + b.points, 0));
  return { total: Math.max(0, Math.min(100, total)), breakdown };
}

/* ---------- cleaned export ---------- */

/**
 * doc: parseConfig result. deadNames: Set of names to remove.
 * mode: 'full' | 'proxies'
 * Returns YAML string. Full mode preserves other sections verbatim and
 * removes dead references from proxy-groups.
 */
function buildCleanedYaml(doc, deadNames, mode) {
  const kept = (Array.isArray(doc.proxies) ? doc.proxies : [])
    .filter((p) => p && typeof p === 'object' && !deadNames.has(String(p.name)));

  if (mode === 'proxies') {
    return dump({ proxies: kept });
  }

  const out = [];
  let sawProxies = false;
  for (const section of doc.sections) {
    if (section.key === 'proxies') {
      sawProxies = true;
      out.push(dump({ proxies: kept }).replace(/\n$/, ''));
    } else if (section.key === 'proxy-groups' && Array.isArray(doc.proxyGroups)) {
      const groups = doc.proxyGroups.map((g) => {
        if (!g || typeof g !== 'object') return g;
        const copy = { ...g };
        if (Array.isArray(copy.proxies)) {
          copy.proxies = copy.proxies.filter((n) => !deadNames.has(String(n)));
        }
        return copy;
      });
      out.push(dump({ 'proxy-groups': groups }).replace(/\n$/, ''));
    } else {
      out.push(section.raw);
    }
  }
  if (!sawProxies) out.unshift(dump({ proxies: kept }).replace(/\n$/, ''));
  return out.join('\n') + '\n';
}

module.exports = {
  validateProxies, scoreNode, buildCleanedYaml, maskServer, isPlaintext,
  KNOWN_TYPES, NO_SERVER_TYPES,
};
