-- SPEC-003 AC-11 fallback state (P1b). Runs on every start after 026: CREATE ... IF NOT EXISTS only, never ALTER.
-- No prompt text here: model ids, routing parameters (kind, aspect, resolution, n, seconds, privacy class) and codes only.

-- One row per request created after this migration: what a fallback needs to re-route without the payload.
CREATE TABLE IF NOT EXISTS media_request_routes (
    request_id TEXT PRIMARY KEY,
    -- {kind, profile, models, aspect, resolution, n, seconds, format, privacy_class}; the params stay in the payload
    route_json TEXT NOT NULL,
    -- Request-level final error when no attempt carries it (budget_exceeded: the fallback could not be reserved).
    error_code TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- At most one fallback decision per failed attempt: the primary key makes a duplicate report or a
-- racing housekeeping pass a no-op instead of a second paid attempt.
CREATE TABLE IF NOT EXISTS media_attempt_fallbacks (
    failed_attempt_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    next_attempt_id TEXT UNIQUE,
    outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'created', 'budget_exceeded', 'no_candidate')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_media_attempt_fallbacks_request ON media_attempt_fallbacks(request_id);

-- The provider params each attempt was priced with (registry param_map at admission or fallback time),
-- frozen with its reservation so a registry deploy between create and fallback cannot change the run.
CREATE TABLE IF NOT EXISTS media_attempt_params (
    attempt_id TEXT PRIMARY KEY,
    mapped_params_json TEXT NOT NULL
);
