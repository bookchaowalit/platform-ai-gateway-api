// SPEC-006: web-grounded answers (POST /api/ai/answer) through the OpenAI Responses API web_search tool.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AiGatewayError, generateAi, getAiGatewayStatus, type AiTelemetryEvent } from '../api/ai_gateway.js';
import { createAiGatewayService } from '../api/ai-gateway-service/service.js';
import { loadTelemetryMigration, openTelemetryStore } from '../api/ai-gateway-service/store.js';
import { configuredEnv } from './fixtures/gateway.js';

const PROMPT_MARKER = 'ANSWER-PROMPT-MARKER-5521';
const OUTPUT_MARKER = 'ANSWER-OUTPUT-MARKER-9034';
const QUERY_MARKER = 'ANSWER-QUERY-MARKER-1187';
const CITED_URL = 'https://www.goldtraders.or.th/price?marker=CITED-URL-MARKER';

const answerEnv = (overrides: NodeJS.ProcessEnv = {}) => configuredEnv({
  AI_ANSWER_ENABLED: 'true',
  AI_ANSWER_SEARCH_USD_PER_CALL: '0.01',
  ...overrides,
});

const base = {
  route: 'answer-test',
  prompt_version: 'answer-v1',
  profile: 'fast',
  privacy_class: 'public',
  token_budget: 4096,
  max_output_tokens: 256,
  messages: [{ role: 'user', content: `${PROMPT_MARKER} ราคาทองวันนี้` }],
};

type Annotation = { type: string; url?: string; title?: string; start_index?: number; end_index?: number };

function responsesPayload(opts: {
  text?: string;
  annotations?: Annotation[];
  calls?: Array<{ type: string }>;
  status?: string;
  incomplete?: string;
  usage?: Record<string, number>;
} = {}) {
  const calls = (opts.calls ?? [{ type: 'search' }]).map((action, i) => ({
    type: 'web_search_call', id: `ws_${i}`, status: 'completed', action: { ...action, query: QUERY_MARKER },
  }));
  return {
    id: 'resp_synthetic',
    object: 'response',
    status: opts.status ?? 'completed',
    ...(opts.incomplete ? { incomplete_details: { reason: opts.incomplete } } : {}),
    output: [
      ...calls,
      {
        type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
        content: [{
          type: 'output_text',
          text: opts.text ?? `${OUTPUT_MARKER} ทองคำแท่งขายออก 60,300 บาท`,
          annotations: opts.annotations ?? [{ type: 'url_citation', url: CITED_URL, title: 'สมาคมค้าทองคำ', start_index: 0, end_index: 5 }],
        }],
      },
    ],
    usage: opts.usage ?? { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
  };
}

type Call = { url: string; body: any };

/** Replace fetch; `reply` gets the call index and returns a payload or a Response. */
function fakeResponses(reply: (call: number, body: any) => unknown | Response = () => responsesPayload()) {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ url: String(url), body });
    const result = reply(calls.length - 1, body);
    return result instanceof Response ? result : new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

async function expectStatus(input: unknown, status: number, env = answerEnv(), pattern?: RegExp) {
  const provider = fakeResponses();
  try {
    await assert.rejects(() => generateAi(input, env, { mode: 'answer' }), (error: unknown) => {
      assert.ok(error instanceof AiGatewayError, String(error));
      assert.equal(error.status, status, error.message);
      if (pattern) assert.match(error.message, pattern);
      return true;
    });
    assert.equal(provider.calls.length, 0, 'provider must not be called');
  } finally {
    provider.restore();
  }
}

