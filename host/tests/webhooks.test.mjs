import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startLocalWebhooks } from '../runtime/host-webhooks.mjs';
import { HttpError, bearer, check, equal, jsonBody, sendJson } from '../server/security.mjs';
import { webhookAdmin } from '../server/webhooks-api.mjs';
import { Webhooks, webhookSignature } from '../server/webhooks.mjs';

const AGENT_ID = 'a1b2c3d4-0000-4000-8000-000000000001';
const AGENT_ID_2 = 'a1b2c3d4-0000-4000-8000-000000000002';
const INTERNAL_TOKEN = 'test-internal-token-webhooks-0123456789abcdef';

function createTranscriptMock({
  withListAllDefinitions = true,
  withListAllAutomations = false,
  withListAgentsSync = true,
  agents = [{ id: AGENT_ID }, { id: AGENT_ID_2 }],
} = {}) {
  const byAgent = new Map();
  let seq = 0;
  const log = [];
  const listFor = agentId => {
    if (!byAgent.has(agentId)) byAgent.set(agentId, []);
    return byAgent.get(agentId);
  };
  const mock = {
    log,
    byAgent,
    async getAgentAutomations(agentId) {
      log.push({ op: 'getAgentAutomations', agentId });
      return listFor(agentId).map(item => structuredClone(item));
    },
    async createAgentAutomation(agentId, spec, provenance) {
      const item = { id: `auto-${++seq}`, ...structuredClone(spec), provenance };
      listFor(agentId).push(item);
      log.push({ op: 'createAgentAutomation', agentId, id: item.id, spec: structuredClone(spec), provenance });
      return listFor(agentId).map(entry => structuredClone(entry));
    },
    async updateAgentAutomation(agentId, automationId, spec) {
      const list = listFor(agentId);
      const target = list.find(entry => entry.id === automationId);
      if (!target) throw new Error(`Automation not found: ${automationId}`);
      Object.assign(target, structuredClone(spec));
      log.push({ op: 'updateAgentAutomation', agentId, automationId, spec: structuredClone(spec) });
      return list.map(entry => structuredClone(entry));
    },
    async setAgentAutomationEnabled(agentId, automationId, enabled) {
      const list = listFor(agentId);
      const target = list.find(entry => entry.id === automationId);
      if (!target) throw new Error(`Automation not found: ${automationId}`);
      target.isEnabled = Boolean(enabled);
      log.push({ op: 'setAgentAutomationEnabled', agentId, automationId, enabled: Boolean(enabled) });
      return list.map(entry => structuredClone(entry));
    },
    async deleteAgentAutomation(agentId, automationId) {
      const list = listFor(agentId);
      const idx = list.findIndex(entry => entry.id === automationId);
      if (idx < 0) throw new Error(`Automation not found: ${automationId}`);
      list.splice(idx, 1);
      log.push({ op: 'deleteAgentAutomation', agentId, automationId });
      return list.map(entry => structuredClone(entry));
    },
    async runServerAutomationForEvent(payload) {
      log.push({
        op: 'runServerAutomationForEvent',
        agentId: payload.agentId,
        automationId: payload.automation.id,
        eventId: payload.event.headers['x-grokbot-event-id'],
        context: payload.event.context,
      });
      return 'ok';
    },
  };
  if (withListAllDefinitions) {
    mock.listAllAutomationDefinitions = async () => {
      log.push({ op: 'listAllAutomationDefinitions' });
      const out = [];
      for (const [agentId, list] of byAgent.entries()) {
        for (const automation of list) out.push({ agentId, automation: structuredClone(automation) });
      }
      return out;
    };
  }
  if (withListAllAutomations) {
    mock.listAllAutomations = async () => {
      log.push({ op: 'listAllAutomations' });
      const out = [];
      for (const [agentId, list] of byAgent.entries()) {
        for (const automation of list) out.push({ agentId, ...structuredClone(automation) });
      }
      return out;
    };
  }
  if (withListAgentsSync) {
    mock.listAgentsSync = () => agents.map(a => ({ ...a }));
  }
  return mock;
}

