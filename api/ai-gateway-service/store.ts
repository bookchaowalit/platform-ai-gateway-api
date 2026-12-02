/**
 * Durable, content-free telemetry store for the hosted AI gateway.
 *
 * Uses Node's built-in `node:sqlite` (Node 22.13+) so the container needs no
 * native module. The schema is the shared `ai_run_telemetry` migration; only
 * scalar run metadata is stored, never prompts or generated text. The budget
 * guard reads month-to-date spend from this table, so keeping the file on a
 * persistent volume keeps the cap effective across restarts and redeploys.
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { AiTelemetryEvent } from '../ai_gateway.js';
import { withImmediateTransaction } from '../sqlite_transaction.js';

export const TELEMETRY_MIGRATION_FILE = '025_ai_run_telemetry.sql';
/** Run in this order on every start; each file is idempotent (CREATE ... IF NOT EXISTS, no ALTER). SPEC-003 §4.4. */
export const MIGRATION_FILES = [
  TELEMETRY_MIGRATION_FILE, '026_media_generation.sql', '027_media_fallback.sql', '028_ai_text_reservations.sql',
] as const;

const REQUIRED_COLUMNS = [
  'run_id', 'route', 'prompt_version', 'provider', 'model', 'input_tokens', 'output_tokens',
  'total_tokens', 'token_budget', 'latency_ms', 'estimated_cost_usd', 'cache_hit', 'status',
  'metadata_json', 'created_at',
];

const UPSERT_SQL = `
  INSERT INTO ai_run_telemetry
    (run_id, route, prompt_version, provider, model, input_tokens,
     output_tokens, total_tokens, token_budget, latency_ms,
     estimated_cost_usd, cache_hit, status, metadata_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(run_id) DO UPDATE SET
    route=excluded.route,
    prompt_version=excluded.prompt_version,
    provider=excluded.provider,
    model=excluded.model,
    input_tokens=excluded.input_tokens,
    output_tokens=excluded.output_tokens,
    total_tokens=excluded.total_tokens,
    token_budget=excluded.token_budget,
    latency_ms=excluded.latency_ms,
    estimated_cost_usd=excluded.estimated_cost_usd,
    cache_hit=excluded.cache_hit,
    status=excluded.status,
    metadata_json=excluded.metadata_json
`;

export interface TelemetryStore {
  /** Database handle consumed by the shared budget guard. */
  readonly db: DatabaseSync;
  record(event: AiTelemetryEvent, reservationId?: string): void;
  ping(): boolean;
  close(): void;
}

/**
 * Load every migration in MIGRATION_FILES, in order, as one SQL script. Source layout:
 * api/ai-gateway-service → database/migrations. Bundled layout: dist/migrations next to the
 * server bundle. AI_GATEWAY_MIGRATION_PATH (path of the telemetry migration, any name) overrides
 * both: that exact file is read, and the other files come from the same directory.
 */
export function loadTelemetryMigration(env: NodeJS.ProcessEnv = process.env, moduleUrl = import.meta.url): string {
  const here = dirname(fileURLToPath(moduleUrl));
  const override = env.AI_GATEWAY_MIGRATION_PATH?.trim();
  // Each layout: [telemetry file path, directory of the other migration files].
  const layouts: Array<[string, string]> = [
    ...(override ? [[override, dirname(override)] as [string, string]] : []),
    [`${here}/migrations/${TELEMETRY_MIGRATION_FILE}`, `${here}/migrations`],
    [`${here}/../../database/migrations/${TELEMETRY_MIGRATION_FILE}`, `${here}/../../database/migrations`],
  ];
  for (const [telemetryFile, directory] of layouts) {
    const rest = MIGRATION_FILES.slice(1).map((file) => `${directory}/${file}`);
    if (existsSync(telemetryFile) && rest.every((file) => existsSync(file))) {
      return [telemetryFile, ...rest].map((file) => readFileSync(file, 'utf8')).join('\n');
    }
  }
  throw new Error(`migrations ${MIGRATION_FILES.join(', ')} were not found`);
}

