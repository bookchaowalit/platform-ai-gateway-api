/**
 * Standalone hosted Central AI Gateway.
 *
 * Exposes only:
 *   GET  /healthz          no auth, no configuration detail
 *   GET  /api/ai/status    scope api:read (includes content-free fallback_activity counters)
 *   POST /api/ai/fallback-probe  scope ai:probe, scoped static token only (not available under the
 *        workspace-jwt auth profile): one fixed short request straight to the configured fallback
 *        (budgeted and recorded); answers a content-free summary
 *   POST /api/ai/generate  scope ai:generate
 *   GET  /api/ai/capabilities       scope api:read (SPEC-007: what each AI task can run on)
 *   POST /api/ai/capabilities/plan  scope api:read (picks an option; runs and spends nothing)
 *   POST /api/media/route  scope ai:generate (metadata-only transcription routing)
 *   /api/ai/media/*, /internal/media/*  SPEC-003 image/video generation (api/media/http.ts)
 *
 * It reuses the shared gateway modules (contract solo-empire.ai-gateway.v1,
 * Thai-first policy, budget guard, rate limiter) but none of the local
 * infra/api routes. Scoped hashed tokens are the default; an explicitly
 * configured workspace-jwt profile supports staged shared admission, and the
 * identity profile accepts platform-identity tokens (audience ai-api, JWKS)
 * next to the scoped hashed tokens. The
 * legacy full-access API_TOKEN and ALLOW_UNAUTH_DEV are refused
 * at startup. CORS is intentionally not served: callers are server-side.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { AI_GATEWAY_CONTRACT, AiGatewayError, generateAi, getAiGatewayStatus, readSubjectModels, subjectModelsConfigError, fallbackProviderConfigError, type AiTelemetryEvent } from '../ai_gateway.js';
import { AiBudgetError, checkMediaBudget, createAiBudgetGuard, createAiDurableBudgetGuard, getAiBudgetStatus, subjectBudgetConfigError } from '../ai_budget.js';
import { aiRateLimitHeaders, createAiRateLimiter, type AiRateLimiter } from '../ai_rate_limit.js';
import { createScopedTokenAuthenticator, type AuthResult } from '../auth.js';
import { decideMediaRoute, MediaRouteError, parseMediaRouteInput } from '../media_router.js';
import { readAnswerConfig } from '../ai_answer.js';
import {
  CapabilityError, capabilitySnapshot, DEFAULT_CAPABILITY_REGISTRY, parseCapabilityPlan, planCapability, validateCapabilityRegistry, type GatewayFacts,
} from '../ai_capabilities.js';
import { captureError } from './sentry.js';
import { fallbackActivity, type TelemetryStore } from './store.js';
import { createWorkspaceJwtAuthenticator, type WorkspaceAuthResult } from '../workspace_auth.js';
import { createIdentityAuthenticator } from '../identity_auth.js';
import type { JWTVerifyGetKey } from 'jose';
import { createSharedAdmission, SharedAdmissionError } from '../ai_shared_admission.js';
import { createMediaHttp } from '../media/http.js';
import type { MediaGenerationRegistry } from '../media/registry.js';

const AI_GATEWAY_SERVICE_CONTRACT = 'solo-empire.ai-gateway-service.v1' as const;
export const AI_GATEWAY_SERVICE_VERSION = '0.1.0';

// Defaults for a chat widget behind an app that already enforces per-user
// quotas. All are overridable by environment variables of the same name.
const SERVICE_ENV_DEFAULTS: Readonly<Record<string, string>> = {
  AI_GATEWAY_MAX_REQUESTS_PER_MINUTE: '120',
  AI_GATEWAY_MAX_CONCURRENT_REQUESTS: '8',
  AI_GATEWAY_TIMEOUT_MS: '30000',
  AI_GATEWAY_ERROR_COST_POLICY: 'bounded',
  // The hosted gateway owns no GPU sessions; point the shared ledger reader at
  // a path that does not exist so it contributes zero.
  LLM_LAB_LEDGER_PATH: '/nonexistent/ai-gateway/gpu-ledger.jsonl',
};

const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const SAFE_ID = /^[A-Za-z0-9_.:/-]{1,64}$/;

/**
 * The one request POST /api/ai/fallback-probe sends: short, internal, never caller-supplied. It uses
 * the first profile that has a fallback model and stays inside the configured token limits, so a
 * deployment limit is never reported as a fallback outage.
 */
