import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AiBudgetError, createAiBudgetGuard, createAiDurableBudgetGuard, getAiBudgetStatus } from '../api/ai_budget.js';
import { loadTelemetryMigration, openTelemetryStore } from '../api/ai-gateway-service/store.js';

const entry = ['--no-warnings', '--import', 'tsx', 'api/ai-gateway-service/main.ts'];
const migrations = loadTelemetryMigration({});

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(path: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [...entry, ...args], {
    env: { NODE_ENV: 'production', AI_GATEWAY_DB_PATH: path },
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.ifError(result.error);
  return result;
}

test('operator reconciliation prices a crashed attempt once in its original budget month', (t) => {
  const path = join(scratch(t), 'reconcile.sqlite');
  const store = openTelemetryStore(path, migrations);
  const caller = { subject: 'fixture-owner', workspace: 'fixture-workspace' };
  const budget = createAiDurableBudgetGuard(store.db, { AI_GATEWAY_MONTHLY_BUDGET_USD: '5' }, caller)!;
  const id = budget.reserve(1, {
    requestId: 'request-fixture', route: 'test-chat', promptVersion: 'v1', provider: 'fixture', model: 'fixture',
  });
  store.db.prepare('UPDATE ai_text_reservations SET created_at = ? WHERE id = ?').run('2025-08-01 00:00:01', id);
  store.close();
  assert.equal(run(path, 'ledger', 'reconcile-text', id, '0.25').status, 0);
  assert.equal(run(path, 'ledger', 'reconcile-text', id, '0.25').status, 1);
  const checked = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(checked.prepare('SELECT COUNT(*) AS n FROM ai_text_reservations').get()?.n, 0);
    const rows = checked.prepare('SELECT estimated_cost_usd, created_at, metadata_json FROM ai_run_telemetry').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].estimated_cost_usd, 0.25);
    assert.equal(rows[0].created_at, '2025-08-01 00:00:01');
    assert.deepEqual(JSON.parse(String(rows[0].metadata_json)), {
      cost_source: 'operator_reconciliation', request_id: 'request-fixture',
      subject: caller.subject, workspace_id: caller.workspace,
    });
  } finally {
    checked.close();
  }
});

test('operator reconciliation updates linked unpriced telemetry without adding another run', (t) => {
  const path = join(scratch(t), 'linked.sqlite');
  const store = openTelemetryStore(path, migrations);
  const caller = { subject: 'fixture-owner' };
  const budget = createAiDurableBudgetGuard(store.db, { AI_GATEWAY_MONTHLY_BUDGET_USD: '5' }, caller)!;
  const id = budget.reserve(1, {
    requestId: 'request-fixture', route: 'test-chat', promptVersion: 'v1', provider: 'fixture', model: 'fixture',
  });
  store.record({
    run_id: 'already-recorded', route: 'test-chat', prompt_version: 'v1', provider: 'fixture', model: 'fixture',
    input_tokens: null, output_tokens: null, total_tokens: null, token_budget: 128, latency_ms: 10,
    estimated_cost_usd: null, cache_hit: false, status: 'error', metadata: { subject: caller.subject },
  }, id);
  store.close();
  assert.equal(run(path, 'ledger', 'reconcile-text', id, '0.5').status, 0);
  const checked = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(checked.prepare('SELECT COUNT(*) AS n FROM ai_text_reservations').get()?.n, 0);
    const rows = checked.prepare('SELECT run_id, estimated_cost_usd, metadata_json FROM ai_run_telemetry').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].run_id, 'already-recorded');
    assert.equal(rows[0].estimated_cost_usd, 0.5);
    assert.deepEqual(JSON.parse(String(rows[0].metadata_json)), {
      subject: caller.subject, cost_source: 'operator_reconciliation',
    });
  } finally {
    checked.close();
  }
});

test('SPEC-006 AC-01 production refuses a missing ledger before opening a listener or creating it', (t) => {
  const path = join(scratch(t), 'missing.sqlite');
  const result = run(path);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /ledger/i);
  assert.equal(existsSync(path), false);
  assert.equal(run(':memory:').status, 1);
});

test('SPEC-006 AC-01 production rejects an unrelated database before applying migrations', (t) => {
  const path = join(scratch(t), 'other.sqlite');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE unrelated (id INTEGER)');
  db.close();

  assert.equal(run(path).status, 1);
  const reopened = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(reopened.prepare('SELECT name FROM sqlite_schema WHERE name = ?').get('ai_run_telemetry'), undefined);
  } finally {
    reopened.close();
  }
});

