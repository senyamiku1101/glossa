/**
 * Phase 4 semantic search MCP tools (4 tools, gated by `mcp.semantic.enabled`,
 * with `semantic_index` additionally gated by `mcp.write.glossa`).
 */
import {
  McpToolError,
  jsonToolResult,
  type McpToolDef,
} from "../../utils/mcpProtocol";
import {
  optBool,
  optInt,
  optString,
  optStringArray,
  parseYearRange,
  reqString,
  resolveLibraryID,
} from "./helpers";
import { semanticStore, type SemanticStore } from "./semanticStore";

const SEMANTIC_READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MAX_INDEX_ITEMS_PER_CALL = 100;

function optFloat(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new McpToolError("INVALID_PARAMS", `"${key}" must be a number.`);
  }
  if (value < min || value > max) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `"${key}" must be between ${min} and ${max}.`,
    );
  }
  return value;
}

async function resolveScopeKeys(
  libraryID: number,
  collectionKey?: string,
  itemKeys?: string[],
): Promise<Set<string> | undefined> {
  if (!collectionKey && (!itemKeys || itemKeys.length === 0)) {
    return undefined;
  }
  const set = new Set<string>();
  if (itemKeys) {
    for (const k of itemKeys) set.add(k);
  }
  if (collectionKey) {
    const col = Zotero.Collections.getByLibraryAndKey(libraryID, collectionKey);
    if (!col) {
      throw new McpToolError(
        "NOT_FOUND",
        `Collection not found: ${collectionKey}`,
      );
    }
    const items = (col.getChildItems?.(false) as Zotero.Item[]) || [];
    for (const it of items) {
      if (it?.key) set.add(it.key);
    }
  }
  return set;
}

