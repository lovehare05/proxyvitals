'use strict';

const $ = (id) => document.getElementById(id);
let sessionId = null;
let showServers = false;
let lastImportNodes = [];

const SAMPLE_VALID = `proxies:
  - name: US-LosAngeles-01
    type: vless
    server: la01.example.com
    port: 443
    uuid: 00000000-0000-4000-8000-000000000001
    tls: true
    servername: la01.example.com
  - {name: JP-Tokyo-01, type: trojan, server: tokyo.example.com, port: 443, password: sample-password}
  - name: DE-Frankfurt-01
    type: ss
    server: fra.example.com
    port: 8388
    cipher: aes-128-gcm
    password: sample-password
  - name: KR-Seoul-01
    type: hysteria2
    server: seoul.example.com
    port: 8443
    password: sample-password
  - name: SG-Singapore-01
    type: vmess
    server: sg.example.com
    port: 443
    uuid: 00000000-0000-4000-8000-000000000002
    alterId: 0
    tls: true
proxy-groups:
  - name: PROXY
    type: select
    proxies: [US-LosAngeles-01, JP-Tokyo-01, DE-Frankfurt-01, KR-Seoul-01, SG-Singapore-01]
rules:
  - MATCH,PROXY
`;

const SAMPLE_BROKEN = `proxies:
  - name: US-Node-01
    type: vless
    server: us01.example.com
    port: 443
    uuid: 00000000-0000-4000-8000-000000000003
    tls: true
  - name: US-Node-01
    type: trojan
    server: us02.example.com
    port: 443
    password: sample-password
  - name: JP-NoPort
    type: ss
    server: jp.example.com
    cipher: aes-128-gcm
    password: sample-password
  - name: DE-BadPort
    type: http
    server: de.example.com
    port: 99999
  - name: NL-SkipCert
    type: trojan
    server: nl.example.com
    port: 443
    password: sample-password
    skip-cert-verify: true
  - name: FR-PlainHttp
    type: http
    server: fr.example.com
    port: 8080
`;

