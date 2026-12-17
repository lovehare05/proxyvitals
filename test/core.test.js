'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseConfig } = require('../src/yaml');
const { validateProxies, scoreNode, buildCleanedYaml } = require('../src/core');

const CONFIG = `
# a comment
mixed-port: 7890
proxies:
  - name: US-LA-01
    type: vless
    server: la.example.com
    port: 443
    uuid: 00000000-0000-4000-8000-000000000001
    tls: true
    ws-opts:
      path: /ws
      headers:
        Host: la.example.com
  - {name: "JP-Tokyo, 01", type: trojan, server: tokyo.example.com, port: 443, password: secret-pw, skip-cert-verify: true}
  - name: 'DE-FRA'
    type: http
    server: 203.0.113.10
    port: 8080
proxy-groups:
  - name: PROXY
    type: select
    proxies:
      - US-LA-01
      - JP-Tokyo, 01
      - DE-FRA
rules:
  - DOMAIN-SUFFIX,example.com,PROXY
  - MATCH,PROXY
`;

test('parser: block + flow style, nested fields, quoted names, comments', () => {
  const doc = parseConfig(CONFIG);
  assert.equal(doc.proxies.length, 3);
  assert.equal(doc.proxies[0].name, 'US-LA-01');
  assert.equal(doc.proxies[0]['ws-opts'].headers.Host, 'la.example.com');
  assert.equal(doc.proxies[1].name, 'JP-Tokyo, 01');
  assert.equal(doc.proxies[1]['skip-cert-verify'], true);
  assert.equal(doc.proxies[2].name, 'DE-FRA');
  assert.deepEqual(doc.ignoredSections, ['mixed-port', 'rules']);
  assert.equal(doc.proxyGroups[0].proxies.length, 3);
});

test('parser: duplicate top-level section is an error', () => {
  assert.throws(() => parseConfig('proxies: []\nproxies: []\n'), /Duplicate top-level section/);
});

test('parser: tab indentation reports a line number', () => {
  assert.throws(() => parseConfig('proxies:\n\t- name: x\n'), /Tab indentation.*line 2/);
});

test('validation: duplicates, missing fields, invalid port, warnings', () => {
  const report = validateProxies([
    { name: 'A', type: 'vless', server: 'a.example.com', port: 443, uuid: 'u', tls: true },
    { name: 'A', type: 'trojan', server: 'b.example.com', port: 443, password: 'p' },
    { name: 'B', type: 'ss', server: 'c.example.com', cipher: 'aes-128-gcm', password: 'p' },
    { name: 'C', type: 'http', server: 'd.example.com', port: 99999 },
    { name: 'D', type: 'trojan', server: 'e.example.com', port: 443, password: 'p', 'skip-cert-verify': true },
    { name: 'E', type: 'http', server: 'f.example.com', port: 8080 },
    { name: 'F', type: 'direct' },
  ]);
  assert.equal(report.summary.total, 7);
  assert.equal(report.summary.duplicates, 1);
  assert.equal(report.nodes[0].status, 'error'); // duplicate name
  assert.match(report.nodes[2].errors.join(' '), /Missing "port"/);
  assert.match(report.nodes[3].errors.join(' '), /Invalid port/);
  assert.match(report.nodes[4].warnings.join(' '), /skip-cert-verify/);
  assert.match(report.nodes[5].warnings.join(' '), /No TLS/);
  assert.equal(report.nodes[6].status, 'ok'); // direct needs no server/port
});

test('validation report never contains credential values', () => {
  const report = validateProxies([
    { name: 'A', type: 'trojan', server: 'a.example.com', port: 443, password: 'super-secret-value' },
  ]);
  assert.equal(report.nodes[0].credential, 'present');
  assert.ok(!JSON.stringify(report).includes('super-secret-value'));
  assert.equal(report.nodes[0].serverMasked, '•••.example.com');
});

test('validation: missing proxies section is fatal, not silent', () => {
  const report = validateProxies(null);
  assert.equal(report.ok, false);
  assert.match(report.fatal, /No top-level "proxies:"/);
});

test('score: dead node is 0 with reason', () => {
  const s = scoreNode({ name: 'X' }, { alive: false, successes: 0, rounds: 2, medianMs: null, exit: null });
  assert.equal(s.total, 0);
  assert.match(s.breakdown[0].reason, /Both latency test rounds failed/);
});

test('score: perfect residential node', () => {
  const s = scoreNode(
    { name: 'US-LA', type: 'vless', tls: true },
    { alive: true, successes: 2, rounds: 2, medianMs: 120, exit: { type: 'residential', countryCode: 'US', isp: 'Example ISP' } },
  );
  assert.equal(s.total, 100);
});

test('score: hosting exit, slow, skip-cert, country mismatch deduct with reasons', () => {
  const s = scoreNode(
    { name: 'JP-Tokyo', type: 'trojan', 'skip-cert-verify': true },
    { alive: true, successes: 1, rounds: 2, medianMs: 600, exit: { type: 'hosting', countryCode: 'SG', isp: 'Cloud Co' } },
  );
  // stability 17.5 + latency 12.5 + exit max(0, 5-5)=0 + safety 8 = 38
  assert.equal(s.total, 38);
  const reasons = s.breakdown.map((b) => b.reason).join(' ');
  assert.match(reasons, /does not match/);
  assert.match(reasons, /skip-cert-verify/);
});

test('score: unknown exit gets half marks, never guessed', () => {
  const s = scoreNode(
    { name: 'Node', type: 'ss' },
    { alive: true, successes: 2, rounds: 2, medianMs: 100, exit: { type: 'unknown', countryCode: 'US', isp: 'Some ISP' } },
  );
  const exit = s.breakdown.find((b) => b.label === 'Exit quality');
  assert.equal(exit.points, 12.5);
  assert.match(exit.reason, /not guessed/);
});

test('export: dead removed from proxies and proxy-groups, other sections preserved', () => {
  const doc = parseConfig(CONFIG);
  const out = buildCleanedYaml(doc, new Set(['DE-FRA']), 'full');
  assert.ok(!out.includes('DE-FRA'));
  assert.ok(out.includes('US-LA-01'));
  assert.ok(out.includes('mixed-port: 7890'));
  assert.ok(out.includes('DOMAIN-SUFFIX,example.com,PROXY'));
  // round-trip: exported config parses again with 2 proxies
  const reparsed = parseConfig(out);
  assert.equal(reparsed.proxies.length, 2);
  assert.deepEqual(reparsed.proxyGroups[0].proxies, ['US-LA-01', 'JP-Tokyo, 01']);
});

test('export: proxies-only mode', () => {
  const doc = parseConfig(CONFIG);
  const out = buildCleanedYaml(doc, new Set(['US-LA-01', 'DE-FRA']), 'proxies');
  const reparsed = parseConfig(out);
  assert.equal(reparsed.proxies.length, 1);
  assert.equal(reparsed.proxies[0].name, 'JP-Tokyo, 01');
  assert.ok(!out.includes('rules:'));
});
