/**
 * Characterization test for the request validation of media jobs (`validate` in api/media/jobs.ts), recorded from the code
 * BEFORE it was split into one validator per job kind. Generated bodies go through `create` as dry runs; the status and
 * body of every answer (messages and the order in which errors are found) are hashed, and the digest must not change.
 * GOLDEN_DUMP=<file> writes every case as one JSON line.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadTelemetryMigration, openTelemetryStore } from '../api/ai-gateway-service/store.js';
import { parsePayloadKeys } from '../api/media/crypto.js';
import { createMediaJobs } from '../api/media/jobs.js';
import { MEDIA_GENERATION_REGISTRY_SCHEMA, type MediaGenerationRegistry } from '../api/media/registry.js';

const PAYLOAD_KEYS = parsePayloadKeys(JSON.stringify({ current: 'k1', keys: { k1: Buffer.alloc(32, 7).toString('base64') } }));
const PRICING = (usd: Record<string, number>, unit: 'image' | 'second') => ({
  unit, cost_source: 'registry' as const, cancel_policy: 'free' as const, usd, source: 'https://vendor-a.example/pricing', checked_at: '2026-11-11',
});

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
        pricing: PRICING({ '1:1|standard': 0.04 }, 'image'), own_eval: null,
      },
      'b-photo': {
        provider: 'vendor-a', provider_model: 'photo-2', kind: 'image', enabled: true,
        capabilities: { aspects: ['1:1', '16:9'], resolutions: ['standard', 'hd'], references: 0, max_n: 2, formats: ['png', 'webp'] },
        param_map: { aspect: { '1:1': { size: '1024x1024' }, '16:9': { size: '1792x1024' } }, resolution: { standard: {}, hd: { quality: 'high' } } },
        extra_params: { mood: { type: 'string', values: ['calm', 'bold'] }, strength: { type: 'number', min: 0, max: 1 }, loud: { type: 'boolean' } },
        pricing: PRICING({ '1:1|standard': 0.05, '1:1|hd': 0.08, '16:9|standard': 0.06, '16:9|hd': 0.1 }, 'image'), own_eval: null,
      },
      'c-photo': {
        provider: 'vendor-a', provider_model: 'photo-4', kind: 'image', enabled: true,
        capabilities: { aspects: ['1:1'], resolutions: ['standard'], references: 0 },
        param_map: { aspect: { '1:1': {} }, resolution: { standard: {} } }, extra_params: {},
        pricing: PRICING({ '1:1|standard': 0.02 }, 'image'), own_eval: null,
      },
      'off-photo': {
        provider: 'vendor-a', provider_model: 'photo-3', kind: 'image', enabled: false,
        capabilities: { aspects: ['1:1'], resolutions: ['standard'], references: 0 },
        param_map: { aspect: { '1:1': {} }, resolution: { standard: {} } }, extra_params: {},
        pricing: PRICING({ '1:1|standard': 0.01 }, 'image'), own_eval: null,
      },
      'v-clip': {
        provider: 'vendor-a', provider_model: 'clip-1', kind: 'video', enabled: true,
        capabilities: { aspects: ['9:16', '16:9'], resolutions: ['standard'], seconds: [5, 10], references: 0 },
        param_map: { aspect: { '9:16': { size: '720x1280' }, '16:9': { size: '1280x720' } }, resolution: { standard: {} } },
        extra_params: {},
        pricing: PRICING({ '9:16|standard': 0.1, '16:9|standard': 0.1 }, 'second'), own_eval: null,
      },
    },
    profiles: {
      'social-photo': { kind: 'image', defaults: { aspect: '1:1', resolution: 'standard' }, models: ['a-photo'] },
      'wide-photo': { kind: 'image', defaults: { aspect: '16:9' }, models: ['a-photo', 'b-photo'] },
      'plain-photo': { kind: 'image', defaults: { aspect: '1:1' }, models: ['c-photo'] },
      'bare-photo': { kind: 'image', defaults: {}, models: ['a-photo'] },
      'short-clip': { kind: 'video', defaults: { aspect: '9:16', seconds: 5 }, models: ['v-clip'] },
      'bare-clip': { kind: 'video', defaults: {}, models: ['v-clip'] },
    },
  };
}

function manager() {
  assert.ok(PAYLOAD_KEYS.ok);
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  return createMediaJobs({
    db: store.db,
    record: (event) => store.record(event),
    registry: registry(),
    env: {
      AI_GATEWAY_MEDIA_ENABLED: 'true', AI_GATEWAY_MEDIA_PROVIDERS: 'vendor-a', AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '10',
      AI_GATEWAY_MEDIA_SUBJECT_HASH_KEY: 'MARKER_subject_hash_key', AI_GATEWAY_MEDIA_MAX_PROMPT_CHARS: '40',
    },
    payloadKeys: PAYLOAD_KEYS.keys,
    queueKey: 'MARKER_queue_key_for_tests_only_32b',
    now: () => new Date('2026-11-11T10:00:00Z'),
    enqueue: async () => undefined,
  });
}

// ---------- generated bodies ----------
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ABSENT = Symbol('absent');
const pick = <T>(r: () => number, list: T[]): T => list[Math.floor(r() * list.length)];
const POOLS: Record<string, unknown[]> = {
  kind: ['image', 'image', 'video', 'video', 'audio', 5, null, ABSENT],
  mode: [ABSENT, ABSENT, 'single', 'compare', 'x'],
  profile: ['social-photo', 'wide-photo', 'plain-photo', 'bare-photo', 'short-clip', 'bare-clip', 'nope', 5, ABSENT],
  models: [ABSENT, ABSENT, ABSENT, ['a-photo'], ['b-photo'], ['a-photo', 'b-photo'], ['a-photo', 'a-photo'], [], ['a-photo', 'b-photo', 'v-clip', 'x', 'y'], ['off-photo'], ['c-photo'], ['a-photo', 'c-photo'], ['v-clip'], ['nope'], 'x', [5]],
  prompt: ['a red square', 'a red square', 'a red square', '', '   ', 'x'.repeat(41), 'x'.repeat(40), 5, ABSENT],
  negative_prompt: [ABSENT, ABSENT, ABSENT, 'blurry', 'x'.repeat(41), 5],
  aspect: [ABSENT, ABSENT, '1:1', '16:9', '9:16', '4:3', 5],
  resolution: [ABSENT, ABSENT, 'standard', 'hd', '4k', 5],
  n: [ABSENT, ABSENT, 1, 2, 3, 4, 5, 0, -1, 1.5, '2', null],
  seconds: [ABSENT, ABSENT, 5, 10, 7, 0, -5, 2.5, '5', null],
  audio: [ABSENT, ABSENT, ABSENT, true, false, 'yes'],
  format: [ABSENT, ABSENT, 'png', 'jpeg', 'webp', 'gif', 5],
  params: [ABSENT, ABSENT, {}, { seed: 5 }, { seed: 500 }, { seed: 'x' }, { seed: 1.5 }, { mood: 'calm' }, { mood: 'loud' }, { mood: 5 }, { strength: 0.5 }, { strength: 2 }, { strength: NaN }, { loud: true }, { loud: 'y' }, { nope: 1 }, { constructor: 1 }, { __proto__x: 1 }, 'x', [], null],
  route: ['portfolio.hero', 'portfolio.hero', 'Bad Route', '', 5, ABSENT, 'a'.repeat(65)],
  privacy_class: ['internal', 'internal', 'public', 'private', 'restricted', 'secret', 5, ABSENT],
  purpose: [ABSENT, ABSENT, ABSENT, 'a purpose', 'p'.repeat(201), 5],
  dry_run: [true, true, true, true, true, true, true, true, 'yes', 1, null],
  expected_reserved_usd: [ABSENT, ABSENT, ABSENT, 0.04, 1, 100, 0, -1, 'x', NaN, Infinity],
  blind: [ABSENT, ABSENT, ABSENT, ABSENT, ABSENT, ABSENT, true],
  n_models: [ABSENT, ABSENT, ABSENT, ABSENT, ABSENT, ABSENT, 2],
  references: [ABSENT, ABSENT, ABSENT, ABSENT, ABSENT, ABSENT, [], ['x']],
  zzz: [ABSENT, ABSENT, ABSENT, ABSENT, ABSENT, ABSENT, ABSENT, 1],
};
const BASES: Array<Record<string, unknown>> = [
  { kind: 'image', profile: 'social-photo', prompt: 'a red square', route: 'portfolio.hero', privacy_class: 'internal', dry_run: true },
  { kind: 'image', models: ['a-photo', 'b-photo'], aspect: '16:9', prompt: 'a red square', route: 'portfolio.hero', privacy_class: 'public', n: 2, format: 'webp', dry_run: true },
  { kind: 'video', profile: 'short-clip', prompt: 'a red square', route: 'portfolio.hero', privacy_class: 'internal', seconds: 10, dry_run: true },
  { kind: 'video', models: ['v-clip'], aspect: '16:9', prompt: 'a red square', route: 'portfolio.hero', privacy_class: 'internal', seconds: 5, audio: true, dry_run: true },
];
const RAW_NON_OBJECTS: unknown[] = [null, undefined, 'x', 5, [], [{}], true];

function body(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) if (v !== ABSENT) out[k] = v;
  return out;
}
function* bodies(): Generator<unknown> {
  yield* RAW_NON_OBJECTS;
  for (const base of BASES) {
    yield base;
    // one field changed at a time, to every value its pool holds
    for (const [key, pool] of Object.entries(POOLS)) for (const value of pool) yield body({ ...base, [key]: value });
    // and each field dropped (not dry_run: a real request would be created, with random ids)
    for (const key of Object.keys(base).filter((k) => k !== 'dry_run')) { const copy = { ...base }; delete copy[key]; yield copy; }
  }
  const r = prng(4242);
  for (let i = 0; i < 25000; i++) {
    const fields: Record<string, unknown> = {};
    for (const [key, pool] of Object.entries(POOLS)) fields[key] = pool[Math.floor(r() * pool.length)];
    // keep many bodies close to valid so the later checks are reached
    if (r() < 0.5) { fields.prompt = 'a red square'; fields.route = 'portfolio.hero'; fields.privacy_class = 'internal'; fields.dry_run = true; fields.mode = ABSENT; fields.blind = ABSENT; fields.n_models = ABSENT; fields.references = ABSENT; fields.zzz = ABSENT; fields.audio = ABSENT; }
    if (r() < 0.5) { fields.params = ABSENT; fields.expected_reserved_usd = ABSENT; fields.purpose = ABSENT; fields.negative_prompt = ABSENT; fields.format = ABSENT; }
    if (r() < 0.8) fields.kind = r() < 0.5 ? 'image' : 'video';
    if (r() < 0.75) fields.models = ABSENT;
    if (fields.models === ABSENT && r() < 0.8) fields.profile = pick(r, ['social-photo', 'wide-photo', 'bare-photo', 'short-clip', 'bare-clip']);
    if (r() < 0.5) { fields.blind = ABSENT; fields.n_models = ABSENT; fields.references = ABSENT; fields.zzz = ABSENT; fields.mode = ABSENT; fields.audio = ABSENT; }
    yield body(fields);
  }
}

const EXPECTED = { count: 25818, sha: '8ca32153d362634df1bf78db39f5cc43838c0771ea51f8a8c69d5d0b78a4de7a' };

test('characterization: media job validation keeps its status, message and order of errors', async () => {
  const jobs = manager();
  const hash = createHash('sha256');
  const lines: string[] = [];
  let count = 0;
  const answers = new Map<string, number>();
  for (const raw of bodies()) {
    const result = await jobs.create({ subject: 'client-a' }, raw, {});
    const text = `${JSON.stringify(raw, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v))} -> ${JSON.stringify(result)}`;
    hash.update(text);
    hash.update('\n');
    count += 1;
    const key = `${result.status} ${(result.body as { detail?: string; error?: string }).detail ?? (result.body as { error?: string }).error ?? 'ok'}`;
    answers.set(key, (answers.get(key) ?? 0) + 1);
    if (process.env.GOLDEN_DUMP) lines.push(text);
  }
  if (process.env.GOLDEN_DUMP) writeFileSync(process.env.GOLDEN_DUMP, lines.join('\n'));
  if (process.env.GOLDEN_SUMMARY) writeFileSync(process.env.GOLDEN_SUMMARY, [...answers].sort().map(([k, v]) => `${v}\t${k}`).join('\n'));
  assert.deepEqual({ count, sha: hash.digest('hex') }, EXPECTED);
});
