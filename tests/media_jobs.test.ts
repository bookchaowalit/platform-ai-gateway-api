// SPEC-003 P1a jobs core: AC-03, AC-06, AC-07, AC-08, AC-12, AC-16 and the §4.7 rules.
// In-memory SQLite, fake queue, controllable clock. No network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTelemetryMigration, openTelemetryStore, type TelemetryStore } from '../api/ai-gateway-service/store.js';
import { createAiBudgetGuard } from '../api/ai_budget.js';
import { parsePayloadKeys, queueMessageSignature, refMac, type SignedQueueMessage } from '../api/media/crypto.js';
import { createMediaJobs, type MediaJobs, type MediaJobsDeps } from '../api/media/jobs.js';
import { MEDIA_GENERATION_REGISTRY_SCHEMA, type MediaGenerationRegistry } from '../api/media/registry.js';
import { SharedAdmissionError, type AiAttemptAdmission } from '../api/ai_shared_admission.js';

const QUEUE_KEY = 'MARKER_queue_key_for_tests_only_32b';
const PAYLOAD_KEYS = parsePayloadKeys(JSON.stringify({ current: 'k1', keys: { k1: Buffer.alloc(32, 7).toString('base64') } }));
const PROMPT = 'a red square on white MARKER_PROMPT_TEXT';

function registry(): MediaGenerationRegistry {
  return {
    schema_version: MEDIA_GENERATION_REGISTRY_SCHEMA,
    updated_at: '2026-11-11',
    policy: { max_evaluation_age_days: 60, external_privacy_classes: ['public', 'internal'], fallback_depth: 0, lease_wait_max_ms: 1_800_000, job_timeout_ms: 1_800_000 },
    providers: {
      'vendor-a': { adapter: 'fake-sync', credential_env: 'VENDOR_A_KEY', max_concurrent: 1, max_in_flight: 2, rpm: 30, webhook: false, output_hosts: [], privacy_classes: ['public', 'internal'], terms_checked_at: '2026-11-11' },
    },
    models: {
      'a-photo': {
        provider: 'vendor-a', provider_model: 'photo-1', kind: 'image', enabled: true,
        capabilities: { aspects: ['1:1'], resolutions: ['standard'], references: 0, max_n: 4 },
        param_map: { aspect: { '1:1': { size: '1024x1024' } }, resolution: { standard: { quality: 'medium' } } },
        extra_params: { seed: { type: 'integer', min: 0, max: 100 } },
        pricing: { unit: 'image', cost_source: 'registry', cancel_policy: 'free', usd: { '1:1|standard': 0.04 }, source: 'https://vendor-a.example/pricing', checked_at: '2026-11-11' },
        own_eval: null,
      },
    },
    profiles: { 'social-photo': { kind: 'image', defaults: { aspect: '1:1', resolution: 'standard' }, models: ['a-photo'] } },
  };
}

interface Harness {
  jobs: MediaJobs;
  store: TelemetryStore;
  sent: SignedQueueMessage[];
  clock: { now: number };
  failEnqueue: { value: boolean };
  env: NodeJS.ProcessEnv;
}

function harness(env: NodeJS.ProcessEnv = {}, overrides: Partial<MediaJobsDeps> = {}): Harness {
  assert.ok(PAYLOAD_KEYS.ok);
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  const sent: SignedQueueMessage[] = [];
  const clock = { now: Date.parse('2026-11-11T10:00:00Z') };
  const failEnqueue = { value: false };
  const fullEnv: NodeJS.ProcessEnv = {
    AI_GATEWAY_MEDIA_ENABLED: 'true',
    AI_GATEWAY_MEDIA_PROVIDERS: 'vendor-a',
    AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '10',
    AI_GATEWAY_MEDIA_SUBJECT_HASH_KEY: 'MARKER_subject_hash_key',
    ...env,
  };
  const jobs = createMediaJobs({
    db: store.db,
    record: (event) => store.record(event),
    registry: registry(),
    env: fullEnv,
    payloadKeys: PAYLOAD_KEYS.keys,
    queueKey: QUEUE_KEY,
    now: () => new Date(clock.now),
    enqueue: async (message) => {
      if (failEnqueue.value) throw new Error('queue down');
      sent.push(message);
    },
    ...overrides,
  });
  return { jobs, store, sent, clock, failEnqueue, env: fullEnv };
}

const caller = { subject: 'client-a' };
const body = (extra: Record<string, unknown> = {}) => ({
  kind: 'image', mode: 'single', profile: 'social-photo', prompt: PROMPT, n: 1, route: 'portfolio.hero', privacy_class: 'internal', ...extra,
});

async function startLease(h: Harness, index = 0) {
  const message = h.sent[index];
  return h.jobs.lease(message.attempt_id, { reason: message.reason, dispatch_no: message.dispatch_no, sig: message.sig });
}

function attemptRow(h: Harness, id: string) {
  return h.store.db.prepare('SELECT * FROM media_attempts WHERE id = ?').get(id) as Record<string, unknown>;
}

// ---------------------------------------------------------------- AC-03

test('SPEC-003 AC-03 rejects invalid requests before anything is written', async () => {
  const h = harness();
  const cases: Array<[Record<string, unknown>, number]> = [
    [body({ prompt: '' }), 400],
    [body({ prompt: 'x'.repeat(4001) }), 400],
    [body({ kind: 'audio' }), 400],
    [body({ mode: 'batch' }), 400],
    [body({ models: ['a-photo'] }), 400],
    [{ ...body(), profile: undefined }, 400],
    [body({ profile: undefined, models: ['ghost'] }), 400],
    [body({ n: 9 }), 400],
    [body({ aspect: '21:9' }), 400],
    [body({ params: { temperature: 1 } }), 400],
    [body({ params: { seed: 101 } }), 400],
    [body({ extra_field: true }), 400],
    [body({ route: 'Bad Route!' }), 400],
    [body({ privacy_class: 'private' }), 403],
    [body({ privacy_class: 'restricted' }), 403],
    [body({ format: 'gif' }), 400],
  ];
  for (const [request, status] of cases) {
    const result = await h.jobs.create(caller, request, {});
    assert.equal(result.status, status, JSON.stringify(request).slice(0, 120));
  }
  assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM media_requests').get() as { n: number }).n, 0);
  assert.equal(h.sent.length, 0);
});

test('SPEC-003 AC-01 media is off until enabled, capped and a provider is available', async () => {
  for (const env of [
    { AI_GATEWAY_MEDIA_ENABLED: '' },
    { AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '' },
    { AI_GATEWAY_MEDIA_PROVIDERS: '' },
    { AI_GATEWAY_MEDIA_SUBJECT_HASH_KEY: '' },
  ]) {
    const h = harness(env);
    const result = await h.jobs.create(caller, body(), {});
    assert.equal(result.status, 503, JSON.stringify(env));
    assert.equal((result.body as { error: string }).error, 'media_disabled');
  }
});

test('SPEC-003 AC-04 no routable model is a 422 no_route with caller-facing reasons', async () => {
  const h = harness({ AI_GATEWAY_MEDIA_SUBJECT_MODELS_JSON: JSON.stringify({ 'client-a': [] }) });
  const result = await h.jobs.create(caller, body(), {});
  assert.equal(result.status, 422);
  assert.equal((result.body as { error: string }).error, 'no_route');
  assert.deepEqual((result.body as { routing: { skipped: unknown[] } }).routing.skipped, [{ model_id: 'a-photo', reason: 'subject_not_allowed' }]);
  const unavailable = harness({ AI_GATEWAY_MEDIA_PROVIDERS: 'vendor-z' });
  // vendor-z is not in the registry, so media is not usable at all.
  assert.equal((await unavailable.jobs.create(caller, body(), {})).status, 503);
});

// ---------------------------------------------------------------- AC-06 / AC-07

test('SPEC-003 AC-07 create writes request, payload and pending attempt in one go, then dispatches', async () => {
  const h = harness();
  const result = await h.jobs.create(caller, body({ params: { seed: 7 } }), {});
  assert.equal(result.status, 202);
  const created = result.body as { id: string; status: string; reserved_usd: number; attempts: number };
  assert.equal(created.status, 'queued');
  assert.equal(created.reserved_usd, 0.04);
  assert.equal(created.attempts, 1);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].reason, 'start');
  const row = attemptRow(h, h.sent[0].attempt_id);
  assert.equal(row.dispatch_state, 'sent');
  const payload = h.store.db.prepare('SELECT * FROM media_request_payloads WHERE request_id = ?').get(created.id) as { ciphertext: Uint8Array };
  assert.ok(payload && !Buffer.from(payload.ciphertext).toString('utf8').includes('MARKER_PROMPT_TEXT'));
});

