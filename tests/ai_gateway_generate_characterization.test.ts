/**
 * Characterization test for `generateAi` (api/ai_gateway.ts), recorded from the code BEFORE it was split into named
 * steps. Every case runs the function against a fake provider and records the whole trace: each budget reservation and
 * release, each shared-admission reserve and settle, each telemetry row, each provider call, and the response or the
 * error (status, message, telemetry). A digest of all traces must not change. Run ids are numbered in order of
 * appearance and latencies are masked, nothing else is. GOLDEN_DUMP=<file> writes every trace as one JSON line.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { AiBudgetError } from '../api/ai_budget.js';
import { AiGatewayError, generateAi, type AiGenerateOptions } from '../api/ai_gateway.js';
import { pngDataUrl } from './fixtures/gateway.js';

const BASE_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  AI_GATEWAY_PROVIDER: 'openai-compatible',
  AI_GATEWAY_PROVIDER_NAME: 'primary-provider',
  AI_GATEWAY_BASE_URL: 'http://127.0.0.1:12345/v1',
  AI_GATEWAY_API_KEY: 'primary-key',
  AI_GATEWAY_MODEL: 'test-model',
  AI_GATEWAY_INPUT_USD_PER_1K: '0.01',
  AI_GATEWAY_OUTPUT_USD_PER_1K: '0.02',
  AI_GATEWAY_FALLBACK_MODEL: 'backup-model',
  AI_GATEWAY_MAX_TOKEN_BUDGET: '16384',
};
const SECOND = {
  AI_GATEWAY_FALLBACK_BASE_URL: 'http://127.0.0.1:23456/api/v1',
  AI_GATEWAY_FALLBACK_API_KEY: 'backup-key',
  AI_GATEWAY_FALLBACK_PROVIDER_NAME: 'backup-provider',
  AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K: '0.03',
  AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K: '0.06',
};
const ENVS: Record<string, NodeJS.ProcessEnv> = {
  same_bounded: { ...BASE_ENV, AI_GATEWAY_ERROR_COST_POLICY: 'bounded' },
  same_unknown: { ...BASE_ENV },
  second_bounded: { ...BASE_ENV, ...SECOND, AI_GATEWAY_ERROR_COST_POLICY: 'bounded' },
  no_fallback_model: { ...BASE_ENV, AI_GATEWAY_FALLBACK_MODEL: '', AI_GATEWAY_ERROR_COST_POLICY: 'bounded' },
};
const REQUEST = {
  route: 'api-test', prompt_version: 'gateway-v1', profile: 'fast', privacy_class: 'internal',
  token_budget: 512, max_output_tokens: 64, messages: [{ role: 'user', content: 'ตอบสั้น ๆ' }],
};

// ---------- the fake provider ----------
const USAGES: Record<string, Record<string, number> | undefined> = {
  full: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
  input_output: { input_tokens: 100, output_tokens: 30 },
  prompt_total: { prompt_tokens: 1000, total_tokens: 1010 },
  completion_total: { completion_tokens: 10, total_tokens: 1010 },
  total_only: { total_tokens: 1010 },
  prompt_only: { prompt_tokens: 1000 },
  completion_only: { completion_tokens: 10 },
  none: undefined,
  total_below_input: { prompt_tokens: 1000, total_tokens: 500 },
  over_budget: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 100000 },
};
type Reply = (model: string, call: number) => Response;
const chat = (usage: string, content: unknown = 'ok', extra: Record<string, unknown> = {}) => () => new Response(JSON.stringify({
  choices: [{ message: { content, ...extra }, finish_reason: 'stop' }], ...(USAGES[usage] ? { usage: USAGES[usage] } : {}),
}), { status: 200 });
const status = (code: number, body = 'nope') => () => new Response(body, { status: code });
const primaryThen = (primary: () => Response, fallback: () => Response): Reply => (model) => (model === 'test-model' ? primary() : fallback());
const SCRIPTS: Record<string, Reply> = {};
for (const u of Object.keys(USAGES)) SCRIPTS[`ok_${u}`] = primaryThen(chat(u), chat(u));
for (const u of ['full', 'prompt_total', 'completion_total', 'total_only', 'prompt_only', 'completion_only', 'none', 'over_budget']) {
  SCRIPTS[`503_then_${u}`] = primaryThen(status(503), chat(u));
  SCRIPTS[`401_then_${u}`] = primaryThen(status(401), chat(u));
}
SCRIPTS['500_then_500'] = primaryThen(status(500), status(500));
SCRIPTS['503_then_400'] = primaryThen(status(503), status(400));
SCRIPTS['429_then_ok'] = primaryThen(status(429), chat('full'));
SCRIPTS['403_only'] = primaryThen(status(403), chat('full'));
SCRIPTS['400_only'] = primaryThen(status(400), chat('full'));
SCRIPTS['throws_then_ok'] = (model) => { if (model === 'test-model') throw new TypeError('network down'); return chat('full')(); };
SCRIPTS['throws_always'] = () => { throw new TypeError('network down'); };
SCRIPTS['not_json'] = primaryThen(() => new Response('zzz', { status: 200 }), chat('full'));
SCRIPTS['empty_content'] = primaryThen(chat('full', ''), chat('full'));
SCRIPTS['content_not_string'] = primaryThen(chat('full', 5), chat('full'));
SCRIPTS['no_finish_reason'] = primaryThen(() => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: USAGES.full }), { status: 200 }), chat('full'));
SCRIPTS['finish_reason_number'] = primaryThen(() => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 3 }], usage: USAGES.full }), { status: 200 }), chat('full'));
SCRIPTS['tool_call'] = primaryThen(chat('full', null, { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'record_bill', arguments: '{"amount":1}' } }] }), chat('full'));

// ---------- the options (guards and recorders) ----------
type Log = unknown[];
type Variant = { env?: NodeJS.ProcessEnv; request?: Record<string, unknown>; options: (log: Log) => AiGenerateOptions };
const budget = (log: Log, denyAt = 0, plain = false) => {
  let n = 0;
  return {
    reserve: async (cost: number | null) => {
      n += 1;
      log.push({ ev: 'budget.reserve', n, cost });
      if (denyAt === n) throw plain ? new Error('boom') : new AiBudgetError('denied', 'budget_exhausted');
      return () => { log.push({ ev: 'budget.release', n }); };
    },
  };
};
const durable = (log: Log, failAt = 0, reason = 'budget_exhausted') => {
  let n = 0;
  return {
    reserve: (cost: number | null, attempt: unknown) => {
      n += 1;
      log.push({ ev: 'durable.reserve', n, cost, attempt });
      if (failAt === n) throw new AiBudgetError('denied', reason);
      return `res-${n}`;
    },
  };
};
const admission = (log: Log, reserveFailAt = 0, settleFails = false) => {
  let n = 0;
  return {
    reserve: async (cost: number | null) => {
      n += 1;
      const at = n;
      log.push({ ev: 'admission.reserve', n, cost });
      if (reserveFailAt === n) throw new Error('admission down');
      return { settle: async (actual: number | null) => { log.push({ ev: 'admission.settle', n: at, actual }); if (settleFails) throw new Error('settle failed'); } };
    },
  };
};
const recorder = (log: Log, failAt = 0) => {
  let n = 0;
  return (event: unknown, reservationId?: string) => {
    n += 1;
    log.push({ ev: 'record', n, reservationId, event });
    if (failAt === n) throw new Error('telemetry store down');
  };
};
const PNG = pngDataUrl();
const TOOL = { type: 'function', function: { name: 'record_bill', description: 'x', parameters: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'], additionalProperties: false }, strict: true } };
const PRIVATE_ENV = { AI_GATEWAY_PRIVATE_ROUTES_JSON: JSON.stringify({ 'client-a': ['api-test'] }), AI_GATEWAY_PROVIDER_PRIVATE_DATA_ATTESTED: 'true' };
const SUBJECT_ENV = { AI_GATEWAY_SUBJECT_MODELS_JSON: JSON.stringify({ sub: { fast: { model: 'sub-model', input_usd_per_1k: 1, output_usd_per_1k: 2 } } }) };
const VARIANTS: Record<string, Variant> = {
  none: { options: () => ({}) },
  record: { options: (log) => ({ recordTelemetry: recorder(log) }) },
  record_fails_1: { options: (log) => ({ recordTelemetry: recorder(log, 1) }) },
  record_fails_2: { options: (log) => ({ recordTelemetry: recorder(log, 2) }) },
  budget: { options: (log) => ({ budgetGuard: budget(log), recordTelemetry: recorder(log) }) },
  budget_deny_1: { options: (log) => ({ budgetGuard: budget(log, 1), recordTelemetry: recorder(log) }) },
  budget_deny_2: { options: (log) => ({ budgetGuard: budget(log, 2), recordTelemetry: recorder(log) }) },
  budget_boom_2: { options: (log) => ({ budgetGuard: budget(log, 2, true), recordTelemetry: recorder(log) }) },
  durable: { options: (log) => ({ durableBudgetGuard: durable(log), recordTelemetry: recorder(log) }) },
  durable_unavailable_1: { options: (log) => ({ durableBudgetGuard: durable(log, 1, 'cost_signal_unavailable'), recordTelemetry: recorder(log) }) },
  durable_unavailable_2: { options: (log) => ({ durableBudgetGuard: durable(log, 2, 'cost_signal_unavailable'), recordTelemetry: recorder(log) }) },
  durable_deny_2: { options: (log) => ({ durableBudgetGuard: durable(log, 2), recordTelemetry: recorder(log) }) },
  durable_record_fails: { options: (log) => ({ durableBudgetGuard: durable(log), recordTelemetry: recorder(log, 1) }) },
  admission: { options: (log) => ({ attemptAdmission: admission(log), recordTelemetry: recorder(log) }) },
  admission_fails_1: { options: (log) => ({ attemptAdmission: admission(log, 1), recordTelemetry: recorder(log) }) },
  admission_fails_2: { options: (log) => ({ attemptAdmission: admission(log, 2), budgetGuard: budget(log), recordTelemetry: recorder(log) }) },
  admission_settle_fails: { options: (log) => ({ attemptAdmission: admission(log, 0, true), budgetGuard: budget(log), recordTelemetry: recorder(log) }) },
  everything: { options: (log) => ({ attemptAdmission: admission(log), budgetGuard: budget(log), recordTelemetry: recorder(log) }) },
  probe: { options: (log) => ({ fallbackProbe: true, budgetGuard: budget(log), attemptAdmission: admission(log), recordTelemetry: recorder(log) }) },
  probe_durable: { options: (log) => ({ fallbackProbe: true, durableBudgetGuard: durable(log), recordTelemetry: recorder(log) }) },
  probe_deny: { options: (log) => ({ fallbackProbe: true, budgetGuard: budget(log, 1), recordTelemetry: recorder(log) }) },
  private: { env: PRIVATE_ENV, request: { privacy_class: 'private' }, options: (log) => ({ privateRouteSubject: 'client-a', recordTelemetry: recorder(log) }) },
  private_attested: { env: { ...PRIVATE_ENV, AI_GATEWAY_FALLBACK_PRIVATE_DATA_ATTESTED: 'true' }, request: { privacy_class: 'private' }, options: (log) => ({ privateRouteSubject: 'client-a', recordTelemetry: recorder(log) }) },
  private_denied: { env: PRIVATE_ENV, request: { privacy_class: 'private' }, options: () => ({}) },
  subject: { env: SUBJECT_ENV, options: (log) => ({ modelSubject: 'sub', budgetGuard: budget(log), attemptAdmission: admission(log), recordTelemetry: recorder(log) }) },
  tools: { request: { tools: [TOOL] }, options: (log) => ({ recordTelemetry: recorder(log) }) },
  json_object: { request: { response_format: { type: 'json_object' }, messages: [{ role: 'user', content: 'ตอบเป็น JSON' }] }, options: (log) => ({ recordTelemetry: recorder(log) }) },
  image: { request: { token_budget: 8192, messages: [{ role: 'user', content: [{ type: 'text', text: 'อ่าน' }, { type: 'image', data_url: PNG }] }] }, options: (log) => ({ recordTelemetry: recorder(log), attemptAdmission: admission(log) }) },
  image_tools: { request: { token_budget: 8192, messages: [{ role: 'user', content: [{ type: 'text', text: 'อ่าน' }, { type: 'image', data_url: PNG }] }], tools: [TOOL] }, options: (log) => ({ recordTelemetry: recorder(log) }) },
  bad_request: { request: { profile: 'nope' }, options: (log) => ({ recordTelemetry: recorder(log) }) },
};

// ---------- answer mode (Responses API) ----------
const responsesPayload = (searches: number, usage: string) => JSON.stringify({
  id: 'resp_1', object: 'response', status: 'completed',
  output: [
    ...Array.from({ length: searches }, (_v, i) => ({ type: 'web_search_call', id: `ws_${i}`, status: 'completed', action: { type: 'search', query: 'q' } })),
    { type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'answer', annotations: [{ type: 'url_citation', url: 'https://example.com/a', title: 'A', start_index: 0, end_index: 3 }] }] },
  ],
  ...(USAGES[usage] ? { usage: USAGES[usage] } : {}),
});
const ANSWER_SCRIPTS: Record<string, Reply> = {};
for (const searches of [0, 1, 3]) for (const u of ['full', 'total_only', 'prompt_only', 'none', 'input_output']) {
  ANSWER_SCRIPTS[`answer_${searches}_${u}`] = () => new Response(responsesPayload(searches, u), { status: 200 });
  ANSWER_SCRIPTS[`answer_503_then_${searches}_${u}`] = primaryThen(status(503), () => new Response(responsesPayload(searches, u), { status: 200 }));
}
ANSWER_SCRIPTS['answer_500_500'] = primaryThen(status(500), status(500));
const ANSWER_ENV = { AI_ANSWER_ENABLED: 'true', AI_ANSWER_SEARCH_USD_PER_CALL: '0.01', AI_ANSWER_SEARCH_INPUT_TOKENS_PER_CALL: '500' };
const ANSWER_ENVS: Record<string, NodeJS.ProcessEnv> = {
  same: { ...ENVS.same_bounded, ...ANSWER_ENV },
  second: { ...ENVS.second_bounded, ...ANSWER_ENV },
  unknown: { ...ENVS.same_unknown, ...ANSWER_ENV },
  disabled: { ...ENVS.same_bounded },
  no_price: { ...ENVS.same_bounded, AI_ANSWER_ENABLED: 'true' },
};
const ANSWER_VARIANTS = ['none', 'record', 'budget', 'durable', 'admission', 'everything', 'admission_fails_2', 'durable_deny_2', 'record_fails_1'];

// ---------- running ----------
type Case = { name: string; env: NodeJS.ProcessEnv; request: Record<string, unknown>; variant: Variant; reply: Reply; mode?: 'answer' };
function* cases(): Generator<Case> {
  for (const [envName, env] of Object.entries(ENVS)) for (const [variantName, variant] of Object.entries(VARIANTS)) for (const [scriptName, reply] of Object.entries(SCRIPTS)) {
    // the whole script list runs for the plain variants; the guard variants run a representative part to keep the run short
    const full = ['none', 'record', 'everything', 'admission', 'budget'].includes(variantName);
    if (!full && !/^(ok_full|ok_total_only|503_then_full|503_then_total_only|503_then_none|401_then_full|500_then_500|429_then_ok|throws_then_ok|not_json|tool_call|no_finish_reason)$/.test(scriptName)) continue;
    yield { name: `${envName}/${variantName}/${scriptName}`, env: { ...env, ...variant.env }, request: { ...REQUEST, ...variant.request }, variant, reply };
  }
  for (const [envName, env] of Object.entries(ANSWER_ENVS)) for (const variantName of ANSWER_VARIANTS) for (const [scriptName, reply] of Object.entries(ANSWER_SCRIPTS)) {
    const variant = VARIANTS[variantName];
    yield { name: `answer:${envName}/${variantName}/${scriptName}`, env, request: { ...REQUEST, privacy_class: 'public', search: { max_searches: 3 } }, variant, reply, mode: 'answer' };
  }
}

async function trace(c: Case): Promise<string> {
  const log: Log = [];
  const calls: Array<{ url: string; model: string; auth: string | null }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const model = String(body.model);
    log.push({ ev: 'fetch', url: String(input), model, auth: new Headers(init?.headers).get('authorization') });
    calls.push({ url: String(input), model, auth: null });
    return c.reply(model, calls.length - 1);
  }) as typeof fetch;
  let result: unknown;
  try {
    const out = await generateAi(c.request, c.env, { ...c.variant.options(log), ...(c.mode ? { mode: c.mode } : {}) });
    result = { ok: out };
  } catch (error) {
    result = error instanceof AiGatewayError
      ? { gatewayError: { status: error.status, message: error.message, telemetry: error.telemetry } }
      : { thrown: { name: (error as Error).name, message: (error as Error).message, reason: (error as { reason?: unknown }).reason } };
  } finally {
    globalThis.fetch = original;
  }
  const ids = new Map<string, string>();
  const text = JSON.stringify({ log, result }, (key, value) => (key === 'latency_ms' ? 'L' : value));
  return text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
    if (!ids.has(id)) ids.set(id, `<id${ids.size + 1}>`);
    return ids.get(id)!;
  });
}

// Recorded from the code before it was split into steps.
const EXPECTED = { count: 3375, sha: '426cba405446611daaa800bb3d0ccd7d9e584820ca75b7f1d8e23603e21eb9a5' };

test('characterization: generateAi keeps every trace (budget, admission, telemetry, provider calls, answer)', async () => {
  const hash = createHash('sha256');
  const lines: string[] = [];
  let count = 0;
  for (const c of cases()) {
    const line = `${c.name} ${await trace(c)}`;
    hash.update(line);
    hash.update('\n');
    count += 1;
    if (process.env.GOLDEN_DUMP) lines.push(line);
  }
  if (process.env.GOLDEN_DUMP) writeFileSync(process.env.GOLDEN_DUMP, lines.join('\n'));
  assert.deepEqual({ count, sha: hash.digest('hex') }, EXPECTED);
});
