// What is let in under each configuration, and every configuration that must be refused. All values are made up
// at run time; only their SHA-256 hashes go into the configuration, as in production.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createScopedTokenAuthenticator, hashApiToken, parseScopedTokenConfig } from '../api/auth.js';

type Auth = typeof import('../api/auth.js');
let loads = 0;
/** auth.ts reads the environment when it is loaded: a fresh copy of it under exactly this configuration. */
async function authWith(env: Record<string, string>): Promise<Auth> {
  for (const name of ['API_TOKEN', 'API_TOKENS_JSON', 'ALLOW_UNAUTH_DEV']) delete process.env[name];
  Object.assign(process.env, env);
  return import(`../api/auth.js?load=${++loads}`);
}

const sent = (authorization?: unknown) => ({ headers: authorization === undefined ? {} : { authorization } });
const bearer = (value: string) => sent(['Bearer', value].join(' '));
const one = randomUUID();
const entry = (more: Record<string, unknown> = {}) => ({ subject: 'worker', token_hash: hashApiToken(one), scopes: ['api:read'], ...more });
const rejected = (entries: unknown) => parseScopedTokenConfig(JSON.stringify(entries)).error;

test('a configuration that breaks any rule gives no tokens and says which rule', () => {
  const cases: [unknown, RegExp][] = [
    [{}, /must be an array with at most 100 entries/],
    [Array.from({ length: 101 }, () => entry()), /at most 100 entries/],
    [[null], /entry 0 must be an object/],
    [['text'], /entry 0 must be an object/],
    [[[]], /entry 0 must be an object/],
    [[entry({ token: 'x' })], /must store token_hash/],
    [[entry({ secret: 'x' })], /must store token_hash/],
    [[entry({ subject: undefined })], /invalid subject/],
    [[entry({ subject: 7 })], /invalid subject/],
    [[entry({ subject: ' ' })], /invalid subject/],
    [[entry({ subject: '-dash' })], /invalid subject/],
    [[entry({ subject: 'two words' })], /invalid subject/],
    [[entry({ token_hash: undefined })], /invalid token_hash/],
    [[entry({ token_hash: 'a'.repeat(63) })], /invalid token_hash/],
    [[entry({ token_hash: 'a'.repeat(65) })], /invalid token_hash/],
    [[entry({ token_hash: `x${'a'.repeat(64)}` })], /invalid token_hash/],
    [[entry({ scopes: undefined })], /invalid scopes/],
    [[entry({ scopes: 'api:read' })], /invalid scopes/],
    [[entry({ scopes: [] })], /invalid scopes/],
    [[entry({ scopes: [7] })], /invalid scopes/],
    [[entry({ scopes: Array.from({ length: 21 }, (_, i) => `s${i}`) })], /invalid scopes/],
    [[entry({ scopes: ['api:read', 'NOPE'] })], /invalid scopes/],
    [[entry({ scopes: ['1api'] })], /invalid scopes/],
    [[entry({ scopes: ['api read'] })], /invalid scopes/],
    [[entry({ scopes: ['*'] })], /invalid scopes/],
    [[entry({ expires_at: 7 })], /invalid expires_at/],
    [[entry({ expires_at: '' })], /invalid expires_at/],
    [[entry({ expires_at: 'soon' })], /invalid expires_at/],
    [[entry(), entry({ subject: '' })], /entry 1 has an invalid subject/],
  ];
  for (const [entries, message] of cases) {
    const parsed = parseScopedTokenConfig(JSON.stringify(entries));
    assert.match(parsed.error ?? 'accepted', message, JSON.stringify(entries).slice(0, 120));
    assert.deepEqual(parsed.tokens, []);
  }
  assert.ok(parseScopedTokenConfig('not json').error);
});

test('the limits themselves are accepted, and values are trimmed and said once', () => {
  assert.equal(rejected(Array.from({ length: 100 }, () => entry())), null);
  assert.equal(rejected([entry({ scopes: Array.from({ length: 20 }, (_, i) => `s${i}`), expires_at: null })]), null);
  const { tokens } = parseScopedTokenConfig(` ${JSON.stringify([entry({ subject: ' worker ', token_hash: ` ${hashApiToken(one).toUpperCase()} `, scopes: [' api:read ', 'api:read', 9] })])} `);
  assert.deepEqual(tokens, [{ subject: 'worker', tokenHash: hashApiToken(one), scopes: ['api:read'], expiresAt: null }]);
  for (const empty of [undefined, '', '  ']) assert.deepEqual(parseScopedTokenConfig(empty), { tokens: [], error: null });
});

