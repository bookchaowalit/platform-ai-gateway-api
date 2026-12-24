// SPEC-007: capability discovery and planning. No provider is ever called.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  capabilityOptions, capabilitySnapshot, DEFAULT_CAPABILITY_REGISTRY, estimateUsd, parseCapabilityPlan, planCapability, validateCapabilityRegistry,
  type CapabilityCaller, type GatewayFacts,
} from '../api/ai_capabilities.js';
import { createAiGatewayService } from '../api/ai-gateway-service/service.js';
import { loadTelemetryMigration, openTelemetryStore } from '../api/ai-gateway-service/store.js';

const asAny = (value: unknown): any => value;
const TASKS = Object.keys(DEFAULT_CAPABILITY_REGISTRY.tasks);
const ALL_LOCAL = TASKS.flatMap((t) => Object.entries(DEFAULT_CAPABILITY_REGISTRY.tasks[t].options).filter(([, o]) => o.executor === 'local').map(([id]) => id));
const FULL: CapabilityCaller = { scopes: ['ai:generate', 'ai:image', 'ai:video'], gatewayBudgetUsd: 5 };

function facts(env: NodeJS.ProcessEnv = {}, media: GatewayFacts['media']['models'] = []): GatewayFacts {
  return {
    env: { AI_GATEWAY_INPUT_USD_PER_1K: '0.001', AI_GATEWAY_OUTPUT_USD_PER_1K: '0.002', ...env },
    text: { configured: true, provider: 'openai', models: { fast: 'm', balanced: 'm', quality: 'm' }, default_token_budget: 4000, own_models: false },
    media: { configured: true, models: media },
  };
}
const IMAGE = { id: 'openai-image', kind: 'image' as const, provider: 'openai', provider_model: 'gpt-image-1.5', enabled: true, provider_on: true, max_usd: 0.21 };
const plan = (body: Record<string, unknown>, f = facts(), caller = FULL) => asAny(planCapability(parseCapabilityPlan(body), f, caller));
const reason = (result: any, option: string) => result.skipped.find((s: any) => s.option === option)?.reason;

test('SPEC-007 AC-01 the shipped registry is valid and a broken one names the entry', () => {
  assert.deepEqual(validateCapabilityRegistry(DEFAULT_CAPABILITY_REGISTRY), []);
  const broken = structuredClone(DEFAULT_CAPABILITY_REGISTRY);
  delete broken.tasks.lip_sync.options['fal-latentsync'].price;
  broken.tasks.vision.options['local-qwen3-vl'].quality = 9;
  asAny(broken.tasks.rig_3d.options['local-unirig']).price = { unit: 'run', usd: 1, source: 'x' };
  const problems = validateCapabilityRegistry(broken).join('\n');
  for (const id of ['fal-latentsync', 'local-qwen3-vl', 'local-unirig']) assert.match(problems, new RegExp(id));
  assert.deepEqual(validateCapabilityRegistry(null), ['registry is malformed']);
});

test('SPEC-007 AC-02 every task is listed with an honest support state', () => {
  const tasks = asAny(capabilitySnapshot(facts())).tasks;
  const support = Object.fromEntries(tasks.map((t: any) => [t.task, t.support]));
  for (const t of ['embedding', 'reranking']) assert.equal(support[t], 'unsupported');
  for (const t of ['lip_sync', 'music']) assert.equal(support[t], 'listed');
  for (const t of ['text_generation', 'image_generation', 'video_generation', 'speech_to_text', 'text_to_speech', 'sound_effects', 'model_3d']) assert.equal(support[t], 'supported');
  const paid = tasks.flatMap((t: any) => t.options).filter((o: any) => o.executor === 'external');
  assert.ok(paid.length > 0 && paid.every((o: any) => o.state === 'disabled'));
});

