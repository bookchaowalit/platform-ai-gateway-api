import { randomUUID } from 'crypto';
import capabilityRegistry from '../platform/ai-capability-registry.json' with { type: 'json' };
import { AiBudgetError, type AiBudgetGuard, type AiDurableBudgetGuard } from './ai_budget.js';
import type { AiAttemptAdmission, AiAttemptReservation } from './ai_shared_admission.js';
import { InvalidAiRequest, messageText, parseJsonSchemaFormat, parseMessages, parseProviderToolCalls, parseTools, type GatewayToolCall } from './ai_tools.js';
import {
  answerStatus,
  parseAnswerBody,
  parseResponsesPayload,
  readAnswerConfig,
  responsesBody,
  type AnswerCitation,
  type AnswerConfig,
  type AnswerSearch,
  type ParsedAnswer,
} from './ai_answer.js';
import { readBoundedResponseJson, ResponseBodyTooLarge } from './response_json.js';

export const AI_GATEWAY_CONTRACT = 'solo-empire.ai-gateway.v1';
const AI_TELEMETRY_CONTRACT = 'solo-empire.ai-telemetry.v1';
const AI_RESPONSE_LANGUAGE = 'th' as const;
const AI_RESPONSE_LANGUAGE_POLICY_VERSION = 'solo-empire.ai-response-language.th-v1';
const AI_RESPONSE_LANGUAGE_SYSTEM_MESSAGE = [
  'ภาษาหลักของคำตอบ: ภาษาไทย',
  'ตอบผู้ใช้เป็นภาษาไทยสำหรับคำอธิบาย สรุป สถานะ คำถาม แผนงาน คำเตือน และ handoff',
  'คง code, commands, file paths, identifiers, logs, protocol fields และข้อความที่อ้างคำพูดไว้ตามต้นฉบับเมื่อการแปลทำให้ความถูกต้องลดลง',
  'ใช้ภาษาอื่นเฉพาะเมื่อผู้ใช้ขอภาษาอื่นอย่างชัดเจนสำหรับคำตอบหรือ artifact นั้น',
].join('\n');

type AiProfile = 'fast' | 'balanced' | 'quality';
type AiPrivacyClass = 'public' | 'internal' | 'private' | 'restricted';
type AiMessageRole = 'system' | 'user' | 'assistant';
type AiResponseFormat = 'text' | 'json_object' | 'json_schema';
type AiTokenParam = 'max_tokens' | 'max_completion_tokens';
type AiErrorCostPolicy = 'unknown' | 'bounded';

interface AiMessage {
  role: AiMessageRole;
  content: string;
}

interface AiContentPart {
  type: 'text' | 'image';
  text?: string;
  data_url?: string;
}

interface AiGenerateRequest {
  route: string;
  /** Optional per-request reasoning effort; overrides AI_GATEWAY_REASONING_EFFORT for this call only. */
  reasoning_effort?: string;
  prompt_version: string;
  /** Plain text messages, or SPEC-002 shapes: user content parts, assistant tool_calls, tool messages. */
  messages: Array<AiMessage | Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  tool_choice?: string | Record<string, unknown>;
  parallel_tool_calls?: boolean;
  profile?: AiProfile;
  privacy_class?: AiPrivacyClass;
  /** Answer with exactly this model or refuse with 409 before any provider call; the fallback model is never used. */
  only_model?: string;
  token_budget?: number;
  max_output_tokens?: number;
  temperature?: number;
  response_format?: { type: AiResponseFormat; json_schema?: Record<string, unknown> };
}

interface AiUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  source: 'provider' | 'estimated' | 'unavailable';
}

export interface AiTelemetryEvent {
  run_id: string;
  route: string;
  prompt_version: string;
  provider: string | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  token_budget: number;
  latency_ms: number;
  estimated_cost_usd: number | null;
  cache_hit: boolean;
  status: 'success' | 'error' | 'budget_exceeded';
  metadata: Record<string, string | number | boolean | null>;
}

interface AiGenerateResponse {
  contract: typeof AI_GATEWAY_CONTRACT;
  run_id: string;
  status: 'success' | 'budget_exceeded';
  route: string;
  prompt_version: string;
  provider: string;
  model: string;
  fallback_used: boolean;
  /** Text answer; null when the model only returned tool calls. */
  content: string | null;
  /** Present only when the request had tools: the bounded calls for the caller to run. */
  tool_calls?: GatewayToolCall[];
  /** SPEC-006, /api/ai/answer only: bounded sources the answer cites. */
  citations?: AnswerCitation[];
  /** SPEC-006, /api/ai/answer only: billed web searches the provider ran. */
  searches?: number;
  output_trust: 'untrusted_model_output';
  finish_reason: string | null;
  usage: AiUsage;
  token_budget: number;
  latency_ms: number;
  estimated_cost_usd: number | null;
}

interface AiGatewayStatus {
  contract: typeof AI_GATEWAY_CONTRACT;
  response_language: typeof AI_RESPONSE_LANGUAGE;
  configured: boolean;
  provider: string | null;
  adapter: 'openai-compatible' | 'none';
  base_url_configured: boolean;
  api_key_configured: boolean;
  rate_cards_configured: boolean;
  models: Record<AiProfile, string | null>;
  fallback_models: Record<AiProfile, string | null>;
  /** SPEC-005: a second OpenAI-compatible provider for the fallback model. URL and key are never shown. */
  fallback_provider: {
    configured: boolean;
    name: string | null;
    base_url_configured: boolean;
    api_key_configured: boolean;
  };
  request_options: {
    token_param: AiTokenParam | null;
    send_temperature: boolean | null;
    reasoning_effort: string | null;
    request_reasoning_efforts: string[];
    error_cost_policy: AiErrorCostPolicy | null;
    response_formats: AiResponseFormat[];
  };
  capabilities: {
    tools: true;
    image_input: true;
    json_schema: true;
    /** SPEC-004: profiles whose model is overridden for the calling subject. */
    subject_models: number;
    /** Routes the calling subject may use with privacy_class private. */
    private_routes: number;
    private_routes_config: 'unset' | 'ok' | 'invalid';
  };
  limits: {
    max_context_chars: number;
    max_output_tokens: number;
    max_image_bytes: number;
    max_total_image_bytes: number;
    default_token_budget: number;
    max_token_budget: number;
    timeout_ms: number;
    reasoning_timeout_ms: number;
  };
  /** SPEC-006: POST /api/ai/answer (web search with citations). */
  answer: ReturnType<typeof answerStatus>;
  reason?: string;
}

export interface AiGenerateOptions {
  /**
   * Subject for the private-route allow-list: set by the service only for a scoped static token
   * (no workspace), so a JWT whose `sub` repeats an allow-listed name never inherits its routes.
   * Never read from the request body.
   */
  privateRouteSubject?: string;
  /** SPEC-004: scoped static-token subject for AI_GATEWAY_SUBJECT_MODELS_JSON; set by the service, never from the body. */
  modelSubject?: string;
  budgetGuard?: AiBudgetGuard;
  durableBudgetGuard?: AiDurableBudgetGuard;
  attemptAdmission?: AiAttemptAdmission;
  recordTelemetry?: (event: AiTelemetryEvent, reservationId?: string) => void;
  /**
   * Fallback probe: skip the primary provider and send the request straight to the configured
   * fallback model, with the same budget, admission and telemetry as a real fallback. Set only by
   * the service's authenticated probe route, never from the request body.
   */
  fallbackProbe?: boolean;
  /**
   * SPEC-006: 'answer' sends the request to the Responses API with web search (POST /api/ai/answer).
   * Set by the service from the route, never from the request body. Default 'generate'.
   */
  mode?: 'generate' | 'answer';
}

/** primary_error_class recorded on probe rows, so fallback counters can leave them out. */
const FALLBACK_PROBE_ERROR_CLASS = 'fallback_probe';

export class AiGatewayError extends Error {
  readonly status: number;
  readonly telemetry?: AiTelemetryEvent;

  constructor(status: number, message: string, telemetry?: AiTelemetryEvent) {
    super(message);
    this.name = 'AiGatewayError';
    this.status = status;
    this.telemetry = telemetry;
  }
}

interface GatewayConfig {
  provider: 'openai-compatible';
  providerName: string;
  baseUrl: URL;
  apiKey: string;
  models: Record<AiProfile, string>;
  maxContextChars: number;
  maxOutputTokens: number;
  maxImageBytes: number;
  maxTotalImageBytes: number;
  imageTokenEstimate: number;
  defaultTokenBudget: number;
  maxTokenBudget: number;
  timeoutMs: number;
  reasoningTimeoutMs: number;
  inputRatePer1k: number | null;
  outputRatePer1k: number | null;
  fallbackModels: Record<AiProfile, string | null>;
  subjectModels: SubjectModels;
  fallbackInputRatePer1k: number | null;
  fallbackOutputRatePer1k: number | null;
  /** SPEC-005: where the fallback model is called; the primary target when no second provider is set. */
  fallbackTarget: ProviderTarget;
  tokenParam: AiTokenParam;
  sendTemperature: boolean;
  reasoningEffort: string | null;
  errorCostPolicy: AiErrorCostPolicy;
}

