import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiGatewayError, generateAi, getAiGatewayStatus } from '../api/ai_gateway.js';
import { serviceConfigurationProblems } from '../api/ai-gateway-service/service.js';

// SPEC-005: fallback model on a second OpenAI-compatible provider.

const request = {
  route: 'api-test',
  prompt_version: 'gateway-v1',
  profile: 'fast',
  privacy_class: 'internal',
  token_budget: 512,
  max_output_tokens: 64,
  messages: [{ role: 'user', content: 'ตอบสั้น ๆ' }],
};

function env(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    AI_GATEWAY_PROVIDER: 'openai-compatible',
    AI_GATEWAY_PROVIDER_NAME: 'primary-provider',
    AI_GATEWAY_BASE_URL: 'http://127.0.0.1:12345/v1',
    AI_GATEWAY_API_KEY: 'primary-key',
    AI_GATEWAY_MODEL: 'test-model',
    AI_GATEWAY_INPUT_USD_PER_1K: '0.01',
    AI_GATEWAY_OUTPUT_USD_PER_1K: '0.02',
    AI_GATEWAY_FALLBACK_MODEL: 'backup-model',
    AI_GATEWAY_ERROR_COST_POLICY: 'bounded',
    ...overrides,
  };
}

const second = {
  AI_GATEWAY_FALLBACK_BASE_URL: 'http://127.0.0.1:23456/api/v1',
  AI_GATEWAY_FALLBACK_API_KEY: 'backup-key',
  AI_GATEWAY_FALLBACK_PROVIDER_NAME: 'backup-provider',
  AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K: '0.03',
  AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K: '0.06',
};

type Call = { url: string; auth: string | null; body: any; redirect: string | undefined };

async function withFetch<T>(primaryStatus: number, run: (calls: Call[]) => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body));
    calls.push({ url, auth: headers.get('authorization'), body, redirect: init?.redirect });
    if (body.model === 'test-model') return new Response('nope', { status: primaryStatus });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }), { status: 200 });
  };
  try { return await run(calls); } finally { globalThis.fetch = originalFetch; }
}

test('AC-01 without a second provider the fallback uses the primary URL and key, and 401 is not retried', async () => {
  await withFetch(500, async (calls) => {
    const result = await generateAi(request, env());
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'http://127.0.0.1:12345/v1/chat/completions');
    assert.equal(calls[1].auth, 'Bearer primary-key');
    assert.equal(result.response.provider, 'primary-provider');
  });
  await withFetch(401, async (calls) => {
    await assert.rejects(() => generateAi(request, env()), (error: unknown) => error instanceof AiGatewayError && error.status === 502);
    assert.equal(calls.length, 1);
  });
  assert.equal(getAiGatewayStatus(env()).fallback_provider.configured, false);
});

test('AC-02 AC-04 a primary 5xx goes to the second provider with its own key and name', async () => {
  const telemetry: any[] = [];
  await withFetch(503, async (calls) => {
    const result = await generateAi(request, env(second), { recordTelemetry: (event) => telemetry.push(event) });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'http://127.0.0.1:23456/api/v1/chat/completions');
    assert.equal(calls[1].auth, 'Bearer backup-key');
    assert.equal(calls[1].body.model, 'backup-model');
    // A redirect would re-send the prompt to a host nobody checked.
    assert.equal(calls[0].redirect, 'error');
    assert.equal(calls[1].redirect, 'error');
    // Priced with the second provider's own rates: 10 * 0.03 / 1000 + 2 * 0.06 / 1000.
    assert.equal(result.response.estimated_cost_usd, 0.00042);
    assert.equal(result.response.fallback_used, true);
    assert.equal(result.response.provider, 'backup-provider');
    assert.equal(result.response.model, 'backup-model');
  });
  assert.equal(telemetry.length, 2);
  assert.equal(telemetry[0].provider, 'primary-provider');
  assert.equal(telemetry[0].metadata.attempt, 'primary');
  assert.equal(telemetry[1].provider, 'backup-provider');
});

test('AC-03 a primary 401 is retried on the second provider; a 403 or 400 is not', async () => {
  await withFetch(401, async (calls) => {
    const result = await generateAi(request, env(second));
    assert.equal(calls.length, 2);
    assert.equal(result.response.provider, 'backup-provider');
  });
  // A 403 can be a policy refusal of this prompt: never re-send it to another vendor.
  for (const status of [403, 400]) {
    await withFetch(status, async (calls) => {
      await assert.rejects(() => generateAi(request, env(second)));
      assert.equal(calls.length, 1, String(status));
    });
  }
});

