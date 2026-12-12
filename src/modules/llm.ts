import { getString } from "../utils/locale";
import type { ResolvedConfig } from "../utils/config";
import type { TokenUsage } from "../utils/contextMetrics";
import {
  buildChatRequest,
  buildEmbeddingRequest,
  chatUrl,
  createStreamParser,
  embedModelsUrl,
  embeddingsUrl,
  modelsUrl,
  parseEmbeddings,
  parseFinalBody,
  parseModelList,
  type ChatMessage,
  type ChatRequestOptions,
  type StreamState,
  type ThinkingBlock,
  type ToolCall,
  type ToolDeclaration,
} from "../utils/protocol";

export type {
  ChatMessage,
  ChatRequestOptions,
  ThinkingBlock,
  ToolCall,
  ToolDeclaration,
};

export type Delta = { text: string; reasoning: string };
export type StreamResult = Delta & {
  toolCalls: ToolCall[];
  thinkingBlocks: ThinkingBlock[];
  usage?: TokenUsage;
  aborted: boolean;
  /** Why the answer is cut short (max tokens, provider error), if it is. */
  incomplete: string;
};

/** Identifies the vector space; cached vectors are only valid within one. */
export function embeddingIdentity(config: ResolvedConfig) {
  return `${embeddingsUrl(config)}|${config.embed.model}`;
}

export function canEmbed(config: ResolvedConfig) {
  return config.embed.enabled && Boolean(embeddingsUrl(config));
}

const STREAM_DONE_GRACE_MS = 400;
const STREAM_IDLE_TIMEOUT_MS = 180_000;
const STREAM_MAX_DURATION_MS = 600_000;

function getTimers() {
  const setTimer =
    (typeof ztoolkit !== "undefined" && ztoolkit.getGlobal?.("setTimeout")) ||
    globalThis.setTimeout;
  const clearTimer =
    (typeof ztoolkit !== "undefined" && ztoolkit.getGlobal?.("clearTimeout")) ||
    globalThis.clearTimeout;
  return { setTimer, clearTimer };
}

/**
 * Stream a chat completion. `onCancelReady` receives a function that aborts
 * the request; an aborted stream ALWAYS resolves immediately even if the
 * underlying Zotero XHR promise hangs or ignores `abort()`.
 */