interface ProviderTarget {
  name: string;
  baseUrl: URL;
  apiKey: string;
  tokenParam: AiTokenParam;
  sendTemperature: boolean;
  /** Default effort when the caller sends none; null = none. */
  reasoningEffort: string | null;
  /** SPEC-005 AC-05: never send reasoning_effort to this target, not even the caller's (fallback only). */
  omitReasoningEffort: boolean;
  /** True when this target is a different provider from the primary one. */
  secondProvider: boolean;
}

interface RequestOptions {
  tokenParam: AiTokenParam;
  sendTemperature: boolean;
  reasoningEffort: string | null;
  errorCostPolicy: AiErrorCostPolicy;
}

const REQUEST_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export const PROFILE_DEFAULT_OUTPUT: Readonly<Record<AiProfile, number>> = {
  fast: 512,
  balanced: 1024,
  quality: 2048,
};

const PRIVACY_CLASSES = new Set<AiPrivacyClass>(['public', 'internal', 'private', 'restricted']);
const PROFILES = new Set<AiProfile>(['fast', 'balanced', 'quality']);
const RESPONSE_FORMATS = new Set<AiResponseFormat>(['text', 'json_object', 'json_schema']);

function withDefaultResponseLanguage(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const systemIndex = messages.findIndex((message) => message.role === 'system');
  if (systemIndex >= 0) {
    return messages.map((message, index) => index === systemIndex
      ? { ...message, content: `${message.content}\n\n${AI_RESPONSE_LANGUAGE_SYSTEM_MESSAGE}` }
      : message);
  }
  return [{ role: 'system', content: AI_RESPONSE_LANGUAGE_SYSTEM_MESSAGE }, ...messages];
}

function boundedInt(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = value === undefined || value.trim() === '' ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function nonNegativeRate(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function safeName(value: string | undefined, fallback: string): string {
  const candidate = (value || fallback).trim();
  return /^[A-Za-z0-9_.:/-]{1,100}$/.test(candidate) ? candidate : fallback;
}

function modelName(value: string | undefined, fallback: string): string {
  const candidate = value === undefined || value.trim() === '' ? fallback : value.trim();
  return safeName(candidate, '');
}

// The per-request token_budget ceiling defaults to the default budget, which
// preserves the historical contract. AI_GATEWAY_MAX_TOKEN_BUDGET raises only
// the ceiling a caller may request; it is never lower than the default.
function tokenBudgetLimits(env: NodeJS.ProcessEnv): { defaultTokenBudget: number; maxTokenBudget: number } {
  const defaultTokenBudget = boundedInt(env.AI_GATEWAY_DEFAULT_TOKEN_BUDGET, 4_096, 256, 32_768);
  const maxTokenBudget = Math.max(defaultTokenBudget, boundedInt(env.AI_GATEWAY_MAX_TOKEN_BUDGET, defaultTokenBudget, 256, 131_072));
  return { defaultTokenBudget, maxTokenBudget };
}

// SPEC-002 image limits. The total stays under 3 MB decoded so the base64 body fits the
// service's 4 MiB maximum request body.
function imageLimits(env: NodeJS.ProcessEnv): { maxImageBytes: number; maxTotalImageBytes: number; imageTokenEstimate: number } {
  return {
    maxImageBytes: boundedInt(env.AI_GATEWAY_MAX_IMAGE_BYTES, 1_048_576, 1_024, 3_000_000),
    maxTotalImageBytes: boundedInt(env.AI_GATEWAY_MAX_TOTAL_IMAGE_BYTES, 2_621_440, 1_024, 3_000_000),
    imageTokenEstimate: boundedInt(env.AI_GATEWAY_IMAGE_TOKEN_ESTIMATE, 1_600, 1, 20_000),
  };
}

function optionalModel(value: string | undefined, fallback: string | null, label: string): string | null {
  if (value === undefined || value.trim() === '') return fallback;
  const candidate = modelName(value, '');
  if (!candidate) throw new AiGatewayError(503, `AI gateway ${label} is invalid`);
  return candidate;
}

interface SubjectModel {
  model: string;
  inputRatePer1k: number;
  outputRatePer1k: number;
}

type SubjectModels = Map<string, Partial<Record<AiProfile, SubjectModel>>>;

const SUBJECT_MODEL_SUBJECT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/; // same as API_TOKENS_JSON subjects
const SUBJECT_MODEL_KEYS = new Set(['model', 'input_usd_per_1k', 'output_usd_per_1k']);

function plainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function strictRate(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('bad rate');
  return value;
}

/**
 * SPEC-004. AI_GATEWAY_SUBJECT_MODELS_JSON: {"<subject>": {"<profile>": {model, input_usd_per_1k, output_usd_per_1k}}}.
 * Any malformed value throws, so startup refuses it and generate fails closed (AC-06).
 */
export function readSubjectModels(env: NodeJS.ProcessEnv = process.env): SubjectModels {
  const raw = (env.AI_GATEWAY_SUBJECT_MODELS_JSON || '').trim();
  const result: SubjectModels = new Map();
  if (!raw) return result;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!plainObject(parsed)) throw new Error('not an object');
    for (const [subject, profiles] of Object.entries(parsed)) {
      if (!SUBJECT_MODEL_SUBJECT.test(subject) || !plainObject(profiles)) throw new Error('bad subject');
      const entry: Partial<Record<AiProfile, SubjectModel>> = {};
      for (const [profile, spec] of Object.entries(profiles)) {
        if (!PROFILES.has(profile as AiProfile) || !plainObject(spec)) throw new Error('bad profile');
        if (Object.keys(spec).some((key) => !SUBJECT_MODEL_KEYS.has(key))) throw new Error('extra key');
        const model = typeof spec.model === 'string' ? modelName(spec.model, '') : '';
        if (!model || model !== spec.model) throw new Error('bad model');
        entry[profile as AiProfile] = {
          model,
          inputRatePer1k: strictRate(spec.input_usd_per_1k),
          outputRatePer1k: strictRate(spec.output_usd_per_1k),
        };
      }
      result.set(subject, entry);
    }
  } catch {
    throw new AiGatewayError(503, 'AI gateway subject model mapping is invalid');
  }
  return result;
}

/** Startup check (variable name only, never values). */
export function subjectModelsConfigError(env: NodeJS.ProcessEnv): string | null {
  try { readSubjectModels(env); return null; } catch { return 'AI_GATEWAY_SUBJECT_MODELS_JSON is invalid'; }
}

function fallbackModels(env: NodeJS.ProcessEnv): Record<AiProfile, string | null> {
  const shared = optionalModel(env.AI_GATEWAY_FALLBACK_MODEL, null, 'fallback model');
  return {
    fast: optionalModel(env.AI_GATEWAY_FALLBACK_MODEL_FAST, shared, 'fallback model'),
    balanced: optionalModel(env.AI_GATEWAY_FALLBACK_MODEL_BALANCED, shared, 'fallback model'),
    quality: optionalModel(env.AI_GATEWAY_FALLBACK_MODEL_QUALITY, shared, 'fallback model'),
  };
}

// Newer OpenAI-compatible models reject `max_tokens` or a non-default
// temperature. These switches keep the default payload unchanged for existing
// providers while letting an operator opt in per deployment.
function readRequestOptions(env: NodeJS.ProcessEnv): RequestOptions {
  const tokenParam = (env.AI_GATEWAY_TOKEN_PARAM || 'max_tokens').trim();
  if (tokenParam !== 'max_tokens' && tokenParam !== 'max_completion_tokens') {
    throw new AiGatewayError(503, 'AI gateway token parameter option is invalid');
  }
  const rawTemperature = (env.AI_GATEWAY_SEND_TEMPERATURE || 'true').trim().toLowerCase();
  let sendTemperature: boolean;
  if (['1', 'true', 'yes', 'on'].includes(rawTemperature)) sendTemperature = true;
  else if (['0', 'false', 'no', 'off'].includes(rawTemperature)) sendTemperature = false;
  else throw new AiGatewayError(503, 'AI gateway temperature option is invalid');
  const rawEffort = (env.AI_GATEWAY_REASONING_EFFORT || '').trim().toLowerCase();
  if (rawEffort && !/^[a-z]{1,16}$/.test(rawEffort)) {
    throw new AiGatewayError(503, 'AI gateway reasoning effort option is invalid');
  }
  // `unknown` keeps the historical fail-closed behavior: a provider error that
  // may have been billed records a NULL cost, which blocks the budget guard.
  // `bounded` records zero for an HTTP rejection (nothing generated) and the
  // reserved worst-case estimate for timeouts or unreadable responses.
  const errorCostPolicy = (env.AI_GATEWAY_ERROR_COST_POLICY || 'unknown').trim();
  if (errorCostPolicy !== 'unknown' && errorCostPolicy !== 'bounded') {
    throw new AiGatewayError(503, 'AI gateway error cost policy is invalid');
  }
  return { tokenParam, sendTemperature, reasoningEffort: rawEffort || null, errorCostPolicy };
}

