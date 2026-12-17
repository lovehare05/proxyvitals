'use strict';
/**
 * Minimal YAML subset parser/serializer for Clash/mihomo configs.
 * Supports: block maps/lists, flow maps/lists, quoted/plain scalars,
 * comments, nested structures, literal/folded block scalars (basic).
 * Not a general YAML implementation (no anchors/aliases/tags/multi-doc).
 */

class YamlError extends Error {
  constructor(message, line) {
    super(line ? `${message} (line ${line})` : message);
    this.name = 'YamlError';
    this.line = line || null;
  }
}

function stripComment(s) {
  let inS = false, inD = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inS) { if (c === "'") inS = false; continue; }
    if (inD) { if (c === '\\') i++; else if (c === '"') inD = false; continue; }
    if (c === "'") inS = true;
    else if (c === '"') inD = true;
    else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).replace(/\s+$/, '');
  }
  return s.replace(/\s+$/, '');
}

function toLines(text) {
  const rawLines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  rawLines.forEach((raw, idx) => {
    if (/^\t/.test(raw) || /^ +\t/.test(raw)) {
      throw new YamlError('Tab indentation is not allowed in YAML', idx + 1);
    }
    const content = stripComment(raw);
    if (content.trim() === '') return;
    const indent = content.length - content.replace(/^ +/, '').length;
    lines.push({ raw, content: content.slice(indent), indent, num: idx + 1 });
  });
  return lines;
}

/* ---------- flow / scalar parsing ---------- */

function parseFlow(str, lineNum) {
  let i = 0;
  const err = (m) => new YamlError(m, lineNum);
  function ws() { while (i < str.length && /\s/.test(str[i])) i++; }
  function parseValue() {
    ws();
    if (i >= str.length) throw err('Unexpected end of flow value');
    const c = str[i];
    if (c === '{') return parseMap();
    if (c === '[') return parseList();
    if (c === '"' || c === "'") return parseQuoted();
    return parsePlain();
  }
  function parseMap() {
    const obj = {};
    i++; ws();
    if (str[i] === '}') { i++; return obj; }
    for (;;) {
      ws();
      let key;
      if (str[i] === '"' || str[i] === "'") key = parseQuoted();
      else {
        const start = i;
        while (i < str.length && str[i] !== ':' && str[i] !== ',' && str[i] !== '}') i++;
        key = str.slice(start, i).trim();
      }
      ws();
      if (str[i] !== ':') throw err(`Expected ':' in flow mapping near "${key}"`);
      i++;
      obj[key] = parseValue();
      ws();
      if (str[i] === ',') { i++; continue; }
      if (str[i] === '}') { i++; return obj; }
      throw err('Expected \',\' or \'}\' in flow mapping');
    }
  }
  function parseList() {
    const arr = [];
    i++; ws();
    if (str[i] === ']') { i++; return arr; }
    for (;;) {
      arr.push(parseValue());
      ws();
      if (str[i] === ',') { i++; continue; }
      if (str[i] === ']') { i++; return arr; }
      throw err('Expected \',\' or \']\' in flow sequence');
    }
  }
  function parseQuoted() {
    const q = str[i];
    if (q === '"') {
      let j = i + 1;
      while (j < str.length) {
        if (str[j] === '\\') j += 2;
        else if (str[j] === '"') break;
        else j++;
      }
      if (j >= str.length) throw err('Unclosed double-quoted string');
      const token = str.slice(i, j + 1);
      i = j + 1;
      try { return JSON.parse(token); } catch { return token.slice(1, -1); }
    }
    let j = i + 1, out = '';
    while (j < str.length) {
      if (str[j] === "'") {
        if (str[j + 1] === "'") { out += "'"; j += 2; continue; }
        break;
      }
      out += str[j]; j++;
    }
    if (j >= str.length) throw err('Unclosed single-quoted string');
    i = j + 1;
    return out;
  }
  function parsePlain() {
    const start = i;
    while (i < str.length && !',}]'.includes(str[i])) {
      // ':' followed by space inside flow plain scalar is part of value only in URLs etc.
      i++;
    }
    return scalarValue(str.slice(start, i).trim());
  }
  const v = parseValue();
  ws();
  if (i < str.length) throw err(`Unexpected trailing characters: "${str.slice(i, i + 20)}"`);
  return v;
}