export async function streamChat(
  config: ResolvedConfig,
  messages: ChatMessage[],
  onDelta: (delta: Delta) => void,
  onCancelReady?: (cancel: () => void) => void,
  options?: ChatRequestOptions,
): Promise<StreamResult> {
  if (!config.keys.api) throw new Error(getString("error-no-key"));
  const request = buildChatRequest(config, messages, options);
  const parser = createStreamParser(config.protocol);
  const { setTimer, clearTimer } = getTimers();

  let settled = false;
  let aborted = false;
  let cancelRequest: (() => void) | undefined;
  let xhrRef: XMLHttpRequest | undefined;
  let doneTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxDurationTimer: ReturnType<typeof setTimeout> | undefined;

  const detachProgress = () => {
    if (!xhrRef) return;
    try {
      xhrRef.onprogress = null;
    } catch {
      // Ignore detach errors on closed XHR.
    }
  };

  const clearAllTimers = () => {
    detachProgress();
    if (doneTimer !== undefined) {
      clearTimer(doneTimer);
      doneTimer = undefined;
    }
    if (idleTimer !== undefined) {
      clearTimer(idleTimer);
      idleTimer = undefined;
    }
    if (maxDurationTimer !== undefined) {
      clearTimer(maxDurationTimer);
      maxDurationTimer = undefined;
    }
  };

  const abortTransport = () => {
    detachProgress();
    try {
      cancelRequest?.();
    } catch {
      // Ignore canceller errors.
    }
    try {
      xhrRef?.abort();
    } catch {
      // Ignore raw XHR abort errors.
    }
  };

  const finalizeResponse = (raw: string): StreamResult => {
    const state = parser.finish(raw);
    let { text, reasoning, toolCalls, thinkingBlocks, usage } = state;
    let error = state.error;
    let incomplete = state.incomplete;
    let usedFinalBody = false;
    if (!text && toolCalls.length === 0 && !error && !state.sawSse) {
      // Hosts that ignore `stream`, or `stream: false` set in extra params.
      const final = parseFinalBody(config.protocol, raw);
      text = final.text;
      reasoning ||= final.reasoning;
      toolCalls = final.toolCalls;
      thinkingBlocks = final.thinkingBlocks;
      usage ||= final.usage;
      error = final.error;
      incomplete ||= final.incomplete;
      usedFinalBody = Boolean(
        text || toolCalls.length > 0 || error || incomplete || usage,
      );
    }
    if (error && !text && toolCalls.length === 0) throw new Error(error);
    if (!usedFinalBody && state.sawSse && !state.done && !error) {
      incomplete ||= "stream_truncated";
    }
    if (!usedFinalBody && state.hasIncompleteToolCalls && !error) {
      incomplete ||= "tool_call_truncated";
    }
    const finalIncomplete = error || incomplete;
    // Never execute partial, truncated, or errored tool calls.
    const safeToolCalls = finalIncomplete
      ? []
      : toolCalls.filter((tc) => Boolean(tc.name));
    return {
      text,
      reasoning,
      toolCalls: safeToolCalls,
      thinkingBlocks,
      ...(usage ? { usage } : {}),
      aborted: false,
      incomplete: finalIncomplete,
    };
  };

  return await new Promise<StreamResult>((resolve, reject) => {
    const finishOk = (result: StreamResult) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      resolve(result);
    };
    const finishErr = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      reject(error);
    };

    const armIdleWatchdog = () => {
      if (idleTimer !== undefined) clearTimer(idleTimer);
      idleTimer = setTimer(() => {
        if (settled || aborted) return;
        abortTransport();
        finishErr(new Error(getString("stream-timeout")));
      }, STREAM_IDLE_TIMEOUT_MS);
    };

    onCancelReady?.(() => {
      if (aborted || settled) return;
      aborted = true;
      abortTransport();
      // Resolve immediately so Stop never deadlocks on a stuck XHR socket.
      finishOk({ ...partial(parser.state), aborted: true });
    });

    if (aborted || settled) return;

    armIdleWatchdog();
    maxDurationTimer = setTimer(() => {
      if (settled || aborted) return;
      abortTransport();
      finishErr(new Error(getString("stream-timeout")));
    }, STREAM_MAX_DURATION_MS);

    Zotero.HTTP.request("POST", request.url, {
      headers: request.headers,
      body: request.body,
      responseType: "text",
      // Zotero's defaults are a 30 s cap on the whole request and up to an
      // hour of silent 5xx retries; neither fits a streamed answer.
      timeout: 0,
      errorDelayMax: 0,
      requestObserver: (req: XMLHttpRequest) => {
        xhrRef = req;
        cancelRequest ??= () => req.abort();
        if (aborted || settled) {
          try {
            req.abort();
          } catch {
            // Ignore late abort errors.
          }
          return;
        }
        req.onprogress = () => {
          if (aborted || settled) return;
          armIdleWatchdog();
          const state = parser.feed(req.responseText || "");
          onDelta({ text: state.text, reasoning: state.reasoning });
          // Some SSE relays emit the terminal event (`response.completed`,
          // `message_stop`, `[DONE]`) but keep the HTTP socket open. Settle
          // cleanly after a brief grace period instead of hanging forever.
          if (state.done && doneTimer === undefined) {
            doneTimer = setTimer(() => {
              if (settled || aborted) return;
              const raw = req.responseText || "";
              abortTransport();
              try {
                finishOk(finalizeResponse(raw));
              } catch (err) {
                finishErr(err);
              }
            }, STREAM_DONE_GRACE_MS);
          }
        };
      },
      cancellerReceiver: (cancel: () => void) => {
        cancelRequest = cancel;
        if (aborted || settled) {
          try {
            cancel();
          } catch {
            // Ignore late cancel errors.
          }
        }
      },
    })
      .then((xhr) => {
        if (settled) return;
        if (aborted) {
          finishOk({ ...partial(parser.state), aborted: true });
          return;
        }
        try {
          finishOk(finalizeResponse(xhr.responseText || ""));
        } catch (err) {
          finishErr(err);
        }
      })
      .catch((error) => {
        if (settled) return;
        if (aborted) {
          finishOk({ ...partial(parser.state), aborted: true });
          return;
        }
        finishErr(
          new Error(
            describeHttpError(error, {
              url: request.url,
              protocol: config.protocol,
              model: config.model,
            }),
            { cause: error },
          ),
        );
      });
  });
}

