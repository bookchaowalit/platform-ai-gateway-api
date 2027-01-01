# platform-ai-gateway-api
Central AI Gateway (`solo-empire.ai-gateway.v1`): one authenticated HTTPS
endpoint that routes model calls, enforces per-client scopes, rate limits and
budgets, and records run telemetry without storing prompts or outputs.

| | |
|---|---|
| Public URL | https://api.bookchaowalit.com (health: `/healthz`) |
| Host | Railway project `platform-ai-gateway-api`, service `ai-gateway`, always-on |
| Data | Railway volume at `/data` (SQLite telemetry) |
| Registry | solo-empire `repository-catalog/registries/online-systems.yaml` (`ai-gateway`) |
| Runbook | solo-empire `operations/runbooks/AI-API-GATEWAY-RUNBOOK.md` |

Extracted from the solo-empire monorepo (`infra/api/ai-gateway-service` and its
gateway modules) on 2026-10-10. This repository is now the source of truth for
the hosted service.

## Layout

```
api/                     gateway modules (routing, budget, rate limit, auth)
api/ai-gateway-service/  HTTP service, telemetry store, entrypoint, build
database/migrations/     telemetry schema
tests/                   node:test suites, *.test.ts (run with tsx)
Dockerfile, .railway/railway.ts build and deploy config (repository root is the context)
```

## Develop

```bash
npm install
npm test
npm run build       # also installs api/ai-gateway-service deps (@sentry/node), needed by typecheck
npm run typecheck   # tsc --noEmit, strict, over api/, evals/, mcp/ and tests/
```

### Answer quality check

```bash
npm run eval:answers   # 30 questions, graded by fixed rules; exit 0 passed, 1 failed, 2 could not run
```

`evals/answers.json` holds the 30 questions (made up, no personal data), the rule for each answer and the pass rule: at
least 27 of 30 right, and every `honesty` question right. Change a rule in a commit before the run it applies to; each
run prints the SHA-256 of the file it used.

The questions go through the gateway's own `generateAi` to a model server on this machine, so a run costs nothing: any
other host, Ollama cloud models (also behind a local name) and Node's env proxy are refused, and no provider key or fallback is read. (A loopback proxy that forwards
to a paid provider cannot be detected; do not point it at one.) It needs a running OpenAI-compatible server, by default
Ollama with `ollama pull gemma3:4b`; `AI_EVAL_BASE_URL` and `AI_EVAL_MODEL` choose another. The result describes that
local model behind the gateway, not the production model. CI does not run a model: `npm test` checks the questions, the
rules and the no-cost guard (`tests/answer_eval.test.ts`).

## Deploy

Railway variables hold every secret (`API_TOKENS_JSON`, upstream keys, `SENTRY_DSN`);
none live in this repository. `SENTRY_DSN` turns on error reporting (unset = off; see
`api/ai-gateway-service/sentry.ts`), with `SENTRY_ENVIRONMENT`.

Deploys (CD, since 2026-10-18): the Railway service is connected to this repository's `main` with
Railway's Wait for CI (`checkSuites`). A merge to `main` deploys only after the CI and security
checks pass; a failing check leaves production on the previous deployment. Roll back by
redeploying an earlier deployment in Railway. `railway up` is no longer used.

After a merge, check the deployment and health:

```bash
curl -fsS https://api.bookchaowalit.com/healthz
```

Production startup requires an initialized SQLite ledger at `AI_GATEWAY_DB_PATH`.
Confirm the volume and its spend ledger before rollout. For a fresh installation
or volume recovery, use the explicit [ledger operations](docs/diagrams/14-backup-dr.md#ledger-operations).

## MCP server (`ai-gateway-mcp`)

`mcp/ai-gateway-mcp.ts` is the gateway's MCP server (stdio, `@modelcontextprotocol/sdk`). It is read-only: three tools
(`ai_gateway.status`, `ai_gateway.budget`, `ai_gateway.rate_limit`) that each make one `GET /api/ai/status` call (scope
`api:read`) with the caller's own scoped gateway token. There is deliberately no generate or media-route tool (those
spend provider budget). No tool accepts an actor, workspace, tenant, delegation or token argument; inputs are strict, so
unknown arguments are rejected before any HTTP call. Errors are a fixed message from the HTTP status (for example
`403: forbidden`), never upstream text; tokens with whitespace or control characters are refused.

