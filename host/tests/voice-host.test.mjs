import assert from 'node:assert/strict';
import test from 'node:test';
import { VoiceHostSession } from '../server/voice-host.mjs';

const earlier = Array.from({ length: 8 }, (_, index) => ({ id: `old-${index}`, text: `Earlier ${index}` }));

function fakeHost({ answer = null, isStillWorking = false, sentDuringTurn = [], initial = earlier,
  failSentReads = false, reloadIds = false } = {}) {
  const calls = [];
  let sent = [...initial];
  const hostCall = async (method, args) => {
    calls.push(method);
    if (method === 'readVoiceCallSentMessages') {
      assert.equal(args.id, 'bot-1');
      if (failSentReads) throw new Error('Host unavailable');
      return sent.slice(-8);
    }
    if (method === 'nudgeVoiceCall') {
      // Let the snapshot read finish first, as the outline read does before a model replies.
      await new Promise(resolve => setImmediate(resolve));
      sent = [...sent, ...sentDuringTurn];
      // A reloaded outline renumbers stored messages.
      if (reloadIds) sent = sent.map((item, index) => ({ ...item, id: `outline-${index}` }));
      return { answer, refusal: null, isStillWorking };
    }
    if (method === 'recordVoiceCall') return {};
    throw new Error(`Unexpected Host method ${method}`);
  };
  return { hostCall, calls };
}

const session = host => new VoiceHostSession({ hostCall: host.hostCall, agentId: 'bot-1', callId: 'call-1' });

test('a plain-text voice answer is spoken as before', async () => {
  const host = fakeHost({ answer: ' Yes, I can hear you. ', sentDuringTurn: [{ id: 's-1', text: 'Chat only' }] });
  const reply = await session(host).turn({ id: 'turn-1', text: 'Can you hear me?' });
  assert.deepEqual(reply, { id: 'turn-1', text: 'Yes, I can hear you.', isStillWorking: false, status: 'answered' });
  assert.deepEqual(host.calls.sort(), ['nudgeVoiceCall', 'readVoiceCallSentMessages']);
});

test('a voice turn answered only through SendToUser speaks the chat text after the last known message', async () => {
  const host = fakeHost({ sentDuringTurn: [{ id: 'new-1', text: '听得见，你好！' }, { id: 'new-2', text: 'Anything else?' }] });
  const voice = session(host);
  const reply = await voice.turn({ id: 'turn-1', text: '你能听见我说话吗？' });
  assert.equal(reply.text, '听得见，你好！\nAnything else?');
  assert.equal(reply.status, 'answered');
  assert.equal(voice.nudges[0].answer, '听得见，你好！\nAnything else?');
  voice.spoken('turn-1', '听得见，你好！');
  const record = await voice.end();
  assert.deepEqual(record.turns.map(turn => turn.text), ['你能听见我说话吗？', '听得见，你好！']);
});

test('without plain text or new chat text the voice turn still fails clearly', async () => {
  const host = fakeHost();
  await assert.rejects(session(host).turn({ id: 'turn-1', text: 'Hello?' }),
    error => error.status === 503 && /no voice answer/.test(error.message));
  assert.equal(host.calls.filter(method => method === 'readVoiceCallSentMessages').length, 2);
});

test('the fallback never guesses which chat text is new', async () => {
  const sentDuringTurn = [{ id: 'new', text: 'Sent to chat' }];
  // Renumbered IDs after a reload: the anchor is gone, so old chat is not replayed.
  await assert.rejects(session(fakeHost({ sentDuringTurn, reloadIds: true })).turn({ id: 't', text: 'Hi' }),
    error => error.status === 503);
  // An empty snapshot cannot be told apart from a failed outline read.
  await assert.rejects(session(fakeHost({ sentDuringTurn, initial: [] })).turn({ id: 't', text: 'Hi' }),
    error => error.status === 503);
  await assert.rejects(session(fakeHost({ sentDuringTurn, failSentReads: true })).turn({ id: 't', text: 'Hi' }),
    error => error.status === 503);
  // Other work still running may have sent those messages.
  const working = await session(fakeHost({ sentDuringTurn, isStillWorking: true })).turn({ id: 't', text: 'Hi' });
  assert.deepEqual(working, { id: 't', text: '', isStillWorking: true, status: 'working' });
});

test('a long chat reply is cut at a sentence boundary before speech', async () => {
  const sentence = 'This sentence is part of a long chat reply. ';
  const host = fakeHost({ sentDuringTurn: [{ id: 'long', text: sentence.repeat(200) }] });
  const reply = await session(host).turn({ id: 'turn-1', text: 'Tell me everything.' });
  assert.ok(reply.text.length <= 4000 && reply.text.length > 3900);
  assert.ok(reply.text.endsWith('reply.'));
});

test('a voice turn cancelled while the Bot answers does not read chat text afterwards', async () => {
  let release;
  const calls = [];
  const voice = new VoiceHostSession({ agentId: 'bot-1', callId: 'call-1', hostCall: async method => {
    calls.push(method);
    if (method === 'readVoiceCallSentMessages') return earlier;
    if (method === 'nudgeVoiceCall') return new Promise(resolve => { release = resolve; });
    return {};
  } });
  const pending = voice.turn({ id: 'turn-1', text: 'Hello?' });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  voice.cancel('turn-1');
  release({ answer: null, refusal: null, isStillWorking: false });
  await assert.rejects(pending, error => error.name === 'AbortError');
  await voice.queue;
  assert.deepEqual(calls.sort(), ['nudgeVoiceCall', 'readVoiceCallSentMessages']);
});

test('a queued voice turn cancelled before it is sent never reaches the Bot', async () => {
  const calls = [];
  let unblock;
  const voice = new VoiceHostSession({ agentId: 'bot-1', callId: 'call-1', hostCall: async method => {
    calls.push(method);
    if (method === 'nudgeVoiceCall') await new Promise(resolve => { unblock = resolve; });
    return method === 'readVoiceCallSentMessages' ? earlier : { answer: 'First answer', refusal: null };
  } });
  const first = voice.turn({ id: 'turn-1', text: 'First?' });
  const second = voice.turn({ id: 'turn-2', text: 'Second?' });
  while (!unblock) await new Promise(resolve => setImmediate(resolve));
  voice.cancel('turn-2');
  unblock();
  assert.equal((await first).text, 'First answer');
  await assert.rejects(second, error => error.name === 'AbortError');
  await voice.queue;
  assert.equal(calls.filter(method => method === 'nudgeVoiceCall').length, 1);
});
