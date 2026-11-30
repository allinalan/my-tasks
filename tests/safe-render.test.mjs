// Unit tests for the safe-render core of index.html (no browser, no dependencies).
// Run: node --test tests/
// The pure functions live inline in index.html between SAFE-RENDER-CORE markers so the page stays one file;
// this test cuts that block out and evaluates it in a fresh vm context.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const begin = html.indexOf('/* SAFE-RENDER-CORE:BEGIN');
const end = html.indexOf('/* SAFE-RENDER-CORE:END */');
assert.ok(begin > 0 && end > begin, 'SAFE-RENDER-CORE markers not found in index.html');
const core = html.slice(begin, end);
const ctx = vm.createContext({});
vm.runInContext(core + '\n;globalThis.__core = { normalizeTaskId, partitionTasks, textOf, urgencyClassFor, statusClassFor, formatDate, skippedMessage, TASK_ID_RE, SHORT_DATE_RE };', ctx);
const C = ctx.__core;
const json = (v) => JSON.parse(JSON.stringify(v)); // values cross the vm realm boundary

const HOSTILE_ID = "1');alert(1);//";

test('ids minted by the page are accepted and canonicalised to strings', () => {
  const minted = Date.now().toString();
  assert.equal(C.normalizeTaskId(minted), minted);
  assert.equal(C.normalizeTaskId('1764460800000'), '1764460800000');
  assert.equal(C.normalizeTaskId(1764460800000), '1764460800000', 'Sheets may return the id as a number');
  assert.equal(C.normalizeTaskId('1000000000'), '1000000000', '10 digits is the lower bound');
  assert.equal(C.normalizeTaskId('9007199254740991'), '9007199254740991', '16 digits is the upper bound');
});

test('anything that is not a minted id is refused', () => {
  const bad = [
    HOSTILE_ID, '"><img src=x onerror=window.__pwned=1>', "1764460800000'", '1764460800000"', '',
    '123', '12345678901234567', ' 1764460800000', '1764460800000 ', '1764460800000\n', '1e12', '-1764460800000',
    '1764460800000.5', '１７６４４６０８０００００',
    1.5, -1764460800000, NaN, Infinity, 2 ** 53, null, undefined, true, {}, [], ['1764460800000'],
  ];
  for (const v of bad) assert.equal(C.normalizeTaskId(v), null, `should refuse ${JSON.stringify(String(v))}`);
});

test('partitionTasks keeps valid records, refuses the rest unchanged, and fails on a non-array', () => {
  const hostile = { id: HOSTILE_ID, name: '<img src=x onerror=window.__pwned=1>' };
  const noId = { name: 'no id' };
  const input = [
    { id: 1764460800000, name: 'numeric id' },
    hostile,
    { id: '1764460800001', name: 'string id' },
    null, noId, ['array'], 'string',
  ];
  const out = C.partitionTasks(input);
  assert.deepEqual(json(out.valid.map((t) => t.id)), ['1764460800000', '1764460800001']);
  assert.equal(out.rejected.length, 5);
  assert.equal(out.rejected[0], hostile, 'refused records are passed through as the same object');
  assert.equal(hostile.id, HOSTILE_ID, 'refused records are not modified');
  assert.equal(out.rejected[2], noId);
  assert.throws(() => C.partitionTasks({ error: 'x' }), /not an array/);
  assert.throws(() => C.partitionTasks(null), /not an array/);
  assert.deepEqual(json(C.partitionTasks([])), { valid: [], rejected: [] });
});

test('urgency and status classes come from an allow-list only', () => {
  assert.equal(C.urgencyClassFor('Critical'), 'chip-urgency-critical');
  assert.equal(C.urgencyClassFor('low'), 'chip-urgency-low');
  assert.equal(C.statusClassFor('Not Started'), 'chip-status-not-started');
  assert.equal(C.statusClassFor('In Progress'), 'chip-status-in-progress');
  assert.equal(C.statusClassFor('Completed'), 'chip-status-completed');
  for (const v of ['High" onmouseover="window.__pwned=5', 'urgent', '__proto__', 'constructor', 'toString', '', null, undefined, 3]) {
    assert.equal(C.urgencyClassFor(v), '', `urgency ${String(v)}`);
    assert.equal(C.statusClassFor(v), '', `status ${String(v)}`);
  }
});