test('SPEC-003 AC-07 a failed enqueue leaves the attempt pending and housekeeping re-sends it with backoff', async () => {
  const h = harness();
  h.failEnqueue.value = true;
  const result = await h.jobs.create(caller, body(), {});
  assert.equal(result.status, 202);
  const id = (h.store.db.prepare('SELECT id FROM media_attempts').get() as { id: string }).id;
  assert.equal(attemptRow(h, id).dispatch_state, 'pending');
  h.failEnqueue.value = false;
  await h.jobs.housekeeping();
  assert.equal(h.sent.length, 0, 'backoff: not yet due');
  h.clock.now += 11_000;
  await h.jobs.housekeeping();
  assert.equal(h.sent.length, 1);
  assert.equal(attemptRow(h, id).dispatch_state, 'sent');
});

test('SPEC-003 §4.7 rule 7 dispatch window ends at 0 cost only when never leased', async () => {
  const h = harness();
  h.failEnqueue.value = true;
  await h.jobs.create(caller, body(), {});
  for (let i = 0; i < 12; i += 1) {
    h.clock.now += 5 * 60_000;
    await h.jobs.housekeeping();
  }
  const row = h.store.db.prepare('SELECT status, error_code, cost_usd FROM media_attempts').get() as Record<string, unknown>;
  assert.deepEqual({ ...row }, { status: 'failed', error_code: 'dispatch_error', cost_usd: 0 });
});

test('SPEC-003 AC-07 idempotency: same body returns the request, different body 409, freed after 24 h', async () => {
  const h = harness();
  const first = await h.jobs.create(caller, body(), { idempotencyKey: 'key-1' });
  const again = await h.jobs.create(caller, body(), { idempotencyKey: 'key-1' });
  assert.equal((again.body as { id: string }).id, (first.body as { id: string }).id);
  assert.equal(h.sent.length, 1, 'no second dispatch');
  const conflict = await h.jobs.create(caller, body({ prompt: 'other' }), { idempotencyKey: 'key-1' });
  assert.equal(conflict.status, 409);
  assert.equal((conflict.body as { error: string }).error, 'idempotency_conflict');
  h.clock.now += 24 * 3_600_000 + 1;
  await h.jobs.housekeeping();
  const fresh = await h.jobs.create(caller, body(), { idempotencyKey: 'key-1' });
  assert.notEqual((fresh.body as { id: string }).id, (first.body as { id: string }).id);
});

test('SPEC-003 AC-07 dry_run reserves nothing and expected_reserved_usd must match', async () => {
  const h = harness();
  const dry = await h.jobs.create(caller, body({ dry_run: true }), {});
  assert.equal(dry.status, 200);
  assert.equal((dry.body as { reserved_usd: number }).reserved_usd, 0.04);
  assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM media_requests').get() as { n: number }).n, 0);
  assert.equal((await h.jobs.create(caller, body({ expected_reserved_usd: 0.05 }), {})).status, 409);
  assert.equal((await h.jobs.create(caller, body({ expected_reserved_usd: 0.04 }), {})).status, 202);
});

test('SPEC-003 AC-07 per-subject active attempt cap', async () => {
  const h = harness({ AI_GATEWAY_MEDIA_MAX_ACTIVE_PER_SUBJECT: '2' });
  assert.equal((await h.jobs.create(caller, body(), {})).status, 202);
  assert.equal((await h.jobs.create(caller, body(), {})).status, 202);
  const third = await h.jobs.create(caller, body(), {});
  assert.equal(third.status, 429);
  assert.equal((third.body as { error: string }).error, 'too_many_jobs');
  assert.equal((await h.jobs.create({ subject: 'client-b' }, body(), {})).status, 202);
});

test('SPEC-003 AC-06 caps: media cap, subject cap and global cap count open reservations', async () => {
  const media = harness({ AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '0.1' });
  assert.equal((await media.jobs.create(caller, body({ n: 2 }), {})).status, 202);
  const over = await media.jobs.create(caller, body({ n: 1 }), {});
  assert.equal(over.status, 429);
  assert.equal((over.body as { error: string }).error, 'budget_exceeded');

  const subject = harness({ AI_GATEWAY_SUBJECT_BUDGETS_JSON: JSON.stringify({ 'client-a': 0.05 }), AI_GATEWAY_ERROR_COST_POLICY: 'bounded' });
  assert.equal((await subject.jobs.create(caller, body(), {})).status, 202);
  assert.equal((await subject.jobs.create(caller, body(), {})).status, 429);
  assert.equal((await subject.jobs.create({ subject: 'client-b' }, body(), {})).status, 202);

  const global = harness({ LLM_LAB_MONTHLY_BUDGET_USD: '0.05' });
  assert.equal((await global.jobs.create(caller, body(), {})).status, 202);
  assert.equal((await global.jobs.create({ subject: 'client-b' }, body(), {})).status, 429);
});

test('SPEC-003 AC-06 reservations survive a restart (they are rows, not memory)', async () => {
  const h = harness({ AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '0.05' });
  assert.equal((await h.jobs.create(caller, body(), {})).status, 202);
  const restarted = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: registry(), env: h.env, payloadKeys: PAYLOAD_KEYS.ok ? PAYLOAD_KEYS.keys : undefined as never,
    queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async () => undefined,
  });
  assert.equal((await restarted.create(caller, body(), {})).status, 429);
});

test('SPEC-003 AC-06 text admission counts open media reservations (NB1)', async () => {
  const h = harness({ LLM_LAB_MONTHLY_BUDGET_USD: '0.05' });
  assert.equal((await h.jobs.create(caller, body(), {})).status, 202);
  const guard = createAiBudgetGuard(h.store.db, { LLM_LAB_MONTHLY_BUDGET_USD: '0.05' });
  assert.ok(guard);
  await assert.rejects(guard.reserve(0.02), /budget exceeded/);
  const release = await guard.reserve(0.009);
  release();
});

// ---------------------------------------------------------------- AC-08 leases, reports, settlement

test('SPEC-003 AC-08 lease checks the signature and returns the execution context with the payload on start', async () => {
  const h = harness();
  await h.jobs.create(caller, body({ params: { seed: 7 } }), {});
  const message = h.sent[0];
  assert.equal((await h.jobs.lease(message.attempt_id, { ...message, sig: 'bad' })).status, 403);
  assert.equal((await h.jobs.lease(message.attempt_id, { ...message, dispatch_no: 'other' })).status, 403);
  const lease = await startLease(h);
  assert.equal(lease.status, 200);
  const leased = lease.body as { lease_id: string; attempt: Record<string, unknown>; payload: { prompt: string; params: Record<string, unknown> } };
  assert.equal(leased.attempt.provider_model, 'photo-1');
  assert.deepEqual(leased.attempt.mapped_params, { size: '1024x1024', quality: 'medium' });
  assert.equal(leased.attempt.idempotency_key, message.attempt_id);
  assert.equal(leased.payload.prompt, PROMPT);
  assert.deepEqual(leased.payload.params, { seed: 7 });
  const held = await startLease(h);
  assert.equal(held.status, 409);
  assert.equal((held.body as { error: string }).error, 'lease_held');
});

test('SPEC-003 AC-08 provider slots: max_concurrent 1 makes the second start lease wait', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  await h.jobs.create({ subject: 'client-b' }, body(), {});
  assert.equal((await startLease(h, 0)).status, 200);
  const second = await startLease(h, 1);
  assert.equal(second.status, 409);
  assert.equal((second.body as { error: string }).error, 'no_slot');
  assert.ok((second.body as { retry_after_ms: number }).retry_after_ms > 0);
});

test('SPEC-003 AC-08 sync completion settles once and writes one ledger row', async () => {
  const h = harness();
  const created = await h.jobs.create(caller, body(), {});
  const lease = (await startLease(h)).body as { lease_id: string; attempt: { object_key_prefix: string } };
  const id = h.sent[0].attempt_id;
  assert.match(lease.attempt.object_key_prefix, /^images\/[0-9a-f]{32}\/2026\/11\/$/);
  assert.equal((await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' })).status, 200);
  const outside = await h.jobs.report(id, {
    lease_id: lease.lease_id, report_seq: 2, state: 'completed',
    assets: [{ object_key: 'images/other/2026/11/a.png', media_type: 'image/png', bytes: 1, sha256: 'f'.repeat(64) }],
  });
  assert.equal(outside.status, 400, 'object keys must stay under the leased prefix');
  const done = await h.jobs.report(id, {
    lease_id: lease.lease_id, report_seq: 3, state: 'completed',
    assets: [{ object_key: `${lease.attempt.object_key_prefix}a.png`, media_type: 'image/png', bytes: 1234, width: 1024, height: 1024, sha256: 'f'.repeat(64) }],
  });
  assert.equal(done.status, 200);
  const late = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 4, state: 'completed', assets: [] });
  assert.equal(late.status, 409);
  const rows = h.store.db.prepare("SELECT route, provider, model, estimated_cost_usd, metadata_json FROM ai_run_telemetry WHERE route LIKE 'media.%'").all() as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].route, 'media.image');
  assert.equal(rows[0].estimated_cost_usd, 0.04);
  assert.equal(JSON.parse(String(rows[0].metadata_json)).subject, 'client-a');
  assert.doesNotMatch(String(rows[0].metadata_json), /MARKER_PROMPT_TEXT|images\//);
  const read = await h.jobs.read(caller, (created.body as { id: string }).id, { signGetUrl: async (key) => ({ url: `https://signed.example/${key}?X-Amz-Signature=abc`, expires_at: 'soon' }) });
  assert.equal(read.status, 200);
  const view = read.body as { status: string; attempts: Array<{ status: string; cost_usd: number; assets: Array<{ url: string }> }>; ai_generated: boolean };
  assert.equal(view.status, 'completed');
  assert.equal(view.ai_generated, true);
  assert.equal(view.attempts[0].cost_usd, 0.04);
  assert.match(view.attempts[0].assets[0].url, /^https:\/\/signed\.example\//);
  // The slot is free again.
  await h.jobs.create({ subject: 'client-b' }, body(), {});
  assert.equal((await startLease(h, 1)).status, 200);
});

