// Every money rule of the budget: what is refused and why, exactly at the limit and just over it, and what the
// status says. A real SQLite ledger in memory and a GPU ledger file; every amount and name is made up.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import {
  aiBudgetKey, AiBudgetError, checkMediaBudget, createAiBudgetGuard, createAiDurableBudgetGuard,
  getAiBudgetStatus, subjectBudgetConfigError,
} from '../api/ai_budget.js';

const dir = mkdtempSync(join(tmpdir(), 'ai-budget-rules-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const gpuFile = (lines: unknown[]) => {
  const path = join(dir, `gpu-${++files}.jsonl`);
  writeFileSync(path, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
  return path;
};

function ledger(tables = ['telemetry', 'text', 'media']) {
  const db = new DatabaseSync(':memory:');
  if (tables.includes('telemetry')) db.exec('CREATE TABLE ai_run_telemetry (estimated_cost_usd, provider TEXT, created_at TEXT, route TEXT, metadata_json TEXT)');
  if (tables.includes('text')) db.exec('CREATE TABLE ai_text_reservations (id TEXT, request_id TEXT, route TEXT, prompt_version TEXT, provider TEXT, model TEXT, subject_key TEXT, subject TEXT, workspace TEXT, reserved_usd REAL)');
  if (tables.includes('media')) db.exec('CREATE TABLE media_attempts (reserved_usd REAL, status TEXT, subject_key TEXT)');
  return db;
}
const spend = (db: DatabaseSync, usd: number | null, { subject = 'ann', workspace = '', route = 'chat', provider = 'p' as string | null, at = new Date() } = {}) =>
  db.prepare('INSERT INTO ai_run_telemetry VALUES (?, ?, ?, ?, ?)').run(usd, provider, at.toISOString().slice(0, 19).replace('T', ' '), route, JSON.stringify({ subject, ...(workspace && { workspace_id: workspace }) }));
const textHold = (db: DatabaseSync, usd: number, key = 'ann') => db.prepare('INSERT INTO ai_text_reservations (subject_key, reserved_usd) VALUES (?, ?)').run(key, usd);
const mediaHold = (db: DatabaseSync, usd: number, status = 'queued', key = 'ann') => db.prepare('INSERT INTO media_attempts VALUES (?, ?, ?)').run(usd, status, key);

const env = (more: Record<string, string> = {}): NodeJS.ProcessEnv => ({ LLM_LAB_LEDGER_PATH: join(dir, 'none.jsonl'), LLM_LAB_MONTHLY_BUDGET_USD: '10', ...more });
const reason = (run: () => unknown) => {
  try { run(); } catch (error) { assert.ok(error instanceof AiBudgetError, String(error)); assert.equal(error.name, 'AiBudgetError'); return error.reason; }
  return 'admitted';
};
const refusal = (run: () => Promise<unknown>) => run().then(() => 'admitted', (error) => error.reason as string);
const attempt = { requestId: 'r1', route: 'chat', promptVersion: 'v1', provider: 'p', model: 'm' };
const month = new Date().toISOString().slice(0, 7);

test('a setting that cannot be read stops everything with its own reason, and says so in the status', () => {
  const cases: [Record<string, string>, string][] = [
    [{ LLM_LAB_MONTHLY_BUDGET_USD: '-1' }, 'invalid_budget'],
    [{ LLM_LAB_MONTHLY_BUDGET_USD: 'ten' }, 'invalid_budget'],
    [{ AI_SUBSCRIPTION_MONTHLY_USD: '-1' }, 'invalid_subscription_cost'],
    [{ LLM_LAB_SUBSCRIPTION_MONTHLY_USD: 'x' }, 'invalid_subscription_cost'],
    [{ AI_STORAGE_MONTHLY_USD: '-0.01' }, 'invalid_storage_cost'],
    [{ LLM_LAB_STORAGE_MONTHLY_USD: 'x' }, 'invalid_storage_cost'],
    [{ LLM_LAB_HARD_STOP_RATIO: '0' }, 'invalid_hard_stop_ratio'],
    [{ LLM_LAB_HARD_STOP_RATIO: '1.01' }, 'invalid_hard_stop_ratio'],
    [{ LLM_LAB_HARD_STOP_RATIO: '-1' }, 'invalid_hard_stop_ratio'],
    [{ LLM_LAB_HARD_STOP_RATIO: 'x' }, 'invalid_hard_stop_ratio'],
  ];
  for (const [more, why] of cases) {
    const db = ledger();
    assert.equal(reason(() => createAiBudgetGuard(db, env(more))), why);
    assert.deepEqual(getAiBudgetStatus(db, env(more)), {
      contract: 'solo-empire.llm-lab-budget.v1', configured: true, period: month, budget_usd: null, hard_stop_ratio: 1,
      effective_budget_usd: null, spent_usd: null, committed_usd: null, subscription_monthly_usd: null, storage_monthly_usd: null,
      active_reserved_usd: 0, remaining_usd: null, unknown_cost_events: null, decision: 'deny', reason: why,
    });
    assert.deepEqual(checkMediaBudget(db, env(more), { subject: 'ann' }, 1), { ok: false, reason: why });
  }
});

test('with no budget nothing is guarded, and the fixed costs are still reported', () => {
  const none = { LLM_LAB_MONTHLY_BUDGET_USD: '', AI_SUBSCRIPTION_MONTHLY_USD: '2', AI_STORAGE_MONTHLY_USD: '1', LLM_LAB_HARD_STOP_RATIO: '0.5' };
  const db = ledger();
  assert.equal(createAiBudgetGuard(db, none), undefined);
  assert.equal(createAiDurableBudgetGuard(db, none, { subject: 'ann' }), undefined);
  assert.deepEqual(getAiBudgetStatus(db, none), {
    contract: 'solo-empire.llm-lab-budget.v1', configured: false, period: month, budget_usd: null, hard_stop_ratio: 0.5,
    effective_budget_usd: null, spent_usd: null, committed_usd: 3, subscription_monthly_usd: 2, storage_monthly_usd: 1,
    active_reserved_usd: 0, remaining_usd: null, unknown_cost_events: null, decision: 'unconfigured', reason: 'monthly_budget_not_configured',
  });
  // The older names of the settings are read too.
  assert.equal(getAiBudgetStatus(db, { AI_GATEWAY_MONTHLY_BUDGET_USD: '4', LLM_LAB_LEDGER_PATH: env().LLM_LAB_LEDGER_PATH }).budget_usd, 4);
});

test('the status adds up spend, fixed costs and every hold of this month', () => {
  const db = ledger();
  spend(db, 1);
  spend(db, 100, { at: new Date(Date.UTC(2020, 0, 1)) });
  spend(db, null, { provider: null });
  textHold(db, 0.5);
  mediaHold(db, 0.25, 'leased');
  mediaHold(db, 0.25, 'submit_started');
  mediaHold(db, 0.25, 'submitted');
  mediaHold(db, 9, 'succeeded');
  assert.deepEqual(getAiBudgetStatus(db, env({ AI_SUBSCRIPTION_MONTHLY_USD: '2', AI_STORAGE_MONTHLY_USD: '1', LLM_LAB_HARD_STOP_RATIO: '0.9' })), {
    contract: 'solo-empire.llm-lab-budget.v1', configured: true, period: month, budget_usd: 10, hard_stop_ratio: 0.9,
    effective_budget_usd: 9, spent_usd: 1, committed_usd: 3, subscription_monthly_usd: 2, storage_monthly_usd: 1,
    active_reserved_usd: 1.25, remaining_usd: 3.75, unknown_cost_events: 0, decision: 'allow', reason: 'within_budget',
  });
});

test('the reason for a denial is the first rule broken', () => {
  const at = (more: Record<string, string>, fill?: (db: DatabaseSync) => void) => {
    const db = ledger();
    fill?.(db);
    const s = getAiBudgetStatus(db, env(more));
    return `${s.decision} ${s.reason}`;
  };
  assert.equal(at({ AI_SUBSCRIPTION_MONTHLY_USD: '11' }), 'deny subscription_exceeds_monthly_budget');
  assert.equal(at({ AI_STORAGE_MONTHLY_USD: '11' }), 'deny storage_exceeds_monthly_budget');
  assert.equal(at({ AI_SUBSCRIPTION_MONTHLY_USD: '6', AI_STORAGE_MONTHLY_USD: '6' }), 'deny fixed_commitments_exceed_monthly_budget');
  assert.equal(at({ AI_SUBSCRIPTION_MONTHLY_USD: '10' }), 'allow within_budget');
  assert.equal(at({ AI_STORAGE_MONTHLY_USD: '10' }), 'allow within_budget');
  assert.equal(at({ AI_SUBSCRIPTION_MONTHLY_USD: '4', AI_STORAGE_MONTHLY_USD: '6' }), 'allow within_budget');
  assert.equal(at({}, (db) => spend(db, null)), 'deny unmetered_api_events');
  for (const yes of ['1', 'true', ' YES ', 'on']) assert.equal(at({ LLM_LAB_ALLOW_UNMETERED_API: yes }, (db) => spend(db, null)), 'allow within_budget', yes);
  assert.equal(at({ LLM_LAB_ALLOW_UNMETERED_API: 'no' }, (db) => spend(db, null)), 'deny unmetered_api_events');
  assert.equal(at({}, (db) => spend(db, 10)), 'allow within_budget');
  assert.equal(at({}, (db) => spend(db, 10.00000001)), 'deny monthly_budget_exceeded');
});

test('a ledger that cannot be read means unavailable, never free', () => {
  for (const [db, why] of [[ledger([]), 'cost_signal_unavailable'], [ledger(['telemetry', 'text']), 'allow'], [ledger(['telemetry', 'media']), 'allow']] as const) {
    const s = getAiBudgetStatus(db, env());
    assert.equal(why === 'allow' ? s.decision : s.reason, why);
  }
  const bad = ledger();
  textHold(bad, -1);
  const s = getAiBudgetStatus(bad, env({ AI_SUBSCRIPTION_MONTHLY_USD: '1', LLM_LAB_HARD_STOP_RATIO: '0.8' }));
  assert.deepEqual(
    [s.configured, s.decision, s.reason, s.budget_usd, s.effective_budget_usd, s.spent_usd, s.committed_usd, s.remaining_usd],
    [true, 'unavailable', 'cost_signal_unavailable', 10, 8, null, 1, null],
  );
  const brokenMedia = ledger(['telemetry', 'text']);
  brokenMedia.exec('CREATE TABLE media_attempts (other)');
  assert.equal(reason(() => getAiBudgetStatus(brokenMedia, env())), 'cost_signal_unavailable');
  const brokenText = ledger(['telemetry', 'media']);
  brokenText.exec('CREATE TABLE ai_text_reservations (other)');
  assert.equal(getAiBudgetStatus(brokenText, env()).reason, 'cost_signal_unavailable');
});

test('GPU sessions count for the part of this month they ran, and hold the rest of their time', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T12:00:00Z') });
  const gpu = (lines: unknown[]) => getAiBudgetStatus(ledger(), env({ LLM_LAB_MONTHLY_BUDGET_USD: '1000', LLM_LAB_LEDGER_PATH: gpuFile(lines) }));
  const start = (id: string, started_at: string, more: Record<string, unknown> = {}) => ({ event: 'session_started', session_id: id, started_at, gpu_hourly_usd: 2, gpu_count: 3, max_hours: 4, ...more });
  const stop = (id: string, stopped_at: string, actual_cost_usd: unknown) => ({ event: 'session_stopped', session_id: id, stopped_at, actual_cost_usd });

  const running = gpu([start('a', '2026-06-15T11:00:00Z')]);
  assert.deepEqual([running.spent_usd, running.active_reserved_usd, running.reason], [6, 18, 'within_budget']);
  const late = gpu([start('a', '2026-06-15T08:00:00Z')]);
  assert.deepEqual([late.spent_usd, late.active_reserved_usd, late.decision, late.reason], [24, 0, 'deny', 'gpu_session_overdue']);
  // Half of this stopped session was last month.
  assert.equal(gpu([start('b', '2026-05-31T23:00:00Z'), stop('b', '2026-06-01T01:00:00Z', 8)]).spent_usd, 4);
  assert.equal(gpu([start('c', '2026-06-02T00:00:00Z'), stop('c', '2026-06-02T00:00:00Z', 5)]).spent_usd, 5);
  assert.equal(gpu([start('c', '2026-06-01T00:00:00Z'), stop('c', '2026-06-01T00:00:00Z', 5)]).spent_usd, 5);
  assert.equal(gpu([start('c', '2026-07-01T00:00:00Z'), stop('c', '2026-07-01T00:00:00Z', 5)]).spent_usd, 0);
  assert.equal(gpu([start('c', '2026-05-01T00:00:00Z'), stop('c', '2026-05-01T00:00:00Z', 5)]).spent_usd, 0);
  assert.equal(gpu([start('d', '2026-06-02T00:00:00Z', { gpu_count: 64 }), stop('d', '2026-06-02T01:00:00Z', 0)]).decision, 'allow');

  const broken: unknown[][] = [
    ['not json'],
    [{ event: 'session_started' }],
    [{ session_id: 'x', event: 'other' }],
    [start('a', 'never')],
    [start('a', '2026-06-15T11:00:00Z', { gpu_hourly_usd: 0 })],
    [start('a', '2026-06-15T11:00:00Z', { max_hours: 0 })],
    [start('a', '2026-06-15T11:00:00Z', { max_hours: 'x' })],
    [start('a', '2026-06-15T11:00:00Z', { gpu_count: 0 })],
    [start('a', '2026-06-15T11:00:00Z', { gpu_count: 1.5 })],
    [start('a', '2026-06-15T11:00:00Z', { gpu_count: 65 })],
    [start('a', '2026-06-15T11:00:00Z'), start('a', '2026-06-15T11:00:00Z')],
    [stop('a', '2026-06-15T11:00:00Z', 1)],
    [start('a', '2026-06-15T11:00:00Z'), stop('a', '2026-06-15T11:30:00Z', null)],
    [start('a', '2026-06-15T11:00:00Z'), stop('a', '2026-06-15T11:30:00Z', 'x')],
    [start('a', '2026-06-15T11:00:00Z'), stop('a', '2026-06-15T11:30:00Z', -1)],
    [start('a', '2026-06-15T11:00:00Z'), stop('a', 'never', 1)],
    [start('a', '2026-06-15T11:00:00Z'), stop('a', '2026-06-15T10:00:00Z', 1)],
  ];
  for (const lines of broken) {
    const s = gpu(lines);
    assert.deepEqual([s.decision, s.reason, s.spent_usd], ['unavailable', 'gpu_cost_signal_unavailable', null], JSON.stringify(lines));
    assert.ok((s.unknown_cost_events ?? 0) >= 1);
  }
  // A ledger path that is a folder cannot be read.
  assert.equal(getAiBudgetStatus(ledger(), env({ LLM_LAB_LEDGER_PATH: dir })).reason, 'gpu_cost_signal_unavailable');
});

test('the shared budget admits up to the limit exactly and nothing over it', async () => {
  const db = ledger();
  spend(db, 4);
  const guard = createAiBudgetGuard(db, env())!;
  assert.equal(await refusal(() => guard.reserve(-0.1)), 'invalid_cost_estimate');
  assert.equal(await refusal(() => guard.reserve(Number.NaN)), 'invalid_cost_estimate');
  assert.equal(await refusal(() => guard.reserve(null)), 'unmetered_request');
  assert.equal(await refusal(() => guard.reserve(6.00000002)), 'request_would_exceed_monthly_budget');
  const first = await guard.reserve(5);
  const second = await guard.reserve(1);
  assert.equal(await refusal(() => guard.reserve(0.001)), 'request_would_exceed_monthly_budget');
  second();
  second();
  assert.equal(getAiBudgetStatus(db, env()).active_reserved_usd, 5);
  first();
  const free = createAiBudgetGuard(db, env({ LLM_LAB_ALLOW_UNMETERED_API: 'true' }))!;
  (await free.reserve(null))();
  spend(db, 7);
  assert.equal(await refusal(() => guard.reserve(0)), 'monthly_budget_exceeded');
});

test("a subject's own budget is its own, with its holds counted and given back", async () => {
  const limits = (more: Record<string, string> = {}) => ({ LLM_LAB_LEDGER_PATH: env().LLM_LAB_LEDGER_PATH, AI_GATEWAY_SUBJECT_BUDGETS_JSON: JSON.stringify({ ann: 3, 'shop:ann': 1 }), ...more });
  assert.equal(aiBudgetKey({ subject: 'ann' }), 'ann');
  assert.equal(aiBudgetKey({ subject: 'ann', workspace: 'shop' }), 'shop:ann');
  const db = ledger();
  spend(db, 1);
  spend(db, 0.5, { workspace: 'shop' });
  spend(db, 50, { subject: 'bob' });
  textHold(db, 0.5);
  mediaHold(db, 0.5);
  assert.equal(createAiBudgetGuard(db, limits(), { subject: 'bob' }), undefined);
  assert.equal(createAiBudgetGuard(db, limits()), undefined);
  const guard = createAiBudgetGuard(db, limits(), { subject: 'ann' })!;
  assert.equal(await refusal(() => guard.reserve(-1)), 'invalid_cost_estimate');
  assert.equal(await refusal(() => guard.reserve(Number.POSITIVE_INFINITY)), 'invalid_cost_estimate');
  assert.equal(await refusal(() => guard.reserve(null)), 'unmetered_request');
  assert.equal(await refusal(() => guard.reserve(1.01)), 'request_would_exceed_subject_budget');
  const release = await guard.reserve(1);
  assert.equal(await refusal(() => guard.reserve(0.01)), 'request_would_exceed_subject_budget');
  release();
  release();
  (await guard.reserve(1))();
  spend(db, null);
  assert.equal(await refusal(() => guard.reserve(0)), 'unmetered_api_events');
  assert.equal(await refusal(() => createAiBudgetGuard(db, limits({ LLM_LAB_ALLOW_UNMETERED_API: '1' }), { subject: 'ann' })!.reserve(null)), 'admitted');
  assert.equal(await refusal(() => createAiBudgetGuard(ledger([]), limits(), { subject: 'ann' })!.reserve(0)), 'cost_signal_unavailable');

  // When the subject's budget says no, the shared budget gets its hold back.
  const both = ledger();
  const guarded = createAiBudgetGuard(both, limits({ LLM_LAB_MONTHLY_BUDGET_USD: '10' }), { subject: 'ann' })!;
  assert.equal(await refusal(() => guarded.reserve(4)), 'request_would_exceed_subject_budget');
  assert.equal(getAiBudgetStatus(both, env()).active_reserved_usd, 0);
  const held = await guarded.reserve(2);
  assert.equal(getAiBudgetStatus(both, env()).active_reserved_usd, 2);
  held();
  assert.equal(getAiBudgetStatus(both, env()).active_reserved_usd, 0);
});

test('a subject budget that cannot be read is refused at start and at use', () => {
  for (const raw of ['{', '[]', '7', 'null', '{"a b":1}', '{"-a":1}', '{"ann":"1"}', '{"ann":-1}', '{"ann":1e999}']) {
    assert.equal(subjectBudgetConfigError({ AI_GATEWAY_SUBJECT_BUDGETS_JSON: raw }), 'AI_GATEWAY_SUBJECT_BUDGETS_JSON is invalid', raw);
    assert.equal(reason(() => createAiBudgetGuard(ledger(), env({ AI_GATEWAY_SUBJECT_BUDGETS_JSON: raw }))), 'invalid_subject_budget');
  }
  for (const raw of ['', '  ', '{}', '{"shop:ann":0}']) assert.equal(subjectBudgetConfigError({ AI_GATEWAY_SUBJECT_BUDGETS_JSON: raw }), null, raw);
});

test('the durable hold is written only when both budgets admit it', () => {
  const db = ledger();
  const settings = env({ AI_GATEWAY_SUBJECT_BUDGETS_JSON: '{"shop:ann":2}' });
  const guard = createAiDurableBudgetGuard(db, settings, { subject: 'ann', workspace: 'shop' })!;
  const id = guard.reserve(1.5, attempt);
  assert.deepEqual({ ...db.prepare('SELECT * FROM ai_text_reservations').get() }, {
    id, request_id: 'r1', route: 'chat', prompt_version: 'v1', provider: 'p', model: 'm', subject_key: 'shop:ann', subject: 'ann', workspace: 'shop', reserved_usd: 1.5,
  });
  assert.equal(reason(() => guard.reserve(1, attempt)), 'request_would_exceed_subject_budget');
  assert.equal(reason(() => guard.reserve(9, attempt)), 'request_would_exceed_monthly_budget');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_text_reservations').get()!.n, 1);
  // Only one of the two budgets set.
  const shared = createAiDurableBudgetGuard(ledger(), env({ LLM_LAB_ALLOW_UNMETERED_API: '1' }), { subject: 'ann' })!;
  assert.ok(shared.reserve(null, attempt));
  const own = createAiDurableBudgetGuard(ledger(), { AI_GATEWAY_SUBJECT_BUDGETS_JSON: '{"ann":1}' }, { subject: 'ann' })!;
  assert.equal(reason(() => own.reserve(2, attempt)), 'request_would_exceed_subject_budget');
  assert.ok(own.reserve(1, attempt));
  assert.equal(reason(() => createAiDurableBudgetGuard(ledger(['telemetry', 'media']), env(), { subject: 'ann' })!.reserve(1, attempt)), 'cost_signal_unavailable');
});

test('media is admitted only under its own cap, the shared budget and the subject budget together', () => {
  const ann = { subject: 'ann' };
  const cap = (more: Record<string, string> = {}) => env({ AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '5', ...more });
  const check = (db: DatabaseSync, settings: NodeJS.ProcessEnv, usd: number) => {
    const r = checkMediaBudget(db, settings, ann, usd);
    return r.ok ? 'ok' : r.reason;
  };
  const db = ledger();
  spend(db, 2, { route: 'media.image' });
  spend(db, 1, { route: 'chat', subject: 'bob' });
  mediaHold(db, 1, 'queued', 'bob');
  assert.equal(check(db, cap(), -1), 'invalid_cost_estimate');
  assert.equal(check(db, cap(), Number.NaN), 'invalid_cost_estimate');
  assert.equal(check(db, env(), 1), 'media_budget_not_configured');
  assert.equal(check(db, cap({ AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '-1' }), 1), 'media_budget_not_configured');
  assert.equal(check(db, cap(), 2), 'ok');
  assert.equal(check(db, cap(), 2.01), 'request_would_exceed_media_budget');
  // Shared budget: 10 - 3 spent - 1 held = 6 left.
  assert.equal(check(db, cap({ AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '100' }), 6), 'ok');
  assert.equal(check(db, cap({ AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '100' }), 6.01), 'request_would_exceed_monthly_budget');
  assert.equal(check(db, cap({ AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '100', AI_SUBSCRIPTION_MONTHLY_USD: '1' }), 6), 'request_would_exceed_monthly_budget');
  // Ann's own budget of 4: 2 already spent, 0.5 held for text.
  textHold(db, 0.5);
  const own = cap({ AI_GATEWAY_SUBJECT_BUDGETS_JSON: '{"ann":4}' });
  assert.equal(check(db, own, 1.5), 'ok');
  assert.equal(check(db, own, 1.51), 'request_would_exceed_subject_budget');
  mediaHold(db, 0.5);
  assert.equal(check(db, own, 1.01), 'request_would_exceed_subject_budget');
  // No shared budget: the cap and the subject budget still hold.
  assert.equal(check(db, { ...own, LLM_LAB_MONTHLY_BUDGET_USD: '' }, 1.01), 'request_would_exceed_subject_budget');
  assert.equal(check(db, { ...own, LLM_LAB_MONTHLY_BUDGET_USD: '' }, 1), 'ok');
  spend(db, null);
  assert.equal(check(db, { ...own, LLM_LAB_MONTHLY_BUDGET_USD: '' }, 0.1), 'unmetered_api_events');
  assert.equal(check(db, { ...own, LLM_LAB_MONTHLY_BUDGET_USD: '', LLM_LAB_ALLOW_UNMETERED_API: '1' }, 0.1), 'ok');
  assert.equal(check(db, cap(), 0.1), 'unmetered_api_events');
  assert.equal(check(ledger([]), cap(), 1), 'cost_signal_unavailable');
});