test('SPEC-006 AC-01 production starts with a ledger created by the prior version', { timeout: 10_000 }, async (t) => {
  const path = join(scratch(t), 'running.sqlite');
  openTelemetryStore(path, migrations).close();

  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  probe.close();
  await once(probe, 'close');

  const child = spawn(process.execPath, entry, {
    env: {
      NODE_ENV: 'production',
      AI_GATEWAY_DB_PATH: path,
      AI_GATEWAY_BIND_HOST: '127.0.0.1',
      PORT: String(port),
      API_TOKENS_JSON: JSON.stringify([{
        subject: 'fixture',
        token_hash: createHash('sha256').update('synthetic-startup-marker').digest('hex'),
        scopes: ['api:read'],
      }]),
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const stopped = once(child, 'exit');
  try {
    const marker = await Promise.race([
      once(child.stdout, 'data').then(([chunk]) => String(chunk)),
      stopped.then(([code]) => `terminated with ${code}`),
    ]);
    assert.match(marker, /"event":"ai_gateway.started"/);
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2_000) });
    assert.equal(response.status, 200);
    await response.json();
  } finally {
    child.kill();
    await stopped;
  }
});

test('SPEC-006 AC-02 an explicit init has owner-only permissions and refuses existing files or sidecars', (t) => {
  const dir = scratch(t);
  const path = join(dir, 'initialized.sqlite');
  assert.equal(run(path, 'ledger', 'init').status, 0);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(run(path, 'ledger', 'init').status, 1);
  const fresh = join(dir, 'sidecar.sqlite');
  writeFileSync(`${fresh}-wal`, 'synthetic orphan');
  assert.equal(run(fresh, 'ledger', 'init').status, 1);
  assert.equal(existsSync(fresh), false);
});

test('SPEC-006 AC-03 a live WAL backup restores the budget decision and media-job state', async (t) => {
  const dir = scratch(t);
  const live = join(dir, 'live #%.sqlite');
  const backup = join(dir, 'backup.sqlite');
  const restored = join(dir, 'recovered.sqlite');
  const budget = { AI_GATEWAY_MONTHLY_BUDGET_USD: '1', LLM_LAB_LEDGER_PATH: join(dir, 'unused.json') };
  assert.equal(run(live, 'ledger', 'init').status, 0);
  const source = openTelemetryStore(live, migrations);
  try {
    const textReservation = createAiDurableBudgetGuard(source.db, budget, { subject: 'fixture' })!.reserve(0.10, {
      requestId: 'snapshot-fixture', route: 'fixture', promptVersion: 'v1', provider: 'fixture', model: 'fixture',
    });
    const insert = source.db.prepare("INSERT INTO ai_run_telemetry (run_id, route, estimated_cost_usd) VALUES (?, 'fixture', ?)");
    insert.run('existing-charge', 1.25);
    source.db.exec(`INSERT INTO media_requests
      (id, subject_key, subject, kind, mode, route, status, reserved_usd, prompt_sha256, request_hash)
      VALUES ('open-request', 'fixture', 'fixture', 'image', 'single', 'media.image', 'queued', 0.04, 'fixture', 'fixture')`);
    const before = getAiBudgetStatus(source.db, budget);
    assert.equal(before.decision, 'deny');
    assert.equal(before.active_reserved_usd, 0.10);
    assert.equal(run(live, 'ledger', 'backup', backup).status, 0);
    insert.run('charge-after-snapshot', 0.40);
    assert.equal(run(restored, 'ledger', 'restore', backup).status, 0);
    assert.equal(run(restored, 'ledger', 'restore', backup).status, 1);
    assert.equal(run(live, 'ledger', 'backup', backup).status, 1);
    if (process.platform !== 'win32') {
      assert.equal(statSync(backup).mode & 0o777, 0o600);
      assert.equal(statSync(restored).mode & 0o777, 0o600);
    }
    const recovered = new DatabaseSync(restored, { readOnly: true });
    try {
      assert.deepEqual(getAiBudgetStatus(recovered, budget), before);
      await assert.rejects(createAiBudgetGuard(recovered, budget)!.reserve(0.01), AiBudgetError);
      assert.equal(recovered.prepare('SELECT reserved_usd FROM media_requests WHERE id = ?').get('open-request')?.reserved_usd, 0.04);
      assert.equal(recovered.prepare('SELECT reserved_usd FROM ai_text_reservations WHERE id = ?').get(textReservation)?.reserved_usd, 0.10);
    } finally {
      recovered.close();
    }
  } finally {
    source.close();
  }
});

test('SPEC-006 AC-04 invalid recovery input or arguments publish no ledger', (t) => {
  const dir = scratch(t);
  const broken = join(dir, 'corrupt.sqlite');
  const dest = join(dir, 'destination.sqlite');
  writeFileSync(broken, 'not a database');
  assert.equal(run(dest, 'ledger', 'restore', broken).status, 1);
  assert.equal(run(dest, 'ledger', 'restore').status, 1);
  const unknown = run(dest, 'unknown');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /"event":"ai_gateway.ledger_operation_failed"/);
  assert.equal(existsSync(dest), false);
});