test('SPEC-003 §4.7 rule 5 report_seq must grow and match the current lease', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const lease = (await startLease(h)).body as { lease_id: string };
  const id = h.sent[0].attempt_id;
  assert.equal((await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'submit_started' })).status, 200);
  assert.equal((await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'failed', error_code: 'provider_error' })).status, 409);
  assert.equal((await h.jobs.report(id, { lease_id: 'other', report_seq: 3, state: 'failed', error_code: 'provider_error' })).status, 409);
});

test('SPEC-003 §4.7 rules 4–6 failure before submit settles 0, after submit settles the reservation', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  await h.jobs.create({ subject: 'client-b' }, body(), {});
  const a = h.sent[0].attempt_id;
  const leaseA = (await startLease(h, 0)).body as { lease_id: string };
  await h.jobs.report(a, { lease_id: leaseA.lease_id, report_seq: 1, state: 'failed', error_code: 'invalid_input' });
  assert.equal(attemptRow(h, a).cost_usd, 0);
  const b = h.sent[1].attempt_id;
  const leaseB = (await startLease(h, 1)).body as { lease_id: string };
  await h.jobs.report(b, { lease_id: leaseB.lease_id, report_seq: 1, state: 'submit_started' });
  await h.jobs.report(b, { lease_id: leaseB.lease_id, report_seq: 2, state: 'failed', error_code: 'provider_error' });
  assert.equal(attemptRow(h, b).cost_usd, 0.04);
});

test('SPEC-003 AC-08 expired start lease: leased goes back to queued; after 5 recoveries lease_exhausted', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await startLease(h)).status, 200, `lease ${i}`);
    h.clock.now += 121_000;
    await h.jobs.housekeeping();
  }
  assert.equal(attemptRow(h, id).lease_recoveries, 5);
  assert.equal(attemptRow(h, id).status, 'queued');
  const sixth = await startLease(h);
  assert.equal(sixth.status, 200);
  h.clock.now += 121_000;
  const exhausted = await startLease(h);
  assert.equal(exhausted.status, 409);
  assert.deepEqual({ status: attemptRow(h, id).status, error_code: attemptRow(h, id).error_code, cost_usd: attemptRow(h, id).cost_usd },
    { status: 'failed', error_code: 'lease_exhausted', cost_usd: 0 });
});

test('SPEC-003 §4.7 rule 5 heartbeat extends a lease up to 15 minutes', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string };
  for (let i = 0; i < 14; i += 1) {
    h.clock.now += 60_000;
    assert.equal((await h.jobs.heartbeat(id, { lease_id: lease.lease_id })).status, 200, `beat ${i}`);
  }
  h.clock.now += 60_000;
  const capped = await h.jobs.heartbeat(id, { lease_id: lease.lease_id });
  assert.equal(capped.status, 409);
});

test('SPEC-003 AC-08 async: submitted releases the slot, polls take short uncounted leases, webhook needs the ref mac', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string };
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'submitted', provider_job_ref: 'job_123' });
  assert.equal(attemptRow(h, id).lease_id, null);
  const dispatchNo = String(attemptRow(h, id).dispatch_no);
  for (let i = 0; i < 40; i += 1) {
    const poll = { v: 1 as const, attempt_id: id, dispatch_no: dispatchNo, reason: 'poll' as const };
    const sig = await queueMessageSignature(QUEUE_KEY, poll);
    const leased = await h.jobs.lease(id, { ...poll, sig });
    assert.equal(leased.status, 200, `poll ${i}`);
    const pollLease = leased.body as { lease_id: string; attempt: { provider_job_ref: string }; payload?: unknown };
    assert.equal(pollLease.attempt.provider_job_ref, 'job_123');
    assert.equal(pollLease.payload, undefined);
    await h.jobs.report(id, { lease_id: pollLease.lease_id, report_seq: 1, state: 'submitted', provider_job_ref: 'job_123' });
    h.clock.now += 45_000;
  }
  assert.equal(attemptRow(h, id).status, 'submitted');
  assert.equal(attemptRow(h, id).lease_recoveries, 0);
  const wrong = { v: 1 as const, attempt_id: id, dispatch_no: dispatchNo, reason: 'webhook' as const, ref_mac: await refMac(QUEUE_KEY, 'job_999') };
  const wrongLease = await h.jobs.lease(id, { ...wrong, sig: await queueMessageSignature(QUEUE_KEY, wrong) });
  assert.equal(wrongLease.status, 409);
  assert.equal((wrongLease.body as { error: string }).error, 'ref_mismatch');
});

test('SPEC-003 §4.7 rule 6 attempt TTL closes a never-reported attempt', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string };
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  h.clock.now += 61 * 60_000;
  await h.jobs.housekeeping();
  assert.deepEqual({ status: attemptRow(h, id).status, error_code: attemptRow(h, id).error_code, cost_usd: attemptRow(h, id).cost_usd },
    { status: 'failed', error_code: 'timeout', cost_usd: 0.04 });
});

test('SPEC-003 AC-12 reads: other subjects and unknown ids get the same 404; no-store is the caller\'s job', async () => {
  const h = harness();
  const created = await h.jobs.create(caller, body(), {});
  const sign = { signGetUrl: async () => ({ url: 'https://x', expires_at: 'soon' }) };
  const other = await h.jobs.read({ subject: 'client-b' }, (created.body as { id: string }).id, sign);
  const unknown = await h.jobs.read(caller, 'nope', sign);
  assert.equal(other.status, 404);
  assert.deepEqual(other.body, unknown.body);
});

test('SPEC-003 AC-16 nothing stored outside the payload table carries the prompt', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const lease = (await startLease(h)).body as { lease_id: string };
  const id = h.sent[0].attempt_id;
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'failed', error_code: 'content_policy' });
  for (const table of ['media_requests', 'media_attempts', 'ai_run_telemetry']) {
    const dump = JSON.stringify(h.store.db.prepare(`SELECT * FROM ${table}`).all());
    assert.doesNotMatch(dump, /MARKER_PROMPT_TEXT|red square/, table);
  }
  assert.doesNotMatch(JSON.stringify(h.sent), /MARKER_PROMPT_TEXT/);
});

test('SPEC-003 §4.7 rule 9 payloads are purged after the request is done', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const lease = (await startLease(h)).body as { lease_id: string };
  await h.jobs.report(h.sent[0].attempt_id, { lease_id: lease.lease_id, report_seq: 1, state: 'failed', error_code: 'invalid_input' });
  h.clock.now += 61 * 60_000;
  await h.jobs.housekeeping();
  assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM media_request_payloads').get() as { n: number }).n, 0);
});

// ---------------------------------------------------------------- Codex review round (P1a core)

async function submitStarted(h: Harness) {
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string; attempt: { object_key_prefix: string } };
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  return { id, lease };
}

const asset = (prefix: string) => ({ object_key: `${prefix}late.png`, media_type: 'image/png', bytes: 10, sha256: 'a'.repeat(64) });

test('Codex: a report racing the attempt TTL cannot settle twice or flip the terminal state', async () => {
  const h = harness();
  const { id, lease } = await submitStarted(h);
  h.clock.now += 61 * 60_000;
  const [reported] = await Promise.all([
    h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'completed', assets: [asset(lease.attempt.object_key_prefix)] }),
    h.jobs.housekeeping(),
  ]);
  assert.equal(reported.status, 409);
  assert.equal(attemptRow(h, id).status, 'failed');
  assert.equal(attemptRow(h, id).error_code, 'timeout');
  assert.equal((h.store.db.prepare("SELECT COUNT(*) AS n FROM ai_run_telemetry WHERE route LIKE 'media.%'").get() as { n: number }).n, 1);
});