test('SPEC-006 AC-02/AC-09 answer calls /responses with web_search, store false and a Thai location', async () => {
  const provider = fakeResponses();
  try {
    const { response } = await generateAi({ ...base, search: { max_searches: 2, context_size: 'low', allowed_domains: ['goldtraders.or.th'] } }, answerEnv(), { mode: 'answer' });
    assert.equal(provider.calls.length, 1);
    const { url, body } = provider.calls[0];
    assert.match(url, /\/v1\/responses$/);
    assert.equal(body.store, false);
    assert.equal(body.model, 'test-model');
    assert.equal(body.max_output_tokens, 256);
    assert.equal(body.max_tool_calls, 2);
    assert.equal(body.messages, undefined);
    assert.equal(body.temperature, undefined);
    assert.deepEqual(body.tools, [{
      type: 'web_search',
      search_context_size: 'low',
      user_location: { type: 'approximate', country: 'TH', timezone: 'Asia/Bangkok' },
      filters: { allowed_domains: ['goldtraders.or.th'] },
    }]);
    assert.ok(Array.isArray(body.input));
    assert.equal(body.input[0].role, 'system', 'Thai language policy comes first');
    assert.match(body.input[0].content, /ภาษาไทย|Thai/);
    assert.equal(body.input.at(-1).role, 'user');
    assert.match(response.content!, new RegExp(OUTPUT_MARKER));
    assert.deepEqual(response.citations, [{ title: 'สมาคมค้าทองคำ', url: CITED_URL }]);
    assert.equal(response.searches, 1);
    assert.equal(response.finish_reason, 'stop');
  } finally {
    provider.restore();
  }
});

test('SPEC-006 defaults: 3 searches, medium context, no domain filter', async () => {
  const provider = fakeResponses();
  try {
    await generateAi(base, answerEnv(), { mode: 'answer' });
    const tool = provider.calls[0].body.tools[0];
    assert.equal(provider.calls[0].body.max_tool_calls, 3);
    assert.equal(tool.search_context_size, 'medium');
    assert.equal(tool.filters, undefined);
  } finally {
    provider.restore();
  }
});

test('SPEC-006 AC-03 private and restricted data never reach a web search', async () => {
  await expectStatus({ ...base, privacy_class: 'private' }, 400, answerEnv(), /public or internal/);
  await expectStatus({ ...base, privacy_class: 'restricted' }, 400, answerEnv(), /public or internal/);
});

test('SPEC-006 AC-04 a missing or invalid search price fails closed', async () => {
  await expectStatus(base, 503, answerEnv({ AI_ANSWER_SEARCH_USD_PER_CALL: '' }));
  await expectStatus(base, 503, answerEnv({ AI_ANSWER_SEARCH_USD_PER_CALL: '-1' }));
  await expectStatus(base, 503, answerEnv({ AI_ANSWER_ENABLED: '' }));
});

test('SPEC-006 AC-05 the reservation covers search calls and their content tokens', async () => {
  const provider = fakeResponses();
  const reserved: Array<number | null> = [];
  try {
    await generateAi({ ...base, search: { max_searches: 3 } }, answerEnv({ AI_ANSWER_SEARCH_INPUT_TOKENS_PER_CALL: '8000' }), {
      mode: 'answer',
      budgetGuard: { reserve: async (cost) => { reserved.push(cost); return () => undefined; } },
    });
    assert.equal(reserved.length, 1);
    // 3 searches x $0.01 plus 3 x 8000 search-content input tokens at $0.01/1k = 0.03 + 0.24.
    assert.ok(reserved[0]! >= 0.27, `reserved ${reserved[0]}`);
  } finally {
    provider.restore();
  }
});

test('SPEC-006 AC-06 settlement counts the search actions the provider actually ran', async () => {
  const provider = fakeResponses(() => responsesPayload({ calls: [{ type: 'search' }, { type: 'open_page' }, { type: 'search' }] }));
  const rows: AiTelemetryEvent[] = [];
  try {
    const { response } = await generateAi(base, answerEnv(), { mode: 'answer', recordTelemetry: (e) => rows.push(e) });
    assert.equal(response.searches, 2, 'open_page is not a billed search');
    // tokens: 1000 x 0.01/1k + 100 x 0.02/1k = 0.012; searches: 2 x 0.01 = 0.02
    assert.equal(response.estimated_cost_usd, 0.032);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].estimated_cost_usd, 0.032);
    assert.equal(rows[0].metadata.web_search_calls, 2);
    assert.equal(rows[0].metadata.endpoint, 'answer');
  } finally {
    provider.restore();
  }
});

