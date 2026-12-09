/**
 * SPEC-006: web-grounded answers for POST /api/ai/answer.
 *
 * The gateway sends the caller's text messages to the OpenAI Responses API with the built-in
 * `web_search` tool, `store: false` (no conversation state at the provider), a Thai location and a
 * cap on tool calls. It returns the answer text plus bounded citations. Search queries, cited URLs
 * and answer text never reach telemetry; only the number of billed searches does.
 */
import { InvalidAiRequest } from './ai_tools.js';

export const ANSWER_HARD_MAX_SEARCHES = 5;
export const ANSWER_DEFAULT_MAX_SEARCHES = 3;
export const ANSWER_MAX_DOMAINS = 20;
export const ANSWER_MAX_CITATIONS = 20;
export const ANSWER_MAX_URL_CHARS = 2_048;
export const ANSWER_MAX_TITLE_CHARS = 300;
/** OpenAI bills search content as input tokens; reserve this many per search unless configured. */
export const ANSWER_DEFAULT_SEARCH_INPUT_TOKENS = 8_000;

/** Body fields /api/ai/answer accepts; anything else is refused (SPEC-006 AC-10). */
export const ANSWER_FIELDS = new Set([
  'route', 'prompt_version', 'profile', 'privacy_class', 'token_budget', 'max_output_tokens', 'reasoning_effort', 'messages', 'search',
]);

const CONTEXT_SIZES = new Set(['low', 'medium', 'high']);
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const USER_LOCATION = { type: 'approximate', country: 'TH', timezone: 'Asia/Bangkok' } as const;

export interface AnswerConfig {
  enabled: boolean;
  /** USD per billed search call; null when unset or invalid (the endpoint then fails closed). */
  searchUsdPerCall: number | null;
  maxSearches: number;
  searchInputTokensPerCall: number;
}

export interface AnswerSearch {
  contextSize: 'low' | 'medium' | 'high';
  maxSearches: number;
  allowedDomains: string[];
}

export interface AnswerCitation {
  title: string;
  url: string;
}

function flagOn(raw: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((raw || '').trim().toLowerCase());
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number((raw || '').trim() || fallback);
  return Number.isInteger(value) ? Math.min(Math.max(value, min), max) : fallback;
}

export function readAnswerConfig(env: NodeJS.ProcessEnv): AnswerConfig {
  const rawPrice = (env.AI_ANSWER_SEARCH_USD_PER_CALL || '').trim();
  const price = rawPrice === '' ? NaN : Number(rawPrice);
  return {
    enabled: flagOn(env.AI_ANSWER_ENABLED),
    searchUsdPerCall: Number.isFinite(price) && price >= 0 ? price : null,
    maxSearches: boundedInt(env.AI_ANSWER_MAX_SEARCHES, ANSWER_DEFAULT_MAX_SEARCHES, 1, ANSWER_HARD_MAX_SEARCHES),
    searchInputTokensPerCall: boundedInt(env.AI_ANSWER_SEARCH_INPUT_TOKENS_PER_CALL, ANSWER_DEFAULT_SEARCH_INPUT_TOKENS, 0, 64_000),
  };
}

export function answerStatus(env: NodeJS.ProcessEnv): { enabled: boolean; configured: boolean; max_searches: number; search_usd_per_call: number | null } {
  const config = readAnswerConfig(env);
  return {
    enabled: config.enabled,
    configured: config.enabled && config.searchUsdPerCall !== null,
    max_searches: config.maxSearches,
    search_usd_per_call: config.searchUsdPerCall,
  };
}

function fail(message: string): never {
  throw new InvalidAiRequest(message);
}

