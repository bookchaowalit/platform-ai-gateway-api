// `npm run test:load`: the real service (api/ai-gateway-service/main.ts) on this machine with a throw-away SQLite
// ledger and a stand-in provider. No paid model is called and no deployed address is used. Every value is made up.
//
//   1. 64 callers send generate requests for 60 s. Nothing may fail, and the ledger must hold every answer's cost.
//   2. The same callers against a small monthly budget: it must never be passed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CALLERS = 64;
const SECONDS = Number(process.env.LOAD_SECONDS || 60);
const CAPPED_USD = 0.05;
const LIMITS = { p95Ms: 1000, p99Ms: 1500, minPerSecond: 100 };

const SUBJECTS = 50;
const callers = Array.from({ length: SUBJECTS }, (_, i) => ({ subject: `load-${i}`, bearer: randomBytes(24).toString('base64url') }));
const digest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const providerValue = randomBytes(12).toString('hex');

// The stand-in provider: answers in 20-80 ms, like a fast model.
let providerCalls = 0;
const provider = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    providerCalls += 1;
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'load-model',
        choices: [{ message: { content: 'ตอบแล้ว' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 100, total_tokens: 140 },
      }));
    }, 20 + Math.random() * 60);
  });
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');

const freePort = async () => {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  return port;
};

async function startService(dbPath, budgetUsd) {
  const port = await freePort();
  // Only what is listed here reaches the service: nothing from the caller's own environment.
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: 'load',
    PORT: String(port),
    AI_GATEWAY_BIND_HOST: '127.0.0.1',
    AI_GATEWAY_DB_PATH: dbPath,
    AI_GATEWAY_PROVIDER: 'openai-compatible',
    AI_GATEWAY_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
    AI_GATEWAY_API_KEY: providerValue,
    AI_GATEWAY_MODEL: 'load-model',
    AI_GATEWAY_INPUT_USD_PER_1K: '0.001',
    AI_GATEWAY_OUTPUT_USD_PER_1K: '0.004',
    AI_GATEWAY_MONTHLY_BUDGET_USD: String(budgetUsd),
    AI_GATEWAY_MAX_REQUESTS_PER_MINUTE: '10000',
    AI_GATEWAY_MAX_CONCURRENT_REQUESTS: '100',
    API_TOKENS_JSON: JSON.stringify(callers.map((c) => ({ subject: c.subject, token_hash: digest(c.bearer), scopes: ['ai:generate', 'api:read'] }))),
  };
  const child = spawn(process.execPath, ['--import', 'tsx', 'api/ai-gateway-service/main.ts'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (await fetch(`${url}/healthz`).then((r) => r.ok, () => false)) break;
    assert.ok(i < 100 && child.exitCode === null, 'the service did not start');
    await new Promise((done) => setTimeout(done, 100));
  }
  return {
    url,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await once(child, 'exit');
    },
  };
}

const body = JSON.stringify({
  route: 'load', prompt_version: 'v1', profile: 'fast', token_budget: 1000, max_output_tokens: 200,
  messages: [{ role: 'user', content: 'สรุปยอดขายวันนี้ให้สั้น ๆ' }],
});

/** Send until `more` says stop. Returns every outcome; a request that throws counts as status 0. */
async function drive(url, more) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: CALLERS }, async () => {
    while (more(next)) {
      const caller = callers[next++ % SUBJECTS];
      const at = performance.now();
      try {
        const res = await fetch(`${url}/api/ai/generate`, {
          method: 'POST',
          headers: { authorization: ['Bearer', caller.bearer].join(' '), 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(30_000),
        });
        const answer = await res.json();
        results.push({ status: res.status, code: answer.code, cost: answer.estimated_cost_usd, ms: performance.now() - at });
      } catch {
        results.push({ status: 0, ms: performance.now() - at });
      }
    }
  }));
  return results;
}

