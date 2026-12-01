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

Evidence lives in `tests/ai_ledger.test.ts`. Production scheduling, custody, retention, RPO,
and reconciliation of usage after the snapshot belong to the operating procedure.
