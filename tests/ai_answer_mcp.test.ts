// SPEC-006 Q2: the separate answer MCP server (one budget-spending tool).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ASK_TOOL, createServer, render } from '../mcp/ai-answer-mcp.js';
import { FORBIDDEN_ARGUMENTS } from '../mcp/ai-gateway-mcp.js';

const ANSWER = {
  content: 'ทองคำแท่งขายออก 60,300 บาท',
  citations: [{ title: 'สมาคมค้าทองคำ', url: 'https://www.goldtraders.or.th/' }],
  searches: 1,
};

function fake(status = 200, body: unknown = ANSWER) {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { requests, fetchImpl };
}

async function connect(f = fake()) {
  const server = createServer({ baseUrl: 'https://gateway.test', token: () => 'tok-123', fetchImpl: f.fetchImpl });
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: Boolean(result.isError), text: (result.content as Array<{ text: string }>)[0]?.text ?? '' };
}

test('one tool, strict input, marked as not read-only', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), [ASK_TOOL]);
  assert.equal(tools[0].inputSchema.additionalProperties, false);
  assert.deepEqual(tools[0].inputSchema.required, ['question']);
  assert.equal(tools[0].annotations?.readOnlyHint, false);
});

test('a call is one POST /api/ai/answer with fixed public settings and the caller token', async () => {
  const f = fake();
  const client = await connect(f);
  const result = await call(client, ASK_TOOL, { question: 'ราคาทองวันนี้', max_searches: 2, allowed_domains: ['goldtraders.or.th'] });
  assert.equal(result.isError, false);
  assert.match(result.text, /60,300/);
  assert.match(result.text, /Sources:\n1\. สมาคมค้าทองคำ - https:\/\/www\.goldtraders\.or\.th\//);
  assert.equal(f.requests.length, 1);
  const { url, init } = f.requests[0];
  assert.equal(url, 'https://gateway.test/api/ai/answer');
  assert.equal(init.method, 'POST');
  assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer tok-123');
  const body = JSON.parse(String(init.body));
  assert.equal(body.privacy_class, 'public');
  assert.equal(body.route, 'mcp-answer');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'ราคาทองวันนี้' }]);
  assert.deepEqual(body.search, { max_searches: 2, allowed_domains: ['goldtraders.or.th'] });
});

test('unknown, identity and out-of-range arguments are refused with a fixed message and no HTTP call', async () => {
  const f = fake();
  const client = await connect(f);
  for (const key of ['surprise', 'privacy_class', 'route', ...FORBIDDEN_ARGUMENTS]) {
    const result = await call(client, ASK_TOOL, { question: 'q', [key]: 'SECRET-VALUE' });
    assert.deepEqual(result, { isError: true, text: 'invalid_arguments' });
  }
  for (const args of [{}, { question: '' }, { question: 'q', max_searches: 6 }, { question: 'q', allowed_domains: ['https://a.example'] }, { question: 'x'.repeat(4001) }]) {
    assert.deepEqual(await call(client, ASK_TOOL, args), { isError: true, text: 'invalid_arguments' });
  }
  assert.deepEqual(await call(client, 'ai_gateway.generate', { question: 'q' }), { isError: true, text: 'unknown_tool' });
  assert.equal(f.requests.length, 0);
});

test('gateway errors become a fixed message without upstream text', async () => {
  for (const [status, expected] of [[403, '403: forbidden'], [404, '404: not_found'], [429, '429: rate_limited'], [502, '502: upstream_error']] as const) {
    const client = await connect(fake(status, { error: 'UPSTREAM-DETAIL' }));
    assert.deepEqual(await call(client, ASK_TOOL, { question: 'q' }), { isError: true, text: expected });
  }
});

test('render drops malformed citations', () => {
  assert.equal(render({ content: 'a', citations: [{ title: 1 }, null] }), 'a');
});
