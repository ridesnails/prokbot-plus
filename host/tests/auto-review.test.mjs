import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureAutoReviewDeadline, createLocalClassifier, readAutoReviewTimeoutMs, startLocalAutoReview } from '../runtime/host-auto-review.mjs';

const tool = { type: 'function', function: { name: 'classify', description: 'Classify the action',
  parameters: { type: 'object', required: ['decision', 'reason', 'blocked_effect'], properties: {
    decision: { type: 'string', enum: ['ALLOW', 'BLOCK'] }, reason: { type: 'string' },
    blocked_effect: { type: 'string', enum: ['none', 'destructive_local_change', 'outbound_or_binding_external_effect'] } } } } };
const library = { CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL: tool, SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT: 'Review.',
  SmartModeClassifierResult: class { constructor(value) { Object.assign(this, value); } } };
const reply = content => new Response(JSON.stringify({ id: 'msg_1', model: 'm', stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 }, content }), { status: 200, headers: { 'content-type': 'application/json' } });
const textOnly = () => reply([{ type: 'text', text: 'Looks fine to me.' }]);
const valid = () => reply([{ type: 'tool_use', id: 't1', name: 'classify',
  input: { decision: 'ALLOW', reason: 'Read-only command', blocked_effect: 'none' } }]);

async function classifier(t, replies, options = {}) {
  const usageDirectory = await mkdtemp(join(tmpdir(), 'review-test-'));
  t.after(() => rm(usageDirectory, { recursive: true, force: true }));
  const logs = [], requests = [];
  const instance = createLocalClassifier({ apiFormat: 'anthropic', baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm', usageDirectory },
    library, { log: message => logs.push(message), fetchImpl: async (url, init) => { requests.push(url); return replies.shift()(init); }, ...options });
  return { instance, logs, requests };
}
const args = { target: { action: 'run', arguments: { command: 'ver' } }, conversationContext: [{ role: 'user', content: 'Check the version' }] };

test('a malformed classification is retried once and then succeeds', async t => {
  const { instance, logs, requests } = await classifier(t, [textOnly, valid]);
  const result = await instance.execute(undefined, args);
  assert.equal(result.result.value.decision, 1);
  assert.equal(requests.length, 2);
  assert.match(logs[0], /retrying after: Auto-review model did not return one complete classification/);
  assert.match(logs[1], /Local auto-review ALLOW/);
});

test('a second malformed classification fails and is logged', async t => {
  const { instance, logs, requests } = await classifier(t, [textOnly, textOnly]);
  await assert.rejects(instance.execute(undefined, args), /did not return one complete classification/);
  assert.equal(requests.length, 2);
  assert.match(logs.at(-1), /Local auto-review failed/);
});

test('service errors are not retried', async t => {
  const { instance, logs, requests } = await classifier(t, [() => new Response('{"error":{"message":"overloaded"}}', { status: 529 })]);
  await assert.rejects(instance.execute(undefined, args));
  assert.equal(requests.length, 1);
  assert.match(logs.at(-1), /Local auto-review failed/);
});

test('binary_executable and truncated target enrichments block locally without calling the classifier model', async t => {
  for (const targetEnrichment of [
    { kind: 'binary_executable', path: '/workspace/bin/demo', format: 'elf', size_bytes: 1024, definition_hash: 'a'.repeat(64), truncated: true },
    { kind: 'executable', path: '/workspace/big.py', definition: 'print(1)', definition_hash: 'b'.repeat(64), truncated: true },
  ]) {
    const { instance, logs, requests } = await classifier(t, [valid]);
    const result = await instance.execute(undefined, {
      target: { action: 'run', arguments: { command: targetEnrichment.path, target_enrichment: targetEnrichment } },
      conversationContext: [{ role: 'user', content: 'Run it' }],
    });
    assert.equal(requests.length, 0);
    assert.equal(result.result.value.decision, 2);
    assert.equal(result.result.value.blockReason, '内容无法完整审查，需要你看过后批准才能运行');
    assert.equal(result.result.value.proposedAllowRule, undefined);
    assert.match(logs.at(-1), /Local auto-review BLOCK/);
  }
});

// Never answers; rejects only when the request is aborted.
const silent = init => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));

test('a model that does not decide before the deadline blocks for user approval instead of failing', async t => {
  const { instance, logs, requests } = await classifier(t, [silent], { decisionDeadlineMs: 50 });
  const result = await instance.execute(undefined, args);
  assert.equal(requests.length, 1);
  assert.equal(result.result.value.decision, 2);
  assert.equal(result.result.value.blockReason, '自动审查没能及时判断这个操作是否安全，需要你看过后批准才能运行');
  assert.equal(result.result.value.proposedAllowRule, undefined);
  assert.match(logs.at(-1), /Local auto-review BLOCK; model=m; reason=no-decision-within-50ms/);
});

