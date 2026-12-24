/**
 * SPEC-007: what every AI task can run on, and which option a caller should use.
 *
 * `capabilitySnapshot` lists the options per task with their real state. `planCapability` picks one
 * by policy. Both are metadata only: nothing here calls a provider, reserves money or starts a job.
 * The caller runs the selected option itself (the gateway's own endpoints, or its local tool).
 *
 * Fail closed: a paid option needs its provider switched on here AND a caller max_usd that covers a
 * known price; a local option needs the caller to say it is installed. No choice is ever replaced by
 * a paid one the caller did not allow.
 */

import registryJson from '../platform/ai-capability-registry.json' with { type: 'json' };

export const AI_CAPABILITIES_CONTRACT = 'solo-empire.ai-capabilities.v1' as const;
export const AI_CAPABILITY_REGISTRY_SCHEMA = 'solo-empire.ai-capability-registry.v1' as const;

export const CAPABILITY_POLICIES = ['local_only', 'economy', 'balanced', 'premium', 'custom'] as const;
export type CapabilityPolicy = (typeof CAPABILITY_POLICIES)[number];
export type CapabilityExecutor = 'gateway' | 'local' | 'external';
export type CapabilityState =
  | 'ready' // the gateway can run it now for a caller with the scope
  | 'caller_reported' // runs on the caller's machine: only the caller knows whether it is installed
  | 'disabled' // known, switched off here
  | 'not_configured' // the gateway route exists, its settings do not
  | 'metadata_only'; // listed, never planned
export type CapabilitySkip =
  | 'policy' | 'metadata_only' | 'not_installed' | 'disabled' | 'not_configured' | 'scope'
  | 'privacy' | 'commercial_use' | 'no_price' | 'over_max_usd' | 'budget' | 'not_requested';

const UNITS = ['image', 'second', 'run', 'request'] as const;
type PriceUnit = (typeof UNITS)[number];

interface CapabilityPrice { unit: PriceUnit; usd: number; minimum_usd?: number; source: string }

interface RegistryOption {
  executor: 'local' | 'external';
  provider: string;
  model: string;
  tool: string;
  variant?: string;
  quality: number;
  licence: string;
  commercial_use: 'yes' | 'check';
  price?: CapabilityPrice;
  metadata_only?: boolean;
  note?: string;
}

interface RegistryTask {
  label: string;
  gateway?: 'text' | 'media-image' | 'media-video' | 'transcription-routing';
  options: Record<string, RegistryOption>;
}

export interface CapabilityRegistry {
  schema_version: string;
  updated_at: string;
  tasks: Record<string, RegistryTask>;
}

export const DEFAULT_CAPABILITY_REGISTRY = registryJson as unknown as CapabilityRegistry;

export interface CapabilityOption {
  id: string;
  executor: CapabilityExecutor;
  provider: string;
  model: string;
  state: CapabilityState;
  /** Local tool of the caller's production engine (executor local and external). */
  tool?: string;
  variant?: string;
  /** Gateway path (executor gateway). */
  endpoint?: string;
  requires_scope?: string;
  quality: number;
  licence?: string;
  commercial_use: 'yes' | 'check';
  price: CapabilityPrice | null;
  note?: string;
}

/** Live facts of the gateway's own routes, passed in so this module stays pure. */
export interface GatewayFacts {
  env: NodeJS.ProcessEnv;
  text: { configured: boolean; provider: string; models: Record<string, string | null>; default_token_budget: number; own_models: boolean };
  media: {
    configured: boolean;
    models: Array<{ id: string; kind: 'image' | 'video'; provider: string; provider_model: string; enabled: boolean; provider_on: boolean; max_usd: number | null }>;
  };
}

export interface CapabilityCaller {
  scopes: readonly string[];
  /** Money left in the gateway's monthly budget; 0 when it is unset, unreadable or used up. */
  gatewayBudgetUsd: number;
}

export class CapabilityError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ID = /^[a-z0-9][a-z0-9-]{1,63}$/;
const GATEWAY_KINDS = new Set(['text', 'media-image', 'media-video', 'transcription-routing']);

