import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fallbackActivity, loadTelemetryMigration, openTelemetryStore } from '../api/ai-gateway-service/store.js';
import type { AiTelemetryEvent } from '../api/ai_gateway.js';

function event(runId: string, metadata: AiTelemetryEvent['metadata'], status: AiTelemetryEvent['status'] = 'success'): AiTelemetryEvent {
  return {
    run_id: runId, route: 'r', prompt_version: 'v', provider: 'groq', model: 'm', input_tokens: 1, output_tokens: 1,
    total_tokens: 2, token_budget: 10, latency_ms: 5, estimated_cost_usd: 0.000001, cache_hit: false, status, metadata,
  };
}

test('fallback_activity is zero on an empty store', () => {
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  assert.deepEqual(fallbackActivity(store.db), { last_1h: 0, last_24h: 0, last_1h_failed: 0, last_at: null, last_primary_error_class: null, recent: [] });
  store.close();
});

test('fallback_activity counts fallback runs by window and reports the newest error class', () => {
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  store.record(event('a', { fallback_used: false }));
  store.record(event('b', { fallback_used: true, primary_model: 'p', primary_error_class: 'network_error' }));
  store.record(event('c', { fallback_used: true, primary_model: 'p', primary_error_class: 'network_error' }));
  store.record(event('old', { fallback_used: true, primary_model: 'p', primary_error_class: 'provider_5xx' }));
  store.record(event('d', { fallback_used: true, primary_model: 'p', primary_error_class: 'provider_auth' }, 'error'));
  store.db.prepare("UPDATE ai_run_telemetry SET created_at = datetime('now', '-3 hours') WHERE run_id = 'old'").run();
  store.db.prepare("UPDATE ai_run_telemetry SET created_at = datetime('now', '-2 days') WHERE run_id = 'c'").run();
  const activity = fallbackActivity(store.db);
  assert.equal(activity.last_1h, 2);
  assert.equal(activity.last_24h, 3);
  assert.equal(activity.last_1h_failed, 1);
  assert.equal(activity.last_primary_error_class, 'provider_auth');
  assert.match(activity.last_at!, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(activity.recent.length, 3);
  assert.deepEqual(activity.recent.map((e) => e.failed), [false, false, true]); // oldest first
  store.close();
});

test('fallback_activity drops an error class that is not a plain identifier', () => {
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  store.record(event('x', { fallback_used: true, primary_error_class: 'Bearer sk-secret leaked' } as AiTelemetryEvent['metadata']));
  assert.equal(fallbackActivity(store.db).last_primary_error_class, null);
  assert.equal(fallbackActivity(store.db).last_24h, 1);
  store.close();
});

test('fallback_activity leaves out probe rows', () => {
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  store.record(event('p', { fallback_used: true, primary_error_class: 'fallback_probe' }));
  assert.equal(fallbackActivity(store.db).last_24h, 0);
  assert.deepEqual(fallbackActivity(store.db).recent, []);
  store.close();
});

test('recent keeps failed fallbacks behind a burst of answered ones, and same-second runs apart', () => {
  const store = openTelemetryStore(':memory:', loadTelemetryMigration({}));
  store.record(event('f', { fallback_used: true, primary_error_class: 'network_error' }, 'error'));
  for (let i = 0; i < 60; i += 1) store.record(event(`ok${i}`, { fallback_used: true, primary_error_class: 'network_error' }));
  const activity = fallbackActivity(store.db);
  assert.equal(activity.recent.length, 51);
  assert.equal(activity.recent.filter((e) => e.failed).length, 1);
  store.close();
});
