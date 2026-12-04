import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMMAND_ENTRY_PREFIX, chatCommand, withChatCommands, withCommandHistoryFilter, withoutCommandEchoes,
} from '../runtime/chat-commands.mjs';

const AGENT = '7bbf2710-6f8d-4393-a952-7c6392719ff6';
const GROUP = '0c7f0f4e-2a51-4f43-9f43-1c0d8a5f3e11';

// Shapes follow the d0a4baa TranscriptManager: sessions, roster, sessionStore,
// acceptanceLedger (admitSend / recordPending / markAccepted) and runLifecycle.
const HELLO = { kind: 'message', id: 't1u', role: 'user', content: '你好' };

function fixture({ onScreen = true, running = false, history = [HELLO], durable = true } = {}) {
  const calls = [], entries = [...history];
  class PromptAcceptanceDigestMismatchError extends Error {}
  const library = { PromptAcceptanceDigestMismatchError };
  const session = { id: AGENT, db: {
    getTranscriptEntries: () => [...entries],
    appendTranscriptEntry(entry) { calls.push({ type: 'db-append', entry }); if (durable) entries.push(entry); return durable; },
  } };
  const records = new Map();
  const tm = {
    listAgentsSync: () => [{ id: AGENT, name: 'Bot', isGroup: false }, { id: GROUP, name: 'Room', isGroup: true }],
    sessions: {
      activeSession: onScreen ? session : { id: 'other' },
      inMemoryTranscriptAgentId: onScreen ? AGENT : 'other',
      resolveBackgroundSession: async id => { calls.push({ type: 'resolve', id }); return session; },
    },
    appendEntry(entry, options) {
      calls.push({ type: 'append', entry, options });
      entries.push(entry);
      options?.onPersistOutcome?.(true);
      return entry;
    },
    roster: {
      emit: (event, agentId) => calls.push({ type: 'emit', event, agentId }),
      emitAgentUpdate: async id => { calls.push({ type: 'update', id }); },
    },
    sessionStore: { markSessionActivity: value => calls.push({ type: 'activity', session: value }) },
    runLifecycle: {
      inFlightRunCounts: new Map(running ? [[session, 1]] : []),
      runningAgentIds: () => new Set(running ? [AGENT] : []),
    },
    acceptanceLedger: {
      lookup: ({ clientNonce }) => records.has(clientNonce) ? { outcome: 'found', record: records.get(clientNonce) } : { outcome: 'not-found' },
      admitSend({ clientNonce, inputDigest }) {
        const record = records.get(clientNonce);
        if (!record) return { kind: 'dispatch' };
        if (record.inputDigest !== inputDigest) throw new library.PromptAcceptanceDigestMismatchError(clientNonce);
        return { kind: 'duplicate', record };
      },
      recordPending(input) { calls.push({ type: 'pending', input }); records.set(input.clientNonce, { ...input, status: 'pending' }); },
      markAccepted({ clientNonce }) { calls.push({ type: 'accepted', clientNonce }); records.get(clientNonce).status = 'accepted'; },
    },
  };
  const native = [];
  const api = { sendPrompt: async args => { native.push(args); return { accepted: true }; }, other: () => 'kept' };
  let release;
  const summaries = [];
  const summarize = async (host, library, agentId) => {
    summaries.push(agentId);
    await new Promise(resolve => { release = resolve; });
  };
  let counter = 0;
  const wrapped = withChatCommands(api, { transcript: tm }, library, {
    summarize, now: () => 1_700_000_000_000, id: () => `id-${++counter}`, log: { warn: () => {} } });
  return { tm, session, entries, calls, native, api: wrapped, summaries, records, library,
    finish: async () => { release(); await new Promise(resolve => setImmediate(resolve)); },
    replies: () => entries.filter(entry => entry.kind === 'send-message').map(entry => entry.message.content) };
}

const send = (value, extra = {}) => value.api.sendPrompt({ agentId: AGENT, prompt: '/compact', clientNonce: 'nonce-1', ...extra });

test('only a bare /compact in a Bot chat is a command', () => {
  assert.equal(chatCommand({ agentId: AGENT, prompt: ' /compact \n' }), 'compact');
  assert.equal(chatCommand({ agentId: AGENT, prompt: '/COMPACT' }), 'compact');
  const plain = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '/compact' }] }] });
  assert.equal(chatCommand({ agentId: AGENT, prompt: '/compact', richText: plain }), 'compact');
  assert.equal(chatCommand({ agentId: AGENT, prompt: '/compact', replyToId: '' }), 'compact');
  for (const args of [
    { agentId: AGENT, prompt: '/compact now' },
    { agentId: AGENT, prompt: 'please /compact' },
    { prompt: '/compact' },
    { agentId: AGENT, prompt: '/compact', attachmentPaths: ['/tmp/a.png'] },
    { agentId: AGENT, prompt: '/compact', replyToId: 't3u' },
    { agentId: AGENT, prompt: '/compact', isFork: true },
    { agentId: AGENT, prompt: '/compact', richText: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'skillReference', attrs: { id: 'skill-1' } }] }] }) },
  ]) assert.equal(chatCommand(args), null, JSON.stringify(args));
});