test('SPEC-006 AC-07 citations are de-duplicated, bounded and http(s) only', async () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ type: 'url_citation', url: `https://site${i}.example/a`, title: `t${i}` }));
  const annotations: Annotation[] = [
    { type: 'url_citation', url: CITED_URL, title: 'x'.repeat(400) },
    { type: 'url_citation', url: CITED_URL, title: 'duplicate' },
    { type: 'url_citation', url: 'javascript:alert(1)', title: 'bad' },
    { type: 'url_citation', url: 'ftp://files.example/a', title: 'bad' },
    { type: 'url_citation', url: `https://long.example/${'a'.repeat(2100)}`, title: 'too long' },
    { type: 'file_citation', title: 'not a url' },
    ...many,
  ];
  const provider = fakeResponses(() => responsesPayload({ annotations }));
  try {
    const { response } = await generateAi(base, answerEnv(), { mode: 'answer' });
    const citations = response.citations!;
    assert.equal(citations.length, 20);
    assert.equal(citations[0].url, CITED_URL);
    assert.equal(citations[0].title.length, 300);
    assert.ok(citations.every((c) => /^https?:\/\//.test(c.url) && c.url.length <= 2048));
    assert.equal(new Set(citations.map((c) => c.url)).size, citations.length);
  } finally {
    provider.restore();
  }
});

test('SPEC-006 AC-08 telemetry keeps no prompt, answer, query or cited URL', async () => {
  const provider = fakeResponses();
  const rows: AiTelemetryEvent[] = [];
  try {
    await generateAi(base, answerEnv(), { mode: 'answer', recordTelemetry: (e) => rows.push(e) });
    const stored = JSON.stringify(rows);
    for (const marker of [PROMPT_MARKER, OUTPUT_MARKER, QUERY_MARKER, 'CITED-URL-MARKER', 'goldtraders']) {
      assert.ok(!stored.includes(marker), `telemetry leaked ${marker}`);
    }
  } finally {
    provider.restore();
  }
});

