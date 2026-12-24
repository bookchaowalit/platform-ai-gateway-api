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
const FULL: CapabilityCaller = { scopes: ['ai:generate', 'ai:image', 'ai:video'], affords: (_kind, usd) => usd <= 5 };

function facts(env: NodeJS.ProcessEnv = {}, media: GatewayFacts['media']['models'] = []): GatewayFacts {
  return {
    env: { AI_GATEWAY_INPUT_USD_PER_1K: '0.001', AI_GATEWAY_OUTPUT_USD_PER_1K: '0.002', ...env },
    text: { configured: true, provider: 'openai', models: { fast: 'gpt-6-luna', balanced: 'gpt-6-luna', quality: 'gpt-6-luna' }, default_token_budget: 4000, max_output_tokens: 4096, own_rates: {}, fallback_models: { fast: null, balanced: null, quality: null } },
    media: { configured: true, models: media },
  };
}
const IMAGE = { id: 'openai-image', kind: 'image' as const, provider: 'openai', provider_model: 'gpt-image-1.5', enabled: true, provider_on: true, max_usd: 0.21, max_n: 4, seconds: [], privacy_classes: ['public', 'internal'] };
const plan = (body: Record<string, unknown>, f = facts(), caller = FULL) => asAny(planCapability(parseCapabilityPlan(body), f, caller));
const reason = (result: any, option: string) => result.skipped.find((s: any) => s.option === option)?.reason;

test('SPEC-007 AC-01 the shipped registry is valid and a broken one names the entry', () => {
  assert.deepEqual(validateCapabilityRegistry(DEFAULT_CAPABILITY_REGISTRY), []);
  const broken = structuredClone(DEFAULT_CAPABILITY_REGISTRY);
  delete broken.tasks.lip_sync.options['fal-latentsync'].price;
  broken.tasks.post_caption.options['local-qwen3-posttext'].quality = 9;
  asAny(broken.tasks.rig_3d.options['local-unirig']).price = { unit: 'run', usd: 1, source: 'x' };
  const problems = validateCapabilityRegistry(broken).join('\n');
  for (const id of ['fal-latentsync', 'local-qwen3-posttext', 'local-unirig']) assert.match(problems, new RegExp(id));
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
      const ask = { task, policy: 'custom', option: id, estimate_usd: 0.3, max_usd: 5, privacy_class: 'internal' };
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
  assert.equal(reason(plan(ask, f, { ...FULL, affords: () => false }), 'gateway-openai-image'), 'budget');
  assert.equal(reason(plan({ ...ask, units: 4, max_usd: 5 }, f, { ...FULL, affords: (kind, usd) => kind === 'media' && usd <= 0.5 }), 'gateway-openai-image'), 'budget');
  assert.equal(reason(plan(ask, facts({}, [{ ...IMAGE, max_usd: asAny(null) }])), 'gateway-openai-image'), 'no_price');
  assert.equal(reason(plan(ask, facts({}, [{ ...IMAGE, provider_on: false }])), 'gateway-openai-image'), 'disabled');

  const text = { task: 'text_generation', policy: 'balanced', max_usd: 1, privacy_class: 'internal' };
  // A limit of 4000: up to 48000 bytes in and 4000 out.
  assert.equal(plan(text).selected.estimated_usd, 0.056);
  // A first try that failed can be billed too, so the fallback comes on top.
  const twice = facts({ AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K: '0.001', AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K: '0.01' });
  assert.equal(plan(text, twice).selected.estimated_usd, 0.056); // rates, but no fallback model
  twice.text.fallback_models.quality = 'other';
  assert.equal(plan({ ...text, policy: 'premium' }, twice).selected.estimated_usd, 0.144);
  const same = facts();
  same.text.fallback_models = { fast: 'other', balanced: 'other', quality: 'other' };
  assert.equal(plan(text, same).selected.estimated_usd, 0.112); // no rates of its own: the main ones
  assert.equal(reason(plan(text, facts({ AI_GATEWAY_INPUT_USD_PER_1K: '' })), 'gateway-text-quality'), 'no_price');
  const own = facts();
  own.text.models.quality = 'big';
  own.text.own_rates = { quality: { input: 0.01, output: 0.01 } };
  assert.equal(plan(text, own).selected.option, 'gateway-text-balanced');
  assert.equal(plan(text, own).selected.estimated_usd, 0.056);
  assert.equal(plan({ ...text, policy: 'premium' }, own).selected.estimated_usd, 0.52);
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
    { task: 'model_3d', option: 'local-triposr' }, { task: 'model_3d', estimate_usd: 1 }, { task: 'model_3d', policy: 'custom', option: 'local-triposr', estimate_usd: 0 }, { task: 'vision', units: 0 }, { task: 'vision', units: '1' }, { task: 'vision', max_usd: -1 },
    { task: 'vision', max_usd: 101 }, { task: 'vision', privacy_class: 'x' }, { task: 'vision', installed: 'a' }, { task: 'vision', commercial: 'yes' }]) {
    assert.throws(() => parseCapabilityPlan(body), JSON.stringify(body));
  }
});

