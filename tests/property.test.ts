/** Rules that must hold for any input: money, the ledger, the request limiter and token permissions. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { loadTelemetryMigration, openTelemetryStore, reconcileTextReservation, type TelemetryStore } from '../api/ai-gateway-service/store.js';
import { runLedgerCommand } from '../api/ai-gateway-service/ledger.js';
import { aiBudgetKey, createAiDurableBudgetGuard, getAiBudgetStatus } from '../api/ai_budget.js';
import { generateAi, type AiTelemetryEvent } from '../api/ai_gateway.js';
import { createAiRateLimiter, type AiRateLimitDecision } from '../api/ai_rate_limit.js';
import { createScopedTokenAuthenticator } from '../api/auth.js';
import { fakeProvider } from './fixtures/gateway.js';

const migration = loadTelemetryMigration({});
const IN_RATE = 0.001;
const OUT_RATE = 0.004;
const EPS = 1e-7;
// Never leaves this process: the provider is a stand-in and its host does not resolve.
const PROVIDER_VALUE = randomUUID();

const gatewayEnv = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: 'test',
  AI_GATEWAY_PROVIDER: 'openai-compatible',
  AI_GATEWAY_BASE_URL: 'https://provider.invalid/v1',
  AI_GATEWAY_API_KEY: PROVIDER_VALUE,
  AI_GATEWAY_MODEL: 'test-model',
  AI_GATEWAY_INPUT_USD_PER_1K: String(IN_RATE),
  AI_GATEWAY_OUTPUT_USD_PER_1K: String(OUT_RATE),
  LLM_LAB_LEDGER_PATH: '/nonexistent/gpu.jsonl',
  ...over,
});

const rows = (store: TelemetryStore, sql: string) => store.db.prepare(sql).all() as Array<Record<string, any>>;
const spent = (store: TelemetryStore) => Number(rows(store, 'SELECT COALESCE(SUM(estimated_cost_usd), 0) AS v FROM ai_run_telemetry')[0].v);
const held = (store: TelemetryStore) => Number(rows(store, 'SELECT COALESCE(SUM(reserved_usd), 0) AS v FROM ai_text_reservations')[0].v);

/** What the fake provider does with one call. Usage always stays within what was reserved for the call. */
const outcome = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('ok' as const), input: fc.integer({ min: 0, max: 30 }), output: fc.integer({ min: 0, max: 200 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom('429' as const, '500' as const, 'garbage' as const, 'no-usage' as const, 'offline' as const) }) },
);

function reply(o: { kind: string; input?: number; output?: number }) {
  if (o.kind === 'offline') throw new TypeError('fetch failed');
  if (o.kind === '429' || o.kind === '500') return new Response('{}', { status: Number(o.kind) });
  if (o.kind === 'garbage') return new Response('not json', { status: 200 });
  const usage = o.kind === 'ok' ? { prompt_tokens: o.input, completion_tokens: o.output, total_tokens: o.input! + o.output! } : undefined;
  return { model: 'test-model', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage };
}