test('Codex: a late completed report after timeout keeps the asset, flags late_report, settles nothing more (rule 3)', async () => {
  const h = harness();
  const { id, lease } = await submitStarted(h);
  h.clock.now += 61 * 60_000;
  await h.jobs.housekeeping();
  const late = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'completed', assets: [asset(lease.attempt.object_key_prefix)] });
  assert.equal(late.status, 409);
  assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM media_assets WHERE attempt_id = ?').get(id) as { n: number }).n, 1);
  assert.match(String(attemptRow(h, id).flags), /late_report/);
  assert.equal(attemptRow(h, id).cost_usd, 0.04);
  assert.equal((h.store.db.prepare("SELECT COUNT(*) AS n FROM ai_run_telemetry WHERE route LIKE 'media.%'").get() as { n: number }).n, 1);
  const forged = await h.jobs.report(id, { lease_id: 'not-the-lease', report_seq: 3, state: 'completed', assets: [asset(lease.attempt.object_key_prefix)] });
  assert.equal(forged.status, 409);
  assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM media_assets WHERE attempt_id = ?').get(id) as { n: number }).n, 1);
});

test('Codex: if the ledger write fails the attempt stays open (state and ledger in one transaction)', async () => {
  let fail = false;
  const h = harness();
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  const sent: SignedQueueMessage[] = [];
  assert.ok(PAYLOAD_KEYS.ok);
  const jobs = createMediaJobs({
    db: store.db, record: (event) => { if (fail) throw new Error('disk full'); store.record(event); }, registry: registry(), env: h.env,
    payloadKeys: PAYLOAD_KEYS.keys, queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async (m) => { sent.push(m); },
  });
  await jobs.create(caller, body(), {});
  const lease = (await jobs.lease(sent[0].attempt_id, { reason: 'start', dispatch_no: sent[0].dispatch_no, sig: sent[0].sig })).body as { lease_id: string };
  fail = true;
  await assert.rejects(jobs.report(sent[0].attempt_id, { lease_id: lease.lease_id, report_seq: 1, state: 'failed', error_code: 'invalid_input' }), /disk full/);
  const row = store.db.prepare('SELECT status, cost_usd FROM media_attempts').get() as Record<string, unknown>;
  assert.deepEqual({ ...row }, { status: 'leased', cost_usd: null });
  fail = false;
  assert.equal((await jobs.report(sent[0].attempt_id, { lease_id: lease.lease_id, report_seq: 1, state: 'failed', error_code: 'invalid_input' })).status, 200);
});

test('Codex: a malformed registry keeps media off without throwing', async () => {
  assert.ok(PAYLOAD_KEYS.ok);
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  const broken = { ...registry(), providers: [] as unknown, models: 'nope' as unknown } as unknown as MediaGenerationRegistry;
  const jobs = createMediaJobs({
    db: store.db, record: () => undefined, registry: broken, env: { AI_GATEWAY_MEDIA_ENABLED: 'true', AI_GATEWAY_MEDIA_PROVIDERS: 'vendor-a', AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '1', AI_GATEWAY_MEDIA_SUBJECT_HASH_KEY: 'MARKER_subject_hash_key' },
    payloadKeys: PAYLOAD_KEYS.keys, queueKey: QUEUE_KEY, now: () => new Date(), enqueue: async () => undefined,
  });
  assert.ok(jobs.problems().some((p) => p.startsWith('registry:')));
  assert.equal((await jobs.create(caller, body(), {})).status, 503);
});

test('Codex: params allow-list ignores inherited names like constructor and __proto__', async () => {
  const h = harness();
  for (const params of [{ constructor: 1 }, JSON.parse('{"__proto__": {"x": 1}}'), { toString: 'x' }, { hasOwnProperty: 1 }]) {
    assert.equal((await h.jobs.create(caller, body({ params }), {})).status, 400, JSON.stringify(params));
  }
  assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM media_requests').get() as { n: number }).n, 0);
});

test('Codex: a provider-priced completion without a provider cost settles the full reservation and is flagged', async () => {
  const providerPriced = registry();
  providerPriced.models['a-photo'].pricing.cost_source = 'provider';
  const h = harness({}, { registry: providerPriced });
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string; attempt: { object_key_prefix: string } };
  assert.equal(attemptRow(h, id).reserved_usd, 0.08);
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  const done = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'completed', assets: [asset(lease.attempt.object_key_prefix)] });
  assert.equal(done.status, 200);
  assert.equal(attemptRow(h, id).cost_usd, 0.08);
  assert.match(String(attemptRow(h, id).flags), /provider_cost_missing/);
});

test('Codex: pricing policy is frozen on the attempt at admission, not read from a later registry', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string; attempt: { object_key_prefix: string } };
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  const later = registry();
  later.models['a-photo'].pricing.cost_source = 'provider';
  const redeployed = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: later, env: h.env, payloadKeys: PAYLOAD_KEYS.ok ? PAYLOAD_KEYS.keys : undefined,
    queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async () => undefined,
  });
  await redeployed.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'completed', assets: [asset(lease.attempt.object_key_prefix)], provider_cost_usd: 3 });
  assert.equal(attemptRow(h, id).cost_usd, 0.04, 'registry-priced at admission, so the provider cost is ignored');
});

test('Codex: completed reports must carry exactly n image outputs', async () => {
  const h = harness();
  await h.jobs.create(caller, body({ n: 2 }), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string; attempt: { object_key_prefix: string } };
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  const one = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'completed', assets: [asset(lease.attempt.object_key_prefix)] });
  assert.equal(one.status, 400);
  const three = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 3, state: 'completed', assets: [1, 2, 3].map((i) => ({ ...asset(lease.attempt.object_key_prefix), object_key: `${lease.attempt.object_key_prefix}${i}.png` })) });
  assert.equal(three.status, 400);
  const two = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 4, state: 'completed', assets: [1, 2].map((i) => ({ ...asset(lease.attempt.object_key_prefix), object_key: `${lease.attempt.object_key_prefix}${i}.png` })) });
  assert.equal(two.status, 200);
});

test('Codex: a lease without a payload keyring is a retryable 503, not a crash or a closed attempt', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const keyless = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: registry(), env: h.env, payloadKeys: undefined,
    queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async () => undefined,
  });
  const message = h.sent[0];
  const result = await keyless.lease(message.attempt_id, { reason: 'start', dispatch_no: message.dispatch_no, sig: message.sig });
  assert.equal(result.status, 503);
  assert.equal(attemptRow(h, message.attempt_id).status, 'queued');
  assert.equal(attemptRow(h, message.attempt_id).lease_id, null);
});

test('a lease for a model removed from a later registry is a retryable 503, not a crash', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const later = registry();
  later.models['b-other'] = { ...later.models['a-photo'], provider_model: 'other' };
  delete (later.models as Record<string, unknown>)['a-photo'];
  later.profiles['social-photo'].models = ['b-other'];
  const redeployed = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: later, env: h.env, payloadKeys: PAYLOAD_KEYS.ok ? PAYLOAD_KEYS.keys : undefined,
    queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async () => undefined,
  });
  const message = h.sent[0];
  const result = await redeployed.lease(message.attempt_id, { reason: 'start', dispatch_no: message.dispatch_no, sig: message.sig });
  assert.equal(result.status, 503);
  assert.equal(attemptRow(h, message.attempt_id).status, 'queued');
});

test('Codex: a repeated submit_started with the same report_seq is an idempotent 200', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string };
  assert.equal((await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' })).status, 200);
  assert.equal((await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' })).status, 200);
  assert.equal((await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'failed', error_code: 'provider_error' })).status, 409, 'a different report with an old seq is still stale');
});

test('Codex: housekeeping keeps closing jobs after media is switched off', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const off = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: registry(), env: { ...h.env, AI_GATEWAY_MEDIA_ENABLED: '' },
    payloadKeys: PAYLOAD_KEYS.ok ? PAYLOAD_KEYS.keys : undefined, queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async () => undefined,
  });
  assert.ok(off.problems().length > 0);
  h.clock.now += 61 * 60_000;
  await off.housekeeping();
  assert.equal(attemptRow(h, h.sent[0].attempt_id).status, 'failed');
});

test('Codex: a late completed report from a lease that was recovered is still linked (lease history)', async () => {
  const h = harness();
  const { id, lease } = await submitStarted(h);
  h.clock.now += 121_000;
  await h.jobs.housekeeping(); // lease expired and recovered: lease_id cleared, still submit_started
  assert.equal(attemptRow(h, id).lease_id, null);
  h.clock.now += 61 * 60_000;
  await h.jobs.housekeeping(); // TTL closes it
  assert.equal(attemptRow(h, id).error_code, 'timeout');
  const late = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'completed', assets: [asset(lease.attempt.object_key_prefix)] });
  assert.equal(late.status, 409);
  assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM media_assets WHERE attempt_id = ?').get(id) as { n: number }).n, 1);
  assert.equal((h.store.db.prepare("SELECT COUNT(*) AS n FROM ai_run_telemetry WHERE route LIKE 'media.%'").get() as { n: number }).n, 1);
});

