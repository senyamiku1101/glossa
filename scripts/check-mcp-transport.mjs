/* global Buffer, URL, console, TextEncoder, TextDecoder */
/**
 * Runtime-free verification for Glossa's MCP HTTP framer, loopback security
 * guard, Streamable HTTP JSON-RPC 2.0 router, write-permission gate, and
 * client configuration snippet generator.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { runInNewContext } from "node:vm";

// Simulate Gecko delivering callbacks from the old listener after a restart.
{
  const source = await readFile(
    new URL("../src/modules/mcp/httpServer.ts", import.meta.url),
    "utf8",
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const sockets = [];
  const exports = {};
  runInNewContext(outputText, {
    exports,
    require: () => ({}),
    Ci: {},
    ztoolkit: { log() {} },
    Cc: {
      "@mozilla.org/network/server-socket;1": {
        createInstance() {
          const socket = {
            init() {},
            asyncListen(listener) {
              this.listener = listener;
            },
            close() {},
          };
          sockets.push(socket);
          return socket;
        },
      },
    },
  });
  const server = new exports.McpHttpServer(() => {});
  server.start(23121);
  server.start(23122);
  const [old, current] = sockets;
  old.listener.onStopListening(old, 0);
  assert.equal(server.port, 23122);
  assert.equal(server.isRunning, true);
  let closed = false;
  await old.listener.onSocketAccepted(old, {
    close() {
      closed = true;
    },
  });
  assert.equal(closed, true);
  current.listener.onStopListening(current, 0);
  assert.equal(server.isRunning, false);
  server.stop();
}

async function load(path) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`
  );
}

const {
  NS_BASE_STREAM_WOULD_BLOCK,
  decodeChunkedBody,
  drainAsyncWriter,
  encodeHttpResponse,
  isWouldBlockError,
  readHttpRequest,
  utf8ByteLength,
  validateLocalRequest,
} = await load("src/utils/mcpHttp.ts");

const {
  DEFAULT_MCP_PERMISSIONS,
  DEFAULT_PROTOCOL_VERSION,
  McpToolError,
  createMcpRouter,
  isToolAllowed,
  jsonToolResult,
} = await load("src/utils/mcpProtocol.ts");

const {
  DEFAULT_MCP_PORT,
  MCP_CLIENTS,
  generateClientConfig,
  isValidMcpPort,
  mcpEndpointUrl,
  normalizeMcpPort,
} = await load("src/utils/mcpConfig.ts");

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

function makeChunkedReader(rawBytes, step = 5, eofAtEnd = true) {
  let cursor = 0;
  return {
    available() {
      if (cursor >= rawBytes.byteLength) {
        if (eofAtEnd) throw new Error("EOF");
        return 0;
      }
      return Math.min(step, rawBytes.byteLength - cursor);
    },
    readBytes(count) {
      const end = Math.min(rawBytes.byteLength, cursor + count);
      const slice = rawBytes.subarray(cursor, end);
      cursor = end;
      return slice;
    },
  };
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
}

// 1. Fragmented multi-byte UTF-8 POST framing
await check("fragmented UTF-8 HTTP request", async () => {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "items_search", arguments: { query: "边界层湍流 🔬" } },
  });
  const bodyBytes = encoder.encode(payload);
  const raw = encoder.encode(
    `POST /mcp?debug=1 HTTP/1.1\r\n` +
      `Host: 127.0.0.1:23121\r\n` +
      `Content-Type: application/json; charset=utf-8\r\n` +
      `Content-Length: ${bodyBytes.byteLength}\r\n` +
      `Mcp-Session-Id: sess-abc\r\n` +
      `\r\n` +
      payload,
  );
  // Read 3 bytes at a time to deliberately split multi-byte UTF-8 code points!
  const res = await readHttpRequest(makeChunkedReader(raw, 3), {
    sleep: async () => {},
  });
  assert.equal(res.status, "ok");
  assert.equal(res.request.method, "POST");
  assert.equal(res.request.path, "/mcp");
  assert.equal(res.request.query.debug, "1");
  assert.equal(res.request.headers["mcp-session-id"], "sess-abc");
  assert.equal(res.request.body, payload);
});

// 2. Transfer-Encoding: chunked with CJK text
await check("chunked transfer encoding", async () => {
  const part1 = '{"jsonrpc":"2.0","id":2,';
  const part2 = '"method":"ping","note":"中文分块"}';
  const b1 = encoder.encode(part1);
  const b2 = encoder.encode(part2);
  const chunkedBody =
    `${b1.byteLength.toString(16)};ext=1\r\n${part1}\r\n` +
    `${b2.byteLength.toString(16)}\r\n${part2}\r\n` +
    `0\r\n\r\n`;
  const raw = encoder.encode(
    `POST /mcp HTTP/1.1\r\nHost: localhost:23121\r\nTransfer-Encoding: chunked\r\n\r\n${chunkedBody}`,
  );
  const res = await readHttpRequest(makeChunkedReader(raw, 7), {
    sleep: async () => {},
  });
  assert.equal(res.status, "ok");
  assert.equal(res.request.body, part1 + part2);

  const invalid = decodeChunkedBody(encoder.encode("ZZ\r\nabc\r\n"), 1024);
  assert.equal(invalid.state, "invalid");
});

// 3. Empty probe, truncated body, oversized header & body
await check("HTTP error conditions", async () => {
  const empty = await readHttpRequest(makeChunkedReader(new Uint8Array(0)), {
    sleep: async () => {},
  });
  assert.equal(empty.status, "empty");

  const truncated = await readHttpRequest(
    makeChunkedReader(
      encoder.encode("POST /mcp HTTP/1.1\r\nContent-Length: 50\r\n\r\nshort"),
      16,
    ),
    { sleep: async () => {} },
  );
  assert.equal(truncated.status, "error");
  assert.equal(truncated.httpStatus, 400);
  assert.equal(truncated.reason, "truncated");

  const tooBig = await readHttpRequest(
    makeChunkedReader(
      encoder.encode("POST /mcp HTTP/1.1\r\nContent-Length: 999999\r\n\r\n"),
    ),
    { maxBodyBytes: 1024, sleep: async () => {} },
  );
  assert.equal(tooBig.status, "error");
  assert.equal(tooBig.httpStatus, 413);

  const bigHeader = await readHttpRequest(
    makeChunkedReader(
      encoder.encode(
        `GET /ping HTTP/1.1\r\nX-Pad: ${"a".repeat(2048)}\r\n\r\n`,
      ),
    ),
    { maxHeaderBytes: 256, sleep: async () => {} },
  );
  assert.equal(bigHeader.status, "error");
  assert.equal(bigHeader.httpStatus, 431);
});

// 4. Loopback Host & Origin security guard (DNS rebinding)
await check("DNS rebinding and Origin guard", async () => {
  assert.equal(validateLocalRequest({ host: "127.0.0.1:23121" }).ok, true);
  assert.equal(validateLocalRequest({ host: "localhost:23121" }).ok, true);
  assert.equal(validateLocalRequest({ host: "[::1]:23121" }).ok, true);
  assert.equal(
    validateLocalRequest({
      host: "127.0.0.1:23121",
      origin: "http://localhost:3000",
    }).ok,
    true,
  );
  assert.equal(validateLocalRequest({ host: "evil.example.com" }).ok, false);
  assert.equal(
    validateLocalRequest({
      host: "127.0.0.1:23121",
      origin: "https://evil.example.com",
    }).ok,
    false,
  );
  assert.equal(
    validateLocalRequest({ host: "127.0.0.1:23121", origin: "null" }).ok,
    false,
  );
});

// 5. Response encoding UTF-8 byte Content-Length & header CRLF sanitization
await check("UTF-8 response encoding", async () => {
  const body = JSON.stringify({ message: "你好 Glossa" });
  const encoded = encodeHttpResponse({
    status: 200,
    headers: { "Mcp-Session-Id": "safe\r\nInjected: bad" },
    body,
  });
  assert.equal(encoded.bodyBytes.byteLength, utf8ByteLength(body));
  assert.ok(
    encoded.headerText.includes(`Content-Length: ${utf8ByteLength(body)}`),
  );
  assert.ok(!encoded.headerText.includes("\r\nInjected:"));
  const fullText = decoder.decode(encoded.bytes);
  assert.ok(fullText.endsWith(body));
});

// 6. MCP Streamable HTTP handshake, sessions, batch, and double-gated permissions
await check(
  "MCP router handshake, sessions, and permission gates",
  async () => {
    let perms = { ...DEFAULT_MCP_PERMISSIONS };
    let fakeNow = 1_000_000;
    let seq = 0;

    const router = createMcpRouter({
      serverVersion: "0.3.0",
      getPermissions: () => perms,
      sessionTtlMs: 60_000,
      now: () => fakeNow,
      makeSessionId: () => `sess-${++seq}`,
    });

    router.registerTools([
      {
        name: "read_echo",
        description: "Read-only echo",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        annotations: { readOnlyHint: true },
        async handler(args) {
          if (args.fail === true) {
            throw new McpToolError("INVALID_PARAMS", "bad arg", "pass q");
          }
          return jsonToolResult(
            { echoed: args.q || "" },
            { source: "test" },
            args.withImage
              ? [{ type: "image", data: "AAAA", mimeType: "image/png" }]
              : [],
          );
        },
      },
      {
        name: "note_write",
        description: "Write a note",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: false },
        writeGroup: "notesAndTags",
        async handler() {
          return jsonToolResult({ written: true });
        },
      },
      {
        name: "semantic_search",
        description: "Semantic search",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
        featureFlag: "semantic",
        async handler() {
          return jsonToolResult({ hits: [] });
        },
      },
    ]);

    // Initialize negotiates supported version and issues Mcp-Session-Id
    const initReply = await router.handlePost(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05" },
      }),
    );
    assert.equal(initReply.status, 200);
    const sid = initReply.headers["Mcp-Session-Id"];
    assert.equal(sid, "sess-1");
    const initBody = JSON.parse(initReply.body);
    assert.equal(initBody.result.protocolVersion, "2024-11-05");
    assert.equal(initBody.result.serverInfo.name, "Glossa");

    // Unknown requested version falls back to DEFAULT_PROTOCOL_VERSION
    const init2 = await router.handlePost(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "1999-01-01" },
      }),
    );
    assert.equal(
      JSON.parse(init2.body).result.protocolVersion,
      DEFAULT_PROTOCOL_VERSION,
    );

    // Notification returns 202 with empty body
    const notif = await router.handlePost(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      sid,
    );
    assert.equal(notif.status, 202);
    assert.equal(notif.body, "");

    // Default permissions: only read_echo visible; write & semantic hidden & blocked
    const list1 = JSON.parse(
      (
        await router.handlePost(
          JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
          sid,
        )
      ).body,
    );
    assert.deepEqual(
      list1.result.tools.map((t) => t.name),
      ["read_echo"],
    );

    const deniedWrite = JSON.parse(
      (
        await router.handlePost(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "note_write", arguments: {} },
          }),
          sid,
        )
      ).body,
    );
    assert.equal(deniedWrite.result.isError, true);
    assert.equal(
      JSON.parse(deniedWrite.result.content[0].text).error.code,
      "PERMISSION_DENIED",
    );

    // Master write switch ON, specific group still OFF -> still denied
    perms = { ...DEFAULT_MCP_PERMISSIONS, writeEnabled: true };
    assert.equal(isToolAllowed({ writeGroup: "notesAndTags" }, perms), false);

    // Both master and group ON -> visible and succeeds
    perms = {
      ...DEFAULT_MCP_PERMISSIONS,
      writeEnabled: true,
      notesAndTags: true,
      semanticEnabled: true,
    };
    const list2 = JSON.parse(
      (
        await router.handlePost(
          JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
          sid,
        )
      ).body,
    );
    assert.deepEqual(
      list2.result.tools.map((t) => t.name),
      ["read_echo", "note_write", "semantic_search"],
    );

    const okWrite = JSON.parse(
      (
        await router.handlePost(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "note_write", arguments: {} },
          }),
          sid,
        )
      ).body,
    );
    assert.equal(okWrite.result.isError, undefined);
    assert.equal(JSON.parse(okWrite.result.content[0].text).data.written, true);

    // Multimodal image block + structured error handling
    const mm = JSON.parse(
      (
        await router.handlePost(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: {
              name: "read_echo",
              arguments: { q: "hi", withImage: true },
            },
          }),
          sid,
        )
      ).body,
    );
    assert.equal(mm.result.content.length, 2);
    assert.equal(mm.result.content[1].type, "image");
    assert.equal(mm.result.content[1].mimeType, "image/png");

    const toolErr = JSON.parse(
      (
        await router.handlePost(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 8,
            method: "tools/call",
            params: { name: "read_echo", arguments: { fail: true } },
          }),
          sid,
        )
      ).body,
    );
    assert.equal(toolErr.result.isError, true);
    assert.equal(
      JSON.parse(toolErr.result.content[0].text).error.code,
      "INVALID_PARAMS",
    );

    // Batch JSON-RPC request & parse error
    const batch = await router.handlePost(
      JSON.stringify([
        { jsonrpc: "2.0", id: 9, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ]),
      sid,
    );
    assert.equal(batch.status, 200);
    assert.equal(JSON.parse(batch.body).length, 1);

    const badJson = await router.handlePost("{broken");
    assert.equal(badJson.status, 400);
    assert.equal(JSON.parse(badJson.body).error.code, -32700);

    // DELETE & TTL expiration
    assert.equal(router.handleDelete(sid).status, 204);
    fakeNow += 120_000;
    assert.equal(router.getStatus().activeSessions, 0);
  },
);

// 7. Client config generator & port validation
await check("port validation and client config generator", async () => {
  assert.equal(DEFAULT_MCP_PORT, 23121);
  assert.equal(isValidMcpPort(23121), true);
  assert.equal(isValidMcpPort(80), false);
  assert.equal(isValidMcpPort(70000), false);
  assert.equal(normalizeMcpPort("24000"), 24000);
  assert.equal(normalizeMcpPort("bad"), DEFAULT_MCP_PORT);
  assert.equal(mcpEndpointUrl(24000), "http://127.0.0.1:24000/mcp");

  for (const client of MCP_CLIENTS) {
    const raw = generateClientConfig(client, 24000);
    const parsed = JSON.parse(raw);
    assert.ok(parsed.mcpServers?.glossa);
    assert.ok(raw.includes("http://127.0.0.1:24000/mcp"));
  }
});

// 8. Async socket drain handles NS_BASE_STREAM_WOULD_BLOCK backpressure cleanly
await check("async socket backpressure drain", async () => {
  assert.equal(isWouldBlockError({ result: NS_BASE_STREAM_WOULD_BLOCK }), true);
  assert.equal(
    isWouldBlockError(new Error("NS_BASE_STREAM_WOULD_BLOCK")),
    true,
  );
  assert.equal(isWouldBlockError(new Error("ECONNRESET")), false);

  const total = 200_000;
  let writtenTotal = 0;
  let waits = 0;
  let flushed = false;
  let step = 0;

  await drainAsyncWriter(
    {
      writeChunk(remaining) {
        step++;
        if (step % 2 === 0) {
          const err = new Error("NS_BASE_STREAM_WOULD_BLOCK");
          err.result = NS_BASE_STREAM_WOULD_BLOCK;
          throw err;
        }
        const n = Math.min(remaining, 32_768);
        writtenTotal += n;
        return n;
      },
      async waitWritable() {
        waits++;
      },
      flush() {
        flushed = true;
      },
    },
    total,
  );
  assert.equal(writtenTotal, total);
  assert.ok(waits >= 3, "Must wait asynchronously on WOULD_BLOCK");
  assert.equal(flushed, true);

  // Fatal stream error propagates immediately without spinning
  await assert.rejects(
    () =>
      drainAsyncWriter(
        {
          writeChunk() {
            throw new Error("NS_ERROR_CONNECTION_RESET");
          },
          async waitWritable() {},
        },
        1024,
      ),
    /CONNECTION_RESET/,
  );
});

console.log(
  `MCP transport: ${passed}/${passed} checks passed (HTTP framing, chunked UTF-8, DNS-rebinding guard, Streamable HTTP sessions, permission gates, client configs)`,
);
