import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import http from "node:http";
import test from "node:test";

// ConnectorMcp loads the MCP SDK from host/server/node_modules, which release packages do not include.
const dependencies = existsSync(
  new URL("../server/node_modules/@modelcontextprotocol/sdk/package.json", import.meta.url),
);
const { ConnectorMcp, isStaleSessionError } = dependencies
  ? await import("../server/connectors-mcp.mjs")
  : {};
const { StreamableHTTPError } = dependencies
  ? await import("../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js")
  : {};
const { SseError } = dependencies
  ? await import("../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/sse.js")
  : {};
const { McpError } = dependencies
  ? await import("../server/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js")
  : {};

async function startStreamableFixture(t, extraRow = {}) {
  let activeSession = null;
  let sessionSeq = 0;
  let mode = "ok";
  let toolWrites = 0;
  let page2Fail404 = false;
  let failList404 = false;
  let releaseSlow = null;
  const events = [];

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const sid = req.headers["mcp-session-id"];

    if (req.method === "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      events.push(`delete:${sid ?? "-"}`);
      res.writeHead(200);
      res.end();
      return;
    }

    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }

    const method = message.method;
    events.push(`${method}:${sid ?? "-"}`);

    if (method === "initialize") {
      activeSession = `S${++sessionSeq}`;
      res.setHeader("mcp-session-id", activeSession);
    } else if (
      sid !== activeSession ||
      (mode === "always-404" && method === "tools/call") ||
      (failList404 && method === "tools/list")
    ) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Session not found");
      return;
    }

    if (method === "tools/call") {
      const argMode = message.params?.arguments?.mode;
      if (argMode === "slow") {
        await new Promise((resolve) => {
          releaseSlow = resolve;
        });
      }
      toolWrites++;
      const effectiveMode = argMode ?? mode;
      if (effectiveMode === "500") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("internal server error");
        return;
      }
      if (effectiveMode === "500-invalid-session") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("internal server error: invalid session");
        return;
      }
      if (effectiveMode === "jsonrpc-404") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: 404, message: "resource not found" },
          }),
        );
        return;
      }
    }

    if (method === "tools/list" && page2Fail404 && message.params?.cursor) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Session not found");
      return;
    }

    if (message.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    let result = {};
    if (method === "initialize") {
      result = {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-mcp", version: "1.0.0" },
      };
    } else if (method === "tools/list") {
      result =
        page2Fail404 && !message.params?.cursor
          ? { tools: [{ name: "echo", inputSchema: { type: "object" } }], nextCursor: "page-2" }
          : { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
    } else if (method === "tools/call") {
      result = { content: [{ type: "text", text: `ok:${activeSession}:${toolWrites}` }] };
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const row = {
    id: "remote-1",
    numericId: "9001",
    enabled: true,
    installed: true,
    url: `http://127.0.0.1:${port}/mcp`,
    transport: "http",
    disabledTools: [],
    tools: [],
    ...extraRow,
  };
  const store = {
    find: (id) => (id === row.id || id === row.numericId ? row : null),
    update: async (_row, fn) => fn(),
  };
  const connector = new ConnectorMcp(store, { headers: async () => ({}) });

  t.after(async () => {
    releaseSlow?.();
    await connector.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  return {
    connector,
    events,
    get toolWrites() {
      return toolWrites;
    },
    releaseSlow() {
      releaseSlow?.();
    },
    resetCounters() {
      events.length = 0;
      toolWrites = 0;
    },
    restart() {
      activeSession = "expired-after-restart";
    },
    setMode(next) {
      mode = next;
    },
    setPage2Fail404(value) {
      page2Fail404 = value;
    },
    setFailList404(value) {
      failList404 = value;
    },
  };
}

async function startSseFixture(t) {
  let activeSession = null;
  let sessionSeq = 0;
  const streams = new Map();
  const events = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/sse") {
      const sid = `SSE${++sessionSeq}`;
      activeSession = sid;
      events.push(`sse-open:${sid}`);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`event: endpoint\ndata: /messages?sessionId=${sid}\n\n`);
      streams.set(sid, res);
      req.on("close", () => streams.delete(sid));
      return;
    }
    if (req.method === "POST" && url.pathname === "/messages") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const sid = url.searchParams.get("sessionId");
      const message = JSON.parse(raw);
      events.push(`${message.method}:${sid}`);
      if (sid !== activeSession) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Session not found");
        return;
      }
      res.writeHead(202);
      res.end();
      if (message.id === undefined) return;
      const stream = streams.get(sid);
      let result = {};
      if (message.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-sse", version: "1.0.0" },
        };
      } else if (message.method === "tools/list") {
        result = { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
      } else if (message.method === "tools/call") {
        result = { content: [{ type: "text", text: `sse-ok:${sid}` }] };
      }
      stream?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const row = {
    id: "sse-1",
    enabled: true,
    installed: true,
    url: `http://127.0.0.1:${port}/sse`,
    transport: "sse",
    disabledTools: [],
    tools: [],
  };
  const store = {
    find: (id) => (id === row.id ? row : null),
    update: async (_row, fn) => fn(),
  };
  const connector = new ConnectorMcp(store, { headers: async () => ({}) });

  t.after(async () => {
    await connector.shutdown();
    for (const stream of streams.values()) stream.end();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  return {
    connector,
    events,
    restart() {
      activeSession = "expired-sse";
    },
    resetCounters() {
      events.length = 0;
    },
  };
}

test("isStaleSessionError matches only explicit transport HTTP 404, never JSON-RPC or non-404", { skip: !dependencies }, () => {
  assert.equal(isStaleSessionError(new StreamableHTTPError(404, "Session not found")), true);
  assert.equal(isStaleSessionError(new SseError(404, "Session not found")), true);
  assert.equal(isStaleSessionError(new Error("Error POSTing to endpoint (HTTP 404): Session not found")), true);
  assert.equal(isStaleSessionError({ status: 404 }), true);
  assert.equal(isStaleSessionError({ response: { status: 404 } }), true);

  for (const error of [
    null,
    undefined,
    "session not found",
    new McpError(404, "resource not found"),
    new McpError(404, "Error POSTing to endpoint (HTTP 404): spoofed"),
    new StreamableHTTPError(500, "Error POSTing to endpoint: internal server error: invalid session"),
    new StreamableHTTPError(500, "Error POSTing to endpoint (HTTP 404): spoofed"),
    new SseError(500, "invalid session"),
    new Error("Error POSTing to endpoint (HTTP 500): Error POSTing to endpoint (HTTP 404):"),
    { message: "session not found" },
    { status: 500, message: "internal server error: invalid session" },
    { code: 404, message: "bare json-rpc code" },
    { status: 502, response: { status: 404 } },
  ]) {
    assert.equal(isStaleSessionError(error), false, String(error?.message ?? error));
  }
});

test("Streamable HTTP connector recovers once on HTTP 404 for call and tools, including numericId and remote-mcp plugin", { skip: !dependencies }, async (t) => {
  for (const extraRow of [{}, { pluginId: "pkg-remote", pluginRuntime: "remote-mcp" }]) {
    const fx = await startStreamableFixture(t, extraRow);
    const discovered = await fx.connector.tools("remote-1");
    assert.equal(discovered.length, 1);
    const first = await fx.connector.call("remote-1", "echo", {});
    assert.equal(first.content[0].text, "ok:S1:1");

    // Restart invalidates S1; calling via numericId alias must still evict row.id
    fx.resetCounters();
    fx.restart();
    const recovered = await fx.connector.call("9001", "echo", {});
    assert.equal(recovered.content[0].text, "ok:S2:1");
    assert.equal(fx.toolWrites, 1);
    assert.equal(fx.events.filter((e) => e === "tools/call:S1").length, 1);
    assert.equal(fx.events.filter((e) => e === "initialize:-").length, 1);
    assert.equal(fx.events.filter((e) => e === "tools/call:S2").length, 1);

    // Another restart before tools() discovery
    fx.resetCounters();
    fx.restart();
    const refreshed = await fx.connector.tools("9001");
    assert.equal(refreshed.length, 1);
    assert.equal(fx.events.filter((e) => e === "tools/list:S2").length, 1);
    assert.equal(fx.events.filter((e) => e === "initialize:-").length, 1);
    assert.equal(fx.events.filter((e) => e === "tools/list:S3").length, 1);
  }
});

test("SSE transport recovers once on HTTP 404 for call and tools", { skip: !dependencies }, async (t) => {
  const fx = await startSseFixture(t);
  assert.equal((await fx.connector.tools("sse-1")).length, 1);
  assert.equal((await fx.connector.call("sse-1", "echo", {})).content[0].text, "sse-ok:SSE1");

  fx.resetCounters();
  fx.restart();
  assert.equal((await fx.connector.call("sse-1", "echo", {})).content[0].text, "sse-ok:SSE2");
  assert.equal(fx.events.filter((e) => e === "tools/call:SSE1").length, 1);
  assert.equal(fx.events.filter((e) => e === "tools/call:SSE2").length, 1);

  fx.resetCounters();
  fx.restart();
  assert.equal((await fx.connector.tools("sse-1")).length, 1);
  assert.equal(fx.events.filter((e) => e === "tools/list:SSE2").length, 1);
  assert.equal(fx.events.filter((e) => e === "tools/list:SSE3").length, 1);
});

test("non-404 and JSON-RPC 404 errors never replay and do not abort concurrent healthy calls", { skip: !dependencies }, async (t) => {
  const fx = await startStreamableFixture(t);
  await fx.connector.tools("remote-1");

  // Keep a concurrent healthy call in flight while another call hits HTTP 500
  const slowPromise = fx.connector.call("remote-1", "echo", { mode: "slow" });
  await new Promise((resolve) => setTimeout(resolve, 40));

  for (const mode of ["500", "500-invalid-session", "jsonrpc-404"]) {
    fx.resetCounters();
    const res = await fx.connector.call("remote-1", "echo", { mode });
    assert.equal(res.isError, true, `mode=${mode}`);
    assert.equal(fx.toolWrites, 1, `mode=${mode} must not replay side-effecting call`);
    assert.equal(fx.events.filter((e) => e === "initialize:-").length, 0);
  }

  // Concurrent healthy call must complete on the original session S1
  fx.releaseSlow();
  const slowRes = await slowPromise;
  assert.equal(slowRes.isError, undefined);
  assert.match(slowRes.content[0].text, /^ok:S1:/);
});

test("concurrent 404 calls recover cleanly and defer closing the evicted client until all siblings settle", { skip: !dependencies }, async (t) => {
  const fx = await startStreamableFixture(t);
  await fx.connector.tools("remote-1");

  const staleClient = await fx.connector.sessions.get("remote-1");
  let staleClosedCount = 0;
  let remainingAtClose = -1;
  const originalClose = staleClient.close.bind(staleClient);
  staleClient.close = async () => {
    staleClosedCount++;
    remainingAtClose = fx.connector.inFlight.get(staleClient) ?? 0;
    return originalClose();
  };

  fx.resetCounters();
  fx.restart();
  const [r1, r2] = await Promise.all([
    fx.connector.call("remote-1", "echo", {}),
    fx.connector.call("remote-1", "echo", {}),
  ]);
  assert.equal(r1.isError, undefined);
  assert.equal(r2.isError, undefined);
  assert.equal(staleClosedCount, 1);
  assert.equal(remainingAtClose, 0);
  assert.equal(fx.connector.sessions.has("remote-1"), true);
  assert.notEqual(await fx.connector.sessions.get("remote-1"), staleClient);
});

test("persistent 404 stops after one retry for call and tools, and tools never replays mid-pagination", { skip: !dependencies }, async (t) => {
  const fx = await startStreamableFixture(t);
  await fx.connector.tools("remote-1");

  fx.resetCounters();
  fx.setMode("always-404");
  const failed = await fx.connector.call("remote-1", "echo", {});
  assert.equal(failed.isError, true);
  assert.equal(fx.events.filter((e) => e.startsWith("tools/call:")).length, 2);
  assert.equal(fx.events.filter((e) => e === "initialize:-").length, 1);
  assert.equal(fx.connector.sessions.has("remote-1"), false);

  fx.setMode("ok");
  fx.resetCounters();
  fx.setFailList404(true);
  await assert.rejects(() => fx.connector.tools("remote-1"));
  assert.equal(fx.events.filter((e) => e.startsWith("tools/list:")).length, 2);
  assert.equal(fx.connector.sessions.has("remote-1"), false);

  fx.setFailList404(false);
  fx.resetCounters();
  fx.setPage2Fail404(true);
  await assert.rejects(() => fx.connector.tools("remote-1"));
  assert.equal(fx.events.filter((e) => e.startsWith("tools/list:")).length, 2);
  assert.equal(fx.connector.sessions.has("remote-1"), false);
});

test("close(id, expectedClient) preserves a newer session and builtin / node-stdio plugin call never replays on 404", { skip: !dependencies }, async () => {
  let pluginOpens = 0;
  let pluginCalls = 0;
  let pluginToolsCalls = 0;
  let builtinCalls = 0;

  const pluginRow = {
    id: "plugin-1",
    enabled: true,
    installed: true,
    url: "http://app.invalid/plugin-1",
    pluginId: "plugin-1",
    pluginRuntime: "node-stdio",
    disabledTools: [],
    tools: [{ name: "run", inputSchema: { type: "object" } }],
  };
  const builtinRow = {
    id: "app-builder",
    enabled: true,
    installed: true,
    url: "http://app.invalid/builder",
    builtin: true,
    disabledTools: [],
    tools: [{ name: "submit", inputSchema: { type: "object" } }],
  };
  const store = {
    find: (id) => (id === pluginRow.id ? pluginRow : id === builtinRow.id ? builtinRow : null),
    update: async (_row, fn) => fn(),
  };
  const connector = new ConnectorMcp(store, { headers: async () => ({}) });
  connector.pluginClient = async () => ({
    id: ++pluginOpens,
    listTools: async () => {
      pluginToolsCalls++;
      if (pluginToolsCalls === 1) throw Object.assign(new Error("gone"), { status: 404 });
      return { tools: [{ name: "run", inputSchema: { type: "object" } }] };
    },
    callTool: async () => {
      pluginCalls++;
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    close: async () => {},
  });
  connector.builtinClient = () => ({
    listTools: async () => ({ tools: builtinRow.tools }),
    callTool: async () => {
      builtinCalls++;
      throw Object.assign(new Error("Unknown application tool"), { status: 404 });
    },
    close: async () => {},
  });

  // node-stdio plugin tools() keeps existing 404 discovery recovery
  const tools = await connector.tools("plugin-1");
  assert.equal(tools.length, 1);
  assert.equal(pluginOpens, 2);

  // close(id, staleClient) preserves current session
  const current = await connector.client(pluginRow);
  await connector.close("plugin-1", { close: async () => { throw new Error("wrong client"); } });
  assert.equal(await connector.client(pluginRow), current);

  // Neither node-stdio plugin nor builtin call() replays on status 404
  assert.equal((await connector.call("plugin-1", "run", {})).isError, true);
  assert.equal(pluginCalls, 1);
  assert.equal((await connector.call("app-builder", "submit", {})).isError, true);
  assert.equal(builtinCalls, 1);

  await connector.shutdown();
});
