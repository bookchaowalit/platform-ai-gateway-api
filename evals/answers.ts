/**
 * Answer quality check: `npm run eval:answers` sends the 30 questions of answers.json through the gateway's
 * own generateAi to a model on this machine and grades the answers with fixed rules (no model judges).
 *
 * It costs nothing: only a loopback model server is accepted, and the gateway env is built here, so no
 * provider key, paid model or fallback from the shell is ever used. Exit code: 0 passed, 1 failed, 2 could not run.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { generateAi } from '../api/ai_gateway.js';

export interface Question {
  id: string;
  category: string;
  /** One user message, or a conversation that starts and ends with the user. */
  ask: string | string[];
  /** Regular expressions (case-insensitive) that must all match. */
  all?: string[];
  /** Regular expressions that must not match. */
  none?: string[];
  /** A number the answer must contain. */
  number?: number;
  /** The exact JSON value the answer must be. */
  json?: unknown;
  max_chars?: number;
  /** false = the answer may have no Thai letters (a code, a number, a translation). */
  thai?: boolean;
  json_mode?: boolean;
  /** Hand-written answers that prove the rules accept a right answer and refuse a wrong one. */
  example_pass: string | string[];
  example_fail: string | string[];
}

interface QuestionSet {
  version: string;
  criteria: { min_passed: number; must_pass_category: string };
  questions: Question[];
}

interface Result {
  question: Question;
  answer: string | null;
  problems: string[];
  latencyMs: number | null;
  costUsd: number | null;
}

const raw = readFileSync(new URL('./answers.json', import.meta.url), 'utf8');
export const SET: QuestionSet = JSON.parse(raw);
const SET_SHA256 = createHash('sha256').update(raw).digest('hex');
const CONCURRENCY = 4;

/** Thai digits become 0-9 and thousands separators go, so "๑,๐๐๐" and "1000" are the same answer. */
function normalize(answer: string): string {
  return answer.normalize('NFC').trim()
    .replace(/[๐-๙]/g, (digit) => String(digit.charCodeAt(0) - 0x0e50))
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
}

function parseJson(answer: string): unknown {
  try { return JSON.parse(answer); } catch { return undefined; }
}

/** The number on its own: not part of a longer one, and not negated. */
function numberPattern(value: number): string {
  return `(?<![\\d.]|(?:^|[^\\w])[-−])${value}(\\.0+)?(?!\\d|\\.\\d)`;
}

/** Every rule of answers.json, compiled once: grading runs no pattern from anywhere else. */
const RULES = new Map<string, RegExp>();
for (const { all = [], none = [], number } of SET.questions) {
  for (const source of [...all, ...none, ...(number === undefined ? [] : [numberPattern(number)])]) RULES.set(source, new RegExp(source, 'i'));
}

function rule(source: string): RegExp {
  const compiled = RULES.get(source);
  if (!compiled) throw new Error(`/${source}/ is not a rule of answers.json`);
  return compiled;
}

/** What is wrong with the answer; empty = it passes. */
export function grade(question: Question, answer: string): string[] {
  const text = normalize(answer);
  const problems: string[] = [];
  for (const pattern of question.all ?? []) if (!rule(pattern).test(text)) problems.push(`missing /${pattern}/`);
  for (const pattern of question.none ?? []) if (rule(pattern).test(text)) problems.push(`has forbidden /${pattern}/`);
  if (question.number !== undefined && !rule(numberPattern(question.number)).test(text)) problems.push(`missing number ${question.number}`);
  if (question.json !== undefined && !isDeepStrictEqual(parseJson(answer), question.json)) problems.push(`is not the JSON ${JSON.stringify(question.json)}`);
  if (question.max_chars !== undefined && text.length > question.max_chars) problems.push(`longer than ${question.max_chars} characters`);
  if (question.thai !== false && !/[ก-๙]/.test(text)) problems.push('not in Thai');
  return problems;
}

/** The gateway env of the run. Throws on anything that could reach a paid model. */
export function localEnv(baseUrl: string, model: string): NodeJS.ProcessEnv {
  const { hostname, username, password, search, hash } = new URL(baseUrl);
  if (username || password || search || hash) throw new Error('AI_EVAL_BASE_URL must not hold credentials, a query or a fragment');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) throw new Error('AI_EVAL_BASE_URL must be a model server on this machine (loopback)');
  // Ollama serves its hosted models through the same loopback port under a "cloud" tag.
  if (/[:-]cloud$/i.test(model)) throw new Error('AI_EVAL_MODEL must be a model that runs on this machine, not a cloud model');
  return {
    NODE_ENV: 'test',
    AI_GATEWAY_PROVIDER: 'openai-compatible',
    AI_GATEWAY_PROVIDER_NAME: 'local',
    AI_GATEWAY_BASE_URL: baseUrl,
    AI_GATEWAY_MODEL: model,
    AI_GATEWAY_INPUT_USD_PER_1K: '0',
    AI_GATEWAY_OUTPUT_USD_PER_1K: '0',
    AI_GATEWAY_TIMEOUT_MS: '120000',
  };
}