// Node keeps the brackets on an IPv6 hostname: new URL('http://[::1]/').hostname === '[::1]'.
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function validateBaseUrl(raw: string, env: NodeJS.ProcessEnv): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AiGatewayError(503, 'AI gateway provider URL is invalid');
  }
  const local = isLoopbackHost(parsed.hostname);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new AiGatewayError(503, 'AI gateway provider URL contains forbidden credentials or query data');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local && env.NODE_ENV !== 'production')) {
    throw new AiGatewayError(503, 'AI gateway provider URL must use HTTPS');
  }
  return parsed;
}

const FALLBACK_PROVIDER_INVALID = 'AI fallback provider configuration is invalid';

function readFallbackTarget(env: NodeJS.ProcessEnv, primary: ProviderTarget, fallbacks: Record<AiProfile, string | null>): ProviderTarget {
  const rawBaseUrl = (env.AI_GATEWAY_FALLBACK_BASE_URL || '').trim();
  if (!rawBaseUrl) return primary;
  const invalid = () => new AiGatewayError(503, FALLBACK_PROVIDER_INVALID);
  // An empty "?" or "#" parses to an empty search/hash but still changes how chat/completions resolves.
  if (/[?#]/.test(rawBaseUrl)) throw invalid();
  // With the "unknown" cost policy a primary error row has a NULL cost and the budget guard then
  // refuses the fallback reservation, so the second provider would never be reached.
  if ((env.AI_GATEWAY_ERROR_COST_POLICY || 'unknown').trim() !== 'bounded') throw invalid();
  let baseUrl: URL;
  try { baseUrl = validateBaseUrl(rawBaseUrl, env); } catch { throw invalid(); }
  const local = isLoopbackHost(baseUrl.hostname);
  const apiKey = (env.AI_GATEWAY_FALLBACK_API_KEY || '').trim();
  if (!apiKey && (!local || env.NODE_ENV === 'production')) throw invalid();
  // It goes into an Authorization header: refuse what fetch would reject only at the first outage.
  if (apiKey && !/^[\x21-\x7e]+$/.test(apiKey)) throw invalid();
  // The same endpoint as the primary is not a second provider: it would fail together with it.
  const sameEndpoint = (a: URL, b: URL) => a.origin === b.origin && a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');
  if (sameEndpoint(baseUrl, primary.baseUrl)) throw invalid();
  // The primary key must never be sent to another vendor (a copy-paste slip).
  if (apiKey && apiKey === (env.AI_GATEWAY_API_KEY || '').trim()) throw invalid();
  // A second provider with no fallback model would never be used: refuse it rather than look protected.
  if (!fallbacks.fast && !fallbacks.balanced && !fallbacks.quality) throw invalid();
  // Another vendor has other prices: never price its calls with the primary rate card.
  if (nonNegativeRate(env.AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K) === null
    || nonNegativeRate(env.AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K) === null) throw invalid();
  const rawTokenParam = (env.AI_GATEWAY_FALLBACK_TOKEN_PARAM || '').trim();
  if (rawTokenParam && rawTokenParam !== 'max_tokens' && rawTokenParam !== 'max_completion_tokens') throw invalid();
  const rawTemperature = (env.AI_GATEWAY_FALLBACK_SEND_TEMPERATURE || '').trim().toLowerCase();
  let sendTemperature = primary.sendTemperature;
  if (['1', 'true', 'yes', 'on'].includes(rawTemperature)) sendTemperature = true;
  else if (['0', 'false', 'no', 'off'].includes(rawTemperature)) sendTemperature = false;
  else if (rawTemperature) throw invalid();
  const rawEffort = (env.AI_GATEWAY_FALLBACK_REASONING_EFFORT || '').trim().toLowerCase();
  if (rawEffort && !/^[a-z]{1,16}$/.test(rawEffort)) throw invalid();
  return {
    name: safeName(env.AI_GATEWAY_FALLBACK_PROVIDER_NAME, 'fallback-provider'),
    baseUrl,
    apiKey,
    tokenParam: (rawTokenParam || primary.tokenParam) as AiTokenParam,
    sendTemperature,
    reasoningEffort: rawEffort === 'omit' ? null : rawEffort || primary.reasoningEffort,
    omitReasoningEffort: rawEffort === 'omit',
    secondProvider: true,
  };
}

export function fallbackProviderConfigError(env: NodeJS.ProcessEnv): string | null {
  if (!(env.AI_GATEWAY_FALLBACK_BASE_URL || '').trim()) return null;
  try {
    const options = readRequestOptions(env);
    let primaryUrl: URL;
    try { primaryUrl = new URL((env.AI_GATEWAY_BASE_URL || '').trim()); } catch { primaryUrl = new URL('http://primary.invalid/'); }
    const primary: ProviderTarget = { name: 'primary', baseUrl: primaryUrl, apiKey: '', tokenParam: options.tokenParam, sendTemperature: options.sendTemperature, reasoningEffort: options.reasoningEffort, omitReasoningEffort: false, secondProvider: false };
    readFallbackTarget(env, primary, fallbackModels(env));
    return null;
  } catch {
    return FALLBACK_PROVIDER_INVALID;
  }
}

function readConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const provider = (env.AI_GATEWAY_PROVIDER || '').trim();
  if (provider !== 'openai-compatible') {
    throw new AiGatewayError(503, 'AI gateway provider is not configured');
  }

  const rawBaseUrl = (env.AI_GATEWAY_BASE_URL || '').trim();
  const apiKey = (env.AI_GATEWAY_API_KEY || '').trim();
  if (!rawBaseUrl) throw new AiGatewayError(503, 'AI gateway provider URL is not configured');
  const baseUrl = validateBaseUrl(rawBaseUrl, env);
  const local = isLoopbackHost(baseUrl.hostname);
  if (!apiKey && (!local || env.NODE_ENV === 'production')) {
    throw new AiGatewayError(503, 'AI gateway provider credential is not configured');
  }

  const defaultModel = safeName(env.AI_GATEWAY_MODEL, '');
  const models = {
    fast: modelName(env.AI_GATEWAY_MODEL_FAST, defaultModel),
    balanced: modelName(env.AI_GATEWAY_MODEL_BALANCED, defaultModel),
    quality: modelName(env.AI_GATEWAY_MODEL_QUALITY, defaultModel),
  };
  if (!models.fast || !models.balanced || !models.quality) {
    throw new AiGatewayError(503, 'AI gateway model mapping is not configured');
  }

  const inputRatePer1k = nonNegativeRate(env.AI_GATEWAY_INPUT_USD_PER_1K);
  const outputRatePer1k = nonNegativeRate(env.AI_GATEWAY_OUTPUT_USD_PER_1K);
  if (inputRatePer1k === null || outputRatePer1k === null) {
    throw new AiGatewayError(503, 'AI gateway input/output rate cards are not configured');
  }
  const fallbacks = fallbackModels(env);
  const fallbackInputRatePer1k = (env.AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K || '').trim() === ''
    ? inputRatePer1k
    : nonNegativeRate(env.AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K);
  const fallbackOutputRatePer1k = (env.AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K || '').trim() === ''
    ? outputRatePer1k
    : nonNegativeRate(env.AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K);
  if (fallbackInputRatePer1k === null || fallbackOutputRatePer1k === null) {
    throw new AiGatewayError(503, 'AI gateway fallback rate cards are invalid');
  }
  const options = readRequestOptions(env);
  const subjectModels = readSubjectModels(env);
  const providerName = safeName(env.AI_GATEWAY_PROVIDER_NAME, 'openai-compatible');
  const fallbackTarget = readFallbackTarget(env, {
    name: providerName,
    baseUrl,
    apiKey,
    tokenParam: options.tokenParam,
    sendTemperature: options.sendTemperature,
    reasoningEffort: options.reasoningEffort,
    omitReasoningEffort: false,
    secondProvider: false,
  }, fallbacks);

  return {
    provider: 'openai-compatible',
    providerName,
    baseUrl,
    apiKey,
    models,
    maxContextChars: boundedInt(env.AI_GATEWAY_MAX_CONTEXT_CHARS, 48_000, 1_024, 200_000),
    maxOutputTokens: boundedInt(env.AI_GATEWAY_MAX_OUTPUT_TOKENS, 4_096, 128, 16_384),
    ...imageLimits(env),
    ...tokenBudgetLimits(env),
    timeoutMs: boundedInt(env.AI_GATEWAY_TIMEOUT_MS, 30_000, 1_000, 120_000),
    // Calls that request their own reasoning effort may think longer; other callers keep timeoutMs.
    reasoningTimeoutMs: boundedInt(
      env.AI_GATEWAY_REASONING_TIMEOUT_MS,
      boundedInt(env.AI_GATEWAY_TIMEOUT_MS, 30_000, 1_000, 120_000),
      1_000,
      120_000,
    ),
    inputRatePer1k,
    outputRatePer1k,
    fallbackModels: fallbacks,
    subjectModels,
    fallbackInputRatePer1k,
    fallbackOutputRatePer1k,
    fallbackTarget,
    ...options,
  };
}

function safeStatusValue<T>(read: () => T, fallback: T): T {
  try { return read(); } catch { return fallback; }
}

export function getAiGatewayStatus(env: NodeJS.ProcessEnv = process.env, subject?: string): AiGatewayStatus {
  const defaultModel = safeName(env.AI_GATEWAY_MODEL, '');
  const privateRoutes = readPrivateRoutes(env);
  const ownModels = subject
    ? safeStatusValue<Partial<Record<AiProfile, SubjectModel>>>(() => readSubjectModels(env).get(subject) ?? {}, {})
    : {};
  const common = {
    contract: AI_GATEWAY_CONTRACT as typeof AI_GATEWAY_CONTRACT,
    response_language: AI_RESPONSE_LANGUAGE,
    adapter: 'none' as const,
    base_url_configured: Boolean(env.AI_GATEWAY_BASE_URL),
    api_key_configured: Boolean(env.AI_GATEWAY_API_KEY),
    rate_cards_configured: nonNegativeRate(env.AI_GATEWAY_INPUT_USD_PER_1K) !== null
      && nonNegativeRate(env.AI_GATEWAY_OUTPUT_USD_PER_1K) !== null,
    models: {
      fast: ownModels.fast?.model ?? (modelName(env.AI_GATEWAY_MODEL_FAST, defaultModel) || null),
      balanced: ownModels.balanced?.model ?? (modelName(env.AI_GATEWAY_MODEL_BALANCED, defaultModel) || null),
      quality: ownModels.quality?.model ?? (modelName(env.AI_GATEWAY_MODEL_QUALITY, defaultModel) || null),
    },
    fallback_models: safeStatusValue<Record<AiProfile, string | null>>(() => fallbackModels(env), { fast: null, balanced: null, quality: null }),
    fallback_provider: {
      configured: Boolean((env.AI_GATEWAY_FALLBACK_BASE_URL || '').trim()) && fallbackProviderConfigError(env) === null,
      name: (env.AI_GATEWAY_FALLBACK_BASE_URL || '').trim() ? safeName(env.AI_GATEWAY_FALLBACK_PROVIDER_NAME, 'fallback-provider') : null,
      base_url_configured: Boolean((env.AI_GATEWAY_FALLBACK_BASE_URL || '').trim()),
      api_key_configured: Boolean((env.AI_GATEWAY_FALLBACK_API_KEY || '').trim()),
    },
    request_options: (() => {
      const options = safeStatusValue<RequestOptions | null>(() => readRequestOptions(env), null);
      return {
        token_param: options?.tokenParam ?? null,
        send_temperature: options?.sendTemperature ?? null,
        reasoning_effort: options?.reasoningEffort ?? null,
        request_reasoning_efforts: [...REQUEST_REASONING_EFFORTS],
        error_cost_policy: options?.errorCostPolicy ?? null,
        response_formats: [...RESPONSE_FORMATS],
      };
    })(),
    capabilities: {
      tools: true as const,
      image_input: true as const,
      json_schema: true as const,
      subject_models: Object.keys(ownModels).length,
      private_routes: subject ? privateRoutes.routes.get(subject)?.size ?? 0 : 0,
      private_routes_config: privateRoutes.state,
    },
    limits: {
      max_context_chars: boundedInt(env.AI_GATEWAY_MAX_CONTEXT_CHARS, 48_000, 1_024, 200_000),
      max_output_tokens: boundedInt(env.AI_GATEWAY_MAX_OUTPUT_TOKENS, 4_096, 128, 16_384),
      max_image_bytes: imageLimits(env).maxImageBytes,
      max_total_image_bytes: imageLimits(env).maxTotalImageBytes,
      default_token_budget: tokenBudgetLimits(env).defaultTokenBudget,
      max_token_budget: tokenBudgetLimits(env).maxTokenBudget,
      timeout_ms: boundedInt(env.AI_GATEWAY_TIMEOUT_MS, 30_000, 1_000, 120_000),
      reasoning_timeout_ms: boundedInt(
        env.AI_GATEWAY_REASONING_TIMEOUT_MS,
        boundedInt(env.AI_GATEWAY_TIMEOUT_MS, 30_000, 1_000, 120_000),
        1_000,
        120_000,
      ),
    },
    answer: answerStatus(env),
  };
  try {
    const config = readConfig(env);
    return {
      ...common,
      configured: true,
      provider: config.providerName,
      adapter: 'openai-compatible',
    };
  } catch (error) {
    return {
      ...common,
      configured: false,
      provider: safeName(env.AI_GATEWAY_PROVIDER, '') || null,
      reason: error instanceof AiGatewayError ? error.message : 'AI gateway configuration is invalid',
    };
  }
}

interface ValidatedRequest {
  route: string;
  prompt_version: string;
  /** Provider-shaped messages with the response-language policy applied. */
  messages: Array<Record<string, unknown>>;
  profile: AiProfile;
  privacyClass: AiPrivacyClass;
  /** The one model the caller pays for; null = the profile's model and its fallback. */
  onlyModel: string | null;
  tokenBudget: number;
  maxOutputTokens: number;
  temperature: number;
  responseFormat: AiResponseFormat | null;
  jsonSchemaFormat: Record<string, unknown> | null;
  reasoningEffort: string | null;
  tools: Array<Record<string, unknown>> | null;
  toolNames: Set<string>;
  toolChoice: unknown;
  parallelToolCalls: boolean | undefined;
  imageCount: number;
  /** Bytes the provider bills as input beyond message text: tools, tool history, schema. */
  structuralBytes: number;
  /** SPEC-006: web search settings; null for /api/ai/generate. */
  answer: AnswerSearch | null;
}

const PRIVATE_SUBJECT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/; // same as API_TOKENS_JSON subjects
const PRIVATE_ROUTE = /^[A-Za-z0-9_.:/-]{1,64}$/;

function flagOn(raw: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((raw || '').trim().toLowerCase());
}

interface PrivateRouteConfig {
  state: 'unset' | 'ok' | 'invalid';
  routes: Map<string, Set<string>>;
  providerAttested: boolean;
  fallbackAttested: boolean;
  /** SPEC-005: the second provider needs its own attestation; the old one covered the primary provider only. */
  secondProviderAttested: boolean;
}

/**
 * SPEC-002 AC-07. AI_GATEWAY_PRIVATE_ROUTES_JSON maps a token subject to the routes that may carry
 * privacy_class "private". Any malformed value disables every private route (fail closed).
 */
function readPrivateRoutes(env: NodeJS.ProcessEnv = process.env): PrivateRouteConfig {
  const base = {
    providerAttested: flagOn(env.AI_GATEWAY_PROVIDER_PRIVATE_DATA_ATTESTED),
    fallbackAttested: flagOn(env.AI_GATEWAY_FALLBACK_PRIVATE_DATA_ATTESTED),
    secondProviderAttested: flagOn(env.AI_GATEWAY_FALLBACK_PROVIDER_PRIVATE_DATA_ATTESTED),
  };
  const raw = (env.AI_GATEWAY_PRIVATE_ROUTES_JSON || '').trim();
  if (!raw) return { ...base, state: 'unset', routes: new Map() };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    const routes = new Map<string, Set<string>>();
    for (const [subject, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!PRIVATE_SUBJECT.test(subject) || !Array.isArray(list) || list.length > 64) throw new Error('bad entry');
      if (list.some((route) => typeof route !== 'string' || !PRIVATE_ROUTE.test(route))) throw new Error('bad route');
      routes.set(subject, new Set(list as string[]));
    }
    return { ...base, state: 'ok', routes };
  } catch {
    return { ...base, state: 'invalid', routes: new Map() };
  }
}

