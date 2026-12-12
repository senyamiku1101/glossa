/**
 * Wire formats of the three supported chat protocols. Pure functions only;
 * scripts/check-logic.mjs loads this file on its own, so imports from other
 * modules must be `import type`.
 */
import type { Protocol, ResolvedConfig, UrlMode } from "./config";
import type { TokenUsage } from "./contextMetrics";

export type PromptImage = {
  mimeType: string;
  /** Raw base64 bytes without a `data:...;base64,` prefix. */
  data: string;
};

export type ToolDeclaration = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type ToolCall = {
  callId: string;
  name: string;
  /** Raw JSON string of arguments as emitted by the model. */
  arguments: string;
};

export type ThinkingBlock = {
  thinking: string;
  signature?: string;
};

export type ChatRequestOptions = {
  tools?: readonly ToolDeclaration[];
};

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Transient multimodal images for this message only (never stored in history). */
  images?: PromptImage[];
  /** Tool calls requested by an assistant turn during an agent loop. */
  toolCalls?: ToolCall[];
  /** Reasoning text from OpenAI-Chat thinking models (e.g. DeepSeek-Reasoner) preserved across tool turns. */
  reasoning?: string;
  /** Anthropic extended/adaptive thinking blocks preserved across tool turns. */
  thinkingBlocks?: ThinkingBlock[];
  /** Matching call identifier when `role === "tool"`. */
  toolCallId?: string;
  /** Tool name when `role === "tool"`. */
  toolName?: string;
  /** True when the tool execution returned an error (`role === "tool"`). */
  isError?: boolean;
};

export type HttpRequest = {
  url: string;
  headers: Record<string, string>;
  body: string;
  stream: boolean;
};

const CHAT_PATHS: Record<Protocol, string> = {
  "openai-chat": "/chat/completions",
  "openai-responses": "/responses",
  "anthropic-messages": "/messages",
};

const ENDPOINT_SUFFIX =
  /\/(chat\/completions|responses|messages|embeddings|models)$/;

function splitQuery(url: string): [string, string] {
  const trimmed = url.trim();
  const i = trimmed.indexOf("?");
  return i < 0 ? [trimmed, ""] : [trimmed.slice(0, i), trimmed.slice(i)];
}

function stripEndpoint(path: string) {
  return path.replace(/\/+$/, "").replace(ENDPOINT_SUFFIX, "");
}

/** "https://host" → "https://host/v1"; ".../v4" and ".../v1" stay. */
function withVersion(path: string) {
  return /\/v\d+$/i.test(path) ? path : `${path}/v1`;
}

/**
 * Final request URL. In base mode any endpoint suffix the user typed is
 * dropped first, so a full URL left over from v0.1 still works.
 */
export function resolveUrl(url: string, urlMode: UrlMode, endpoint: string) {
  const [path, query] = splitQuery(url);
  if (urlMode === "full") return `${path}${query}`;
  return `${withVersion(stripEndpoint(path))}${endpoint}${query}`;
}

export function chatUrl(
  config: Pick<ResolvedConfig, "url" | "urlMode" | "protocol">,
) {
  return resolveUrl(config.url, config.urlMode, CHAT_PATHS[config.protocol]);
}

/** The URL without its endpoint path, for switching from full to base mode. */
export function stripEndpointUrl(url: string) {
  const [path, query] = splitQuery(url);
  return `${stripEndpoint(path)}${query}`;
}

/** Protocol implied by a typed endpoint or provider path, if any. */
export function detectProtocol(url: string): Protocol | undefined {
  const [path] = splitQuery(url);
  const clean = path.replace(/\/+$/, "").toLowerCase();
  if (clean.endsWith("/responses")) return "openai-responses";
  if (clean.endsWith("/messages") || clean.endsWith("/anthropic")) {
    return "anthropic-messages";
  }
  if (clean.endsWith("/chat/completions")) return "openai-chat";
  return undefined;
}

/** Whether the URL already names an endpoint (a hint for the Full URL toggle). */
export function looksLikeFullUrl(url: string) {
  return ENDPOINT_SUFFIX.test(splitQuery(url)[0].replace(/\/+$/, ""));
}

export function modelsUrl(
  config: Pick<ResolvedConfig, "url" | "urlMode" | "protocol">,
) {
  const [path, query] = splitQuery(config.url);
  const stripped = stripEndpoint(path);
  const base = config.urlMode === "full" ? stripped : withVersion(stripped);
  const limit = config.protocol === "anthropic-messages" ? "?limit=1000" : "";
  return `${base}/models${limit || query}`;
}

/** `/models` endpoint derived from the configured or inferred embeddings URL. */
export function embedModelsUrl(config: ResolvedConfig): string {
  const url = embeddingsUrl(config);
  if (!url) return "";
  const [path, query] = splitQuery(url);
  const stripped = stripEndpoint(path);
  return `${stripped}/models${query}`;
}

