# SPEC-006 — Gateway SQLite ledger recovery

The hosted gateway uses SQLite to enforce its monthly budget and store media job state.
A missing volume can currently create a blank database that admits spend as though the
month had just started. The gateway maintainer needs an explicit setup and recovery
procedure that preserves the budget ledger across volume loss.

| ID | Given and when | Then |
| --- | --- | --- |
| AC-01 | Production starts with a missing database, an in-memory path, or a file without the existing telemetry schema | Startup exits before listening or applying migrations. A missing database is left absent. A valid existing ledger can still receive the normal idempotent migrations. |
| AC-02 | An operator explicitly runs `ledger init` for a fresh installation | The full schema is created and validated in a new owner-only file. An occupied destination, including an existing SQLite sidecar, is refused. |
| AC-03 | An operator takes a backup while the gateway has committed transactions in WAL | `ledger backup` creates a consistent SQLite snapshot in a new owner-only file. Restoring it with `ledger restore` preserves observed spend and media-job state as of that snapshot. The destination becomes visible only after schema and integrity checks. Existing files and sidecars are refused. |
| AC-04 | An operator supplies an invalid source, a missing operand or a bad destination | The command fails with a bounded error. It publishes no partial snapshot and starts no listener or provider request. |
| AC-05 | A hosted legacy request has a global or subject budget | The gateway checks the limits and writes a SQLite hold in one transaction before each provider attempt. Another connection to the same ledger sees the hold, including after a restart. Media admission also includes these holds. |
| AC-06 | An attempt finishes or the gateway loses its result | Priced telemetry replaces the hold in one transaction. Missing spend or a failed telemetry write leaves the hold available for reconciliation. A confirmed reconciliation either prices the associated telemetry row or records the charge in the start month if telemetry was never written. |

Evidence lives in `tests/ai_ledger.test.ts`. Production scheduling, custody, retention, RPO,
and reconciliation of usage after the snapshot belong to the operating procedure.

## Text reservations in the hosted legacy gateway

The ledger keeps outstanding text reservations across restarts and month boundaries.
The existing bounded error-cost policy supplies conservative estimates where configured.
Shared admission continues to use its own durable reservations for the provider attempt.

Drain older gateway processes before serving traffic with migration `028`, so each
process accepting metered work counts the new holds. Back up the ledger and rehearse
startup, restart and budget reconciliation on the mounted volume before rollout.

For a hold that needs investigation, inspect `id`, `request_id`, `provider`, `model`,
`created_at` and `reserved_usd` in `ai_text_reservations` using read-only SQLite access.
Confirm the provider charge and ensure the attempt can no longer write a result before
reconciling it. The administrative command updates the linked telemetry and removes the
hold atomically. If telemetry is absent, the command records the charge using the
reservation timestamp. Use zero only when billing evidence confirms zero charge.

```bash
node api/ai-gateway-service/dist/server.mjs ledger reconcile-text <reservation-id> <verified-cost-usd>
```

Leave `AI_GATEWAY_DB_PATH` set to the existing ledger. Repeating reconciliation of a
closed ID returns an error and leaves the recorded charge intact.
