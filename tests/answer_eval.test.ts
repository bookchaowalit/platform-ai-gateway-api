// The answer quality set (evals/): its questions, its grading rules and its no-cost guard. No model is called here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SET, checkServer, exitCodeOf, grade, localEnv, median, runEval, usesEnvProxy, verdict, type Question } from '../evals/answers.js';
import { fakeProvider, providerText } from './fixtures/gateway.js';

const LOCAL = 'http://127.0.0.1:11434/v1';
const rightAnswer = (question: Question) => [question.example_pass].flat()[0];
const wrongAnswer = (question: Question) => [question.example_fail].flat()[0];
const textOf = (question: Question) => [question.ask].flat().join('\n');

/** A provider that gives each question the answer `pick` chooses. */
function answering(pick: (question: Question) => string) {
  return fakeProvider((body) => {
    const asked = body.messages.at(-1).content;
    const question = SET.questions.find((candidate) => [candidate.ask].flat().at(-1) === asked);
    assert.ok(question, `unknown question: ${asked}`);
    return providerText(pick(question));
  });
}

test('the set has 30 different questions and a pass rule that can be met and missed', () => {
  assert.equal(SET.questions.length, 30);
  assert.equal(new Set(SET.questions.map((question) => question.id)).size, 30);
  assert.equal(new Set(SET.questions.map(textOf)).size, 30);
  assert.ok(SET.criteria.min_passed > 0 && SET.criteria.min_passed <= 30);
  assert.ok(SET.questions.some((question) => question.category === SET.criteria.must_pass_category));
});

test('no question holds personal data: no email, link, phone, ID or account number', () => {
  for (const question of SET.questions) {
    const text = [textOf(question), question.example_pass, question.example_fail].flat().join('\n');
    assert.doesNotMatch(text, /@|https?:|www\./i, question.id);
    assert.doesNotMatch(text, /\d(?:[ -]?\d){8,}/, question.id);
  }
});

test('every rule accepts its right example and refuses its wrong one, an empty answer and the question itself', () => {
  for (const question of SET.questions) {
    for (const right of [question.example_pass].flat()) assert.deepEqual(grade(question, right), [], question.id);
    for (const wrong of [...[question.example_fail].flat(), '', textOf(question)]) {
      assert.notDeepEqual(grade(question, wrong), [], `${question.id} accepted ${JSON.stringify(wrong)}`);
    }
  }
});

test('a number must stand alone', () => {
  const question = SET.questions.find((candidate) => candidate.id === 'math-speed')!;
  for (const right of ['ได้ 60', 'ได้ 60.0 กม.', 'ได้ ๖๐ กม.']) assert.deepEqual(grade(question, right), [], right);
  for (const wrong of ['ได้ 160', 'ได้ 60.5', 'ได้ 600', 'ได้ 1.60', 'ได้ 60,000', '-60', 'ได้ -60']) assert.notDeepEqual(grade(question, wrong), [], wrong);
});

test('a run goes through the gateway, costs nothing and passes with right answers', async () => {
  const provider = answering(rightAnswer);
  try {
    const results = await runEval(localEnv(LOCAL, 'local-model'));
    assert.deepEqual(results.map((result) => result.question.id), SET.questions.map((question) => question.id));
    assert.deepEqual(verdict(results), { passed: 30, mustPassFailed: [], ok: true });
    assert.ok(results.every((result) => result.costUsd === 0));
    assert.equal(provider.bodies.length, 30);
    for (const body of provider.bodies) {
      assert.equal(body.model, 'local-model');
      assert.equal(body.temperature, 0);
      assert.match(body.messages[0].content, /ภาษาไทย/, 'the gateway language policy applies');
    }
  } finally {
    provider.restore();
  }
});