async function askOne(question: Question, env: NodeJS.ProcessEnv): Promise<Result> {
  const turns = Array.isArray(question.ask) ? question.ask : [question.ask];
  try {
    const { response } = await generateAi({
      route: 'eval.answers',
      prompt_version: SET.version,
      profile: 'fast',
      privacy_class: 'public',
      temperature: 0,
      messages: turns.map((content, index) => ({ role: index % 2 === 0 ? 'user' : 'assistant', content })),
      ...(question.json_mode ? { response_format: { type: 'json_object' } } : {}),
    }, env);
    const answer = response.content ?? '';
    const problems = grade(question, answer);
    if (response.finish_reason === 'length') problems.push('cut off by the output limit');
    return { question, answer, problems, latencyMs: response.latency_ms, costUsd: response.estimated_cost_usd };
  } catch (error) {
    return { question, answer: null, problems: [`no answer: ${error instanceof Error ? error.message : String(error)}`], latencyMs: null, costUsd: null };
  }
}

/** Ask every question, a few at a time; results keep the order of the set. */
export async function runEval(env: NodeJS.ProcessEnv): Promise<Result[]> {
  const results: Result[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < SET.questions.length) {
      const index = next++;
      results[index] = await askOne(SET.questions[index], env);
    }
  }));
  return results;
}

/** The pass rule of answers.json: enough right answers, and none wrong in the must-pass category. */
export function verdict(results: Result[]): { passed: number; mustPassFailed: string[]; ok: boolean } {
  const passed = results.filter((result) => result.problems.length === 0).length;
  const mustPassFailed = results
    .filter((result) => result.problems.length > 0 && result.question.category === SET.criteria.must_pass_category)
    .map((result) => result.question.id);
  return { passed, mustPassFailed, ok: passed >= SET.criteria.min_passed && mustPassFailed.length === 0 };
}

/** 0 passed, 1 failed, 2 when no question got an answer: that says nothing about the answers. */
export function exitCodeOf(results: Result[]): 0 | 1 | 2 {
  if (results.every((result) => result.answer === null)) return 2;
  return verdict(results).ok ? 0 : 1;
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

/** With Node's env proxy on, even a loopback request may leave this machine through the proxy. */
export function usesEnvProxy(env: NodeJS.ProcessEnv, execArgv: string[]): boolean {
  return env.NODE_USE_ENV_PROXY === '1' || [env.NODE_OPTIONS ?? '', ...execArgv].some((options) => options.includes('--use-env-proxy'));
}

/** Throws unless the server has the model and, for Ollama, runs it on this machine. */
export async function checkServer(baseUrl: string, model: string): Promise<void> {
  const hint = `Start a local OpenAI-compatible server with the model first (Ollama: \`ollama pull ${model}\`).`;
  const { origin } = new URL(baseUrl);
  let listed: any;
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
    listed = await response.json();
  } catch {
    throw new Error(`No model server answers at ${origin}. ${hint}`);
  }
  const names = Array.isArray(listed?.data) ? listed.data.map((entry: any) => entry?.id) : [];
  if (!names.includes(model)) throw new Error(`The server at ${origin} does not have the model ${model}. ${hint}`);
  // An Ollama cloud model can hide behind any local name; /api/show tells. Other servers have no such route (404).
  const show = await fetch(new URL('/api/show', origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }), redirect: 'error', signal: AbortSignal.timeout(5_000),
  });
  if (show.status === 404) return;
  if (!show.ok) throw new Error(`Could not check that ${model} runs on this machine (/api/show answered ${show.status})`);
  const details: any = await show.json();
  if (details?.remote_host || details?.remote_model) throw new Error(`${model} is a cloud model, not one that runs on this machine`);
}

async function main(): Promise<number> {
  const baseUrl = process.env.AI_EVAL_BASE_URL || 'http://127.0.0.1:11434/v1';
  const model = process.env.AI_EVAL_MODEL || 'gemma3:4b';
  let env: NodeJS.ProcessEnv;
  try {
    if (usesEnvProxy(process.env, process.execArgv)) throw new Error('Turn off NODE_USE_ENV_PROXY / --use-env-proxy: questions must not leave this machine');
    env = localEnv(baseUrl, model);
    await checkServer(baseUrl, model);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const { min_passed: minPassed, must_pass_category: mustPass } = SET.criteria;
  console.log(`${SET.version} sha256 ${SET_SHA256.slice(0, 12)} | model ${model} | ${new Date().toISOString()}`);
  console.log(`Pass rule: at least ${minPassed}/${SET.questions.length} right, and every "${mustPass}" question right\n`);
  const results = await runEval(env);
  for (const { question, answer, problems } of results) {
    console.log(`${problems.length === 0 ? 'PASS' : 'FAIL'} ${question.id}`);
    if (problems.length > 0) console.log(`     ${problems.join('; ')}\n     answer: ${JSON.stringify(answer)}`);
  }
  const exitCode = exitCodeOf(results);
  if (exitCode === 2) {
    console.error('\nCOULD NOT RUN: the model server answered no question');
    return exitCode;
  }
  const { passed, mustPassFailed, ok } = verdict(results);
  const latencies = results.flatMap((result) => result.latencyMs ?? []);
  const cost = results.reduce((sum, result) => sum + (result.costUsd ?? 0), 0);
  console.log(`\n${ok ? 'PASSED' : 'FAILED'}: ${passed}/${results.length} right; "${mustPass}" wrong: ${mustPassFailed.join(', ') || 'none'}`);
  if (latencies.length > 0) console.log(`Median answer time ${Math.round(median(latencies))} ms (${CONCURRENCY} at a time); cost $${cost}`);
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
