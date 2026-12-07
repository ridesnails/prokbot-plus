import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { androidIndexHtml, wrapPreload } from '../patchers/patch.mjs';

const client = new URL('../client/', import.meta.url);
const desktop = new URL('../../mac/clients/desktop/', import.meta.url);

const fixturePreload = `
  const { ipcRenderer: ipc, contextBridge: world } = require('electron');
  const t = () => ({ noArgs: null, args: () => null });
  const declarations = { readAttachmentBytes: t().args(), stageAttachmentBytes: t().args(), discardStagedAttachment: t().args() };
  world.exposeInMainWorld('desktop', {
    snapshot: () => ipc.sendSync('sand:boot-snapshot-sync'),
    probe: method => ipc.invoke('dune-rpc:main:probe', method),
    call: (method, args) => ipc.invoke('dune-rpc:main:m:' + method, args),
  });`;

class FakeElement {
  constructor(tag, attrs = {}, text = '', namespaceURI = 'http://www.w3.org/1999/xhtml') {
    this.nodeType = 1;
    this.localName = tag;
    this.tagName = tag.toUpperCase();
    this.attrs = new Map(Object.entries(attrs));
    this.namespaceURI = namespaceURI;
    this.text = text;
    this.children = [];
    this.parentNode = null;
    this.classList = { add() {}, toggle() {} };
    this._observers = null;
  }
  get isConnected() { return this.localName === 'html' || !!this.parentNode?.isConnected; }
  get srcdoc() { return this.getAttribute('srcdoc') ?? ''; }
  set srcdoc(value) { this.setAttribute('srcdoc', value); }
  get attributes() { return Array.from(this.attrs, ([name, value]) => ({ name, value })); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  hasAttribute(name) { return this.attrs.has(name); }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
    this._notify({ type: 'attributes', target: this, attributeName: name });
  }
  removeAttribute(name) {
    if (!this.attrs.delete(name)) return;
    this._notify({ type: 'attributes', target: this, attributeName: name });
  }
  append(...children) {
    for (const child of children) {
      child.parentNode = this;
      this.children.push(child);
    }
    this._notify({ type: 'childList', target: this, addedNodes: children, removedNodes: [] });
  }
  remove() {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    parent.children = parent.children.filter(node => node !== this);
    this.parentNode = null;
    parent._notify({ type: 'childList', target: parent, addedNodes: [], removedNodes: [this] });
  }
  querySelectorAll(selector) {
    const target = selector.toLowerCase();
    const matches = [];
    const walk = node => {
      for (const child of node.children) {
        if (target === '*' || child.localName.toLowerCase() === target) matches.push(child);
        walk(child);
      }
    };
    walk(this);
    return matches;
  }
  _notify(record) {
    for (let node = this; node; node = node.parentNode) {
      for (const observer of node._observers ?? []) observer._emit(record);
    }
  }
  insertAdjacentHTML(position, html) {
    assert.equal(position, 'afterbegin');
    this.leadingHtml = html;
  }
  get outerHTML() {
    const attrs = this.attributes.map(({ name, value }) => ` ${name}="${value}"`).join('');
    return `<${this.localName}${attrs}>${this.leadingHtml ?? ''}${this.text}${this.children.map(child => child.outerHTML).join('')}</${this.localName}>`;
  }
}

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.records = [];
  }
  observe(target, options) {
    this.target = target;
    this.options = options;
    (target._observers ??= new Set()).add(this);
  }
  disconnect() {
    this.target._observers.delete(this);
    this.records = [];
  }
  _emit(record) {
    if (record.type === 'childList' && !this.options?.childList) return;
    if (record.type === 'attributes') {
      if (!this.options?.attributes) return;
      if (this.options.attributeFilter && !this.options.attributeFilter.includes(record.attributeName)) return;
    }
    if (!this.records.length) queueMicrotask(() => {
      const records = this.records;
      this.records = [];
      if (records.length) this.callback(records);
    });
    this.records.push(record);
  }
}

function provideGlobals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else delete globalThis[key]; });
  }
}

