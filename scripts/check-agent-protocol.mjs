/**
 * Verification for multi-protocol native tool calling (`openai-responses`,
 * `anthropic-messages`, `openai-chat`) and `history.ts` Agent step persistence.
 */
/* global Buffer, URL, console, setTimeout, clearTimeout */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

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

async function loadCjs(path, imports = {}, globals = {}) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const module = { exports: {} };
  runInNewContext(outputText, {
    module,
    exports: module.exports,
    require: (id) => {
      if (id in imports) return imports[id];
      throw new Error(`Unmocked import "${id}" in ${path}`);
    },
    setTimeout,
    clearTimeout,
    URL,
    console,
    ...globals,
  });
  return module.exports;
}

const protocol = await load("src/utils/protocol.ts");
const history = await load("src/utils/history.ts");
const { DEFAULT_CONFIG } = await load("src/utils/config.ts");

const SAMPLE_TOOLS = [
  {
    name: "body_search",
    description: "Search inside active paper.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "references_match",
    description: "Match references against library.",
    parameters: {
      type: "object",
      properties: { references: { type: "array", items: { type: "object" } } },
      required: ["references"],
      additionalProperties: false,
    },
  },
];

function makeConfig(proto) {
  return {
    ...DEFAULT_CONFIG,
    protocol: proto,
    url:
      proto === "anthropic-messages"
        ? "https://api.anthropic.com"
        : "https://api.openai.com",
    model: proto === "anthropic-messages" ? "claude-sonnet-4-5" : "gpt-5",
    keys: { api: "sk-test-key", embed: "" },
  };
}

// =========================================================================
// 1. openai-responses request building & streaming / non-streaming parsing
// =========================================================================
{
  const cfg = makeConfig("openai-responses");
  const messages = [
    { role: "system", content: "You are Glossa Agent." },
    {
      role: "user",
      content: "Summarize FW-H surface settings and inspect Fig 10.",
    },
    {
      role: "assistant",
      content: "Checking the paper now.",
      toolCalls: [
        {
          callId: "call_1",
          name: "body_search",
          arguments: '{"query":"FW-H"}',
        },
        {
          callId: "call_2",
          name: "body_blocks",
          arguments: '{"types":["figure"],"includeImages":true}',
        },
      ],
    },
    {
      role: "tool",
      toolCallId: "call_1",
      toolName: "body_search",
      content: '{"ok":true,"data":{"totalMatches":4}}',
    },
    {
      role: "tool",
      toolCallId: "call_2",
      toolName: "body_blocks",
      content: '{"ok":true,"data":{"blocks":[{"index":5}]}}',
      images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }],
    },
  ];

  const req = protocol.buildChatRequest(cfg, messages, { tools: SAMPLE_TOOLS });
  const body = JSON.parse(req.body);
  assert.equal(body.store, false);
  assert.equal(body.instructions, "You are Glossa Agent.");
  assert.equal(body.tools.length, 2);
  assert.equal(body.tools[0].type, "function");
  assert.equal(body.tools[0].name, "body_search");
  assert.equal(body.tool_choice, "auto");

  // Input ordering: user -> assistant text -> 2 function_calls -> 2 function_call_outputs -> trailing image user turn
  assert.equal(body.input[0].role, "user");
  assert.equal(body.input[1].role, "assistant");
  assert.equal(body.input[2].type, "function_call");
  assert.equal(body.input[2].call_id, "call_1");
  assert.equal(body.input[3].type, "function_call");
  assert.equal(body.input[3].call_id, "call_2");
  assert.equal(body.input[4].type, "function_call_output");
  assert.equal(body.input[4].call_id, "call_1");
  assert.equal(body.input[5].type, "function_call_output");
  assert.equal(body.input[5].call_id, "call_2");
  assert.equal(body.input[6].role, "user");
  assert.equal(body.input[6].content[1].type, "input_image");
  assert.ok(
    body.input[6].content[1].image_url.startsWith("data:image/png;base64,"),
  );

  // Streaming SSE parser: granular delta + done
  const parser = protocol.createStreamParser("openai-responses");
  const sse = [
    `data: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "Planning search." })}`,
    `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_abc", name: "body_search", arguments: "" } })}`,
    `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: '{"que' })}`,
    `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: 'ry":"FW-H"}' })}`,
    `data: ${JSON.stringify({ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_1", arguments: '{"query":"FW-H"}' })}`,
    `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_abc", name: "body_search", arguments: '{"query":"FW-H"}' } })}`,
    `data: ${JSON.stringify({ type: "response.completed", response: { output: [{ id: "fc_1", type: "function_call", call_id: "call_abc", name: "body_search", arguments: '{"query":"FW-H"}' }] } })}`,
  ].join("\n");
  const st = parser.finish(sse);
  assert.equal(st.reasoning, "Planning search.");
  assert.equal(st.toolCalls.length, 1);
  assert.deepEqual(st.toolCalls[0], {
    callId: "call_abc",
    name: "body_search",
    arguments: '{"query":"FW-H"}',
  });

  // Relay fallback: only `response.completed` carries function_call items
  const p2 = protocol.createStreamParser("openai-responses");
  const st2 = p2.finish(
    `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        output: [
          {
            type: "function_call",
            call_id: "call_relay_1",
            name: "references_match",
            arguments: '{"references":[]}',
          },
        ],
      },
    })}\n`,
  );
  assert.equal(st2.toolCalls.length, 1);
  assert.equal(st2.toolCalls[0].callId, "call_relay_1");
  assert.equal(st2.toolCalls[0].name, "references_match");

  // Non-streaming parseFinalBody
  const final = protocol.parseFinalBody(
    "openai-responses",
    JSON.stringify({
      output: [
        {
          type: "function_call",
          call_id: "call_ns",
          name: "body_get",
          arguments: '{"tail":true}',
        },
      ],
    }),
  );
  assert.equal(final.toolCalls.length, 1);
  assert.equal(final.toolCalls[0].name, "body_get");
}

