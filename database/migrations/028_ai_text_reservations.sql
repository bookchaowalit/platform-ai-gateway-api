CREATE TABLE IF NOT EXISTS ai_text_reservations (
    id TEXT PRIMARY KEY NOT NULL,
    request_id TEXT NOT NULL,
    route TEXT NOT NULL,
    prompt_version TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    subject_key TEXT NOT NULL,
    subject TEXT NOT NULL,
    workspace TEXT,
    reserved_usd REAL NOT NULL CHECK (reserved_usd >= 0),
    telemetry_run_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_text_reservations_subject
    ON ai_text_reservations(subject_key);