async function sendSignedWebhook(baseUrl, hookId, key, eventId, bodyObj, nowMs = Date.now()) {
  const path = `/hooks/v1/${hookId}`;
  const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const ts = String(Math.floor(nowMs / 1000));
  const sig = `sha256=${webhookSignature(key, path, ts, eventId, raw)}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-grokbot-timestamp': ts,
      'x-grokbot-event-id': eventId,
      'x-grokbot-signature': sig,
    },
    body: raw,
  });
  return { status: res.status, body: await res.json() };
}

async function createHarness(t, transcriptOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'grokbot-webhooks-test-'));
  const webhooks = await new Webhooks(dir).load();
  const transcript = createTranscriptMock(transcriptOptions);
  const logs = [];
  const internalCalls = [];
  let onReceiveStarted = null;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (await webhookAdmin(req, res, path, webhooks, async () => {})) return;
      const hookMatch = /^\/hooks\/v1\/([a-f0-9-]{36})$/.exec(path);
      if (hookMatch && req.method === 'POST') {
        const pending = webhooks.receive(req, hookMatch[1], path);
        onReceiveStarted?.(hookMatch[1]);
        const result = await pending;
        return sendJson(res, result.duplicate ? 200 : 202, result);
      }
      if (req.method === 'POST' && path.startsWith('/internal/webhooks/')) {
        check(equal(bearer(req), INTERNAL_TOKEN), 401, 'Invalid internal credential');
        const body = await jsonBody(req);
        internalCalls.push(path);
        if (path === '/internal/webhooks/state') return sendJson(res, 200, webhooks.state());
        if (path === '/internal/webhooks/claim') return sendJson(res, 200, await webhooks.claim(body.worker));
        if (path === '/internal/webhooks/finish') return sendJson(res, 200, await webhooks.finish(body));
        throw new HttpError(404, 'Unknown webhook operation');
      }
      throw new HttpError(404, 'Not found');
    } catch (error) {
      sendJson(res, error.status ?? 500, { error: error.message });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, body = {}) => {
    const res = await fetch(`${baseUrl}/internal/webhooks/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${INTERNAL_TOKEN}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Webhook service: ${res.status}`);
    return res.json();
  };
  const admin = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const context = {
    deps: {
      transcript,
      'turn-execution': { async isRunReady() { return true; } },
    },
    host: { log(message) { logs.push(message); } },
    onStop() {},
  };
  const workers = [];
  const startWorker = async ({ customCall = call, reconcileInterval = 0, now = Date.now } = {}) => {
    const worker = await startLocalWebhooks(context, {
      call: customCall,
      interval: 600_000,
      reconcileInterval,
      now,
      directory: dir,
    });
    workers.push(worker);
    await worker.tick();
    return worker;
  };
  t.after(async () => {
    for (const worker of workers) await worker.close();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const readMappings = async () => JSON.parse(await readFile(join(dir, 'webhook-automations.json'), 'utf8'));
  const setOnReceiveStarted = fn => { onReceiveStarted = fn; };
  return { dir, webhooks, transcript, logs, internalCalls, baseUrl, server, call, admin, context, startWorker, readMappings, setOnReceiveStarted };
}

test('external webhook HTTP entry and claim remain fail-closed on disable and delete', async t => {
  const { webhooks, transcript, baseUrl, server, admin, context, dir, setOnReceiveStarted } = await createHarness(t);

  // Disable cancels queued events and rejects subsequent signed POSTs with 404.
  const h1 = (await admin('POST', '/admin/api/webhooks', {
    name: 'FailClosed-Disable', agentId: AGENT_ID, prompt: 'Handle', eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  assert.equal((await sendSignedWebhook(baseUrl, h1.id, h1.key, 'ev-1', { type: 'ping' })).status, 202);
  assert.equal((await admin('PUT', `/admin/api/webhooks/${h1.id}`, { ...h1, enabled: false })).status, 200);
  const ev1 = webhooks.store.value.events.find(e => e.eventId === 'ev-1');
  assert.equal(ev1.state, 'cancelled');
  assert.equal('body' in ev1, false);
  assert.equal((await sendSignedWebhook(baseUrl, h1.id, h1.key, 'ev-2', { type: 'ping' })).status, 404);

  // Delete cancels queued events and rejects subsequent signed POSTs with 404.
  const h2 = (await admin('POST', '/admin/api/webhooks', {
    name: 'FailClosed-Delete', agentId: AGENT_ID, prompt: 'Handle', eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  assert.equal((await sendSignedWebhook(baseUrl, h2.id, h2.key, 'ev-3', { type: 'ping' })).status, 202);
  assert.equal((await admin('DELETE', `/admin/api/webhooks/${h2.id}`)).status, 200);
  const ev3 = webhooks.store.value.events.find(e => e.eventId === 'ev-3');
  assert.equal(ev3.state, 'cancelled');
  assert.equal('body' in ev3, false);
  assert.equal((await sendSignedWebhook(baseUrl, h2.id, h2.key, 'ev-4', { type: 'ping' })).status, 404);

  // Mid-flight disable while request body streams rejects with 401.
  const h3 = (await admin('POST', '/admin/api/webhooks', {
    name: 'FailClosed-Inflight', agentId: AGENT_ID, prompt: 'Handle', eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  const raw = Buffer.from(JSON.stringify({ type: 'mid', pad: 'x'.repeat(32) }), 'utf8');
  const path = `/hooks/v1/${h3.id}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${webhookSignature(h3.key, path, ts, 'ev-inflight', raw)}`;
  const inflight = await new Promise((resolve, reject) => {
    let settled = false;
    const fail = error => { if (!settled) { settled = true; reject(error); } };
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': raw.length,
        'x-grokbot-timestamp': ts,
        'x-grokbot-event-id': 'ev-inflight',
        'x-grokbot-signature': sig,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        if (!settled) {
          settled = true;
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        }
      });
    });
    req.on('error', fail);
    setOnReceiveStarted(hookId => {
      if (hookId !== h3.id) return;
      setOnReceiveStarted(null);
      admin('PUT', `/admin/api/webhooks/${h3.id}`, { ...h3, enabled: false })
        .then(() => req.end(raw.subarray(8)), fail);
    });
    req.write(raw.subarray(0, 8));
  });
  assert.equal(inflight.status, 401);

  // Held running event whose hook was disabled finishes as skipped without running.
  const hHeld = (await admin('POST', '/admin/api/webhooks', {
    name: 'FailClosed-Held', agentId: AGENT_ID, prompt: 'Held', eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  assert.equal((await sendSignedWebhook(baseUrl, hHeld.id, hHeld.key, 'ev-held', { type: 'ping' })).status, 202);
  const workerId = '22222222-2222-4222-8222-222222222222';
  const preClaim = await webhooks.claim(workerId);
  assert.equal(preClaim.event.eventId, 'ev-held');
  await admin('PUT', `/admin/api/webhooks/${hHeld.id}`, { ...hHeld, enabled: false });
  const heldWorker = await startLocalWebhooks(context, {
    call: async (method, body) => {
      if (method === 'state') return webhooks.state();
      if (method === 'claim') return webhooks.claim(workerId);
      if (method === 'finish') return webhooks.finish({ ...body, worker: workerId });
      throw new Error(`unexpected ${method}`);
    },
    interval: 600_000,
    directory: dir,
  });
  t.after(() => heldWorker.close());
  await heldWorker.tick();
  assert.equal(webhooks.store.value.events.find(e => e.eventId === 'ev-held').state, 'skipped');
  assert.equal(transcript.log.filter(e => e.op === 'runServerAutomationForEvent').length, 0);
});

test('reconcile polls /internal/webhooks/state once on startup when mappings exist and every 30s while idle', async t => {
  // Startup cleanup with pre-existing mapping calls /internal/webhooks/state once.
  {
    let clock = 1_000_000;
    const { dir, transcript, internalCalls, startWorker } = await createHarness(t);
    const hookId = 'dddddddd-0000-4000-8000-000000000001';
    const created = (await transcript.createAgentAutomation(AGENT_ID, {
      name: `Startup Check · ${hookId.slice(0, 8)}`,
      prompt: 'Check',
      trigger: { type: 'webhook' },
      isEnabled: true,
    }, 'user')).at(-1);
    await writeFile(join(dir, 'webhook-automations.json'), JSON.stringify({
      version: 1,
      mappings: { [hookId]: { id: created.id, agentId: AGENT_ID, revision: 'r1', enabled: true, enableEpoch: 0 } },
    }));

    const stateCalls = () => internalCalls.filter(path => path === '/internal/webhooks/state').length;
    const worker = await startWorker({ reconcileInterval: 30_000, now: () => clock });
    assert.equal(stateCalls(), 1);
    assert.equal((await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === created.id), undefined);

    clock += 60_000;
    await worker.tick();
    assert.equal(stateCalls(), 1, 'empty mappings skip HTTP /internal/webhooks/state');
  }

  // Live mapping: active claim path never calls state, idle ticks throttle to 30s.
  {
    let clock = 2_000_000;
    const { internalCalls, baseUrl, admin, startWorker } = await createHarness(t);
    const stateCalls = () => internalCalls.filter(path => path === '/internal/webhooks/state').length;
    const worker = await startWorker({ reconcileInterval: 30_000, now: () => clock });
    assert.equal(stateCalls(), 0, 'empty mappings skip startup state fetch');

    const hook = (await admin('POST', '/admin/api/webhooks', {
      name: 'Cadence Hook', agentId: AGENT_ID, prompt: 'Run', eventTypes: [], ratePerMinute: 30, enabled: true,
    })).body;
    assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-cad-1', { type: 'ping' })).status, 202);
    await worker.tick();
    assert.equal(stateCalls(), 0, 'active event claim does not call state');

    clock += 29_000;
    await worker.tick();
    assert.equal(stateCalls(), 0, 'idle tick before 30s does not call state');

    clock += 1_000;
    await worker.tick();
    assert.equal(stateCalls(), 1, 'idle tick at 30s calls state once');

    clock += 10_000;
    await worker.tick();
    assert.equal(stateCalls(), 1, 'subsequent tick within 30s does not repeat state');
  }

  // Failed startup reconcile must run once (not twice in the same tick), stay out of the claim path
  // for 30s, and retry cleanly on the next idle tick after 30s.
  {
    let clock = 3_000_000;
    const { dir, transcript, internalCalls, baseUrl, admin, startWorker, readMappings } = await createHarness(t);
    const staleHookId = 'eeeeeeee-0000-4000-8000-000000000001';
    const staleAuto = (await transcript.createAgentAutomation(AGENT_ID, {
      name: `Retry Backoff · ${staleHookId.slice(0, 8)}`,
      prompt: 'Old',
      trigger: { type: 'webhook' },
      isEnabled: true,
    }, 'user')).at(-1);
    await writeFile(join(dir, 'webhook-automations.json'), JSON.stringify({
      version: 1,
      mappings: { [staleHookId]: { id: staleAuto.id, agentId: AGENT_ID, revision: 'r1', enabled: true, enableEpoch: 0 } },
    }));

    const realDelete = transcript.deleteAgentAutomation;
    let failDelete = true;
    transcript.deleteAgentAutomation = async (...args) => {
      if (failDelete) throw new Error('temporary storage busy');
      return realDelete(...args);
    };

    const stateCalls = () => internalCalls.filter(path => path === '/internal/webhooks/state').length;
    const worker = await startWorker({ reconcileInterval: 30_000, now: () => clock });
    assert.equal(stateCalls(), 1, 'failed startup reconcile must not run twice in the same tick');
    assert.ok((await readMappings()).mappings[staleHookId]);

    // Within 30s, an active event claims and completes without calling /internal/webhooks/state.
    const liveHook = (await admin('POST', '/admin/api/webhooks', {
      name: 'Live Event Hook', agentId: AGENT_ID, prompt: 'Handle', eventTypes: [], ratePerMinute: 30, enabled: true,
    })).body;
    assert.equal((await sendSignedWebhook(baseUrl, liveHook.id, liveHook.key, 'ev-backoff-1', { type: 'ping' })).status, 202);
    clock += 5_000;
    await worker.tick();
    assert.equal(stateCalls(), 1, 'queued event tick within 30s must not call state ahead of claim');

    // Idle tick still within 30s backs off.
    clock += 10_000;
    await worker.tick();
    assert.equal(stateCalls(), 1, 'idle tick within 30s backs off after failure');

    // After 30s while idle, reconcile retries and cleans up the stale mapping.
    failDelete = false;
    clock += 15_000;
    await worker.tick();
    assert.equal(stateCalls(), 2);
    assert.equal((await readMappings()).mappings[staleHookId], undefined);
    assert.equal((await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === staleAuto.id), undefined);
  }
});

test('disabling a mapped webhook reconciles Bot automation to disabled idempotently and re-enabling restores it', async t => {
  const { transcript, baseUrl, admin, startWorker, readMappings } = await createHarness(t);
  const worker = await startWorker();

  const hook = (await admin('POST', '/admin/api/webhooks', {
    name: 'Deploy Hook', agentId: AGENT_ID, prompt: 'Run deploy check', eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-dis-1', { type: 'deploy' })).status, 202);
  await worker.tick();

  const mappings1 = await readMappings();
  const autoId = mappings1.mappings[hook.id]?.id;
  assert.ok(autoId);
  assert.equal(mappings1.mappings[hook.id].agentId, AGENT_ID);
  assert.equal(mappings1.mappings[hook.id].enabled, true);
  assert.equal((await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId).isEnabled, true);

  // Admin disables the webhook; idle reconcile disables the Bot automation.
  const disabled = (await admin('PUT', `/admin/api/webhooks/${hook.id}`, { ...hook, enabled: false })).body;
  assert.equal(disabled.enabled, false);
  await worker.tick();

  const autoAfterDisable = (await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId);
  assert.equal(autoAfterDisable.isEnabled, false);
  assert.equal((await readMappings()).mappings[hook.id].enabled, false);
  const disableCallsAfterFirstTick = transcript.log.filter(e => e.op === 'setAgentAutomationEnabled').length;
  assert.equal(disableCallsAfterFirstTick, 1);

  // Subsequent ticks must not repeat setAgentAutomationEnabled or getAgentAutomations.
  const getCallsBefore = transcript.log.filter(e => e.op === 'getAgentAutomations').length;
  await worker.tick();
  await worker.tick();
  assert.equal(transcript.log.filter(e => e.op === 'setAgentAutomationEnabled').length, disableCallsAfterFirstTick);
  assert.equal(transcript.log.filter(e => e.op === 'getAgentAutomations').length, getCallsBefore);

  // Admin explicitly re-enables the webhook (false -> true); reconcile restores isEnabled: true.
  const reenabled = (await admin('PUT', `/admin/api/webhooks/${hook.id}`, { ...disabled, enabled: true })).body;
  assert.equal(reenabled.enabled, true);
  await worker.tick();

  const autoAfterReenable = (await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId);
  assert.equal(autoAfterReenable.isEnabled, true);

  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-dis-2', { type: 'deploy' })).status, 202);
  await worker.tick();
  assert.equal(transcript.log.filter(e => e.op === 'runServerAutomationForEvent' && e.automationId === autoId).length, 2);
});

test('deleting a mapped webhook deletes Bot automation and cleans mapping with retry on transient failure', async t => {
  const { transcript, baseUrl, admin, startWorker, readMappings } = await createHarness(t);
  const worker = await startWorker();

  const hook = (await admin('POST', '/admin/api/webhooks', {
    name: 'Delete-With-API', agentId: AGENT_ID, prompt: 'Clean me', eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-del-a', { type: 'build' })).status, 202);
  await worker.tick();
  const autoId = (await readMappings()).mappings[hook.id].id;

  // Inject one transient failure on deleteAgentAutomation to prove mapping is retained and retried.
  const realDelete = transcript.deleteAgentAutomation;
  let failedOnce = false;
  transcript.deleteAgentAutomation = async (...args) => {
    if (!failedOnce) {
      failedOnce = true;
      throw new Error('temporary storage busy');
    }
    return realDelete(...args);
  };

  assert.equal((await admin('DELETE', `/admin/api/webhooks/${hook.id}`)).status, 200);
  await worker.tick();
  assert.ok((await readMappings()).mappings[hook.id], 'mapping must stay until cleanup succeeds');
  assert.ok((await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId));

  // Next tick retries and succeeds.
  await worker.tick();
  assert.equal((await readMappings()).mappings[hook.id], undefined);
  assert.equal((await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId), undefined);
});

test('legacy webhook-automations.json entries without agentId reconcile via listAllAutomationDefinitions, listAllAutomations, and listAgentsSync', async t => {
  // Subcase A: deleted hook resolved via listAllAutomationDefinitions
  {
    const { dir, transcript, startWorker, readMappings } = await createHarness(t, { withListAllDefinitions: true });
    const legacyHookId = 'aaaaaaaa-0000-4000-8000-000000000011';
    const created = (await transcript.createAgentAutomation(AGENT_ID_2, {
      name: `Legacy Hook · ${legacyHookId.slice(0, 8)}`,
      prompt: 'Old task',
      trigger: { type: 'webhook' },
      isEnabled: true,
    }, 'user')).at(-1);
    await writeFile(join(dir, 'webhook-automations.json'), JSON.stringify({
      version: 1,
      mappings: {
        [legacyHookId]: { id: created.id, revision: 'legacy-rev-1' },
        'aaaaaaaa-0000-4000-8000-000000000099': { id: 'already-gone-auto', revision: 'legacy-rev-gone' },
      },
    }));

    await startWorker();
    assert.equal((await transcript.getAgentAutomations(AGENT_ID_2)).find(a => a.id === created.id), undefined);
    assert.deepEqual((await readMappings()).mappings, {});
  }

  // Subcase B: deleted hook resolved via listAllAutomations
  {
    const { dir, transcript, startWorker, readMappings } = await createHarness(t, {
      withListAllDefinitions: false,
      withListAllAutomations: true,
      withListAgentsSync: false,
    });
    const legacyHookId = 'bbbbbbbb-0000-4000-8000-000000000021';
    const created = (await transcript.createAgentAutomation(AGENT_ID_2, {
      name: `Legacy ListAll · ${legacyHookId.slice(0, 8)}`,
      prompt: 'Old task',
      trigger: { type: 'webhook' },
      isEnabled: true,
    }, 'user')).at(-1);
    await writeFile(join(dir, 'webhook-automations.json'), JSON.stringify({
      version: 1,
      mappings: { [legacyHookId]: { id: created.id, revision: 'legacy-rev-2a' } },
    }));

    await startWorker();
    assert.equal((await transcript.getAgentAutomations(AGENT_ID_2)).find(a => a.id === created.id), undefined);
    assert.equal((await readMappings()).mappings[legacyHookId], undefined);
  }

  // Subcase C: deleted hook resolved via listAgentsSync when neither listAll* exists
  {
    const { dir, transcript, startWorker, readMappings } = await createHarness(t, {
      withListAllDefinitions: false,
      withListAllAutomations: false,
      withListAgentsSync: true,
    });
    const legacyHookId = 'bbbbbbbb-0000-4000-8000-000000000022';
    const created = (await transcript.createAgentAutomation(AGENT_ID_2, {
      name: `Legacy Agents Fallback · ${legacyHookId.slice(0, 8)}`,
      prompt: 'Old task 2',
      trigger: { type: 'webhook' },
      isEnabled: true,
    }, 'user')).at(-1);
    await writeFile(join(dir, 'webhook-automations.json'), JSON.stringify({
      version: 1,
      mappings: { [legacyHookId]: { id: created.id, revision: 'legacy-rev-2' } },
    }));

    await startWorker();
    assert.equal((await transcript.getAgentAutomations(AGENT_ID_2)).find(a => a.id === created.id), undefined);
    assert.equal((await readMappings()).mappings[legacyHookId], undefined);
  }

  // Subcase D: legacy mapping without agentId and without enumeration APIs is retained and logged
  {
    const { dir, logs, startWorker, readMappings } = await createHarness(t, {
      withListAllDefinitions: false,
      withListAllAutomations: false,
      withListAgentsSync: false,
    });
    const legacyHookId = 'cccccccc-0000-4000-8000-000000000033';
    await writeFile(join(dir, 'webhook-automations.json'), JSON.stringify({
      version: 1,
      mappings: { [legacyHookId]: { id: 'auto-unknown', revision: 'legacy-rev-3' } },
    }));

    await startWorker();
    assert.ok((await readMappings()).mappings[legacyHookId]);
    assert.ok(logs.some(msg => msg.includes(legacyHookId) && msg.includes('without agentId')));
  }
});

test('simultaneous definition and enabled changes sync name/prompt on next event and enforce desiredEnabled when updateAgentAutomation ignores isEnabled', async t => {
  const { transcript, baseUrl, admin, startWorker, readMappings } = await createHarness(t);
  transcript.updateAgentAutomation = async (agentId, automationId, spec) => {
    const list = transcript.byAgent.get(agentId) ?? [];
    const target = list.find(entry => entry.id === automationId);
    if (!target) throw new Error(`Automation not found: ${automationId}`);
    target.name = spec.name;
    target.prompt = spec.prompt;
    target.trigger = structuredClone(spec.trigger);
    transcript.log.push({ op: 'updateAgentAutomation', agentId, automationId, spec: structuredClone(spec) });
    return list.map(entry => structuredClone(entry));
  };

  const worker = await startWorker();
  const hook = (await admin('POST', '/admin/api/webhooks', {
    name: 'Combo Hook', agentId: AGENT_ID, prompt: 'Prompt v1', eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-c1', { type: 'push' })).status, 202);
  await worker.tick();
  const autoId = (await readMappings()).mappings[hook.id].id;

  // 1. Disable webhook -> reconcile disables automation.
  const disabled = (await admin('PUT', `/admin/api/webhooks/${hook.id}`, { ...hook, enabled: false })).body;
  await worker.tick();
  assert.equal((await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId).isEnabled, false);

  // 2. Simultaneously edit name/prompt AND re-enable (false -> true):
  // reconcile restores isEnabled: true immediately without losing the pending name/prompt revision diff,
  // and the next event syncs the new name/prompt cleanly.
  const reenabled = (await admin('PUT', `/admin/api/webhooks/${hook.id}`, {
    ...disabled, name: 'Combo Hook v2', prompt: 'Prompt v2', enabled: true,
  })).body;
  await worker.tick();
  assert.equal((await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId).isEnabled, true);

  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-c2', { type: 'push' })).status, 202);
  await worker.tick();
  const autoAfterReenable = (await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId);
  assert.equal(autoAfterReenable.name, `Combo Hook v2 · ${hook.id.slice(0, 8)}`);
  assert.equal(autoAfterReenable.prompt, 'Prompt v2');
  assert.equal(autoAfterReenable.isEnabled, true);

  // 3. Even if updateAgentAutomation resets isEnabled to true, editing name/prompt while client disabled keeps it false.
  await transcript.setAgentAutomationEnabled(AGENT_ID, autoId, false);
  transcript.updateAgentAutomation = async (agentId, automationId, spec) => {
    const list = transcript.byAgent.get(agentId) ?? [];
    const target = list.find(entry => entry.id === automationId);
    target.name = spec.name;
    target.prompt = spec.prompt;
    target.trigger = structuredClone(spec.trigger);
    target.isEnabled = true;
    return list.map(entry => structuredClone(entry));
  };
  await admin('PUT', `/admin/api/webhooks/${hook.id}`, {
    ...reenabled, name: 'Combo Hook v3', prompt: 'Prompt v3', enabled: true,
  });
  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-c3', { type: 'push' })).status, 202);
  await worker.tick();
  const autoAfterEdit = (await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId);
  assert.equal(autoAfterEdit.name, `Combo Hook v3 · ${hook.id.slice(0, 8)}`);
  assert.equal(autoAfterEdit.isEnabled, false);
});

test('reconciling a deleted webhook cleans up mapping when its Bot no longer exists', async t => {
  const agents = [{ id: AGENT_ID }, { id: AGENT_ID_2 }];
  const { transcript, baseUrl, admin, startWorker, readMappings } = await createHarness(t, { agents });
  const worker = await startWorker();

  const hook = (await admin('POST', '/admin/api/webhooks', {
    name: 'Orphan Bot Hook', agentId: AGENT_ID, prompt: 'Run', eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-orphan', { type: 'push' })).status, 202);
  await worker.tick();
  assert.ok((await readMappings()).mappings[hook.id]);

  // Simulate Bot deleted: agent removed from listAgentsSync and getAgentAutomations throws.
  const origGet = transcript.getAgentAutomations;
  transcript.getAgentAutomations = async agentId => {
    if (!agents.some(a => a.id === agentId)) throw new Error(`Agent not found: ${agentId}`);
    return origGet(agentId);
  };
  assert.equal((await admin('DELETE', `/admin/api/webhooks/${hook.id}`)).status, 200);

  // Right after a Host restart the roster cache is still empty, which says nothing about the Bot.
  agents.length = 0;
  await worker.tick();
  assert.ok((await readMappings()).mappings[hook.id], 'an empty roster must not count as a deleted Bot');

  agents.push({ id: AGENT_ID_2 });
  await worker.tick();
  assert.equal((await readMappings()).mappings[hook.id], undefined);
});

test('reconcile leaves alone a routine that reused a stale automation ID', async t => {
  const { webhooks, transcript, baseUrl, admin, startWorker, readMappings } = await createHarness(t);
  const worker = await startWorker();
  const create = async name => (await admin('POST', '/admin/api/webhooks', {
    name, agentId: AGENT_ID, prompt: `Handle ${name}`, eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  const hookA = await create('Reused Id A'), hookB = await create('Reused Id B');
  for (const [hook, eventId] of [[hookA, 'ev-reuse-a'], [hookB, 'ev-reuse-b']]) {
    assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, eventId, { type: 'push' })).status, 202);
    await worker.tick();
  }
  const { mappings } = await readMappings();
  const staleId = mappings[hookA.id].id;
  // The original Host derives automation IDs from names cut to 48 characters: once the client deletes A's
  // routine, B's routine can end up under the ID that A's mapping still holds.
  const list = transcript.byAgent.get(AGENT_ID);
  list.splice(list.findIndex(item => item.id === staleId), 1);
  list.find(item => item.id === mappings[hookB.id].id).id = staleId;
  const routineB = () => transcript.byAgent.get(AGENT_ID).find(item => item.name.endsWith(` · ${hookB.id.slice(0, 8)}`));

  assert.equal((await admin('PUT', `/admin/api/webhooks/${hookA.id}`, { ...hookA, enabled: false })).status, 200);
  await worker.tick();
  assert.equal(routineB().isEnabled, true);
  assert.equal((await readMappings()).mappings[hookA.id], undefined);

  assert.equal((await admin('DELETE', `/admin/api/webhooks/${hookA.id}`)).status, 200);
  await worker.tick();
  assert.ok(routineB());

  assert.equal((await sendSignedWebhook(baseUrl, hookB.id, hookB.key, 'ev-reuse-b2', { type: 'push' })).status, 202);
  await worker.tick();
  assert.equal(webhooks.store.value.events.find(e => e.eventId === 'ev-reuse-b2').state, 'completed');
});

test('legacy cleanup without agentId deletes only the routine that carries the deleted webhook marker', async t => {
  const { dir, transcript, startWorker, readMappings } = await createHarness(t);
  const keptHookId = 'abababab-0000-4000-8000-000000000001', deletedHookId = 'cdcdcdcd-0000-4000-8000-000000000002';
  // Same long name on two Bots gives both routines the same ID in the original Host.
  const routine = hookId => ({ id: 'production-deployment-notifications-for-main-clu', name: `Production deployment notifications for main cluster · ${hookId.slice(0, 8)}`,
    prompt: 'Deploy', trigger: { type: 'webhook' }, isEnabled: true });
  transcript.byAgent.set(AGENT_ID, [routine(keptHookId)]);
  transcript.byAgent.set(AGENT_ID_2, [routine(deletedHookId)]);
  await writeFile(join(dir, 'webhook-automations.json'), JSON.stringify({
    version: 1,
    mappings: { [deletedHookId]: { id: 'production-deployment-notifications-for-main-clu', revision: 'legacy' } },
  }));

  await startWorker();
  assert.equal(transcript.byAgent.get(AGENT_ID).length, 1, 'the other Bot keeps its routine');
  assert.equal(transcript.byAgent.get(AGENT_ID_2).length, 0);
  assert.deepEqual((await readMappings()).mappings, {});
});

test('a due reconcile runs while the model is not ready and before claiming waiting events', async t => {
  let clock = 5_000_000;
  const { webhooks, transcript, baseUrl, admin, context, startWorker, readMappings } = await createHarness(t);
  const worker = await startWorker({ reconcileInterval: 30_000, now: () => clock });
  const create = async name => (await admin('POST', '/admin/api/webhooks', {
    name, agentId: AGENT_ID, prompt: `Handle ${name}`, eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  const hookA = await create('Cadence A'), hookB = await create('Cadence B');
  assert.equal((await sendSignedWebhook(baseUrl, hookA.id, hookA.key, 'ev-due-a', { type: 'push' })).status, 202);
  await worker.tick();
  const autoA = (await readMappings()).mappings[hookA.id].id;
  const routineA = () => transcript.byAgent.get(AGENT_ID).find(item => item.id === autoA);

  const turns = context.deps['turn-execution'];
  turns.isRunReady = async () => false;
  assert.equal((await admin('PUT', `/admin/api/webhooks/${hookA.id}`, { ...hookA, enabled: false })).status, 200);
  clock += 30_000;
  await worker.tick();
  assert.equal(routineA().isEnabled, false);

  turns.isRunReady = async () => true;
  for (const eventId of ['ev-due-b1', 'ev-due-b2']) {
    assert.equal((await sendSignedWebhook(baseUrl, hookB.id, hookB.key, eventId, { type: 'push' })).status, 202);
  }
  assert.equal((await admin('DELETE', `/admin/api/webhooks/${hookA.id}`)).status, 200);
  clock += 30_000;
  await worker.tick();
  assert.equal(routineA(), undefined);
  assert.equal((await readMappings()).mappings[hookA.id], undefined);
  assert.equal(webhooks.store.value.events.find(e => e.eventId === 'ev-due-b1').state, 'completed');
});

test('a webhook state reply without a hook list changes nothing', async t => {
  const { transcript, baseUrl, admin, logs, call, startWorker, readMappings } = await createHarness(t);
  let broken = false;
  const worker = await startWorker({ customCall: async (method, body) => (broken && method === 'state' ? {} : call(method, body)) });
  const hook = (await admin('POST', '/admin/api/webhooks', {
    name: 'Malformed State', agentId: AGENT_ID, prompt: 'Run', eventTypes: [], ratePerMinute: 30, enabled: true,
  })).body;
  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-malformed', { type: 'push' })).status, 202);
  await worker.tick();
  const autoId = (await readMappings()).mappings[hook.id].id;

  broken = true;
  await worker.tick();
  assert.ok(transcript.byAgent.get(AGENT_ID).find(item => item.id === autoId));
  assert.ok((await readMappings()).mappings[hook.id]);
  assert.ok(logs.some(message => message.includes('unexpected webhook state')));
});

test('admin edits preserve client-side disabled state while explicit false->true re-enable restores it', async t => {
  const { webhooks, transcript, baseUrl, admin, startWorker, readMappings } = await createHarness(t);
  const worker = await startWorker();

  const hook = (await admin('POST', '/admin/api/webhooks', {
    name: 'Push Watcher', agentId: AGENT_ID, prompt: 'Alert on push', eventTypes: ['push'], ratePerMinute: 30, enabled: true,
  })).body;
  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-e1', { type: 'push' })).status, 202);
  await worker.tick();
  const autoId = (await readMappings()).mappings[hook.id].id;
  const runCount = () => transcript.log.filter(e => e.op === 'runServerAutomationForEvent' && e.automationId === autoId).length;
  assert.equal(runCount(), 1);

  // User disables the automation on the client side.
  await transcript.setAgentAutomationEnabled(AGENT_ID, autoId, false);

  // Event before edit is skipped.
  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-e2', { type: 'push' })).status, 202);
  await worker.tick();
  assert.equal(runCount(), 1);
  assert.equal(webhooks.store.value.events.find(e => e.eventId === 'ev-e2').state, 'skipped');

  // 1. Editing ratePerMinute and eventTypes only must not bump revision or rewrite automation.
  const updatesBeforeRateEdit = transcript.log.filter(e => e.op === 'updateAgentAutomation').length;
  const afterRateEdit = (await admin('PUT', `/admin/api/webhooks/${hook.id}`, {
    name: hook.name, agentId: hook.agentId, prompt: hook.prompt, eventTypes: ['push', 'release'], ratePerMinute: 60, enabled: true,
  })).body;
  assert.equal(afterRateEdit.revision, hook.revision);

  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-e3', { type: 'release' })).status, 202);
  await worker.tick();
  assert.equal(transcript.log.filter(e => e.op === 'updateAgentAutomation').length, updatesBeforeRateEdit);
  assert.equal((await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId).isEnabled, false);
  assert.equal(runCount(), 1);
  assert.equal(webhooks.store.value.events.find(e => e.eventId === 'ev-e3').state, 'skipped');

  // 2. Editing name/prompt while enabled stays true updates name/prompt but preserves client isEnabled: false.
  const afterPromptEdit = (await admin('PUT', `/admin/api/webhooks/${hook.id}`, {
    name: 'Push Watcher v2', agentId: hook.agentId, prompt: 'Updated alert prompt', eventTypes: ['push', 'release'], ratePerMinute: 60, enabled: true,
  })).body;
  assert.notEqual(afterPromptEdit.revision, hook.revision);

  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-e4', { type: 'push' })).status, 202);
  await worker.tick();
  const autoAfterPromptEdit = (await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId);
  assert.equal(autoAfterPromptEdit.name, `Push Watcher v2 · ${hook.id.slice(0, 8)}`);
  assert.equal(autoAfterPromptEdit.prompt, 'Updated alert prompt');
  assert.equal(autoAfterPromptEdit.isEnabled, false);
  assert.equal(runCount(), 1);
  assert.equal(webhooks.store.value.events.find(e => e.eventId === 'ev-e4').state, 'skipped');

  // 3. Rapid admin disable + re-enable (true -> false -> true) before tick must restore isEnabled: true.
  const disabled = (await admin('PUT', `/admin/api/webhooks/${hook.id}`, { ...afterPromptEdit, enabled: false })).body;
  const reenabled = (await admin('PUT', `/admin/api/webhooks/${hook.id}`, { ...disabled, enabled: true })).body;
  assert.equal(reenabled.enabled, true);

  assert.equal((await sendSignedWebhook(baseUrl, hook.id, hook.key, 'ev-e5', { type: 'push' })).status, 202);
  await worker.tick();
  assert.equal((await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === autoId).isEnabled, true);
  assert.equal(runCount(), 2);
  assert.equal(webhooks.store.value.events.find(e => e.eventId === 'ev-e5').state, 'completed');
});

test('closing the worker does not wait for a webhook run still in progress', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'grokbot-webhooks-close-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hook = { id: 'ffffffff-0000-4000-8000-000000000001', agentId: AGENT_ID, name: 'Slow', prompt: 'Run', enabled: true, revision: 'r1' };
  const automation = { id: 'auto-slow', name: `Slow · ${hook.id.slice(0, 8)}`, prompt: 'Run', isEnabled: true, trigger: { type: 'webhook' } };
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const transcript = {
    async getAgentAutomations() { return [structuredClone(automation)]; },
    async runServerAutomationForEvent() { started(); return new Promise(() => {}); },
  };
  const call = async method => method === 'claim'
    ? { event: { id: 'e-slow', eventId: 'ev-slow', runUuid: 'run-slow', body: '{}', digest: 'd', type: '', receivedAt: 0 }, hook }
    : method === 'state' ? { hooks: [hook] } : null;
  const context = {
    deps: { transcript, 'turn-execution': { async isRunReady() { return true; } } },
    host: { log() {} },
    onStop() {},
  };
  const worker = await startLocalWebhooks(context, { call, interval: 600_000, directory: dir });
  await running;
  const outcome = await Promise.race([
    worker.close().then(() => 'closed'),
    new Promise(resolve => { setTimeout(resolve, 1000, 'waiting').unref(); }),
  ]);
  assert.equal(outcome, 'closed');
});

const serverDependencies = existsSync(new URL('../server/node_modules/ws/package.json', import.meta.url));
test('selfhost server exposes authenticated read-only /internal/webhooks/state without leaking keys or prompts', { skip: !serverDependencies && 'run npm ci --prefix host/server' }, async t => {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'grokbot-webhooks-route-'));
  const core = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/listAgents' ? [{ id: AGENT_ID, name: 'Bot' }] : null));
  });
  await new Promise(resolve => core.listen(0, '127.0.0.1', resolve));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const host = await createSelfHostServer({
    dataDir: dir,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: INTERNAL_TOKEN,
    modelAutoSync: false,
  });
  await host.start(0, '127.0.0.1', 0);
  t.after(async () => {
    await host.close();
    await new Promise(resolve => core.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${host.server.address().port}`;

  const unauth = await fetch(`${origin}/internal/webhooks/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(unauth.status, 401);

  const saved = await host.webhooks.save({
    name: 'State Check', agentId: AGENT_ID, prompt: 'Secret prompt text', eventTypes: [], ratePerMinute: 30, enabled: true,
  });
  const res = await fetch(`${origin}/internal/webhooks/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${INTERNAL_TOKEN}` },
    body: '{}',
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, {
    hooks: [{
      id: saved.id,
      agentId: AGENT_ID,
      enabled: true,
      revision: saved.revision,
      enableEpoch: 0,
    }],
  });
  assert.equal('key' in body.hooks[0], false);
  assert.equal('prompt' in body.hooks[0], false);
  assert.equal('name' in body.hooks[0], false);
});