export function assertTelemetrySchema(db: DatabaseSync): void {
  const table = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'ai_run_telemetry'").get();
  if (!table) throw new Error('SQLite ledger has no initialized ai_run_telemetry table');
  const columns = new Set(db.prepare('PRAGMA table_info(ai_run_telemetry)').all().map((row) => row.name));
  const missing = REQUIRED_COLUMNS.filter((column) => !columns.has(column));
  if (missing.length) throw new Error(`SQLite ledger is missing columns: ${missing.join(', ')}`);
}

/** Exchange one outstanding hold for a verified charge while preserving its original budget period. */
export function reconcileTextReservation(db: DatabaseSync, id: string, actualCostUsd: number): boolean {
  if (!Number.isFinite(actualCostUsd) || actualCostUsd < 0) throw new Error('Invalid reconciliation amount');
  return withImmediateTransaction(db, () => {
    const hold = db.prepare(`SELECT request_id, route, prompt_version, provider, model, subject,
      workspace, telemetry_run_id, created_at FROM ai_text_reservations WHERE id = ?`).get(id);
    if (!hold) return false;
    if (typeof hold.telemetry_run_id === 'string') {
      const updated = db.prepare(`UPDATE ai_run_telemetry
        SET estimated_cost_usd = ?, metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.cost_source', ?)
        WHERE run_id = ? AND estimated_cost_usd IS NULL`).run(actualCostUsd, 'operator_reconciliation', hold.telemetry_run_id);
      if (updated.changes !== 1) throw new Error('Reservation telemetry could not be reconciled');
    } else {
      db.prepare(`INSERT INTO ai_run_telemetry
        (run_id, route, prompt_version, provider, model, estimated_cost_usd, status, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'error', ?, ?)`).run(
          `reconciled-${id}`, hold.route, hold.prompt_version, hold.provider, hold.model, actualCostUsd,
          JSON.stringify({
            cost_source: 'operator_reconciliation', request_id: hold.request_id, subject: hold.subject,
            ...(hold.workspace === null ? {} : { workspace_id: hold.workspace }),
          }),
          hold.created_at,
        );
    }
    db.prepare('DELETE FROM ai_text_reservations WHERE id = ?').run(id);
    return true;
  });
}

