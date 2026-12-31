# SPEC-006 — Web-grounded answers with cited sources

Standard: ADR-0004 — TDD + SDD (architecture-docs, `docs/architecture/decisions/ADR-0004-tdd-sdd-standard.md`).

## Document control

| Field | Value |
|---|---|
| Spec ID / version | SPEC-006 / 1.0 |
| Status | approved by the owner in chat 2026-12-09 (answers to §7 below); implemented on branch feat/rich-answer |
| Repository / path | bookchaowalit/platform-ai-gateway-api / `specs/006-web-grounded-answer/spec.md` |
| Owner (maker) | Claude Code |
| Reviewer (checker) | Codex review at Stop, plus a fresh Claude reviewer session before merge |
| Approver | Owner (bookchaowalit) |
| Requirement links | Owner 2026-12-09: wants other apps and agents to get ChatGPT-style answers (web search with sources, pictures) through one call; a standalone prototype (`private/book-ai/chatgpt-gateway`, Responses API + web_search + image_generation, REST + MCP) worked end to end; owner chose "รวมเข้า ai-gateway" |
| Related docs | SPEC-002 (privacy classes, request validation), SPEC-003 (image generation, already in this service), SPEC-005 (fallback provider) |
| Main-only | no: branch `feat/rich-answer`, merged after review |
| Created | 2026-12-09 |

## 1. Problem and intent

- **Problem:** `/api/ai/generate` answers only from the model's training data. Questions about today (prices, news,
  releases, opening hours) get stale or invented answers, and the caller gets no source to check. Each app that wants
  fresh facts would have to hold a search key and stitch results itself.
- **Outcome:** one call, `POST /api/ai/answer`, returns a Markdown answer that the model wrote after searching the
  web, plus the list of sources it cited. Same tokens, budget, rate limits, telemetry rules and Thai default as
  `/api/ai/generate`. Pictures stay with SPEC-003 (`/api/ai/media/requests`); this spec does not add a second image path.
- **Non-goals:** keeping conversation state on the gateway or at the provider, fetching URLs the caller names,
  streaming, and storing prompts, answers, search queries or source URLs.

## 2. Scope

| In scope | Out of scope |
|---|---|
| `POST /api/ai/answer` (new scope, §7 Q1) | Conversation ids or `previous_response_id` (callers resend history, as with `/generate`) |
| OpenAI Responses API with the `web_search` tool, `store: false` | Inline `image_generation` (use SPEC-003) |
| Text-only messages, same envelope as `/generate` (route, prompt_version, profile, privacy_class, token_budget) | Image input (could follow SPEC-002 later) |
| Bounded citations in the reply; count of searches in telemetry | `private` / `restricted` privacy classes (queries leave for a third-party search) |
| Budget reservation that covers tokens **and** search calls | A spending tool in `ai-gateway-mcp` unless §7 Q2 says yes |
| Fallback model on the same OpenAI target; the SPEC-005 second provider only if it serves the Responses API | Other search providers (Brave, Tavily, Bright Data) |

## 3. Contract

### 3.1 Request

```json
{
  "route": "line-bot.daily-question",
  "prompt_version": "v1",
  "profile": "balanced",
  "privacy_class": "public",
  "token_budget": 4000,
  "messages": [{ "role": "user", "content": "ราคาทองคำแท่งวันนี้เท่าไหร่" }],
  "search": { "context_size": "medium", "max_searches": 3, "allowed_domains": ["goldtraders.or.th"] }
}
```

- `messages`: 1–40 items, roles `system | user | assistant`, string content only; the last item is `user`.
- `search` (optional): `context_size` `low|medium|high` (default `medium`); `max_searches` 1–`AI_ANSWER_MAX_SEARCHES`
  (default 3, hard cap 5), sent as Responses `max_tool_calls`; `allowed_domains` 0–20 bare hostnames.
- The gateway sets `user_location: {type: "approximate", country: "TH", timezone: "Asia/Bangkok"}` so results are not
  US-default, and prepends the existing Thai language system message.
- `only_model` (optional, added 2026-12-31, also on `/generate`): the exact model name to answer with. No fallback model
  is called; when the caller's profile runs another model → 409 `model_not_available`, before any spend.
- Unknown fields → 400 with a fixed message (same rule as SPEC-002).

### 3.2 Response (200)

```json
{
  "contract": "solo-empire.ai-gateway.v1",
  "run_id": "…", "route": "line-bot.daily-question", "model": "…", "provider": "openai",
  "text": "ทองคำแท่ง 96.5% ขายออก 60,300 บาท …",
  "citations": [{ "title": "สมาคมค้าทองคำ", "url": "https://…" }],
  "searches": 2,
  "usage": { "input_tokens": 0, "output_tokens": 0, "total_tokens": 0, "estimated_cost_usd": 0 },
  "language": "th"
}
```