- URL: `EMPIRE_AI_GATEWAY_API` (env, else the owner-only `~/.config/empire-platform/client.env`); https, http only on
  loopback, no credentials, query or fragment.
- Token, first match wins: `EMPIRE_TOKEN`, `EMPIRE_TOKEN_FILE` (mode 600), then the owner's
  `~/.config/solo-empire/production-tools.ai-gateway.token` (mode 600). This is a scoped gateway token, not an Empire
  platform JWT, so the platform automation tokens do not apply here.
- Run: `npm install`, then `npm run mcp` or `node mcp/bin.mjs` (see `.mcp.json`; `bin: ai-gateway-mcp`). It runs through
  `tsx`; the hosted service build and Dockerfile do not use it.
- Tests: `npm test` (`tests/ai_gateway_mcp.test.ts`; fake `fetch`, in-memory MCP client, no network).

## Web-grounded answers (SPEC-006)

`POST /api/ai/answer` answers a question from a live web search and returns the sources it used. It goes to the
primary provider's Responses API with the `web_search` tool, `store: false` and a Thai location, and reuses the
generate path: auth, rate limit, shared admission, budget reserve/settle and telemetry. Spec:
`specs/006-web-grounded-answer/spec.md`.

- Off by default: the route answers 404 until `AI_ANSWER_ENABLED=true`. Scope `ai:search` (not `ai:generate`).
- Body: `route`, `prompt_version`, `profile`, `privacy_class` (`public` or `internal` only), `token_budget`,
  `max_output_tokens`, `reasoning_effort`, text-only `messages` (last one from the user), and optional
  `search: { max_searches 1..5 (default 3), context_size low|medium|high, allowed_domains [bare hostnames, max 20] }`.
  Other fields (tools, response formats, images) are refused.
- Response: the generate response plus `citations` (max 20, `{title, url}`, http(s) only, de-duplicated) and
  `searches` (billed searches run). Telemetry adds `endpoint: answer`, `web_search_calls` and `max_searches`; never the
  question, answer, search queries or cited URLs.
- Cost: tokens at the normal rate card plus `searches x AI_ANSWER_SEARCH_USD_PER_CALL`. The reservation covers
  `max_searches` searches and `AI_ANSWER_SEARCH_INPUT_TOKENS_PER_CALL` search-content input tokens per search.
- Fallback goes only to a fallback model on the same provider; a SPEC-005 second provider is never used here.
- `only_model` (optional, also on `/api/ai/generate`): the exact model name the caller pays for. The fallback model is
  then never called, and when the profile's model is another one the answer is 409 `model_not_available` before any
  budget is reserved or provider called.

| Variable | Default | Meaning |
|---|---|---|
| `AI_ANSWER_ENABLED` | unset (off) | `true` turns the route on |
| `AI_ANSWER_SEARCH_USD_PER_CALL` | unset | Price of one search (OpenAI: $10 per 1k calls = `0.01`). Unset or invalid = 503 |
| `AI_ANSWER_MAX_SEARCHES` | `3` | Highest `max_searches` a caller may ask for (1..5) |
| `AI_ANSWER_SEARCH_INPUT_TOKENS_PER_CALL` | `8000` | Search-content tokens reserved per search |

`GET /api/ai/status` shows `answer: { enabled, configured, max_searches, search_usd_per_call }`.

### MCP server (`ai-answer-mcp`)

