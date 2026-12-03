/**
 * Pure configuration validation and client config-snippet generator for
 * Glossa's local MCP server. Zero Zotero runtime globals.
 */

export const DEFAULT_MCP_PORT = 23121;
export const MIN_MCP_PORT = 1024;
export const MAX_MCP_PORT = 65535;

export const MCP_CLIENTS = [
  "antigravity",
  "claude-desktop",
  "cursor",
  "gemini-cli",
  "cherry-studio",
  "generic",
] as const;

export type McpClientId = (typeof MCP_CLIENTS)[number];

export function normalizeMcpPort(value: unknown): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value.trim())
        : NaN;
  if (!Number.isInteger(num) || num < MIN_MCP_PORT || num > MAX_MCP_PORT) {
    return DEFAULT_MCP_PORT;
  }
  return num;
}

export function isValidMcpPort(value: unknown): boolean {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  return Number.isInteger(num) && num >= MIN_MCP_PORT && num <= MAX_MCP_PORT;
}

export function mcpEndpointUrl(port: number): string {
  return `http://127.0.0.1:${normalizeMcpPort(port)}/mcp`;
}

export function generateClientConfig(
  client: McpClientId,
  port: number,
): string {
  const url = mcpEndpointUrl(port);
  switch (client) {
    case "antigravity":
      return JSON.stringify(
        {
          mcpServers: {
            glossa: {
              serverUrl: url,
            },
          },
        },
        null,
        2,
      );
    case "claude-desktop":
      return JSON.stringify(
        {
          mcpServers: {
            glossa: {
              type: "http",
              url,
            },
          },
        },
        null,
        2,
      );
    case "cursor":
      return JSON.stringify(
        {
          mcpServers: {
            glossa: {
              url,
            },
          },
        },
        null,
        2,
      );
    case "gemini-cli":
      return JSON.stringify(
        {
          mcpServers: {
            glossa: {
              httpUrl: url,
            },
          },
        },
        null,
        2,
      );
    case "cherry-studio":
      return JSON.stringify(
        {
          mcpServers: {
            glossa: {
              type: "streamableHttp",
              url,
            },
          },
        },
        null,
        2,
      );
    case "generic":
    default:
      return JSON.stringify(
        {
          mcpServers: {
            glossa: {
              transport: "streamable-http",
              url,
            },
          },
        },
        null,
        2,
      );
  }
}
