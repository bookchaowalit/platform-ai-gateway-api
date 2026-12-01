# 14 — Backup / DR

| Data | Where | Backup reality | Restore |
|---|---|---|---|
| Spend ledger, run metadata และ media jobs | SQLite `/data/ai-gateway.sqlite` บน Railway volume | `ledger backup` สำรองไฟล์ SQLite ทั้งฐานรวมธุรกรรมที่ commit ใน WAL แล้ว | `ledger restore` ตรวจ schema และ integrity ก่อนวางไฟล์ปลายทางใหม่ |
| Config / secrets | Railway variables | ไม่อยู่ใน repo (`AGENTS.md`) | ตั้งใหม่จากแหล่งเจ้าของ |
| Media routing registry | `platform/media-transcription-routing.json` ใน Git | Git | rebuild image |
| Code / image | GitHub + Railway deployments | Git; Railway เก็บ deployment เก่า | redeploy deployment เดิมใน Railway (`README.md` Deploy) |

```mermaid
flowchart TD
  V[("Railway volume /data SQLite")] -->|"ledger backup"| B["Validated snapshot"]
  X["Missing or uninitialized ledger"] --> S["Production startup refused"]
  B -->|"ledger restore"| R["Fresh destination ledger"]
  R --> C["Reconcile spend and queued work"]
  C --> H["Start service and verify budget"]
```

## Ledger operations

Run the bundled commands using the account that owns the volume. Set
`AI_GATEWAY_DB_PATH` to the intended ledger path and use an existing, private
directory for each snapshot. In the container, run the bundled entry point at
`/app/dist/server.mjs`. These commands operate on local files, exit after completion,
and need no provider keys. Use `init` only for an approved fresh installation.

```sh
AI_GATEWAY_DB_PATH=/data/ai-gateway.sqlite node /app/dist/server.mjs ledger init
AI_GATEWAY_DB_PATH=/data/ai-gateway.sqlite node /app/dist/server.mjs ledger backup /private-backups/gateway.sqlite
AI_GATEWAY_DB_PATH=/recovery/ai-gateway.sqlite node /app/dist/server.mjs ledger restore /private-backups/gateway.sqlite
```

1. Save snapshots outside the service volume in an approved backup destination. Treat them as private data because they contain operational metadata and encrypted media payloads. Keep the associated encryption key under its existing secret custody policy.
2. Keep the gateway and media dispatch stopped during cutover. Restore into a fresh directory, then point `AI_GATEWAY_DB_PATH` at the restored file. The command refuses a destination with an existing file or SQLite sidecars.
3. Reconcile provider charges and media attempts since the snapshot before resuming intake. Preserve external quota and provider state and reconcile any queued work against it before allowing dispatch. If reconciliation is incomplete, keep traffic suspended.
4. After starting the gateway, verify `/healthz` and compare the authenticated budget status with the reconciled spend. Record the backup time, recovery duration and reconciliation outcome.

Confirm Railway backup coverage, retention, the approved off-volume destination, and
the owner's RPO and RTO before scheduling production backups.

Implementation and acceptance tests are linked from [SPEC-006](../../specs/006-ledger-recovery/spec.md).