const SAMPLE_LIVE = `proxies:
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

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function showError(id, msg) {
  const el = $(id);
  if (!msg) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  el.textContent = msg;
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function statHtml(items) {
  return '<div class="stats">' + items.map(([v, label]) =>
    `<div class="stat"><b>${esc(v)}</b><span>${esc(label)}</span></div>`).join('') + '</div>';
}

function issuesHtml(node) {
  const items = [
    ...(node.errors || []).map((e) => `<li class="e">${esc(e)}</li>`),
    ...(node.warnings || []).map((w) => `<li class="w">${esc(w)}</li>`),
  ];
  return items.length ? `<ul class="issues">${items.join('')}</ul>` : '';
}

function renderImport(report, ignoredSections) {
  lastImportNodes = report.nodes;
  const s = report.summary;
  let html = statHtml([
    [s.total, 'nodes'], [s.valid, 'valid'], [s.errors, 'with errors'],
    [s.warnings, 'with warnings'], [s.duplicates, 'duplicate names'],
  ]);
  if (report.fatal) html += `<div class="error">${esc(report.fatal)}</div>`;
  if (ignoredSections && ignoredSections.length) {
    html += `<p class="hint">Other sections preserved for export, not tested: ${esc(ignoredSections.join(', '))}</p>`;
  }
  html += `<div class="row"><label class="check"><input type="checkbox" id="toggle-servers" ${showServers ? 'checked' : ''}>
    Show server addresses (masked by default)</label></div>`;
  html += '<div class="table-wrap"><table><tr><th>Node</th><th>Type</th><th>Server</th><th>Port</th>' +
    '<th>Credential</th><th>Status</th></tr>';
  for (const n of report.nodes) {
    html += `<tr><td><strong>${esc(n.name)}</strong>${issuesHtml(n)}</td>
      <td><span class="badge type">${esc(n.type || '?')}</span></td>
      <td class="mono">${esc(showServers ? n.server : n.serverMasked)}</td>
      <td>${n.port ?? '—'}</td><td>${esc(n.credential)}</td>
      <td><span class="badge ${esc(n.status)}">${esc(n.status)}</span></td></tr>`;
  }
  html += '</table></div>';
  const el = $('import-report');
  el.innerHTML = html;
  el.hidden = false;
  const toggle = $('toggle-servers');
  if (toggle) toggle.addEventListener('change', (e) => {
    showServers = e.target.checked;
    renderImport(report, ignoredSections);
  });
}

async function doImport() {
  showError('import-error', null);
  const btn = $('btn-import');
  btn.disabled = true;
  try {
    const data = await api('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ yaml: $('yaml-input').value }),
    });
    sessionId = data.sessionId;
    renderImport(data.report, data.ignoredSections);
    $('test-card').hidden = !!data.report.fatal;
    $('export-card').hidden = !!data.report.fatal;
    $('results').hidden = true;
    showError('test-error', null);
    $('test-status').textContent = '';
  } catch (e) {
    showError('import-error', e.message);
  } finally {
    btn.disabled = false;
  }
}

function scoreClass(score) {
  if (score >= 75) return 'good';
  if (score >= 45) return 'mid';
  return 'low';
}

function renderResults(data) {
  const s = data.summary;
  let html = statHtml([
    [s.total, 'nodes'], [s.alive, 'alive'], [s.dead, 'dead'],
    [s.hosting, 'hosting exits'], [s.unknownExit, 'unknown exits'],
    [s.avgLatencyMs === null ? '—' : s.avgLatencyMs + ' ms', 'avg latency'],
  ]);
  const checkedAt = data.meta.checkedAt ? new Date(data.meta.checkedAt) : null;
  const checkedText = checkedAt && !Number.isNaN(checkedAt.getTime())
    ? `last checked ${checkedAt.toLocaleString()} · ` : '';
  html += `<p class="hint">${esc(checkedText)}mihomo ${esc(data.meta.mihomoVersion || '')} · test URL ${esc(data.meta.testUrl)} ·
    finished in ${(data.meta.durationMs / 1000).toFixed(1)}s</p>`;
  html += '<div class="table-wrap"><table><tr><th>Node</th><th>Status</th><th>Latency</th>' +
    '<th>Exit</th><th>Score</th></tr>';
  const sorted = [...data.nodes].sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  for (const n of sorted) {
    let status, latency, exit = '—';
    if (!n.tested) {
      status = '<span class="badge error">not tested (import error)</span>';
      latency = '—';
    } else if (n.alive) {
      status = '<span class="badge alive">Alive</span>';
      latency = `${n.medianMs} ms <span class="hint">(${n.successes}/${n.rounds})</span>`;
      if (n.exit) {
        exit = `<span class="badge ${esc(n.exit.type)}">${esc(n.exit.type)}</span>
          <div class="mono">${esc(n.exit.ip || '')}</div>
          <div class="hint">${esc([n.exit.city, n.exit.country].filter(Boolean).join(', '))}<br>
          ${esc(n.exit.asn || '')} ${esc(n.exit.isp || '')}</div>`;
      } else {
        exit = `<span class="badge unknown">unknown</span><div class="hint">${esc(n.exitNote || '')}</div>`;
      }
    } else {
      status = '<span class="badge dead">Dead</span>';
      latency = `<span class="hint">0/${n.rounds} rounds</span>`;
    }
    const breakdown = n.breakdown
      ? `<details><summary>why ${n.score}?</summary><ul class="breakdown">` +
        n.breakdown.map((b) => `<li><strong>${esc(b.label)} ${b.points}/${b.max}</strong> — ${esc(b.reason)}</li>`).join('') +
        '</ul></details>'
      : '';
    html += `<tr><td><strong>${esc(n.name)}</strong>
        <span class="badge type">${esc(n.type || '?')}</span>${issuesHtml(n)}</td>
      <td>${status}</td><td>${latency}</td><td>${exit}</td>
      <td>${n.score === null ? '—' : `<span class="score ${scoreClass(n.score)}">${n.score}</span>`}${breakdown}</td></tr>`;
  }
  html += '</table></div>';
  const el = $('results');
  el.innerHTML = html;
  el.hidden = false;
}

async function doTest() {
  if (!sessionId) return;
  showError('test-error', null);
  const btn = $('btn-test');
  btn.disabled = true;
  $('test-status').textContent = 'Testing… latency rounds first, then exit lookups one by one. ' +
    'Dead nodes take up to 10s each round-trip window; large pools can take a minute.';
  try {
    const data = await api('/api/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, exitLookup: $('opt-exit').checked }),
    });
    renderResults(data);
    $('test-status').textContent = 'Done. Export below removes dead nodes.';
  } catch (e) {
    showError('test-error', e.message);
    $('test-status').textContent = '';
  } finally {
    btn.disabled = false;
  }
}

function download(mode) {
  if (!sessionId) return;
  window.location.href = `/api/export?sessionId=${encodeURIComponent(sessionId)}&mode=${mode}`;
}

async function copyExport(mode) {
  if (!sessionId) return;
  const status = $('copy-status');
  status.textContent = 'Copying…';
  try {
    const res = await fetch(`/api/export?sessionId=${encodeURIComponent(sessionId)}&mode=${mode}`);
    const text = await res.text();
    if (!res.ok) {
      let msg = `Copy failed (${res.status})`;
      try { msg = JSON.parse(text).error || msg; } catch { /* keep default */ }
      throw new Error(msg);
    }
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (!ok) throw new Error('Clipboard copy was blocked — use the download button instead.');
    }
    status.textContent = mode === 'proxies'
      ? 'Proxies-only list copied. It contains your node credentials — paste only into your own client.'
      : 'Cleaned config copied. It contains your node credentials — paste only into your own client.';
  } catch (e) {
    status.textContent = e.message;
  }
}

$('btn-import').addEventListener('click', doImport);
$('btn-test').addEventListener('click', doTest);
$('btn-export-full').addEventListener('click', () => download('full'));
$('btn-export-proxies').addEventListener('click', () => download('proxies'));
$('btn-copy-full').addEventListener('click', () => copyExport('full'));
$('btn-copy-proxies').addEventListener('click', () => copyExport('proxies'));
$('btn-sample-valid').addEventListener('click', () => { $('yaml-input').value = SAMPLE_VALID; });
$('btn-sample-broken').addEventListener('click', () => { $('yaml-input').value = SAMPLE_BROKEN; });
$('btn-sample-live').addEventListener('click', () => { $('yaml-input').value = SAMPLE_LIVE; });
$('yaml-file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => { $('yaml-input').value = String(reader.result || ''); };
  reader.readAsText(file);
});