function fallbackProbeRequest(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const status = getAiGatewayStatus(env);
  const profile = (['fast', 'balanced', 'quality'] as const).find((p) => status.fallback_models[p]) ?? 'fast';
  const tokenBudget = Math.min(2000, status.limits.max_token_budget);
  return {
    route: 'fallback-probe',
    prompt_version: 'gateway-v1',
    profile,
    privacy_class: 'internal',
    token_budget: tokenBudget,
    max_output_tokens: Math.max(1, Math.min(300, status.limits.max_output_tokens, Math.floor(tokenBudget / 4))),
    messages: [{ role: 'user', content: 'ตอบสั้น ๆ หนึ่งประโยค: ระบบสำรองพร้อมไหม' }],
  };
}

export type ServiceLogLine = Record<string, string | number | boolean | null>;

interface AiGatewayServiceOptions {
  env: NodeJS.ProcessEnv;
  store: TelemetryStore;
  log?: (line: ServiceLogLine) => void;
  /** Tests only: a local JWKS for the identity profile instead of the issuer's. */
  identityKeys?: JWTVerifyGetKey;
  /** Tests only: a media registry instead of platform/media-generation-routing.json. */
  mediaRegistry?: MediaGenerationRegistry;
  /** Media housekeeping interval (default 10 s; 0 disables, for tests). */
  mediaHousekeepingMs?: number;
}

interface AiGatewayService {
  server: Server;
  env: NodeJS.ProcessEnv;
  rateLimiter: AiRateLimiter;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code: string) {
    super(message);
  }
}

function truthy(raw: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((raw || '').trim().toLowerCase());
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function serviceEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  for (const [name, value] of Object.entries(SERVICE_ENV_DEFAULTS)) {
    if (!env[name] || env[name]!.trim() === '') env[name] = value;
  }
  return env;
}

/** Returns configuration problems by variable name only; never values. */
/** Private routes are keyed by scoped static-token subjects only (SPEC-002 AC-07). */
function privateRouteSubject(result: WorkspaceAuthResult): string | undefined {
  return result.method === 'scoped' && !result.workspace && result.subject ? result.subject : undefined;
}

export function serviceConfigurationProblems(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  if ((env.AI_GATEWAY_SUBJECT_BUDGETS_JSON || '').trim()) {
    // Under the default "unknown" policy one provider error row has a NULL cost, which would lock
    // that subject out for the rest of the month (SPEC-002 AC-08).
    if ((env.AI_GATEWAY_ERROR_COST_POLICY || 'unknown').trim() !== 'bounded') {
      problems.push('AI_GATEWAY_SUBJECT_BUDGETS_JSON requires AI_GATEWAY_ERROR_COST_POLICY=bounded');
    }
    const budgetError = subjectBudgetConfigError(env);
    if (budgetError) problems.push(budgetError);
  }
  const subjectModelsError = subjectModelsConfigError(env);
  if (subjectModelsError) problems.push(subjectModelsError);
  const fallbackProviderError = fallbackProviderConfigError(env);
  if (fallbackProviderError) problems.push(fallbackProviderError);
  if ((env.API_TOKEN || '').trim()) {
    problems.push('API_TOKEN (legacy full-access token) must not be set for the hosted AI gateway');
  }
  if (truthy(env.ALLOW_UNAUTH_DEV)) {
    problems.push('ALLOW_UNAUTH_DEV must not be enabled for the hosted AI gateway');
  }
  const profile = env.AI_GATEWAY_AUTH_PROFILE || 'scoped';
  if (!['scoped', 'workspace-jwt', 'identity'].includes(profile)) problems.push('AI_GATEWAY_AUTH_PROFILE is invalid');
  const mode = env.AI_GATEWAY_ADMISSION_MODE || 'legacy';
  if (!['legacy', 'shared'].includes(mode)) problems.push('AI_GATEWAY_ADMISSION_MODE is invalid');
  if (mode === 'shared') {
    if (profile !== 'workspace-jwt') problems.push('shared admission requires AI_GATEWAY_AUTH_PROFILE=workspace-jwt');
    try { createSharedAdmission(env); } catch { problems.push('Shared admission configuration is invalid'); }
  }
  if (profile === 'identity') {
    const identity = createIdentityAuthenticator(env, { keys: async () => { throw new Error('unused'); } });
    if (identity.configurationError) problems.push(identity.configurationError);
    return problems; // static tokens are optional here: identity tokens alone are enough
  }
  if (profile === 'workspace-jwt') {
    const jwt = createWorkspaceJwtAuthenticator(env);
    if (jwt.configurationError) problems.push(jwt.configurationError);
    return problems;
  }
  const auth = createScopedTokenAuthenticator(env.API_TOKENS_JSON);
  if (auth.configurationError) problems.push(`API_TOKENS_JSON is invalid: ${auth.configurationError}`);
  else if (auth.tokenCount === 0) problems.push('API_TOKENS_JSON must contain at least one scoped token hash');
  return problems;
}

function baseHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, baseHeaders(extraHeaders));
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, status: number, message: string, code: string, extraHeaders: Record<string, string> = {}): void {
  sendJson(res, status, { contract: AI_GATEWAY_CONTRACT, error: message, code }, extraHeaders);
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (contentType && !contentType.startsWith('application/json')) {
      reject(new HttpError(415, 'Content-Type must be application/json', 'unsupported_media_type'));
      return;
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new HttpError(413, `Request body too large (max ${maxBytes} bytes)`, 'body_too_large'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(new HttpError(413, `Request body too large (max ${maxBytes} bytes)`, 'body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new HttpError(400, 'Request body must be valid JSON', 'invalid_json'));
      }
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new HttpError(400, 'Request body could not be read', 'invalid_body'));
    });
  });
}

function authFailure(res: ServerResponse, auth: AuthResult): void {
  const status = auth.status || 401;
  sendError(
    res,
    status,
    status === 403 ? 'Forbidden' : 'Unauthorized',
    status === 403 ? 'insufficient_scope' : 'unauthorized',
    status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {},
  );
}

function errorCode(error: AiGatewayError): string {
  const errorClass = error.telemetry?.metadata?.error_class;
  if (error.telemetry?.status === 'budget_exceeded') return 'monthly_budget_exceeded';
  // Error classes are fixed identifiers such as timeout, rate_limited,
  // provider_auth, invalid_json or not_configured; never provider text.
  // Provider-side classes get a provider_ prefix so they never collide with
  // the gateway's own limiter codes (rate_limited, concurrency_limited).
  if (typeof errorClass === 'string' && errorClass !== 'provider_error') {
    if (errorClass === 'not_configured' || errorClass.startsWith('provider_')) return errorClass;
    return `provider_${errorClass}`;
  }
  if (error.status === 400) return 'invalid_request';
  if (error.status === 403) return 'privacy_class_denied';
  if (error.status === 409) return 'model_not_available';
  return 'gateway_error';
}