for (const task of TASKS) {
  test(`SPEC-007 AC-03 ${task}: the defaults never pick a paid option`, () => {
    const everythingOn = facts({ AI_CAPABILITY_EXTERNAL_PROVIDERS: 'fal' }, [IMAGE]);
    // Nothing said: no policy, no money, nothing installed.
    assert.equal(plan({ task }, everythingOn).selected, null);
    for (const policy of ['local_only', 'economy', 'balanced', 'premium']) {
      const got = plan({ task, policy, privacy_class: 'public', installed: ALL_LOCAL }, everythingOn);
      for (const pick of [got.selected, ...got.alternatives].filter(Boolean)) {
        assert.equal(pick.executor, 'local');
        assert.equal(pick.estimated_usd, 0);
      }
    }
    // Local only stays local however much money is allowed.
    assert.equal(plan({ task, policy: 'local_only', max_usd: 100, privacy_class: 'public' }, everythingOn).selected, null);
  });

  test(`SPEC-007 AC-04 ${task}: each paid option needs its provider on, money and public data`, () => {
    for (const [id, option] of Object.entries(DEFAULT_CAPABILITY_REGISTRY.tasks[task].options).filter(([, o]) => o.executor === 'external')) {
      const ask = { task, policy: 'custom', option: id, units: 1, max_usd: 5, privacy_class: 'internal' };
      const on = facts({ AI_CAPABILITY_EXTERNAL_PROVIDERS: ` ${option.provider} ` });
      assert.equal(plan(ask, on).selected.option, id);
      assert.equal(reason(plan(ask), id), 'disabled');
      assert.equal(reason(plan({ ...ask, max_usd: 0 }, on), id), 'over_max_usd');
      assert.equal(reason(plan({ ...ask, privacy_class: 'private' }, on), id), 'privacy');
      assert.equal(reason(plan({ ...ask, commercial: true }, on), id), option.commercial_use === 'yes' ? undefined : 'commercial_use');
    }
  });
}

test('SPEC-007 AC-05 policies order the same options differently', () => {
  const f = facts({ AI_CAPABILITY_EXTERNAL_PROVIDERS: 'fal' });
  const ask = { task: 'image_to_video', units: 5, max_usd: 2, privacy_class: 'public', installed: ['local-wan-vace'] };
  assert.equal(plan({ ...ask, policy: 'economy' }, f).selected.option, 'local-wan-vace');
  const balanced = plan({ ...ask, policy: 'balanced' }, f);
  assert.equal(balanced.selected.option, 'fal-wan22-480p');
  assert.equal(balanced.selected.estimated_usd, 0.2);
  const premium = plan({ ...ask, policy: 'premium' }, f);
  assert.equal(premium.selected.option, 'fal-kling-25-turbo');
  assert.equal(premium.selected.estimated_usd, 0.35);
  // The next choice after a failure is one that passed the same limits.
  assert.ok(premium.alternatives.every((a: any) => a.estimated_usd <= 2));
  assert.equal(plan({ ...ask, policy: 'premium', max_usd: 0.3 }, f).selected.option, 'fal-wan22-480p');
});

test('SPEC-007 AC-06 custom is never replaced by another option', () => {
  const f = facts({ AI_CAPABILITY_EXTERNAL_PROVIDERS: 'fal' });
  const got = plan({ task: 'model_3d', policy: 'custom', option: 'local-hunyuan3d-mini', installed: ['local-triposr'], max_usd: 5 }, f);
  assert.equal(got.status, 'no_option');
  assert.equal(reason(got, 'local-hunyuan3d-mini'), 'not_installed');
  assert.equal(reason(got, 'local-triposr'), 'not_requested');
  assert.throws(() => plan({ task: 'model_3d', policy: 'custom', option: 'local-sdxl' }), /not one of this task/);
});

test('SPEC-007 AC-07 gateway routes need the scope, the budget and a known price', () => {
  const f = facts({}, [IMAGE]);
  const ask = { task: 'image_generation', policy: 'premium', max_usd: 1, privacy_class: 'internal' };
  assert.equal(plan(ask, f).selected.option, 'gateway-openai-image');
  assert.equal(plan(ask, f).selected.endpoint, '/api/ai/media/requests');
  assert.equal(reason(plan(ask, f, { ...FULL, scopes: ['api:read'] }), 'gateway-openai-image'), 'scope');
  assert.equal(reason(plan(ask, f, { ...FULL, gatewayBudgetUsd: 0 }), 'gateway-openai-image'), 'budget');
  assert.equal(reason(plan({ ...ask, units: 4, max_usd: 5 }, f, { ...FULL, gatewayBudgetUsd: 0.5 }), 'gateway-openai-image'), 'budget');
  assert.equal(reason(plan(ask, facts({}, [{ ...IMAGE, max_usd: asAny(null) }])), 'gateway-openai-image'), 'no_price');
  assert.equal(reason(plan(ask, facts({}, [{ ...IMAGE, provider_on: false }])), 'gateway-openai-image'), 'disabled');

  const text = { task: 'text_generation', policy: 'balanced', max_usd: 0.05, privacy_class: 'internal' };
  assert.equal(plan(text).selected.estimated_usd, 0.008);
  // The dearer fallback provider is what the estimate counts.
  assert.equal(plan(text, facts({ AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K: '0.01' })).selected.estimated_usd, 0.04);
  assert.equal(reason(plan(text, facts({ AI_GATEWAY_INPUT_USD_PER_1K: '' })), 'gateway-text-quality'), 'no_price');
  const own = facts();
  own.text.own_models = true;
  assert.equal(reason(plan(text, own), 'gateway-text-quality'), 'no_price');
});