- `citations`: from `url_citation` annotations, de-duplicated by URL, at most 20, only `http(s)` URLs of at most
  2,048 chars, titles cut to 300 chars. Anything else is dropped, never echoed raw.
- `text` is bounded by the token budget like `/generate`.

### 3.3 Errors

Same codes and fixed messages as `/generate`: 400 invalid, 401/403 auth, 429 rate limit, 503 budget/not configured,
502 provider error. A new 400 `privacy_class must be public or internal for /api/ai/answer`.

## 4. Behaviour

1. Auth → scope → rate-limit admission (shared with `/generate`).
2. Validate body (§3.1). Reject `private`/`restricted`.
3. Reserve budget: worst-case tokens (as `/generate`) **plus** `max_searches × AI_ANSWER_SEARCH_USD_PER_CALL`.
   Missing or invalid `AI_ANSWER_SEARCH_USD_PER_CALL` → the endpoint answers 503 `not_configured` (fail closed).
4. Call `POST {base}/responses` with `store: false`, `tools: [web_search …]`, `max_tool_calls`, the model for the
   profile and `max_output_tokens` from the budget.
5. Settle: actual tokens × rates + counted `web_search_call` items × search price.
6. Telemetry: the existing event plus `web_search_calls` (integer). No query text, no URLs, no answer text.
7. `/api/ai/status` adds `answer: {enabled, max_searches, search_usd_per_call}`.

Config (Railway variables): `AI_ANSWER_ENABLED` (default off), `AI_ANSWER_SEARCH_USD_PER_CALL`,
`AI_ANSWER_MAX_SEARCHES`. Off = 404, as if the route did not exist.

## 5. Acceptance criteria (each becomes a test first)

| AC | Given / when / then |
|---|---|
| AC-01 | `AI_ANSWER_ENABLED` unset → `POST /api/ai/answer` 404; `/generate` unchanged |
| AC-02 | Token without the answer scope → 403; with it → provider called once with `store: false` and `web_search` |
| AC-03 | `privacy_class` `private` or `restricted` → 400 before any provider call |
| AC-04 | Missing search price → 503 `not_configured`, no provider call |
| AC-05 | Reservation includes `max_searches × price`; budget that cannot cover it → 503 `budget_exceeded`, no call |
| AC-06 | Settlement uses the counted `web_search_call` items, not `max_searches` |
| AC-07 | Citations de-duplicated, ≤ 20, non-http(s) and over-long URLs dropped, titles cut to 300 chars |
| AC-08 | Telemetry row has `web_search_calls` and no prompt, answer, query or URL text (privacy test like `ai_gateway_privacy.test.ts`) |
| AC-09 | `user_location` TH and the Thai system message are always sent; caller cannot override location |
| AC-10 | Unknown body fields, bad `allowed_domains` (scheme, path, > 20) and `max_searches` above the cap → 400 |
| AC-11 | Provider 5xx/timeout → fallback model if configured and Responses-capable, else 502; reservation released |
| AC-13 | `only_model` set → a failed primary is not sent to the fallback model; another profile model → 409 with no reservation and no provider call; not a model name → 400 |
| AC-12 | `/api/ai/status` shows the `answer` block; the MCP status tool passes it through (read-only) |

## 6. Rollout

1. Tests + code on `feat/rich-answer`; `npm test`, `npm run build`, typecheck.
2. Local live smoke with the Infisical `/openai` key against a local service.
3. Owner sets Railway variables (`AI_ANSWER_*`) and adds the scope to the tokens that need it.
4. Merge to `main` (deploys after CI), check `/healthz` and one live answer.
5. Update the solo-empire registry entry and the runbook; remove the standalone prototype (§7 Q4).

## 7. Owner decisions (2026-12-09)

| Q | Question | Decision |
|---|---|---|
| Q1 | New scope `ai:search`, or reuse `ai:generate`? | New scope `ai:search` |
| Q2 | A spending `answer` tool in an MCP server? | A separate MCP server `mcp/ai-answer-mcp.ts` (tool `ai_answer.ask`, caller's own token); `ai-gateway-mcp` stays read-only |
| Q3 | Search price and cap | OpenAI price $10.00 per 1k calls, so `AI_ANSWER_SEARCH_USD_PER_CALL=0.01`; search content tokens are billed at model rates (reserved as `AI_ANSWER_SEARCH_INPUT_TOKENS_PER_CALL`, default 8000). `max_searches` default 3, maximum 5 |
| Q4 | The prototype repo `private/book-ai/chatgpt-gateway` | Delete it after SPEC-006 ships (ask the owner before deleting) |