/** Shape check of the registry; every problem names the entry. Empty = usable. */
export function validateCapabilityRegistry(registry: unknown): string[] {
  const problems: string[] = [];
  if (!isObject(registry) || !isObject(registry.tasks)) return ['registry is malformed'];
  if (registry.schema_version !== AI_CAPABILITY_REGISTRY_SCHEMA) problems.push('schema_version is not supported');
  const seen = new Set<string>();
  for (const [task, entry] of Object.entries(registry.tasks)) {
    if (!isObject(entry) || typeof entry.label !== 'string' || !isObject(entry.options)) {
      problems.push(`task ${task}: is malformed`);
      continue;
    }
    if (entry.gateway !== undefined && !GATEWAY_KINDS.has(String(entry.gateway))) problems.push(`task ${task}: gateway is unknown`);
    for (const [id, option] of Object.entries(entry.options)) {
      const at = `option ${id}`;
      if (!ID.test(id) || seen.has(id)) problems.push(`${at}: id is invalid or used twice`);
      seen.add(id);
      if (!isObject(option)) { problems.push(`${at}: is malformed`); continue; }
      if (option.executor !== 'local' && option.executor !== 'external') problems.push(`${at}: executor is invalid`);
      for (const field of ['provider', 'model', 'tool', 'licence']) {
        if (typeof option[field] !== 'string' || option[field] === '') problems.push(`${at}: ${field} is missing`);
      }
      if (![1, 2, 3].includes(option.quality as number)) problems.push(`${at}: quality must be 1, 2 or 3`);
      if (option.commercial_use !== 'yes' && option.commercial_use !== 'check') problems.push(`${at}: commercial_use is invalid`);
      const price = option.price;
      if (option.executor === 'local' && price !== undefined) problems.push(`${at}: a local option has no price`);
      if (option.executor === 'external') {
        const ok = isObject(price) && UNITS.includes(price.unit as PriceUnit) && typeof price.source === 'string' && price.source !== ''
          && typeof price.usd === 'number' && Number.isFinite(price.usd) && price.usd > 0
          && (price.minimum_usd === undefined || (typeof price.minimum_usd === 'number' && Number.isFinite(price.minimum_usd) && price.minimum_usd > 0));
        if (!ok) problems.push(`${at}: a paid option needs a price above 0 with its source`);
      }
    }
  }
  return problems;
}

function names(raw: string | undefined): Set<string> {
  return new Set((raw || '').split(',').map((x) => x.trim()).filter(Boolean));
}

