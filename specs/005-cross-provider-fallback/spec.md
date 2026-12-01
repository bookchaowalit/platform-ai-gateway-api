# SPEC-005 — Fallback model on a second provider

Standard: ADR-0004 — TDD + SDD (architecture-docs, `docs/architecture/decisions/ADR-0004-tdd-sdd-standard.md`).

## Document control

| Field | Value |
|---|---|
| Spec ID / version | SPEC-005 / 1.0 |
| Status | approved by owner in chat 2026-11-29 ("ทำทั้งสองอย่าง": add a cross-provider backup); implemented on branch `feat/cross-provider-fallback` |
| Repository / path | bookchaowalit/platform-ai-gateway-api / `specs/005-cross-provider-fallback/spec.md` |
| Owner (maker) | Claude Code |
| Reviewer (checker) | Codex review at Stop |
| Approver | Owner (bookchaowalit) |
| Related docs | `README.md`, SPEC-002 (private data attestation), SPEC-004 (subject models, no fallback) |
| Main-only | no: branch, merged locally after review |
| Created | 2026-11-29 |

## 1. Problem and intent

- **Problem:** the primary model and the fallback model share one base URL and one API key (Infisical `/openai`).
  An OpenAI outage, an exhausted quota or a revoked key stops every caller at once, and a 401/403 is never retried.
- **Outcome:** the owner can point the fallback model at a second OpenAI-compatible provider (for example
  OpenRouter, Groq or another vendor's OpenAI-compatible endpoint) with its own URL and key, set as Railway
  variables. With those variables unset, behaviour is exactly as before.

## 2. Scope

| In scope | Out of scope (non-goals) |
|---|---|
| `AI_GATEWAY_FALLBACK_BASE_URL`, `AI_GATEWAY_FALLBACK_API_KEY`, `AI_GATEWAY_FALLBACK_PROVIDER_NAME` | More than one fallback, or provider health scoring |
| Per-fallback `AI_GATEWAY_FALLBACK_TOKEN_PARAM`, `AI_GATEWAY_FALLBACK_SEND_TEMPERATURE`, `AI_GATEWAY_FALLBACK_REASONING_EFFORT` | Non-OpenAI-compatible APIs (native Anthropic/Gemini) |
| Retrying a primary 401 on the second provider | Media generation (SPEC-003) providers |
| Startup refusal of an incomplete second provider; status fields | Subject-model calls (SPEC-004 AC-05 still: no fallback) |

## 3. Behaviour

- **AC-01** With `AI_GATEWAY_FALLBACK_BASE_URL` unset, requests, telemetry and status are unchanged (same URL, key,
  and a 401/403 is still not retried).
- **AC-02** With it set, the fallback attempt is sent to that URL's `chat/completions` with
  `Authorization: Bearer <AI_GATEWAY_FALLBACK_API_KEY>`; the primary key is never sent there.
- **AC-03** A retryable primary failure (429, 5xx, timeout, network) and also a primary 401 (rejected key) move to the
  second provider. A 403 (can be a policy or access refusal of this prompt), 400 or invalid response does not.
- **AC-04** The response `provider` and the success telemetry `provider` are `AI_GATEWAY_FALLBACK_PROVIDER_NAME`
  (default `fallback-provider`) when the fallback answered; the failed primary row keeps the primary provider name.
  A failed fallback attempt is reported under the fallback provider name.
- **AC-05** The fallback body uses `AI_GATEWAY_FALLBACK_TOKEN_PARAM` and `AI_GATEWAY_FALLBACK_SEND_TEMPERATURE` when set
  (else the primary's values). `AI_GATEWAY_FALLBACK_REASONING_EFFORT=omit` drops `reasoning_effort` from the fallback body only (the primary's
  `AI_GATEWAY_REASONING_EFFORT` keeps its old meaning);
  another valid value replaces the default effort; unset inherits.
- **AC-06** The second provider URL follows the primary URL rules (HTTPS outside local test, no credentials or query).
  An invalid URL, a missing non-local key, a set URL with no fallback model for any profile, missing
  `AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K` / `_OUTPUT_USD_PER_1K` (another vendor's prices), a URL with an empty `?` or
  `#`, `AI_GATEWAY_ERROR_COST_POLICY` other than `bounded` (with `unknown` the budget guard refuses the fallback
  reservation after any primary error), or an invalid option makes
  `serviceConfigurationProblems` report `AI fallback provider configuration is invalid` (service refuses to start), and
  generate answers 503 if it is ever read while invalid.
- **AC-07** Private data: with a second provider set, a `private` request falls back only when both
  `AI_GATEWAY_FALLBACK_PRIVATE_DATA_ATTESTED` and the new `AI_GATEWAY_FALLBACK_PROVIDER_PRIVATE_DATA_ATTESTED` are on
  (the old flag was given for the primary provider and does not cover a new vendor).
- **AC-10** When the second provider answers without usage counts and the cost policy is `bounded`, the call is
  charged what it did report plus the missing side (from `total_tokens` when consistent, else the reserved worst
  case), with `metadata.cost_source: reserved_estimate`, never NULL in telemetry, so one
  unmetered row cannot make the budget guard refuse every later call. Shared admission still settles NULL (keeps its
  reservation). `AI_GATEWAY_FALLBACK_API_KEY` equal to the
  primary key is refused at startup (AC-06).
- **AC-09** Provider calls never follow redirects (`redirect: 'error'`): a redirect would re-send the prompt to a host
  that was never checked. A redirect counts as a network error (retryable).
- **AC-08** `GET /api/ai/status` adds `fallback_provider: {configured, name, base_url_configured, api_key_configured}`
  and never shows the URL or key.
- **AC-11** On either provider, the gateway buffers at most 256 KiB plus six times the decoded output limit
  before parsing the response JSON. The allowance covers provider metadata and JSON escaping. If the bytes returned
  by the response stream exceed the limit, the gateway cancels the stream and records a content-free
  `invalid_response` (502). The attempt follows the existing policy for unmetered costs and does not trigger
  a fallback. Text and tool arguments still have their existing decoded output limit.

## 4. Verification

`npm test` (`tests/ai_gateway_fallback_provider.test.ts`, fake `fetch`), `npm run typecheck`, `npm run build`.