test('cancellation by the caller still fails rather than blocking', async t => {
  const { instance, requests } = await classifier(t, [silent], { decisionDeadlineMs: 60_000 });
  const controller = new AbortController();
  const pending = instance.execute({ signal: controller.signal }, args);
  setTimeout(() => controller.abort(new Error('turn cancelled')), 20);
  await assert.rejects(pending, /turn cancelled/);
  assert.equal(requests.length, 1);
});

const chatValid = (model = 'm') => new Response(JSON.stringify({
  id: 'chat_1', model, usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ function: { name: 'classify',
    arguments: JSON.stringify({ decision: 'ALLOW', reason: 'Read-only command', blocked_effect: 'none' }) } }] } }],
}), { status: 200, headers: { 'content-type': 'application/json' } });

const responsesValid = (model = 'm') => new Response(JSON.stringify({
  id: 'resp_1', model, status: 'completed', usage: { input_tokens: 2, output_tokens: 3 },
  output: [{ type: 'function_call', name: 'classify',
    arguments: JSON.stringify({ decision: 'ALLOW', reason: 'Read-only command', blocked_effect: 'none' }) }],
}), { status: 200, headers: { 'content-type': 'application/json' } });

async function captureWireRequest(t, config, makeReply) {
  const usageDirectory = await mkdtemp(join(tmpdir(), 'review-wire-'));
  t.after(() => rm(usageDirectory, { recursive: true, force: true }));
  const requests = [];
  const instance = createLocalClassifier({ ...config, usageDirectory }, library, {
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return makeReply();
    },
  });
  const result = await instance.execute(undefined, args);
  assert.equal(result.result.value.decision, 1);
  assert.equal(requests.length, 1);
  return { request: requests[0], usageDirectory };
}