function partial(state: StreamState) {
  return {
    text: state.text,
    reasoning: state.reasoning,
    toolCalls: state.toolCalls.filter((tc) => Boolean(tc.name)),
    thinkingBlocks: state.thinkingBlocks,
    ...(state.usage ? { usage: state.usage } : {}),
    incomplete: "",
  };
}

export async function embedTexts(
  config: ResolvedConfig,
  texts: string[],
): Promise<number[][]> {
  if (!config.embed.enabled) throw new Error(getString("test-embed-off"));
  if (!embeddingsUrl(config)) throw new Error(getString("test-embed-none"));
  if (!config.keys.embed && !config.keys.api) {
    throw new Error(getString("error-no-embed-key"));
  }
  const batchSize = Math.max(1, config.embed.batchSize);
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const request = buildEmbeddingRequest(config, batch);
    let res: XMLHttpRequest;
    try {
      res = await Zotero.HTTP.request("POST", request.url, {
        headers: request.headers,
        body: request.body,
        responseType: "json",
        timeout: 60000,
        errorDelayMax: 0,
      });
    } catch (error) {
      throw new Error(
        describeHttpError(error, {
          url: request.url,
          protocol: config.protocol,
          model: config.embed.model,
        }),
        { cause: error },
      );
    }
    const parsed = parseEmbeddings(res.response, batch.length);
    if (vectors.length && parsed[0].length !== vectors[0].length) {
      throw new Error("Embedding dimension changed between batches.");
    }
    vectors.push(...parsed);
  }
  return vectors;
}

export async function listModels(config: ResolvedConfig): Promise<string[]> {
  const headers: Record<string, string> =
    config.protocol === "anthropic-messages"
      ? { "x-api-key": config.keys.api, "anthropic-version": "2023-06-01" }
      : { Authorization: `Bearer ${config.keys.api}` };
  try {
    const url = modelsUrl(config);
    const res = await Zotero.HTTP.request("GET", url, {
      headers,
      responseType: "json",
      timeout: 20000,
      errorDelayMax: 0,
    });
    return parseModelList(res.response);
  } catch (error) {
    throw new Error(
      describeHttpError(error, {
        url: modelsUrl(config),
        protocol: config.protocol,
        model: config.model,
      }),
      { cause: error },
    );
  }
}

export async function listEmbedModels(
  config: ResolvedConfig,
): Promise<string[]> {
  const url = embedModelsUrl(config);
  if (!url) throw new Error(getString("test-embed-none"));
  const key = config.keys.embed || config.keys.api;
  const headers: Record<string, string> = key
    ? { Authorization: `Bearer ${key}` }
    : {};
  try {
    const res = await Zotero.HTTP.request("GET", url, {
      headers,
      responseType: "json",
      timeout: 20000,
      errorDelayMax: 0,
    });
    return parseModelList(res.response);
  } catch (error) {
    throw new Error(
      describeHttpError(error, {
        url,
        protocol: "embeddings",
        model: config.embed.model,
      }),
      { cause: error },
    );
  }
}

export type TestKind = "request" | "ok" | "warn" | "error" | "info";
export type TestOutcome = {
  chat: "ok" | "warn" | "error" | "cancelled";
  embed: "ok" | "error" | "skipped";
  chatDetail: string;
  embedDetail: string;
  ms: number;
};

const TEST_TIMEOUT_MS = 30000;

