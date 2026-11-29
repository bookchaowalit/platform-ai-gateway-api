// Weekly Groq path probe: the gateway code on this commit, the production fallback settings,
// the real second-provider key, and a primary that cannot be reached. Exit 0 only when the
// fallback answers on the second provider and private data is still refused.
// Env: FALLBACK_PROBE_API_KEY (the Groq key the gateway uses). Prints no secret and no answer text.
import { AiGatewayError, generateAi } from '../api/ai_gateway.js';

const key = process.env.FALLBACK_PROBE_API_KEY?.trim();
if (!key) { console.error('FALLBACK_PROBE_API_KEY not set'); process.exit(1); }

const env: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  AI_GATEWAY_PROVIDER: 'openai-compatible',
  AI_GATEWAY_PROVIDER_NAME: 'openai',
  AI_GATEWAY_BASE_URL: 'https://primary.unreachable.invalid/v1',
  AI_GATEWAY_API_KEY: 'probe-primary-unused',
  AI_GATEWAY_MODEL: 'probe-primary-model',
  AI_GATEWAY_INPUT_USD_PER_1K: '0.01',
  AI_GATEWAY_OUTPUT_USD_PER_1K: '0.03',
  AI_GATEWAY_ERROR_COST_POLICY: 'bounded',
  AI_GATEWAY_TIMEOUT_MS: '30000',
  // Keep in step with the Railway AI_GATEWAY_FALLBACK_* variables.
  AI_GATEWAY_FALLBACK_BASE_URL: process.env.FALLBACK_PROBE_BASE_URL || 'https://api.groq.com/openai/v1',
  AI_GATEWAY_FALLBACK_API_KEY: key,
  AI_GATEWAY_FALLBACK_PROVIDER_NAME: 'groq',
  AI_GATEWAY_FALLBACK_MODEL: process.env.FALLBACK_PROBE_MODEL || 'openai/gpt-oss-120b',
  AI_GATEWAY_FALLBACK_INPUT_USD_PER_1K: '0.00015',
  AI_GATEWAY_FALLBACK_OUTPUT_USD_PER_1K: '0.00075',
  AI_GATEWAY_FALLBACK_TOKEN_PARAM: 'max_completion_tokens',
  AI_GATEWAY_FALLBACK_REASONING_EFFORT: 'omit',
};

const request = (privacy: string) => ({
  route: 'fallback-probe', prompt_version: 'gateway-v1', profile: 'fast', privacy_class: privacy,
  token_budget: 2000, max_output_tokens: 300,
  messages: [{ role: 'user', content: 'ตอบสั้น ๆ หนึ่งประโยค: วันนี้ระบบสำรองพร้อมไหม' }],
});

const problems: string[] = [];
try {
  const { response, telemetry } = await generateAi(request('internal'), env);
  const meta = telemetry.metadata as Record<string, unknown>;
  const text = response.content ?? '';
  console.log(JSON.stringify({ provider: response.provider, model: telemetry.model, fallback_used: response.fallback_used,
    primary_error_class: meta.primary_error_class, latency_ms: telemetry.latency_ms, total_tokens: telemetry.total_tokens,
    answer_chars: text.length, finish_reason: response.finish_reason, output_tokens: telemetry.output_tokens }));
  if (response.provider !== 'groq') problems.push(`answered by ${response.provider}, not groq`);
  if (response.fallback_used !== true) problems.push('fallback_used is not true');
  if (!text.trim()) problems.push('empty answer');
} catch (error) {
  problems.push(`fallback failed: ${error instanceof AiGatewayError ? `status ${error.status} ${error.message}` : String(error)}`.slice(0, 200));
}
try {
  await generateAi(request('private'), env);
  problems.push('a private request was answered on the second provider');
} catch (error) {
  if (!(error instanceof AiGatewayError && error.status === 403)) problems.push('private request failed in an unexpected way');
}
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log('fallback probe ok');