// =========================================================================
// 2. anthropic-messages: grouped tool_result, native images & thinking signature
// =========================================================================
{
  const cfg = makeConfig("anthropic-messages");
  const messages = [
    { role: "system", content: "Agent prompt" },
    { role: "user", content: "Inspect figures" },
    {
      role: "assistant",
      content: "Looking up figures.",
      thinkingBlocks: [
        { thinking: "I should check body_blocks.", signature: "sig_123" },
        { thinking: "Unsigned block must be skipped." },
      ],
      toolCalls: [
        {
          callId: "toolu_1",
          name: "body_search",
          arguments: '{"query":"fig"}',
        },
        {
          callId: "toolu_2",
          name: "body_blocks",
          arguments: '{"types":["figure"]}',
        },
      ],
    },
    {
      role: "tool",
      toolCallId: "toolu_1",
      content: '{"ok":true}',
    },
    {
      role: "tool",
      toolCallId: "toolu_2",
      content: '{"ok":true}',
      images: [{ mimeType: "image/jpeg", data: "/9j/4AAQ" }],
    },
  ];

  const req = protocol.buildChatRequest(cfg, messages, { tools: SAMPLE_TOOLS });
  const body = JSON.parse(req.body);
  assert.equal(body.tools[0].input_schema.type, "object");
  // Strict alternation: user -> assistant -> single grouped user with 2 tool_result blocks
  assert.equal(body.messages.length, 3);
  assert.equal(body.messages[1].role, "assistant");
  assert.equal(body.messages[1].content[0].type, "thinking");
  assert.equal(body.messages[1].content[0].signature, "sig_123");
  assert.equal(body.messages[1].content[1].type, "text");
  assert.equal(body.messages[1].content[2].type, "tool_use");
  assert.deepEqual(body.messages[1].content[2].input, { query: "fig" });

  assert.equal(body.messages[2].role, "user");
  assert.equal(body.messages[2].content.length, 2);
  assert.equal(body.messages[2].content[0].type, "tool_result");
  assert.equal(body.messages[2].content[0].tool_use_id, "toolu_1");
  assert.equal(body.messages[2].content[1].type, "tool_result");
  assert.equal(body.messages[2].content[1].content[1].type, "image");
  assert.equal(
    body.messages[2].content[1].content[1].source.media_type,
    "image/jpeg",
  );

  // Streaming parser captures thinking + signature + input_json_delta
  const parser = protocol.createStreamParser("anthropic-messages");
  const sse = [
    `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1." } })}`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_abc" } })}`,
    `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_99", name: "body_search", input: {} } })}`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"query":' } })}`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"buffer"}' } })}`,
    `data: ${JSON.stringify({ type: "content_block_stop", index: 1 })}`,
    `data: ${JSON.stringify({ type: "message_stop" })}`,
  ].join("\n");
  const st = parser.finish(sse);
  assert.equal(st.thinkingBlocks.length, 1);
  assert.deepEqual(st.thinkingBlocks[0], {
    thinking: "Step 1.",
    signature: "sig_abc",
  });
  assert.equal(st.toolCalls.length, 1);
  assert.deepEqual(st.toolCalls[0], {
    callId: "toolu_99",
    name: "body_search",
    arguments: '{"query":"buffer"}',
  });
}

// =========================================================================
// 3. openai-chat: nested tools, parallel delta.tool_calls & image deferral
// =========================================================================
{
  const cfg = makeConfig("openai-chat");
  const messages = [
    { role: "system", content: "System" },
    { role: "user", content: "Hi" },
    {
      role: "assistant",
      content: "",
      reasoning: "Checking figures and inlet mentions first.",
      toolCalls: [
        {
          callId: "c1",
          name: "body_blocks",
          arguments: '{"includeImages":true}',
        },
        { callId: "c2", name: "body_search", arguments: '{"query":"inlet"}' },
      ],
    },
    {
      role: "tool",
      toolCallId: "c1",
      content: '{"ok":true}',
      images: [{ mimeType: "image/png", data: "AAAA" }],
    },
    {
      role: "tool",
      toolCallId: "c2",
      content: '{"ok":true}',
    },
  ];

  const req = protocol.buildChatRequest(cfg, messages, { tools: SAMPLE_TOOLS });
  const body = JSON.parse(req.body);
  assert.equal(body.tools[0].function.name, "body_search");
  assert.equal(body.messages[2].content, null);
  assert.equal(
    body.messages[2].reasoning_content,
    "Checking figures and inlet mentions first.",
  );
  assert.equal(body.messages[2].tool_calls.length, 2);
  // Both tool messages stay contiguous before the deferred user image message!
  assert.equal(body.messages[3].role, "tool");
  assert.equal(body.messages[4].role, "tool");
  assert.equal(body.messages[5].role, "user");
  assert.equal(body.messages[5].content[1].type, "image_url");

  const parser = protocol.createStreamParser("openai-chat");
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_x", function: { name: "body_search", arguments: '{"qu' } }] } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "body_search", arguments: 'ery":"a"}' } }] } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: "call_y", function: { name: "item_get", arguments: '{"itemKey":"K1"}' } }] } }] })}`,
    "data: [DONE]",
  ].join("\n");
  const st = parser.finish(sse);
  assert.equal(st.toolCalls.length, 2);
  assert.deepEqual(st.toolCalls[0], {
    callId: "call_x",
    name: "body_search",
    arguments: '{"query":"a"}',
  });
  assert.deepEqual(st.toolCalls[1], {
    callId: "call_y",
    name: "item_get",
    arguments: '{"itemKey":"K1"}',
  });
}