test('Security: switching media off stops new provider calls (no dispatch, no start lease) but cleanup continues', async () => {
  const h = harness();
  h.failEnqueue.value = true;
  await h.jobs.create(caller, body(), {});
  await h.jobs.create({ subject: 'client-b' }, body(), {});
  h.failEnqueue.value = false;
  const off = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: registry(), env: { ...h.env, AI_GATEWAY_MEDIA_ENABLED: '' },
    payloadKeys: PAYLOAD_KEYS.ok ? PAYLOAD_KEYS.keys : undefined, queueKey: QUEUE_KEY, now: () => new Date(h.clock.now),
    enqueue: async (m) => { h.sent.push(m); },
  });
  h.clock.now += 60_000;
  await off.housekeeping();
  assert.equal(h.sent.length, 0, 'no dispatch while off');
  const id = (h.store.db.prepare('SELECT id, dispatch_no FROM media_attempts LIMIT 1').get() as { id: string; dispatch_no: string });
  const message = { v: 1 as const, attempt_id: id.id, dispatch_no: id.dispatch_no, reason: 'start' as const };
  const leased = await off.lease(id.id, { ...message, sig: await queueMessageSignature(QUEUE_KEY, message) });
  assert.equal(leased.status, 503);
  assert.equal(attemptRow(h, id.id).status, 'queued');
});

test('Codex: provider model and adapter are frozen on the attempt at admission', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const later = registry();
  later.models['a-photo'].provider_model = 'photo-9-expensive';
  const redeployed = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: later, env: h.env, payloadKeys: PAYLOAD_KEYS.ok ? PAYLOAD_KEYS.keys : undefined,
    queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async () => undefined,
  });
  const message = h.sent[0];
  const lease = await redeployed.lease(message.attempt_id, { reason: 'start', dispatch_no: message.dispatch_no, sig: message.sig });
  assert.equal((lease.body as { attempt: { provider_model: string; adapter: string } }).attempt.provider_model, 'photo-1');
  assert.equal((lease.body as { attempt: { adapter: string } }).attempt.adapter, 'fake-sync');
});

test('Codex: a provider rejection the worker knows was not charged settles 0 even after submit_started', async () => {
  const h = harness();
  const { id, lease } = await submitStarted(h);
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'failed', error_code: 'provider_error', provider_charged: false });
  assert.equal(attemptRow(h, id).cost_usd, 0);
  const h2 = harness();
  const second = await submitStarted(h2);
  await h2.jobs.report(second.id, { lease_id: second.lease.lease_id, report_seq: 2, state: 'failed', error_code: 'provider_error' });
  assert.equal(attemptRow(h2, second.id).cost_usd, 0.04, 'unknown outcome still settles the reservation');
});

// ---------------------------------------------------------------- DoD review (P1a)

function providerRegistry(limits: Partial<MediaGenerationRegistry['providers'][string]>): MediaGenerationRegistry {
  const r = registry();
  Object.assign(r.providers['vendor-a'], limits);
  return r;
}

async function leaseFor(h: Harness, index: number) {
  const m = h.sent[index];
  return h.jobs.lease(m.attempt_id, { reason: m.reason, dispatch_no: m.dispatch_no, sig: m.sig });
}

test('DoD B2 max_in_flight: refused at the limit, the asking attempt never counts itself', async () => {
  const h = harness({ AI_GATEWAY_MEDIA_MAX_ACTIVE_PER_SUBJECT: '10' }, { registry: providerRegistry({ max_concurrent: 10, max_in_flight: 2 }) });
  for (let i = 0; i < 3; i += 1) await h.jobs.create(caller, body(), {});
  assert.equal((await leaseFor(h, 0)).status, 200);
  assert.equal((await leaseFor(h, 1)).status, 200, 'limit-1 in flight: granted');
  const third = await leaseFor(h, 2);
  assert.equal(third.status, 409);
  assert.equal((third.body as { error: string }).error, 'no_slot');
  // A recovering attempt (expired lease) is not blocked by its own row.
  const solo = harness({}, { registry: providerRegistry({ max_in_flight: 1 }) });
  await solo.jobs.create(caller, body(), {});
  assert.equal((await leaseFor(solo, 0)).status, 200);
  solo.clock.now += 121_000;
  assert.equal((await leaseFor(solo, 0)).status, 200, 'its own leased row does not count against max_in_flight');
});

test('DoD B2 rpm: the per-provider window refuses the call over the limit', async () => {
  const h = harness({ AI_GATEWAY_MEDIA_MAX_ACTIVE_PER_SUBJECT: '10' }, { registry: providerRegistry({ max_concurrent: 10, max_in_flight: 10, rpm: 2 }) });
  for (let i = 0; i < 3; i += 1) await h.jobs.create(caller, body(), {});
  assert.equal((await leaseFor(h, 0)).status, 200);
  assert.equal((await leaseFor(h, 1)).status, 200);
  assert.equal((await leaseFor(h, 2)).status, 409);
  h.clock.now += 61_000;
  assert.equal((await leaseFor(h, 2)).status, 200, 'the window slides');
});

test('DoD B2 two concurrent creates against a cap that fits one: exactly one is admitted', async () => {
  const h = harness({ AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '0.05' });
  const results = await Promise.all([h.jobs.create(caller, body(), {}), h.jobs.create({ subject: 'client-b' }, body(), {})]);
  assert.deepEqual(results.map((r) => r.status).sort(), [202, 429]);
});

test('DoD B3 the ledger row carries the AC-16 fields and no content', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string; attempt: { object_key_prefix: string } };
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'completed', assets: [asset(lease.attempt.object_key_prefix)] });
  const meta = JSON.parse(String((h.store.db.prepare("SELECT metadata_json FROM ai_run_telemetry WHERE route LIKE 'media.%'").get() as { metadata_json: string }).metadata_json));
  for (const field of ['subject', 'kind', 'mode', 'profile', 'media_route', 'prompt_sha256', 'model_id', 'provider_id', 'n', 'bytes', 'attempt_status', 'error_code']) {
    assert.ok(Object.hasOwn(meta, field), field);
  }
  assert.equal(meta.n, 1);
  assert.equal(meta.bytes, 10);
  assert.match(meta.prompt_sha256, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(meta), /MARKER_PROMPT_TEXT|images\//);
});

test('DoD N4 a subject named like an Object prototype key gets a normal answer, not a 500', async () => {
  const h = harness({ AI_GATEWAY_MEDIA_SUBJECT_MODELS_JSON: JSON.stringify({ 'client-a': ['a-photo'] }) });
  for (const subject of ['constructor', '__proto__', 'toString']) {
    const result = await h.jobs.create({ subject }, body(), {});
    assert.equal(result.status, 202, subject);
  }
});

test('DoD N2 after the dispatch window a pending attempt that was already leased is not re-sent', async () => {
  const h = harness();
  h.failEnqueue.value = true;
  await h.jobs.create(caller, body(), {});
  const row = h.store.db.prepare('SELECT id, dispatch_no FROM media_attempts').get() as { id: string; dispatch_no: string };
  h.store.db.prepare("UPDATE media_attempts SET first_leased_at = ? WHERE id = ?").run(new Date(h.clock.now).toISOString(), row.id);
  h.failEnqueue.value = false;
  h.clock.now += 31 * 60_000;
  await h.jobs.housekeeping();
  assert.equal(h.sent.length, 0);
});

test('DoD N5 rows older than 400 days are pruned; retention is clamped to the 30-day bucket rule', async () => {
  const h = harness({ AI_GATEWAY_MEDIA_RETENTION_DAYS: '90' });
  const { id, lease } = await submitStarted(h);
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'completed', assets: [asset(lease.attempt.object_key_prefix)] });
  const requestId = String(attemptRow(h, id).request_id);
  h.clock.now += 31 * 86_400_000;
  const view = await h.jobs.read(caller, requestId, { signGetUrl: async () => ({ url: 'https://x', expires_at: 'soon' }) });
  assert.equal((view.body as { attempts: Array<{ assets: Array<{ state: string }> }> }).attempts[0].assets[0].state, 'expired', 'clamped to 30 days');
  h.clock.now += 400 * 86_400_000;
  await h.jobs.housekeeping();
  for (const table of ['media_requests', 'media_attempts', 'media_assets']) {
    assert.equal((h.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
  }
});

test('Codex: submit_started is refused while media is off (kill switch), including a replay', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string };
  const off = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: registry(), env: { ...h.env, AI_GATEWAY_MEDIA_ENABLED: '' },
    payloadKeys: PAYLOAD_KEYS.ok ? PAYLOAD_KEYS.keys : undefined, queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async () => undefined,
  });
  const refused = await off.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  assert.equal(refused.status, 409);
  assert.equal((refused.body as { error: string }).error, 'media_disabled');
  assert.equal(attemptRow(h, id).status, 'leased');
  // A replay of an already-recorded submit_started is refused too, so no paid call starts while off.
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  assert.equal((await off.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' })).status, 409);
});