test('property: concurrent calls never pass the monthly or the subject budget, and every admitted call is accounted for', async () => {
  const call = fc.record({ subject: fc.constantFrom('a', 'b'), outcome });
  await fc.assert(fc.asyncProperty(
    fc.array(call, { minLength: 1, maxLength: 14 }),
    fc.integer({ min: 0, max: 60 }), // monthly budget, in thousandths of a dollar
    fc.integer({ min: 0, max: 40 }), // subject a's own budget
    fc.constantFrom('bounded', 'unknown'),
    async (calls, monthly, own, policy) => {
      const env = gatewayEnv({
        AI_GATEWAY_MONTHLY_BUDGET_USD: String(monthly / 1000),
        AI_GATEWAY_SUBJECT_BUDGETS_JSON: JSON.stringify({ a: own / 1000 }),
        AI_GATEWAY_ERROR_COST_POLICY: policy,
      });
      const store = openTelemetryStore(':memory:', migration);
      const byMessage = new Map(calls.map((c, i) => [`call-${i}`, c.outcome]));
      const provider = fakeProvider((body) => reply(byMessage.get(body.messages.at(-1).content)!));
      try {
        const results = await Promise.all(calls.map(async (c, i) => {
          try {
            const done = await generateAi(
              { route: 'chat', prompt_version: 'v1', token_budget: 1000, max_output_tokens: 200, messages: [{ role: 'user', content: `call-${i}` }] },
              env,
              {
                durableBudgetGuard: createAiDurableBudgetGuard(store.db, env, { subject: c.subject }),
                recordTelemetry: (event, reservation) => store.record({ ...event, metadata: { ...event.metadata, subject: c.subject } }, reservation),
              },
            );
            return { call: c, telemetry: done.telemetry };
          } catch (error: any) {
            if (error.telemetry?.status === 'budget_exceeded') return { call: c, refused: true };
            return { call: c, telemetry: error.telemetry as AiTelemetryEvent };
          }
        }));
        const admitted = results.filter((r) => !r.refused);
        // A refused call never reached the provider and left no row.
        assert.equal(provider.bodies.length, admitted.length);
        assert.equal(rows(store, 'SELECT run_id FROM ai_run_telemetry').length, admitted.length);
        // A success costs exactly its tokens at the two rates.
        for (const r of admitted) {
          const o = r.call.outcome as { kind: string; input?: number; output?: number };
          if (o.kind === 'ok') assert.ok(Math.abs(r.telemetry!.estimated_cost_usd! - (o.input! * IN_RATE + o.output! * OUT_RATE) / 1000) < EPS);
        }
        assert.ok(spent(store) + held(store) <= monthly / 1000 + EPS, `monthly: ${spent(store)} + ${held(store)} > ${monthly / 1000}`);
        const a = rows(store, "SELECT COALESCE(SUM(estimated_cost_usd), 0) AS v FROM ai_run_telemetry WHERE json_extract(metadata_json, '$.subject') = 'a'")[0].v
          + rows(store, "SELECT COALESCE(SUM(reserved_usd), 0) AS v FROM ai_text_reservations WHERE subject_key = 'a'")[0].v;
        assert.ok(a <= own / 1000 + EPS, `subject a: ${a} > ${own / 1000}`);
        // A hold stays only for a call whose cost is unknown, and its row says so.
        const open = rows(store, `SELECT t.estimated_cost_usd AS cost, t.run_id AS run FROM ai_text_reservations h
          LEFT JOIN ai_run_telemetry t ON t.run_id = h.telemetry_run_id`);
        for (const h of open) assert.ok(h.run !== null && h.cost === null);
        assert.equal(open.length, rows(store, 'SELECT run_id FROM ai_run_telemetry WHERE estimated_cost_usd IS NULL').length);
      } finally {
        provider.restore();
        store.close();
      }
    },
  ), { numRuns: 200 });
});

const operation = fc.oneof(
  fc.record({ op: fc.constant('reserve' as const), amount: fc.integer({ min: 0, max: 500 }) }),
  fc.record({ op: fc.constantFrom('settle' as const, 'lose' as const, 'reconcile' as const, 'repeat' as const, 'stale' as const), amount: fc.integer({ min: 0, max: 500 }), pick: fc.nat() }),
);

test('property: the ledger never charges a hold twice and never drops one without a charge', async () => {
  const env = gatewayEnv({ AI_GATEWAY_MONTHLY_BUDGET_USD: '1000000', AI_GATEWAY_ERROR_COST_POLICY: 'bounded', LLM_LAB_ALLOW_UNMETERED_API: 'true' });
  await fc.assert(fc.property(fc.array(operation, { maxLength: 30 }), (ops) => {
    const store = openTelemetryStore(':memory:', migration);
    const guard = createAiDurableBudgetGuard(store.db, env, { subject: 'a' })!;
    const open = new Map<string, number>(); // hold id -> amount, no telemetry yet
    const unknown = new Map<string, number>(); // hold id -> amount, its cost was never reported
    const settled: AiTelemetryEvent[] = [];
    const closed: string[] = [];
    let charged = 0;
    let n = 0;
    const event = (cost: number | null): AiTelemetryEvent => ({
      run_id: `run-${n++}`, route: 'chat', prompt_version: 'v1', provider: 'openai', model: 'test-model', input_tokens: 1,
      output_tokens: 1, total_tokens: 2, token_budget: 100, latency_ms: 1, estimated_cost_usd: cost, cache_hit: false, status: 'success', metadata: {},
    });
    try {
      for (const o of ops) {
        const usd = o.amount / 10_000;
        if (o.op === 'reserve') {
          open.set(guard.reserve(usd, { requestId: `r${n++}`, route: 'chat', promptVersion: 'v1', provider: 'openai', model: 'test-model' }), usd);
          continue;
        }
        const ids = [...(o.op === 'reconcile' ? [...open, ...unknown] : open)].map(([id]) => id);
        if (o.op === 'settle' || o.op === 'lose') {
          if (!ids.length) continue;
          const id = ids[o.pick % ids.length];
          if (o.op === 'settle') {
            const e = event(usd);
            store.record(e, id);
            settled.push(e);
            closed.push(id);
            charged += usd;
          } else {
            store.record(event(null), id);
            unknown.set(id, open.get(id)!);
          }
          open.delete(id);
        } else if (o.op === 'reconcile') {
          if (!ids.length) continue;
          const id = ids[o.pick % ids.length];
          assert.equal(reconcileTextReservation(store.db, id, usd), true);
          assert.equal(reconcileTextReservation(store.db, id, usd), false, 'a second reconciliation changes nothing');
          open.delete(id);
          unknown.delete(id);
          closed.push(id);
          charged += usd;
        } else if (o.op === 'repeat') {
          if (settled.length) store.record(settled[o.pick % settled.length]);
        } else if (closed.length) {
          // A hold that is already gone cannot be settled again, and the failed attempt writes nothing.
          const before = [spent(store), rows(store, 'SELECT run_id FROM ai_run_telemetry').length];
          assert.throws(() => store.record(event(usd), closed[o.pick % closed.length]), /could not be matched/);
          assert.deepEqual([spent(store), rows(store, 'SELECT run_id FROM ai_run_telemetry').length], before);
        }
      }
      assert.ok(Math.abs(spent(store) - charged) < EPS, `spent ${spent(store)} != ${charged}`);
      const holds = [...open.values(), ...unknown.values()];
      assert.equal(rows(store, 'SELECT id FROM ai_text_reservations').length, holds.length);
      assert.ok(Math.abs(held(store) - holds.reduce((s, v) => s + v, 0)) < EPS);
      const status = getAiBudgetStatus(store.db, env);
      assert.ok(Math.abs(status.spent_usd! + status.active_reserved_usd - (spent(store) + held(store))) < EPS);
    } finally {
      store.close();
    }
  }), { numRuns: 200 });
});