test('with nothing configured nobody is let in, unless unauthenticated development is asked for by the word true', async () => {
  for (const env of [{}, { ALLOW_UNAUTH_DEV: '1' }, { ALLOW_UNAUTH_DEV: 'false' }] as Record<string, string>[]) {
    const auth = await authWith(env);
    assert.equal(auth.authConfigurationPresent(), false);
    assert.equal(auth.authConfigurationError(), null);
    assert.deepEqual(auth.requireAuth(sent()), { authorized: false, subject: null, scopes: [], method: 'none', requiredScope: 'api:write', status: 401, error: 'Missing Authorization header' });
    assert.equal(auth.requireAuth(bearer(randomUUID())).error, 'Invalid token');
  }
  const dev = await authWith({ ALLOW_UNAUTH_DEV: 'true' });
  assert.deepEqual(dev.requireAuth(sent(), 'finance:write'), { authorized: true, subject: 'local-dev', scopes: ['*'], method: 'dev', requiredScope: 'finance:write' });
  assert.equal(dev.requireAuth(bearer(randomUUID())).authorized, false);
});

test('the legacy token is let in exactly, and configuring any token ends the development shortcut', async () => {
  const value = randomUUID();
  const auth = await authWith({ API_TOKEN: value, ALLOW_UNAUTH_DEV: 'true' });
  assert.equal(auth.authConfigurationPresent(), true);
  assert.deepEqual(auth.requireAuth(bearer(value)), { authorized: true, subject: 'legacy-api-token', scopes: ['*'], method: 'legacy', requiredScope: 'api:write' });
  assert.equal(auth.requireAuth(sent()).authorized, false);
  assert.equal(auth.requireAuth(bearer(`${value}x`)).error, 'Invalid token');
  // How the header may be written.
  for (const header of [`bearer ${value}`, `Bearer   ${value}  `]) assert.equal(auth.requireAuth(sent(header)).authorized, true, header.slice(0, 8));
  for (const header of [value, `Basic ${value}`, `x Bearer ${value}`, `Bearer${value}`, 'Bearer    ', [`Bearer ${value}`], 7]) {
    assert.equal(auth.requireAuth(sent(header)).error, 'Missing Authorization header');
  }
  for (const request of [undefined, null, {}, { headers: null }]) assert.equal(auth.requireAuth(request).status, 401);

  const scoped = await authWith({ API_TOKENS_JSON: JSON.stringify([entry()]), ALLOW_UNAUTH_DEV: 'true' });
  assert.equal(scoped.authConfigurationPresent(), true);
  assert.equal(scoped.requireAuth(sent()).authorized, false);
  assert.equal(scoped.requireAuth(bearer(one), 'api:read').subject, 'worker');
});

test('a broken configuration closes the door to everybody, the legacy token included', async () => {
  const value = randomUUID();
  const auth = await authWith({ API_TOKEN: value, API_TOKENS_JSON: '{}', ALLOW_UNAUTH_DEV: 'true' });
  assert.match(auth.authConfigurationError() ?? '', /must be an array/);
  for (const request of [sent(), bearer(value)]) {
    assert.deepEqual(auth.requireAuth(request), { authorized: false, subject: null, scopes: [], method: 'none', requiredScope: 'api:write', status: 401, error: 'Authentication configuration is invalid' });
  }
});

test('an expired token and a missing scope are refused with who asked', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-01T00:00:00Z') });
  const gate = createScopedTokenAuthenticator(JSON.stringify([entry({ expires_at: '2026-06-01T00:00:01Z' })]));
  assert.equal(gate.configurationError, null);
  assert.equal(gate.tokenCount, 1);
  const who = { subject: 'worker', scopes: ['api:read'], method: 'scoped' };
  assert.deepEqual(gate.authenticate(bearer(one), 'api:write'), { authorized: false, ...who, requiredScope: 'api:write', status: 403, error: 'Insufficient scope' });
  assert.equal(gate.authenticate(bearer(one), 'api:read').authorized, true);
  t.mock.timers.tick(1000);
  assert.deepEqual(gate.authenticate(bearer(one), 'api:read'), { authorized: false, ...who, requiredScope: 'api:read', status: 401, error: 'Token expired' });
  assert.equal(gate.authenticate(sent(), 'api:read').error, 'Missing Authorization header');
  assert.equal(gate.authenticate(sent(`x Bearer ${one}`), 'api:read').error, 'Missing Authorization header');
  assert.equal(gate.authenticate({}, 'api:read').status, 401);
});