test('Codex: housekeeping still closes jobs when a later registry has a broken policy', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const broken = { ...registry(), policy: null } as unknown as MediaGenerationRegistry;
  const later = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: broken, env: h.env,
    payloadKeys: PAYLOAD_KEYS.ok ? PAYLOAD_KEYS.keys : undefined, queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async () => undefined,
  });
  h.clock.now += 61 * 60_000;
  await later.housekeeping();
  assert.equal(attemptRow(h, h.sent[0].attempt_id).status, 'failed');
});

test('registry policy.max_prompt_chars caps the prompt even when the env cap is unset or higher', async () => {
  const capped = registry();
  capped.policy.max_prompt_chars = 50;
  const h = harness({}, { registry: capped });
  assert.equal((await h.jobs.create(caller, body({ prompt: 'x'.repeat(51) }), {})).status, 400);
  assert.equal((await h.jobs.create(caller, body({ prompt: 'x'.repeat(50) }), {})).status, 202);
  const higherEnv = harness({ AI_GATEWAY_MEDIA_MAX_PROMPT_CHARS: '4000' }, { registry: capped });
  assert.equal((await higherEnv.jobs.create(caller, body({ prompt: 'x'.repeat(51) }), {})).status, 400);
  const lowerEnv = harness({ AI_GATEWAY_MEDIA_MAX_PROMPT_CHARS: '20' }, { registry: capped });
  assert.equal((await lowerEnv.jobs.create(caller, body({ prompt: 'x'.repeat(21) }), {})).status, 400);
});

// ---------------------------------------------------------------- AC-11 fallback (P1b)

function fallbackRegistry(depth = 1): MediaGenerationRegistry {
  const r = registry();
  r.policy.fallback_depth = depth;
  r.providers['vendor-b'] = { ...r.providers['vendor-a'], credential_env: 'VENDOR_B_KEY' };
  r.providers['vendor-c'] = { ...r.providers['vendor-a'], credential_env: 'VENDOR_C_KEY' };
  const a = r.models['a-photo'];
  r.models['b-photo'] = { ...structuredClone(a), provider: 'vendor-b', provider_model: 'photo-b', extra_params: {}, pricing: { ...a.pricing, usd: { '1:1|standard': 0.02 } } };
  r.models['c-photo'] = { ...structuredClone(a), provider: 'vendor-c', provider_model: 'photo-c', pricing: { ...a.pricing, usd: { '1:1|standard': 0.01 } } };
  r.profiles['social-photo'].models = ['a-photo', 'b-photo', 'c-photo'];
  return r;
}

function fallbackHarness(env: NodeJS.ProcessEnv = {}, depth = 1): Harness {
  return harness({ AI_GATEWAY_MEDIA_PROVIDERS: 'vendor-a,vendor-b,vendor-c', ...env }, { registry: fallbackRegistry(depth) });
}

async function failFirst(h: Harness, code: string, index = 0) {
  const id = h.sent[index].attempt_id;
  const lease = (await startLease(h, index)).body as { lease_id: string };
  assert.equal((await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' })).status, 200);
  const failed = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'failed', error_code: code });
  assert.equal(failed.status, 200);
  return { id, lease };
}

const signer = { signGetUrl: async (key: string) => ({ url: `https://signed.example/${key}`, expires_at: 'soon' }) };
const count = (h: Harness, sql: string) => (h.store.db.prepare(sql).get() as { n: number }).n;

test('SPEC-003 AC-11 a retryable failure on a single request reserves, dispatches and runs the next model', async () => {
  const h = fallbackHarness();
  const created = await h.jobs.create(caller, body(), {});
  const requestId = (created.body as { id: string }).id;
  assert.equal((created.body as { reserved_usd: number }).reserved_usd, 0.04, 'only the first pick is reserved at create');
  await failFirst(h, 'provider_error');

  assert.equal(h.sent.length, 2, 'the fallback attempt was enqueued after commit');
  const next = attemptRow(h, h.sent[1].attempt_id);
  assert.deepEqual({ model: next.model_id, status: next.status, reserved: next.reserved_usd, no: next.attempt_no, dispatch: next.dispatch_state },
    { model: 'b-photo', status: 'queued', reserved: 0.02, no: 2, dispatch: 'sent' });
  assert.equal((h.store.db.prepare('SELECT reserved_usd FROM media_requests WHERE id = ?').get(requestId) as { reserved_usd: number }).reserved_usd, 0.06);
  assert.equal(count(h, 'SELECT COUNT(*) AS n FROM media_request_payloads'), 1, 'payload kept while a fallback runs');

  const mid = (await h.jobs.read(caller, requestId, signer)).body as { status: string; attempts: Array<{ model: string; status: string; error?: { code: string } }> };
  assert.equal(mid.status, 'running');
  assert.deepEqual(mid.attempts.map((a) => [a.model, a.status, a.error?.code]), [['a-photo', 'failed', 'provider_error'], ['b-photo', 'queued', undefined]]);

  // The fallback lease carries the payload and the fallback model's own mapped params.
  const lease = await startLease(h, 1);
  assert.equal(lease.status, 200);
  const granted = lease.body as { lease_id: string; payload: { prompt: string }; attempt: { model_id: string; object_key_prefix: string } };
  assert.equal(granted.attempt.model_id, 'b-photo');
  assert.equal(granted.payload.prompt, PROMPT);
  const id = h.sent[1].attempt_id;
  await h.jobs.report(id, { lease_id: granted.lease_id, report_seq: 1, state: 'submit_started' });
  assert.equal((await h.jobs.report(id, {
    lease_id: granted.lease_id, report_seq: 2, state: 'completed',
    assets: [{ object_key: `${granted.attempt.object_key_prefix}b.png`, media_type: 'image/png', bytes: 9, sha256: 'b'.repeat(64) }],
  })).status, 200);
  const done = (await h.jobs.read(caller, requestId, signer)).body as { status: string; error?: unknown; settled_usd: number; attempts: unknown[] };
  assert.equal(done.status, 'completed');
  assert.equal(done.error, undefined);
  assert.equal(done.attempts.length, 2);
  assert.equal(done.settled_usd, 0.06, 'the failed paid attempt and the fallback each settle once');
  assert.equal(count(h, "SELECT COUNT(*) AS n FROM ai_run_telemetry WHERE route = 'media.image'"), 2);
});

test('SPEC-003 AC-11 fallback_depth caps the extra attempts; a timeout (attempt TTL) also falls back', async () => {
  const h = fallbackHarness();
  const created = await h.jobs.create(caller, body(), {});
  const requestId = (created.body as { id: string }).id;
  const first = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string };
  await h.jobs.report(first, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  h.clock.now += 61 * 60_000;
  await h.jobs.housekeeping();
  assert.equal(attemptRow(h, first).error_code, 'timeout');
  assert.equal(h.sent.length, 2, 'housekeeping dispatched the fallback');
  assert.equal(attemptRow(h, h.sent[1].attempt_id).model_id, 'b-photo');
  await failFirst(h, 'provider_error', 1);
  assert.equal(h.sent.length, 2, 'depth 1: no third attempt even though c-photo is routable');
  const view = (await h.jobs.read(caller, requestId, signer)).body as { status: string; error: { code: string }; attempts: Array<{ error: { code: string } }> };
  assert.equal(view.status, 'failed');
  assert.deepEqual(view.attempts.map((a) => a.error.code), ['timeout', 'provider_error']);
  assert.equal(view.error.code, 'provider_error');
  h.clock.now += 61 * 60_000;
  await h.jobs.housekeeping();
  assert.equal(count(h, 'SELECT COUNT(*) AS n FROM media_request_payloads'), 0, 'purged once no fallback can follow');
});

test('SPEC-003 AC-11 content_policy (and other non-retryable codes) are final: no fallback, provider text never echoed', async () => {
  for (const code of ['content_policy', 'invalid_input', 'invalid_response', 'submit_unknown']) {
    const h = fallbackHarness();
    const created = await h.jobs.create(caller, body(), {});
    await failFirst(h, code);
    assert.equal(h.sent.length, 1, code);
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM media_attempts'), 1, code);
    const view = (await h.jobs.read(caller, (created.body as { id: string }).id, signer)).body as { status: string; error: { code: string } };
    assert.equal(view.status, 'failed', code);
    assert.deepEqual(view.error, { code }, code);
  }
});