test('SPEC-006 AC-10 unknown fields, bad search options and non-text content are refused', async () => {
  await expectStatus({ ...base, tools: [] }, 400);
  await expectStatus({ ...base, temperature: 0.5 }, 400);
  await expectStatus({ ...base, response_format: { type: 'text' } }, 400);
  await expectStatus({ ...base, search: { user_location: { country: 'US' } } }, 400);
  await expectStatus({ ...base, search: { max_searches: 6 } }, 400);
  await expectStatus({ ...base, search: { max_searches: 0 } }, 400);
  await expectStatus({ ...base, search: { context_size: 'huge' } }, 400);
  await expectStatus({ ...base, search: { allowed_domains: ['https://a.example'] } }, 400);
  await expectStatus({ ...base, search: { allowed_domains: ['a.example/path'] } }, 400);
  await expectStatus({ ...base, search: { allowed_domains: Array.from({ length: 21 }, (_, i) => `d${i}.example`) } }, 400);
  await expectStatus({ ...base, search: 'yes' }, 400);
  await expectStatus({ ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, 400, answerEnv(), /string/);
  await expectStatus({ ...base, messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }, 400, answerEnv(), /last message/);
  // AI_ANSWER_MAX_SEARCHES lowers the cap.
  await expectStatus({ ...base, search: { max_searches: 3 } }, 400, answerEnv({ AI_ANSWER_MAX_SEARCHES: '2' }));
});

test('SPEC-006 AC-11 a primary 5xx falls back to the fallback model on the same provider', async () => {
  const provider = fakeResponses((call) => call === 0 ? new Response('{}', { status: 500 }) : responsesPayload());
  try {
    const { response } = await generateAi(base, answerEnv({ AI_GATEWAY_FALLBACK_MODEL: 'backup-model' }), { mode: 'answer' });
    assert.equal(provider.calls.length, 2);
    assert.equal(provider.calls[1].body.model, 'backup-model');
    assert.match(provider.calls[1].url, /\/v1\/responses$/);
    assert.equal(response.fallback_used, true);
  } finally {
    provider.restore();
  }
});

test('SPEC-006 AC-13 only_model never pays for the fallback model', async () => {
  const env = answerEnv({ AI_GATEWAY_FALLBACK_MODEL: 'backup-model' });
  const provider = fakeResponses((_call, body) => body.model === 'backup-model' ? responsesPayload() : new Response('{}', { status: 500 }));
  try {
    for (const mode of ['answer', 'generate'] as const) {
      provider.calls.length = 0;
      await assert.rejects(() => generateAi({ ...base, only_model: 'test-model' }, env, { mode }), (error: unknown) => error instanceof AiGatewayError && error.status === 502);
      assert.deepEqual(provider.calls.map((call) => call.body.model), ['test-model'], mode);
    }
  } finally {
    provider.restore();
  }
});

test('SPEC-006 AC-13 only_model is refused before any spend when the profile runs another model', async () => {
  const provider = fakeResponses();
  const reserved: Array<number | null> = [];
  const options = { mode: 'answer' as const, budgetGuard: { reserve: async (cost: number | null) => { reserved.push(cost); return () => undefined; } } };
  try {
    // The fallback model does not count either: it is not what the profile runs.
    for (const name of ['another-model', 'test-model-2', 'backup-model']) {
      await assert.rejects(() => generateAi({ ...base, only_model: name }, answerEnv({ AI_GATEWAY_FALLBACK_MODEL: 'backup-model' }), options),
        (error: unknown) => error instanceof AiGatewayError && error.status === 409, name);
    }
    assert.equal(provider.calls.length, 0);
    assert.deepEqual(reserved, []);
    const { response } = await generateAi({ ...base, only_model: 'test-model' }, answerEnv(), options);
    assert.equal(response.model, 'test-model');
    assert.equal(response.fallback_used, false);
  } finally {
    provider.restore();
  }
  for (const bad of [null, '', ' test-model', 5, ['test-model'], 'a b']) await expectStatus({ ...base, only_model: bad }, 400, answerEnv(), /only_model/);
});

test('SPEC-006 AC-11 no fallback to a second provider, which may not serve the Responses API', async () => {
  const env = answerEnv({
    AI_GATEWAY_FALLBACK_MODEL: 'other-model',
    AI_GATEWAY_FALLBACK_BASE_URL: 'http://127.0.0.1:23456/api/v1',
    AI_GATEWAY_FALLBACK_API_KEY: 'second-key',
    AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K: '0.01',
    AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K: '0.02',
    AI_GATEWAY_ERROR_COST_POLICY: 'bounded',
  });
  const provider = fakeResponses(() => new Response('{}', { status: 500 }));
  try {
    await assert.rejects(() => generateAi(base, env, { mode: 'answer' }), (error: unknown) => error instanceof AiGatewayError && error.status === 502);
    assert.equal(provider.calls.length, 1);
  } finally {
    provider.restore();
  }
});

test('SPEC-006 an answer cut by the output cap reports finish_reason length; no text is a 502', async () => {
  let provider = fakeResponses(() => responsesPayload({ status: 'incomplete', incomplete: 'max_output_tokens' }));
  try {
    const { response } = await generateAi(base, answerEnv(), { mode: 'answer' });
    assert.equal(response.finish_reason, 'length');
  } finally {
    provider.restore();
  }
  provider = fakeResponses(() => ({ id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } }));
  try {
    await assert.rejects(() => generateAi(base, answerEnv(), { mode: 'answer' }), (error: unknown) => error instanceof AiGatewayError && error.status === 502);
  } finally {
    provider.restore();
  }
});