export function createAiGatewayService(options: AiGatewayServiceOptions): AiGatewayService {
  const env = serviceEnv(options.env);
  const problems = serviceConfigurationProblems(env);
  if (problems.length) throw new Error(`AI gateway service configuration is invalid: ${problems.join('; ')}`);

  const { store } = options;
  const auth = env.AI_GATEWAY_AUTH_PROFILE === 'workspace-jwt' ? createWorkspaceJwtAuthenticator(env)
    : env.AI_GATEWAY_AUTH_PROFILE === 'identity' ? createIdentityAuthenticator(env, { keys: options.identityKeys })
      : createScopedTokenAuthenticator(env.API_TOKENS_JSON);
  const shared = env.AI_GATEWAY_ADMISSION_MODE === 'shared' ? createSharedAdmission(env) : undefined;
  const rateLimiter = createAiRateLimiter(env);
  const maxBodyBytes = boundedInt(env.AI_GATEWAY_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES, 1_024, 4 * DEFAULT_MAX_BODY_BYTES);
  const requireBudget = !['0', 'false', 'no', 'off'].includes((env.AI_GATEWAY_REQUIRE_BUDGET || 'true').trim().toLowerCase());
  const log = options.log ?? ((line: ServiceLogLine) => process.stdout.write(`${JSON.stringify(line)}\n`));

  const logRun = (fields: ServiceLogLine, telemetry?: AiTelemetryEvent): void => {
    const metadata = telemetry?.metadata || {};
    log({
      ts: new Date().toISOString(),
      event: 'ai_gateway.run',
      run_id: telemetry?.run_id ?? null,
      route: telemetry && SAFE_ID.test(telemetry.route) ? telemetry.route : null,
      prompt_version: telemetry && telemetry.prompt_version && SAFE_ID.test(telemetry.prompt_version) ? telemetry.prompt_version : null,
      profile: typeof metadata.profile === 'string' ? metadata.profile : null,
      provider: telemetry?.provider ?? null,
      model: telemetry?.model ?? null,
      telemetry_status: telemetry?.status ?? null,
      error_class: typeof metadata.error_class === 'string' ? metadata.error_class : null,
      fallback_used: metadata.fallback_used === true,
      primary_error_class: typeof metadata.primary_error_class === 'string' ? metadata.primary_error_class : null,
      input_tokens: telemetry?.input_tokens ?? null,
      output_tokens: telemetry?.output_tokens ?? null,
      total_tokens: telemetry?.total_tokens ?? null,
      estimated_cost_usd: telemetry?.estimated_cost_usd ?? null,
      latency_ms: telemetry?.latency_ms ?? null,
      ...fields,
    });
  };

  const workerAuth = createScopedTokenAuthenticator(env.API_TOKENS_JSON);
  const media = createMediaHttp({
    env,
    db: store.db,
    record: (event) => store.record(event),
    registry: options.mediaRegistry,
    authenticate: async (req, scope) => auth.authenticate(req, scope),
    // Worker routes take the scoped static tokens whatever the public auth profile is.
    authenticateWorker: async (req, scope) => workerAuth.authenticate(req, scope),
    readJson: readJsonBody,
    sendJson,
    authFailure,
    maxBodyBytes,
    log,
    // Media spends the same workspace quota as text (shared admission mode only).
    admissionFor: shared ? (authorization) => shared.forCaller(authorization) : undefined,
  });
  const stopMediaHousekeeping = media.startHousekeeping(options.mediaHousekeepingMs ?? 10_000);

  const withSubject = (event: AiTelemetryEvent, subject: string, workspace?: string): AiTelemetryEvent => ({
    ...event,
    metadata: { ...event.metadata, subject, ...(workspace ? { workspace_id: workspace } : {}), service: AI_GATEWAY_SERVICE_CONTRACT },
  });

  async function handleGenerate(req: IncomingMessage, res: ServerResponse, probe = false, mode: 'generate' | 'answer' = 'generate'): Promise<void> {
    const started = performance.now();
    const elapsed = () => Number((performance.now() - started).toFixed(3));
    // SPEC-006 Q1: a web search costs extra per call, so the answer route has its own scope.
    const result: WorkspaceAuthResult = await auth.authenticate(req, probe ? 'ai:probe' : mode === 'answer' ? 'ai:search' : 'ai:generate');
    const allowedMethods = probe ? ['scoped'] : ['scoped', 'workspace-jwt', 'identity-jwt'];
    if (!result.authorized || !allowedMethods.includes(result.method) || !result.subject) {
      logRun({ subject: result.subject, http_status: result.status || 401, code: 'unauthorized', request_ms: elapsed() });
      return authFailure(res, result.authorized ? { ...result, authorized: false, status: 401 } : result);
    }
    const subject = result.subject;
    if (result.workspace && (['x-workspace-id', 'x-workspace', 'x-workspace-authorization', 'x-tenant-id'].some(header => req.headers[header] !== undefined))) {
      return sendError(res, 400, 'Workspace authority must come from the verified JWT', 'workspace_override_denied');
    }

    let body: unknown = probe ? fallbackProbeRequest(env) : undefined;
    if (!probe) try {
      body = await readJsonBody(req, maxBodyBytes);
    } catch (error) {
      const httpError = error instanceof HttpError ? error : new HttpError(400, 'Request body could not be read', 'invalid_body');
      logRun({ subject, http_status: httpError.status, code: httpError.code, request_ms: elapsed() });
      return sendError(res, httpError.status, httpError.message, httpError.code, httpError.status === 413 || httpError.status === 415 ? { Connection: 'close' } : {});
    }

    if (result.workspace && body && typeof body === 'object' && ['ws', 'workspace', 'workspace_id', 'tenant_id'].some(field => Object.hasOwn(body, field))) {
      return sendError(res, 400, 'Workspace authority must come from the verified JWT', 'workspace_override_denied');
    }
    const permit = rateLimiter.acquire(result.workspace ? `${result.workspace}:${subject}` : subject);
    if (!permit.allowed) {
      const status = permit.reason === 'configuration_error' ? 503 : 429;
      logRun({ subject, http_status: status, code: permit.reason, request_ms: elapsed() });
      return sendJson(
        res,
        status,
        {
          contract: AI_GATEWAY_CONTRACT,
          error: status === 429 ? 'Too Many Requests' : 'AI gateway rate limiter is unavailable',
          code: permit.reason,
          retry_after_seconds: permit.retryAfterSeconds,
        },
        aiRateLimitHeaders(permit),
      );
    }

    try {
      if (shared) {
        try { await shared.acquireRate(result.authorization!); } catch (error) {
          const admission = error instanceof SharedAdmissionError ? error : new SharedAdmissionError(503, 'shared_admission_unavailable');
          return sendError(res, admission.status, admission.message, admission.code);
        }
      }
      // A probe spends real money on purpose, so it always needs a readable, configured budget.
      let budgetDecision: string;
      try {
        budgetDecision = getAiBudgetStatus(store.db, env).decision;
      } catch (error) {
        captureError(error);
        logRun({ subject, http_status: 503, code: 'budget_unavailable', request_ms: elapsed() });
        return sendError(res, 503, 'AI monthly budget guard is unavailable', 'budget_unavailable');
      }
      if ((requireBudget || probe) && budgetDecision === 'unconfigured') {
        logRun({ subject, http_status: 503, code: 'budget_not_configured', request_ms: elapsed() });
        return sendError(res, 503, 'AI monthly budget is not configured', 'budget_not_configured');
      }
      let budgetGuard;
      let durableBudgetGuard;
      try {
        const caller = { subject, workspace: result.workspace };
        if (shared) budgetGuard = createAiBudgetGuard(store.db, env, caller);
        else durableBudgetGuard = createAiDurableBudgetGuard(store.db, env, caller);
      } catch (error) {
        if (error instanceof AiBudgetError) {
          captureError(error);
          logRun({ subject, http_status: 503, code: 'budget_unavailable', request_ms: elapsed() });
          return sendError(res, 503, 'AI monthly budget guard is unavailable', 'budget_unavailable');
        }
        throw error;
      }
      try {
        const generated = await generateAi(body, env, {
          privateRouteSubject: privateRouteSubject(result),
          // A probe tests the gateway's own fallback, never a subject's dedicated model (SPEC-004 has no fallback).
          modelSubject: probe ? undefined : privateRouteSubject(result),
          budgetGuard,
          durableBudgetGuard,
          attemptAdmission: shared?.forCaller(result.authorization!),
          recordTelemetry: (event, reservationId) => store.record(withSubject(event, subject, result.workspace), reservationId),
          fallbackProbe: probe,
          mode,
        });
        logRun({ subject, http_status: 200, code: 'ok', request_ms: elapsed() }, generated.telemetry);
        if (probe) {
          const r = generated.response;
          return sendJson(res, 200, {
            contract: AI_GATEWAY_CONTRACT,
            ok: r.fallback_used && typeof r.content === 'string' && r.content.trim() !== '',
            provider: r.provider,
            model: r.model,
            fallback_used: r.fallback_used,
            answered: typeof r.content === 'string' && r.content.trim() !== '',
            finish_reason: ['stop', 'length'].includes(String(r.finish_reason)) ? r.finish_reason : 'other',
            total_tokens: r.usage.total_tokens,
            estimated_cost_usd: r.estimated_cost_usd,
            latency_ms: r.latency_ms,
          });
        }
        return sendJson(res, 200, generated.response, aiRateLimitHeaders(permit));
      } catch (error) {
        if (error instanceof SharedAdmissionError) {
          logRun({ subject, http_status: error.status, code: error.code, request_ms: elapsed() });
          return sendError(res, error.status, error.message, error.code);
        }
        if (error instanceof AiGatewayError) {
          // Budget denials and configuration failures happen before the
          // provider call and are not persisted by generateAi itself.
          if (error.telemetry && (error.telemetry.estimated_cost_usd === 0 || error.telemetry.provider === null)) {
            store.record(withSubject(error.telemetry, subject, result.workspace));
          }
          const code = errorCode(error);
          if (error.status >= 500) captureError(error); // provider or configuration failure, not a client error
          logRun({ subject, http_status: error.status, code, request_ms: elapsed() }, error.telemetry);
          return sendError(res, error.status, error.message, code);
        }
        if (error instanceof AiBudgetError) {
          captureError(error);
          logRun({ subject, http_status: 503, code: 'budget_unavailable', request_ms: elapsed() });
          return sendError(res, 503, 'AI monthly budget guard is unavailable', 'budget_unavailable');
        }
        throw error;
      }
    } finally {
      permit.release();
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method || 'GET';
    let path: string;
    try {
      path = new URL(req.url || '/', 'http://gateway.invalid').pathname;
    } catch {
      return sendError(res, 400, 'Invalid request URL', 'invalid_url');
    }

    if (path === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed', { Allow: 'GET, HEAD' });
      const ok = store.ping();
      return sendJson(res, ok ? 200 : 503, { status: ok ? 'ok' : 'unavailable' });
    }

    if (path === '/readyz') {
      if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed', { Allow: 'GET, HEAD' });
      const ok = store.ping() && (!shared || await shared.ready());
      return sendJson(res, ok ? 200 : 503, { status: ok ? 'ready' : 'unavailable', admission_mode: shared ? 'shared-staged' : 'legacy' });
    }

    if (path === '/api/ai/status') {
      if (method !== 'GET') return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed', { Allow: 'GET' });
      const result: WorkspaceAuthResult = await auth.authenticate(req, 'api:read');
      if (!result.authorized || !['scoped', 'workspace-jwt', 'identity-jwt'].includes(result.method)) return authFailure(res, result.authorized ? { ...result, authorized: false, status: 401 } : result);
      return sendJson(res, 200, {
        ...getAiGatewayStatus(env, privateRouteSubject(result)),
        budget: getAiBudgetStatus(store.db, env),
        fallback_activity: fallbackActivity(store.db),
        rate_limit: rateLimiter.status(),
        media: media.status(result),
        service: {
          contract: AI_GATEWAY_SERVICE_CONTRACT,
          version: AI_GATEWAY_SERVICE_VERSION,
          require_budget: requireBudget,
          max_body_bytes: maxBodyBytes,
          auth_profile: env.AI_GATEWAY_AUTH_PROFILE || 'scoped',
          admission_mode: shared ? 'shared-staged' : 'legacy',
          shared_admission_ready: shared ? await shared.ready() : null,
          telemetry_store: store.ping() ? 'available' : 'unavailable',
        },
      });
    }

    if (path === '/api/ai/capabilities' || path === '/api/ai/capabilities/plan') {
      const allow = path.endsWith('/plan') ? 'POST' : 'GET';
      if (method !== allow) return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed', { Allow: allow });
      return handleCapabilities(req, res, allow === 'POST');
    }

    if (path === '/api/ai/fallback-probe') {
      if (method !== 'POST') return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed', { Allow: 'POST' });
      return handleGenerate(req, res, true);
    }

    if (path === '/api/ai/generate') {
      if (method !== 'POST') return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed', { Allow: 'POST' });
      return handleGenerate(req, res);
    }

    // SPEC-006 AC-01: switched off, the route does not exist.
    if (path === '/api/ai/answer' && readAnswerConfig(env).enabled) {
      if (method !== 'POST') return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed', { Allow: 'POST' });
      return handleGenerate(req, res, false, 'answer');
    }

    if (await media.handle(req, res, path, method)) return;

    if (path === '/api/media/route') {
      if (method !== 'POST') return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed', { Allow: 'POST' });
      return handleMediaRoute(req, res);
    }

    return sendError(res, 404, 'Not Found', 'not_found');
  }

  /** SPEC-004: the rates of the models this caller has of its own, by profile. */
  function ownRates(subject: string | undefined): GatewayFacts['text']['own_rates'] {
    const own = subject ? readSubjectModels(env).get(subject) : undefined;
    return Object.fromEntries(Object.entries(own ?? {}).map(([profile, m]) => [profile, { input: m.inputRatePer1k, output: m.outputRatePer1k }]));
  }

  /** Dollars left this month for a paid text route; 0 when the budget is unset, unreadable or used up. */
  function gatewayBudgetUsd(): number {
    try {
      const budget = getAiBudgetStatus(store.db, env);
      return budget.decision === 'allow' && typeof budget.remaining_usd === 'number' ? Math.max(0, budget.remaining_usd) : 0;
    } catch (error) {
      captureError(error);
      return 0;
    }
  }

  async function handleCapabilities(req: IncomingMessage, res: ServerResponse, plan: boolean): Promise<void> {
    const result: WorkspaceAuthResult = await auth.authenticate(req, 'api:read');
    if (!result.authorized || !['scoped', 'workspace-jwt', 'identity-jwt'].includes(result.method) || !result.subject) {
      return authFailure(res, result.authorized ? { ...result, authorized: false, status: 401 } : result);
    }
    if (validateCapabilityRegistry(DEFAULT_CAPABILITY_REGISTRY).length) return sendError(res, 503, 'Capability registry is invalid', 'registry_invalid');
    const text = getAiGatewayStatus(env, privateRouteSubject(result));
    const facts: GatewayFacts = {
      env,
      text: {
        configured: text.configured,
        provider: text.provider ?? 'unset',
        models: text.models,
        default_token_budget: text.limits.default_token_budget,
        max_output_tokens: text.limits.max_output_tokens,
        own_rates: ownRates(privateRouteSubject(result)),
        fallback_models: text.fallback_models,
      },
      media: media.facts(result),
    };
    if (!plan) return sendJson(res, 200, capabilitySnapshot(facts));
    let body: unknown;
    try {
      body = await readJsonBody(req, maxBodyBytes);
    } catch (error) {
      const httpError = error instanceof HttpError ? error : new HttpError(400, 'Request body could not be read', 'invalid_body');
      return sendError(res, httpError.status, httpError.message, httpError.code, httpError.status === 413 || httpError.status === 415 ? { Connection: 'close' } : {});
    }
    try {
      const input = parseCapabilityPlan(body);
      const decision = planCapability(input, facts, {
        scopes: result.scopes ?? [],
        // Every route needs the overall budget; media has its own cap on top.
        affords: (kind, usd) => gatewayBudgetUsd() > 0 && usd <= gatewayBudgetUsd() && (kind === 'text'
          || checkMediaBudget(store.db, env, { subject: String(result.subject), workspace: result.workspace }, usd).ok),
      });
      const selected = decision.selected as { option: string; estimated_usd: number } | null;
      log({
        ts: new Date().toISOString(),
        event: 'capability.planned',
        subject: result.subject,
        task: input.task,
        policy: input.policy,
        option: selected?.option ?? null,
        estimated_usd: selected?.estimated_usd ?? null,
      });
      return sendJson(res, 200, decision);
    } catch (error) {
      if (error instanceof CapabilityError) return sendError(res, 400, error.message, error.code);
      throw error;
    }
  }

  async function handleMediaRoute(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const result: WorkspaceAuthResult = await auth.authenticate(req, 'ai:generate');
    if (!result.authorized || !['scoped', 'workspace-jwt', 'identity-jwt'].includes(result.method) || !result.subject) {
      return authFailure(res, result.authorized ? { ...result, authorized: false, status: 401 } : result);
    }
    let body: unknown;
    try {
      body = await readJsonBody(req, maxBodyBytes);
    } catch (error) {
      const httpError = error instanceof HttpError ? error : new HttpError(400, 'Request body could not be read', 'invalid_body');
      return sendError(res, httpError.status, httpError.message, httpError.code, httpError.status === 413 || httpError.status === 415 ? { Connection: 'close' } : {});
    }
    try {
      const decision = decideMediaRoute(parseMediaRouteInput(body), { env });
      log({
        ts: new Date().toISOString(),
        event: 'media_route.decided',
        subject: result.subject,
        status: decision.status,
        content_kind: decision.content_kind.value,
        language: decision.language.value,
        provider: decision.stt?.provider_id ?? null,
        needs_review: decision.needs_review,
      });
      return sendJson(res, 200, decision);
    } catch (error) {
      if (error instanceof MediaRouteError) return sendError(res, 400, error.message, error.code);
      throw error;
    }
  }

  const server = createServer((req, res) => {
    // A 413 response closes the connection so an oversized upload stops.
    res.on('finish', () => {
      if (res.getHeader('Connection') === 'close') req.destroy();
    });
    handle(req, res).catch((error: unknown) => {
      captureError(error);
      log({
        ts: new Date().toISOString(),
        event: 'ai_gateway.unhandled_error',
        error_name: error instanceof Error ? error.name : 'unknown',
      });
      sendError(res, 500, 'Internal Server Error', 'internal_error');
    });
  });
  const timeoutMs = boundedInt(env.AI_GATEWAY_TIMEOUT_MS, 30_000, 1_000, 120_000);
  // Primary + one fallback attempt, plus slack for body upload.
  server.requestTimeout = timeoutMs * 2 + 15_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;
  server.on('close', stopMediaHousekeeping);

  return { server, env, rateLimiter };
}