`mcp/ai-answer-mcp.ts` is a separate stdio MCP server with one tool, `ai_answer.ask` (`question`, optional
`max_searches`, `context_size`, `allowed_domains`). Each call is one `POST /api/ai/answer` with fixed
`privacy_class: public`, so send public questions only. It spends budget, so it is not part of the read-only
`ai-gateway-mcp` and is not in `.mcp.json`. Same URL and token settings as `ai-gateway-mcp`, plus
`EMPIRE_AI_ANSWER_TOKEN_FILE` (mode 600) for a token that carries `ai:search`. Run: `npm run mcp:answer` or
`node mcp/answer-bin.mjs` (`bin: ai-answer-mcp`). Tests: `tests/ai_answer_mcp.test.ts`.

## Fallback on a second provider (SPEC-005)

By default the fallback model (`AI_GATEWAY_FALLBACK_MODEL[_FAST|_BALANCED|_QUALITY]`) is called on the primary
provider with the primary key, so a provider outage or a revoked key stops every caller. Set a second
OpenAI-compatible provider (OpenRouter, Groq, or another vendor's OpenAI-compatible endpoint) to survive that:

| Variable | Default | Meaning |
|---|---|---|
| `AI_GATEWAY_FALLBACK_BASE_URL` | unset | Second provider base URL (`.../v1`); same rules as the primary (HTTPS, no credentials or query). Unset = old behaviour |
| `AI_GATEWAY_FALLBACK_API_KEY` | unset | Key for that provider (Infisical first). Required unless the URL is local in a non-production test |
| `AI_GATEWAY_FALLBACK_PROVIDER_NAME` | `fallback-provider` | Name in responses and telemetry when the fallback answered |
| `AI_GATEWAY_FALLBACK_TOKEN_PARAM` / `_SEND_TEMPERATURE` | primary's values | Request options for the second provider |
| `AI_GATEWAY_FALLBACK_REASONING_EFFORT` | primary's default | `omit` never sends `reasoning_effort` there (not even the caller's); another value replaces the default |

With a second provider set, a primary 401 (rejected key) is also retried there (a 429, 5xx, timeout or network error
always was); a 403 is not, since it can be a refusal of the prompt itself. A second provider requires
`AI_GATEWAY_ERROR_COST_POLICY=bounded`. The fallback model names must be that provider's model ids, and `AI_GATEWAY_FALLBACK_INPUT/OUTPUT_USD_PER_1K`
are required (its own prices). An incomplete setup (bad URL, missing key or prices, no fallback model, bad option)
makes the service refuse to start. Subject-model calls (SPEC-004) still never fall back. Private requests reach the
second provider only with both `AI_GATEWAY_FALLBACK_PRIVATE_DATA_ATTESTED` and
`AI_GATEWAY_FALLBACK_PROVIDER_PRIVATE_DATA_ATTESTED` (set the second one only after checking that provider's retention
and training settings). Provider calls never follow redirects. `GET /api/ai/status` shows `fallback_provider` (name and whether URL and key are set, never their values).

