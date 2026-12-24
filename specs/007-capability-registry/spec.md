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

Plan body: `task`, `policy` (default `local_only`), `option` (only with `custom`), `units` (pictures,
seconds of one clip, runs or requests, as the task's `unit` says; left out: the smallest amount each option makes), `max_usd` (default 0), `estimate_usd` (only with `custom`: the caller's own count of an outside job), `privacy_class` (default `private`), `commercial` (default false), `installed` (local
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

An option names its `tool` and the `settings` that make the tool run that model and not its default one. `vision`
offers only gateway models in the registry's `vision_models`: add a model there after checking that it takes images.
Local text models are offered for `post_caption` only, because no prod tool takes a free prompt.

## Money and data rules

1. A paid option is never chosen unless `max_usd` is above 0 and covers its known price.
2. An outside provider also needs its name in `AI_CAPABILITY_EXTERNAL_PROVIDERS` (comma list, empty by default).
3. A gateway route also needs the caller's scope and room in the monthly budget (for images also the media budget). The real check stays at the generate
   endpoints; a plan reserves nothing and does not count per-subject caps.
4. `private` and `restricted` data only gets local options; a gateway provider may take less still.
   An image is never sent on to a fallback model listed in `text_only_models`; a profile whose fallback is in
   neither list is not offered for `vision`.
   `model_id` is what the media endpoint takes in `models`; `needs` names a setting the caller fills in (`LORA`).
   A paid option whose amount is the length of the caller's file (lip sync, video sound) is `no_price` until
   `units` or `estimate_usd` says it.
5. Each of `alternatives` fits the same limits by itself, not after another one: a failed try can be billed, so ask
   again with the money that is left before using the next. Nothing outside them is a fallback.
6. A price marked `varies` (size, frames, steps) is never guessed: without `estimate_usd` the option is skipped as
   `no_price`. For a fixed price that count can only raise the estimate. An amount the option cannot make (1.5 pictures, a 3 s clip from a 5 or 10 s model), local or paid, is skipped as `units`.
   Each text profile is its own option; one whose usual answer length is over the gateway's limits is `not_configured`.
7. A text price is the most a request within the default limit can be charged, counted as the runner reserves it, plus
   a fallback try. It is far above a usual request.
8. Spend on outside providers is made and recorded by the caller (`prod cost`), not by this gateway's ledger.

## Not covered

Embeddings and reranking have no provider (`unsupported`). Outside prices are copied from prod's own estimates. A
remote GPU can be added as a new `provider` with an external price; there is none today.