/** Send `Just reply "OK"`, then embed one short text, logging each step. */
export async function testConnection(
  config: ResolvedConfig,
  log: (kind: TestKind, text: string) => void,
  onCancelReady?: (cancel: () => void) => void,
): Promise<TestOutcome> {
  const started = Date.now();
  const outcome: TestOutcome = {
    chat: "ok",
    embed: "skipped",
    chatDetail: "",
    embedDetail: "",
    ms: 0,
  };
  let cancelled = false;
  let timedOut = false;
  let cancelChat: (() => void) | undefined;
  onCancelReady?.(() => {
    cancelled = true;
    cancelChat?.();
  });

  log("request", `POST ${chatUrl(config)}`);
  const setTimeout = ztoolkit.getGlobal("setTimeout");
  const clearTimeout = ztoolkit.getGlobal("clearTimeout");
  const timer = setTimeout(() => {
    timedOut = true;
    cancelChat?.();
  }, TEST_TIMEOUT_MS);
  try {
    const result = await streamChat(
      config,
      [{ role: "user", content: 'Just reply "OK"' }],
      () => {},
      (cancel) => (cancelChat = cancel),
    );
    if (result.aborted) {
      throw new Error(getString(timedOut ? "test-timeout" : "test-cancelled"));
    }
    const reply = result.text.trim();
    outcome.chatDetail = seconds(started);
    if (/\bok\b/i.test(reply)) {
      log(
        "ok",
        getString("test-chat-ok", {
          args: { seconds: outcome.chatDetail, model: config.model },
        }),
      );
    } else {
      outcome.chat = "warn";
      log(
        "warn",
        getString("test-chat-unexpected", {
          args: { reply: reply.slice(0, 120) || "∅" },
        }),
      );
    }
  } catch (error: any) {
    outcome.chat = cancelled ? "cancelled" : "error";
    outcome.chatDetail = error?.message || String(error);
    log(
      "error",
      getString("test-chat-error", { args: { message: outcome.chatDetail } }),
    );
  } finally {
    clearTimeout(timer);
  }
  if (cancelled) {
    outcome.ms = Date.now() - started;
    return outcome;
  }

  if (!config.embed.enabled) {
    log("info", getString("test-embed-off"));
  } else if (!embeddingsUrl(config)) {
    log("info", getString("test-embed-none"));
  } else {
    const embedStart = Date.now();
    log("request", `POST ${embeddingsUrl(config)}`);
    try {
      const [vector] = await embedTexts(config, ["测试文本"]);
      outcome.embed = "ok";
      outcome.embedDetail = seconds(embedStart);
      log(
        "ok",
        getString("test-embed-ok", {
          args: { dims: vector.length, seconds: outcome.embedDetail },
        }),
      );
    } catch (error: any) {
      outcome.embed = "error";
      outcome.embedDetail = error?.message || String(error);
      log(
        "error",
        getString("test-embed-error", {
          args: { message: outcome.embedDetail },
        }),
      );
    }
  }
  outcome.ms = Date.now() - started;
  return outcome;
}

function seconds(since: number) {
  return ((Date.now() - since) / 1000).toFixed(1);
}

/** Prefer the provider's own message ("invalid api key") over a bare status,
 *  with concise endpoint diagnostics (never exposing API keys). */
function describeHttpError(
  error: any,
  ctx?: { url?: string; protocol?: string; model?: string },
): string {
  const xhr = error?.xmlhttp as XMLHttpRequest | undefined;
  if (!xhr?.status) return error?.message || String(error);
  const detail = String(responseMessage(xhr)).trim().slice(0, 300);
  const lines = [`HTTP ${xhr.status}${detail ? `: ${detail}` : ""}`];
  const meta = [ctx?.protocol, ctx?.model, ctx?.url]
    .filter(Boolean)
    .join(" · ");
  if (meta) lines.push(`[${meta}]`);
  if (
    xhr.status === 404 &&
    (ctx?.protocol === "openai-responses" ||
      ctx?.protocol === "anthropic-messages")
  ) {
    lines.push(getString("error-endpoint-404-hint"));
  }
  return lines.join("\n");
}

function responseMessage(xhr: XMLHttpRequest) {
  if (xhr.responseType === "json") {
    return xhr.response?.error?.message || xhr.response?.message || "";
  }
  const raw = xhr.responseText || "";
  try {
    const body = JSON.parse(raw);
    return body?.error?.message || body?.message || "";
  } catch {
    return raw;
  }
}
