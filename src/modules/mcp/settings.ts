/**
 * Runtime preference accessors and live observers for Glossa's local MCP
 * server. All write permissions default to false.
 */
import { config } from "../../../package.json";
import { normalizeMcpPort } from "../../utils/mcpConfig";
import type { McpPermissions } from "../../utils/mcpProtocol";
import { getPref } from "../../utils/prefs";

export type McpSettings = {
  enabled: boolean;
  port: number;
  permissions: McpPermissions;
};

const OBSERVED_KEYS = [
  "mcp.enabled",
  "mcp.port",
  "mcp.write.enabled",
  "mcp.write.notesAndTags",
  "mcp.write.collections",
  "mcp.write.itemsAndTrash",
  "mcp.write.glossa",
  "mcp.semantic.enabled",
] as const;

export function readMcpPermissions(): McpPermissions {
  return {
    writeEnabled: Boolean(getPref("mcp.write.enabled")),
    notesAndTags: Boolean(getPref("mcp.write.notesAndTags")),
    collections: Boolean(getPref("mcp.write.collections")),
    itemsAndTrash: Boolean(getPref("mcp.write.itemsAndTrash")),
    glossa: Boolean(getPref("mcp.write.glossa")),
    semanticEnabled: Boolean(getPref("mcp.semantic.enabled")),
  };
}

export function readMcpSettings(): McpSettings {
  return {
    enabled: Boolean(getPref("mcp.enabled")),
    port: normalizeMcpPort(getPref("mcp.port")),
    permissions: readMcpPermissions(),
  };
}

export function observeMcpSettings(
  onChange: (key: (typeof OBSERVED_KEYS)[number]) => void,
): () => void {
  const symbols: symbol[] = [];
  for (const key of OBSERVED_KEYS) {
    symbols.push(
      Zotero.Prefs.registerObserver(
        `${config.prefsPrefix}.${key}`,
        () => onChange(key),
        true,
      ),
    );
  }
  return () => {
    for (const sym of symbols) {
      try {
        Zotero.Prefs.unregisterObserver(sym);
      } catch {
        // Ignore shutdown races.
      }
    }
  };
}
