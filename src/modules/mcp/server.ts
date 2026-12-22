/**
 * Main controller for Glossa's embedded MCP Streamable HTTP server: connects
 * the HTTP socket server, MCP JSON-RPC protocol router, registered tools, and
 * live preference observers.
 */
import pkg from "../../../package.json";
import { mcpEndpointUrl } from "../../utils/mcpConfig";
import type { HttpResponse, ParsedHttpRequest } from "../../utils/mcpHttp";
import { createMcpRouter } from "../../utils/mcpProtocol";
import { McpHttpServer } from "./httpServer";
import {
  observeMcpSettings,
  readMcpMode,
  readMcpPermissions,
  readMcpSettings,
} from "./settings";
import { semanticStore } from "./semanticStore";
import { createGlossaTools } from "./toolsGlossa";
import { createReadTools } from "./toolsRead";
import { createResearchTools } from "./toolsResearch";
import { createSemanticTools } from "./toolsSemantic";
import { createWriteTools } from "./toolsWrite";

export type McpServerState = {
  enabled: boolean;
  running: boolean;
  port: number;
  url: string;
  toolCount: number;
  visibleToolCount: number;
  lastError?: string;
};

type StateListener = (state: McpServerState) => void;

const router = createMcpRouter({
  serverName: "Glossa",
  serverVersion: pkg.version,
  getPermissions: readMcpPermissions,
  getMode: readMcpMode,
});

const fullTools = [
  ...createReadTools(),
  ...createWriteTools(),
  ...createGlossaTools(),
  ...createSemanticTools(),
];
router.registerTools(fullTools);
router.registerTools(createResearchTools(fullTools), "research");

let httpServer: McpHttpServer | undefined;
let unobservePrefs: (() => void) | undefined;
let lastError: string | undefined;
let initialized = false;
const listeners = new Set<StateListener>();

function emitState(): void {
  const snapshot = getMcpServerState();
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch (error) {
      ztoolkit.log("[Glossa MCP] state listener failed", error);
    }
  }
}

async function handleHttpRequest(
  request: ParsedHttpRequest,
): Promise<HttpResponse> {
  const { method, path, headers, body } = request;

  if (path === "/ping") {
    return {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: "pong",
    };
  }

  if (path === "/mcp/status") {
    return {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(router.getStatus()),
    };
  }

  if (path === "/mcp") {
    if (method === "POST") {
      const reply = await router.handlePost(body, headers["mcp-session-id"]);
      return {
        status: reply.status,
        headers: reply.headers,
        body: reply.body,
      };
    }

    if (method === "DELETE") {
      const reply = router.handleDelete(headers["mcp-session-id"]);
      return {
        status: reply.status,
        headers: reply.headers,
        body: reply.body,
      };
    }

    if (method === "GET") {
      const accept = (headers["accept"] || "").toLowerCase();
      if (accept.includes("text/event-stream")) {
        // Streamable HTTP spec: return 405 when server-initiated SSE stream is not offered.
        return {
          status: 405,
          headers: {
            Allow: "POST, DELETE",
            "Content-Type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            error:
              "Server-initiated SSE streams are not enabled; use POST /mcp.",
          }),
        };
      }
      return {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(router.getStatus()),
      };
    }

    return {
      status: 405,
      headers: {
        Allow: "GET, POST, DELETE",
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ error: `Method ${method} not allowed.` }),
    };
  }

  return {
    status: 404,
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ error: "Not Found" }),
  };
}

function applyServerState(): void {
  const settings = readMcpSettings();
  if (!settings.enabled) {
    lastError = undefined;
    httpServer?.stop();
    router.clearSessions();
    emitState();
    return;
  }

  if (httpServer?.isRunning && httpServer.port === settings.port) {
    lastError = undefined;
    emitState();
    return;
  }

  httpServer ||= new McpHttpServer(handleHttpRequest);
  try {
    httpServer.start(settings.port);
    lastError = undefined;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    ztoolkit.log("[Glossa MCP] Failed to start server", error);
  }
  emitState();
}

export function initMcpServer(): void {
  if (initialized) return;
  initialized = true;
  httpServer ||= new McpHttpServer(handleHttpRequest);
  unobservePrefs = observeMcpSettings((key) => {
    if (key === "mcp.enabled" || key === "mcp.port") {
      applyServerState();
    } else {
      // Permission changes take effect immediately in tools/list and tools/call.
      emitState();
    }
  });
  applyServerState();
}

export function disposeMcpServer(): void {
  initialized = false;
  semanticStore.cancel();
  unobservePrefs?.();
  unobservePrefs = undefined;
  httpServer?.stop();
  httpServer = undefined;
  router.clearSessions();
  lastError = undefined;
  emitState();
}

export function restartMcpServer(): McpServerState {
  httpServer?.stop();
  router.clearSessions();
  applyServerState();
  return getMcpServerState();
}

export function getMcpServerState(): McpServerState {
  const settings = readMcpSettings();
  const status = router.getStatus();
  const running = Boolean(httpServer?.isRunning);
  const port = running ? httpServer!.port : settings.port;
  return {
    enabled: settings.enabled,
    running,
    port,
    url: mcpEndpointUrl(port),
    toolCount: status.tools.registered,
    visibleToolCount: status.tools.visible,
    ...(lastError ? { lastError } : {}),
  };
}

export function subscribeMcpState(listener: StateListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * End-to-end self-test over localhost loopback HTTP to verify socket binding,
 * JSON-RPC initialize handshake, and tools/list visibility.
 */
export async function testMcpLoopback(): Promise<{
  ok: boolean;
  status?: number;
  visibleTools?: number;
  protocolVersion?: string;
  error?: string;
}> {
  const state = getMcpServerState();
  if (!state.running) {
    return {
      ok: false,
      error: state.lastError || "MCP server is not running.",
    };
  }
  try {
    const initResp = await Zotero.HTTP.request("POST", state.url, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "Glossa Self-Test", version: pkg.version },
        },
      }),
      timeout: 5000,
    });
    const initJson = JSON.parse(initResp.responseText || "{}");
    const sessionId = initResp.getResponseHeader?.("Mcp-Session-Id") || "";
    const listResp = await Zotero.HTTP.request("POST", state.url, {
      headers: {
        "Content-Type": "application/json",
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
      timeout: 5000,
    });
    const listJson = JSON.parse(listResp.responseText || "{}");
    if (sessionId) {
      await Zotero.HTTP.request("DELETE", state.url, {
        headers: { "Mcp-Session-Id": sessionId },
        timeout: 2000,
      }).catch(() => {});
    }
    const tools = listJson?.result?.tools;
    return {
      ok: Array.isArray(tools),
      status: listResp.status,
      visibleTools: Array.isArray(tools) ? tools.length : 0,
      protocolVersion: initJson?.result?.protocolVersion,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