test('AC-04 a failed fallback attempt is reported under the fallback provider name', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('down', { status: 502 });
  try {
    await assert.rejects(
      () => generateAi(request, env(second)),
      (error: unknown) => error instanceof AiGatewayError && error.telemetry?.provider === 'backup-provider' && error.telemetry?.model === 'backup-model',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AC-05 fallback request options override or inherit the primary ones', async () => {
  const base = { AI_GATEWAY_TOKEN_PARAM: 'max_completion_tokens', AI_GATEWAY_SEND_TEMPERATURE: 'false', AI_GATEWAY_REASONING_EFFORT: 'low' };
  await withFetch(500, async (calls) => {
    await generateAi(request, env({ ...second, ...base }));
    assert.equal(calls[1].body.max_completion_tokens, 64);
    assert.equal('temperature' in calls[1].body, false);
    assert.equal(calls[1].body.reasoning_effort, 'low');
  });
  await withFetch(500, async (calls) => {
    await generateAi({ ...request, reasoning_effort: 'high' }, env({
      ...second, ...base,
      AI_GATEWAY_FALLBACK_TOKEN_PARAM: 'max_tokens',
      AI_GATEWAY_FALLBACK_SEND_TEMPERATURE: 'true',
      AI_GATEWAY_FALLBACK_REASONING_EFFORT: 'omit',
    }));
    assert.equal(calls[0].body.max_completion_tokens, 64);
    assert.equal(calls[0].body.reasoning_effort, 'high');
    assert.equal(calls[1].body.max_tokens, 64);
    assert.equal('max_completion_tokens' in calls[1].body, false);
    assert.equal(typeof calls[1].body.temperature, 'number');
    assert.equal('reasoning_effort' in calls[1].body, false);
  });
  await withFetch(500, async (calls) => {
    await generateAi(request, env({ ...second, ...base, AI_GATEWAY_FALLBACK_REASONING_EFFORT: 'medium' }));
    assert.equal(calls[1].body.reasoning_effort, 'medium');
  });
});

test('AC-06 an incomplete or unsafe second provider refuses startup and fails generate closed', async () => {
  const bad: NodeJS.ProcessEnv[] = [
    { ...second, AI_GATEWAY_FALLBACK_BASE_URL: 'not a url' },
    { ...second, AI_GATEWAY_FALLBACK_BASE_URL: 'https://u:p@backup.example/v1' },
    { ...second, AI_GATEWAY_FALLBACK_BASE_URL: 'https://backup.example/v1?key=x' },
    { ...second, AI_GATEWAY_FALLBACK_BASE_URL: 'https://backup.example/v1', AI_GATEWAY_FALLBACK_API_KEY: '' },
    { ...second, AI_GATEWAY_FALLBACK_MODEL: '' },
    { ...second, AI_GATEWAY_FALLBACK_TOKEN_PARAM: 'tokens' },
    { ...second, AI_GATEWAY_FALLBACK_SEND_TEMPERATURE: 'maybe' },
    { ...second, AI_GATEWAY_FALLBACK_REASONING_EFFORT: 'HIGH!' },
    { ...second, AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K: '' },
    { ...second, AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K: undefined },
    { ...second, AI_GATEWAY_FALLBACK_BASE_URL: 'https://backup.example/v1?' },
    { ...second, AI_GATEWAY_FALLBACK_BASE_URL: 'https://backup.example/v1#' },
    // "unknown" would make the budget guard refuse every fallback reservation after a primary error.
    { ...second, AI_GATEWAY_ERROR_COST_POLICY: 'unknown' },
    { ...second, AI_GATEWAY_ERROR_COST_POLICY: undefined },
    // The primary endpoint is not a second provider.
    { ...second, AI_GATEWAY_FALLBACK_BASE_URL: 'http://127.0.0.1:12345/v1/' },
    // The primary key must never go to another vendor.
    { ...second, AI_GATEWAY_FALLBACK_API_KEY: 'primary-key' },
    // Not usable as an HTTP header value.
    { ...second, AI_GATEWAY_FALLBACK_API_KEY: 'bad key\nX-Evil: 1' },
  ];
  for (const overrides of bad) {
    const e = env(overrides);
    assert.ok(serviceConfigurationProblems(e).includes('AI fallback provider configuration is invalid'), JSON.stringify(overrides));
    assert.equal(getAiGatewayStatus(e).configured, false, JSON.stringify(overrides));
    await withFetch(500, async (calls) => {
      await assert.rejects(() => generateAi(request, e), (error: unknown) => error instanceof AiGatewayError && error.status === 503);
      assert.equal(calls.length, 0);
    });
  }
  const insecure = env({ ...second, NODE_ENV: 'production', AI_GATEWAY_BASE_URL: 'https://primary.example/v1', AI_GATEWAY_FALLBACK_BASE_URL: 'http://backup.example/v1' });
  assert.ok(serviceConfigurationProblems(insecure).includes('AI fallback provider configuration is invalid'));
  assert.equal(serviceConfigurationProblems(env(second)).includes('AI fallback provider configuration is invalid'), false);
  // IPv6 loopback counts as local (Node keeps the brackets in URL.hostname).
  const v6 = env({ ...second, AI_GATEWAY_FALLBACK_BASE_URL: 'http://[::1]:23456/v1', AI_GATEWAY_FALLBACK_API_KEY: '' });
  assert.equal(serviceConfigurationProblems(v6).includes('AI fallback provider configuration is invalid'), false);
  assert.equal(getAiGatewayStatus(v6).configured, true);
  assert.equal(serviceConfigurationProblems(env()).includes('AI fallback provider configuration is invalid'), false);
});

test('AC-05 a primary AI_GATEWAY_REASONING_EFFORT=omit is still a plain default, not a drop switch', async () => {
  await withFetch(500, async (calls) => {
    await generateAi({ ...request, reasoning_effort: 'high' }, env({ AI_GATEWAY_REASONING_EFFORT: 'omit' }));
    assert.equal(calls[0].body.reasoning_effort, 'high');
    assert.equal(calls[1].body.reasoning_effort, 'high');
  });
});

test('AC-07 private data still needs the fallback attestation before reaching the second provider', async () => {
  const privateEnv = env({
    ...second,
    AI_GATEWAY_PRIVATE_ROUTES_JSON: JSON.stringify({ 'meeting-minutes': ['api-test'] }),
    AI_GATEWAY_PROVIDER_PRIVATE_DATA_ATTESTED: 'true',
  });
  const privateRequest = { ...request, privacy_class: 'private' };
  await withFetch(500, async (calls) => {
    await assert.rejects(() => generateAi(privateRequest, privateEnv, { privateRouteSubject: 'meeting-minutes' }));
    assert.equal(calls.length, 1);
  });
  // The old attestation covered the primary provider only: not enough for the new vendor.
  await withFetch(500, async (calls) => {
    await assert.rejects(() => generateAi(privateRequest, { ...privateEnv, AI_GATEWAY_FALLBACK_PRIVATE_DATA_ATTESTED: 'true' }, { privateRouteSubject: 'meeting-minutes' }));
    assert.equal(calls.length, 1);
  });
  await withFetch(500, async (calls) => {
    const result = await generateAi(privateRequest, {
      ...privateEnv,
      AI_GATEWAY_FALLBACK_PRIVATE_DATA_ATTESTED: 'true',
      AI_GATEWAY_FALLBACK_PROVIDER_PRIVATE_DATA_ATTESTED: 'true',
    }, { privateRouteSubject: 'meeting-minutes' });
    assert.equal(calls.length, 2);
    assert.equal(result.response.provider, 'backup-provider');
  });
});

test('AC-08 status reports the second provider without its URL or key', () => {
  const status = getAiGatewayStatus(env(second));
  assert.deepEqual(status.fallback_provider, {
    configured: true,
    name: 'backup-provider',
    base_url_configured: true,
    api_key_configured: true,
  });
  const text = JSON.stringify(status);
  assert.equal(text.includes('23456'), false);
  assert.equal(text.includes('backup-key'), false);
});

test('AC-10 a second provider that omits usage is charged the reserved estimate, not NULL', async () => {
  const originalFetch = globalThis.fetch;
  const telemetry: any[] = [];
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.model === 'test-model') return new Response('busy', { status: 503 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  };
  try {
    const result = await generateAi(request, env(second), { recordTelemetry: (event) => telemetry.push(event) });
    assert.equal(result.response.usage.source, 'unavailable');
    assert.equal(typeof result.response.estimated_cost_usd, 'number');
    assert.ok((result.response.estimated_cost_usd as number) > 0);
    assert.equal(telemetry[1].metadata.cost_source, 'reserved_estimate');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AC-10 partial usage keeps the reported side and fills the other from total_tokens or the worst case', async () => {
  const originalFetch = globalThis.fetch;
  let usage: Record<string, number> = {};
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.model === 'test-model') return new Response('busy', { status: 503 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage }), { status: 200 });
  };
  try {
    usage = { prompt_tokens: 1000, total_tokens: 1010 };
    let result = await generateAi(request, env(second));
    // 1000 * 0.03 / 1000 + 10 * 0.06 / 1000
    assert.equal(result.response.estimated_cost_usd, 0.0306);
    usage = { prompt_tokens: 1000 };
    result = await generateAi(request, env(second));
    // output side falls back to max_output_tokens (64)
    assert.equal(result.response.estimated_cost_usd, 0.03384);
    usage = { total_tokens: 1010 };
    result = await generateAi(request, env(second));
    // only a total: every token at the higher rate, 1010 * 0.06 / 1000
    assert.equal(result.response.estimated_cost_usd, 0.0606);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AC-10 shared admission settles derived usage, and the billed worst case when a side is missing', async () => {
  const originalFetch = globalThis.fetch;
  let usage: Record<string, number> = {};
  const settled: Array<number | null> = [];
  const attemptAdmission = { reserve: async () => ({ settle: async (cost: number | null) => { settled.push(cost); } }) };
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.model === 'test-model') return new Response('busy', { status: 503 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage }), { status: 200 });
  };
  try {
    usage = { prompt_tokens: 1000, total_tokens: 1010 };
    await generateAi(request, env(second), { attemptAdmission } as any);
    usage = { prompt_tokens: 1000 };
    await generateAi(request, env(second), { attemptAdmission } as any);
    usage = { total_tokens: 1010 };
    await generateAi(request, env(second), { attemptAdmission } as any);
    // a 503 primary settles null each time; fallback: derived -> cost, missing side -> reported + worst case
    assert.equal(settled.length, 6);
    // total only: every token at the higher rate (0.06/1K), the same as the telemetry row.
    assert.ok(Math.abs((settled[5] as number) - 0.0606) < 1e-12);
    assert.equal(settled[0], null); // a 503 primary is ambiguous: its reservation is kept
    assert.ok(Math.abs((settled[1] as number) - 0.0306) < 1e-12);
    assert.equal(settled[2], null);
    // 1000 input tokens reported (0.03) + the 64-token output cap at 0.06/1K (0.00384): above a smaller reservation.
    assert.ok(Math.abs((settled[3] as number) - 0.03384) < 1e-12);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a fallback probe without usage is billed its reserved estimate on any provider', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
  try {
    // Same-provider fallback (no second provider) and the default cost policy.
    const { response, telemetry } = await generateAi(request, env({ AI_GATEWAY_ERROR_COST_POLICY: 'unknown' }), { fallbackProbe: true });
    assert.equal(response.fallback_used, true);
    assert.ok((telemetry.estimated_cost_usd ?? 0) > 0);
    assert.equal(telemetry.metadata.cost_source, 'reserved_estimate');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a refused fallback probe records zero cost, never an unmetered row', async () => {
  const originalFetch = globalThis.fetch;
  const rows: any[] = [];
  globalThis.fetch = async () => new Response('missing', { status: 404 });
  try {
    await assert.rejects(() => generateAi(request, env({ AI_GATEWAY_ERROR_COST_POLICY: 'unknown' }), { fallbackProbe: true, recordTelemetry: (e) => rows.push(e) }));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].estimated_cost_usd, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a primary 401 frees its shared reservation before the second provider reserves', async () => {
  const settled: Array<number | null> = [];
  const attemptAdmission = { reserve: async () => ({ settle: async (cost: number | null) => { settled.push(cost); } }) };
  await withFetch(401, async () => {
    await generateAi(request, env(second), { attemptAdmission } as any);
  });
  assert.equal(settled[0], 0); // the refused primary released its reservation
  assert.equal(settled.length, 2);
});


test('a primary 429 keeps its shared reservation (only a 401 to a second provider frees it)', async () => {
  const settled: Array<number | null> = [];
  const attemptAdmission = { reserve: async () => ({ settle: async (cost: number | null) => { settled.push(cost); } }) };
  await withFetch(429, async () => {
    await generateAi(request, env(second), { attemptAdmission } as any);
  });
  assert.equal(settled[0], null);
});