export function openTelemetryStore(path: string, migrationSql: string, options: { requireExisting?: boolean } = {}): TelemetryStore {
  const { requireExisting = false } = options;
  const location = requireExisting ? resolve(path) : path;
  if (requireExisting) {
    const file = statSync(location, { throwIfNoEntry: false });
    if (!path || path === ':memory:' || !file?.isFile() || file.size === 0) {
      throw new Error('Production SQLite ledger is missing or empty; check the data volume');
    }
  } else if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(location);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    // Validate the exact handle the server will serve from, before applying any schema changes.
    if (requireExisting) assertTelemetrySchema(db);
    if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
    // Spend rows gate the monthly budget, so favor durability over latency.
    db.exec('PRAGMA synchronous = FULL');
    // SPEC-003 §4.7 rule 9: deleted payload ciphertext is overwritten (a connection setting).
    db.exec('PRAGMA secure_delete = ON');
    db.exec(migrationSql);
    if (!requireExisting) assertTelemetrySchema(db);
  } catch (error) {
    db.close();
    throw error;
  }

  const upsert = db.prepare(UPSERT_SQL);
  const ping = db.prepare('SELECT 1 AS ok');
  let closed = false;
  const writeTelemetry = (event: AiTelemetryEvent) => {
    upsert.run(
      event.run_id,
      event.route,
      event.prompt_version,
      event.provider,
      event.model,
      event.input_tokens,
      event.output_tokens,
      event.total_tokens,
      event.token_budget,
      event.latency_ms,
      event.estimated_cost_usd,
      event.cache_hit ? 1 : 0,
      event.status,
      JSON.stringify(event.metadata),
    );
  };
  return {
    db,
    record(event: AiTelemetryEvent, reservationId?: string): void {
      if (reservationId === undefined) return writeTelemetry(event);
      withImmediateTransaction(db, () => {
        writeTelemetry(event);
        const result = event.estimated_cost_usd === null
          ? db.prepare('UPDATE ai_text_reservations SET telemetry_run_id = ? WHERE id = ?').run(event.run_id, reservationId)
          : db.prepare('DELETE FROM ai_text_reservations WHERE id = ?').run(reservationId);
        if (result.changes !== 1) throw new Error('AI text reservation could not be matched to its telemetry');
      });
    },
    ping(): boolean {
      if (closed) return false;
      try {
        return (ping.get() as { ok?: number } | undefined)?.ok === 1;
      } catch {
        return false;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

export interface FallbackActivity {
  /** Runs that went to the fallback model (answered or failed) in the last hour / 24 hours. */
  last_1h: number;
  last_24h: number;
  /** Of last_1h, the runs where the fallback failed too (no answer reached the caller). */
  last_1h_failed: number;
  /** UTC `YYYY-MM-DD HH:MM:SS` of the newest fallback run in the last 24 hours, or null. */
  last_at: string | null;
  /** Why the primary failed on that newest run (an error class such as provider_auth), or null. */
  last_primary_error_class: string | null;
  /**
   * Fallback runs of the last 24 hours, oldest first: the newest 50 plus the newest 50 failed ones, so
   * a watcher can read the window since its previous scheduled run instead of a sliding hour.
   */
  recent: Array<{ at: string; primary_error_class: string | null; failed: boolean }>;
}

const ERROR_CLASS = /^[a-z0-9_]{1,40}$/;
// Probe rows (POST /api/ai/fallback-probe) test the path on purpose; they are not a failover.
const FALLBACK_ROWS = `created_at >= datetime('now', '-24 hours')
      AND json_extract(metadata_json, '$.fallback_used') = 1
      AND COALESCE(json_extract(metadata_json, '$.primary_error_class'), '') <> 'fallback_probe'`;
const safeClass = (value: unknown): string | null => (typeof value === 'string' && ERROR_CLASS.test(value) ? value : null);

/**
 * Content-free fallback counters for /api/ai/status, so an outside watcher can alert when the
 * primary provider is failing over. Reads only scalar metadata that telemetry already stores.
 */
export function fallbackActivity(db: DatabaseSync): FallbackActivity {
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-1 hour') THEN 1 ELSE 0 END), 0) AS last_1h,
      COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-1 hour') AND status = 'error' THEN 1 ELSE 0 END), 0) AS last_1h_failed,
      COUNT(*) AS last_24h,
      MAX(created_at) AS last_at
    FROM ai_run_telemetry
    WHERE ${FALLBACK_ROWS}
  `).get() as { last_1h: number; last_1h_failed: number; last_24h: number; last_at: string | null };
  // The newest 50 runs, plus the newest 50 failed ones, so a burst of answered fallbacks never hides
  // a run where the fallback failed too.
  const rows = db.prepare(`
    SELECT rid, at, error_class, status FROM (
      SELECT rowid AS rid, created_at AS at, json_extract(metadata_json, '$.primary_error_class') AS error_class, status
      FROM ai_run_telemetry WHERE ${FALLBACK_ROWS}
      ORDER BY created_at DESC, rowid DESC LIMIT 50
    )
    UNION
    SELECT rid, at, error_class, status FROM (
      SELECT rowid AS rid, created_at AS at, json_extract(metadata_json, '$.primary_error_class') AS error_class, status
      FROM ai_run_telemetry WHERE ${FALLBACK_ROWS} AND status = 'error'
      ORDER BY created_at DESC, rowid DESC LIMIT 50
    )
    ORDER BY at DESC, rid DESC
  `).all() as Array<{ at: string; error_class: unknown; status: string }>;
  const recent = rows.reverse().map((row) => ({ at: row.at, primary_error_class: safeClass(row.error_class), failed: row.status === 'error' }));
  return {
    last_1h: Number(row.last_1h),
    last_24h: Number(row.last_24h),
    last_1h_failed: Number(row.last_1h_failed),
    last_at: row.last_at ?? null,
    last_primary_error_class: recent.length ? recent[recent.length - 1].primary_error_class : null,
    recent,
  };
}