/** Validates the answer-only parts of the body. Throws InvalidAiRequest with a fixed message. */
export function parseAnswerBody(value: Record<string, unknown>, config: AnswerConfig): AnswerSearch {
  if (Object.keys(value).some((key) => !ANSWER_FIELDS.has(key))) {
    fail(`/api/ai/answer accepts only ${[...ANSWER_FIELDS].join(', ')}`);
  }
  if (!Array.isArray(value.messages)) fail('messages must contain between 1 and 40 items');
  for (const message of value.messages) {
    if (!message || typeof message !== 'object' || typeof (message as Record<string, unknown>).content !== 'string') {
      fail('/api/ai/answer messages must have string content');
    }
  }
  const last = value.messages[value.messages.length - 1] as Record<string, unknown> | undefined;
  if (!last || last.role !== 'user') fail('the last message must be from the user');

  const raw = value.search;
  if (raw === undefined) return { contextSize: 'medium', maxSearches: config.maxSearches, allowedDomains: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('search must be an object');
  const search = raw as Record<string, unknown>;
  if (Object.keys(search).some((key) => !['context_size', 'max_searches', 'allowed_domains'].includes(key))) {
    fail('search accepts only context_size, max_searches and allowed_domains');
  }
  const contextSize = search.context_size === undefined ? 'medium' : search.context_size;
  if (typeof contextSize !== 'string' || !CONTEXT_SIZES.has(contextSize)) fail('search.context_size must be low, medium or high');
  const maxSearches = search.max_searches === undefined ? config.maxSearches : search.max_searches;
  if (!Number.isInteger(maxSearches) || (maxSearches as number) < 1 || (maxSearches as number) > config.maxSearches) {
    fail(`search.max_searches must be an integer between 1 and ${config.maxSearches}`);
  }
  const domains = search.allowed_domains === undefined ? [] : search.allowed_domains;
  if (!Array.isArray(domains) || domains.length > ANSWER_MAX_DOMAINS
    || domains.some((domain) => typeof domain !== 'string' || !HOSTNAME.test(domain))) {
    fail(`search.allowed_domains must be at most ${ANSWER_MAX_DOMAINS} bare lower-case hostnames`);
  }
  return { contextSize: contextSize as AnswerSearch['contextSize'], maxSearches: maxSearches as number, allowedDomains: [...new Set(domains as string[])] };
}

/** The Responses API request body. Location and storage are fixed here, never taken from the caller. */
export function responsesBody(
  model: string,
  messages: Array<Record<string, unknown>>,
  search: AnswerSearch,
  maxOutputTokens: number,
  reasoningEffort: string | null,
): Record<string, unknown> {
  const tool: Record<string, unknown> = {
    type: 'web_search',
    search_context_size: search.contextSize,
    user_location: { ...USER_LOCATION },
  };
  if (search.allowedDomains.length > 0) tool.filters = { allowed_domains: search.allowedDomains };
  const body: Record<string, unknown> = {
    model,
    input: messages.map((message) => ({ role: message.role, content: message.content })),
    tools: [tool],
    max_tool_calls: search.maxSearches,
    max_output_tokens: maxOutputTokens,
    store: false,
    stream: false,
  };
  if (reasoningEffort) body.reasoning = { effort: reasoningEffort };
  return body;
}

export interface ParsedAnswer {
  content: string;
  citations: AnswerCitation[];
  /** Billed search actions (open_page and find_in_page are not billed). */
  searches: number;
  finishReason: 'stop' | 'length' | null;
}

function safeCitation(annotation: unknown): AnswerCitation | null {
  if (!annotation || typeof annotation !== 'object') return null;
  const a = annotation as Record<string, unknown>;
  if (a.type !== 'url_citation' || typeof a.url !== 'string' || a.url.length > ANSWER_MAX_URL_CHARS) return null;
  let url: URL;
  try { url = new URL(a.url); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const title = typeof a.title === 'string' && a.title.trim() !== '' ? a.title : url.hostname;
  return { title: title.slice(0, ANSWER_MAX_TITLE_CHARS), url: a.url };
}

/** Reads a Responses payload; null when it has no text answer. */
export function parseResponsesPayload(payload: unknown): ParsedAnswer | null {
  const p = payload as Record<string, any> | null;
  if (!p || !Array.isArray(p.output)) return null;
  const texts: string[] = [];
  const citations = new Map<string, AnswerCitation>();
  let searches = 0;
  for (const item of p.output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'web_search_call') {
      // An action-less call is counted: never under-bill.
      if (!item.action || item.action.type === 'search') searches += 1;
    } else if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type !== 'output_text' || typeof part.text !== 'string') continue;
        texts.push(part.text);
        for (const annotation of Array.isArray(part.annotations) ? part.annotations : []) {
          const citation = safeCitation(annotation);
          if (citation && !citations.has(citation.url) && citations.size < ANSWER_MAX_CITATIONS) citations.set(citation.url, citation);
        }
      }
    }
  }
  const content = texts.join('\n\n');
  if (content.trim() === '') return null;
  const finishReason = p.status === 'completed'
    ? 'stop'
    : p.status === 'incomplete' && p.incomplete_details?.reason === 'max_output_tokens' ? 'length' : null;
  return { content, citations: [...citations.values()], searches, finishReason };
}
