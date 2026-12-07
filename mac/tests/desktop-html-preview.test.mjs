import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAttachmentUploads } from '../clients/desktop/attachment-uploads.mjs';
import { createAttachmentHandlers } from '../clients/desktop/attachments.mjs';
import { createHtmlPreview, HTML_PREVIEW_CSP, parseHtmlPreviewUrl } from '../clients/desktop/html-preview.mjs';

const server = 'https://host.example.test';
const previewUrl = path => `sand-html-preview://attachment/${encodeURIComponent(path)}`;
const main = new URL('../clients/desktop/main.mjs', import.meta.url);
const html = '<!doctype html><p>预览</p>';
const officialCsp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; worker-src 'none'; child-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";

let desktopRun = 0;

async function startDesktop(t) {
  const run = ++desktopRun;
  const entry = `${main.href}?run=${run}`;
  const appData = await mkdtemp(join(tmpdir(), 'prokbot-html-preview-'));
  t.after(() => rm(appData, { recursive: true, force: true }));
  const profile = join(appData, 'Grok Bot Local');
  await mkdir(profile);
  await writeFile(join(profile, 'connection.json'), JSON.stringify({ server, deviceId: 'test-device', encryptedToken: '' }));

  let startup, workspace;
  const calls = [], external = [], ipc = new Map();
  const newSession = () => {
    const handlers = new Map();
    return { handlers, setSpellCheckerEnabled() {}, protocol: { handle(scheme, handler) {
      assert.equal(handlers.has(scheme), false, 'protocol registered twice on one session');
      handlers.set(scheme, handler);
    } }, webRequest: { onBeforeRequest(listener) { this.filter = listener; } } };
  };
  const defaultSession = newSession();
  const app = Object.assign(new EventEmitter(), {
    setPath() {}, setName() {}, setAppUserModelId() {}, disableHardwareAcceleration() {},
    setAsDefaultProtocolClient() {}, getApplicationNameForProtocol: () => '',
    commandLine: { appendSwitch() {}, getSwitchValue: () => '' },
    getPath: () => appData, getVersion: () => 'test', getLocale: () => 'en',
    requestSingleInstanceLock: () => true, isReady: () => true, focus() {}, quit() {},
    whenReady() {
      calls.push('whenReady');
      return { then(start) { startup = Promise.resolve().then(start); return startup; } };
    },
  });
  let nextId = 0;
  const electron = {
    app,
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), { id: ++nextId, mainFrame: {}, session: defaultSession, send() {}, setWindowOpenHandler() {} });
      destroyed = false;
      setBackgroundColor() {}
      setTitleBarOverlay() {}
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; this.emit('closed'); }
      async loadFile(file) {
        if (file.endsWith('index.html')) {
          workspace = this;
          app.emit('workspace-loaded', this);
        }
      }
    },
    clipboard: {}, dialog: {}, ipcMain: { on() {}, handle: (channel, handler) => ipc.set(channel, handler) },
    MessageChannelMain: null, Menu: { setApplicationMenu() {}, buildFromTemplate() {} },
    nativeImage: { createFromPath() {} }, nativeTheme: new EventEmitter(), Notification: null,
    protocol: { registerSchemesAsPrivileged: schemes => calls.push(schemes) },
    safeStorage: { isEncryptionAvailable: () => true, decryptString: () => 'fixture'.repeat(3) },
    screen: {}, session: { defaultSession }, shell: { openExternal: url => external.push(url) },
    Tray: class extends EventEmitter { setToolTip() {} setContextMenu() {} },
  };
  globalThis.desktopHtmlPreviewElectronStub = electron;
  process.resourcesPath = profile;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === `${server}/api/readAttachmentChunk`) {
      const { path, length } = JSON.parse(options.body);
      assert.equal(path, '/exports/demo.html');
      return Response.json({ totalSize: Buffer.byteLength(html), bytesBase64: length ? Buffer.from(html).toString('base64') : '' });
    }
    return Response.json({});
  });
  const sources = {
    electron: `export const { ${Object.keys(electron).join(', ')} } = globalThis.desktopHtmlPreviewElectronStub;`,
    // Supply a preload contract and replace services that need unpacked official assets.
    'node:fs/promises': `import { readFile as read } from 'node:fs/promises';
      export { mkdir } from 'node:fs/promises';
      export const readFile = (file, ...args) => file.endsWith('electron-preload/preload.cjs')
        ? Promise.resolve('({logoutCursor:x().noArgs})') : read(file, ...args);`,
    './local-exec.mjs': 'export const createLocalExec = () => ({ handlers: {}, close() {} });',
    './browser-providers.mjs': 'export const createBrowserProviders = () => ({ handlers: {}, close() {} });',
    './sounds.mjs': 'export const createSounds = () => null;',
    './notifications.mjs': 'export const createNotifications = () => ({ stop() {} }); export const agentFromLink = () => null;',
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === entry && Object.hasOwn(sources, specifier)) {
        return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(`// run ${run}\n${sources[specifier]}`)}` };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    await import(entry);
    await startup;
    assert.ok(workspace, 'workspace loaded using the saved test connection');
    return { app, calls, defaultSession, external, ipc, newSession, workspace };
  } finally {
    hooks.deregister();
    delete globalThis.desktopHtmlPreviewElectronStub;
    delete process.resourcesPath;
  }
}

function cancelRequest(session, url, webContentsId) {
  return new Promise(resolve => session.webRequest.filter({ url, webContentsId }, ({ cancel }) => resolve(cancel)));
}

test('desktop registers HTML previews before readiness and allows workspace requests only', async t => {
  const { app, calls, defaultSession, external, ipc, newSession, workspace } = await startDesktop(t);
  const scheme = { scheme: 'sand-html-preview', privileges: { standard: true, secure: true } };
  const otherSession = newSession();
  app.emit('session-created', otherSession);
  const url = previewUrl('/exports/demo.html');

  await t.test('registers only standard and secure privileges before app.whenReady', () => {
    assert.deepEqual(calls, [[scheme], 'whenReady']);
  });
  await t.test('handles the scheme only in the default session', () => {
    assert.equal(typeof defaultSession.handlers.get(scheme.scheme), 'function');
    assert.equal(otherSession.handlers.has(scheme.scheme), false);
  });
  await t.test('allows the preview URL but not unrelated HTTPS traffic', async () => {
    const id = workspace.webContents.id;
    for (const asset of ['file:///app/index.html', 'data:text/plain,ok', 'blob:null/id', 'devtools://devtools',
      `${server}/api/listAgents`, 'wss://host.example.test/events']) {
      assert.equal(await cancelRequest(defaultSession, asset, id), false, asset);
    }
    assert.equal(await cancelRequest(defaultSession, 'https://example.com', id), true);
    assert.equal(await cancelRequest(defaultSession, 'invalid url', id), true);
    assert.equal(await cancelRequest(defaultSession, url, id), false);
    assert.equal(await cancelRequest(defaultSession, url, id + 1), true);
    assert.equal(await cancelRequest(defaultSession, url, null), true);
  });
  await t.test('blocks preview subframes from leaving the scheme without opening a browser', () => {
    const other = 'https://example.com';
    const anotherPreview = previewUrl('another.htm');
    const navigates = (from, to, isMainFrame = false) => {
      let prevented = false;
      const details = { isMainFrame, frame: from ? { url: from } : null, url: to, preventDefault: () => { prevented = true; } };
      workspace.webContents.emit('will-frame-navigate', details);
      return !prevented;
    };
    assert.equal(navigates(url, other), false);
    assert.equal(navigates(url, anotherPreview), true);
    assert.equal(navigates(other, other), true);
    assert.equal(navigates(null, other), true);
    assert.equal(navigates(url, other, true), true);
    assert.deepEqual(external, []);
  });
  await t.test('reads workspace attachments until the window closes or the user disconnects', async () => {
    const handle = defaultSession.handlers.get(scheme.scheme);
    const request = new Request(url);
    assert.equal(await (await handle(request)).text(), html);
    workspace.destroyed = true;
    assert.equal(await cancelRequest(defaultSession, url, workspace.webContents.id), true);
    workspace.destroy();
    assert.equal((await handle(request)).status, 503);
    assert.equal(await cancelRequest(defaultSession, url, workspace.webContents.id), true);

    const loaded = once(app, 'workspace-loaded');
    app.emit('activate');
    const [reopened] = await loaded;
    assert.equal(await (await handle(request)).text(), html);
    const event = { sender: reopened.webContents, senderFrame: reopened.webContents.mainFrame };
    const result = await ipc.get('dune-rpc:main:m:logoutCursor')(event);
    assert.equal(result.ok, true);
    assert.equal((await handle(request)).status, 503);
    assert.equal(await cancelRequest(defaultSession, url, reopened.webContents.id), true);
  });
});

test('grokbot-local:disconnect clears HTML previews even while the workspace window stays open', async t => {
  const { defaultSession, ipc, workspace } = await startDesktop(t);
  const handle = defaultSession.handlers.get('sand-html-preview');
  const request = new Request(previewUrl('/exports/demo.html'));
  assert.equal((await handle(request)).status, 200);
  const event = { sender: workspace.webContents, senderFrame: workspace.webContents.mainFrame };
  assert.deepEqual(await ipc.get('grokbot-local:disconnect')(event), { ok: true });
  assert.equal(workspace.isDestroyed(), false);
  assert.equal((await handle(request)).status, 503);
});

test('HTML preview URLs decode the attachment path exactly once', () => {
  for (const path of ['C:\\staging\\草稿 1.html', '/exports/中文 %2F.HTM', 'file:///exports/a%20b.html', '//exports/page.html']) {
    assert.deepEqual(parseHtmlPreviewUrl(previewUrl(path)), { ok: true, path });
  }
  assert.deepEqual(parseHtmlPreviewUrl('sand-html-preview://ATTACHMENT/demo.html'), { ok: true, path: 'demo.html' });
  for (const [url, status] of [
    ['not a URL', 400],
    ['https://attachment/demo.html', 400],
    ['sand-html-preview://other/demo.html', 404],
    ['sand-html-preview://attachment:9000/demo.html', 404],
    ['sand-html-preview://user@attachment/demo.html', 404],
    ['sand-html-preview://:password@attachment/demo.html', 404],
    [previewUrl('/exports/demo.html.pdf'), 404],
    [previewUrl(''), 400],
    [previewUrl(' \t'), 400],
    [previewUrl('demo\0.html'), 400],
    ['sand-html-preview://attachment/%E0%A4%A', 400],
  ]) assert.deepEqual(parseHtmlPreviewUrl(url), { ok: false, status }, url);
});

test('GET and HEAD use the exact CSP and pass the unmodified decoded path to the reader', async () => {
  const preview = createHtmlPreview();
  const path = 'file:///exports/%E8%8D%89%20稿.HTM';
  const calls = [];
  preview.setReader(input => {
    calls.push(input);
    return { kind: 'bytes', bytes: new TextEncoder().encode(html) };
  });
  assert.equal(HTML_PREVIEW_CSP, officialCsp);
  for (const method of ['GET', 'HEAD']) {
    const response = await preview.handleRequest(new Request(previewUrl(path), { method }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-security-policy'), officialCsp);
    assert.equal(await response.text(), method === 'GET' ? html : '');
  }
  assert.deepEqual(calls, [{ path }, { path }]);
});

test('preview errors cannot be cached or returned as HTML', async () => {
  const preview = createHtmlPreview();
  const request = new Request(previewUrl('demo.html'));
  async function expectError(input, status) {
    const response = await preview.handleRequest(input);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
  }
  await expectError(new Request(previewUrl('')), 400);
  await expectError(new Request(previewUrl('demo.txt')), 404);
  await expectError(new Request(request, { method: 'POST' }), 405);
  await expectError(request, 503);
  for (const result of [null, { kind: 'too-large', size: 30_000_000 }, { kind: 'bytes', bytes: 'not bytes' }]) {
    preview.setReader(() => result);
    await expectError(request, 404);
  }
  preview.setReader(async () => { throw new Error('test read failed'); });
  await expectError(request, 503);
  preview.clearReader();
  await expectError(request, 503);
});

test('the real attachment reader previews both a staged HTML file and a chunked remote attachment', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'prokbot-html-preview-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const remotePath = '/exports/远程 HTML.htm';
  const chunk = 4 * 1024 * 1024;
  const remoteBytes = Buffer.from(`${html}<!--${'x'.repeat(chunk)}-->`);
  const reads = [];
  const command = async (method, { path, offset, length }) => {
    assert.equal(method, 'readAttachmentChunk');
    assert.equal(path, remotePath);
    reads.push([offset, length]);
    return { totalSize: remoteBytes.length, bytesBase64: remoteBytes.subarray(offset, offset + length).toString('base64') };
  };
  const uploads = createAttachmentUploads({ profile, command });
  const reader = createAttachmentHandlers({ withStaged: uploads.withStaged, command });
  const preview = createHtmlPreview();
  preview.setReader(reader.readAttachmentBytes);

  const staged = await uploads.handlers.stageAttachmentBytes({ filename: '本地 草稿.html', bytes: Buffer.from(html) });
  assert.equal(staged.ok, true);
  const local = await preview.handleRequest(new Request(previewUrl(staged.path)));
  assert.equal(local.status, 200);
  assert.equal(await local.text(), html);
  assert.deepEqual(reads, []);

  const remote = await preview.handleRequest(new Request(previewUrl('file:///exports/%E8%BF%9C%E7%A8%8B%20HTML.htm')));
  assert.equal(remote.status, 200);
  assert.deepEqual(Buffer.from(await remote.arrayBuffer()), remoteBytes);
  assert.deepEqual(reads, [[0, 0], [0, chunk], [chunk, remoteBytes.length - chunk]]);
});