An oversized provider response body is canceled before JSON parsing and returns HTTP 502 with
`invalid_response` in telemetry. [SPEC-005 AC-11](specs/005-cross-provider-fallback/spec.md#3-behaviour) defines the byte limit and cost handling.

### Fallback watch

`GET /api/ai/status` carries `fallback_activity`: content-free counts of runs that went to the
fallback model (`last_1h`, `last_1h_failed`, `last_24h`, `last_at`, `last_primary_error_class`) and
`recent`, the newest 50 of the last 24 hours (`at`, `primary_error_class`, `failed`). Probe rows are
left out.

`POST /api/ai/fallback-probe` (scope `ai:probe`, scoped static token only, so not available under
`AI_GATEWAY_AUTH_PROFILE=workspace-jwt`) sends one fixed short request straight to the configured
fallback, under the same budget, admission and telemetry as a real fallback (an unmetered answer is
billed its reserved estimate), and answers a summary without model output. It uses the first profile
that has a fallback model and stays inside the token limits. The fallback key never leaves Railway.

Two workflows run from the jobs queue:

- `fallback-watch.yml`, hourly at :12 (`ai-fallback-watch`): a Telegram alert for every fallback
  run since the previous scheduled slot, so a late run leaves no gap. A run that is skipped entirely
  (or starts more than an hour late) does not report the hour it missed; the `ai-fallback-watch`
  heartbeat (3 h) reports the skip, and `last_24h` / `recent` still show what happened. The reason comes from the
  event (`provider_auth` = the primary key was refused, `network_error`, …).
- `fallback-probe.yml`, Mondays 01:42 UTC (`ai-fallback-probe`): calls the probe route and alerts
  when the fallback no longer answers. With the fallback switched off (`AI_GATEWAY_FALLBACK_BASE_URL`
  and every fallback model empty) it reports that and passes.

Both post uptime heartbeats of the same names. Repository secrets: `GATEWAY_STATUS_TOKEN` (subject
`fallback-watch`, scopes `api:read` + `ai:probe`; value in Infisical `/fallback-watch`),
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `HEARTBEAT_TOKEN`.

## Tools, images and JSON schema (SPEC-002)

`POST /api/ai/generate` also accepts, all optional and additive (text-only callers are unchanged):

- `tools` (1–32 OpenAI-style function tools), `tool_choice`, `parallel_tool_calls`. The gateway forwards them and
  returns `tool_calls: [{id, name, arguments}]` (`content` is `null` on a tool-call turn); the caller runs every tool
  and sends the next round with an assistant `tool_calls` message and one `tool` message per call. The gateway keeps
  no state and never executes a tool. `arguments` is the provider's raw string: parse it defensively.
- User content parts: `[{type:"text",text}, {type:"image",data_url:"data:image/jpeg;base64,..."}]`. PNG, JPEG and
  WebP data URLs only (no remote URLs); at most 4 images.
- `response_format: {type:"json_schema", json_schema:{name, schema, strict}}`. A final text reply must parse as JSON.

Settings (Railway variables):

| Variable | Default | Meaning |
|---|---|---|
| `AI_GATEWAY_MAX_IMAGE_BYTES` / `AI_GATEWAY_MAX_TOTAL_IMAGE_BYTES` | 1 MiB / 2.5 MiB | Decoded size per image and per request. Raise `AI_GATEWAY_MAX_BODY_BYTES` (max 4 MiB) to take images |
| `AI_GATEWAY_IMAGE_TOKEN_ESTIMATE` | 1600 | Input tokens reserved per image for `token_budget` and the budget guard |
| `AI_GATEWAY_PRIVATE_ROUTES_JSON` | unset | `{"<scoped token subject>": ["<route>", ...]}`: routes that may send `privacy_class: "private"`. Only scoped static tokens (`API_TOKENS_JSON`) qualify; workspace and identity JWTs never do. Malformed = every private request refused |
| `AI_GATEWAY_PROVIDER_PRIVATE_DATA_ATTESTED` | off | Owner has checked the provider's retention and training settings; required for any private request |
| `AI_GATEWAY_FALLBACK_PRIVATE_DATA_ATTESTED` | off | Same for the fallback model; without it private requests never fall back |
| `AI_GATEWAY_SUBJECT_BUDGETS_JSON` | unset | `{"<subject or workspace:subject>": <monthly USD>}`: per-caller monthly cap on top of the global budget. Startup refuses it unless `AI_GATEWAY_ERROR_COST_POLICY=bounded` (otherwise one provider error row with an unknown cost would lock that caller out for the month) |

Notes for operators: a failed telemetry write keeps that request's budget reservation (global and subject) until the
process restarts, as the global guard always did. The `response_format` 400 message now also names `json_schema`.

`GET /api/ai/status` reports `capabilities` (tools, image input, json_schema, the caller's private route count and
whether that config parsed) and the image limits.

## Per-subject models (SPEC-004)

`AI_GATEWAY_SUBJECT_MODELS_JSON` gives one scoped caller its own model, with that model's own prices, for a profile:

```json
{"meeting-minutes": {"quality": {"model": "gpt-6.1-sol", "input_usd_per_1k": 0.002, "output_usd_per_1k": 0.008}}}
```

- Applies only to scoped static tokens (`API_TOKENS_JSON` subjects); workspace and identity JWTs never get an override.
- The listed rates price that call everywhere: budget reservation, subject budget, shared admission and telemetry.
- An overridden call has no fallback model. Unlisted subjects and profiles are unchanged.
- A malformed value refuses startup (Railway keeps the previous deployment). `GET /api/ai/status` shows the caller's
  own effective `models` and `capabilities.subject_models`. Rollback: unset the variable. Spec: `specs/004-subject-models/spec.md`.

## Image and video generation (SPEC-003, P1a)

Off until configured; existing routes are unchanged. Spec: `specs/003-media-generation/spec.md`.

| Route | Scope | What |
|---|---|---|
| `POST /api/ai/media/requests` | `ai:image` (or `ai:video` for `kind: video`) | Create a request (`profile` or `models`, `prompt`, `route`, `privacy_class` public/internal). 202 with `id`; `dry_run: true` prices without reserving; optional `Idempotency-Key` header |
| `GET /api/ai/media/requests/:id` | `ai:image` / `ai:video`, same subject | Status, attempts, cost, signed R2 URLs (900 s) |
| `GET /api/ai/media/models` | `api:read` | Enabled models, capabilities, unit prices, availability |
| `POST /internal/media/attempts/:id/{lease,report,heartbeat}` | exactly `ai:media-worker` | Worker only |

The gateway keeps job state and money in SQLite (reservations are rows, one ledger row per attempt in
`ai_run_telemetry`, route `media.*`) and enqueues to `workers/media-worker`, a Cloudflare Worker that calls the
provider and writes outputs to the private R2 bucket `ai-media`. Model choice, prices and enabled flags live in
`platform/media-generation-routing.json`; every model ships **disabled and unpriced**.

Gateway variables (Railway): `AI_GATEWAY_MEDIA_ENABLED=true`, `AI_GATEWAY_MEDIA_PROVIDERS` (provider ids the worker
has keys for, e.g. `openai`), `AI_GATEWAY_MEDIA_MONTHLY_BUDGET_USD` (required), `AI_GATEWAY_MEDIA_PAYLOAD_KEYS_JSON`
(`{"current":"k1","keys":{"k1":"<base64 32 bytes>"}}`), `AI_GATEWAY_MEDIA_QUEUE_KEY` (32+ chars, same on the worker),
`AI_GATEWAY_MEDIA_SUBJECT_HASH_KEY`, `AI_GATEWAY_MEDIA_WORKER_URL`, `AI_GATEWAY_MEDIA_WORKER_ENQUEUE_TOKEN`,
`AI_GATEWAY_MEDIA_R2_ACCOUNT_ID`, `AI_GATEWAY_MEDIA_R2_BUCKET`, `AI_GATEWAY_MEDIA_R2_ACCESS_KEY_ID`,
`AI_GATEWAY_MEDIA_R2_SECRET_ACCESS_KEY` (R2 token limited to that bucket). Optional: `AI_GATEWAY_MEDIA_IMAGE_RPM`,
`AI_GATEWAY_MEDIA_READ_RPM`, `AI_GATEWAY_MEDIA_INTERNAL_RPM`, `AI_GATEWAY_MEDIA_MAX_PROMPT_CHARS` (default 4,000, never above the
registry's `policy.max_prompt_chars`, which prompt-token allowances in prices rely on), `AI_GATEWAY_MEDIA_MAX_ACTIVE_PER_SUBJECT`,
`AI_GATEWAY_MEDIA_SUBJECT_MODELS_JSON`, `AI_GATEWAY_MEDIA_URL_TTL_S`, `AI_GATEWAY_MEDIA_RETENTION_DAYS` (≤ 30, the bucket
lifecycle). `AI_GATEWAY_MEDIA_WORKER_URL` must be `https://`.

The worker's gateway token (`MEDIA_WORKER_GATEWAY_TOKEN`) must be an entry in `API_TOKENS_JSON` with exactly the scope
`ai:media-worker` (no other scopes); worker routes accept only such scoped static tokens, under every auth profile.
Switching media off (`AI_GATEWAY_MEDIA_ENABLED` unset) stops new provider calls at once; open jobs still close and
release their reservations. `GET /api/ai/status` → `media.problems` names whatever is missing (never values).

Worker (`workers/media-worker`, Wrangler): see `wrangler.toml` for the queue, DLQ and bucket to create once and the
four secrets (`MEDIA_ENQUEUE_TOKEN`, `MEDIA_QUEUE_KEY`, `MEDIA_WORKER_GATEWAY_TOKEN`, `OPENAI_API_KEY`). Deploy with
`npx wrangler deploy` from that directory; tests run from the repository root.

**Fallback and second image provider (P1b, AC-11).** A `single` request whose attempt fails `provider_error` (429,
5xx, network) or `timeout` gets one more attempt on the next model (`policy.fallback_depth`, now 1), re-routed at that
moment, reserved before it is enqueued and frozen with its own provider params; if it cannot be reserved the request
ends `failed` with `error.code: budget_exceeded`. `content_policy`, `provider_rejected` (401/403/404 and other final
4xx), `storage_error` (R2 failed after a paid call) and every other code are final; `compare` never falls back. The
read shows every attempt with its code. Routing only picks models whose `capabilities.formats` include the requested
`format` (absent = png, jpeg, webp); the worker stores the provider's bytes as returned and never converts.
The second provider is Cloudflare Workers AI (`cloudflare-flux-schnell`, FLUX.1 schnell, 1:1, n = 1, jpeg only)
through the worker's `AI` binding (`[ai]` in `wrangler.toml`), so it needs no key. It ships **disabled and unpriced**
until the owner approves the provider and its terms; the researched prices (source and date) are in the registry
`description`, so enabling it means setting those prices and `enabled: true`, then adding `cloudflare` to
`AI_GATEWAY_MEDIA_PROVIDERS` (its `credential_env` is a label the gateway never reads) and deploying the worker with
the binding. OpenAI stays first in every image profile.

**Deploy order for this release: gateway first, then the worker.** The worker reports the new final codes
(`provider_rejected`, `storage_error`, and `timeout` from adapters); a gateway that does not know a code answers 400
`unknown_error_code`, and the worker then re-reports once with a final legacy code (`provider_rejected` → `invalid_input`, not charged; `storage_error` → `invalid_response`, charged), never one that could fall back
(logged as `media-worker: gateway refused error_code …`), so a result is never lost if the order slips. A fallback
re-checks the caller's `params` (opened from the payload) against each candidate's current `extra_params`.

## Staged shared admission

The default production behavior remains unchanged. Explicit workspace JWT and
shared rate/budget admission are available for staged multi-replica verification.
See [configuration, durable-charge semantics and release gates](docs/shared-admission.md).
This code has not activated a new issuer, admission service or production replica.

## Capability registry (SPEC-007)

`GET /api/ai/capabilities` lists every AI task (text, vision, image, video, speech, sound, 3D and more), what it can run
on (this gateway, the owner's GPU machine, a paid outside provider) and the real state of each option.
`POST /api/ai/capabilities/plan` picks one by policy (`local_only`, `economy`, `balanced`, `premium`, `custom`). Both need
`api:read` and neither calls a provider or spends money. Paid options are off until `AI_CAPABILITY_EXTERNAL_PROVIDERS`
names the provider and the request allows an amount in `max_usd`. Details: `specs/007-capability-registry/spec.md`.