test('other messages, groups and unknown Bots use the original send path', async () => {
  const value = fixture();
  await value.api.sendPrompt({ agentId: AGENT, prompt: 'hello' });
  await value.api.sendPrompt({ agentId: GROUP, prompt: '/compact' });
  await value.api.sendPrompt({ agentId: 'missing', prompt: '/compact' });
  assert.deepEqual(value.native.map(args => args.agentId), [AGENT, GROUP, 'missing']);
  assert.equal(value.entries.length, 1);
  assert.equal(value.api.other(), 'kept');
  assert.equal(withChatCommands({}, {}, {}).sendPrompt, undefined);
});

test('an idle Bot is summarized without a model turn and the result is posted in the chat', async () => {
  const value = fixture({ history: [{ kind: 'message', id: 't1u', role: 'user', content: '帮我查一下天气' }] });
  assert.deepEqual(await send(value, { richText: '{"type":"doc"}' }), { accepted: true });
  assert.equal(value.native.length, 0);
  const echo = value.entries[1];
  assert.deepEqual(echo, { kind: 'message', id: `${COMMAND_ENTRY_PREFIX}id-1`, role: 'user', content: '/compact',
    isStreaming: false, timestampMs: 1_700_000_000_000, richText: '{"type":"doc"}', clientNonce: 'nonce-1' });
  assert.equal(value.calls.find(call => call.type === 'append').options.persistBeforeEmit, true);
  const pending = value.calls.find(call => call.type === 'pending').input;
  assert.equal(pending.echoEntryId, echo.id);
  assert.equal(pending.agentId, AGENT);
  assert.equal(value.records.get('nonce-1').status, 'accepted');
  assert.deepEqual(value.summaries, [AGENT]);
  assert.deepEqual(value.replies(), ['正在压缩上下文，完成后会在这里告诉你。压缩完成前发新消息会中断压缩。']);
  await value.finish();
  assert.deepEqual(value.replies(), ['正在压缩上下文，完成后会在这里告诉你。压缩完成前发新消息会中断压缩。', '上下文已压缩。之后的对话会接着摘要继续。']);
  assert.equal(value.calls.filter(call => call.type === 'resolve').length, 2, 'the result goes to the current session');
  const reply = value.entries.at(-1);
  assert.equal(reply.kind, 'send-message');
  assert.ok(reply.id.startsWith(COMMAND_ENTRY_PREFIX));
  assert.equal(reply.author, undefined);
});

test('a running Bot is not interrupted or summarized', async () => {
  const value = fixture({ running: true });
  assert.deepEqual(await send(value), { accepted: true });
  assert.deepEqual(value.summaries, []);
  assert.equal(value.native.length, 0);
  assert.equal(value.entries[1].content, '/compact');
  assert.deepEqual(value.replies(), ['Bot 正在运行，这次没有压缩。等任务结束后再发送 /compact。']);
});

test('a retried nonce is acknowledged once and a second command waits for the first', async () => {
  const value = fixture();
  await send(value);
  await send(value);
  assert.equal(value.entries.filter(entry => entry.kind === 'message' && entry.content === '/compact').length, 1);
  await send(value, { clientNonce: 'nonce-2' });
  assert.deepEqual(value.summaries, [AGENT]);
  assert.equal(value.replies().at(-1), '上下文正在压缩，请稍候。');
  await value.finish();
  await send(value, { clientNonce: 'nonce-3' });
  assert.deepEqual(value.summaries, [AGENT, AGENT]);
});

test('a chat that is not on screen is written to its store and announced to its clients', async () => {
  const value = fixture({ onScreen: false });
  await send(value);
  const appended = value.calls.filter(call => call.type === 'db-append').map(call => call.entry.id);
  assert.deepEqual(appended, [`${COMMAND_ENTRY_PREFIX}id-1`, `${COMMAND_ENTRY_PREFIX}id-2`]);
  assert.equal(value.calls.some(call => call.type === 'append'), false);
  const emitted = value.calls.filter(call => call.type === 'emit');
  assert.deepEqual(emitted.map(call => [call.event.type, call.event.entry.id, call.agentId]),
    appended.map(id => ['appended', id, AGENT]));
  assert.ok(value.calls.some(call => call.type === 'update' && call.id === AGENT));
  assert.ok(value.calls.some(call => call.type === 'activity'));
});

test('an unsaved echo off screen fails the send before anything is accepted', async () => {
  const value = fixture({ onScreen: false, durable: false });
  await assert.rejects(send(value), /could not be saved/);
  assert.equal(value.records.size, 0);
  assert.deepEqual(value.summaries, []);
  assert.equal(value.calls.some(call => call.type === 'emit'), false);
});