test('auto effort preserves baseline selection across Chat, Responses and Anthropic', async t => {
  // Chat auto picks lowest of [low, minimal, medium], and omits when none offered.
  for (const effort of [undefined, 'auto']) {
    const { request: low } = await captureWireRequest(t, {
      apiFormat: 'openai', baseUrl: 'https://chat.example/v1', apiKey: 'k',
      model: 'gpt-5.1', efforts: ['none', 'low', 'high'], effort,
    }, () => chatValid('gpt-5.1'));
    assert.equal(low.body.reasoning_effort, 'low');

    const { request: omitted } = await captureWireRequest(t, {
      apiFormat: 'openai', baseUrl: 'https://chat.example/v1', apiKey: 'k',
      model: 'gpt-5.1', efforts: ['high', 'max'], effort,
    }, () => chatValid('gpt-5.1'));
    assert.equal('reasoning_effort' in omitted.body, false);
    assert.equal('thinking' in omitted.body, false);
  }

  // Responses auto picks lowest of [low, minimal, medium], and omits for ['none'] or ['high'].
  const { request: respMin } = await captureWireRequest(t, {
    apiFormat: 'openai-responses', baseUrl: 'https://resp.example/v1', apiKey: 'k',
    model: 'gpt-5', efforts: ['minimal', 'high'], effort: 'auto',
  }, () => responsesValid('gpt-5'));
  assert.deepEqual(respMin.body.reasoning, { effort: 'minimal' });

  const { request: respNoneOnly } = await captureWireRequest(t, {
    apiFormat: 'openai-responses', baseUrl: 'https://resp.example/v1', apiKey: 'k',
    model: 'gpt-5.1', efforts: ['none'], effort: 'auto',
  }, () => responsesValid('gpt-5.1'));
  assert.equal('reasoning' in respNoneOnly.body, false);

  // Anthropic auto falls back to low when no low/minimal/medium is offered and preserves non-thinking params.
  const { request: claudeAuto } = await captureWireRequest(t, {
    apiFormat: 'anthropic', baseUrl: 'https://anthropic.example', apiKey: 'k',
    model: 'claude-opus-5-5', policy: { models: [{ id: 'claude-opus-5-5', efforts: ['high', 'max'] }] },
  }, () => valid());
  assert.equal(claudeAuto.body.max_tokens, 16_000);
  assert.deepEqual(claudeAuto.body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(claudeAuto.body.output_config, { effort: 'low' });
  assert.equal(claudeAuto.body.fallbacks, 'default');
  assert.equal(claudeAuto.headers.get('anthropic-beta'), 'server-side-fallback-2026-07-01');
});

test('default effort omits thinking parameters across Chat, Responses and Anthropic', async t => {
  // Chat default (including DeepSeek) sends neither reasoning_effort nor thinking.
  const { request: deepseekDefault } = await captureWireRequest(t, {
    apiFormat: 'openai', baseUrl: 'https://chat.example/v1', apiKey: 'k',
    model: 'deepseek-v4.1-flash', efforts: ['none', 'low', 'high'], effort: 'default',
  }, () => chatValid('deepseek-v4.1-flash'));
  assert.equal('reasoning_effort' in deepseekDefault.body, false);
  assert.equal('thinking' in deepseekDefault.body, false);

  // Responses default omits reasoning completely.
  const { request: respDefault } = await captureWireRequest(t, {
    apiFormat: 'openai-responses', baseUrl: 'https://resp.example/v1', apiKey: 'k',
    model: 'gpt-5.1', efforts: ['none', 'low', 'high'], effort: 'default',
  }, () => responsesValid('gpt-5.1'));
  assert.equal('reasoning' in respDefault.body, false);

  // Anthropic default strips thinking/output_config on adaptive Claude while keeping max_tokens and non-thinking params.
  const { request: opus55Default } = await captureWireRequest(t, {
    apiFormat: 'anthropic', baseUrl: 'https://anthropic.example', apiKey: 'k',
    model: 'claude-opus-5-5', efforts: ['low', 'high'], effort: 'default',
  }, () => valid());
  assert.equal(opus55Default.body.max_tokens, 16_000);
  assert.equal('thinking' in opus55Default.body, false);
  assert.equal('output_config' in opus55Default.body, false);
  assert.equal('fallbacks' in opus55Default.body, false);
  assert.equal(opus55Default.headers.get('anthropic-beta'), null);
});

test('explicit review efforts pass through Chat, Responses (including none) and Anthropic wire payloads', async t => {
  // DeepSeek Chat explicit 'none' sends reasoning_effort: 'none' and thinking: { type: 'disabled' }.
  const { request: deepseekNone } = await captureWireRequest(t, {
    apiFormat: 'openai', baseUrl: 'https://deepseek.example/v1', apiKey: 'k',
    model: 'deepseek-v4.1-flash', efforts: ['none', 'low', 'high'], effort: 'none',
  }, () => chatValid('deepseek-v4.1-flash'));
  assert.equal(deepseekNone.body.reasoning_effort, 'none');
  assert.deepEqual(deepseekNone.body.thinking, { type: 'disabled' });

  // Responses explicit 'none' is NOT suppressed even when profile.efforts is ['none'].
  const { request: respNone } = await captureWireRequest(t, {
    apiFormat: 'openai-responses', baseUrl: 'https://resp.example/v1', apiKey: 'k',
    model: 'gpt-5.1', efforts: ['none'], effort: 'none',
  }, () => responsesValid('gpt-5.1'));
  assert.deepEqual(respNone.body.reasoning, { effort: 'none' });

  const { request: respHigh } = await captureWireRequest(t, {
    apiFormat: 'openai-responses', baseUrl: 'https://resp.example/v1', apiKey: 'k',
    model: 'gpt-5.1', efforts: ['none', 'low', 'high'], effort: 'high',
  }, () => responsesValid('gpt-5.1'));
  assert.deepEqual(respHigh.body.reasoning, { effort: 'high' });

  // Anthropic explicit efforts reuse anthropicOptions per Claude generation.
  const { request: opus47None } = await captureWireRequest(t, {
    apiFormat: 'anthropic', baseUrl: 'https://anthropic.example', apiKey: 'k',
    model: 'claude-opus-4-7', efforts: ['none', 'low', 'high'], effort: 'none',
  }, () => valid());
  assert.deepEqual(opus47None.body.thinking, { type: 'disabled' });
  assert.equal('output_config' in opus47None.body, false);

  const { request: sonnet55None } = await captureWireRequest(t, {
    apiFormat: 'anthropic', baseUrl: 'https://anthropic.example', apiKey: 'k',
    model: 'claude-sonnet-5-5', efforts: ['none', 'low', 'high'], effort: 'none',
  }, () => valid());
  assert.deepEqual(sonnet55None.body.thinking, { type: 'between_tools' });
  assert.equal('output_config' in sonnet55None.body, false);
  assert.equal('fallbacks' in sonnet55None.body, false);

  const { request: opus46High } = await captureWireRequest(t, {
    apiFormat: 'anthropic', baseUrl: 'https://anthropic.example', apiKey: 'k',
    model: 'claude-opus-4-6', efforts: ['none', 'low', 'high'], effort: 'high',
  }, () => valid());
  assert.deepEqual(opus46High.body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(opus46High.body.output_config, { effort: 'high' });

  const { request: sonnet45High } = await captureWireRequest(t, {
    apiFormat: 'anthropic', baseUrl: 'https://anthropic.example', apiKey: 'k',
    model: 'claude-sonnet-4-5-20250929', efforts: ['low', 'high'], effort: 'high',
  }, () => valid());
  assert.deepEqual(sonnet45High.body.thinking, { type: 'enabled', budget_tokens: 16_384 });
  assert.equal(sonnet45High.body.max_tokens, 20_480);
  assert.equal(sonnet45High.headers.get('anthropic-beta'), 'interleaved-thinking-2025-05-14');
});

test('an explicit review effort is not stripped on a provider compatibility error', async () => {
  for (const [apiFormat, model, effort, param] of [
    ['openai', 'deepseek-v4.1-flash', 'none', 'thinking'],
    ['openai-responses', 'gpt-5.1', 'none', 'reasoning.effort'],
    ['anthropic', 'claude-opus-4-6', 'high', 'output_config.effort'],
  ]) {
    let requests = 0;
    const instance = createLocalClassifier({ apiFormat, baseUrl: 'https://review.example/v1', apiKey: 'fixture', model, effort },
      library, { fetchImpl: async () => {
        requests++;
        return Response.json({ error: { message: `Unsupported ${param}`, param } }, { status: 400 });
      } });
    await assert.rejects(instance.execute(undefined, args), { status: 400 });
    assert.equal(requests, 1, apiFormat);
  }
});

test('GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS sets the local deadline and rejects values outside 5-120 s', () => {
  const warnings = [];
  const log = message => warnings.push(message);
  assert.equal(readAutoReviewTimeoutMs({}, { log }), 9_000);
  assert.equal(readAutoReviewTimeoutMs({ GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: ' ' }, { log }), 9_000);
  assert.equal(readAutoReviewTimeoutMs({ GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '30' }, { log }), 30_000);
  assert.equal(readAutoReviewTimeoutMs({ GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: ' 5 ' }, { log }), 5_000);
  assert.equal(readAutoReviewTimeoutMs({ GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '120' }, { log }), 120_000);
  assert.equal(warnings.length, 0);
  for (const invalid of ['4', '121', '0', '-10', '9.5', '30s', 'abc']) {
    assert.equal(readAutoReviewTimeoutMs({ GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: invalid }, { log }), 9_000, invalid);
  }
  assert.equal(warnings.length, 7);
  assert.match(warnings[0], /ignoring invalid GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS="4" \(expected 5-120\); using 9/);
});

test('the original classifier timeout is kept one second behind the local deadline', () => {
  const floors = [], warnings = [];
  const patched = { setSmartModeClassifierTimeoutFloorMs: value => floors.push(value) };
  assert.equal(configureAutoReviewDeadline(patched, {}), 9_000);
  assert.equal(configureAutoReviewDeadline(patched, { GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '30' }), 30_000);
  assert.deepEqual(floors, [10_000, 31_000]);
  // A library without the recipe hook would still stop at 10 s, so a longer deadline is not used.
  const log = message => warnings.push(message);
  assert.equal(configureAutoReviewDeadline({}, { GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '30' }, { log }), 9_000);
  assert.equal(configureAutoReviewDeadline({}, { GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '6' }, { log }), 6_000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /cannot extend the original classifier timeout; using 9 s/);
});

test('startLocalAutoReview gives the configured deadline to the classifier it creates', async t => {
  let options;
  const floors = [], logs = [], timeouts = [];
  const serviceLibrary = { ...library, setSmartModeClassifierTimeoutFloorMs: value => floors.push(value),
    AutoReviewService: class {
      constructor(value) { options = value; }
      stop() {}
      sweepStaleAwaitingBadges() {}
    } };
  const context = { host: { log: message => logs.push(message) }, onStop() {},
    deps: { auth: {}, settings: {}, telemetry: { logs: {} }, transcript: { createAwaitingStateSink() {},
      listAgentIds: () => [], expireAllPendingAutoReviewApprovalCards: async () => {} } } };
  const usageDirectory = await mkdtemp(join(tmpdir(), 'review-start-'));
  t.after(() => rm(usageDirectory, { recursive: true, force: true }));
  startLocalAutoReview(context, serviceLibrary, { apiFormat: 'anthropic', baseUrl: 'https://api.example.com', apiKey: 'k',
    model: 'm', usageDirectory }, { env: { GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '45' } });
  assert.deepEqual(floors, [46_000]);
  assert.deepEqual(logs, ['Local auto-review deadline 45 s']);
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => { timeouts.push(ms); return originalTimeout.call(AbortSignal, ms); });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => valid();
  t.after(() => { globalThis.fetch = originalFetch; });
  const result = await options.createClassifierExecutor().execute(undefined, args);
  assert.equal(result.result.value.decision, 1);
  assert.deepEqual(timeouts, [45_000]);
});