function scalarValue(s) {
  if (s === '' || s === '~' || /^null$/i.test(s)) return null;
  if (/^true$/i.test(s)) return true;
  if (/^false$/i.test(s)) return false;
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return parseFloat(s);
  return s;
}

function parseScalarToken(s, lineNum) {
  s = s.trim();
  if (s === '') return null;
  if (s[0] === '{' || s[0] === '[') return parseFlow(s, lineNum);
  if (s[0] === '"' || s[0] === "'") return parseFlow(s, lineNum);
  return scalarValue(s);
}

/* ---------- block parsing ---------- */

const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:\s][^:]*?):(?:\s+(.*))?$/;

function splitKey(content) {
  const m = content.match(KEY_RE);
  if (!m) return null;
  let key = m[1].trim();
  if (key[0] === '"' || key[0] === "'") key = parseFlow(key, null);
  return { key, rest: m[2] !== undefined ? m[2] : null };
}

/**
 * Parse a block starting at lines[start] with given indent.
 * Returns [value, nextIndex].
 */
function parseBlock(lines, start, indent) {
  if (start >= lines.length) return [null, start];
  const first = lines[start];
  if (first.indent < indent) return [null, start];

  if (first.content === '-' || first.content.startsWith('- ')) {
    return parseList(lines, start, first.indent);
  }
  if (splitKey(first.content)) {
    return parseMap(lines, start, first.indent);
  }
  // plain scalar (possibly flow)
  return [parseScalarToken(first.content, first.num), start + 1];
}

function parseList(lines, start, indent) {
  const arr = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent !== indent || !(line.content === '-' || line.content.startsWith('- '))) break;
    const after = line.content === '-' ? '' : line.content.slice(2);
    if (after.trim() === '') {
      // nested block on following lines
      if (i + 1 < lines.length && lines[i + 1].indent > indent) {
        const [v, ni] = parseBlock(lines, i + 1, lines[i + 1].indent);
        arr.push(v); i = ni;
      } else { arr.push(null); i++; }
      continue;
    }
    if (splitKey(after) && after[0] !== '{' && after[0] !== '[') {
      // inline first key of a map; rewrite as virtual line at indent+2
      const virtual = { raw: line.raw, content: after, indent: indent + 2, num: line.num };
      const sub = [virtual];
      let j = i + 1;
      while (j < lines.length && lines[j].indent > indent) { sub.push(lines[j]); j++; }
      const [v] = parseMap(sub, 0, indent + 2);
      arr.push(v); i = j;
      continue;
    }
    arr.push(parseScalarToken(after, line.num));
    i++;
    // continuation lines of a flow value spanning lines are not supported
    if (i < lines.length && lines[i].indent > indent && (after.includes('{') || after.includes('['))) {
      throw new YamlError('Multi-line flow values are not supported', lines[i].num);
    }
  }
  return [arr, i];
}

function parseMap(lines, start, indent) {
  const obj = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent !== indent) break;
    if (line.content === '-' || line.content.startsWith('- ')) break;
    const kv = splitKey(line.content);
    if (!kv) throw new YamlError(`Cannot parse mapping entry: "${line.content.slice(0, 60)}"`, line.num);
    const { key, rest } = kv;
    if (rest !== null && rest.trim() !== '') {
      const r = rest.trim();
      if (r === '|' || r === '>' || r === '|-' || r === '>-' || r === '|+' || r === '>+') {
        // block scalar: collect following more-indented raw lines
        const parts = [];
        let j = i + 1;
        let blockIndent = null;
        while (j < lines.length && lines[j].indent > indent) {
          if (blockIndent === null) blockIndent = lines[j].indent;
          parts.push(lines[j].raw.slice(blockIndent));
          j++;
        }
        obj[key] = r[0] === '>' ? parts.join(' ') : parts.join('\n');
        i = j;
        continue;
      }
      obj[key] = parseScalarToken(r, line.num);
      i++;
      continue;
    }
    // value on following lines
    const next = lines[i + 1];
    if (!next || next.indent < indent) { obj[key] = null; i++; continue; }
    if (next.indent === indent && (next.content === '-' || next.content.startsWith('- '))) {
      const [v, ni] = parseList(lines, i + 1, indent);
      obj[key] = v; i = ni; continue;
    }
    if (next.indent > indent) {
      const [v, ni] = parseBlock(lines, i + 1, next.indent);
      obj[key] = v; i = ni; continue;
    }
    obj[key] = null; i++;
  }
  return [obj, i];
}

