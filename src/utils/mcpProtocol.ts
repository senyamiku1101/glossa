/**
 * Pure MCP Streamable HTTP (JSON-RPC 2.0) protocol router, tool registry,
 * session table, and granular write-permission gate.
 *
 * Zero Zotero runtime globals so `scripts/check-mcp-transport.mjs` can exercise
 * handshake, visibility filtering, permission enforcement, and error handling
 * directly in Node.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-03-26",
  "2024-11-05",
] as const;

export const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export type McpToolMode = "research" | "full";

export type McpWriteGroup =
  | "notes"
  | "imports"
  | "notesAndTags"
  | "collections"
  | "itemsAndTrash"
  | "glossa";

export type McpFeatureFlag = "semantic";

export type McpPermissions = Record<McpWriteGroup, boolean> & {
  writeEnabled: boolean;
  localPdf: boolean;
  semanticEnabled: boolean;
};

export const DEFAULT_MCP_PERMISSIONS: McpPermissions = {
  writeEnabled: false,
  localPdf: false,
  notes: false,
  imports: false,
  notesAndTags: false,
  collections: false,
  itemsAndTrash: false,
  glossa: false,
  semanticEnabled: false,
};

export type McpErrorCode =
  | "INVALID_PARAMS"
  | "NOT_FOUND"
  | "PERMISSION_DENIED"
  | "APPROVAL_REQUIRED"
  | "READ_ONLY_LIBRARY"
  | "UNAVAILABLE"
  | "INTERNAL_ERROR";

export class McpToolError extends Error {
  readonly code: McpErrorCode;
  readonly hint?: string;

  constructor(code: McpErrorCode, message: string, hint?: string) {
    super(message);
    this.name = "McpToolError";
    this.code = code;
    this.hint = hint;
  }
}

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type McpToolResult = {
  content: McpContentBlock[];
  isError?: boolean;
};

export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type McpCallContext = {
  sessionId?: string;
  mode?: McpToolMode;
  permissions: McpPermissions;
};

export type McpToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
  writeGroup?: McpWriteGroup;
  featureFlag?: McpFeatureFlag;
  handler: (
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) => Promise<McpToolResult>;
};

export type McpHttpReply = {
  status: number;
  headers: Record<string, string>;
  body: string;
};

export type McpRouterOptions = {
  serverName?: string;
  serverVersion: string;
  getPermissions: () => McpPermissions;
  getMode?: () => McpToolMode;
  sessionTtlMs?: number;
  maxSessions?: number;
  now?: () => number;
  makeSessionId?: () => string;
};

const WRITE_GROUP_LABELS: Record<McpWriteGroup, string> = {
  notes: "Notes",
  imports: "Import literature",
  notesAndTags: "Tags & metadata",
  collections: "Collections",
  itemsAndTrash: "Items, file imports & trash",
  glossa: "Glossa OCR, glossary & board",
};

export function isToolAllowed(
  tool: Pick<McpToolDef, "writeGroup" | "featureFlag">,
  permissions: McpPermissions,
): boolean {
  if (tool.featureFlag === "semantic" && !permissions.semanticEnabled) {
    return false;
  }
  if (tool.writeGroup) {
    return Boolean(permissions.writeEnabled && permissions[tool.writeGroup]);
  }
  return true;
}

export function permissionDeniedHint(
  tool: Pick<McpToolDef, "writeGroup" | "featureFlag">,
  permissions: McpPermissions,
): string {
  if (tool.featureFlag === "semantic" && !permissions.semanticEnabled) {
    return "Enable Semantic Search in Zotero → Settings → Glossa → MCP.";
  }
  if (tool.writeGroup) {
    const label = WRITE_GROUP_LABELS[tool.writeGroup];
    if (!permissions.writeEnabled) {
      return `Enable MCP write operations and "${label}" in Zotero → Settings → Glossa → MCP.`;
    }
    return `Enable the "${label}" write group in Zotero → Settings → Glossa → MCP.`;
  }
  return "Check MCP permissions in Zotero → Settings → Glossa → MCP.";
}

export function jsonToolResult(
  data: unknown,
  meta?: Record<string, unknown>,
  extraBlocks: McpContentBlock[] = [],
): McpToolResult {
  const payload = meta ? { ok: true, data, meta } : { ok: true, data };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }, ...extraBlocks],
  };
}

export function errorToolResult(
  code: McpErrorCode,
  message: string,
  hint?: string,
): McpToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: false,
          error: {
            code,
            message,
            ...(hint ? { hint } : {}),
          },
        }),
      },
    ],
  };
}

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

type SessionRecord = {
  id: string;
  createdAt: number;
  lastActivity: number;
  protocolVersion: string;
};

function defaultMakeSessionId(): string {
  const rand = Math.random().toString(36).slice(2, 12);
  return `glossa-${Date.now().toString(36)}-${rand}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function rpcResult(
  id: string | number | null,
  result: unknown,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function createMcpRouter(options: McpRouterOptions) {
  const serverName = options.serverName || "Glossa";
  const serverVersion = options.serverVersion;
  const sessionTtlMs = options.sessionTtlMs ?? 30 * 60 * 1000;
  const maxSessions = options.maxSessions ?? 64;
  const now = options.now ?? (() => Date.now());
  const makeSessionId = options.makeSessionId ?? defaultMakeSessionId;

  // Select one registry per request, including direct calls from stale clients.
  // Never fall back to a full-mode handler for an unlisted research tool.
  const registries = {
    full: new Map<string, McpToolDef>(),
    research: new Map<string, McpToolDef>(),
  };
  const getMode = options.getMode ?? (() => "full" as const);
  const sessions = new Map<string, SessionRecord>();

  function pruneSessions(): void {
    const cutoff = now() - sessionTtlMs;
    for (const [id, record] of sessions) {
      if (record.lastActivity < cutoff) sessions.delete(id);
    }
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      if (!oldest) break;
      sessions.delete(oldest);
    }
  }

  function registerTool(tool: McpToolDef, mode: McpToolMode = "full"): void {
    const tools = registries[mode];
    if (!/^[a-z][a-z0-9_]*$/.test(tool.name)) {
      throw new Error(`Invalid MCP tool name: ${tool.name}`);
    }
    if (tools.has(tool.name)) {
      throw new Error(`Duplicate MCP tool name: ${tool.name}`);
    }
    tools.set(tool.name, tool);
  }

  function registerTools(
    list: readonly McpToolDef[],
    mode: McpToolMode = "full",
  ): void {
    for (const tool of list) registerTool(tool, mode);
  }

  function touchSession(sessionId?: string): SessionRecord | undefined {
    pruneSessions();
    if (!sessionId) return undefined;
    const existing = sessions.get(sessionId);
    if (!existing) return undefined;
    existing.lastActivity = now();
    return existing;
  }

  function createSession(protocolVersion: string): SessionRecord {
    pruneSessions();
    const ts = now();
    const record: SessionRecord = {
      id: makeSessionId(),
      createdAt: ts,
      lastActivity: ts,
      protocolVersion,
    };
    sessions.set(record.id, record);
    return record;
  }

  function deleteSession(sessionId?: string): boolean {
    if (!sessionId) return false;
    return sessions.delete(sessionId);
  }

  function negotiateVersion(requested: unknown): string {
    if (
      typeof requested === "string" &&
      (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ) {
      return requested;
    }
    return DEFAULT_PROTOCOL_VERSION;
  }

  async function dispatchOne(
    raw: unknown,
    sessionId?: string,
  ): Promise<{ response?: JsonRpcResponse; newSessionId?: string }> {
    if (!isPlainObject(raw)) {
      return { response: rpcError(null, -32600, "Invalid Request") };
    }
    const id =
      typeof raw.id === "string" ||
      typeof raw.id === "number" ||
      raw.id === null
        ? raw.id
        : undefined;
    const isNotification = id === undefined;

    if (raw.jsonrpc !== "2.0" || typeof raw.method !== "string") {
      if (isNotification) return {};
      return { response: rpcError(id, -32600, "Invalid JSON-RPC 2.0 request") };
    }

    const req: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method: raw.method,
      params: isPlainObject(raw.params) ? raw.params : undefined,
    };

    if (req.method === "notifications/initialized") {
      return {};
    }
    if (req.method.startsWith("notifications/")) {
      return {};
    }

    if (isNotification) {
      return {};
    }

    const permissions = options.getPermissions();
    const mode = getMode();
    const tools = registries[mode];

    switch (req.method) {
      case "initialize": {
        const version = negotiateVersion(req.params?.protocolVersion);
        const session = touchSession(sessionId) || createSession(version);
        session.protocolVersion = version;
        return {
          newSessionId: session.id,
          response: rpcResult(id, {
            protocolVersion: version,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: serverName,
              version: serverVersion,
            },
          }),
        };
      }

      case "ping": {
        return { response: rpcResult(id, {}) };
      }

      case "tools/list": {
        const visible = [...tools.values()]
          .filter((tool) => isToolAllowed(tool, permissions))
          .map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: tool.annotations,
          }));
        return { response: rpcResult(id, { tools: visible }) };
      }

      case "tools/call": {
        const name = req.params?.name;
        const rawArgs = req.params?.arguments;
        if (typeof name !== "string" || !name.trim()) {
          return {
            response: rpcError(id, -32602, "Missing required parameter: name"),
          };
        }
        if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
          return {
            response: rpcError(
              id,
              -32602,
              "Tool arguments must be a JSON object",
            ),
          };
        }
        const tool = tools.get(name);
        if (!tool) {
          return {
            response: rpcResult(
              id,
              errorToolResult("NOT_FOUND", `Unknown tool: ${name}`),
            ),
          };
        }
        if (!isToolAllowed(tool, permissions)) {
          return {
            response: rpcResult(
              id,
              errorToolResult(
                "PERMISSION_DENIED",
                `Tool "${name}" is disabled by Glossa MCP permission settings.`,
                permissionDeniedHint(tool, permissions),
              ),
            ),
          };
        }
        try {
          const result = await tool.handler(rawArgs || {}, {
            sessionId,
            mode,
            permissions,
          });
          return { response: rpcResult(id, result) };
        } catch (error) {
          if (error instanceof McpToolError) {
            return {
              response: rpcResult(
                id,
                errorToolResult(error.code, error.message, error.hint),
              ),
            };
          }
          const message =
            error instanceof Error ? error.message : String(error || "Unknown");
          return {
            response: rpcResult(id, errorToolResult("INTERNAL_ERROR", message)),
          };
        }
      }

      default:
        return {
          response: rpcError(id, -32601, `Method not found: ${req.method}`),
        };
    }
  }

  async function handlePost(
    rawBody: string,
    sessionIdHeader?: string,
  ): Promise<McpHttpReply> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return {
        status: 400,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(rpcError(null, -32700, "Parse error")),
      };
    }

    const existingSession = touchSession(sessionIdHeader);
    let replySessionId = existingSession?.id;

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return {
          status: 400,
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(rpcError(null, -32600, "Empty batch request")),
        };
      }
      const responses: JsonRpcResponse[] = [];
      for (const entry of parsed) {
        const out = await dispatchOne(entry, replySessionId || sessionIdHeader);
        if (out.newSessionId) replySessionId = out.newSessionId;
        if (out.response) responses.push(out.response);
      }
      const headers: Record<string, string> = {};
      if (replySessionId) headers["Mcp-Session-Id"] = replySessionId;
      if (responses.length === 0) {
        return { status: 202, headers, body: "" };
      }
      headers["Content-Type"] = "application/json; charset=utf-8";
      return { status: 200, headers, body: JSON.stringify(responses) };
    }

    const out = await dispatchOne(parsed, replySessionId || sessionIdHeader);
    if (out.newSessionId) replySessionId = out.newSessionId;
    const headers: Record<string, string> = {};
    if (replySessionId) headers["Mcp-Session-Id"] = replySessionId;

    if (!out.response) {
      return { status: 202, headers, body: "" };
    }

    headers["Content-Type"] = "application/json; charset=utf-8";
    return {
      status: 200,
      headers,
      body: JSON.stringify(out.response),
    };
  }

  function handleDelete(sessionIdHeader?: string): McpHttpReply {
    deleteSession(sessionIdHeader);
    return { status: 204, headers: {}, body: "" };
  }

  function getStatus() {
    pruneSessions();
    const permissions = options.getPermissions();
    const mode = getMode();
    const all = [...registries[mode].values()];
    const visible = all.filter((tool) => isToolAllowed(tool, permissions));
    const readOnly = visible.filter((tool) => !tool.writeGroup).length;
    const writable = visible.filter((tool) => Boolean(tool.writeGroup)).length;
    return {
      server: serverName,
      version: serverVersion,
      protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      endpoint: "/mcp",
      transport: "streamable-http",
      mode,
      activeSessions: sessions.size,
      tools: {
        registered: all.length,
        visible: visible.length,
        readOnly,
        writable,
      },
      permissions,
    };
  }

  return {
    registerTool,
    registerTools,
    handlePost,
    handleDelete,
    getStatus,
    clearSessions: () => sessions.clear(),
  };
}