test('SPEC-003 AC-11 compare requests never fall back', async () => {
  const h = fallbackHarness();
  const created = await h.jobs.create(caller, body(), {});
  // compare admission is not open yet (P1b); flip the stored mode to exercise the settle path.
  h.store.db.prepare("UPDATE media_requests SET mode = 'compare' WHERE id = ?").run((created.body as { id: string }).id);
  await failFirst(h, 'provider_error');
  assert.equal(h.sent.length, 1);
  assert.equal(count(h, 'SELECT COUNT(*) AS n FROM media_attempts'), 1);
  assert.equal(count(h, 'SELECT COUNT(*) AS n FROM media_attempt_fallbacks'), 0);
});

test('SPEC-003 AC-11 a fallback that cannot reserve its price ends the request failed with budget_exceeded', async () => {
  // 0.04 settles for the failed paid attempt; 0.005 left fits neither b-photo (0.02) nor c-photo (0.01).
  const h = fallbackHarness({ AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '0.045' }, 2);
  const created = await h.jobs.create(caller, body(), {});
  await failFirst(h, 'provider_error');
  assert.equal(h.sent.length, 1, 'nothing enqueued');
  assert.equal(count(h, 'SELECT COUNT(*) AS n FROM media_attempts'), 1, 'no unreserved attempt written');
  const view = (await h.jobs.read(caller, (created.body as { id: string }).id, signer)).body as { status: string; error: { code: string }; attempts: Array<{ error: { code: string } }> };
  assert.equal(view.status, 'failed');
  assert.deepEqual(view.error, { code: 'budget_exceeded' });
  assert.equal(view.attempts[0].error.code, 'provider_error');
});

test('SPEC-003 AC-11 a fallback is re-routed at failure time: a model now unavailable or param-incompatible is skipped', async () => {
  // b-photo has no extra params, so a request with params.seed can only fall back to c-photo.
  const h = fallbackHarness();
  await h.jobs.create(caller, body({ params: { seed: 5 } }), {});
  await failFirst(h, 'provider_error');
  assert.equal(attemptRow(h, h.sent[1].attempt_id).model_id, 'c-photo');
  // A subject allow-list now excluding the remaining models stops the fallback.
  const restricted = fallbackHarness({ AI_GATEWAY_MEDIA_SUBJECT_MODELS_JSON: JSON.stringify({ 'client-a': ['a-photo'] }) });
  await restricted.jobs.create(caller, body(), {});
  await failFirst(restricted, 'provider_error');
  assert.equal(restricted.sent.length, 1);
});

test('SPEC-003 AC-11 a duplicate failed report creates exactly one fallback', async () => {
  const h = fallbackHarness();
  await h.jobs.create(caller, body(), {});
  const { id, lease } = await failFirst(h, 'provider_error');
  const again = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'failed', error_code: 'provider_error' });
  const later = await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 3, state: 'failed', error_code: 'provider_error' });
  assert.equal(again.status, 409);
  assert.equal(later.status, 409);
  h.clock.now += 61 * 60_000;
  await h.jobs.housekeeping();
  assert.equal(count(h, 'SELECT COUNT(*) AS n FROM media_attempt_fallbacks'), 1);
  assert.equal(count(h, "SELECT COUNT(*) AS n FROM media_attempts WHERE model_id = 'b-photo'"), 1);
  assert.equal(new Set(h.sent.map((m) => m.attempt_id)).size, 2);
});

test('SPEC-003 AC-11 a failed enqueue of a fallback is re-sent by housekeeping (rule 7)', async () => {
  const h = fallbackHarness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string };
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  h.failEnqueue.value = true;
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'failed', error_code: 'provider_error' });
  const pending = h.store.db.prepare("SELECT id, dispatch_state FROM media_attempts WHERE model_id = 'b-photo'").get() as { id: string; dispatch_state: string };
  assert.equal(pending.dispatch_state, 'pending');
  h.failEnqueue.value = false;
  h.clock.now += 20_000;
  await h.jobs.housekeeping();
  assert.equal(h.sent.at(-1)?.attempt_id, pending.id);
});

// ---------------------------------------------------------------- Codex review of feat/media-fallback

function reopen(h: Harness, reg: MediaGenerationRegistry): MediaJobs {
  h.jobs = createMediaJobs({
    db: h.store.db, record: (e) => h.store.record(e), registry: reg, env: h.env, payloadKeys: PAYLOAD_KEYS.ok ? PAYLOAD_KEYS.keys : undefined as never,
    queueKey: QUEUE_KEY, now: () => new Date(h.clock.now), enqueue: async (m) => { h.sent.push(m); },
  });
  return h.jobs;
}

test('Codex: routing (first pick and fallback) only picks models that can return the requested format', async () => {
  const reg = fallbackRegistry();
  reg.models['a-photo'].capabilities.formats = ['png'];
  reg.models['b-photo'].capabilities.formats = ['png', 'jpeg'];
  reg.models['c-photo'].capabilities.formats = ['webp'];
  const h = harness({ AI_GATEWAY_MEDIA_PROVIDERS: 'vendor-a,vendor-b,vendor-c' }, { registry: reg });
  const jpeg = await h.jobs.create(caller, body({ format: 'jpeg' }), {});
  assert.deepEqual((jpeg.body as { routing: { selected: string[]; skipped: unknown[] } }).routing.selected, ['b-photo']);
  assert.ok((jpeg.body as { routing: { skipped: Array<{ model_id: string; reason: string }> } }).routing.skipped.some((s) => s.model_id === 'a-photo' && s.reason === 'capability'));
  // png: a-photo first; its fallback must skip c-photo (webp only) and take b-photo.
  await h.jobs.create({ subject: 'client-b' }, body(), {});
  await failFirst(h, 'provider_error', 1);
  assert.equal(attemptRow(h, h.sent[2].attempt_id).model_id, 'b-photo');
  // A format no candidate can return is a 400 before anything is written.
  const webpOnlyMissing = harness({ AI_GATEWAY_MEDIA_PROVIDERS: 'vendor-a' }, { registry: (() => { const r = registry(); r.models['a-photo'].capabilities.formats = ['png']; return r; })() });
  assert.equal((await webpOnlyMissing.jobs.create(caller, body({ format: 'webp' }), {})).status, 400);
});

test('Codex: a fallback freezes its own params with its price; lease sends those even after another registry change', async () => {
  const h = fallbackHarness();
  await h.jobs.create(caller, body(), {});
  // A registry deploy between create and the failure: b-photo now maps to another size at another price.
  const second = fallbackRegistry();
  second.models['b-photo'].param_map.aspect['1:1'] = { size: '2048x2048' };
  second.models['b-photo'].pricing.usd['1:1|standard'] = 0.03;
  reopen(h, second);
  await failFirst(h, 'provider_error');
  const fallback = attemptRow(h, h.sent[1].attempt_id);
  assert.equal(fallback.reserved_usd, 0.03);
  // And another deploy before the worker leases it.
  const third = fallbackRegistry();
  third.models['b-photo'].param_map.aspect['1:1'] = { size: '512x512' };
  reopen(h, third);
  const lease = (await startLease(h, 1)).body as { attempt: { mapped_params: Record<string, unknown> } };
  assert.deepEqual(lease.attempt.mapped_params, { size: '2048x2048', quality: 'medium' }, 'the params the reservation was priced with');
  // The first attempt also leases its own frozen params, not a later registry's.
  const h2 = fallbackHarness();
  await h2.jobs.create(caller, body(), {});
  reopen(h2, third);
  const first = (await startLease(h2)).body as { attempt: { mapped_params: Record<string, unknown> } };
  assert.deepEqual(first.attempt.mapped_params, { size: '1024x1024', quality: 'medium' });
});

test('Codex: storage_error and provider_rejected are final (no fallback); storage_error after submit settles the reservation', async () => {
  for (const code of ['storage_error', 'provider_rejected']) {
    const h = fallbackHarness();
    const created = await h.jobs.create(caller, body(), {});
    const { id } = await failFirst(h, code);
    assert.equal(h.sent.length, 1, code);
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM media_attempts'), 1, code);
    assert.equal(attemptRow(h, id).cost_usd, 0.04, `${code}: reported without provider_charged=false, so charged`);
    const view = (await h.jobs.read(caller, (created.body as { id: string }).id, signer)).body as { status: string; error: { code: string } };
    assert.deepEqual([view.status, view.error.code], ['failed', code]);
  }
});

test('Codex: a registry whose root is JSON null keeps media off with a reported problem, without throwing', async () => {
  const h = harness({}, { registry: null as unknown as MediaGenerationRegistry });
  assert.ok(h.jobs.problems().some((p) => p.startsWith('registry: ')));
  assert.equal((await h.jobs.create(caller, body(), {})).status, 503);
  assert.equal((await h.jobs.lease('att_x', { reason: 'poll', dispatch_no: 'd', sig: 'x' })).status, 403);
  await h.jobs.housekeeping();
  // An attempt admitted under a good registry cannot be leased (any reason) while the registry is unusable.
  const ok = harness();
  await ok.jobs.create(caller, body(), {});
  reopen(ok, null as unknown as MediaGenerationRegistry);
  const refused = await startLease(ok);
  assert.equal(refused.status, 503);
  await ok.jobs.housekeeping();
});