/* ---------- document with raw sections ---------- */

/**
 * Parse a Clash config into ordered top-level sections.
 * proxies / proxy-groups are parsed structurally; other sections keep raw text.
 * Returns { sections: [{key, raw, value?}], proxies, proxyGroups, ignoredSections }
 */
function parseConfig(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new YamlError('Config is empty');
  }
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  let current = null;
  rawLines.forEach((raw, idx) => {
    const stripped = stripComment(raw);
    const isTopKey = /^[^ \t#\-][^:]*:(\s|$)/.test(stripped) && !/^\s/.test(raw);
    if (isTopKey) {
      const key = stripped.slice(0, stripped.indexOf(':')).trim().replace(/^["']|["']$/g, '');
      current = { key, rawLines: [raw], startLine: idx + 1 };
      sections.push(current);
    } else if (current) {
      current.rawLines.push(raw);
    }
    // preamble before first key (comments) is dropped
  });
  if (sections.length === 0) throw new YamlError('No top-level YAML keys found');

  const seen = new Set();
  for (const s of sections) {
    if (seen.has(s.key)) throw new YamlError(`Duplicate top-level section "${s.key}"`, s.startLine);
    seen.add(s.key);
    s.raw = s.rawLines.join('\n').replace(/\n+$/, '');
    delete s.rawLines;
  }

  const parseSection = (section) => {
    const lines = toLines(section.raw);
    if (lines.length === 0) return null;
    const [value, ni] = parseBlock(lines, 0, 0);
    if (ni < lines.length) {
      throw new YamlError(`Unexpected content in section "${section.key}"`, lines[ni].num + section.startLine - 1);
    }
    return value ? value[section.key] : null;
  };

  let proxies = null, proxyGroups = null;
  const ignoredSections = [];
  for (const s of sections) {
    if (s.key === 'proxies') { proxies = parseSection(s); s.value = proxies; }
    else if (s.key === 'proxy-groups') { proxyGroups = parseSection(s); s.value = proxyGroups; }
    else ignoredSections.push(s.key);
  }
  return { sections, proxies, proxyGroups, ignoredSections };
}

/* ---------- serializer ---------- */

function needsQuote(s) {
  if (s === '') return true;
  if (/^\s|\s$/.test(s)) return true;
  if (/^(true|false|null|~)$/i.test(s)) return true;
  if (/^-?\d+(\.\d+)?$/.test(s)) return true;
  if (/[:#\[\]{}&*!|>'"%@`,]/.test(s)) return true;
  if (/^[-?:]/.test(s)) return true;
  if (/[\n\r\t]/.test(s)) return true;
  return false;
}

function dumpScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  const s = String(v);
  if (/[\n\r\t]/.test(s)) return JSON.stringify(s);
  return needsQuote(s) ? JSON.stringify(s) : s;
}

function dumpKey(k) {
  const s = String(k);
  return /^[A-Za-z0-9_\-\.]+$/.test(s) ? s : JSON.stringify(s);
}

function dumpLines(value, indent) {
  const pad = ' '.repeat(indent);
  const out = [];
  if (Array.isArray(value)) {
    if (value.length === 0) { out.push(pad + '[]'); return out; }
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        const sub = dumpLines(item, indent + 2);
        // move first line up onto the dash
        sub[0] = pad + '- ' + sub[0].slice(indent + 2);
        out.push(...sub);
      } else {
        out.push(pad + '- ' + dumpScalar(item));
      }
    }
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) { out.push(pad + '{}'); return out; }
    for (const k of keys) {
      const v = value[k];
      if (v !== null && typeof v === 'object') {
        if (Array.isArray(v) && v.length === 0) out.push(`${pad}${dumpKey(k)}: []`);
        else if (!Array.isArray(v) && Object.keys(v).length === 0) out.push(`${pad}${dumpKey(k)}: {}`);
        else {
          out.push(`${pad}${dumpKey(k)}:`);
          out.push(...dumpLines(v, indent + 2));
        }
      } else {
        out.push(`${pad}${dumpKey(k)}: ${dumpScalar(v)}`);
      }
    }
    return out;
  }
  out.push(pad + dumpScalar(value));
  return out;
}

function dump(value) {
  return dumpLines(value, 0).join('\n') + '\n';
}

module.exports = { parseConfig, dump, YamlError, _internals: { toLines, parseBlock, parseFlow } };