test('SPEC-007 AC-12 a price that depends on size needs the caller to count it', () => {
  const f = facts({ AI_CAPABILITY_EXTERNAL_PROVIDERS: 'fal' });
  const ask = { task: 'video_background_removal', policy: 'custom', option: 'fal-ben-v2', units: 8, max_usd: 0.5, privacy_class: 'public' };
  assert.equal(reason(plan(ask, f), 'fal-ben-v2'), 'no_price');
  assert.equal(reason(plan({ ...ask, estimate_usd: 1 }, f), 'fal-ben-v2'), 'over_max_usd');
  assert.equal(plan({ ...ask, estimate_usd: 0.4 }, f).selected.estimated_usd, 0.4);
  // The provider's minimum still counts, and our own routes keep their price card.
  assert.equal(plan({ ...ask, task: 'lip_sync', option: 'fal-latentsync', estimate_usd: 0.01 }, f).selected.estimated_usd, 0.2);
  // A price that can be counted here is not lowered by the caller's count, only raised.
  const kling = { ...ask, task: 'image_to_video', option: 'fal-kling-25-turbo', units: 10 };
  assert.equal(reason(plan({ ...kling, max_usd: 0.35, estimate_usd: 0.35 }, f), 'fal-kling-25-turbo'), 'over_max_usd');
  assert.equal(plan({ ...kling, max_usd: 1, estimate_usd: 0.8 }, f).selected.estimated_usd, 0.8);
  assert.equal(plan({ ...ask, task: 'image_generation', option: 'gateway-openai-image', units: 1, estimate_usd: 0.01 }, facts({}, [IMAGE])).selected.estimated_usd, 0.21);
});

test('SPEC-007 AC-13 only amounts the tool can make are planned', () => {
  const f = facts({ AI_CAPABILITY_EXTERNAL_PROVIDERS: 'fal' }, [IMAGE]);
  const ask = { policy: 'premium', max_usd: 5, privacy_class: 'public' };
  assert.equal(reason(plan({ ...ask, task: 'image_to_video', units: 1 }, f), 'fal-kling-25-turbo'), 'units');
  assert.equal(plan({ ...ask, task: 'image_to_video', units: 10 }, f).selected.option, 'fal-kling-25-turbo');
  const pictures = (units: number) => plan({ ...ask, task: 'image_generation', units, installed: ['local-sdxl'] }, f);
  assert.equal(reason(pictures(1.5), 'gateway-openai-image'), 'units');
  assert.equal(reason(pictures(1.5), 'local-sdxl'), 'units');
  assert.equal(pictures(4).selected.option, 'gateway-openai-image');
  assert.equal(pictures(5).selected.option, 'local-sdxl'); // the endpoint takes at most 4
  assert.equal(reason(plan({ ...ask, task: 'sound_effects', units: 0.1 }, f), 'fal-elevenlabs-sfx'), 'units');
  assert.equal(reason(plan({ ...ask, policy: 'custom', option: 'fal-kling-25-turbo', task: 'image_to_video', units: 3, estimate_usd: 1 }, f), 'fal-kling-25-turbo'), 'units');
  // Nothing said about the amount: the smallest one the option makes.
  const least = plan({ ...ask, task: 'image_to_video' }, f).selected;
  assert.deepEqual([least.units, least.unit, least.estimated_usd], [5, 'second', 0.35]);
});

test('SPEC-007 AC-15 a gateway provider that takes public data only is not planned for internal', () => {
  const f = facts({}, [{ ...IMAGE, privacy_classes: ['public'] }]);
  const ask = { task: 'image_generation', policy: 'premium', max_usd: 1 };
  assert.equal(reason(plan({ ...ask, privacy_class: 'internal' }, f), 'gateway-openai-image'), 'privacy');
  assert.equal(plan({ ...ask, privacy_class: 'public' }, f).selected.option, 'gateway-openai-image');
  const open = facts({}, [{ ...IMAGE, privacy_classes: ['public', 'internal', 'private'] }]);
  assert.equal(reason(plan({ ...ask, privacy_class: 'private' }, open), 'gateway-openai-image'), 'privacy');
});

