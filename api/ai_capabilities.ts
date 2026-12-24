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

import { PROFILE_DEFAULT_OUTPUT } from './ai_gateway.js';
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
  | 'privacy' | 'commercial_use' | 'units' | 'no_price' | 'over_max_usd' | 'budget' | 'not_requested';

const UNITS = ['image', 'second', 'run', 'request'] as const;
type PriceUnit = (typeof UNITS)[number];

interface CapabilityPrice {
  unit: PriceUnit;
  usd: number;
  minimum_usd?: number;
  /** The real price depends on size, frames or steps: usd is an example, never an estimate. */
  varies?: boolean;
  source: string;
}

/** The only amounts an option can make: a clip of 5 or 10 seconds, a sound of 1 to 30. */
interface CapabilityLimits { allowed?: number[]; min?: number; max?: number }

interface RegistryOption {
  executor: 'local' | 'external';
  provider: string;
  model: string;
  tool: string;
  settings?: Record<string, string>;
  quality: number;
  licence: string;
  commercial_use: 'yes' | 'check';
  price?: CapabilityPrice;
  limits?: CapabilityLimits;
  /** Settings only the caller can fill in, with what to put there. */
  needs?: Record<string, string>;
  /** The amount is the length of the caller's own file: a paid plan must be told it. */
  units_from_file?: boolean;
  metadata_only?: boolean;
  note?: string;
}

interface RegistryTask {
  label: string;
  /** What a plan counts. */
  unit: PriceUnit;
  gateway?: 'text' | 'media-image' | 'media-video' | 'transcription-routing';
  options: Record<string, RegistryOption>;
}

export interface CapabilityRegistry {
  schema_version: string;
  updated_at: string;
  /** Gateway text models known to take images; any other is not offered for vision. */
  vision_models: string[];
  /** Never read an image. generateAi does not try such a fallback with one. */
  text_only_models: string[];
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
  /** The settings that make the tool run this model and not its default one. */
  settings?: Record<string, string>;
  /** Gateway profile (executor gateway, text). */
  variant?: string;
  /** Gateway path (executor gateway). */
  endpoint?: string;
  requires_scope?: string;
  quality: number;
  licence?: string;
  commercial_use: 'yes' | 'check';
  unit: PriceUnit;
  limits?: CapabilityLimits;
  needs?: Record<string, string>;
  units_from_file?: boolean;
  /** What POST /api/ai/media/requests takes in `models`. */
  model_id?: string;
  price: CapabilityPrice | null;
  /** Data classes a gateway provider takes (executor gateway, media). */
  privacy_classes?: string[];
  note?: string;
}

/** Live facts of the gateway's own routes, passed in so this module stays pure. */
export interface GatewayFacts {
  env: NodeJS.ProcessEnv;
  text: { configured: boolean; provider: string; models: Record<string, string | null>; default_token_budget: number; max_output_tokens: number; own_rates: Record<string, { input: number; output: number }>; fallback_models: Record<string, string | null> };
  media: {
    configured: boolean;
    models: Array<{ id: string; kind: 'image' | 'video'; provider: string; provider_model: string; enabled: boolean; provider_on: boolean; max_usd: number | null; max_n: number; seconds: number[]; privacy_classes: string[] }>;
  };
}

export interface CapabilityCaller {
  scopes: readonly string[];
  /** Would the gateway's budgets admit this much more now? No when they are unset or unreadable. */
  affords: (kind: 'text' | 'media', usd: number) => boolean;
}

export class CapabilityError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ID = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SETTING = /^[A-Z][A-Z0-9_]*$/;
// The request check counts 4 characters as one; the runner reserves one for each byte, up to 3 bytes a character.
const INPUT_BYTES_FACTOR = 12;
const GATEWAY_KINDS = new Set(['text', 'media-image', 'media-video', 'transcription-routing']);