test('property: backup then restore keeps every row and hold, and never replaces an existing file', async () => {
  const charge = fc.record({ cost: fc.option(fc.integer({ min: 0, max: 100000 }), { nil: null }), route: fc.stringMatching(/^[a-z]{1,8}$/), open: fc.boolean() });
  await fc.assert(fc.property(fc.array(charge, { maxLength: 12 }), (charges) => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-property-'));
    const at = (name: string) => ({ AI_GATEWAY_DB_PATH: join(dir, name) });
    const dump = (name: string) => {
      const store = openTelemetryStore(join(dir, name), migration, { requireExisting: true });
      try {
        return [rows(store, 'SELECT * FROM ai_run_telemetry ORDER BY id'), rows(store, 'SELECT * FROM ai_text_reservations ORDER BY id')];
      } finally {
        store.close();
      }
    };
    try {
      assert.equal(runLedgerCommand(['init'], at('live.sqlite')), 'init');
      const env = gatewayEnv({ AI_GATEWAY_MONTHLY_BUDGET_USD: '1000000', LLM_LAB_ALLOW_UNMETERED_API: 'true' });
      const store = openTelemetryStore(join(dir, 'live.sqlite'), migration);
      const guard = createAiDurableBudgetGuard(store.db, env, { subject: 'a', workspace: 'w' })!;
      charges.forEach((c, i) => {
        const id = guard.reserve(0.01, { requestId: `r${i}`, route: c.route, promptVersion: 'v1', provider: 'openai', model: 'm' });
        if (c.open) return;
        store.record({
          run_id: `run-${i}`, route: c.route, prompt_version: 'v1', provider: 'openai', model: 'm', input_tokens: 1, output_tokens: 1, total_tokens: 2,
          token_budget: 100, latency_ms: 1, estimated_cost_usd: c.cost === null ? null : c.cost / 1e6, cache_hit: false, status: 'success', metadata: {},
        }, id);
      });
      // The source is still open (write-ahead log not checkpointed) while it is backed up, as on the live service.
      runLedgerCommand(['backup', join(dir, 'snapshot.sqlite')], at('live.sqlite'));
      store.close();
      runLedgerCommand(['restore', join(dir, 'snapshot.sqlite')], at('restored.sqlite'));
      assert.deepEqual(dump('restored.sqlite'), dump('live.sqlite'));
      assert.throws(() => runLedgerCommand(['init'], at('live.sqlite')), /already exists/);
      assert.throws(() => runLedgerCommand(['backup', join(dir, 'snapshot.sqlite')], at('live.sqlite')), /already exists/);
      assert.throws(() => runLedgerCommand(['restore', join(dir, 'snapshot.sqlite')], at('live.sqlite')), /already exists/);
      assert.deepEqual(dump('restored.sqlite'), dump('live.sqlite'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }), { numRuns: 100 });
});

test('property: the limiter keeps every subject within its window and concurrency caps', async () => {
  const step = fc.record({ subject: fc.constantFrom('a', 'b', 'c'), after: fc.integer({ min: 0, max: 30_000 }), release: fc.nat(), finish: fc.boolean() });
  const caps = fc.record({ perMinute: fc.integer({ min: 1, max: 6 }), total: fc.integer({ min: 1, max: 4 }), a: fc.integer({ min: 1, max: 3 }), aPerMinute: fc.integer({ min: 1, max: 8 }) });
  await fc.assert(fc.property(caps, fc.array(step, { maxLength: 80 }), (cap, steps) => {
    const limiter = createAiRateLimiter({
      AI_GATEWAY_MAX_REQUESTS_PER_MINUTE: String(cap.perMinute),
      AI_GATEWAY_MAX_CONCURRENT_REQUESTS: String(cap.total),
      AI_GATEWAY_SUBJECT_LIMITS_JSON: JSON.stringify({ a: { max_concurrent_requests: cap.a, max_requests_per_minute: cap.aPerMinute } }),
    });
    const running: Array<{ subject: string; decision: AiRateLimitDecision }> = [];
    const windows = new Map<string, { start: number; seen: number; admitted: number }>();
    let now = 1_000_000;
    for (const s of steps) {
      now += s.after;
      if (s.finish && running.length) {
        const [done] = running.splice(s.release % running.length, 1);
        done.decision.release();
        done.decision.release(); // a second release frees nothing
      }
      let w = windows.get(s.subject);
      if (!w || now - w.start >= 60_000) windows.set(s.subject, w = { start: now, seen: 0, admitted: 0 });
      w.seen += 1;
      const perMinute = s.subject === 'a' ? cap.aPerMinute : cap.perMinute;
      const full = running.length >= cap.total || (s.subject === 'a' && running.filter((r) => r.subject === 'a').length >= cap.a);
      const decision = limiter.acquire(s.subject, now);
      assert.equal(decision.reason, w.seen > perMinute ? 'rate_limited' : full ? 'concurrency_limited' : 'allowed');
      if (decision.allowed) {
        running.push({ subject: s.subject, decision });
        w.admitted += 1;
      } else {
        // Waiting as told reaches the end of the window. Both ends are rounded to seconds, so it may say 61.
        const until = decision.reason === 'rate_limited' ? w.start + 60_000 : now + 1_000;
        assert.ok(now + decision.retryAfterSeconds * 1000 >= until && decision.retryAfterSeconds <= 61);
      }
      assert.ok(w.admitted <= perMinute);
      assert.equal(limiter.status().active_requests, running.length);
    }
  }), { numRuns: 500 });
});

test('property: a token opens exactly what its own entry grants, and only until it expires', async () => {
  const scope = fc.constantFrom('ai:generate', 'api:read', 'api:write', 'finance:read', 'finance:write', 'ai:probe');
  const entry = fc.record({ word: fc.stringMatching(/^[A-Za-z0-9]{8,20}$/), scopes: fc.uniqueArray(scope, { minLength: 1, maxLength: 3 }), expires: fc.constantFrom(null, -60_000, 3_600_000) });
  const entries = fc.uniqueArray(entry, { minLength: 1, maxLength: 5, selector: (e) => e.word });
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  await fc.assert(fc.property(entries, fc.nat(), scope, fc.string(), (list, pick, wanted, other) => {
    const auth = createScopedTokenAuthenticator(JSON.stringify(list.map((e, i) => ({
      subject: `s${i}`,
      token_hash: digest(e.word),
      scopes: e.scopes,
      ...(e.expires === null ? {} : { expires_at: new Date(Date.now() + e.expires).toISOString() }),
    }))));
    assert.equal(auth.configurationError, null);
    assert.equal(auth.tokenCount, list.length);
    const i = pick % list.length;
    const e = list[i];
    const granted = e.scopes.includes(wanted) || (wanted === 'api:read' && e.scopes.includes('api:write')) || (wanted === 'finance:read' && e.scopes.includes('finance:write'));
    const present = (value: string) => auth.authenticate({ headers: { authorization: ['Bearer', value].join(' ') } }, wanted);
    const result = present(e.word);
    const alive = e.expires !== -60_000;
    assert.equal(result.authorized, alive && granted);
    assert.equal(result.status, alive && granted ? undefined : alive ? 403 : 401);
    assert.equal(result.subject, `s${i}`);
    // Anything that is not one of the values opens nothing, the stored hash included.
    for (const bad of [other, `${e.word}x`, e.word.slice(1), digest(e.word)]) {
      if (list.some((x) => x.word === bad.trim())) continue;
      const refused = present(bad);
      assert.deepEqual([refused.authorized, refused.subject, refused.status], [false, null, 401]);
    }
    assert.equal(aiBudgetKey({ subject: `s${i}` }), `s${i}`);
  }), { numRuns: 300 });
});