/**
 * Embeddings endpoint: the explicit URL if set, otherwise derived from the
 * chat URL. Anthropic has no embeddings API, so that yields "".
 */
export function embeddingsUrl(config: ResolvedConfig) {
  const explicit = config.embed.url.trim();
  if (explicit) {
    const [path, query] = splitQuery(explicit);
    if (path.replace(/\/+$/, "").endsWith("/embeddings")) return explicit;
    return `${withVersion(stripEndpoint(path))}/embeddings${query}`;
  }
  if (config.protocol === "anthropic-messages") return "";
  const [path, query] = splitQuery(config.url);
  const stripped = stripEndpoint(path);
  const base = config.urlMode === "full" ? stripped : withVersion(stripped);
  return `${base}/embeddings${query}`;
}

export function parseExtraParams(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Extra params: invalid JSON (${(error as Error).message})`,
      {
        cause: error,
      },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Extra params must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

/** Deep merge; a `null` in `extra` deletes the key, arrays are replaced. */
export function mergeParams(
  base: Record<string, unknown>,
  extra: Record<string, unknown>,
) {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = out[key];
    if (value === null) {
      delete out[key];
    } else if (isPlainObject(value) && isPlainObject(current)) {
      out[key] = mergeParams(current, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeJsonObject(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return {};
  }
}

function validImages(images?: PromptImage[]): PromptImage[] {
  return (images || []).filter((image) =>
    Boolean(image.mimeType && image.data),
  );
}

function formatMessage(protocol: Protocol, message: ChatMessage) {
  const images = validImages(message.images);
  if (!images.length || message.role !== "user") {
    return { role: message.role, content: message.content };
  }
  switch (protocol) {
    case "openai-responses":
      return {
        role: message.role,
        content: [
          { type: "input_text", text: message.content },
          ...images.map((image) => ({
            type: "input_image",
            image_url: `data:${image.mimeType};base64,${image.data}`,
          })),
        ],
      };
    case "anthropic-messages":
      return {
        role: message.role,
        content: [
          ...images.map((image) => ({
            type: "image",
            source: {
              type: "base64",
              media_type: image.mimeType,
              data: image.data,
            },
          })),
          { type: "text", text: message.content },
        ],
      };
    default:
      return {
        role: message.role,
        content: [
          { type: "text", text: message.content },
          ...images.map((image) => ({
            type: "image_url",
            image_url: { url: `data:${image.mimeType};base64,${image.data}` },
          })),
        ],
      };
  }
}

function formatResponsesInput(messages: ChatMessage[]): unknown[] {
  const items: unknown[] = [];
  let pendingToolImages: PromptImage[] = [];

  const flushToolImages = () => {
    if (!pendingToolImages.length) return;
    items.push({
      role: "user",
      content: [
        {
          type: "input_text",
          text: "Attached images returned by the tool call(s) above.",
        },
        ...pendingToolImages.map((image) => ({
          type: "input_image",
          image_url: `data:${image.mimeType};base64,${image.data}`,
        })),
      ],
    });
    pendingToolImages = [];
  };

  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: m.toolCallId || "",
        output: m.content,
      });
      const imgs = validImages(m.images);
      if (imgs.length) pendingToolImages.push(...imgs);
      continue;
    }

    flushToolImages();

    if (m.role === "assistant" && m.toolCalls?.length) {
      if (m.content) {
        items.push({ role: "assistant", content: m.content });
      }
      for (const tc of m.toolCalls) {
        items.push({
          type: "function_call",
          call_id: tc.callId,
          name: tc.name,
          arguments: tc.arguments || "{}",
        });
      }
      continue;
    }

    items.push(formatMessage("openai-responses", m));
  }

  flushToolImages();
  return items;
}

function formatAnthropicMessages(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  let toolResults: unknown[] = [];

  const flushToolResults = () => {
    if (!toolResults.length) return;
    out.push({ role: "user", content: toolResults });
    toolResults = [];
  };

  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      const imgs = validImages(m.images);
      const content = imgs.length
        ? [
            { type: "text", text: m.content },
            ...imgs.map((image) => ({
              type: "image",
              source: {
                type: "base64",
                media_type: image.mimeType,
                data: image.data,
              },
            })),
          ]
        : m.content;
      toolResults.push({
        type: "tool_result",
        tool_use_id: m.toolCallId || "",
        content,
        ...(m.isError ? { is_error: true } : {}),
      });
      continue;
    }

    flushToolResults();

    if (m.role === "assistant" && m.toolCalls?.length) {
      const blocks: unknown[] = [];
      for (const tb of m.thinkingBlocks || []) {
        if (tb.thinking && tb.signature) {
          blocks.push({
            type: "thinking",
            thinking: tb.thinking,
            signature: tb.signature,
          });
        }
      }
      if (m.content) {
        blocks.push({ type: "text", text: m.content });
      }
      for (const tc of m.toolCalls) {
        blocks.push({
          type: "tool_use",
          id: tc.callId,
          name: tc.name,
          input: safeJsonObject(tc.arguments),
        });
      }
      out.push({ role: "assistant", content: blocks });
      continue;
    }

    out.push(formatMessage("anthropic-messages", m));
  }

  flushToolResults();
  return out;
}

function formatOpenAIChatMessages(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  let pendingToolImages: PromptImage[] = [];

  const flushToolImages = () => {
    if (!pendingToolImages.length) return;
    out.push({
      role: "user",
      content: [
        {
          type: "text",
          text: "Attached images returned by the tool call(s) above.",
        },
        ...pendingToolImages.map((image) => ({
          type: "image_url",
          image_url: { url: `data:${image.mimeType};base64,${image.data}` },
        })),
      ],
    });
    pendingToolImages = [];
  };

  for (const m of messages) {
    if (m.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: m.toolCallId || "",
        content: m.content,
      });
      const imgs = validImages(m.images);
      if (imgs.length) pendingToolImages.push(...imgs);
      continue;
    }

    flushToolImages();

    if (m.role === "assistant" && m.toolCalls?.length) {
      out.push({
        role: "assistant",
        content: m.content || null,
        ...(m.reasoning ? { reasoning_content: m.reasoning } : {}),
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.callId,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.arguments || "{}",
          },
        })),
      });
      continue;
    }

    out.push(formatMessage("openai-chat", m));
  }

  flushToolImages();
  return out;
}

export function buildChatRequest(
  config: ResolvedConfig,
  messages: ChatMessage[],
  options?: ChatRequestOptions,
): HttpRequest {
  const url = chatUrl(config);
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const { temperature, maxTokens, reasoningEffort } = config;
  const tools = options?.tools?.length ? options.tools : undefined;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  let body: Record<string, unknown>;

  switch (config.protocol) {
    case "openai-responses":
      headers.Authorization = `Bearer ${config.keys.api}`;
      body = {
        model: config.model,
        input: formatResponsesInput(messages),
        stream: true,
        store: false,
      };
      if (system) body.instructions = system;
      if (tools) {
        body.tools = tools.map((tool) => ({
          type: "function",
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        }));
        body.tool_choice = "auto";
      }
      if (temperature.enabled) body.temperature = temperature.value;
      if (maxTokens.enabled) body.max_output_tokens = maxTokens.value;
      if (reasoningEffort.enabled) {
        // Without `summary`, reasoning models stream nothing to show.
        body.reasoning = { effort: reasoningEffort.value, summary: "auto" };
      }
      break;
    case "anthropic-messages":
      headers["x-api-key"] = config.keys.api;
      headers["anthropic-version"] = "2023-06-01";
      // max_tokens is required by this API, so the toggle only gates the others.
      body = {
        model: config.model,
        messages: formatAnthropicMessages(messages),
        max_tokens: maxTokens.value,
        stream: true,
      };
      if (system) body.system = system;
      if (tools) {
        body.tools = tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.parameters,
        }));
      }
      if (temperature.enabled) body.temperature = temperature.value;
      if (reasoningEffort.enabled && reasoningEffort.value !== "none") {
        body.thinking = { type: "adaptive", display: "summarized" };
        body.output_config = { effort: reasoningEffort.value };
      }
      break;
    default:
      headers.Authorization = `Bearer ${config.keys.api}`;
      body = {
        model: config.model,
        messages: formatOpenAIChatMessages(messages),
        stream: true,
      };
      if (tools) {
        body.tools = tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          },
        }));
        body.tool_choice = "auto";
      }
      if (temperature.enabled) body.temperature = temperature.value;
      if (maxTokens.enabled) {
        // OpenAI's reasoning models reject max_tokens; most other hosts
        // only know max_tokens.
        const field = /^https:\/\/api\.openai\.com\//.test(url)
          ? "max_completion_tokens"
          : "max_tokens";
        body[field] = maxTokens.value;
      }
      if (reasoningEffort.enabled) {
        body.reasoning_effort = reasoningEffort.value;
      }
  }

  body = mergeParams(body, parseExtraParams(config.extraParams));
  return {
    url,
    headers,
    body: JSON.stringify(body),
    stream: body.stream !== false,
  };
}

export type StreamState = {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  thinkingBlocks: ThinkingBlock[];
  /** Provider-reported token usage when present in stream or final response. */
  usage?: TokenUsage;
  /** Provider error reported inside a 200 response. */
  error: string;
  /** Why generation stopped early (e.g. max tokens), if it did. */
  incomplete: string;
  /** True once at least one SSE `data:` frame has been observed. */
  sawSse: boolean;
  /** True when any streamed tool call was started without a completion event. */
  hasIncompleteToolCalls: boolean;
  done: boolean;
};

type StreamScratch = {
  chatCalls: Map<number, ToolCall>;
  responsesCalls: Map<string, ToolCall>;
  anthropicBlocks: Map<
    number,
    { type: string; toolCall?: ToolCall; thinking?: ThinkingBlock }
  >;
  completedToolCalls: Set<ToolCall>;
};

/**
 * Incremental SSE parser: `feed` takes the whole response text received so
 * far and only parses the complete lines it has not seen.
 */
export function createStreamParser(protocol: Protocol) {
  let offset = 0;
  const state: StreamState = {
    text: "",
    reasoning: "",
    toolCalls: [],
    thinkingBlocks: [],
    error: "",
    incomplete: "",
    sawSse: false,
    hasIncompleteToolCalls: false,
    done: false,
  };
  const scratch: StreamScratch = {
    chatCalls: new Map(),
    responsesCalls: new Map(),
    anthropicBlocks: new Map(),
    completedToolCalls: new Set(),
  };
  const syncIncompleteTools = () => {
    state.hasIncompleteToolCalls = state.toolCalls.some(
      (tc) => !scratch.completedToolCalls.has(tc),
    );
  };
  const feed = (raw: string) => {
    const end = raw.lastIndexOf("\n");
    if (end < offset) return state;
    for (const line of raw.slice(offset, end).split("\n")) {
      handleLine(protocol, line, state, scratch);
    }
    offset = end + 1;
    syncIncompleteTools();
    return state;
  };
  return {
    state,
    feed,
    /** Parse a final line that arrived without a trailing newline. */
    finish: (raw: string) => {
      feed(raw.endsWith("\n") ? raw : `${raw}\n`);
      syncIncompleteTools();
      return state;
    },
  };
}

function handleLine(
  protocol: Protocol,
  line: string,
  state: StreamState,
  scratch: StreamScratch,
) {
  const trimmed = line.trim();
  let payload: string;
  if (trimmed.startsWith("data:")) {
    state.sawSse = true;
    payload = trimmed.slice(5).trim();
  } else if (trimmed.startsWith("{")) {
    payload = trimmed;
  } else {
    return; // event:, id:, comments, blank lines
  }
  if (!payload) return;
  if (payload === "[DONE]") {
    if (!state.incomplete) {
      for (const tc of scratch.chatCalls.values()) {
        scratch.completedToolCalls.add(tc);
      }
    }
    state.done = true;
    return;
  }
  let json: any;
  try {
    json = JSON.parse(payload);
  } catch {
    return;
  }
  // Relays sometimes drop `event:` lines, so dispatch on the payload.
  if (json?.error && json?.type !== "response.failed") {
    state.error = errorText(json.error);
    return;
  }
  if (protocol === "openai-responses") {
    handleResponsesEvent(json, state, scratch);
  } else if (protocol === "anthropic-messages") {
    handleAnthropicEvent(json, state, scratch);
  } else {
    handleChatChunk(json, state, scratch);
  }
}

function handleChatChunk(
  json: any,
  state: StreamState,
  scratch: StreamScratch,
) {
  if (json?.usage && typeof json.usage === "object") {
    const u = json.usage;
    const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
    const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0);
    const hasCached =
      (u.prompt_tokens_details?.cached_tokens !== undefined &&
        u.prompt_tokens_details?.cached_tokens !== null) ||
      (u.cached_tokens !== undefined && u.cached_tokens !== null);
    const cachedTokens = Number(
      u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? 0,
    );
    const reasoningTokens = Number(
      u.completion_tokens_details?.reasoning_tokens ?? 0,
    );
    if (inputTokens > 0 || outputTokens > 0) {
      state.usage = {
        inputTokens,
        outputTokens,
        ...(hasCached ? { cachedTokens: Math.max(0, cachedTokens) } : {}),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      };
    }
  }
  const choice = json?.choices?.[0];
  if (!choice) return; // e.g. the trailing usage chunk
  const delta = choice.delta;
  if (delta) {
    if (typeof delta.content === "string") state.text += delta.content;
    const thought = delta.reasoning_content ?? delta.reasoning;
    if (typeof thought === "string") state.reasoning += thought;
    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        const idx =
          typeof part?.index === "number" ? part.index : scratch.chatCalls.size;
        let tc = scratch.chatCalls.get(idx);
        if (!tc) {
          tc = { callId: "", name: "", arguments: "" };
          scratch.chatCalls.set(idx, tc);
          state.toolCalls.push(tc);
        }
        if (typeof part?.id === "string" && part.id) tc.callId = part.id;
        const fnName = part?.function?.name;
        if (typeof fnName === "string" && fnName) {
          if (!tc.name) tc.name = fnName;
          else if (fnName !== tc.name) tc.name += fnName;
        }
        if (typeof part?.function?.arguments === "string") {
          tc.arguments += part.function.arguments;
        }
      }
    }
  } else if (choice.message) {
    if (typeof choice.message.content === "string") {
      state.text += choice.message.content;
    }
    if (Array.isArray(choice.message.tool_calls)) {
      for (const call of choice.message.tool_calls) {
        if (!call?.function?.name) continue;
        const tc: ToolCall = {
          callId: String(call.id || `call_${state.toolCalls.length + 1}`),
          name: String(call.function.name),
          arguments:
            typeof call.function.arguments === "string"
              ? call.function.arguments
              : JSON.stringify(call.function.arguments ?? {}),
        };
        state.toolCalls.push(tc);
        if (choice.finish_reason !== "length") {
          scratch.completedToolCalls.add(tc);
        }
      }
    }
  }
  if (choice.finish_reason === "length") state.incomplete = "length";
  if (typeof choice.finish_reason === "string" && choice.finish_reason) {
    if (choice.finish_reason !== "length") {
      for (const tc of scratch.chatCalls.values()) {
        scratch.completedToolCalls.add(tc);
      }
    }
    state.done = true;
  }
}

function lookupOrCreateResponsesCall(
  state: StreamState,
  scratch: StreamScratch,
  keys: { itemId?: unknown; outputIndex?: unknown; callId?: unknown },
): ToolCall {
  const lookups: string[] = [];
  if (typeof keys.itemId === "string" && keys.itemId) {
    lookups.push(`item:${keys.itemId}`);
  }
  if (typeof keys.callId === "string" && keys.callId) {
    lookups.push(`call:${keys.callId}`);
  }
  if (typeof keys.outputIndex === "number") {
    lookups.push(`idx:${keys.outputIndex}`);
  }

  let tc: ToolCall | undefined;
  for (const k of lookups) {
    const found = scratch.responsesCalls.get(k);
    if (found) {
      tc = found;
      break;
    }
  }
  if (!tc && typeof keys.callId === "string" && keys.callId) {
    tc = state.toolCalls.find((entry) => entry.callId === keys.callId);
  }
  if (!tc) {
    tc = {
      callId:
        typeof keys.callId === "string" && keys.callId
          ? keys.callId
          : typeof keys.itemId === "string" && keys.itemId
            ? keys.itemId
            : `call_${state.toolCalls.length + 1}`,
      name: "",
      arguments: "",
    };
    state.toolCalls.push(tc);
  }
  for (const k of lookups) scratch.responsesCalls.set(k, tc);
  return tc;
}

function handleResponsesEvent(
  json: any,
  state: StreamState,
  scratch: StreamScratch,
) {
  switch (json?.type) {
    case "response.output_text.delta":
      state.text += json.delta ?? "";
      break;
    case "response.reasoning_summary_text.delta":
    case "response.reasoning_text.delta":
      state.reasoning += json.delta ?? "";
      break;
    case "response.reasoning_summary_part.added":
      if (state.reasoning) state.reasoning += "\n\n";
      break;
    case "response.output_item.added": {
      const item = json.item;
      if (item?.type === "function_call") {
        const tc = lookupOrCreateResponsesCall(state, scratch, {
          itemId: item.id,
          outputIndex: json.output_index,
          callId: item.call_id,
        });
        if (typeof item.call_id === "string" && item.call_id) {
          tc.callId = item.call_id;
        }
        if (typeof item.name === "string" && item.name) tc.name = item.name;
        if (typeof item.arguments === "string" && item.arguments) {
          tc.arguments = item.arguments;
        }
      }
      break;
    }
    case "response.function_call_arguments.delta": {
      const tc = lookupOrCreateResponsesCall(state, scratch, {
        itemId: json.item_id,
        outputIndex: json.output_index,
        callId: json.call_id,
      });
      if (typeof json.name === "string" && json.name && !tc.name) {
        tc.name = json.name;
      }
      if (typeof json.delta === "string") tc.arguments += json.delta;
      break;
    }
    case "response.function_call_arguments.done": {
      const tc = lookupOrCreateResponsesCall(state, scratch, {
        itemId: json.item_id,
        outputIndex: json.output_index,
        callId: json.call_id,
      });
      if (typeof json.name === "string" && json.name) tc.name = json.name;
      if (typeof json.arguments === "string") tc.arguments = json.arguments;
      scratch.completedToolCalls.add(tc);
      break;
    }
    case "response.output_item.done": {
      const item = json.item;
      if (item?.type === "function_call") {
        const tc = lookupOrCreateResponsesCall(state, scratch, {
          itemId: item.id,
          outputIndex: json.output_index,
          callId: item.call_id,
        });
        if (typeof item.call_id === "string" && item.call_id) {
          tc.callId = item.call_id;
        }
        if (typeof item.name === "string" && item.name) tc.name = item.name;
        if (typeof item.arguments === "string") tc.arguments = item.arguments;
        scratch.completedToolCalls.add(tc);
      }
      break;
    }
    case "response.completed": {
      const output = json.response?.output;
      if (Array.isArray(output)) {
        const hadText = Boolean(state.text);
        for (let i = 0; i < output.length; i++) {
          const item = output[i];
          if (item?.type === "message" && !hadText) {
            for (const part of item.content || []) {
              if (
                part?.type === "output_text" &&
                typeof part.text === "string"
              ) {
                state.text += part.text;
              }
            }
            continue;
          }
          if (item?.type !== "function_call") continue;
          const tc = lookupOrCreateResponsesCall(state, scratch, {
            itemId: item.id,
            outputIndex: i,
            callId: item.call_id,
          });
          if (typeof item.call_id === "string" && item.call_id) {
            tc.callId = item.call_id;
          }
          if (typeof item.name === "string" && item.name) tc.name = item.name;
          if (typeof item.arguments === "string" && item.arguments) {
            tc.arguments = item.arguments;
          }
          scratch.completedToolCalls.add(tc);
        }
      }
      if (json.response?.status === "incomplete") {
        state.incomplete =
          json.response?.incomplete_details?.reason || "incomplete";
      } else {
        // Relays that omit `response.output` in `response.completed` still
        // signal that previously streamed function calls finished cleanly.
        for (const tc of state.toolCalls) {
          scratch.completedToolCalls.add(tc);
        }
      }
      const u = json.response?.usage;
      if (u && typeof u === "object") {
        const inputTokens = Number(u.input_tokens ?? 0);
        const outputTokens = Number(u.output_tokens ?? 0);
        const hasCached =
          u.input_tokens_details?.cached_tokens !== undefined &&
          u.input_tokens_details?.cached_tokens !== null;
        const cachedTokens = Number(u.input_tokens_details?.cached_tokens ?? 0);
        const reasoningTokens = Number(
          u.output_tokens_details?.reasoning_tokens ?? 0,
        );
        if (inputTokens > 0 || outputTokens > 0) {
          state.usage = {
            inputTokens,
            outputTokens,
            ...(hasCached ? { cachedTokens: Math.max(0, cachedTokens) } : {}),
            ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
          };
        }
      }
      state.done = true;
      break;
    }
    case "response.incomplete": {
      const u = json.response?.usage;
      if (u && typeof u === "object") {
        const inputTokens = Number(u.input_tokens ?? 0);
        const outputTokens = Number(u.output_tokens ?? 0);
        if (inputTokens > 0 || outputTokens > 0) {
          state.usage = { inputTokens, outputTokens };
        }
      }
      state.incomplete =
        json.response?.incomplete_details?.reason || "incomplete";
      state.done = true;
      break;
    }
    case "response.failed":
      state.error = errorText(json.response?.error) || "Response failed.";
      state.done = true;
      break;
    case "error":
      state.error = errorText(json) || "Stream error.";
      break;
  }
}

function handleAnthropicEvent(
  json: any,
  state: StreamState,
  scratch: StreamScratch,
) {
  switch (json?.type) {
    case "message_start": {
      const u = json.message?.usage;
      if (u && typeof u === "object") {
        const baseIn = Number(u.input_tokens ?? 0);
        const cacheCreate = Number(u.cache_creation_input_tokens ?? 0);
        const hasCached =
          u.cache_read_input_tokens !== undefined &&
          u.cache_read_input_tokens !== null;
        const cacheRead = Number(u.cache_read_input_tokens ?? 0);
        const inputTokens = baseIn + cacheCreate + cacheRead;
        const outputTokens = Number(u.output_tokens ?? 0);
        if (inputTokens > 0 || outputTokens > 0) {
          state.usage = {
            inputTokens,
            outputTokens,
            ...(hasCached ? { cachedTokens: Math.max(0, cacheRead) } : {}),
          };
        }
      }
      break;
    }
    case "content_block_start": {
      const idx =
        typeof json.index === "number"
          ? json.index
          : scratch.anthropicBlocks.size;
      const block = json.content_block;
      if (block?.type === "tool_use") {
        const hasSeedInput =
          block.input &&
          typeof block.input === "object" &&
          Object.keys(block.input).length > 0;
        const tc: ToolCall = {
          callId: String(block.id || `toolu_${state.toolCalls.length + 1}`),
          name: String(block.name || ""),
          arguments: hasSeedInput ? JSON.stringify(block.input) : "",
        };
        state.toolCalls.push(tc);
        scratch.anthropicBlocks.set(idx, { type: "tool_use", toolCall: tc });
      } else if (block?.type === "thinking") {
        const tb: ThinkingBlock = {
          thinking: typeof block.thinking === "string" ? block.thinking : "",
          ...(typeof block.signature === "string" && block.signature
            ? { signature: block.signature }
            : {}),
        };
        state.thinkingBlocks.push(tb);
        scratch.anthropicBlocks.set(idx, { type: "thinking", thinking: tb });
      }
      break;
    }
    case "content_block_delta": {
      const idx = typeof json.index === "number" ? json.index : -1;
      const tracked = scratch.anthropicBlocks.get(idx);
      if (json.delta?.type === "text_delta") {
        state.text += json.delta.text ?? "";
      } else if (json.delta?.type === "thinking_delta") {
        const chunk = json.delta.thinking ?? "";
        state.reasoning += chunk;
        if (tracked?.thinking) tracked.thinking.thinking += chunk;
      } else if (json.delta?.type === "signature_delta") {
        if (tracked?.thinking) {
          tracked.thinking.signature =
            (tracked.thinking.signature || "") + (json.delta.signature ?? "");
        }
      } else if (json.delta?.type === "input_json_delta") {
        if (tracked?.toolCall) {
          tracked.toolCall.arguments += json.delta.partial_json ?? "";
        }
      }
      break;
    }
    case "content_block_stop": {
      const idx = typeof json.index === "number" ? json.index : -1;
      const tracked = scratch.anthropicBlocks.get(idx);
      if (tracked?.toolCall) {
        if (!tracked.toolCall.arguments.trim()) {
          tracked.toolCall.arguments = "{}";
        }
        scratch.completedToolCalls.add(tracked.toolCall);
      }
      break;
    }
    case "message_delta":
      if (json.usage && typeof json.usage === "object") {
        const outTokens = Number(json.usage.output_tokens ?? 0);
        const inTokens = Number(json.usage.input_tokens ?? 0);
        const prev = state.usage || { inputTokens: 0, outputTokens: 0 };
        state.usage = {
          ...prev,
          inputTokens: inTokens > 0 ? inTokens : prev.inputTokens,
          outputTokens: outTokens > 0 ? outTokens : prev.outputTokens,
        };
      }
      if (json.delta?.stop_reason === "max_tokens") {
        state.incomplete = "max_tokens";
      }
      break;
    case "message_stop":
      state.done = true;
      break;
  }
}

function errorText(error: any): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  return String(error.message || error.error?.message || error.type || "");
}

/** Non-streaming bodies, for hosts that ignore `stream` or `stream: false`. */
export function parseFinalBody(protocol: Protocol, raw: string) {
  const result: {
    text: string;
    reasoning: string;
    toolCalls: ToolCall[];
    thinkingBlocks: ThinkingBlock[];
    usage?: TokenUsage;
    error: string;
    incomplete: string;
  } = {
    text: "",
    reasoning: "",
    toolCalls: [],
    thinkingBlocks: [],
    error: "",
    incomplete: "",
  };
  let json: any;
  try {
    json = JSON.parse(raw);
  } catch {
    return result;
  }
  if (json?.error) {
    result.error = errorText(json.error);
    return result;
  }
  if (protocol === "openai-responses") {
    if (json?.status === "failed") {
      result.error = errorText(json?.error) || "Response failed.";
      return result;
    }
    if (json?.status === "incomplete") {
      result.incomplete = String(
        json?.incomplete_details?.reason || "incomplete",
      );
    }
    if (json?.usage && typeof json.usage === "object") {
      const u = json.usage;
      const inputTokens = Number(u.input_tokens ?? 0);
      const outputTokens = Number(u.output_tokens ?? 0);
      const hasCached =
        u.input_tokens_details?.cached_tokens !== undefined &&
        u.input_tokens_details?.cached_tokens !== null;
      const cachedTokens = Number(u.input_tokens_details?.cached_tokens ?? 0);
      const reasoningTokens = Number(
        u.output_tokens_details?.reasoning_tokens ?? 0,
      );
      if (inputTokens > 0 || outputTokens > 0) {
        result.usage = {
          inputTokens,
          outputTokens,
          ...(hasCached ? { cachedTokens: Math.max(0, cachedTokens) } : {}),
          ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
        };
      }
    }
    for (const item of json?.output || []) {
      if (item?.type === "message") {
        for (const part of item.content || []) {
          if (part?.type === "output_text") result.text += part.text ?? "";
        }
      } else if (item?.type === "reasoning") {
        for (const part of item.summary || []) {
          result.reasoning += part?.text ?? "";
        }
      } else if (item?.type === "function_call" && item.name) {
        result.toolCalls.push({
          callId: String(
            item.call_id || item.id || `call_${result.toolCalls.length + 1}`,
          ),
          name: String(item.name),
          arguments:
            typeof item.arguments === "string"
              ? item.arguments
              : JSON.stringify(item.arguments ?? {}),
        });
      }
    }
  } else if (protocol === "anthropic-messages") {
    if (json?.stop_reason === "max_tokens") {
      result.incomplete = "max_tokens";
    }
    if (json?.usage && typeof json.usage === "object") {
      const u = json.usage;
      const hasCached =
        u.cache_read_input_tokens !== undefined &&
        u.cache_read_input_tokens !== null;
      const cacheRead = Number(u.cache_read_input_tokens ?? 0);
      const inputTokens =
        Number(u.input_tokens ?? 0) +
        Number(u.cache_creation_input_tokens ?? 0) +
        cacheRead;
      const outputTokens = Number(u.output_tokens ?? 0);
      if (inputTokens > 0 || outputTokens > 0) {
        result.usage = {
          inputTokens,
          outputTokens,
          ...(hasCached ? { cachedTokens: Math.max(0, cacheRead) } : {}),
        };
      }
    }
    for (const block of json?.content || []) {
      if (block?.type === "text") result.text += block.text ?? "";
      else if (block?.type === "thinking") {
        const thinking = String(block.thinking ?? "");
        result.reasoning += thinking;
        result.thinkingBlocks.push({
          thinking,
          ...(typeof block.signature === "string" && block.signature
            ? { signature: block.signature }
            : {}),
        });
      } else if (block?.type === "tool_use" && block.name) {
        result.toolCalls.push({
          callId: String(block.id || `toolu_${result.toolCalls.length + 1}`),
          name: String(block.name),
          arguments: JSON.stringify(block.input ?? {}),
        });
      }
    }
  } else {
    if (json?.choices?.[0]?.finish_reason === "length") {
      result.incomplete = "length";
    }
    if (json?.usage && typeof json.usage === "object") {
      const u = json.usage;
      const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
      const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0);
      const hasCached =
        (u.prompt_tokens_details?.cached_tokens !== undefined &&
          u.prompt_tokens_details?.cached_tokens !== null) ||
        (u.cached_tokens !== undefined && u.cached_tokens !== null);
      const cachedTokens = Number(
        u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? 0,
      );
      const reasoningTokens = Number(
        u.completion_tokens_details?.reasoning_tokens ?? 0,
      );
      if (inputTokens > 0 || outputTokens > 0) {
        result.usage = {
          inputTokens,
          outputTokens,
          ...(hasCached ? { cachedTokens: Math.max(0, cachedTokens) } : {}),
          ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
        };
      }
    }
    const message = json?.choices?.[0]?.message;
    result.text = String(message?.content ?? "");
    result.reasoning = String(
      message?.reasoning_content ?? message?.reasoning ?? "",
    );
    if (Array.isArray(message?.tool_calls)) {
      for (const call of message.tool_calls) {
        if (!call?.function?.name) continue;
        result.toolCalls.push({
          callId: String(call.id || `call_${result.toolCalls.length + 1}`),
          name: String(call.function.name),
          arguments:
            typeof call.function.arguments === "string"
              ? call.function.arguments
              : JSON.stringify(call.function.arguments ?? {}),
        });
      }
    }
  }
  return result;
}

/** Model ids from OpenAI, Anthropic, Gemini or bare-array list responses. */
export function parseModelList(json: unknown): string[] {
  const src = json as any;
  const list: unknown[] = Array.isArray(src)
    ? src
    : Array.isArray(src?.data)
      ? src.data
      : Array.isArray(src?.models)
        ? src.models
        : [];
  const ids = list
    .map((entry: any) =>
      typeof entry === "string"
        ? entry
        : (entry?.id ?? entry?.slug ?? entry?.name),
    )
    .filter((id): id is string => typeof id === "string" && Boolean(id))
    .map((id) => id.replace(/^models\//, ""));
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

export function buildEmbeddingRequest(
  config: ResolvedConfig,
  input: string[],
): HttpRequest {
  return {
    url: embeddingsUrl(config),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.keys.embed || config.keys.api}`,
    },
    body: JSON.stringify({ model: config.embed.model, input }),
    stream: false,
  };
}

/** Vectors in input order; providers may return `data` out of order. */
export function parseEmbeddings(json: unknown, expected: number): number[][] {
  const data = (json as any)?.data;
  if (!Array.isArray(data) || data.length !== expected) {
    throw new Error("Embedding API returned no vectors.");
  }
  const vectors: number[][] = new Array(expected);
  const indexed = data.some((row) => row?.index !== undefined);
  const dim = data[0]?.embedding?.length;
  for (const [position, row] of data.entries()) {
    const index = indexed ? row?.index : position;
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= expected ||
      vectors[index]
    ) {
      throw new Error("Embedding API returned invalid vector indices.");
    }
    const vector = row?.embedding;
    if (
      !Array.isArray(vector) ||
      !dim ||
      vector.length !== dim ||
      !vector.every(Number.isFinite)
    ) {
      throw new Error(
        "Embedding API returned invalid or inconsistent vectors.",
      );
    }
    vectors[index] = vector;
  }
  return vectors;
}