test('SPEC-007 AC-14 an option fits its task and says how to run it', () => {
  const f = facts({ AI_CAPABILITY_EXTERNAL_PROVIDERS: 'fal' });
  const ask = { policy: 'custom', estimate_usd: 0.5, max_usd: 5, privacy_class: 'public' };
  assert.deepEqual(plan({ ...ask, task: 'lip_sync', option: 'fal-sync-2' }, f).selected.settings, { MODEL: 'sync' });
  const ids = (task: string, g = f) => capabilityOptions(task, g).map((o) => o.id);
  assert.ok(!ids('sound_effects').includes('fal-mmaudio')); // it needs a video
  assert.deepEqual(ids('video_sound'), ['fal-mmaudio']);
  assert.ok(!ids('text_to_speech').includes('local-chatterbox')); // it takes a recording
  assert.deepEqual(ids('vision'), ['gateway-vision-fast', 'gateway-vision-balanced', 'gateway-vision-quality']);
  assert.deepEqual(ids('background_removal'), ['local-birefnet']); // the paid one takes video only
  const textOnly = facts();
  textOnly.text.models = { fast: 'words-only', balanced: 'words-only', quality: 'words-only' };
  assert.deepEqual(ids('vision', textOnly), []);
  assert.deepEqual(ids('text_generation', textOnly), ['gateway-text-fast', 'gateway-text-balanced', 'gateway-text-quality']);
});

test('SPEC-007 AC-16 a plan can be run as it is given: model id, needed settings, length of the file', () => {
  const f = facts({ AI_CAPABILITY_EXTERNAL_PROVIDERS: 'fal' }, [IMAGE]);
  const ask = { policy: 'custom', max_usd: 1, privacy_class: 'internal' };
  assert.equal(plan({ ...ask, task: 'image_generation', option: 'gateway-openai-image' }, f).selected.model_id, 'openai-image');
  assert.ok(plan({ ...ask, task: 'lora_image_generation', option: 'local-sdxl-with-lora', installed: ['local-sdxl-with-lora'] }, f).selected.needs.LORA);
  for (const [task, option] of [['lip_sync', 'fal-sync-2'], ['video_sound', 'fal-mmaudio']]) {
    assert.equal(reason(plan({ ...ask, task, option }, f), option), 'no_price');
    assert.equal(plan({ ...ask, task, option, units: 10 }, f).selected.option, option);
  }
  assert.equal(reason(plan({ ...ask, task: 'lip_sync', option: 'fal-sync-2', units: 10, max_usd: 0.1 }, f), 'fal-sync-2'), 'over_max_usd');
  assert.equal(plan({ ...ask, task: 'sound_effects', option: 'fal-elevenlabs-sfx', max_usd: 0.001 }, f).selected.units, 0.5);
  // The price is for one sound; the tool would make two.
  assert.deepEqual(plan({ ...ask, task: 'sound_effects', option: 'fal-elevenlabs-sfx' }, f).selected.settings, { COUNT: '1' });
  assert.equal(reason(plan({ task: 'image_generation', units: 9, installed: ['local-sdxl'] }, f), 'local-sdxl'), 'units');
  assert.equal(reason(plan({ task: 'video_editing', units: 61, installed: ['local-wan-vace-edit'] }, f), 'local-wan-vace-edit'), 'units');
  assert.equal(reason(plan({ task: 'dubbing', commercial: true, installed: ['local-chatterbox'] }, f), 'local-chatterbox'), 'commercial_use');
  // A text-only fallback never gets the image, so it is not counted either.
  const second = facts();
  second.text.fallback_models = { fast: 'openai/gpt-oss-120b', balanced: 'openai/gpt-oss-120b', quality: 'openai/gpt-oss-120b' };
  const cost = (task: string) => plan({ ...ask, policy: 'premium', task }, second).selected.estimated_usd;
  assert.equal(cost('text_generation'), 2 * cost('vision'));
  second.text.fallback_models = { fast: 'unknown', balanced: 'unknown', quality: 'unknown' };
  assert.equal(plan({ ...ask, policy: 'premium', task: 'vision' }, second).selected, null);
});