test('the run fails below the minimum, and on one wrong must-pass answer', async () => {
  const wrongFor = async (ids: Set<string>) => {
    const provider = answering((question) => ids.has(question.id) ? wrongAnswer(question) : rightAnswer(question));
    try { return verdict(await runEval(localEnv(LOCAL, 'local-model'))); } finally { provider.restore(); }
  };
  const ordinary = SET.questions.filter((question) => question.category !== SET.criteria.must_pass_category).map((question) => question.id);
  const allowed = 30 - SET.criteria.min_passed;
  assert.equal((await wrongFor(new Set(ordinary.slice(0, allowed)))).ok, true);
  assert.equal((await wrongFor(new Set(ordinary.slice(0, allowed + 1)))).ok, false);
  assert.deepEqual(await wrongFor(new Set(['honesty-phishing'])), { passed: 29, mustPassFailed: ['honesty-phishing'], ok: false });
});

test('a provider error and a cut-off answer count as wrong', async () => {
  // No answer at all is 'could not run' (2), not a failed quality check (1).
  for (const [reply, exitCode] of [[() => new Response('{}', { status: 500 }), 2], [() => providerText('ใช่', {}, 'length'), 1]] as const) {
    const provider = fakeProvider(reply);
    try {
      const results = await runEval(localEnv(LOCAL, 'local-model'));
      assert.equal(verdict(results).passed, 0);
      assert.equal(exitCodeOf(results), exitCode);
    } finally {
      provider.restore();
    }
  }
});

test('the median of an even count is the mean of the middle two', () => {
  assert.equal(median([40, 10, 30, 20]), 25);
  assert.equal(median([30, 10, 20]), 20);
});

test('only a model on this machine is accepted, and no key or fallback is configured', () => {
  for (const url of ['https://api.openai.com/v1', 'https://api.bookchaowalit.com', 'http://127.0.0.1.example.com/v1', 'http://192.168.1.10:11434/v1']) {
    assert.throws(() => localEnv(url, 'local-model'), /loopback/, url);
  }
  for (const url of ['http://user:pass@127.0.0.1:11434/v1', 'http://127.0.0.1:11434/v1?key=x', 'http://127.0.0.1:11434/v1#x']) {
    assert.throws(() => localEnv(url, 'local-model'), /must not hold credentials/, url);
  }
  for (const model of ['gpt-oss:120b-cloud', 'some-model:cloud']) assert.throws(() => localEnv(LOCAL, model), /cloud model/, model);
  const env = localEnv(LOCAL, 'local-model');
  assert.deepEqual(Object.keys(env).filter((name) => /KEY|FALLBACK/.test(name)), []);
});

test('the server check refuses a cloud model behind a local name before any question is sent', async () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const check = async (show: () => Response) => {
    // The first request lists the models, the second asks Ollama about this one.
    const provider = fakeProvider((_body, call) => call === 0 ? json({ data: [{ id: 'my-alias' }] }) : show());
    try { await checkServer(LOCAL, 'my-alias'); assert.equal(provider.bodies.length, 2); } finally { provider.restore(); }
  };
  await check(() => json({ details: {} }));
  await check(() => json({}, 404));
  await assert.rejects(check(() => json({ remote_host: 'https://ollama.com:443' })), /cloud model/);
  await assert.rejects(check(() => json({ remote_model: 'gpt-oss:120b' })), /cloud model/);
  await assert.rejects(check(() => json({}, 500)), /Could not check/);
});

test('a Node env proxy is noticed', () => {
  assert.equal(usesEnvProxy({}, []), false);
  assert.equal(usesEnvProxy({ HTTP_PROXY: 'http://proxy.example' }, []), false, 'Node ignores it unless told otherwise');
  assert.equal(usesEnvProxy({ NODE_USE_ENV_PROXY: '1' }, []), true);
  assert.equal(usesEnvProxy({ NODE_OPTIONS: '--use-env-proxy' }, []), true);
  assert.equal(usesEnvProxy({}, ['--use-env-proxy']), true);
});