export function createSemanticTools(
  store: SemanticStore = semanticStore,
): McpToolDef[] {
  const semanticSearch: McpToolDef = {
    name: "semantic_search",
    description:
      "Search across the Zotero library by conceptual similarity using Glossa's configured Embedding model and local quantized vector index (prefers Glossa prepared Markdown chunks with hybrid keyword boost).",
    featureFlag: "semantic",
    annotations: SEMANTIC_READ,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Natural-language concept query.",
        },
        libraryID: { type: "integer", minimum: 1 },
        collectionKey: {
          type: "string",
          description: "Optional collection key to restrict search scope.",
        },
        itemKeys: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit list of item keys to restrict scope.",
        },
        yearRange: {
          type: "string",
          description: 'Year filter: "2024", "2020-2024", "2020-", or "-2022".',
        },
        topK: { type: "integer", minimum: 1, maximum: 50 },
        minScore: { type: "number", minimum: -1, maximum: 1 },
        hybridWeight: {
          type: "number",
          minimum: 0,
          maximum: 0.5,
          description: "Lexical overlap blending weight (default: 0.15).",
        },
        maxChunksPerItem: { type: "integer", minimum: 1, maximum: 5 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const query = reqString(args, "query");
      const collectionKey = optString(args, "collectionKey");
      const itemKeys = optStringArray(args, "itemKeys");
      const yearRange = parseYearRange(optString(args, "yearRange"));
      const topK = optInt(args, "topK", 10, 1, 50);
      const minScore = optFloat(args, "minScore", 0.2, -1, 1);
      const hybridWeight = optFloat(args, "hybridWeight", 0.15, 0, 0.5);
      const maxChunksPerItem = optInt(args, "maxChunksPerItem", 2, 1, 5);

      const allowedItemKeys = await resolveScopeKeys(
        libraryID,
        collectionKey,
        itemKeys,
      );

      const res = await store.search({
        query,
        libraryID,
        allowedItemKeys,
        yearStart: yearRange?.start,
        yearEnd: yearRange?.end,
        topK,
        minScore,
        hybridWeight,
        maxChunksPerItem,
      });

      return jsonToolResult(
        { query, results: res.hits },
        {
          libraryID,
          model: res.model,
          indexedItems: res.indexedItems,
          returned: res.hits.length,
        },
      );
    },
  };

  const semanticSimilar: McpToolDef = {
    name: "semantic_similar",
    description:
      "Find papers in the library that are semantically most similar to a given itemKey using cached document centroids.",
    featureFlag: "semantic",
    annotations: SEMANTIC_READ,
    inputSchema: {
      type: "object",
      properties: {
        itemKey: { type: "string", description: "Seed Zotero item key." },
        libraryID: { type: "integer", minimum: 1 },
        collectionKey: {
          type: "string",
          description: "Optional collection key to restrict candidate papers.",
        },
        topK: { type: "integer", minimum: 1, maximum: 50 },
        minScore: { type: "number", minimum: -1, maximum: 1 },
      },
      required: ["itemKey"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const itemKey = reqString(args, "itemKey");
      const collectionKey = optString(args, "collectionKey");
      const topK = optInt(args, "topK", 10, 1, 50);
      const minScore = optFloat(args, "minScore", 0.25, -1, 1);

      const allowedItemKeys = await resolveScopeKeys(libraryID, collectionKey);
      const res = await store.findSimilar({
        itemKey,
        libraryID,
        allowedItemKeys,
        topK,
        minScore,
      });

      if (!res.found) {
        throw new McpToolError(
          "NOT_FOUND",
          `Item "${itemKey}" is not present in the local semantic index yet.`,
          "Build or update the semantic index in Glossa → Settings → MCP or via semantic_index.",
        );
      }

      return jsonToolResult(
        { seedItemKey: itemKey, similar: res.hits },
        {
          libraryID,
          indexedItems: res.indexedItems,
          returned: res.hits.length,
        },
      );
    },
  };

  const semanticStatus: McpToolDef = {
    name: "semantic_status",
    description:
      "Inspect Glossa's local semantic index coverage, active reused Embedding model, source breakdown, and background indexing progress.",
    featureFlag: "semantic",
    annotations: SEMANTIC_READ,
    inputSchema: {
      type: "object",
      properties: {
        libraryID: { type: "integer", minimum: 1 },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const status = await store.getStatus(libraryID);
      return jsonToolResult(status);
    },
  };

  const semanticIndex: McpToolDef = {
    name: "semantic_index",
    description:
      'Build or update Glossa\'s local semantic vector index incrementally ("index", capped at 100 items per call), cancel an active run ("cancel"), or clear the current model bucket ("clear").',
    featureFlag: "semantic",
    writeGroup: "glossa",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["index", "clear", "cancel"] },
        libraryID: { type: "integer", minimum: 1 },
        itemKeys: {
          type: "array",
          items: { type: "string" },
          description: "Optional specific item keys to index.",
        },
        collectionKey: {
          type: "string",
          description: "Optional collection key whose items should be indexed.",
        },
        force: {
          type: "boolean",
          description: "Re-embed items even when unchanged (default: false).",
        },
        maxItems: {
          type: "integer",
          minimum: 1,
          maximum: MAX_INDEX_ITEMS_PER_CALL,
          description: `Max items to process in this call (default: 30, max: ${MAX_INDEX_ITEMS_PER_CALL}).`,
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async handler(args) {
      const action = reqString(args, "action");
      if (action === "cancel") {
        return jsonToolResult({
          action: "cancel",
          cancelled: store.cancel(),
        });
      }
      if (action === "clear") {
        await store.clear();
        return jsonToolResult({ action: "clear", cleared: true });
      }
      if (action !== "index") {
        throw new McpToolError(
          "INVALID_PARAMS",
          `Unknown semantic_index action: ${action}`,
        );
      }

      const libraryID = resolveLibraryID(args);
      const itemKeys = optStringArray(args, "itemKeys");
      const collectionKey = optString(args, "collectionKey");
      const force = optBool(args, "force", false);
      const maxItems = optInt(
        args,
        "maxItems",
        30,
        1,
        MAX_INDEX_ITEMS_PER_CALL,
      );

      let candidates: Zotero.Item[];
      if (itemKeys && itemKeys.length > 0) {
        candidates = [];
        for (const key of itemKeys) {
          const it = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
          if (it && !(it as any).deleted) candidates.push(it);
        }
      } else if (collectionKey) {
        const col = Zotero.Collections.getByLibraryAndKey(
          libraryID,
          collectionKey,
        );
        if (!col) {
          throw new McpToolError(
            "NOT_FOUND",
            `Collection not found: ${collectionKey}`,
          );
        }
        candidates = (col.getChildItems?.(false) as Zotero.Item[]) || [];
      } else {
        candidates = await Zotero.Items.getAll(libraryID, true, false);
      }

      const eligible = candidates.filter(
        (it) =>
          it &&
          !(it as any).deleted &&
          (it.isRegularItem?.() || (it.isPDFAttachment?.() && !it.parentKey)),
      );
      // When indexing a library/collection without explicit itemKeys and
      // without `force`, prioritize unindexed AND stale/changed items ahead of
      // up-to-date items so repeated batched calls advance across the whole
      // library and never miss changed tail entries.
      let ordered = eligible;
      let unindexedCandidates: number | undefined;
      let staleCandidates: number | undefined;
      let pendingWorkCount: number | undefined;
      if (!itemKeys?.length && !force) {
        if (typeof store.prioritizeCandidates === "function") {
          const plan = await store.prioritizeCandidates(eligible);
          ordered = plan.ordered;
          unindexedCandidates = plan.unindexedCount;
          staleCandidates = plan.staleCount;
          pendingWorkCount = plan.unindexedCount + plan.staleCount;
        } else {
          const indexedKeys = await store.getIndexedItemKeys(libraryID);
          const unindexed: Zotero.Item[] = [];
          const alreadyIndexed: Zotero.Item[] = [];
          for (const it of eligible) {
            if (indexedKeys.has(`${it.libraryID}/${it.key}`)) {
              alreadyIndexed.push(it);
            } else {
              unindexed.push(it);
            }
          }
          ordered = [...unindexed, ...alreadyIndexed];
          unindexedCandidates = unindexed.length;
          pendingWorkCount = unindexed.length;
        }
      }
      const batch = ordered.slice(0, maxItems);
      const summary = await store.indexItems({ items: batch, force });

      return jsonToolResult({
        action: "index",
        libraryID,
        ...summary,
        ...(unindexedCandidates !== undefined ? { unindexedCandidates } : {}),
        ...(staleCandidates !== undefined ? { staleCandidates } : {}),
        remainingCandidates:
          pendingWorkCount !== undefined
            ? Math.max(0, pendingWorkCount - batch.length)
            : Math.max(0, ordered.length - batch.length),
      });
    },
  };

  return [semanticSearch, semanticSimilar, semanticStatus, semanticIndex];
}