test('SPEC-007 AC-17 a text profile that its own answer length keeps from running is not planned', () => {
  const ask = { task: 'text_generation', policy: 'premium', max_usd: 1, privacy_class: 'internal' };
  assert.equal(plan(ask).selected.variant, 'quality');
  const small = facts();
  small.text.default_token_budget = 1024; // as AI_GATEWAY_DEFAULT_TOKEN_BUDGET: quality answers up to 2048, balanced up to 1024
  assert.equal(plan(ask, small).selected.variant, 'fast');
  assert.equal(reason(plan(ask, small), 'gateway-text-quality'), 'not_configured');
  const short = facts();
  short.text.max_output_tokens = 1500;
  assert.equal(plan(ask, short).selected.variant, 'balanced');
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
  const env: NodeJS.ProcessEnv = {
    API_TOKENS_JSON: JSON.stringify([
      { subject: 'prod-wsl', token_hash: hash(reader), scopes: ['api:read', 'ai:image'] },
      { subject: 'writer', token_hash: hash(writer), scopes: ['ai:generate'] },
    ]),
  };
  const service = createAiGatewayService({
    env,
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

test('SPEC-007 AC-18 over HTTP: a picture needs the overall budget and the media budget, and a blank model list is no list', async () => {
  const reader = randomBytes(24).toString('base64url');
  const key = randomBytes(24).toString('base64url');
  const ask = async (extra: NodeJS.ProcessEnv) => {
    const store = openTelemetryStore(':memory:', loadTelemetryMigration());
    const service = createAiGatewayService({
      env: {
        API_TOKENS_JSON: JSON.stringify([{ subject: 'prod-wsl', token_hash: createHash('sha256').update(reader, 'utf8').digest('hex'), scopes: ['api:read', 'ai:image'] }]),
        AI_GATEWAY_MEDIA_ENABLED: 'true', AI_GATEWAY_MEDIA_PROVIDERS: 'openai', AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '5',
        AI_GATEWAY_MEDIA_PAYLOAD_KEYS_JSON: JSON.stringify({ current: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
        AI_GATEWAY_MEDIA_QUEUE_KEY: key, AI_GATEWAY_MEDIA_SUBJECT_HASH_KEY: key,
        AI_GATEWAY_MEDIA_WORKER_URL: 'http://127.0.0.1:9', AI_GATEWAY_MEDIA_WORKER_ENQUEUE_TOKEN: key,
        AI_GATEWAY_MEDIA_R2_ACCOUNT_ID: 'acct', AI_GATEWAY_MEDIA_R2_BUCKET: 'ai-media',
        AI_GATEWAY_MEDIA_R2_ACCESS_KEY_ID: key, AI_GATEWAY_MEDIA_R2_SECRET_ACCESS_KEY: key,
        ...extra,
      },
      store, log: () => undefined, mediaHousekeepingMs: 0,
    });
    await new Promise<void>((resolve) => { service.server.listen(0, '127.0.0.1', resolve); });
    try {
      const res = await fetch(`http://127.0.0.1:${(service.server.address() as AddressInfo).port}/api/ai/capabilities/plan`, {
        method: 'POST', headers: { authorization: `Bearer ${reader}`, 'content-type': 'application/json' },
        body: JSON.stringify({ task: 'image_generation', policy: 'premium', max_usd: 5, privacy_class: 'public' }),
      });
      return asAny(await res.json());
    } finally {
      service.server.closeAllConnections();
      await new Promise<void>((resolve) => { service.server.close(() => resolve()); });
      store.close();
    }
  };
  const both = { LLM_LAB_MONTHLY_BUDGET_USD: '50' };
  assert.equal((await ask(both)).selected?.option, 'gateway-openai-image');
  assert.equal(reason(await ask({}), 'gateway-openai-image'), 'budget'); // the media cap alone is not a monthly budget
  assert.equal(reason(await ask({ ...both, AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD: '0' }), 'gateway-openai-image'), 'budget');
  assert.equal((await ask({ ...both, AI_GATEWAY_MEDIA_SUBJECT_MODELS_JSON: '  ' })).selected?.option, 'gateway-openai-image');
  assert.equal(reason(await ask({ ...both, AI_GATEWAY_MEDIA_SUBJECT_MODELS_JSON: '{"prod-wsl":[]}' }), 'gateway-openai-image'), 'disabled');
  assert.equal((await ask({ ...both, AI_GATEWAY_MEDIA_SUBJECT_MODELS_JSON: '[' })).selected, null);
});