test('formatDate output is a validated short date, or the raw value as capped plain text', () => {
  assert.equal(C.formatDate('2025-12-01'), 'Dec 1');
  assert.equal(C.formatDate('2026-02-28'), 'Feb 28');
  assert.match(C.formatDate('2025-12-01T07:00:00.000Z'), C.SHORT_DATE_RE, 'Sheets ISO timestamps still format');
  assert.match(C.formatDate('Mon Dec 01 2025 00:00:00 GMT-0700'), C.SHORT_DATE_RE);
  assert.equal(C.formatDate(''), '');
  assert.equal(C.formatDate(null), '');
  assert.equal(C.formatDate(undefined), '');
  assert.equal(C.formatDate(0), '');
  assert.equal(C.formatDate('   '), '');
  const raw = '<b onclick=alert(document.domain)>';
  assert.equal(C.formatDate(raw), raw, 'unparseable input is returned as text (rendered with textContent)');
  // V8's lenient Date parser reads some junk strings as dates (this one becomes "Aug 1"); either way the
  // output is a validated short date or the input verbatim, never anything new.
  const junk = '<img src=x onerror=window.__pwned=8>';
  const j = C.formatDate(junk);
  assert.ok(C.SHORT_DATE_RE.test(j) || j === junk, j);
  const long = 'x'.repeat(500);
  const out = C.formatDate(long);
  assert.equal(out.length, 40);
  assert.ok(out.endsWith('…'));
});

test('textOf turns any field into a string', () => {
  assert.equal(C.textOf(null), '');
  assert.equal(C.textOf(undefined), '');
  assert.equal(C.textOf(2026), '2026');
  assert.equal(C.textOf(false), 'false');
  assert.equal(C.textOf('Tom & Jerry\'s "Q&A" \u{1F52A}'), 'Tom & Jerry\'s "Q&A" \u{1F52A}');
});

test('skipped-record message is visible text with the right count', () => {
  assert.equal(C.skippedMessage(0), '');
  assert.match(C.skippedMessage(1), /1 record was not shown: invalid task id\. It stays in the sheet/);
  assert.match(C.skippedMessage(3), /3 records were not shown: invalid task id\. They stay in the sheet/);
});

test('page source: no task field reaches an HTML sink, no inline handler embeds an id', () => {
  const script = html.slice(html.lastIndexOf('<script>'), html.lastIndexOf('</script>'));
  assert.doesNotMatch(html, /onclick="openDetail/);
  assert.doesNotMatch(script, /innerHTML\s*\+=/);
  assert.doesNotMatch(script, /insertAdjacentHTML|outerHTML\s*=|document\.write/);
  const sinks = script.split('\n').filter((l) => /innerHTML\s*=/.test(l));
  // Only the two constant-markup assignments may remain: the empty state and the subcategory reset.
  assert.equal(sinks.length, 2, sinks.join('\n'));
  for (const l of sinks) assert.match(l.trim(), /^[\w.]+\.innerHTML\s*=\s*(`[^`$]*`|'[^']*');$/, `non-constant innerHTML: ${l.trim()}`);
  // Every remaining inline handler is a fixed call with constant arguments.
  const handlers = [...html.matchAll(/\son[a-z]+="([^"]*)"/g)].map((m) => m[1]);
  for (const h of handlers) assert.match(h, /^[a-zA-Z]+\((?:'[A-Za-z ]+'(?:, this)?|this)?\)$/, `inline handler ${h}`);
  assert.match(script, /dataset\.id/);
  assert.match(script, /addEventListener\('click'/);
});