function rate(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** The most one text request with the default token budget can cost, on either provider. */
function textPrice(facts: GatewayFacts): CapabilityPrice | null {
  const { env } = facts;
  // A caller with its own model (SPEC-004) has its own rates: unknown here, so never guessed.
  if (facts.text.own_models) return null;
  const main = [rate(env.AI_GATEWAY_INPUT_USD_PER_1K), rate(env.AI_GATEWAY_OUTPUT_USD_PER_1K)];
  if (main.some((x) => x === null)) return null;
  const other = [rate(env.AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K), rate(env.AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K)];
  const highest = Math.max(...[...main, ...other].filter((x): x is number => x !== null));
  return { unit: 'request', usd: round((highest * facts.text.default_token_budget) / 1000), source: 'gateway rate cards at the default token budget' };
}

function round(value: number): number {
  return Math.ceil(value * 1_000_000 - 1e-6) / 1_000_000;
}

function gatewayOptions(task: string, entry: RegistryTask, facts: GatewayFacts): CapabilityOption[] {
  if (entry.gateway === 'text') {
    const price = textPrice(facts);
    const quality = { fast: 1, balanced: 2, quality: 3 } as const;
    // Profiles that map to one model are one choice; the highest profile names it.
    const byModel = new Map<string, keyof typeof quality>();
    for (const profile of ['fast', 'balanced', 'quality'] as const) {
      const model = facts.text.models[profile];
      if (model) byModel.set(model, profile);
    }
    if (byModel.size === 0) byModel.set('unset', 'balanced');
    return [...byModel].map(([model, profile]) => ({
      id: `gateway-${task === 'vision' ? 'vision' : 'text'}-${profile}`, executor: 'gateway', provider: facts.text.provider, model, variant: profile,
      state: facts.text.configured ? 'ready' : 'not_configured', endpoint: '/api/ai/generate', requires_scope: 'ai:generate',
      quality: quality[profile], commercial_use: 'yes', price,
    }));
  }
  if (entry.gateway === 'media-image' || entry.gateway === 'media-video') {
    const kind = entry.gateway === 'media-image' ? 'image' : 'video';
    return facts.media.models.filter((m) => m.kind === kind).map((m) => ({
      id: `gateway-${m.id}`, executor: 'gateway', provider: m.provider, model: m.provider_model,
      state: !m.enabled || !m.provider_on ? 'disabled' : facts.media.configured ? 'ready' : 'not_configured',
      endpoint: '/api/ai/media/requests', requires_scope: `ai:${kind}`, quality: 3, commercial_use: 'yes',
      price: m.max_usd === null ? null : { unit: kind === 'image' ? 'image' : 'second', usd: m.max_usd, source: 'media registry, highest enabled size' },
    }));
  }
  if (entry.gateway === 'transcription-routing') {
    return [{
      id: 'gateway-transcription-routing', executor: 'gateway', provider: 'by language', model: 'by language', state: 'metadata_only',
      endpoint: '/api/media/route', requires_scope: 'ai:generate', quality: 3, commercial_use: 'check', price: null,
      note: 'names the best speech-to-text service for a file; the gateway does not transcribe',
    }];
  }
  return [];
}

export function capabilityOptions(task: string, facts: GatewayFacts, registry: CapabilityRegistry = DEFAULT_CAPABILITY_REGISTRY): CapabilityOption[] {
  const entry = registry.tasks[task];
  const external = names(facts.env.AI_CAPABILITY_EXTERNAL_PROVIDERS);
  const listed = Object.entries(entry.options).map(([id, o]): CapabilityOption => ({
    id, executor: o.executor, provider: o.provider, model: o.model, tool: o.tool,
    ...(o.variant ? { variant: o.variant } : {}),
    state: o.metadata_only ? 'metadata_only' : o.executor === 'local' ? 'caller_reported' : external.has(o.provider) ? 'ready' : 'disabled',
    quality: o.quality, licence: o.licence, commercial_use: o.commercial_use, price: o.price ?? null,
    ...(o.note ? { note: o.note } : {}),
  }));
  return [...listed, ...gatewayOptions(task, entry, facts)];
}

export function capabilitySnapshot(facts: GatewayFacts, registry: CapabilityRegistry = DEFAULT_CAPABILITY_REGISTRY): Record<string, unknown> {
  const tasks = Object.entries(registry.tasks).map(([id, entry]) => {
    const options = capabilityOptions(id, facts, registry);
    const usable = options.filter((o) => o.state === 'ready' || o.state === 'caller_reported');
    return {
      task: id,
      label: entry.label,
      // supported: something can run it; listed: only switched-off or listed options; unsupported: nothing at all.
      support: usable.length ? 'supported' : options.length ? 'listed' : 'unsupported',
      options,
    };
  });
  return { contract: AI_CAPABILITIES_CONTRACT, registry_updated_at: registry.updated_at, policies: CAPABILITY_POLICIES, tasks };
}

export interface CapabilityPlanInput {
  task: string;
  policy: CapabilityPolicy;
  option?: string;
  units: number;
  max_usd: number;
  privacy_class: 'public' | 'internal' | 'private' | 'restricted';
  commercial: boolean;
  installed: string[];
}

const PLAN_FIELDS = new Set(['task', 'policy', 'option', 'units', 'max_usd', 'privacy_class', 'commercial', 'installed']);
const PRIVACY = ['public', 'internal', 'private', 'restricted'] as const;

export function parseCapabilityPlan(body: unknown, registry: CapabilityRegistry = DEFAULT_CAPABILITY_REGISTRY): CapabilityPlanInput {
  const bad = (message: string) => new CapabilityError('invalid_request', message);
  if (!isObject(body)) throw bad('body must be an object');
  if (Object.keys(body).some((key) => !PLAN_FIELDS.has(key))) throw bad('body has an unknown field');
  if (typeof body.task !== 'string' || !Object.hasOwn(registry.tasks, body.task)) throw new CapabilityError('unknown_task', 'task is unknown');
  const policy = body.policy ?? 'local_only';
  if (!CAPABILITY_POLICIES.includes(policy as CapabilityPolicy)) throw bad('policy is invalid');
  if (body.option !== undefined && (typeof body.option !== 'string' || !ID.test(body.option))) throw bad('option is invalid');
  if ((policy === 'custom') !== (body.option !== undefined)) throw bad('option goes with policy custom, and custom needs it');
  const units = body.units ?? 1;
  if (typeof units !== 'number' || !Number.isFinite(units) || units <= 0 || units > 100_000) throw bad('units must be a number above 0');
  const maxUsd = body.max_usd ?? 0;
  if (typeof maxUsd !== 'number' || !Number.isFinite(maxUsd) || maxUsd < 0 || maxUsd > 100) throw bad('max_usd must be 0 to 100');
  const privacy = body.privacy_class ?? 'private';
  if (!PRIVACY.includes(privacy as (typeof PRIVACY)[number])) throw bad('privacy_class is invalid');
  if (body.commercial !== undefined && typeof body.commercial !== 'boolean') throw bad('commercial must be true or false');
  const installed = body.installed ?? [];
  if (!Array.isArray(installed) || installed.length > 200 || !installed.every((x) => typeof x === 'string' && ID.test(x))) throw bad('installed must be a list of option ids');
  return {
    task: body.task, policy: policy as CapabilityPolicy, ...(body.option !== undefined ? { option: body.option as string } : {}),
    units, max_usd: maxUsd, privacy_class: privacy as CapabilityPlanInput['privacy_class'], commercial: body.commercial === true,
    installed: installed as string[],
  };
}

export function estimateUsd(option: CapabilityOption, units: number): number | null {
  if (option.executor === 'local') return 0;
  if (!option.price) return null;
  return round(Math.max(option.price.usd * units, option.price.minimum_usd ?? 0));
}

function skipReason(o: CapabilityOption, input: CapabilityPlanInput, caller: CapabilityCaller): CapabilitySkip | null {
  if (input.policy === 'custom' && o.id !== input.option) return 'not_requested';
  if (o.state === 'metadata_only') return 'metadata_only';
  if (input.policy === 'local_only' && o.executor !== 'local') return 'policy';
  if (o.state === 'disabled' || o.state === 'not_configured') return o.state;
  if (o.executor === 'local') {
    if (!input.installed.includes(o.id)) return 'not_installed';
  } else {
    if (input.privacy_class !== 'public' && input.privacy_class !== 'internal') return 'privacy';
    if (o.requires_scope && !caller.scopes.includes(o.requires_scope)) return 'scope';
  }
  if (input.commercial && o.commercial_use !== 'yes') return 'commercial_use';
  if (o.executor === 'local') return null;
  const usd = estimateUsd(o, input.units);
  if (usd === null) return 'no_price';
  // A paid route always needs an explicit allowance, even when its estimate rounds to nothing.
  if (input.max_usd <= 0 || usd > input.max_usd) return 'over_max_usd';
  if (o.executor === 'gateway' && (caller.gatewayBudgetUsd <= 0 || usd > caller.gatewayBudgetUsd)) return 'budget';
  return null;
}

/** economy: cheapest; balanced: good enough (quality 2+) then cheapest; premium: best then cheapest. */
function compare(policy: CapabilityPolicy, units: number) {
  const cost = (o: CapabilityOption) => estimateUsd(o, units) ?? Number.POSITIVE_INFINITY;
  return (a: CapabilityOption, b: CapabilityOption): number => {
    const byCost = cost(a) - cost(b);
    const byQuality = b.quality - a.quality;
    if (policy === 'premium') return byQuality || byCost;
    if (policy === 'balanced') return (Number(b.quality >= 2) - Number(a.quality >= 2)) || byCost || byQuality;
    return byCost || byQuality;
  };
}

export function planCapability(
  input: CapabilityPlanInput, facts: GatewayFacts, caller: CapabilityCaller, registry: CapabilityRegistry = DEFAULT_CAPABILITY_REGISTRY,
): Record<string, unknown> {
  const options = capabilityOptions(input.task, facts, registry);
  if (input.option !== undefined && !options.some((o) => o.id === input.option)) {
    throw new CapabilityError('unknown_option', 'option is not one of this task');
  }
  const skipped: Array<{ option: string; reason: CapabilitySkip }> = [];
  const fits: CapabilityOption[] = [];
  for (const option of options) {
    const reason = skipReason(option, input, caller);
    if (reason) skipped.push({ option: option.id, reason });
    else fits.push(option);
  }
  fits.sort(compare(input.policy, input.units));
  const view = (o: CapabilityOption) => ({
    option: o.id, executor: o.executor, provider: o.provider, model: o.model,
    ...(o.tool ? { tool: o.tool } : {}), ...(o.variant ? { variant: o.variant } : {}), ...(o.endpoint ? { endpoint: o.endpoint } : {}),
    estimated_usd: estimateUsd(o, input.units), commercial_use: o.commercial_use, ...(o.licence ? { licence: o.licence } : {}),
  });
  return {
    contract: AI_CAPABILITIES_CONTRACT,
    registry_updated_at: registry.updated_at,
    task: input.task,
    policy: input.policy,
    max_usd: input.max_usd,
    status: fits.length ? 'selected' : options.length ? 'no_option' : 'unsupported',
    selected: fits.length ? view(fits[0]) : null,
    // Each one passed the same limits, so a caller may use the next when the first fails.
    alternatives: fits.slice(1).map(view),
    skipped,
  };
}