test('Codex: the fallback decision is durable with the failure: a rolled-back report decides nothing, its redelivery decides once', async () => {
  const h = fallbackHarness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string };
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  // The fallback write fails: the whole report (settlement, ledger row, decision) rolls back together.
  h.store.db.exec("CREATE TRIGGER boom BEFORE INSERT ON media_attempt_fallbacks BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const failure = { lease_id: lease.lease_id, report_seq: 2, state: 'failed', error_code: 'provider_error' };
  await assert.rejects(h.jobs.report(id, failure), /boom/);
  assert.equal(attemptRow(h, id).status, 'submit_started', 'the failure is not half-applied');
  assert.equal(count(h, "SELECT COUNT(*) AS n FROM ai_run_telemetry WHERE route = 'media.image'"), 0);
  assert.equal(h.sent.length, 1);
  h.store.db.exec('DROP TRIGGER boom');
  // The worker redelivers the same report (same report_seq): applied once, one decision, one fallback.
  assert.equal((await h.jobs.report(id, failure)).status, 200);
  assert.equal((await h.jobs.report(id, failure)).status, 409);
  assert.equal(count(h, 'SELECT COUNT(*) AS n FROM media_attempt_fallbacks'), 1);
  assert.equal(count(h, "SELECT COUNT(*) AS n FROM ai_run_telemetry WHERE route = 'media.image'"), 1);
  assert.equal(h.sent.length, 2);
});

test('Codex: fallback candidates are checked against the CURRENT registry allow-list for the caller params', async () => {
  const h = fallbackHarness();
  await h.jobs.create(caller, body({ params: { seed: 5 } }), {});
  // After create: b-photo now allows seed, c-photo no longer does.
  const later = fallbackRegistry();
  later.models['b-photo'].extra_params = { seed: { type: 'integer', min: 0, max: 100 } };
  later.models['c-photo'].extra_params = {};
  reopen(h, later);
  await failFirst(h, 'provider_error');
  assert.equal(attemptRow(h, h.sent[1].attempt_id).model_id, 'b-photo');
  // Neither allows it any more: no fallback.
  const none = fallbackHarness();
  await none.jobs.create(caller, body({ params: { seed: 5 } }), {});
  const stricter = fallbackRegistry();
  stricter.models['c-photo'].extra_params = {};
  reopen(none, stricter);
  await failFirst(none, 'provider_error');
  assert.equal(none.sent.length, 1);
  assert.equal((none.store.db.prepare('SELECT outcome FROM media_attempt_fallbacks').get() as { outcome: string }).outcome, 'no_candidate');
});

test('Codex: an unknown error code is a 400 with detail unknown_error_code (lets a newer worker re-report)', async () => {
  const h = harness();
  await h.jobs.create(caller, body(), {});
  const lease = (await startLease(h)).body as { lease_id: string };
  const refused = await h.jobs.report(h.sent[0].attempt_id, { lease_id: lease.lease_id, report_seq: 1, state: 'failed', error_code: 'made_up' });
  assert.deepEqual([refused.status, (refused.body as { detail: string }).detail], [400, 'unknown_error_code']);
});

test('Codex: a report with a wrong or stale lease never opens the payload', async () => {
  assert.ok(PAYLOAD_KEYS.ok);
  // Count every look into the key ring: opening a payload must read it.
  let reads = 0;
  const counted = new Proxy(PAYLOAD_KEYS.keys, { get: (target, prop, receiver) => { if (prop === 'keys') reads += 1; return Reflect.get(target, prop, receiver); } });
  const h = harness({ AI_GATEWAY_MEDIA_PROVIDERS: 'vendor-a,vendor-b,vendor-c' }, { registry: fallbackRegistry(), payloadKeys: counted });
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  const lease = (await startLease(h)).body as { lease_id: string };
  await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 1, state: 'submit_started' });
  const before = reads;
  for (const bad of [{ lease_id: 'other', report_seq: 2 }, { lease_id: lease.lease_id, report_seq: 1 }]) {
    assert.equal((await h.jobs.report(id, { ...bad, state: 'failed', error_code: 'provider_error' })).status, 409);
  }
  assert.equal(reads, before, 'refused reports never touched the key ring');
  assert.equal((await h.jobs.report(id, { lease_id: lease.lease_id, report_seq: 2, state: 'failed', error_code: 'provider_error' })).status, 200);
  assert.ok(reads > before, 'the valid report opened the payload for the fallback check');
  assert.equal(h.sent.length, 2);
});

test('Codex: the TTL pass closes the attempt as it is now, not as it was before the payload was opened', async () => {
  const h = fallbackHarness();
  await h.jobs.create(caller, body(), {});
  const id = h.sent[0].attempt_id;
  await startLease(h); // leased, not yet submit_started: closing it now would settle 0
  h.clock.now += 61 * 60_000;
  // housekeeping runs synchronously up to its first await (opening the payload); the worker's
  // submit_started lands in that gap.
  const pass = h.jobs.housekeeping();
  h.store.db.prepare("UPDATE media_attempts SET status = 'submit_started', submit_started_at = ? WHERE id = ?").run(new Date(h.clock.now).toISOString(), id);
  await pass;
  assert.deepEqual([attemptRow(h, id).status, attemptRow(h, id).error_code, attemptRow(h, id).cost_usd], ['failed', 'timeout', 0.04], 'settled from the fresh row');
  // And a row that turned terminal in the gap is left alone (no second settlement, no fallback).
  const h2 = fallbackHarness();
  await h2.jobs.create(caller, body(), {});
  const id2 = h2.sent[0].attempt_id;
  await startLease(h2);
  h2.clock.now += 61 * 60_000;
  const pass2 = h2.jobs.housekeeping();
  h2.store.db.prepare("UPDATE media_attempts SET status = 'completed', cost_usd = 0.04 WHERE id = ?").run(id2);
  await pass2;
  assert.equal(attemptRow(h2, id2).status, 'completed');
  assert.equal(count(h2, 'SELECT COUNT(*) AS n FROM media_attempt_fallbacks'), 0);
  assert.equal(h2.sent.length, 1);
});

// ---------------------------------------------------------------- shared admission (audit 2026-12-09)
// Media used to check only the local SQLite caps, so a workspace past its shared quota could still
// queue paid media. Now it reserves on the same quota as text before anything is queued.

function fakeAdmission(refuse?: SharedAdmissionError) {
  const reserved: number[] = [];
  const settled: number[] = [];
  const admission: AiAttemptAdmission = {
    async reserve(usd) {
      if (refuse) throw refuse;
      reserved.push(usd as number);
      return { async settle(actual) { settled.push(actual as number); } };
    },
  };
  return { admission, reserved, settled };
}

test('shared admission: a queued media request reserves its price on the workspace quota', async () => {
  const h = harness();
  const quota = fakeAdmission();
  const created = await h.jobs.create(caller, body(), { idempotencyKey: 'shared-key-0001', admission: quota.admission });
  assert.equal(created.status, 202);
  assert.deepEqual(quota.reserved, [0.04]);
  assert.deepEqual(quota.settled, [0.04]);
  assert.equal(h.sent.length, 1);
  // A replay of the same request reserves nothing more.
  const again = await h.jobs.create(caller, body(), { idempotencyKey: 'shared-key-0001', admission: quota.admission });
  assert.equal(again.status, 200);
  assert.deepEqual(quota.reserved, [0.04]);
});

test('shared admission: an exhausted workspace quota queues nothing', async () => {
  const h = harness();
  const quota = fakeAdmission(new SharedAdmissionError(429, 'shared_quota_exhausted'));
  const refused = await h.jobs.create(caller, body(), { admission: quota.admission });
  assert.equal(refused.status, 429);
  assert.equal((refused.body as { error: string }).error, 'budget_exceeded');
  assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM media_requests').get() as { n: number }).n, 0);
  assert.equal(h.sent.length, 0);
  const down = await h.jobs.create(caller, body(), { admission: fakeAdmission(new SharedAdmissionError(503, 'shared_admission_unavailable')).admission });
  assert.equal(down.status, 503);
  assert.equal(h.sent.length, 0);
});

test('shared admission: a request refused locally settles its shared reservation at 0', async () => {
  const h = harness({ AI_GATEWAY_MEDIA_MAX_ACTIVE_PER_SUBJECT: '1' });
  const quota = fakeAdmission();
  assert.equal((await h.jobs.create(caller, body(), { admission: quota.admission })).status, 202);
  const second = await h.jobs.create(caller, body({ prompt: 'another prompt' }), { admission: quota.admission });
  assert.equal(second.status, 429);
  assert.deepEqual(quota.settled, [0.04, 0]);
});