test('SPEC-006 /generate is unchanged by the answer settings', async () => {
  const provider = fakeResponses(() => ({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  try {
    const { response } = await generateAi({ ...base, privacy_class: 'internal' }, answerEnv());
    assert.match(provider.calls[0].url, /\/chat\/completions$/);
    assert.equal(provider.calls[0].body.tools, undefined);
    assert.equal(response.citations, undefined);
  } finally {
    provider.restore();
  }
});

test('SPEC-006 AC-12 status reports the answer settings without secrets', () => {
  assert.deepEqual(getAiGatewayStatus(answerEnv({ AI_ANSWER_MAX_SEARCHES: '4' })).answer, { enabled: true, configured: true, max_searches: 4, search_usd_per_call: 0.01 });
  assert.deepEqual(getAiGatewayStatus(configuredEnv()).answer, { enabled: false, configured: false, max_searches: 3, search_usd_per_call: null });
});

// ---- service: routing, scope and the off switch ---------------------------------------------

const SEARCH_TOKEN = randomBytes(24).toString('base64url');
const GENERATE_TOKEN = randomBytes(24).toString('base64url');
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

async function startUpstream(): Promise<{ url: string; paths: string[]; server: Server }> {
  const paths: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      paths.push(req.url ?? '');
      const body = req.url?.endsWith('/responses')
        ? responsesPayload()
        : { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, paths, server };
}

async function withService(envOverrides: NodeJS.ProcessEnv, run: (url: string, paths: string[]) => Promise<void>) {
  const upstream = await startUpstream();
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  const service = createAiGatewayService({
    env: {
      NODE_ENV: 'test',
      AI_GATEWAY_PROVIDER: 'openai-compatible',
      AI_GATEWAY_PROVIDER_NAME: 'openai',
      AI_GATEWAY_BASE_URL: `${upstream.url}/v1`,
      AI_GATEWAY_API_KEY: 'upstream-key',
      AI_GATEWAY_MODEL: 'gpt-test',
      AI_GATEWAY_INPUT_USD_PER_1K: '0.001',
      AI_GATEWAY_OUTPUT_USD_PER_1K: '0.004',
      AI_GATEWAY_MONTHLY_BUDGET_USD: '5',
      API_TOKENS_JSON: JSON.stringify([
        { subject: 'line-bot', token_hash: sha256(SEARCH_TOKEN), scopes: ['ai:search', 'api:read'] },
        { subject: 'ev3-web', token_hash: sha256(GENERATE_TOKEN), scopes: ['ai:generate'] },
      ]),
      ...envOverrides,
    },
    store,
    log: () => undefined,
  });
  await new Promise<void>((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}`;
  try {
    await run(url, upstream.paths);
  } finally {
    for (const server of [service.server, upstream.server]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    store.close();
  }
}

const postAnswer = (url: string, token: string, body: unknown = base) => fetch(`${url}/api/ai/answer`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify(body),
});

test('SPEC-006 AC-01 the answer route does not exist while it is switched off', async () => {
  await withService({}, async (url, paths) => {
    const res = await postAnswer(url, SEARCH_TOKEN);
    assert.equal(res.status, 404);
    assert.equal(paths.length, 0);
  });
});

test('SPEC-006 AC-02 the answer route needs ai:search and returns citations', async () => {
  await withService({ AI_ANSWER_ENABLED: 'true', AI_ANSWER_SEARCH_USD_PER_CALL: '0.01' }, async (url, paths) => {
    const denied = await postAnswer(url, GENERATE_TOKEN);
    assert.equal(denied.status, 403);
    assert.equal(paths.length, 0);

    const res = await postAnswer(url, SEARCH_TOKEN);
    assert.equal(res.status, 200, await res.clone().text());
    const body: any = await res.json();
    assert.equal(body.citations[0].url, CITED_URL);
    assert.equal(body.searches, 1);
    assert.deepEqual(paths, ['/v1/responses']);

    const wrongMethod = await fetch(`${url}/api/ai/answer`, { method: 'GET', headers: { Authorization: `Bearer ${SEARCH_TOKEN}` } });
    assert.equal(wrongMethod.status, 405);

    const status: any = await (await fetch(`${url}/api/ai/status`, { headers: { Authorization: `Bearer ${SEARCH_TOKEN}` } })).json();
    assert.equal(status.answer.enabled, true);
  });
});

test('SPEC-006 AC-13 the service names the refusal and calls no provider', async () => {
  await withService({ AI_ANSWER_ENABLED: 'true', AI_ANSWER_SEARCH_USD_PER_CALL: '0.01' }, async (url, paths) => {
    const refused = await postAnswer(url, SEARCH_TOKEN, { ...base, only_model: 'another-model' });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as any).code, 'model_not_available');
    assert.equal(paths.length, 0);
    assert.equal((await postAnswer(url, SEARCH_TOKEN, { ...base, only_model: 'gpt-test' })).status, 200);
  });
});