async function stageBridge(t) {
  const dir = await mkdtemp(join(tmpdir(), 'prokbot-html-preview-bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'desktop'));
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  for (const name of await readdir(client)) {
    if (name.endsWith('.js') || name.endsWith('.mjs')) await copyFile(new URL(name, client), join(dir, name));
  }
  for (const name of ['i18n.mjs', 'connectors.mjs', 'external-url.mjs', 'dictation.mjs']) {
    await copyFile(new URL(name, desktop), join(dir, 'desktop', name));
  }
  await writeFile(join(dir, 'official-preload.js'), wrapPreload(fixturePreload));
  return pathToFileURL(join(dir, 'bridge.js')).href;
}

function documentFixture(...children) {
  const documentElement = new FakeElement('html'), head = new FakeElement('head'), body = new FakeElement('body');
  documentElement.append(head, body);
  body.append(...children);
  return { documentElement, head, querySelectorAll: selector => documentElement.querySelectorAll(selector) };
}

const attachmentSrc = path => `sand-html-preview://attachment/${encodeURIComponent(path)}`;
const frame = path => new FakeElement('iframe', { sandbox: 'allow-scripts', src: attachmentSrc(path) });
const bytes = text => ({ kind: 'bytes', bytes: Buffer.from(text) });
const flush = () => new Promise(resolve => setImmediate(resolve));
let entry, preview;
test.before(async t => {
  entry = await stageBridge(t);
  preview = await import(new URL('./html-preview.js', entry));
});

test('bridge replaces sand-html-preview iframes with sandboxed static srcdoc from Host attachments', async t => {
  const root = new FakeElement('html');
  const iframe = frame('/exports/demo.html');
  root.append(iframe);

  const events = new EventTarget();
  const hostHtml = '<h1>Preview</h1><script>ignored</script>';
  const stagedHtml = '<h1>Staged preview</h1>';
  const htmlBytes = Buffer.from(hostHtml, 'utf8');
  const reads = [];

  provideGlobals(t, {
    window: {},
    __grokbotAndroidBoot: { settings: { theme: 'dark' }, systemLocale: 'en' },
    grokbotActivityTime: undefined,
    CSS: { supports: () => true },
    document: { documentElement: root, visibilityState: 'visible', querySelector: () => null, querySelectorAll: s => root.querySelectorAll(s) },
    addEventListener: events.addEventListener.bind(events),
    MutationObserver: FakeMutationObserver,
    // The separate Firefox test exercises parsing real markup. This seam drives the real bridge,
    // attachment RPC and filtering against structural documents without a Node DOM dependency.
    DOMParser: class {
      parseFromString(text, mime) {
        assert.equal(mime, 'text/html');
        if (text === hostHtml) return documentFixture(new FakeElement('h1', {}, 'Preview'), new FakeElement('script', {}, 'ignored'));
        assert.equal(text, stagedHtml);
        return documentFixture(new FakeElement('h1', {}, 'Staged preview'));
      }
    },
    Node: { ELEMENT_NODE: 1 },
    HTMLElement: FakeElement,
    getComputedStyle: () => ({ backgroundColor: '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: () => 0,
  });
  t.after(() => events.dispatchEvent(new Event('pagehide')));
  t.mock.timers.enable({ apis: ['setTimeout'] });

  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    if (url === '/events') {
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    }
    if (url === '/local/profile') return Response.json({ displayName: 'Fixture' });
    if (url === '/local/voice/status') return Response.json({ enabled: false });
    if (url === '/local/device') return new Response(null, { status: 204 });
    if (url === '/api/readAttachmentChunk') {
      const { path, offset, length } = JSON.parse(init.body);
      reads.push({ path, offset, length });
      return Response.json({
        totalSize: htmlBytes.length,
        bytesBase64: length ? htmlBytes.subarray(offset, offset + length).toString('base64') : '',
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  await import(entry);
  await flush();

  assert.equal(iframe.getAttribute('sandbox'), '');
  assert.equal(iframe.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(iframe.getAttribute('src'), null);
  assert.ok(reads.length >= 2 && reads.every(r => r.path === '/exports/demo.html'));
  assert.match(iframe.srcdoc, /<h1>Preview<\/h1>/);
  assert.doesNotMatch(iframe.srcdoc, /<script/i);
  assert.match(iframe.srcdoc, /script-src 'none'/);

  const hostReads = reads.length;
  const staged = await window.desktop.call('stageAttachmentBytes', { filename: 'demo.htm', bytes: Buffer.from(stagedHtml) });
  assert.equal(staged.value.ok, true);
  const stagedFrame = frame(staged.value.path);
  root.append(stagedFrame);
  await flush();
  assert.match(stagedFrame.srcdoc, /<h1>Staged preview<\/h1>/);
  assert.equal((await window.desktop.call('discardStagedAttachment', { path: staged.value.path })).ok, true);
  const discardedFrame = frame(staged.value.path);
  root.append(discardedFrame);
  await flush();
  assert.match(discardedFrame.srcdoc, /Could not load.*Source or Download/);
  assert.equal(reads.length, hostReads, 'staged and discarded paths must not reach the Host');
});

test('preview URLs follow the desktop attachment path contract', () => {
  const { parseHtmlPreviewUrl } = preview;
  for (const [input, path] of [
    ['SAND-HTML-PREVIEW://ATTACHMENT/%2Ftmp%2Fdemo.HTM', '/tmp/demo.HTM'],
    [attachmentSrc('file:///tmp/示例.html'), 'file:///tmp/示例.html'],
    [attachmentSrc('/files/demo%20two.html'), '/files/demo%20two.html'],
    ['sand-html-preview://attachment/%2Fdemo.html?unused=1#unused', '/demo.html'],
  ]) assert.deepEqual(parseHtmlPreviewUrl(input), { ok: true, path });
  for (const input of [
    'https://attachment/demo.html', 'sand-html-preview://other/demo.html', 'sand-html-preview://attachment:123/demo.html',
    'sand-html-preview://attachment:443/demo.html', 'sand-html-preview://attachment\\evil/demo.html',
    'sand-html-preview://user@attachment/demo.html', 'sand-html-preview://:pass@attachment/demo.html',
    'sand-html-preview://attachment/', attachmentSrc(' \t '), attachmentSrc('demo.txt'),
    attachmentSrc('bad\0.html'), 'sand-html-preview://attachment/%Q0.html', 'sand-html-preview://attachment/%2564emo%252Ehtml',
  ]) assert.deepEqual(parseHtmlPreviewUrl(input), { ok: false }, input);
});

test('HTML bytes decode as UTF-8 or BOM-marked UTF-16', () => {
  const expected = '<p>例😀</p>';
  const le = Buffer.from(expected, 'utf16le');
  for (const encoded of [
    Buffer.from(expected), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(expected)]),
    Buffer.concat([Buffer.from([0xff, 0xfe]), le]), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]),
  ]) assert.equal(preview.decodeHtmlBytes(encoded), expected);
});

test('sanitization preserves static content and filters DOM elements and attributes', () => {
  const SVG = 'http://www.w3.org/2000/svg';
  const img = new FakeElement('img', { src: ' \tDaTa:image/png;base64,AA==', srcset: 'https://example.invalid/large.png', onError: 'run()' });
  const image = new FakeElement('image', { 'xlink:href': 'data:image/png;base64,AA==' }, '', SVG);
  const use = new FakeElement('use', { href: '#shape', 'xml:base': 'https://example.invalid/' }, '', SVG);
  const animation = new FakeElement('set', { attributeName: 'href', to: 'grokbot-local://agent/demo' }, '', SVG);
  const anchor = new FakeElement('a', { href: '#shape', target: '_blank', ping: '//example.invalid' }, 'Inside');
  const external = new FakeElement('area', { href: 'grokbot-local://agent/demo', 'xlink:href': 'https://example.invalid', target: '_blank', download: '', rel: 'external' });
  const refresh = new FakeElement('meta', { 'http-equiv': 'ReFrEsH', content: '0; url=https://example.invalid' });
  const title = new FakeElement('title', {}, 'Report');
  const doc = documentFixture(img, image, use, animation, anchor, external, new FakeElement('iframe', { srcdoc: 'ignored' }));
  doc.head.append(title, refresh, new FakeElement('link', { href: '//example.invalid/style.css' }));
  const output = preview.sanitizeStaticPreviewHtml('<html fixture>', { parseHtml: text => {
    assert.equal(text, '<html fixture>');
    return doc;
  } });
  assert.match(output, /^<!doctype html>\n<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"[^>]+><meta name="referrer" content="no-referrer"><title>Report/);
  assert.match(output, /<img src=" \tDaTa:image\/png;base64,AA=="/);
  assert.match(output, /<image xlink:href="data:image\/png;base64,AA=="/);
  assert.match(output, /<use href="#shape"><\/use>/);
  assert.match(output, /<a href="about:srcdoc#shape">Inside<\/a><area>/);
  assert.doesNotMatch(output, /<iframe|<set|ReFrEsH|srcset|onError|grokbot-local:|example\.invalid/);
});

test('a missing parser fails closed and notices escape HTML', t => {
  provideGlobals(t, { DOMParser: undefined });
  assert.match(preview.sanitizeStaticPreviewHtml('<script>untrusted</script>'), /Could not load.*Source or Download/);
  assert.doesNotMatch(preview.sanitizeStaticPreviewHtml('<script>untrusted</script>'), /untrusted/);
  assert.match(preview.buildNoticeHtml(`&<>"'`), /&amp;&lt;&gt;&quot;&#39;/);
});

test('the latest connected preview wins and unrelated frames keep their own source', async t => {
  const root = new FakeElement('html');
  provideGlobals(t, { document: { documentElement: root }, MutationObserver: FakeMutationObserver });
  const pending = new Map();
  const dispose = preview.installHtmlPreviewFrames({
    readAttachmentBytes: ({ path }) => new Promise(resolve => pending.set(path, resolve)),
    parseHtml: text => documentFixture(new FakeElement('p', {}, text)),
  });
  t.after(dispose);
  const iframe = frame('one.html');
  const unrelated = new FakeElement('iframe', { sandbox: 'allow-scripts', src: 'about:blank' });
  const group = new FakeElement('div');
  group.append(iframe);
  root.append(group, unrelated);
  await flush();
  iframe.setAttribute('src', attachmentSrc('two.htm'));
  iframe.setAttribute('sandbox', 'allow-scripts');
  await flush();
  pending.get('two.htm')(bytes('New preview'));
  await flush();
  pending.get('one.html')(bytes('Stale preview'));
  await flush();
  assert.match(iframe.srcdoc, /New preview/);
  assert.equal(iframe.getAttribute('sandbox'), '');
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('src', attachmentSrc('two.htm'));
  await flush();
  assert.equal(iframe.getAttribute('sandbox'), '');
  assert.equal(iframe.getAttribute('src'), null);
  assert.match(iframe.srcdoc, /New preview/);
  assert.equal(unrelated.getAttribute('sandbox'), 'allow-scripts');

  iframe.setAttribute('src', 'about:blank');
  await flush();
  assert.equal(iframe.getAttribute('srcdoc'), null, 'srcdoc must not override the new src');
  assert.equal(iframe.getAttribute('src'), 'about:blank');
  iframe.setAttribute('src', attachmentSrc('detached.html'));
  await flush();
  group.remove();
  await flush();
  pending.get('detached.html')(bytes('Detached preview'));
  await flush();
  assert.equal(iframe.srcdoc, '');
});

test('preview failures produce localized notices instead of a blank frame', async t => {
  const root = new FakeElement('html');
  provideGlobals(t, { document: { documentElement: root }, MutationObserver: FakeMutationObserver });
  const reads = [];
  t.after(preview.installHtmlPreviewFrames({ readAttachmentBytes: async ({ path }) => {
    reads.push(path);
    if (path === 'throw.html') throw new Error('private reason');
    return { 'large.html': { kind: 'too-large' }, 'missing.html': null, 'unexpected.html': { kind: 'broken' }, 'empty.html': bytes(' \n\t') }[path];
  } }));
  const cases = [
    ['large.html', /too large.*Download/], ['missing.html', /Could not load.*Source or Download/],
    ['throw.html', /Could not load.*Source or Download/], ['unexpected.html', /Could not load.*Source or Download/],
    ['empty.html', /attachment is empty/], ['invalid.txt', /Invalid HTML attachment/],
  ];
  const frames = cases.map(([path]) => frame(path));
  root.append(...frames);
  await flush();
  frames.forEach((iframe, index) => {
    assert.match(iframe.srcdoc, cases[index][1]);
    assert.doesNotMatch(iframe.srcdoc, /private reason/);
  });
  assert.ok(!reads.includes('invalid.txt'));
});

const hasFirefox = spawnSync('firefox', ['--version'], { stdio: 'ignore' }).status === 0;
test('real Firefox isolates sanitized srcdoc with zero leaks and keeps clicked fragment links in about:srcdoc',
  { skip: !hasFirefox && 'firefox binary not available', timeout: 20000 }, async t => {
    const htmlPreviewSource = await readFile(new URL('html-preview.js', client), 'utf8');
    const i18nSource = await readFile(new URL('i18n.mjs', desktop), 'utf8');
    const leaks = [];
    let indexHits = 0;
    let report = null;
    const reported = Promise.withResolvers();
    let origin = '';
    // The Android release package has no web/; there the Android entry page carries the CSP instead.
    const webPatcher = await import('../../web/patchers/patch.mjs').catch(error => {
      if (error?.code === 'ERR_MODULE_NOT_FOUND') return null;
      throw error;
    });
    const indexHtml = webPatcher?.webIndexHtml ?? androidIndexHtml;

    const server = createServer((req, res) => {
      const url = new URL(req.url, origin || 'http://127.0.0.1');
      if (url.pathname.startsWith('/leak/')) {
        leaks.push(url.pathname);
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end('leaked');
      }
      if (url.pathname === '/index.html') {
        indexHits++;
        const basePage = '<!doctype html><html><head>' +
          '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data: blob:; connect-src \'self\' ws: sand-media:; frame-src sand-html-preview: sand-canvas: sand-mcp-app: sand-visualization:;">' +
          '<script type="module" crossorigin src="./assets/index-fixture.js"></script></head><body></body></html>';
        // Confirm the patchers preserve a valid CSP entry; serve the patched CSP with our harness script.
        assert.match(androidIndexHtml(basePage), /frame-src sand-html-preview:/);
        const patched = indexHtml(basePage)
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')
          .replace(/<link\b[^>]*>/g, '')
          .replace('</head>', '<script type="module" src="/harness.js"></script></head>');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(patched);
      }
      if (url.pathname === '/html-preview.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        return res.end(htmlPreviewSource);
      }
      if (url.pathname === '/desktop/i18n.mjs') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        return res.end(i18nSource);
      }
      if (url.pathname === '/harness.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        return res.end(`
          import { installHtmlPreviewFrames } from '/html-preview.js';
          const rawHtml = ${JSON.stringify(
            '<!doctype html><html><head>' +
            '<meta http-equiv="refresh" content="0;url=__ORIGIN__/leak/refresh">' +
            '<link rel="stylesheet" href="__ORIGIN__/leak/style.css">' +
            '<style>@import url("__ORIGIN__/leak/import.css"); h1 { color: rgb(12, 34, 56); } body { background: url("__ORIGIN__/leak/css-bg.png"); }</style>' +
            '</head><body>' +
            '<h1>Static Report</h1>' +
            '<svg><defs><rect id="box" width="10" height="10"></rect></defs><use href="#box"></use><set attributeName="href" to="__ORIGIN__/leak/svg"></set></svg>' +
            '<img id="ok-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">' +
            '<img id="bad-img" src="__ORIGIN__/leak/img.png" onerror="fetch(\'__ORIGIN__/leak/onerror\')">' +
            '<a id="toc" href="#sec2" target="_top">Jump</a><div id="sec2">Target</div>' +
            '<a id="ext" href="__ORIGIN__/leak/nav" target="_top">External</a>' +
            '<a id="deep" href="grokbot-local://agent/demo">Deep</a>' +
            '<iframe src="__ORIGIN__/leak/nested"></iframe>' +
            '<script>fetch("__ORIGIN__/leak/script");</script>' +
            '</body></html>',
          )}.replaceAll('__ORIGIN__', location.origin);
          const dispose = installHtmlPreviewFrames({
            readAttachmentBytes: async ({ path }) => {
              if (path !== '/exports/report.html') return null;
              return { kind: 'bytes', bytes: new TextEncoder().encode(rawHtml) };
            },
          });
          const frame = document.createElement('iframe');
          frame.setAttribute('sandbox', 'allow-scripts');
          frame.setAttribute('src', 'sand-html-preview://attachment/' + encodeURIComponent('/exports/report.html'));
          frame.addEventListener('load', () => {
            if (!frame.srcdoc) return;
            setTimeout(() => {
              let opaqueBlocked = false;
              try { opaqueBlocked = frame.contentDocument === null; } catch { opaqueBlocked = true; }
              // Mount the exact sanitized srcdoc in an inspectable frame solely to verify rendered DOM
              // and real click navigation of rewritten about:srcdoc#fragment links.
              const probe = document.createElement('iframe');
              probe.srcdoc = frame.srcdoc;
              probe.addEventListener('load', () => {
                const doc = probe.contentDocument;
                const toc = doc.querySelector('#toc');
                const okImg = doc.querySelector('#ok-img');
                toc.click();
                setTimeout(() => {
                  const payload = {
                    sandbox: frame.getAttribute('sandbox'),
                    referrerpolicy: frame.getAttribute('referrerpolicy'),
                    src: frame.getAttribute('src'),
                    opaqueBlocked,
                    h1: doc.querySelector('h1')?.textContent ?? null,
                    okImgSrc: okImg?.getAttribute('src') ?? null,
                    okImgLoaded: Boolean(okImg?.complete && okImg?.naturalWidth === 1),
                    badImgSrc: doc.querySelector('#bad-img')?.getAttribute('src') ?? null,
                    badImgOnError: doc.querySelector('#bad-img')?.getAttribute('onerror') ?? null,
                    tocHref: toc?.getAttribute('href') ?? null,
                    tocTarget: toc?.getAttribute('target') ?? null,
                    afterClickUrl: probe.contentWindow.location.href,
                    extHref: doc.querySelector('#ext')?.getAttribute('href') ?? null,
                    deepHref: doc.querySelector('#deep')?.getAttribute('href') ?? null,
                    svgUseHref: doc.querySelector('use')?.getAttribute('href') ?? null,
                    scripts: doc.querySelectorAll('script').length,
                    nestedIframes: doc.querySelectorAll('iframe').length,
                    links: doc.querySelectorAll('link').length,
                    sets: doc.querySelectorAll('set').length,
                    refreshMeta: doc.querySelectorAll('meta[http-equiv="refresh" i]').length,
                    cspMeta: doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? null,
                  };
                  dispose();
                  fetch('/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
                }, 300);
              }, { once: true });
              document.body.append(probe);
            }, 300);
          });
          document.body.append(frame);
        `);
      }
      if (url.pathname === '/report' && req.method === 'POST') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200);
          res.end('ok');
          reported.resolve();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
    const profile = await mkdtemp(join(tmpdir(), 'grokbot-ff-html-preview-'));
    const ff = spawn('firefox', ['--headless', '--no-remote', '--profile', profile, `${origin}/index.html`], { stdio: 'ignore' });
    t.after(async () => {
      ff.kill('SIGKILL');
      await once(ff, 'exit').catch(() => {});
      await new Promise(resolve => server.close(resolve));
      await rm(profile, { recursive: true, force: true });
    });

    await Promise.race([
      reported.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Firefox preview harness timed out')), 15000)),
    ]);

    assert.deepEqual(leaks, [], `preview leaked network requests: ${leaks.join(', ')}`);
    assert.equal(indexHits, 1, 'fragment click must not navigate the iframe back to the parent page');
    assert.equal(report.sandbox, '');
    assert.equal(report.referrerpolicy, 'no-referrer');
    assert.equal(report.src, null);
    assert.equal(report.opaqueBlocked, true);
    assert.equal(report.h1, 'Static Report');
    assert.match(report.okImgSrc, /^data:image\/gif;base64,/);
    assert.equal(report.okImgLoaded, true);
    assert.equal(report.badImgSrc, null);
    assert.equal(report.badImgOnError, null);
    assert.equal(report.tocHref, 'about:srcdoc#sec2');
    assert.equal(report.tocTarget, null);
    assert.equal(report.afterClickUrl, 'about:srcdoc#sec2');
    assert.equal(report.extHref, null);
    assert.equal(report.deepHref, null);
    assert.equal(report.svgUseHref, '#box');
    assert.equal(report.scripts, 0);
    assert.equal(report.nestedIframes, 0);
    assert.equal(report.links, 0);
    assert.equal(report.sets, 0);
    assert.equal(report.refreshMeta, 0);
    assert.match(report.cspMeta, /script-src 'none'/);
  });