test('SPEC-007 AC-08 commercial work skips a licence that is not clear', () => {
  const ask = { task: 'text_to_speech', installed: ['local-f5-tts-thai'], commercial: true };
  assert.equal(reason(plan(ask), 'local-f5-tts-thai'), 'commercial_use');
  assert.equal(plan({ ...ask, commercial: false }).selected.option, 'local-f5-tts-thai');
});

test('SPEC-007 AC-09 music is listed and never planned; unsupported tasks say so', () => {
  assert.equal(reason(plan({ task: 'music', installed: ['local-ace-step'] }), 'local-ace-step'), 'metadata_only');
  assert.equal(plan({ task: 'embedding' }).status, 'unsupported');
});

test('SPEC-007 AC-10 malformed plans are refused', () => {
  for (const body of [null, [], {}, { task: 'nope' }, { task: 'constructor' }, { task: 'vision', extra: 1 }, { task: 'vision', policy: 'custom' },
    { task: 'vision', option: 'local-qwen3-vl' }, { task: 'vision', units: 0 }, { task: 'vision', units: '1' }, { task: 'vision', max_usd: -1 },
    { task: 'vision', max_usd: 101 }, { task: 'vision', privacy_class: 'x' }, { task: 'vision', installed: 'a' }, { task: 'vision', commercial: 'yes' }]) {
    assert.throws(() => parseCapabilityPlan(body), JSON.stringify(body));
  }
});

test('SPEC-007 a minimum charge counts for a short job', () => {
  const option = capabilityOptions('lip_sync', facts()).find((o) => o.id === 'fal-latentsync')!;
  assert.equal(estimateUsd(option, 3), 0.2);
  assert.equal(estimateUsd(option, 100), 0.5);
});

test('SPEC-007 AC-11 over HTTP: api:read reads and plans, nobody else does, and nothing is spent', async () => {
  const reader = randomBytes(24).toString('base64url');
  const writer = randomBytes(24).toString('base64url');
  const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
  const dir = mkdtempSync(join(tmpdir(), 'capabilities-'));
  const store = openTelemetryStore(join(dir, 'gateway.sqlite'), loadTelemetryMigration());
  const lines: unknown[] = [];
  const service = createAiGatewayService({
    env: {
      API_TOKENS_JSON: JSON.stringify([
        { subject: 'prod-wsl', token_hash: hash(reader), scopes: ['api:read'] },
        { subject: 'writer', token_hash: hash(writer), scopes: ['ai:generate'] },
      ]),
    },
    store,
    log: (line) => lines.push(line),
    mediaHousekeepingMs: 0,
  });
  await new Promise<void>((resolve) => { service.server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}`;
  const call = (path: string, token: string, body?: unknown) => fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const listed = await call('/api/ai/capabilities', reader);
    assert.equal(listed.status, 200);
    const body = asAny(await listed.json());
    assert.equal(body.contract, 'solo-empire.ai-capabilities.v1');
    assert.equal(body.tasks.length, TASKS.length);
    assert.equal(body.tasks.find((t: any) => t.task === 'text_generation').options.find((o: any) => o.executor === 'gateway').state, 'not_configured');
    assert.equal((await call('/api/ai/capabilities', writer)).status, 403);
    assert.equal((await call('/api/ai/capabilities', 'x'.repeat(32))).status, 401);
    assert.equal((await call('/api/ai/capabilities', reader, {})).status, 405);

    const planned = await call('/api/ai/capabilities/plan', reader, { task: 'image_generation', installed: ['local-sdxl'] });
    assert.equal(planned.status, 200);
    assert.equal(asAny(await planned.json()).selected.tool, 'gen');
    // A read token on a gateway with no budget: a paid route is out even with money allowed.
    const paid = asAny(await (await call('/api/ai/capabilities/plan', reader, { task: 'image_generation', policy: 'premium', max_usd: 5, privacy_class: 'public' })).json());
    assert.equal(paid.selected, null);
    const bad = await call('/api/ai/capabilities/plan', reader, { task: 'nope' });
    assert.equal(bad.status, 400);
    assert.equal(asAny(await bad.json()).code, 'unknown_task');
    assert.equal((await call('/api/ai/capabilities/plan', writer, { task: 'vision' })).status, 403);
    assert.equal((await call('/api/ai/capabilities/plan', reader)).status, 405);
    assert.equal(asAny(store.db.prepare('SELECT COUNT(*) AS n FROM ai_run_telemetry').get()).n, 0);
    assert.ok(lines.some((l) => asAny(l).event === 'capability.planned' && asAny(l).option === 'local-sdxl'));
  } finally {
    service.server.closeAllConnections();
    await new Promise<void>((resolve) => { service.server.close(() => resolve()); });
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
