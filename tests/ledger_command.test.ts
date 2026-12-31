// The operator's ledger commands and the store, called in this process: what each refuses, and that nothing is
// ever overwritten or left half written. Every value is made up.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { LedgerCommandError, runLedgerCommand } from '../api/ai-gateway-service/ledger.js';
import {
  assertTelemetrySchema, fallbackActivity, loadTelemetryMigration, openTelemetryStore, reconcileTextReservation,
} from '../api/ai-gateway-service/store.js';

const migrations = loadTelemetryMigration({});
function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const at = (path: string) => ({ AI_GATEWAY_DB_PATH: path });
const event = (more: Record<string, unknown> = {}) => ({
  run_id: randomUUID(), route: 'chat', prompt_version: 'v1', provider: 'p', model: 'm', input_tokens: 1, output_tokens: 2,
  total_tokens: 3, token_budget: 10, latency_ms: 5, estimated_cost_usd: 0.25, cache_hit: false, status: 'success', metadata: {}, ...more,
}) as any;
const hold = (db: DatabaseSync, more: { id?: string; run?: string | null; workspace?: string | null } = {}) => {
  const id = more.id ?? randomUUID();
  db.prepare(`INSERT INTO ai_text_reservations (id, request_id, route, prompt_version, provider, model, subject_key, subject, workspace, reserved_usd, telemetry_run_id, created_at)
    VALUES (?, 'req', 'chat', 'v1', 'p', 'm', 'ann', 'ann', ?, 1, ?, '2026-01-02 03:04:05')`).run(id, more.workspace ?? null, more.run ?? null);
  return id;
};
const count = (db: DatabaseSync, table: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;

test('a command without a ledger file, or written any other way, is refused and creates nothing', (t) => {
  const dir = scratch(t);
  for (const env of [{}, at(''), at('  '), at(':memory:')]) {
    assert.throws(() => runLedgerCommand(['init'], env), { constructor: LedgerCommandError, message: 'Set AI_GATEWAY_DB_PATH to a ledger file' });
  }
  const env = at(join(dir, 'ledger.sqlite'));
  for (const args of [[], ['init', 'x'], ['drop', 'x'], ['backup'], ['backup', ''], ['backup', ':memory:'], ['restore', 'a', 'b'], ['copy', 'a']]) {
    assert.throws(() => runLedgerCommand(args, env), /^Error: Usage: ledger init \| ledger backup/, args.join(' '));
  }
  const id = randomUUID();
  for (const args of [[], [id], [id, '1', '2'], ['not-an-id', '1'], [`x${id}`, '1'], [`${id}x`, '1'], [id, '-1'], [id, '1e3'], [id, 'x1'], [id, '1x'], [id, '1.'], [id, '9'.repeat(400)]]) {
    assert.throws(() => runLedgerCommand(['reconcile-text', ...args], env), /Usage: ledger reconcile-text/, args.join(' '));
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('init, backup and restore make a private, complete file and never replace one', (t) => {
  const dir = scratch(t);
  const [live, copy, back] = ['live', 'copy', 'back'].map((n) => join(dir, `${n}.sqlite`));
  assert.equal(runLedgerCommand(['init'], at(` ${live} `)), 'init');
  assert.equal(statSync(live).mode & 0o777, 0o600);
  const store = openTelemetryStore(live, migrations, { requireExisting: true });
  store.record(event({ run_id: 'run-1' }));
  store.close();
  assert.throws(() => runLedgerCommand(['init'], at(live)), /already exists/);
  assert.equal(runLedgerCommand(['backup', copy], at(live)), 'backup');
  assert.throws(() => runLedgerCommand(['backup', copy], at(live)), /already exists/);
  assert.equal(runLedgerCommand(['restore', copy], at(back)), 'restore');
  const restored = new DatabaseSync(back, { readOnly: true });
  assert.equal(count(restored, 'ai_run_telemetry'), 1);
  restored.close();
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const path = join(dir, `side${suffix}.sqlite`);
    writeFileSync(path + suffix, '');
    assert.throws(() => runLedgerCommand(['init'], at(path)), /already exists/, suffix);
    assert.ok(!existsSync(path));
  }
  // A source that is not a ledger publishes nothing, and no staging folder stays behind.
  const other = join(dir, 'other.sqlite');
  new DatabaseSync(other).exec('CREATE TABLE t (x)');
  assert.throws(() => runLedgerCommand(['restore', other], at(join(dir, 'new.sqlite'))), /no initialized ai_run_telemetry/);
  assert.ok(!existsSync(join(dir, 'new.sqlite')));
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.ledger-stage-')), []);
});

test('reconciliation through the command prices one outstanding hold, once', (t) => {
  const path = join(scratch(t), 'ledger.sqlite');
  runLedgerCommand(['init'], at(path));
  const store = openTelemetryStore(path, migrations);
  const id = hold(store.db);
  store.close();
  assert.equal(runLedgerCommand(['reconcile-text', id, '0.125'], at(path)), 'reconcile-text');
  assert.throws(() => runLedgerCommand(['reconcile-text', id, '0.125'], at(path)), /No outstanding text reservation/);
  assert.throws(() => runLedgerCommand(['reconcile-text', randomUUID(), '1'], at(join(path, '..', 'none.sqlite'))), /missing or empty/);
  const db = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual({ ...db.prepare('SELECT run_id, estimated_cost_usd, status, created_at, metadata_json FROM ai_run_telemetry').get() }, {
    run_id: `reconciled-${id}`, estimated_cost_usd: 0.125, status: 'error', created_at: '2026-01-02 03:04:05',
    metadata_json: JSON.stringify({ cost_source: 'operator_reconciliation', request_id: 'req', subject: 'ann' }),
  });
  assert.equal(count(db, 'ai_text_reservations'), 0);
  db.close();
});

test('reconciliation keeps the workspace, prices an unpriced run once and changes nothing it cannot', () => {
  const store = openTelemetryStore(':memory:', migrations);
  const { db } = store;
  for (const amount of [-0.01, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => reconcileTextReservation(db, randomUUID(), amount), /Invalid reconciliation amount/);
  assert.equal(reconcileTextReservation(db, randomUUID(), 1), false);
  assert.equal(reconcileTextReservation(db, hold(db, { workspace: 'shop' }), 0), true);
  assert.match(String(db.prepare('SELECT metadata_json FROM ai_run_telemetry').get()!.metadata_json), /"workspace_id":"shop"/);
  store.record(event({ run_id: 'unpriced', estimated_cost_usd: null, metadata: { subject: 'ann' } }));
  const id = hold(db, { run: 'unpriced' });
  assert.equal(reconcileTextReservation(db, id, 0.5), true);
  const row = db.prepare("SELECT estimated_cost_usd AS cost, metadata_json AS meta FROM ai_run_telemetry WHERE run_id = 'unpriced'").get()!;
  assert.deepEqual([row.cost, JSON.parse(String(row.meta))], [0.5, { subject: 'ann', cost_source: 'operator_reconciliation' }]);
  const again = hold(db, { run: 'unpriced' });
  assert.throws(() => reconcileTextReservation(db, again, 9), /could not be reconciled/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_text_reservations WHERE id = ?').get(again)!.n, 1);
  store.close();
});

test('recording an answer settles its hold, keeps it when the price is unknown, and writes nothing without one', () => {
  const store = openTelemetryStore(':memory:', migrations);
  const { db } = store;
  const priced = hold(db);
  store.record(event({ run_id: 'a', cache_hit: true }), priced);
  assert.equal(count(db, 'ai_text_reservations'), 0);
  assert.equal(db.prepare("SELECT cache_hit FROM ai_run_telemetry WHERE run_id = 'a'").get()!.cache_hit, 1);
  const unknown = hold(db);
  store.record(event({ run_id: 'b', estimated_cost_usd: null }), unknown);
  assert.equal(db.prepare('SELECT telemetry_run_id AS run FROM ai_text_reservations WHERE id = ?').get(unknown)!.run, 'b');
  assert.throws(() => store.record(event({ run_id: 'c' }), randomUUID()), /could not be matched/);
  assert.equal(count(db, 'ai_run_telemetry'), 2);
  // The same run written again is replaced, not doubled.
  store.record(event({ run_id: 'a', estimated_cost_usd: 0.75, route: 'other', cache_hit: false }));
  assert.deepEqual({ ...db.prepare("SELECT route, estimated_cost_usd AS cost, cache_hit FROM ai_run_telemetry WHERE run_id = 'a'").get() }, { route: 'other', cost: 0.75, cache_hit: 0 });
  assert.equal(store.ping(), true);
  store.close();
  store.close();
  assert.equal(store.ping(), false);
});

test('a store that must exist is never created, and a wrong file is not served', (t) => {
  const dir = scratch(t);
  const empty = join(dir, 'empty.sqlite');
  writeFileSync(empty, '');
  for (const path of ['', ':memory:', join(dir, 'none.sqlite'), empty, dir]) {
    assert.throws(() => openTelemetryStore(path, migrations, { requireExisting: true }), /missing or empty/, path);
  }
  const other = join(dir, 'other.sqlite');
  new DatabaseSync(other).exec('CREATE TABLE ai_run_telemetry (run_id)');
  assert.throws(() => openTelemetryStore(other, migrations, { requireExisting: true }), /missing columns: route, prompt_version/);
  assert.throws(() => assertTelemetrySchema(new DatabaseSync(':memory:')), /no initialized ai_run_telemetry/);
  const nested = join(dir, 'a', 'b', 'ledger.sqlite');
  const store = openTelemetryStore(nested, migrations);
  assert.equal(store.db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
  assert.equal(store.db.prepare('PRAGMA synchronous').get()!.synchronous, 2);
  assert.equal(store.db.prepare('PRAGMA secure_delete').get()!.secure_delete, 1);
  store.close();
  assert.throws(() => loadTelemetryMigration({}, `file://${join(dir, 'x', 'y', 'store.js')}`), /were not found/);
});

test('fallback activity counts real failovers of the last day, never probes, and shows only safe error classes', () => {
  const store = openTelemetryStore(':memory:', migrations);
  const { db } = store;
  const row = (ago: string, status: string, metadata: Record<string, unknown>) => {
    store.record(event({ run_id: randomUUID(), status, metadata }));
    db.prepare(`UPDATE ai_run_telemetry SET created_at = datetime('now', ?) WHERE rowid = (SELECT MAX(rowid) FROM ai_run_telemetry)`).run(ago);
  };
  const fallen = (cls: string) => ({ fallback_used: true, primary_error_class: cls });
  assert.deepEqual(fallbackActivity(db), { last_1h: 0, last_24h: 0, last_1h_failed: 0, last_at: null, last_primary_error_class: null, recent: [] });
  row('-2 days', 'error', fallen('provider_auth'));
  row('-5 hours', 'error', fallen('provider_timeout'));
  row('-30 minutes', 'success', fallen('Not Safe!'));
  row('-20 minutes', 'error', fallen('provider_auth'));
  row('-10 minutes', 'success', fallen('fallback_probe'));
  row('-10 minutes', 'success', {});
  const seen = fallbackActivity(db);
  assert.deepEqual([seen.last_1h, seen.last_24h, seen.last_1h_failed, seen.last_primary_error_class], [2, 3, 1, 'provider_auth']);
  assert.deepEqual(seen.recent.map((r) => [r.primary_error_class, r.failed]), [['provider_timeout', true], [null, false], ['provider_auth', true]]);
  assert.equal(seen.last_at, seen.recent.at(-1)!.at);
  for (let i = 0; i < 60; i += 1) row('-1 minutes', 'success', fallen('busy'));
  // The newest 50, and the failed ones are still there.
  assert.equal(fallbackActivity(db).recent.length, 52);
  store.close();
});