// =========================================================================
// 4. history.ts: agentSteps persistence & exclusion from model replay
// =========================================================================
{
  const turns = [
    { role: "user", content: "Match references" },
    {
      role: "assistant",
      content: "Found 2 matched references.",
      agentSteps: [
        {
          id: "call_1",
          tool: "body_get",
          argsSummary: "p.14-16",
          status: "done",
          durationMs: 42,
          resultSummary: "p.14-16 · 8200 chars",
        },
        {
          id: "call_2",
          tool: "references_match",
          argsSummary: "30 refs",
          status: "done",
          durationMs: 18,
          resultSummary: "12/30 matched",
        },
      ],
    },
  ];
  const raw = history.serializeConversation("Test Paper", turns);
  const parsed = history.parseConversation(raw);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].agentSteps.length, 2);
  assert.equal(parsed[1].agentSteps[1].tool, "references_match");
  assert.equal(parsed[1].agentSteps[1].durationMs, 18);

  // Follow-up history replay only sends role + content, never raw steps
  const replay = history.buildHistory(parsed, "Follow up question", 6);
  assert.equal(replay.length, 3);
  assert.equal(replay[1].agentSteps, undefined);
}

// =========================================================================
// 5. Token usage extraction across all 3 protocols + embedModelsUrl
// =========================================================================
{
  // openai-responses streaming & non-streaming usage
  const pResp = protocol.createStreamParser("openai-responses");
  const stResp = pResp.finish(
    `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        output: [
          { type: "message", content: [{ type: "output_text", text: "OK" }] },
        ],
        usage: {
          input_tokens: 4200,
          output_tokens: 310,
          input_tokens_details: { cached_tokens: 1500 },
          output_tokens_details: { reasoning_tokens: 90 },
        },
      },
    })}\n`,
  );
  assert.deepEqual(stResp.usage, {
    inputTokens: 4200,
    outputTokens: 310,
    cachedTokens: 1500,
    reasoningTokens: 90,
  });

  const finalResp = protocol.parseFinalBody(
    "openai-responses",
    JSON.stringify({
      output: [],
      usage: { input_tokens: 800, output_tokens: 40 },
    }),
  );
  assert.deepEqual(finalResp.usage, { inputTokens: 800, outputTokens: 40 });

  // anthropic-messages streaming (message_start + message_delta) & non-streaming usage
  const pAnth = protocol.createStreamParser("anthropic-messages");
  const stAnth = pAnth.finish(
    [
      `data: ${JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 1200,
            cache_read_input_tokens: 2800,
            cache_creation_input_tokens: 400,
            output_tokens: 5,
          },
        },
      })}`,
      `data: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 245 },
      })}`,
      `data: ${JSON.stringify({ type: "message_stop" })}`,
    ].join("\n"),
  );
  assert.deepEqual(stAnth.usage, {
    inputTokens: 4400,
    outputTokens: 245,
    cachedTokens: 2800,
  });

  const finalAnth = protocol.parseFinalBody(
    "anthropic-messages",
    JSON.stringify({
      content: [{ type: "text", text: "Done" }],
      usage: {
        input_tokens: 900,
        cache_read_input_tokens: 100,
        output_tokens: 55,
      },
    }),
  );
  assert.deepEqual(finalAnth.usage, {
    inputTokens: 1000,
    outputTokens: 55,
    cachedTokens: 100,
  });

  // openai-chat streaming usage chunk & non-streaming usage
  const pChat = protocol.createStreamParser("openai-chat");
  const stChat = pChat.finish(
    [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" } }] })}`,
      `data: ${JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 2100,
          completion_tokens: 130,
          prompt_tokens_details: { cached_tokens: 500 },
          completion_tokens_details: { reasoning_tokens: 20 },
        },
      })}`,
      "data: [DONE]",
    ].join("\n"),
  );
  assert.deepEqual(stChat.usage, {
    inputTokens: 2100,
    outputTokens: 130,
    cachedTokens: 500,
    reasoningTokens: 20,
  });

  const finalChat = protocol.parseFinalBody(
    "openai-chat",
    JSON.stringify({
      choices: [{ message: { content: "Hi" } }],
      usage: { prompt_tokens: 300, completion_tokens: 25 },
    }),
  );
  assert.deepEqual(finalChat.usage, { inputTokens: 300, outputTokens: 25 });

  // embedModelsUrl resolution
  assert.equal(
    protocol.embedModelsUrl({
      ...DEFAULT_CONFIG,
      protocol: "openai-responses",
      url: "https://api.openai.com",
      urlMode: "base",
      embed: { ...DEFAULT_CONFIG.embed, url: "" },
    }),
    "https://api.openai.com/v1/models",
  );
  assert.equal(
    protocol.embedModelsUrl({
      ...DEFAULT_CONFIG,
      protocol: "anthropic-messages",
      url: "https://api.anthropic.com",
      urlMode: "base",
      embed: { ...DEFAULT_CONFIG.embed, url: "" },
    }),
    "",
  );
  assert.equal(
    protocol.embedModelsUrl({
      ...DEFAULT_CONFIG,
      protocol: "anthropic-messages",
      url: "https://api.anthropic.com",
      urlMode: "base",
      embed: {
        ...DEFAULT_CONFIG.embed,
        url: "https://api.siliconflow.cn/v1/embeddings",
      },
    }),
    "https://api.siliconflow.cn/v1/models",
  );
}