function limitsValid(limits: unknown): boolean {
  const amount = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x > 0;
  if (!isObject(limits) || Object.keys(limits).some((k) => !['allowed', 'min', 'max'].includes(k))) return false;
  if (limits.allowed !== undefined) return Array.isArray(limits.allowed) && limits.allowed.length > 0 && limits.allowed.every(amount);
  return amount(limits.min) && amount(limits.max) && Number(limits.min) <= Number(limits.max);
}

/** Shape check of the registry; every problem names the entry. Empty = usable. */
export function validateCapabilityRegistry(registry: unknown): string[] {
  const problems: string[] = [];
  if (!isObject(registry) || !isObject(registry.tasks)) return ['registry is malformed'];
  if (registry.schema_version !== AI_CAPABILITY_REGISTRY_SCHEMA) problems.push('schema_version is not supported');
  if (!Array.isArray(registry.vision_models) || !registry.vision_models.every((m) => typeof m === 'string' && m !== '')) problems.push('vision_models is malformed');
  if (!Array.isArray(registry.text_only_models) || !registry.text_only_models.every((m) => typeof m === 'string' && m !== '')) problems.push('text_only_models is malformed');
  const seen = new Set<string>();
  for (const [task, entry] of Object.entries(registry.tasks)) {
    if (!isObject(entry) || typeof entry.label !== 'string' || !isObject(entry.options)) {
      problems.push(`task ${task}: is malformed`);
      continue;
    }
    if (!UNITS.includes(entry.unit as PriceUnit)) problems.push(`task ${task}: unit is unknown`);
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
      if (option.settings !== undefined && !(isObject(option.settings)
        && Object.entries(option.settings).every(([k, v]) => SETTING.test(k) && typeof v === 'string' && v !== ''))) problems.push(`${at}: settings is malformed`);
      if (option.needs !== undefined && !(isObject(option.needs)
        && Object.entries(option.needs).every(([k, v]) => SETTING.test(k) && typeof v === 'string' && v !== ''))) problems.push(`${at}: needs is malformed`);
      if (option.units_from_file !== undefined && typeof option.units_from_file !== 'boolean') problems.push(`${at}: units_from_file is malformed`);
      if (option.limits !== undefined && !limitsValid(option.limits)) problems.push(`${at}: limits is malformed`);
      const price = option.price;
      if (option.executor === 'local' && price !== undefined) problems.push(`${at}: a local option has no price`);
      if (option.executor === 'external') {
        const ok = isObject(price) && UNITS.includes(price.unit as PriceUnit) && typeof price.source === 'string' && price.source !== ''
          && typeof price.usd === 'number' && Number.isFinite(price.usd) && price.usd > 0
          && (price.minimum_usd === undefined || (typeof price.minimum_usd === 'number' && Number.isFinite(price.minimum_usd) && price.minimum_usd > 0))
          && (price.varies === undefined || typeof price.varies === 'boolean')
          && price.unit === entry.unit;
        if (!ok) problems.push(`${at}: a paid option needs a price above 0 in the task's unit, with its source`);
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

/**
 * The most one text request within the default limit can be charged, counted the way the runner
 * reserves it (bytes, not characters / 4). A failed first try can be billed before the fallback
 * runs, so both are counted.
 */
function textPrice(facts: GatewayFacts, profile: string, notTried: string[] = []): CapabilityPrice | null {
  const { env } = facts;
  const limit = facts.text.default_token_budget;
  const most = (input: number, output: number) => (limit * (INPUT_BYTES_FACTOR * input + output)) / 1000;
  const source = 'gateway rate cards, the most a request within the default limit can cost';
  // SPEC-004: a caller's own model has its own rates and no fallback.
  const own = Object.hasOwn(facts.text.own_rates, profile) ? facts.text.own_rates[profile] : undefined;
  if (own) return { unit: 'request', usd: round(most(own.input, own.output)), source };
  const input = rate(env.AI_GATEWAY_INPUT_USD_PER_1K);
  const output = rate(env.AI_GATEWAY_OUTPUT_USD_PER_1K);
  if (input === null || output === null) return null;
  // As the runner: an unset fallback rate is the main one; a bad one is never guessed.
  const other = (raw: string | undefined, main: number) => ((raw || '').trim() === '' ? main : rate(raw));
  const otherInput = other(env.AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K, input);
  const otherOutput = other(env.AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K, output);
  if (otherInput === null || otherOutput === null) return null;
  // An image is never sent to a fallback that cannot read it (generateAi), so that try costs nothing.
  const second = facts.text.fallback_models[profile];
  const fallback = second && !notTried.includes(second) ? most(otherInput, otherOutput) : 0;
  return { unit: 'request', usd: round(most(input, output) + fallback), source };
}

function round(value: number): number {
  return Math.ceil(value * 1_000_000 - 1e-6) / 1_000_000;
}

function gatewayOptions(task: string, entry: RegistryTask, facts: GatewayFacts, registry: CapabilityRegistry): CapabilityOption[] {
  if (entry.gateway === 'text') {
    const quality = { fast: 1, balanced: 2, quality: 3 } as const;
    const priceOf = (profile: string) => textPrice(facts, profile, task === 'vision' ? registry.text_only_models : []);
    // Both the model and the fallback it may be sent on to must be known: one that reads images, or one that is skipped.
    const seesImages = (profile: string, model: string) => {
      const second = Object.hasOwn(facts.text.own_rates, profile) ? null : facts.text.fallback_models[profile];
      return registry.vision_models.includes(model)
        && (!second || registry.vision_models.includes(second) || registry.text_only_models.includes(second));
    };
    // As parseRequest: a profile whose usual answer length is over the limits is refused unless the caller sets its own.
    const runs = (profile: keyof typeof quality) => PROFILE_DEFAULT_OUTPUT[profile] <= facts.text.max_output_tokens
      && PROFILE_DEFAULT_OUTPUT[profile] < facts.text.default_token_budget;
    const choices: Array<{ model: string; profile: keyof typeof quality }> = [];
    for (const profile of ['fast', 'balanced', 'quality'] as const) {
      const model = facts.text.models[profile];
      if (model && (task !== 'vision' || seesImages(profile, model))) choices.push({ model, profile });
    }
    if (choices.length === 0 && !facts.text.configured) choices.push({ model: 'unset', profile: 'balanced' });
    return choices.map(({ model, profile }) => ({
      id: `gateway-${task === 'vision' ? 'vision' : 'text'}-${profile}`, executor: 'gateway', provider: facts.text.provider, model, variant: profile,
      state: facts.text.configured && runs(profile) ? 'ready' : 'not_configured', endpoint: '/api/ai/generate', requires_scope: 'ai:generate',
      quality: quality[profile], commercial_use: 'yes', unit: entry.unit, price: priceOf(profile),
    }));
  }
  if (entry.gateway === 'media-image' || entry.gateway === 'media-video') {
    const kind = entry.gateway === 'media-image' ? 'image' : 'video';
    return facts.media.models.filter((m) => m.kind === kind).map((m) => ({
      id: `gateway-${m.id}`, executor: 'gateway', provider: m.provider, model: m.provider_model, model_id: m.id,
      state: !m.enabled || !m.provider_on ? 'disabled' : facts.media.configured ? 'ready' : 'not_configured',
      endpoint: '/api/ai/media/requests', requires_scope: `ai:${kind}`, quality: 3, commercial_use: 'yes', privacy_classes: m.privacy_classes, unit: entry.unit,
      limits: kind === 'image' ? { min: 1, max: m.max_n } : { allowed: m.seconds },
      price: m.max_usd === null ? null : { unit: kind === 'image' ? 'image' : 'second', usd: m.max_usd, source: 'media registry, highest enabled size' },
    }));
  }
  if (entry.gateway === 'transcription-routing') {
    return [{
      id: 'gateway-transcription-routing', executor: 'gateway', provider: 'by language', model: 'by language', state: 'metadata_only',
      endpoint: '/api/media/route', requires_scope: 'ai:generate', quality: 3, commercial_use: 'check', unit: entry.unit, price: null,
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
    ...(o.settings ? { settings: o.settings } : {}),
    state: o.metadata_only ? 'metadata_only' : o.executor === 'local' ? 'caller_reported' : external.has(o.provider) ? 'ready' : 'disabled',
    quality: o.quality, licence: o.licence, commercial_use: o.commercial_use,
    unit: entry.unit, ...(o.limits ? { limits: o.limits } : {}), ...(o.needs ? { needs: o.needs } : {}),
    ...(o.units_from_file ? { units_from_file: true } : {}), price: o.price ?? null,
    ...(o.note ? { note: o.note } : {}),
  }));
  return [...listed, ...gatewayOptions(task, entry, facts, registry)];
}

export function capabilitySnapshot(facts: GatewayFacts, registry: CapabilityRegistry = DEFAULT_CAPABILITY_REGISTRY): Record<string, unknown> {
  const tasks = Object.entries(registry.tasks).map(([id, entry]) => {
    const options = capabilityOptions(id, facts, registry);
    const usable = options.filter((o) => o.state === 'ready' || o.state === 'caller_reported');
    return {
      task: id,
      label: entry.label,
      unit: entry.unit,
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
  /** Left out: the smallest amount each option makes. */
  units?: number;
  max_usd: number;
  /** The caller's own count of the whole job, for the one option it names. */
  estimate_usd?: number;
  privacy_class: 'public' | 'internal' | 'private' | 'restricted';
  commercial: boolean;
  installed: string[];
}

const PLAN_FIELDS = new Set(['task', 'policy', 'option', 'units', 'max_usd', 'estimate_usd', 'privacy_class', 'commercial', 'installed']);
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
  const units = body.units;
  if (units !== undefined && (typeof units !== 'number' || !Number.isFinite(units) || units <= 0 || units > 100_000)) throw bad('units must be a number above 0');
  const maxUsd = body.max_usd ?? 0;
  if (typeof maxUsd !== 'number' || !Number.isFinite(maxUsd) || maxUsd < 0 || maxUsd > 100) throw bad('max_usd must be 0 to 100');
  const estimate = body.estimate_usd;
  if (estimate !== undefined && (policy !== 'custom' || typeof estimate !== 'number' || !Number.isFinite(estimate) || estimate <= 0 || estimate > 1000)) {
    throw bad('estimate_usd goes with policy custom and must be above 0');
  }
  const privacy = body.privacy_class ?? 'private';
  if (!PRIVACY.includes(privacy as (typeof PRIVACY)[number])) throw bad('privacy_class is invalid');
  if (body.commercial !== undefined && typeof body.commercial !== 'boolean') throw bad('commercial must be true or false');
  const installed = body.installed ?? [];
  if (!Array.isArray(installed) || installed.length > 200 || !installed.every((x) => typeof x === 'string' && ID.test(x))) throw bad('installed must be a list of option ids');
  return {
    task: body.task, policy: policy as CapabilityPolicy, ...(body.option !== undefined ? { option: body.option as string } : {}),
    ...(units !== undefined ? { units: units as number } : {}), max_usd: maxUsd, ...(estimate !== undefined ? { estimate_usd: estimate as number } : {}), privacy_class: privacy as CapabilityPlanInput['privacy_class'], commercial: body.commercial === true,
    installed: installed as string[],
  };
}

/** What the job costs, or null when nobody has counted it. `counted`: the caller's own estimate. */
export function estimateUsd(option: CapabilityOption, units: number, counted?: number): number | null {
  if (option.executor === 'local') return 0;
  if (!option.price) return null;
  if (option.price.varies) return counted === undefined ? null : round(Math.max(counted, option.price.minimum_usd ?? 0));
  // A price we can count ourselves: the caller's own count can only raise it.
  if (counted !== undefined && option.executor === 'external') units = Math.max(units, counted / option.price.usd);
  return round(Math.max(option.price.usd * units, option.price.minimum_usd ?? 0));
}

/** Can the tool make that amount? Half a picture or half a training run it cannot. */
function unitsFit(o: CapabilityOption, units: number): boolean {
  if (o.unit !== 'second' && !Number.isInteger(units)) return false;
  if (o.limits?.allowed) return o.limits.allowed.includes(units);
  return units >= (o.limits?.min ?? 0) && units <= (o.limits?.max ?? Number.POSITIVE_INFINITY);
}

/** The amount asked for, or the smallest one this option makes. */
function unitsOf(o: CapabilityOption, input: CapabilityPlanInput): number {
  return input.units ?? (o.limits?.allowed ? Math.min(...o.limits.allowed) : o.limits?.min ?? 1);
}

function skipReason(o: CapabilityOption, input: CapabilityPlanInput, caller: CapabilityCaller): CapabilitySkip | null {
  if (input.policy === 'custom' && o.id !== input.option) return 'not_requested';
  if (o.state === 'metadata_only') return 'metadata_only';
  if (input.policy === 'local_only' && o.executor !== 'local') return 'policy';
  if (o.state === 'disabled' || o.state === 'not_configured') return o.state;
  if (!unitsFit(o, unitsOf(o, input))) return 'units';
  if (o.executor === 'local') {
    if (!input.installed.includes(o.id)) return 'not_installed';
  } else {
    if (!(o.privacy_classes ?? ['public', 'internal']).includes(input.privacy_class)
      || input.privacy_class === 'private' || input.privacy_class === 'restricted') return 'privacy';
    if (o.requires_scope && !caller.scopes.includes(o.requires_scope)) return 'scope';
  }
  if (input.commercial && o.commercial_use !== 'yes') return 'commercial_use';
  if (o.executor === 'local') return null;
  if (o.units_from_file && input.units === undefined && input.estimate_usd === undefined) return 'no_price';
  const usd = estimateUsd(o, unitsOf(o, input), input.estimate_usd);
  if (usd === null) return 'no_price';
  // A paid route always needs an explicit allowance, even when its estimate rounds to nothing.
  if (input.max_usd <= 0 || usd > input.max_usd) return 'over_max_usd';
  if (o.executor === 'gateway' && !caller.affords(o.endpoint === '/api/ai/generate' ? 'text' : 'media', usd)) return 'budget';
  return null;
}

/** economy: cheapest; balanced: good enough (quality 2+) then cheapest; premium: best then cheapest. */
function compare(input: CapabilityPlanInput) {
  const { policy } = input;
  const cost = (o: CapabilityOption) => estimateUsd(o, unitsOf(o, input), input.estimate_usd) ?? Number.POSITIVE_INFINITY;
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
  fits.sort(compare(input));
  const view = (o: CapabilityOption) => ({
    option: o.id, executor: o.executor, provider: o.provider, model: o.model,
    ...(o.tool ? { tool: o.tool } : {}), ...(o.settings ? { settings: o.settings } : {}), ...(o.needs ? { needs: o.needs } : {}), ...(o.model_id ? { model_id: o.model_id } : {}), ...(o.variant ? { variant: o.variant } : {}), ...(o.endpoint ? { endpoint: o.endpoint } : {}),
    units: unitsOf(o, input), unit: o.unit, estimated_usd: estimateUsd(o, unitsOf(o, input), input.estimate_usd), commercial_use: o.commercial_use, ...(o.licence ? { licence: o.licence } : {}),
  });
  return {
    contract: AI_CAPABILITIES_CONTRACT,
    registry_updated_at: registry.updated_at,
    task: input.task,
    policy: input.policy,
    max_usd: input.max_usd,
    status: fits.length ? 'selected' : options.length ? 'no_option' : 'unsupported',
    selected: fits.length ? view(fits[0]) : null,
    // Each one fits max_usd by itself, not after another: a failed try can be billed, so plan again with what is left.
    alternatives: fits.slice(1).map(view),
    skipped,
  };
}