function privateAllowed(config: PrivateRouteConfig, subject: string | undefined, route: string): boolean {
  return config.state === 'ok' && config.providerAttested && typeof subject === 'string'
    && Boolean(config.routes.get(subject)?.has(route));
}

function validateRequest(
  input: unknown,
  config: GatewayConfig,
  allowPrivate: (route: string) => boolean = () => false,
  answerConfig: AnswerConfig | null = null,
): ValidatedRequest {
  if (!input || typeof input !== 'object') throw new AiGatewayError(400, 'Request body must be a JSON object');
  try {
    return validateRequestBody(input as Record<string, unknown>, config, allowPrivate, answerConfig);
  } catch (error) {
    if (error instanceof InvalidAiRequest) throw new AiGatewayError(400, error.message);
    throw error;
  }
}

function validateRequestBody(
  value: Record<string, unknown>,
  config: GatewayConfig,
  allowPrivate: (route: string) => boolean,
  answerConfig: AnswerConfig | null,
): ValidatedRequest {
  // SPEC-006: the answer route takes a closed set of fields and text-only messages.
  const answer = answerConfig ? parseAnswerBody(value, answerConfig) : null;
  const route = typeof value.route === 'string' ? value.route.trim() : '';
  const promptVersion = typeof value.prompt_version === 'string' ? value.prompt_version.trim() : '';
  if (!/^[A-Za-z0-9_.:/-]{1,64}$/.test(route)) throw new AiGatewayError(400, 'route is required and must be a safe identifier');
  if (!/^[A-Za-z0-9_.:/-]{1,64}$/.test(promptVersion)) throw new AiGatewayError(400, 'prompt_version is required and must be a safe identifier');

  const profile = (typeof value.profile === 'string' ? value.profile : 'balanced') as AiProfile;
  if (!PROFILES.has(profile)) throw new AiGatewayError(400, 'profile must be fast, balanced, or quality');
  const privacyClass = (typeof value.privacy_class === 'string' ? value.privacy_class : 'internal') as AiPrivacyClass;
  if (!PRIVACY_CLASSES.has(privacyClass)) throw new AiGatewayError(400, 'privacy_class is invalid');
  // SPEC-006 AC-03: a web search sends the question to a third-party search; never private data.
  if (answer && privacyClass !== 'public' && privacyClass !== 'internal') {
    throw new AiGatewayError(400, 'privacy_class must be public or internal for /api/ai/answer');
  }
  if (privacyClass === 'restricted' || (privacyClass === 'private' && !allowPrivate(route))) {
    throw new AiGatewayError(403, 'Hosted AI generation is disabled for private or restricted data');
  }

  // Present but not a model name (null included) is refused: a caller that names its model must never get another one.
  if (value.only_model !== undefined && (typeof value.only_model !== 'string' || safeName(value.only_model, '') !== value.only_model || value.only_model === '')) {
    throw new AiGatewayError(400, 'only_model must be a model name');
  }

  const tools = parseTools(value);
  const parsed = parseMessages(value.messages, tools, config.maxContextChars, {
    maxImageBytes: config.maxImageBytes,
    maxTotalImageBytes: config.maxTotalImageBytes,
  });
  if (!parsed.hasUser) throw new AiGatewayError(400, 'messages must contain a user message');
  const messagesWithLanguagePolicy = withDefaultResponseLanguage(parsed.messages);
  const contextChars = messagesWithLanguagePolicy.reduce((sum, message) => sum + messageText(message).length, 0);
  if (contextChars > config.maxContextChars) throw new AiGatewayError(400, 'message context exceeds the gateway limit');

  let responseFormat: AiResponseFormat | null = null;
  let jsonSchemaFormat: Record<string, unknown> | null = null;
  let schemaBytes = 0;
  if (value.response_format !== undefined) {
    const format = value.response_format;
    const type = format && typeof format === 'object' && !Array.isArray(format) ? (format as Record<string, unknown>).type : undefined;
    if (type === 'json_schema') {
      const schema = parseJsonSchemaFormat(format as Record<string, unknown>);
      jsonSchemaFormat = schema.format;
      schemaBytes = schema.bytes;
    } else if (!format || typeof format !== 'object' || Array.isArray(format)
      || Object.keys(format).some((key) => key !== 'type')
      || !RESPONSE_FORMATS.has(type as AiResponseFormat)) {
      throw new AiGatewayError(400, 'response_format must be {"type":"text"}, {"type":"json_object"} or {"type":"json_schema","json_schema":{...}}');
    }
    responseFormat = type as AiResponseFormat;
    // OpenAI-compatible JSON mode rejects requests whose messages never ask
    // for JSON. Fail early with a caller-actionable 400 instead of a 502.
    if (responseFormat === 'json_object' && !parsed.messages.some((message) => /json/i.test(messageText(message)))) {
      throw new AiGatewayError(400, 'response_format json_object requires a message that asks for JSON');
    }
  }
  const structuralBytes = tools.bytes + parsed.toolHistoryBytes + schemaBytes;

  const tokenBudget = value.token_budget === undefined ? config.defaultTokenBudget : Number(value.token_budget);
  if (!Number.isInteger(tokenBudget) || tokenBudget < 256 || tokenBudget > config.maxTokenBudget) {
    throw new AiGatewayError(400, `token_budget must be an integer between 256 and ${config.maxTokenBudget}`);
  }
  const requestedOutput = value.max_output_tokens === undefined ? PROFILE_DEFAULT_OUTPUT[profile] : Number(value.max_output_tokens);
  const maxOutputTokens = Math.min(requestedOutput, config.maxOutputTokens);
  if (!Number.isInteger(requestedOutput) || requestedOutput < 1 || requestedOutput > config.maxOutputTokens) {
    throw new AiGatewayError(400, `max_output_tokens must be an integer between 1 and ${config.maxOutputTokens}`);
  }
  const temperature = value.temperature === undefined ? 0.2 : Number(value.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new AiGatewayError(400, 'temperature must be between 0 and 2');
  const estimatedInputTokens = Math.ceil(contextChars / 4) + messagesWithLanguagePolicy.length * 4
    + Math.ceil(structuralBytes / 4) + parsed.imageCount * config.imageTokenEstimate;
  if (estimatedInputTokens + maxOutputTokens > tokenBudget) throw new AiGatewayError(400, 'estimated input and output exceed token_budget');

  let reasoningEffort: string | null = null;
  if (value.reasoning_effort !== undefined) {
    const effort = typeof value.reasoning_effort === 'string' ? value.reasoning_effort.trim().toLowerCase() : '';
    if (!REQUEST_REASONING_EFFORTS.has(effort)) {
      throw new AiGatewayError(400, `reasoning_effort must be one of ${[...REQUEST_REASONING_EFFORTS].join(', ')}`);
    }
    reasoningEffort = effort;
  }

  return {
    route,
    prompt_version: promptVersion,
    messages: messagesWithLanguagePolicy,
    profile,
    privacyClass,
    onlyModel: value.only_model === undefined ? null : value.only_model as string,
    tokenBudget,
    maxOutputTokens,
    temperature,
    responseFormat,
    jsonSchemaFormat,
    reasoningEffort,
    tools: tools.tools,
    toolNames: tools.names,
    toolChoice: tools.toolChoice,
    parallelToolCalls: tools.parallelToolCalls,
    imageCount: parsed.imageCount,
    structuralBytes,
    answer,
  };
}

function endpoint(baseUrl: URL, path: 'chat/completions' | 'responses' = 'chat/completions'): URL {
  const base = baseUrl.toString().endsWith('/') ? baseUrl.toString() : `${baseUrl.toString()}/`;
  return new URL(path, base);
}

function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function telemetryForError(runId: string, request: { route: string; prompt_version: string; tokenBudget: number }, provider: string | null, model: string | null, latencyMs: number, status: 'error' | 'budget_exceeded' = 'error', errorClass?: string): AiTelemetryEvent {
  return {
    run_id: runId,
    route: request.route,
    prompt_version: request.prompt_version,
    provider,
    model,
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    token_budget: request.tokenBudget,
    latency_ms: latencyMs,
    estimated_cost_usd: status === 'budget_exceeded' ? 0 : null,
    cache_hit: false,
    status,
    metadata: { contract: AI_GATEWAY_CONTRACT, error_class: errorClass || 'provider_error' },
  };
}

type AttemptSuccess = {
  kind: 'success';
  model: string;
  payload: any;
  content: string | null;
  /** Null when the request had no tools. */
  toolCalls: GatewayToolCall[] | null;
  /** SPEC-006: the parsed web-grounded answer; null for /api/ai/generate. */
  answer: ParsedAnswer | null;
};

type AttemptFailure = {
  kind: 'failure';
  model: string;
  status: number;
  message: string;
  errorClass: string;
  // True when the provider answered with an HTTP error status: nothing was
  // generated, so a bounded cost policy can record zero spend.
  httpRejected: boolean;
  /** The provider's HTTP status when it answered with one. */
  httpStatus?: number;
  // 429, 5xx, timeout and network failures may succeed on a fallback model.
  retryable: boolean;
};

function roundedLatency(started: number): number {
  return Number((performance.now() - started).toFixed(3));
}

function costFor(inputTokens: number, outputTokens: number, inputRate: number | null, outputRate: number | null): number | null {
  if (inputRate === null || outputRate === null) return null;
  return Number(((inputTokens * inputRate + outputTokens * outputRate) / 1000).toFixed(8));
}

async function callProvider(config: GatewayConfig, target: ProviderTarget, request: ValidatedRequest, model: string): Promise<AttemptSuccess | AttemptFailure> {
  const maxResponseBytes = Math.min(
    config.maxContextChars * 4,
    Math.max(1_024, request.maxOutputTokens * 16),
  );
  // A byte of decoded content can occupy six bytes in escaped JSON. Leave room for the provider's metadata.
  const maxBodyBytes = 256 * 1024 + maxResponseBytes * 6;
  const invalid = (message: string): AttemptFailure => ({ kind: 'failure', model, status: 502, message, errorClass: 'invalid_response', httpRejected: false, retryable: false });
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
  // SPEC-005 AC-05: 'omit' drops reasoning_effort for a provider that rejects it.
  const reasoningEffort = target.omitReasoningEffort ? null : request.reasoningEffort ?? target.reasoningEffort;
  let body: Record<string, unknown>;
  if (request.answer) {
    // SPEC-006: Responses API with web search; no temperature (reasoning models reject it).
    body = responsesBody(model, request.messages, request.answer, request.maxOutputTokens, reasoningEffort);
  } else {
    body = { model, messages: request.messages, stream: false };
    body[target.tokenParam] = request.maxOutputTokens;
    if (target.sendTemperature) body.temperature = request.temperature;
    if (reasoningEffort) body.reasoning_effort = reasoningEffort;
    if (request.responseFormat === 'json_object') body.response_format = { type: 'json_object' };
    if (request.jsonSchemaFormat) body.response_format = request.jsonSchemaFormat;
    if (request.tools) {
      body.tools = request.tools;
      if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice;
      if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls;
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), request.reasoningEffort ? config.reasoningTimeoutMs : config.timeoutMs);
  let providerResponse: Response;
  let payload: any;
  try {
    try {
      providerResponse = await fetch(endpoint(target.baseUrl, request.answer ? 'responses' : 'chat/completions'), {
        method: 'POST',
        headers,
        // A redirect would re-send the prompt (possibly private) to a host nobody checked or attested.
        redirect: 'error',
        signal: controller.signal,
        body: JSON.stringify(body),
      });
    } catch (error) {
      const errorClass = error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'network_error';
      return { kind: 'failure', model, status: errorClass === 'timeout' ? 504 : 502, message: `AI provider ${errorClass}`, errorClass, httpRejected: false, retryable: true };
    }

    if (!providerResponse.ok) {
      // Drain without reading the body into any error, log, or telemetry.
      await providerResponse.body?.cancel().catch(() => undefined);
      const errorClass = providerResponse.status === 429 ? 'rate_limited' : providerResponse.status === 401 || providerResponse.status === 403 ? 'provider_auth' : 'provider_rejected';
      const status = providerResponse.status === 429 ? 429 : 502;
      return {
        kind: 'failure',
        model,
        status,
        message: `AI provider ${errorClass}`,
        errorClass,
        httpRejected: true,
        httpStatus: providerResponse.status,
        retryable: providerResponse.status === 429 || providerResponse.status >= 500,
      };
    }

    try {
      payload = await readBoundedResponseJson(providerResponse, maxBodyBytes);
    } catch (error) {
      if (error instanceof ResponseBodyTooLarge) return invalid('AI provider response exceeded the body limit');
      const timedOut = error instanceof Error && error.name === 'AbortError';
      return timedOut
        ? { kind: 'failure', model, status: 504, message: 'AI provider timeout', errorClass: 'timeout', httpRejected: false, retryable: true }
        : { kind: 'failure', model, status: 502, message: 'AI provider returned invalid JSON', errorClass: 'invalid_json', httpRejected: false, retryable: false };
    }
  } finally {
    clearTimeout(timeout);
  }

  if (request.answer) {
    const answer = parseResponsesPayload(payload);
    if (!answer) return invalid('AI provider response did not contain text content');
    const citationBytes = answer.citations.reduce((sum, c) => sum + Buffer.byteLength(c.title, 'utf8') + c.url.length, 0);
    if (Buffer.byteLength(answer.content, 'utf8') > maxResponseBytes) return invalid('AI provider response exceeded the output limit');
    // Citations are bounded on their own (20 x (300 + 2048) chars at most), outside the text allowance.
    if (citationBytes > 64 * 1024) return invalid('AI provider response exceeded the output limit');
    return { kind: 'success', model, payload, content: answer.content, toolCalls: null, answer };
  }
  const choice = payload?.choices?.[0];
  const rawContent = choice?.message?.content;
  let toolCalls: GatewayToolCall[] | null = null;
  let content: string | null;
  if (request.tools) {
    toolCalls = parseProviderToolCalls(choice?.message?.tool_calls, choice?.finish_reason, request.toolNames);
    if (toolCalls === null) return invalid('AI provider tool calls were malformed or exceeded the gateway limits');
    if (toolCalls.length === 0) {
      if (typeof rawContent !== 'string') return invalid('AI provider response did not contain text content');
      content = rawContent;
    } else {
      if (rawContent !== null && rawContent !== undefined && typeof rawContent !== 'string') return invalid('AI provider response did not contain text content');
      content = typeof rawContent === 'string' && rawContent !== '' ? rawContent : null;
    }
  } else {
    if (typeof rawContent !== 'string') return invalid('AI provider response did not contain text content');
    content = rawContent;
  }
  // Provider implementations can ignore the output cap or return an unexpected
  // payload. Keep the response bounded before it crosses the API boundary.
  // Tool-call names and arguments are model output too and share the same allowance.
  const responseBytes = (content === null ? 0 : Buffer.byteLength(content, 'utf8'))
    + (toolCalls ?? []).reduce((sum, call) => sum + Buffer.byteLength(call.name, 'utf8') + Buffer.byteLength(call.arguments, 'utf8'), 0);
  if (responseBytes > maxResponseBytes) {
    return invalid('AI provider response exceeded the output limit');
  }
  // json_schema applies to the final answer only; a tool-call turn has no answer yet.
  if (request.jsonSchemaFormat && (toolCalls === null || toolCalls.length === 0)) {
    try { JSON.parse(content as string); } catch { return invalid('AI provider response was not valid JSON'); }
  }
  return { kind: 'success', model, payload, content, toolCalls, answer: null };
}

/** Telemetry of a refusal that happens before the request is read: its route and prompt version are not known yet. */
function notConfiguredTelemetry(runId: string, started: number): AiTelemetryEvent {
  return telemetryForError(runId, { route: 'unknown', prompt_version: 'unknown', tokenBudget: 0 }, null, null, performance.now() - started, 'error', 'not_configured');
}

function readConfigForRun(env: NodeJS.ProcessEnv, runId: string, started: number): GatewayConfig {
  try {
    return readConfig(env);
  } catch (error) {
    const message = error instanceof AiGatewayError ? error.message : 'AI gateway configuration is invalid';
    throw new AiGatewayError(503, message, notConfiguredTelemetry(runId, started));
  }
}

/** SPEC-006 AC-04: the answer route fails closed when it is off or its search price is missing. */
function readAnswerConfigForRun(options: AiGenerateOptions, env: NodeJS.ProcessEnv, runId: string, started: number): AnswerConfig | null {
  if (options.mode !== 'answer') return null;
  const answerConfig = readAnswerConfig(env);
  if (!answerConfig.enabled || answerConfig.searchUsdPerCall === null) {
    throw new AiGatewayError(503, 'AI answer search is not configured', notConfiguredTelemetry(runId, started));
  }
  return answerConfig;
}

/** Which model answers (the primary) and which one stands in when it fails (the fallback, or none). */
function chooseModels(config: GatewayConfig, request: ValidatedRequest, options: AiGenerateOptions, privateRoutes: PrivateRouteConfig) {
  // SPEC-004: a scoped subject may have its own model and prices for this profile, with no fallback.
  const subjectModel = options.modelSubject ? config.subjectModels.get(options.modelSubject)?.[request.profile] : undefined;
  const primaryModel = subjectModel?.model ?? config.models[request.profile];
  // Before any reservation or provider call, so a refusal costs nothing.
  if (request.onlyModel !== null && request.onlyModel !== primaryModel) {
    throw new AiGatewayError(409, 'only_model is not the model of this profile');
  }
  // Private data goes to a fallback model only when the owner attested that provider too.
  const privateFallbackAllowed = privateRoutes.fallbackAttested
    && (!config.fallbackTarget.secondProvider || privateRoutes.secondProviderAttested);
  // SPEC-006 AC-11: a second provider may not serve the Responses API or web search, so the answer
  // route falls back only to a model on the same provider.
  // SPEC-007 AC-16: an image is never sent to a fallback model known to read text only.
  const imageFallbackAllowed = request.imageCount === 0
    || !capabilityRegistry.text_only_models.includes(config.fallbackModels[request.profile] ?? '');
  const fallbackModel = subjectModel || request.onlyModel !== null || !imageFallbackAllowed || (request.privacyClass === 'private' && !privateFallbackAllowed)
    || (request.answer && config.fallbackTarget.secondProvider)
    ? null
    : config.fallbackModels[request.profile];
  const subjectModelMetadata: AiTelemetryEvent['metadata'] = subjectModel ? { subject_model: true } : {};
  return { subjectModel, primaryModel, fallbackModel, subjectModelMetadata };
}
type ModelChoice = ReturnType<typeof chooseModels>;

/** What a call is expected to cost and what it cost: the reservation estimates and the rates of the primary and the fallback. */
function createCostModel(config: GatewayConfig, request: ValidatedRequest, answerConfig: AnswerConfig | null, subjectModel: ModelChoice['subjectModel']) {
  // Byte count provides a conservative text-token allowance, including Thai;
  // chars / 4 is only a heuristic and must not be used as a cost ceiling.
  // Tools, tool history, the JSON schema and images are billed as input too.
  // SPEC-006 AC-05: each search is billed per call and its content as input tokens, so the
  // reservation covers the most searches the request allows and a token allowance for each.
  const searchPrice = answerConfig?.searchUsdPerCall ?? 0;
  const reservedSearches = request.answer?.maxSearches ?? 0;
  const searchTokensPerCall = answerConfig?.searchInputTokensPerCall ?? 0;
  const withSearches = (cost: number | null, searches: number, round: boolean): number | null => {
    if (cost === null || searches === 0) return cost;
    const total = cost + searches * searchPrice;
    return round ? Number(total.toFixed(8)) : total;
  };
  const estimatedInputTokens = request.messages.reduce((sum, message) => sum + Buffer.byteLength(messageText(message), 'utf8') + 32, 0)
    + request.structuralBytes + request.imageCount * config.imageTokenEstimate + reservedSearches * searchTokensPerCall;
  const ratesFor = (fallback: boolean): [number | null, number | null] => fallback
    ? [config.fallbackInputRatePer1k, config.fallbackOutputRatePer1k]
    : subjectModel
      ? [subjectModel.inputRatePer1k, subjectModel.outputRatePer1k]
      : [config.inputRatePer1k, config.outputRatePer1k];
  const estimateFor = (fallback: boolean) => withSearches(costFor(estimatedInputTokens, request.maxOutputTokens, ...ratesFor(fallback)), reservedSearches, true);
  // Shared microUSD ceilings must use the unrounded cost. Telemetry retains its
  // historical eight-decimal representation for backwards compatibility.
  const sharedCostFor = (input: number, output: number, fallback: boolean): number | null => {
    const [inputRate, outputRate] = ratesFor(fallback);
    return inputRate === null || outputRate === null ? null : (input * inputRate + output * outputRate) / 1000;
  };
  const sharedEstimateFor = (fallback: boolean) => withSearches(sharedCostFor(estimatedInputTokens, request.maxOutputTokens, fallback), reservedSearches, false);
  return { reservedSearches, searchTokensPerCall, estimatedInputTokens, withSearches, ratesFor, estimateFor, sharedCostFor, sharedEstimateFor };
}
type CostModel = ReturnType<typeof createCostModel>;

function primaryTargetOf(config: GatewayConfig): ProviderTarget {
  return {
    name: config.providerName,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    tokenParam: config.tokenParam,
    sendTemperature: config.sendTemperature,
    reasoningEffort: config.reasoningEffort,
    omitReasoningEffort: false,
    secondProvider: false,
  };
}

/** The tokens a provider reported and what the call is billed: the usage block, the cost and the status of the row. */
interface Billing {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  usage: AiUsage;
  usageEstimated: boolean;
  billedInput: number;
  billedOutput: number;
  actualCost: number | null;
  status: 'budget_exceeded' | 'success';
}

function billUsage(
  payload: any, request: ValidatedRequest, options: AiGenerateOptions, config: GatewayConfig, costs: CostModel, fallbackUsed: boolean, searches: number,
): Billing {
  const inputTokens = integerOrNull(payload?.usage?.prompt_tokens ?? payload?.usage?.input_tokens);
  const outputTokens = integerOrNull(payload?.usage?.completion_tokens ?? payload?.usage?.output_tokens);
  const totalTokens = integerOrNull(payload?.usage?.total_tokens) ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  const usage: AiUsage = { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: totalTokens, source: totalTokens === null ? 'unavailable' : 'provider' };
  // SPEC-005 AC-10: a second provider that omits usage is charged the reserved worst case under
  // "bounded", so one unmetered row cannot make the budget guard refuse every later call.
  // A probe is billed the same way on any provider: one unmetered probe row must never lock the budget.
  const usageEstimated = (inputTokens === null || outputTokens === null)
    && fallbackUsed && (options.fallbackProbe || (config.fallbackTarget.secondProvider && config.errorCostPolicy === 'bounded'));
  // Keep whatever the provider did report; fill only the missing side, from total_tokens when it is
  // consistent, else with the reserved worst case for that side.
  const inputFromTotal = inputTokens === null && totalTokens !== null && outputTokens !== null && totalTokens >= outputTokens;
  const outputFromTotal = outputTokens === null && totalTokens !== null && inputTokens !== null && totalTokens >= inputTokens;
  const billedInput = inputTokens ?? (inputFromTotal ? totalTokens! - outputTokens! : costs.estimatedInputTokens);
  const billedOutput = outputTokens ?? (outputFromTotal ? totalTokens! - inputTokens! : request.maxOutputTokens);
  const tokenCost = inputTokens !== null && outputTokens !== null
    ? costFor(inputTokens, outputTokens, ...costs.ratesFor(fallbackUsed))
    : usageEstimated
      ? inputTokens === null && outputTokens === null && totalTokens !== null
        // Only a total: price every token at the higher of the two rates (never under-bill).
        ? costFor(totalTokens, 0, Math.max(...costs.ratesFor(true).map((rate) => rate ?? 0)), 0)
        : costFor(billedInput, billedOutput, ...costs.ratesFor(true))
      : null;
  const actualCost = costs.withSearches(tokenCost, searches, true);
  // Search content tokens come on top of the caller's token_budget (SPEC-006 §4).
  const status = totalTokens !== null && totalTokens > request.tokenBudget + searches * costs.searchTokensPerCall ? 'budget_exceeded' : 'success';
  return { inputTokens, outputTokens, totalTokens, usage, usageEstimated, billedInput, billedOutput, actualCost, status };
}

/**
 * What shared admission settles for a known usage. For an estimated row it settles the same billed amount the
 * telemetry records (unrounded): reported side + derived or worst-case missing side, which can exceed
 * the reservation when the reported side alone is larger than the estimate.
 * Total-only usage is settled with the same higher-rate pricing the telemetry uses.
 */
function sharedSettlement(billing: Billing, costs: CostModel, fallbackUsed: boolean, searches: number): number | null {
  const { inputTokens, outputTokens, totalTokens } = billing;
  const higherRate = Math.max(...costs.ratesFor(true).map((rate) => rate ?? 0));
  return costs.withSearches(inputTokens !== null && outputTokens !== null
    ? costs.sharedCostFor(inputTokens, outputTokens, fallbackUsed)
    : !billing.usageEstimated ? null
      : inputTokens === null && outputTokens === null && totalTokens !== null
        ? (totalTokens * higherRate) / 1000
        : costs.sharedCostFor(billing.billedInput, billing.billedOutput, true), searches, false);
}

interface RunContext {
  runId: string;
  started: number;
  config: GatewayConfig;
  request: ValidatedRequest;
  options: AiGenerateOptions;
  answerConfig: AnswerConfig | null;
  models: ModelChoice;
  costs: CostModel;
}

type GenerateResult = { response: AiGenerateResponse; telemetry: AiTelemetryEvent };

/**
 * One call of generateAi after its request is read and its models chosen: reserve the budget, call the provider (and the
 * fallback when the primary fails in a way a fallback may fix), record what happened and settle the reservations.
 */
class GenerateRun {
  private readonly c: RunContext;
  private readonly primaryTarget: ProviderTarget;
  private durableReservationId: string | undefined;
  private telemetryFailed = false;
  private releaseBudget: (() => void) | undefined;
  private sharedReservation: AiAttemptReservation | undefined;

  constructor(context: RunContext) {
    this.c = context;
    this.primaryTarget = primaryTargetOf(context.config);
  }

  async execute(): Promise<GenerateResult> {
    const { options, models, runId, started, request } = this.c;
    if (options.fallbackProbe && !models.fallbackModel) {
      throw new AiGatewayError(503, 'No fallback model is configured for this profile', telemetryForError(runId, request, null, null, roundedLatency(started), 'error', 'fallback_not_configured'));
    }
    this.releaseBudget = options.fallbackProbe ? undefined : await this.reserve(models.primaryModel, false);
    try {
      return await this.attempt();
    } catch (error) {
      if (error instanceof AiGatewayError && error.telemetry && !this.telemetryFailed) this.record(error.telemetry);
      throw error;
    } finally {
      this.release();
    }
  }

  /**
   * Persist spend before making this reservation available to another call.
   * A failed telemetry write retains the reservation for operator recovery.
   */
  private release(): void {
    if (this.telemetryFailed) return;
    this.releaseBudget?.();
    this.releaseBudget = undefined;
  }

  private providerFor(fallback: boolean): string {
    return fallback ? this.c.config.fallbackTarget.name : this.c.config.providerName;
  }

  private async reserve(model: string, fallback: boolean): Promise<(() => void) | undefined> {
    const { options, runId, request, started, costs } = this.c;
    try {
      if (options.durableBudgetGuard) {
        this.durableReservationId = options.durableBudgetGuard.reserve(costs.estimateFor(fallback), {
          requestId: runId, route: request.route, promptVersion: request.prompt_version,
          provider: this.providerFor(fallback), model,
        });
        return undefined;
      }
      return options.budgetGuard ? await options.budgetGuard.reserve(costs.estimateFor(fallback)) : undefined;
    } catch (error) {
      if (error instanceof AiBudgetError) {
        if (options.durableBudgetGuard && error.reason === 'cost_signal_unavailable') throw error;
        throw new AiGatewayError(429, 'AI monthly budget guard denied the request', telemetryForError(runId, request, this.providerFor(fallback), model, roundedLatency(started), 'budget_exceeded', error.reason));
      }
      throw error;
    }
  }

  private failureTelemetry(id: string, failure: AttemptFailure, fallback: boolean, latencyMs: number, extra: AiTelemetryEvent['metadata'] = {}): AiTelemetryEvent {
    const { request, config, options, costs, models } = this.c;
    const event = telemetryForError(id, request, this.providerFor(fallback), failure.model, latencyMs, 'error', failure.errorClass);
    // A probe is always priced (0 when refused before generating, else the reserved estimate), so a
    // failed probe never leaves an unmetered row that could lock a budget refusing unknown costs.
    if (config.errorCostPolicy === 'bounded' || options.fallbackProbe) event.estimated_cost_usd = failure.httpRejected ? 0 : costs.estimateFor(fallback);
    event.metadata = { ...event.metadata, profile: request.profile, error_cost_policy: config.errorCostPolicy, ...models.subjectModelMetadata, ...extra };
    return event;
  }

  private record(event: AiTelemetryEvent): void {
    try {
      this.c.options.recordTelemetry?.(event, this.durableReservationId);
      this.durableReservationId = undefined;
    }
    catch (error) { this.telemetryFailed = true; throw error; }
  }

  private async attempt(): Promise<GenerateResult> {
    const { options, config, request, models, costs, runId, started } = this.c;
    this.sharedReservation = options.fallbackProbe ? undefined : await options.attemptAdmission?.reserve(costs.sharedEstimateFor(false));
    // A probe never calls the primary: it stands in a retryable failure that nothing was billed for.
    let outcome: Awaited<ReturnType<typeof callProvider>> = options.fallbackProbe
      ? { kind: 'failure', model: models.primaryModel, status: 502, message: 'AI provider fallback_probe', errorClass: FALLBACK_PROBE_ERROR_CLASS, httpRejected: true, retryable: true }
      : await callProvider(config, this.primaryTarget, request, models.primaryModel);
    let primaryFailure: AttemptFailure | null = null;
    // SPEC-005 AC-03: a rejected primary key (401) may still work on a second provider with its own key.
    // A 403 can be a policy or access refusal of this prompt, so it is not re-sent elsewhere.
    const fallbackWorthTrying = outcome.kind === 'failure'
      && (outcome.retryable || (outcome.httpStatus === 401 && config.fallbackTarget.secondProvider));
    if (outcome.kind === 'failure' && fallbackWorthTrying && models.fallbackModel) {
      primaryFailure = outcome;
      outcome = await this.callFallback(outcome, models.fallbackModel);
    }
    const fallbackUsed = primaryFailure !== null;
    const fallbackMetadata: AiTelemetryEvent['metadata'] = fallbackUsed
      ? { fallback_used: true, primary_model: models.primaryModel, primary_error_class: primaryFailure!.errorClass }
      : { fallback_used: false };

    const latencyMs = roundedLatency(started);
    if (outcome.kind === 'failure') {
      await this.sharedReservation?.settle(null);
      throw new AiGatewayError(outcome.status, outcome.message, this.failureTelemetry(runId, outcome, fallbackUsed, latencyMs, fallbackMetadata));
    }
    return this.answer(outcome, fallbackUsed, fallbackMetadata, latencyMs);
  }

  /** The primary failed: record it, free what it held, reserve the budget again for the fallback model and call it. */
  private async callFallback(primaryFailure: AttemptFailure, fallbackModel: string): Promise<Awaited<ReturnType<typeof callProvider>>> {
    const { options, config, request, costs, runId, started } = this.c;
    // The failed primary attempt is its own ledger row so its (possibly
    // billed) cost is persisted before the reservation is released.
    if (!options.fallbackProbe) this.record(this.failureTelemetry(randomUUID(), primaryFailure, false, roundedLatency(started), { attempt: 'primary', parent_run_id: runId }));
    // SPEC-005 AC-03: a primary key refused with 401 on the way to a second provider generated nothing,
    // so its shared reservation is freed for the fallback. Every other HTTP error (429 included) keeps
    // its reservation until reconciliation (shared-admission.md).
    const keyRefused = primaryFailure.httpStatus === 401 && config.fallbackTarget.secondProvider;
    await this.sharedReservation?.settle(keyRefused ? 0 : null);
    this.sharedReservation = undefined;
    this.releaseBudget?.();
    this.releaseBudget = undefined;
    try {
      this.releaseBudget = await this.reserve(fallbackModel, true);
    } catch (error) {
      // A probe had no real primary failure to report: surface the budget refusal itself.
      if (options.fallbackProbe) throw error;
      if (error instanceof AiGatewayError && error.telemetry) {
        throw new AiGatewayError(primaryFailure.status, primaryFailure.message, error.telemetry);
      }
      throw error;
    }
    this.sharedReservation = await options.attemptAdmission?.reserve(costs.sharedEstimateFor(true));
    return callProvider(config, config.fallbackTarget, request, fallbackModel);
  }

  /** The provider answered: bill it, write its telemetry row, settle the shared reservation and build the response. */
  private async answer(outcome: AttemptSuccess, fallbackUsed: boolean, fallbackMetadata: AiTelemetryEvent['metadata'], latencyMs: number): Promise<GenerateResult> {
    const { options, config, request, models, costs, runId } = this.c;
    const { payload, content, model, toolCalls, answer } = outcome;
    // SPEC-006 AC-06: settle the searches the provider actually ran, not the reserved maximum.
    const searches = answer?.searches ?? 0;
    const answerMetadata: AiTelemetryEvent['metadata'] = answer
      ? { endpoint: 'answer', web_search_calls: searches, max_searches: costs.reservedSearches }
      : {};
    const shapeMetadata: AiTelemetryEvent['metadata'] = request.tools || request.imageCount > 0
      ? {
        has_tools: Boolean(request.tools),
        has_images: request.imageCount > 0,
        tool_count: request.tools?.length ?? 0,
        tool_call_count: toolCalls?.length ?? 0,
        image_count: request.imageCount,
      }
      : {};
    const billing = billUsage(payload, request, options, config, costs, fallbackUsed, searches);
    const { inputTokens, outputTokens, totalTokens, usage, usageEstimated, actualCost, status } = billing;
    const telemetry: AiTelemetryEvent = {
      run_id: runId,
      route: request.route,
      prompt_version: request.prompt_version,
      provider: this.providerFor(fallbackUsed),
      model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      token_budget: request.tokenBudget,
      latency_ms: latencyMs,
      estimated_cost_usd: actualCost,
      cache_hit: false,
      status,
      metadata: {
        contract: AI_GATEWAY_CONTRACT,
        profile: request.profile,
        privacy_class: request.privacyClass,
        usage_source: usage.source,
        response_language: AI_RESPONSE_LANGUAGE,
        response_language_policy: AI_RESPONSE_LANGUAGE_POLICY_VERSION,
        ...(request.responseFormat ? { response_format: request.responseFormat } : {}),
        ...shapeMetadata,
        ...fallbackMetadata,
        ...models.subjectModelMetadata,
        ...answerMetadata,
        ...(usageEstimated ? { cost_source: 'reserved_estimate' } : {}),
      },
    };
    this.record(telemetry);
    await this.sharedReservation?.settle(sharedSettlement(billing, costs, fallbackUsed, searches));
    this.release(); // now, not when this promise resolves: a call waiting on the budget may run next
    return {
      response: {
        contract: AI_GATEWAY_CONTRACT,
        run_id: runId,
        status,
        route: request.route,
        prompt_version: request.prompt_version,
        provider: this.providerFor(fallbackUsed),
        model,
        fallback_used: fallbackUsed,
        content,
        ...(toolCalls !== null ? { tool_calls: toolCalls } : {}),
        ...(answer ? { citations: answer.citations, searches } : {}),
        output_trust: 'untrusted_model_output',
        finish_reason: answer
          ? answer.finishReason
          : typeof payload?.choices?.[0]?.finish_reason === 'string' ? payload.choices[0].finish_reason : null,
        usage,
        token_budget: request.tokenBudget,
        latency_ms: latencyMs,
        estimated_cost_usd: actualCost,
      },
      telemetry,
    };
  }
}

export async function generateAi(input: unknown, env: NodeJS.ProcessEnv = process.env, options: AiGenerateOptions = {}): Promise<{ response: AiGenerateResponse; telemetry: AiTelemetryEvent }> {
  const runId = randomUUID();
  const started = performance.now();
  const config = readConfigForRun(env, runId, started);
  const privateRoutes = readPrivateRoutes(env);
  const answerConfig = readAnswerConfigForRun(options, env, runId, started);
  const request = validateRequest(input, config, (route) => privateAllowed(privateRoutes, options.privateRouteSubject, route), answerConfig);
  const models = chooseModels(config, request, options, privateRoutes);
  const costs = createCostModel(config, request, answerConfig, models.subjectModel);
  return new GenerateRun({ runId, started, config, request, options, answerConfig, models, costs }).execute();
}