// =========================================================================
// 6. A01: Stream truncation, incomplete tool call guards, non-streaming
//    incomplete propagation, explicit cachedTokens: 0, and XHR cleanup
// =========================================================================
{
  // Truncated OpenAI Responses SSE with partial function_call (no response.completed)
  const pTruncResp = protocol.createStreamParser("openai-responses");
  const stTruncResp = pTruncResp.finish(
    `data: ${JSON.stringify({
      type: "response.output_item.added",
      output_index: 0,
      item: {
        id: "fc_1",
        type: "function_call",
        call_id: "call_trunc",
        name: "note_write",
        arguments: "",
      },
    })}\n`,
  );
  assert.equal(stTruncResp.sawSse, true);
  assert.equal(stTruncResp.done, false);
  assert.equal(stTruncResp.hasIncompleteToolCalls, true);

  // Truncated Anthropic SSE with tool_use block never closed
  const pTruncAnth = protocol.createStreamParser("anthropic-messages");
  const stTruncAnth = pTruncAnth.finish(
    `data: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name: "body_get" },
    })}\n` +
      `data: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"pageStart":' },
      })}\n`,
  );
  assert.equal(stTruncAnth.sawSse, true);
  assert.equal(stTruncAnth.done, false);
  assert.equal(stTruncAnth.hasIncompleteToolCalls, true);

  // Truncated OpenAI Chat SSE without finish_reason or [DONE]
  const pTruncChat = protocol.createStreamParser("openai-chat");
  const stTruncChat = pTruncChat.finish(
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "c1",
                function: { name: "body_search", arguments: '{"q' },
              },
            ],
          },
        },
      ],
    })}\n`,
  );
  assert.equal(stTruncChat.sawSse, true);
  assert.equal(stTruncChat.done, false);
  assert.equal(stTruncChat.hasIncompleteToolCalls, true);

  // Non-streaming parseFinalBody propagates incomplete + explicit cachedTokens: 0
  const nfResp = protocol.parseFinalBody(
    "openai-responses",
    JSON.stringify({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [
        { type: "message", content: [{ type: "output_text", text: "Cut" }] },
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        input_tokens_details: { cached_tokens: 0 },
      },
    }),
  );
  assert.equal(nfResp.incomplete, "max_output_tokens");
  assert.equal(nfResp.usage.cachedTokens, 0);

  const nfAnth = protocol.parseFinalBody(
    "anthropic-messages",
    JSON.stringify({
      stop_reason: "max_tokens",
      content: [{ type: "text", text: "Cut" }],
      usage: {
        input_tokens: 80,
        output_tokens: 40,
        cache_read_input_tokens: 0,
      },
    }),
  );
  assert.equal(nfAnth.incomplete, "max_tokens");
  assert.equal(nfAnth.usage.cachedTokens, 0);

  const nfChat = protocol.parseFinalBody(
    "openai-chat",
    JSON.stringify({
      choices: [{ message: { content: "Cut" }, finish_reason: "length" }],
      usage: { prompt_tokens: 70, completion_tokens: 20 },
    }),
  );
  assert.equal(nfChat.incomplete, "length");
  assert.equal(nfChat.usage.cachedTokens, undefined);

  // End-to-end streamChat: truncated SSE suppresses partial tool calls & detaches onprogress
  let lastXhr;
  const llmMod = await loadCjs(
    "src/modules/llm.ts",
    {
      "../utils/locale": { getString: (k) => k },
      "../utils/protocol": protocol,
    },
    {
      Zotero: {
        HTTP: {
          request: async (_method, _url, opts) => {
            const raw = `data: ${JSON.stringify({
              type: "response.output_item.added",
              output_index: 0,
              item: {
                id: "fc_1",
                type: "function_call",
                call_id: "call_partial",
                name: "body_convert",
                arguments: "",
              },
            })}\n`;
            const xhr = {
              responseText: raw,
              onprogress: null,
              abort() {},
            };
            lastXhr = xhr;
            opts.requestObserver?.(xhr);
            xhr.onprogress?.();
            return xhr;
          },
        },
      },
      ztoolkit: { getGlobal: () => undefined },
    },
  );
  const truncStreamRes = await llmMod.streamChat(
    {
      ...DEFAULT_CONFIG,
      protocol: "openai-responses",
      keys: { api: "sk-test", embed: "" },
    },
    [{ role: "user", content: "Hi" }],
    () => {},
  );
  assert.equal(truncStreamRes.incomplete, "stream_truncated");
  assert.equal(truncStreamRes.toolCalls.length, 0);
  assert.equal(
    lastXhr.onprogress,
    null,
    "onprogress must be detached when stream settles",
  );
}

console.log("check-agent-protocol: all assertions passed");
