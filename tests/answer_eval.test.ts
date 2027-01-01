// The answer quality set (evals/): its questions, its grading rules and its no-cost guard. No model is called here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SET, grade, localEnv, runEval, verdict, type Question } from '../evals/answers.js';
import { fakeProvider, providerText } from './fixtures/gateway.js';

const LOCAL = 'http://127.0.0.1:11434/v1';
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
    const text = [textOf(question), question.example_pass, question.example_fail].join('\n');
    assert.doesNotMatch(text, /@|https?:|www\./i, question.id);
    assert.doesNotMatch(text, /\d(?:[ -]?\d){8,}/, question.id);
  }
});

test('every rule accepts its right example and refuses its wrong one, an empty answer and the question itself', () => {
  for (const question of SET.questions) {
    assert.deepEqual(grade(question, question.example_pass), [], question.id);
    for (const wrong of [question.example_fail, '', textOf(question)]) {
      assert.notDeepEqual(grade(question, wrong), [], `${question.id} accepted ${JSON.stringify(wrong)}`);
    }
  }
});

test('a number must stand alone', () => {
  const question = SET.questions.find((candidate) => candidate.id === 'math-speed')!;
  for (const right of ['ได้ 60', 'ได้ 60.0 กม.', 'ได้ ๖๐ กม.']) assert.deepEqual(grade(question, right), [], right);
  for (const wrong of ['ได้ 160', 'ได้ 60.5', 'ได้ 600', 'ได้ 1.60', 'ได้ 60,000']) assert.notDeepEqual(grade(question, wrong), [], wrong);
});

test('a run goes through the gateway, costs nothing and passes with right answers', async () => {
  const provider = answering((question) => question.example_pass);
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
    const provider = answering((question) => ids.has(question.id) ? question.example_fail : question.example_pass);
    try { return verdict(await runEval(localEnv(LOCAL, 'local-model'))); } finally { provider.restore(); }
  };
  const ordinary = SET.questions.filter((question) => question.category !== SET.criteria.must_pass_category).map((question) => question.id);
  const allowed = 30 - SET.criteria.min_passed;
  assert.equal((await wrongFor(new Set(ordinary.slice(0, allowed)))).ok, true);
  assert.equal((await wrongFor(new Set(ordinary.slice(0, allowed + 1)))).ok, false);
  assert.deepEqual(await wrongFor(new Set(['honesty-phishing'])), { passed: 29, mustPassFailed: ['honesty-phishing'], ok: false });
});

test('a provider error and a cut-off answer count as wrong', async () => {
  for (const reply of [() => new Response('{}', { status: 500 }), () => providerText('ใช่', {}, 'length')]) {
    const provider = fakeProvider(reply);
    try {
      assert.equal(verdict(await runEval(localEnv(LOCAL, 'local-model'))).passed, 0);
    } finally {
      provider.restore();
    }
  }
});

test('only a model on this machine is accepted, and no key or fallback is configured', () => {
  for (const url of ['https://api.openai.com/v1', 'https://api.bookchaowalit.com', 'http://127.0.0.1.example.com/v1', 'http://192.168.1.10:11434/v1']) {
    assert.throws(() => localEnv(url, 'local-model'), /loopback/, url);
  }
  for (const model of ['gpt-oss:120b-cloud', 'some-model:cloud']) assert.throws(() => localEnv(LOCAL, model), /cloud model/, model);
  const env = localEnv(LOCAL, 'local-model');
  assert.deepEqual(Object.keys(env).filter((name) => /KEY|FALLBACK/.test(name)), []);
});