function ledger(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      ...db.prepare("SELECT COUNT(*) AS answered, COALESCE(SUM(estimated_cost_usd), 0) AS spent FROM ai_run_telemetry WHERE status = 'success'").get(),
      total: db.prepare('SELECT COALESCE(SUM(estimated_cost_usd), 0) AS v FROM ai_run_telemetry').get().v,
      holds: db.prepare('SELECT COUNT(*) AS v FROM ai_text_reservations').get().v,
    };
  } finally {
    db.close();
  }
}

const dir = mkdtempSync(join(tmpdir(), 'ai-gateway-load-'));
let service;
try {
  // 1. Steady load.
  const steadyDb = join(dir, 'steady.sqlite');
  service = await startService(steadyDb, 1_000_000);
  const started = performance.now();
  const results = await drive(service.url, () => performance.now() - started < SECONDS * 1000);
  const elapsed = (performance.now() - started) / 1000;
  await service.stop();
  const sorted = results.map((r) => r.ms).sort((a, b) => a - b);
  const at = (p) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]);
  const bad = results.filter((r) => r.status !== 200);
  const paid = results.reduce((sum, r) => sum + (r.cost || 0), 0);
  const book = ledger(steadyDb);
  const steady = {
    seconds: Math.round(elapsed), requests: results.length, perSecond: Math.round(results.length / elapsed), errors: bad.length,
    p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), ledgerRows: book.answered, holdsLeft: book.holds,
    answeredUsd: Number(paid.toFixed(6)), ledgerUsd: Number(book.spent.toFixed(6)),
  };

  // 2. A small budget under the same pressure.
  const cappedDb = join(dir, 'capped.sqlite');
  service = await startService(cappedDb, CAPPED_USD);
  const before = providerCalls;
  const capped = await drive(service.url, (sent) => sent < 2000);
  await service.stop();
  const ok = capped.filter((r) => r.status === 200).length;
  const refused = capped.filter((r) => r.status === 429 && r.code === 'monthly_budget_exceeded').length;
  const cappedBook = ledger(cappedDb);
  const cap = {
    budgetUsd: CAPPED_USD, requests: capped.length, answered: ok, refused, other: capped.length - ok - refused,
    providerCalls: providerCalls - before, ledgerUsd: Number(cappedBook.total.toFixed(6)), holdsLeft: cappedBook.holds,
  };

  console.log(JSON.stringify({ machine: `${cpus().length} x ${cpus()[0].model}`, callers: CALLERS, steady, capped: cap, limits: LIMITS }));

  assert.equal(steady.errors, 0, `failed requests: ${JSON.stringify([...new Set(bad.map((r) => `${r.status} ${r.code}`))])}`);
  assert.equal(steady.ledgerRows, steady.requests, 'every answer has one ledger row');
  assert.ok(Math.abs(book.spent - paid) < 1e-6, 'the ledger and the answers disagree about the money');
  assert.equal(steady.holdsLeft, 0);
  assert.ok(steady.p95Ms < LIMITS.p95Ms, `p95 ${steady.p95Ms} ms`);
  assert.ok(steady.p99Ms < LIMITS.p99Ms, `p99 ${steady.p99Ms} ms`);
  assert.ok(steady.perSecond >= LIMITS.minPerSecond, `${steady.perSecond}/s`);
  assert.equal(cap.other, 0, 'something other than an answer or a budget refusal');
  assert.ok(cap.answered > 0 && cap.refused > 0, 'the budget was never reached, so it was not tested');
  assert.equal(cap.providerCalls, cap.answered, 'a refused request reached the provider');
  assert.ok(cappedBook.total <= CAPPED_USD + 1e-9, `spent ${cappedBook.total} of ${CAPPED_USD}`);
  assert.equal(cap.holdsLeft, 0);
} finally {
  await service?.stop();
  provider.closeAllConnections();
  provider.close();
  rmSync(dir, { recursive: true, force: true });
}
