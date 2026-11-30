/**
 * SPEC-003 Cloudflare Workers AI images adapter (`env.AI.run`, e.g. @cf/black-forest-labs/flux-1-schnell).
 *
 * Runs through the Worker's AI binding (`[ai] binding = "AI"` in wrangler.toml), so there is no API key:
 * the binding bills the Cloudflare account the worker is deployed to. Sends only `prompt` and an allow-listed
 * integer `steps` from the registry's param map; negative_prompt, seed and every other field are dropped
 * (the model's input schema rejects unknown fields). The model returns one base64 image per call (JPEG in
 * Cloudflare's examples); the adapter reports the format it finds by magic bytes and the worker refuses
 * it unless it is the requested one (the registry lists only jpeg for flux, so routing never asks png).
 *
 * Errors become fixed AdapterError codes; provider text never leaves this function. The binding throws
 * plain errors with no documented class, so: a recognised refusal means nothing ran or was billed
 * (`charged: false`): bad input, safety filter and auth/permission/4xx are final; rate or
 * daily-allocation limits (and 429) stay `provider_error`, retryable. Anything else is an unknown
 * outcome (`provider_error`, reservation settled), as openai.ts does for a 5xx.
 * There is no idempotency key, so supportsIdempotency is false (§4.7 rule 4).
 */

import { AdapterError, type AdapterJob, type AdapterOutput, type MediaAdapter } from './worker.js';

export interface AiBindingLike {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

const TIMEOUT_MS = 120_000;
const MAX_PROMPT_CHARS = 2_048;
const MAX_STEPS = 8;

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value.replace(/^data:image\/[a-z]+;(?:charset=[^;,]+;)?base64,/, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sniffFormat(bytes: Uint8Array): AdapterOutput['format'] | undefined {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'webp';
  return undefined;
}

class AdapterTimeout extends Error {}

/** Classify a thrown binding error without letting its text out. */
function classify(error: unknown): AdapterError {
  const status = Number((error as { status?: unknown } | null)?.status);
  const text = error instanceof Error ? error.message : String(error ?? '');
  // A 5xx may come after the model ran: unknown outcome, charged conservatively (as openai.ts), whatever the text says.
  if (Number.isInteger(status) && status >= 500) return new AdapterError('provider_error');
  if (error instanceof AdapterTimeout) return new AdapterError('timeout');
  // Safety refusals (Workers AI 3030 "NSFW") are content_policy: final, no fallback, not charged.
  if (/nsfw|3030|safety|content policy|unsafe|moderation/i.test(text)) return new AdapterError('content_policy', false);
  if (/invalid input|input validation|validation error|required properties|must not have additional|3010|5006/i.test(text)) {
    return new AdapterError('invalid_input', false);
  }
  // Rate and daily-allocation limits refuse the call before it runs: nothing billed, and retryable,
  // so a `single` request may fall back to the next model.
  if (/rate limit|too many requests|capacity|daily free allocation|neurons|3036|3040/i.test(text)) return new AdapterError('provider_error', false);
  if (status === 429 || status === 408) return new AdapterError('provider_error', false);
  // Auth, permission, unknown model and other 4xx: a final refusal, not retried on another model.
  if (/unauthori[sz]ed|forbidden|not authorized|no such model|model not found|10000|7003/i.test(text)
    || (Number.isInteger(status) && status >= 400 && status < 500)) return new AdapterError('provider_rejected', false);
  return new AdapterError('provider_error');
}

export function createWorkersAiImagesAdapter(options: { ai: AiBindingLike; timeoutMs?: number }): MediaAdapter {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  return {
    supportsIdempotency: false,
    async submit(job: AdapterJob) {
      if (job.kind !== 'image') throw new AdapterError('invalid_input', false);
      // One image per call; the registry caps max_n at 1 for this adapter's models.
      if ((job.payload.n ?? 1) !== 1) throw new AdapterError('invalid_input', false);
      const prompt = job.payload.prompt;
      if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > MAX_PROMPT_CHARS) throw new AdapterError('invalid_input', false);
      const inputs: Record<string, unknown> = { prompt };
      const steps = job.mapped_params.steps;
      if (steps !== undefined) {
        if (!Number.isInteger(steps) || (steps as number) < 1 || (steps as number) > MAX_STEPS) throw new AdapterError('invalid_input', false);
        inputs.steps = steps;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let result: unknown;
      try {
        result = await Promise.race([
          options.ai.run(job.provider_model, inputs),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new AdapterTimeout()), timeoutMs); }),
        ]);
      } catch (error) {
        throw classify(error);
      } finally {
        if (timer) clearTimeout(timer);
      }
      const image = (result as { image?: unknown } | null | undefined)?.image;
      if (typeof image !== 'string' || image.length === 0) throw new AdapterError('invalid_response');
      let bytes: Uint8Array;
      try {
        bytes = decodeBase64(image);
      } catch {
        throw new AdapterError('invalid_response');
      }
      const format = sniffFormat(bytes);
      if (!format) throw new AdapterError('invalid_response');
      return { kind: 'sync' as const, outputs: [{ bytes, format }] };
    },
  };
}