test('failures are reported in the chat in the conversation language', async () => {
  for (const [error, expected] of [
    [Object.assign(new Error('上下文压缩被中断，请稍后重试'), { status: 409 }), 'Context summarization was interrupted. Try again shortly.'],
    [Object.assign(new Error('Bot 正在运行，请在任务结束后再压缩'), { status: 409 }), 'The Bot is running, so nothing was summarized. Send /compact again after the task finishes.'],
    [Object.assign(new Error('当前 Host 版本不支持手动压缩'), { status: 501 }), 'This Host version does not support manual summarization.'],
    [new Error('upstream\nunavailable'), 'Context summarization failed: upstream unavailable'],
    [new Error('quota $& left'), 'Context summarization failed: quota $& left'],
    [Object.assign(new Error('Bot 不存在'), { status: 404 }), 'Context summarization failed. Try again shortly.'],
  ]) {
    const value = fixture({ history: [{ kind: 'message', id: 't1u', role: 'user', content: 'What is the weather like?' }] });
    let fail;
    const api = withChatCommands({ sendPrompt: async () => assert.fail('native send') }, { transcript: value.tm }, {}, {
      summarize: () => new Promise((resolve, reject) => { fail = () => reject(error); }), log: { warn: () => {} } });
    await api.sendPrompt({ agentId: AGENT, prompt: '/compact' });
    assert.equal(value.replies()[0], 'Summarizing context. The result will appear here; sending a new message before then interrupts it.');
    fail();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(value.replies().at(-1), expected);
  }
});

test('turns never recover a handled command echo as an unanswered message', async () => {
  const recent = [{ id: 't1u', text: 'hello' }, { id: `${COMMAND_ENTRY_PREFIX}x`, text: '/compact' }, { id: 't2u', text: 'next' }];
  assert.deepEqual(withoutCommandEchoes(recent).map(message => message.id), ['t1u', 't2u']);
  const untouched = [{ id: 't1u', text: 'hello' }];
  assert.equal(withoutCommandEchoes(untouched), untouched);
  assert.equal(withoutCommandEchoes(undefined), undefined);

  const seen = [];
  class Base { constructor(options) { this.options = options; } async run(prompt, turn) { seen.push({ prompt, turn }); return { ok: true }; } }
  const Runner = withCommandHistoryFilter(Base);
  const runner = new Runner({ value: 1 });
  assert.deepEqual(runner.options, { value: 1 });
  const turn = { messageId: 't2u', recentUserMessages: recent, hidden: false };
  assert.deepEqual(await runner.run('next', turn), { ok: true });
  assert.deepEqual(seen[0].turn.recentUserMessages.map(message => message.id), ['t1u', 't2u']);
  assert.equal(seen[0].turn.messageId, 't2u');
  assert.equal(turn.recentUserMessages.length, 3);
  const plain = { messageId: 't1u', recentUserMessages: untouched };
  await runner.run('hello', plain);
  assert.equal(seen[1].turn, plain);
  await runner.run('wake');
  assert.deepEqual(seen[2].turn, {});
});

test('a Bot deleted during the summary only logs that the result was not posted', async () => {
  const value = fixture();
  const warnings = [];
  let resolves = 0, release;
  value.tm.sessions.resolveBackgroundSession = async () => {
    if (++resolves > 1) throw new Error('Agent is gone');
    return value.session;
  };
  const api = withChatCommands({ sendPrompt: async () => assert.fail('native send') }, { transcript: value.tm }, {}, {
    summarize: () => new Promise(resolve => { release = resolve; }), log: { warn: message => warnings.push(message) } });
  await api.sendPrompt({ agentId: AGENT, prompt: '/compact' });
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(value.replies(), ['正在压缩上下文，完成后会在这里告诉你。压缩完成前发新消息会中断压缩。']);
  assert.match(warnings.join('\n'), /result not posted/);
});

test('the interface language wins over the conversation language', async () => {
  const value = fixture();
  await send(value, { language: 'en-US' });
  assert.match(value.replies()[0], /^Summarizing context/);
  const chinese = fixture({ history: [{ kind: 'message', id: 't1u', role: 'user', content: 'hello there' }] });
  await send(chinese, { language: 'zh-CN' });
  assert.match(chinese.replies()[0], /^正在压缩上下文/);
});

test('a chat without a conversation is not summarized', async () => {
  const value = fixture({ history: [] });
  await send(value);
  assert.deepEqual(value.summaries, []);
  assert.deepEqual(value.replies(), ['还没有可以压缩的对话。']);
  await send(value, { clientNonce: 'nonce-2' });
  assert.deepEqual(value.summaries, [], 'earlier command entries are not a conversation');
});

test('a nonce first accepted by the original pipeline is a duplicate', async () => {
  const value = fixture();
  value.records.set('nonce-1', { clientNonce: 'nonce-1', inputDigest: 'original-pipeline-digest', status: 'accepted' });
  assert.deepEqual(await send(value), { accepted: true });
  assert.equal(value.entries.length, 1);
  assert.deepEqual(value.summaries, []);
});
