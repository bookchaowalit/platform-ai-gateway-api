# SPEC-007 — Capability registry and model choice for every AI task

| Field | Value |
|---|---|
| Status | implemented 2026-12-25 (owner task #855) |
| Code | `api/ai_capabilities.ts`, `platform/ai-capability-registry.json`, `tests/ai_capabilities.test.ts` |
| Related | SPEC-001 to SPEC-006 stay as they are; SPEC-003 stays the only path that generates media in the gateway |

## Problem

The gateway runs text, vision and images. Production work also needs video, speech, sound, 3D and more. Those run on
the owner's GPU machine (`prod` in `platform-infra-kit`) or on fal.ai. Nothing said in one place what each task can run
on, what it costs and what is switched on.

## What it does

- `GET /api/ai/capabilities` (scope `api:read`): every task with its options and their real state.
- `POST /api/ai/capabilities/plan` (scope `api:read`): picks one option for a task by policy. It is metadata only: no
  provider call, no reservation, no job. The caller runs the option it gets.

Plan body: `task`, `policy` (default `local_only`), `option` (only with `custom`), `units` (default 1: images, seconds
or runs), `max_usd` (default 0), `privacy_class` (default `private`), `commercial` (default false), `installed` (local
option ids the caller has).

| Policy | Choice |
|---|---|
| `local_only` | only the caller's own machine |
| `economy` | cheapest |
| `balanced` | quality 2 or more first, then cheapest |
| `premium` | highest quality first, then cheapest |
| `custom` | exactly the option asked for, or none |

`quality` (1 to 3) is a hand-set order, not a measurement.

| State | Meaning |
|---|---|
| `ready` | runs now for a caller with the scope, money and data class |
| `caller_reported` | runs on the caller's machine; only the caller knows whether it is installed |
| `disabled`, `not_configured` | known, but off or not set up here |
| `metadata_only` | listed, never planned (music; transcription routing) |

## Money and data rules

1. A paid option is never chosen unless `max_usd` is above 0 and covers its known price.
2. An outside provider also needs its name in `AI_CAPABILITY_EXTERNAL_PROVIDERS` (comma list, empty by default).
3. A gateway route also needs the caller's scope and room in the monthly budget. The real check stays at the generate
   endpoints; a plan reserves nothing and does not count per-subject caps.
4. `private` and `restricted` data only gets local options.
5. `alternatives` passed the same limits as the selected option. Nothing outside them is a fallback.
6. Spend on outside providers is made and recorded by the caller (`prod cost`), not by this gateway's ledger.

## Not covered

Embeddings and reranking have no provider (`unsupported`). Outside prices are copied from prod's own estimates. A
remote GPU can be added as a new `provider` with an external price; there is none today.
