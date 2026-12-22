/**
 * Curated in-process read-only toolset and compact initial paper briefing for
 * Glossa's built-in sidebar Agent.
 *
 * Reuses Glossa's existing MCP tool handlers directly in-process (zero HTTP
 * overhead, zero code duplication) and automatically mounts local full-library
 * semantic search tools whenever a local vector index is available—independent
 * of whether the external MCP HTTP server is enabled.
 */
import {
  AGENT_DESTRUCTIVE_WRITE_TOOLS,
  AGENT_SAFE_WRITE_TOOLS,
  buildWriteApprovalPreview,
  filterDestructiveActionsFromSchema,
  isAgentDestructiveCall,
  isAgentWriteTool,
  sanitizeSchemaForAgent,
  type AgentWritePolicy,
  type ApprovalPreview,
  type ResolvedPreviewLabels,
} from "../../utils/agentApproval";
import {
  DEFAULT_MCP_PERMISSIONS,
  McpToolError,
  errorToolResult,
  type McpCallContext,
  type McpToolDef,
  type McpToolResult,
} from "../../utils/mcpProtocol";
import type { ToolDeclaration } from "../../utils/protocol";
import type {
  PinnedCollectionRef,
  PinnedLibraryRef,
  ResearchScope,
  ScopeItemRef,
  TurnContextAnchor,
} from "../../utils/workspaceScope";
import type { Target } from "../context";
import { findPreparedBody, readBodyForContext } from "../markdownPrep/store";
import { extractYear, formatCreators, safeField } from "../mcp/helpers";
import { semanticStore } from "../mcp/semanticStore";
import { createGlossaTools, extractMarkdownOutline } from "../mcp/toolsGlossa";
import { createReadTools } from "../mcp/toolsRead";
import { createSemanticTools } from "../mcp/toolsSemantic";
import { createWriteTools } from "../mcp/toolsWrite";
import { readAgentWritePolicy } from "../settings";

const AGENT_READ_TOOL_NAMES = new Set([
  "items_search",
  "item_get",
  "item_content",
  "fulltext_search",
  "collections_list",
  "collection_get",
  "annotations_query",
  "references_match",
  "citation_styles_list",
  "citation_format",
  "bibliography_export",
]);

const AGENT_GLOSSA_TOOL_NAMES = new Set([
  "body_search",
  "body_get",
  "body_blocks",
  "body_tasks",
  "sessions_query",
  "glossary_query",
  "board_list",
]);

const PAPER_DEFAULT_TOOLS = new Set(["body_search", "body_get", "body_blocks"]);

const LIBRARY_DEFAULT_TOOLS = new Set([
  "body_search",
  "body_get",
  "body_blocks",
  "body_tasks",
  "body_convert",
  "items_search",
  "item_get",
  "item_content",
  "fulltext_search",
  "collections_list",
  "collection_get",
  "annotations_query",
  "references_match",
  "citation_format",
  "bibliography_export",
  "sessions_query",
  "board_list",
  "semantic_search",
  "semantic_similar",
  "semantic_status",
  "semantic_index",
  "note_write",
  "tags_update",
  "item_update",
  "collection_create",
  "collection_update",
  "collection_items_update",
  "item_import_identifier",
  "item_create",
  "item_trash",
  "collection_delete",
  "board_write",
]);

const ZOTERO_LIBRARY_WRITE_TOOLS = new Set([
  "note_write",
  "tags_update",
  "item_update",
  "collection_create",
  "collection_update",
  "collection_items_update",
  "item_import_identifier",
  "item_create",
  "item_trash",
  "collection_delete",
  "body_convert",
]);

export type CohortItemBrief = {
  itemKey: string;
  libraryID: number;
  title: string;
  authors?: string;
  year?: number;
  doi?: string;
  hasPdf: boolean;
  glossaBodyReady: boolean;
};

export type CollectionBrief = {
  libraryID: number;
  collectionKey: string;
  name: string;
  itemCount: number;
  sampleItems: Array<{
    itemKey: string;
    title: string;
    year?: number;
  }>;
};

export type AgentBriefing = {
  scopeKind: ResearchScope["kind"] | "none";
  hasPaper: boolean;
  libraryID?: number;
  libraryName?: string;
  itemKey?: string;
  pdfKey?: string;
  title?: string;
  authors?: string;
  year?: number;
  doi?: string;
  abstractPreview?: string;
  glossaBodyReady: boolean;
  pageCount?: number;
  /** 1-based page the user currently has open in Zotero Reader, if applicable. */
  livePage?: number;
  /** Live active reader paper when researching a mixed/multi scope. */
  activeLiveItem?: ScopeItemRef & { page?: number };
  outline: Array<{ level: number; title: string; page?: number }>;
  /** Populated when researching multiple selected/pinned papers together. */
  cohortItems?: CohortItemBrief[];
  /** Legacy single-collection alias mirroring `collections[0]`. */
  collection?: CollectionBrief;
  /** All active/pinned Zotero collections in this turn's scope. */
  collections?: CollectionBrief[];
  /** All active/pinned Zotero libraries in this turn's scope. */
  libraries?: PinnedLibraryRef[];
  semantic: {
    embeddingConfigured: boolean;
    indexedItems: number;
    totalLibraryItems?: number;
    model?: string;
  };
};

export type AgentToolbox = {
  declarations: ToolDeclaration[];
  briefing: AgentBriefing;
  writePolicy: AgentWritePolicy;
  isWriteTool: (name: string) => boolean;
  previewWrite: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{
    preview: ApprovalPreview;
    normalizedArgs: Record<string, unknown>;
    blockedError?: { code: string; message: string };
  }>;
  execute: (
    name: string,
    args: Record<string, unknown>,
    options?: { approved?: boolean },
  ) => Promise<McpToolResult>;
};

let cachedBaseTools: Map<string, McpToolDef> | undefined;
let cachedWriteTools: Map<string, McpToolDef> | undefined;
let cachedSemanticTools: Map<string, McpToolDef> | undefined;

function getBaseTools(): Map<string, McpToolDef> {
  if (!cachedBaseTools) {
    const map = new Map<string, McpToolDef>();
    for (const tool of createReadTools()) {
      if (AGENT_READ_TOOL_NAMES.has(tool.name)) map.set(tool.name, tool);
    }
    for (const tool of createGlossaTools()) {
      if (AGENT_GLOSSA_TOOL_NAMES.has(tool.name)) map.set(tool.name, tool);
    }
    cachedBaseTools = map;
  }
  return cachedBaseTools;
}

function getWriteTools(): Map<string, McpToolDef> {
  if (!cachedWriteTools) {
    const map = new Map<string, McpToolDef>();
    for (const tool of createWriteTools({}, "agent")) {
      if (isAgentWriteTool(tool.name)) map.set(tool.name, tool);
    }
    for (const tool of createGlossaTools()) {
      if (
        tool.name === "body_convert" ||
        tool.name === "glossary_write" ||
        tool.name === "board_write"
      ) {
        map.set(tool.name, tool);
      }
    }
    for (const tool of createSemanticTools(semanticStore)) {
      if (tool.name === "semantic_index") {
        map.set(tool.name, tool);
      }
    }
    cachedWriteTools = map;
  }
  return cachedWriteTools;
}

function getSemanticTools(): Map<string, McpToolDef> {
  if (!cachedSemanticTools) {
    const map = new Map<string, McpToolDef>();
    for (const tool of createSemanticTools(semanticStore)) {
      if (
        tool.name === "semantic_search" ||
        tool.name === "semantic_similar" ||
        tool.name === "semantic_status"
      ) {
        map.set(tool.name, tool);
      }
    }
    cachedSemanticTools = map;
  }
  return cachedSemanticTools;
}

function resolveActivePdf(target: Target): Zotero.Item | undefined {
  if (target.attachment?.isPDFAttachment?.()) return target.attachment;
  const item = target.item;
  if (!item) return undefined;
  if (item.isPDFAttachment?.()) return item;
  if (!item.isRegularItem?.()) return undefined;
  const ids = item.getAttachments?.() || [];
  if (!ids.length) return undefined;
  const loaded = Zotero.Items.get(ids);
  if (!Array.isArray(loaded)) return undefined;
  return loaded.find(
    (att) => att && !(att as any).deleted && att.isPDFAttachment?.(),
  );
}

async function inspectItemPdfReadiness(item: Zotero.Item): Promise<{
  hasPdf: boolean;
  glossaBodyReady: boolean;
}> {
  const pdf = item.isPDFAttachment?.()
    ? item
    : item.isRegularItem?.()
      ? (
          (Zotero.Items.get(item.getAttachments?.() || []) as Zotero.Item[]) ||
          []
        ).find((att) => att && !(att as any).deleted && att.isPDFAttachment?.())
      : undefined;
  if (!pdf) return { hasPdf: false, glossaBodyReady: false };
  try {
    const prepared = await findPreparedBody(pdf);
    return {
      hasPdf: true,
      glossaBodyReady: Boolean(prepared && prepared.fresh !== false),
    };
  } catch {
    return { hasPdf: true, glossaBodyReady: false };
  }
}

/**
 * Assemble a compact initial briefing so the Agent knows its active workspace
 * scope (single paper, multi-paper cohort, collection, or full library),
 * heading outline, and local semantic index state before its very first call.
 */
export async function buildAgentBriefing(
  target: Target,
): Promise<AgentBriefing> {
  const scope = target.scope;
  const item = target.item;
  const pdf = resolveActivePdf(target);
  const libraryID =
    scope?.libraryID ??
    item?.libraryID ??
    pdf?.libraryID ??
    Zotero.Libraries.userLibraryID;
  const rawLib = Zotero.Libraries.get(libraryID);
  const libraryName = rawLib ? rawLib.name : undefined;

  let semantic: AgentBriefing["semantic"] = {
    embeddingConfigured: false,
    indexedItems: 0,
  };
  try {
    const st = await semanticStore.getStatus(libraryID);
    semantic = {
      embeddingConfigured: st.embeddingConfigured,
      indexedItems: st.indexedItems,
      ...(st.totalLibraryItems !== undefined
        ? { totalLibraryItems: st.totalLibraryItems }
        : {}),
      ...(st.embeddingModel ? { model: st.embeddingModel } : {}),
    };
  } catch {
    // Ignore semantic store inspection errors.
  }

  const buildCollectionBrief = (
    ref: PinnedCollectionRef,
    maxSamples = 10,
  ): CollectionBrief => {
    const col = Zotero.Collections.getByLibraryAndKey(
      ref.libraryID,
      ref.collectionKey,
    );
    const childItems = col
      ? ((col.getChildItems?.(false) as Zotero.Item[]) || []).filter(
          (it) => it && !(it as any).deleted && it.isRegularItem?.(),
        )
      : [];
    return {
      libraryID: ref.libraryID,
      collectionKey: ref.collectionKey,
      name: col ? col.name : ref.name,
      itemCount: col ? childItems.length : ref.itemCount || 0,
      sampleItems: childItems.slice(0, maxSamples).map((it) => ({
        itemKey: it.key,
        title: safeField(it, "title") || it.key,
        ...(extractYear(safeField(it, "date")) !== undefined
          ? { year: extractYear(safeField(it, "date")) }
          : {}),
      })),
    };
  };

  // Multi-paper / mixed cohort scope
  if (scope?.kind === "selection") {
    const cohortItems: CohortItemBrief[] = [];
    for (const ref of scope.items.slice(0, 30)) {
      const zItem =
        Zotero.Items.getByLibraryAndKey(ref.libraryID, ref.itemKey) ||
        (await Zotero.Items.getByLibraryAndKeyAsync(
          ref.libraryID,
          ref.itemKey,
        ).catch(() => false));
      if (!zItem || (zItem as any).deleted) {
        cohortItems.push({
          itemKey: ref.itemKey,
          libraryID: ref.libraryID,
          title: ref.title,
          ...(ref.authors ? { authors: ref.authors } : {}),
          ...(ref.year !== undefined ? { year: ref.year } : {}),
          hasPdf: false,
          glossaBodyReady: false,
        });
        continue;
      }
      const authorsList = formatCreators(zItem);
      const readiness = await inspectItemPdfReadiness(zItem);
      const yr = extractYear(safeField(zItem, "date"));
      cohortItems.push({
        itemKey: zItem.key,
        libraryID: zItem.libraryID,
        title: safeField(zItem, "title") || ref.title,
        ...(authorsList.length
          ? { authors: authorsList.slice(0, 4).join("; ") }
          : {}),
        ...(yr !== undefined ? { year: yr } : {}),
        ...(safeField(zItem, "DOI") ? { doi: safeField(zItem, "DOI") } : {}),
        ...readiness,
      });
    }
    const rawCols = scope.collections?.length
      ? scope.collections
      : scope.collection
        ? [scope.collection]
        : [];
    const collectionsBrief = rawCols.map((c) => buildCollectionBrief(c, 8));
    const librariesBrief = scope.libraries?.length
      ? scope.libraries.map((l) => {
          const libObj = Zotero.Libraries.get(l.libraryID);
          return {
            libraryID: l.libraryID,
            name: (libObj ? libObj.name : "") || l.name,
          };
        })
      : undefined;
    return {
      scopeKind: "selection",
      hasPaper: false,
      libraryID,
      ...(libraryName ? { libraryName } : {}),
      glossaBodyReady: false,
      ...(target.livePage && target.livePage >= 1
        ? { livePage: target.livePage }
        : {}),
      ...(target.turnContext?.activeItem
        ? { activeLiveItem: target.turnContext.activeItem }
        : {}),
      outline: [],
      cohortItems,
      ...(collectionsBrief.length
        ? { collection: collectionsBrief[0], collections: collectionsBrief }
        : {}),
      ...(librariesBrief ? { libraries: librariesBrief } : {}),
      semantic,
    };
  }

  // Single collection scope
  if (scope?.kind === "collection") {
    const colBrief = buildCollectionBrief(
      {
        libraryID: scope.libraryID,
        collectionKey: scope.collectionKey,
        name: scope.name,
        ...(scope.itemCount !== undefined
          ? { itemCount: scope.itemCount }
          : {}),
      },
      15,
    );
    return {
      scopeKind: "collection",
      hasPaper: false,
      libraryID,
      ...(libraryName ? { libraryName } : {}),
      glossaBodyReady: false,
      outline: [],
      collection: colBrief,
      collections: [colBrief],
      semantic,
    };
  }

  // Multiple collections (optionally combined with pinned libraries)
  if (scope?.kind === "collections") {
    const collectionsBrief = scope.collections.map((c) =>
      buildCollectionBrief(c, 10),
    );
    const librariesBrief = scope.libraries?.length
      ? scope.libraries.map((l) => {
          const libObj = Zotero.Libraries.get(l.libraryID);
          return {
            libraryID: l.libraryID,
            name: (libObj ? libObj.name : "") || l.name,
          };
        })
      : undefined;
    return {
      scopeKind: "collections",
      hasPaper: false,
      libraryID,
      ...(libraryName ? { libraryName } : {}),
      glossaBodyReady: false,
      outline: [],
      ...(collectionsBrief.length
        ? { collection: collectionsBrief[0], collections: collectionsBrief }
        : {}),
      ...(librariesBrief ? { libraries: librariesBrief } : {}),
      semantic,
    };
  }

  // Multiple libraries scope
  if (scope?.kind === "libraries") {
    const librariesBrief = scope.libraries.map((l) => {
      const libObj = Zotero.Libraries.get(l.libraryID);
      return {
        libraryID: l.libraryID,
        name: (libObj ? libObj.name : "") || l.name,
      };
    });
    return {
      scopeKind: "libraries",
      hasPaper: false,
      libraryID,
      ...(libraryName ? { libraryName } : {}),
      glossaBodyReady: false,
      outline: [],
      libraries: librariesBrief,
      semantic,
    };
  }

  // Full single library scope
  if (scope?.kind === "library") {
    return {
      scopeKind: "library",
      hasPaper: false,
      libraryID,
      ...(libraryName ? { libraryName } : {}),
      glossaBodyReady: false,
      outline: [],
      libraries: [{ libraryID, name: libraryName || scope.name }],
      semantic,
    };
  }

  // Single paper scope
  let glossaBodyReady = false;
  let pageCount: number | undefined;
  let outline: Array<{ level: number; title: string; page?: number }> = [];

  if (pdf) {
    try {
      const prepared = await readBodyForContext(pdf);
      if (prepared && prepared.fresh !== false && prepared.markdown.trim()) {
        glossaBodyReady = true;
        pageCount = prepared.meta.pageCount || undefined;
        outline = extractMarkdownOutline(prepared.markdown).slice(0, 40);
      }
    } catch {
      // Briefing lookup must never block asking a question.
    }
  }

  if (!item && !pdf) {
    return {
      scopeKind: "none",
      hasPaper: false,
      libraryID,
      ...(libraryName ? { libraryName } : {}),
      glossaBodyReady: false,
      outline: [],
      semantic,
    };
  }

  const primary = item || pdf!;
  const authorsList = formatCreators(primary);
  const abstract = safeField(primary, "abstractNote")
    .replace(/\s+/g, " ")
    .trim();

  return {
    scopeKind: "item",
    hasPaper: true,
    libraryID: primary.libraryID,
    ...(libraryName ? { libraryName } : {}),
    itemKey: primary.key,
    ...(pdf ? { pdfKey: pdf.key } : {}),
    title: safeField(primary, "title") || target.label,
    ...(authorsList.length
      ? { authors: authorsList.slice(0, 8).join("; ") }
      : {}),
    ...(extractYear(safeField(primary, "date")) !== undefined
      ? { year: extractYear(safeField(primary, "date")) }
      : {}),
    ...(safeField(primary, "DOI") ? { doi: safeField(primary, "DOI") } : {}),
    ...(abstract
      ? {
          abstractPreview:
            abstract.length > 600 ? `${abstract.slice(0, 600)}…` : abstract,
        }
      : {}),
    glossaBodyReady,
    ...(pageCount ? { pageCount } : {}),
    ...(target.livePage && target.livePage >= 1
      ? { livePage: target.livePage }
      : {}),
    outline,
    semantic,
  };
}

function normalizeAgentToolArgs(
  name: string,
  rawArgs: Record<string, unknown>,
  briefing: AgentBriefing,
): Record<string, unknown> {
  const args: Record<string, unknown> = { ...rawArgs };
  if (
    PAPER_DEFAULT_TOOLS.has(name) &&
    !args.itemKey &&
    !args.attachmentKey &&
    briefing.itemKey
  ) {
    args.itemKey = briefing.itemKey;
  }
  if (
    (name === "semantic_similar" ||
      name === "item_update" ||
      (name === "board_write" && args.action === "add")) &&
    !args.itemKey &&
    briefing.itemKey
  ) {
    args.itemKey = briefing.itemKey;
  }
  if (
    name === "body_convert" &&
    (!Array.isArray(args.itemKeys) || args.itemKeys.length === 0) &&
    !args.collectionKey &&
    (!Array.isArray(args.taskKeys) || args.taskKeys.length === 0)
  ) {
    if (briefing.itemKey) {
      args.itemKeys = [briefing.itemKey];
    } else if (briefing.cohortItems?.length) {
      args.itemKeys = briefing.cohortItems.map((it) => it.itemKey);
    } else if (
      briefing.collection?.collectionKey &&
      args.action === "enqueue"
    ) {
      args.collectionKey = briefing.collection.collectionKey;
    }
  }
  if (
    (name === "citation_format" || name === "bibliography_export") &&
    (!Array.isArray(args.itemKeys) || args.itemKeys.length === 0)
  ) {
    if (briefing.itemKey) {
      args.itemKeys = [briefing.itemKey];
    } else if (briefing.cohortItems?.length) {
      args.itemKeys = briefing.cohortItems.map((it) => it.itemKey);
    }
  }
  if (
    LIBRARY_DEFAULT_TOOLS.has(name) &&
    args.libraryID === undefined &&
    briefing.libraryID !== undefined
  ) {
    args.libraryID = briefing.libraryID;
  }
  return args;
}

function collectStringValues(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
    .map((v) => v.trim());
}

function normalizeDoiForLookup(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, "");
}

async function resolveLivePreviewLabels(
  tool: string,
  args: Record<string, unknown>,
  defaultLibraryID: number,
): Promise<ResolvedPreviewLabels> {
  const libID =
    typeof args.libraryID === "number" && Number.isInteger(args.libraryID)
      ? args.libraryID
      : defaultLibraryID;
  const itemsByKey: NonNullable<ResolvedPreviewLabels["itemsByKey"]> = {};
  const collectionsByKey: NonNullable<
    ResolvedPreviewLabels["collectionsByKey"]
  > = {};
  const duplicateIdentifiers: NonNullable<
    ResolvedPreviewLabels["duplicateIdentifiers"]
  > = {};

  const itemKeysToLoad = new Set<string>();
  for (const field of ["itemKey", "parentKey"]) {
    const val = args[field];
    if (typeof val === "string" && val.trim()) {
      const clean = val.includes("/")
        ? val.split("/").slice(1).join("/").trim()
        : val.trim();
      if (clean) itemKeysToLoad.add(clean);
    }
  }
  for (const key of collectStringValues(args.itemKeys)) {
    itemKeysToLoad.add(key);
  }

  const updateFields =
    tool === "item_update" &&
    args.fields &&
    typeof args.fields === "object" &&
    !Array.isArray(args.fields)
      ? Object.keys(args.fields as Record<string, unknown>)
      : [];

  for (const key of [...itemKeysToLoad].slice(0, 12)) {
    try {
      const zItem =
        Zotero.Items.getByLibraryAndKey(libID, key) ||
        (await Zotero.Items.getByLibraryAndKeyAsync(libID, key).catch(
          () => false,
        ));
      if (zItem && typeof zItem === "object" && !(zItem as any).deleted) {
        const fieldsMap: Record<string, string> = {};
        for (const f of updateFields) {
          fieldsMap[f] = safeField(zItem, f);
        }
        itemsByKey[key] = {
          title: safeField(zItem, "title") || zItem.getDisplayTitle() || key,
          ...(updateFields.length ? { fields: fieldsMap } : {}),
        };
      }
    } catch {
      // Ignore individual item lookup failures during preview enrichment.
    }
  }

  const colKeysToLoad = new Set<string>();
  for (const field of ["collectionKey", "parentKey"]) {
    if (
      field === "parentKey" &&
      tool !== "collection_create" &&
      tool !== "collection_update"
    ) {
      continue;
    }
    const val = args[field];
    if (typeof val === "string" && val.trim()) colKeysToLoad.add(val.trim());
  }
  for (const key of collectStringValues(args.collectionKeys)) {
    colKeysToLoad.add(key);
  }
  for (const key of colKeysToLoad) {
    try {
      const col = Zotero.Collections.getByLibraryAndKey(libID, key);
      if (col && typeof col === "object" && col.name) {
        collectionsByKey[key] = col.name;
      }
    } catch {
      // Ignore collection lookup failures.
    }
  }

  // Lightweight duplicate pre-check for DOI/ISBN imports so the approval card
  // clearly warns which identifiers are already present in the library.
  if (tool === "item_import_identifier") {
    const ids = collectStringValues(args.identifiers);
    if (ids.length > 0 && typeof Zotero.Items.getAll === "function") {
      try {
        const all = await Zotero.Items.getAll(libID, true, false);
        const doiToTitle = new Map<string, string>();
        const isbnToTitle = new Map<string, string>();
        for (const item of all) {
          if (!item || (item as any).deleted || !item.isRegularItem?.())
            continue;
          const title = safeField(item, "title") || item.key;
          const doi = normalizeDoiForLookup(safeField(item, "DOI"));
          if (doi) doiToTitle.set(doi, title);
          const isbn = safeField(item, "ISBN")
            .replace(/[-\s]/g, "")
            .toLowerCase();
          if (isbn) isbnToTitle.set(isbn, title);
        }
        for (const raw of ids) {
          const normDoi = normalizeDoiForLookup(raw);
          const normIsbn = raw.replace(/[-\s]/g, "").toLowerCase();
          const hit = doiToTitle.get(normDoi) || isbnToTitle.get(normIsbn);
          if (hit) duplicateIdentifiers[raw] = hit;
        }
      } catch {
        // Pre-check is best-effort; handler still deduplicates authoritatively.
      }
    }
  }

  return { itemsByKey, collectionsByKey, duplicateIdentifiers };
}

/**
 * Create the in-process Agent toolbox bound to the active `Target`.
 * Defaults omitted `itemKey` / `libraryID` to the active paper automatically,
 * and mounts controlled write tools when permitted by `AgentWritePolicy`.
 */
export async function createAgentToolbox(
  target: Target,
  options?: { writePolicy?: AgentWritePolicy },
): Promise<AgentToolbox> {
  const briefing = await buildAgentBriefing(target);
  const writePolicy = options?.writePolicy ?? readAgentWritePolicy();
  const activeMap = new Map<string, McpToolDef>(getBaseTools());

  const semTools = getSemanticTools();
  const semStatus = semTools.get("semantic_status");
  if (semStatus) activeMap.set(semStatus.name, semStatus);
  if (briefing.semantic.indexedItems > 0) {
    const similar = semTools.get("semantic_similar");
    if (similar) activeMap.set(similar.name, similar);
    if (briefing.semantic.embeddingConfigured) {
      const search = semTools.get("semantic_search");
      if (search) activeMap.set(search.name, search);
    }
  }

  if (writePolicy.enabled) {
    const writes = getWriteTools();
    for (const [name, tool] of writes) {
      if (AGENT_SAFE_WRITE_TOOLS.has(name)) {
        activeMap.set(name, tool);
      } else if (
        writePolicy.allowDestructive &&
        AGENT_DESTRUCTIVE_WRITE_TOOLS.has(name)
      ) {
        activeMap.set(name, tool);
      }
    }
  }

  const declarations: ToolDeclaration[] = [...activeMap.values()].map(
    (tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: filterDestructiveActionsFromSchema(
        tool.name,
        sanitizeSchemaForAgent(tool.inputSchema),
        writePolicy.allowDestructive,
      ),
    }),
  );

  const callCtx: McpCallContext = {
    permissions: {
      ...DEFAULT_MCP_PERMISSIONS,
      semanticEnabled: briefing.semantic.indexedItems > 0,
      writeEnabled: writePolicy.enabled,
      notes: writePolicy.enabled,
      imports: writePolicy.enabled,
      notesAndTags: writePolicy.enabled,
      collections: writePolicy.enabled,
      itemsAndTrash: writePolicy.enabled,
      glossa: writePolicy.enabled,
    },
  };

  const isWriteTool = (name: string) => isAgentWriteTool(name);

  const previewWrite = async (
    name: string,
    rawArgs: Record<string, unknown>,
  ): Promise<{
    preview: ApprovalPreview;
    normalizedArgs: Record<string, unknown>;
    blockedError?: { code: string; message: string };
  }> => {
    const normalizedArgs = normalizeAgentToolArgs(name, rawArgs, briefing);
    const defaultLibID = briefing.libraryID ?? Zotero.Libraries.userLibraryID;
    const libID =
      typeof normalizedArgs.libraryID === "number" &&
      Number.isInteger(normalizedArgs.libraryID)
        ? normalizedArgs.libraryID
        : defaultLibID;

    let blockedError: { code: string; message: string } | undefined;
    if (!activeMap.has(name)) {
      blockedError = {
        code: "NOT_FOUND",
        message: writePolicy.enabled
          ? `Tool "${name}" is not enabled in current Glossa Agent settings.`
          : `Tool "${name}" is not available while Glossa Agent write access is disabled.`,
      };
    } else if (
      !writePolicy.allowDestructive &&
      isAgentDestructiveCall(name, normalizedArgs)
    ) {
      blockedError = {
        code: "PERMISSION_DENIED",
        message: `Destructive action on "${name}" is disabled in current Glossa Agent settings.`,
      };
    } else if (
      ZOTERO_LIBRARY_WRITE_TOOLS.has(name) &&
      !(name === "body_convert" && normalizedArgs.action === "cancel")
    ) {
      const lib = Zotero.Libraries.get(libID);
      if (lib && lib.editable === false) {
        blockedError = {
          code: "READ_ONLY",
          message: `Library "${lib.name || libID}" is read-only and cannot be modified.`,
        };
      }
    }

    const labels = blockedError
      ? undefined
      : await resolveLivePreviewLabels(name, normalizedArgs, defaultLibID);
    const preview = buildWriteApprovalPreview(name, normalizedArgs, labels);
    return {
      preview,
      normalizedArgs,
      ...(blockedError ? { blockedError } : {}),
    };
  };

  const execute = async (
    name: string,
    rawArgs: Record<string, unknown>,
    execOptions?: { approved?: boolean },
  ): Promise<McpToolResult> => {
    const tool = activeMap.get(name);
    if (!tool) {
      return errorToolResult(
        "NOT_FOUND",
        writePolicy.enabled
          ? `Tool "${name}" is not enabled in current Glossa Agent settings.`
          : `Tool "${name}" is not available while Glossa Agent write access is disabled.`,
      );
    }
    if (isAgentWriteTool(name) && execOptions?.approved !== true) {
      return errorToolResult(
        "APPROVAL_REQUIRED",
        `Write tool "${name}" requires explicit user approval before execution.`,
      );
    }
    const args = normalizeAgentToolArgs(name, rawArgs, briefing);
    if (!writePolicy.allowDestructive && isAgentDestructiveCall(name, args)) {
      return errorToolResult(
        "PERMISSION_DENIED",
        `Destructive action on "${name}" is disabled in current Glossa Agent settings.`,
      );
    }

    try {
      return await tool.handler(args, callCtx);
    } catch (error) {
      if (error instanceof McpToolError) {
        return errorToolResult(error.code, error.message, error.hint);
      }
      return errorToolResult(
        "INTERNAL_ERROR",
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  return {
    declarations,
    briefing,
    writePolicy,
    isWriteTool,
    previewWrite,
    execute,
  };
}

/**
 * Construct the session-stable static Agent system prompt (persona, workflow
 * strategies, controlled write rules, clickable citation format, and
 * cross-paper multi-turn grounding rules). Keeping dynamic active-view
 * briefings out of the system prompt avoids mutating past truth across tab
 * switches and maximizes provider prompt-cache hit rates.
 */
export function buildAgentStaticSystemPrompt(
  baseSystemPrompt: string,
  writePolicy?: AgentWritePolicy,
): string {
  const lines: string[] = [];
  if (baseSystemPrompt.trim()) {
    lines.push(baseSystemPrompt.trim());
  }

  const writesEnabled = Boolean(writePolicy?.enabled);
  lines.push(
    "",
    "## Glossa Research Agent Mode",
    writesEnabled
      ? "You are an embedded academic research agent running inside the user's Zotero client with direct read tools and approval-gated write tools for active papers, collections, multiple Zotero libraries, PDF annotations, and Glossa's personal knowledge base."
      : "You are an embedded academic research agent running inside the user's Zotero client with direct read-only tools for active papers, collections, multiple Zotero libraries, PDF annotations, and Glossa's personal knowledge base.",
    "Always reply in the same language as the user's question.",
    "",
    "### Persistent Cross-Paper Session Grounding (Critical)",
    "- This conversation runs in a persistent app-wide Zotero workspace. The user frequently switches PDF tabs, selected items, collections, or libraries between turns.",
    "- Every user turn carries an immutable context header (`[Turn N context · ...]` on earlier turns and `<turn_context>...</turn_context>` on the current turn) stating the EXACT paper(s)/scope visible during THAT turn.",
    "- Earlier assistant answers responded to THAT earlier turn's context. **NEVER treat an earlier answer about a different paper as a mistake or apologize/correct it** just because the user has now switched to another paper.",
    '- When the user refers to "this paper", "this page", "this figure", or "这篇文献 / 这一页" without naming another paper, always resolve it to the **current turn\'s** `<turn_context>`.',
    "- When the user explicitly asks to check references or find similar papers across the library, use library search tools as needed; however, papers you inspect during search stay scoped to that turn only and are never auto-added to future turns' workspace scope. Earlier papers discussed within the conversation history remain identifiable via their `[Turn N context · ...]` headers if the user asks to compare or revisit them.",
    "",
    "### Evidence & Tool Strategy",
    "1. **Verify before claiming**: Never guess paper details, formulas, reference lists, or library contents from memory. Always use tools to verify.",
    '2. **Deep concept synthesis inside a paper**: First call `body_search` (supports multiple terms/aliases or regex) to locate every mention with page numbers and section headings. Then call `body_get(pageStart, pageEnd)` on the most important pages, and call `body_blocks(types=["figure","table"], includeImages=true)` if visual figures or tables clarify the discussion.',
    "3. **Reference extraction & library matching**: Locate the References pages from the outline in `<turn_context>` (or call `body_get(tail=true)` if no heading is listed), read all reference pages via `body_get`, extract structured reference entries (`refId`, `title`, `authors`, `year`, `doi`), and call `references_match` ONCE in a batch (up to 120 references per call; split only if >120). Do NOT call `items_search` one by one for each reference. Present a clear summary separating **In Library (matched)**, **Uncertain candidates**, and **Not in Library**.",
    "4. **Finding similar papers in the library**: When the local semantic index is available, combine `semantic_similar` and `semantic_search` with core problem/method queries, then inspect top candidates with `item_get` or `body_get` as needed. When no semantic index is built yet, run multi-angle `items_search` and `fulltext_search` queries across key concepts/terms and briefly mention that building the local semantic index in Settings improves conceptual recall.",
    "5. **Multi-collection & cross-library research**: When `<turn_context>` lists multiple collections or multiple libraries, explicitly pass each target's `libraryID` (and `collectionKey` where applicable) in parallel tool calls rather than searching only one library.",
    "6. **Be thorough yet concise**: Avoid redundant identical tool calls. Synthesize findings cleanly with structured headings or tables.",
  );

  if (writesEnabled) {
    lines.push(
      "",
      "### Controlled Write Operations (Inline Approval Gated)",
      "- Write tools (`note_write`, `tags_update`, `item_update`, `collection_create`, `collection_update`, `collection_items_update`, `item_import_identifier`, `item_create`, `body_convert`, `glossary_write`, `board_write`, `semantic_index`" +
        (writePolicy?.allowDestructive
          ? ", plus destructive `item_trash` and `collection_delete`"
          : "") +
        ") are automatically intercepted by Glossa and shown to the user as an interactive approval preview card BEFORE executing.",
      "- When the user asks to convert PDF(s) to Markdown (e.g. '进行markdown转换' / 'parse this PDF'), call `body_convert` (`action: \"enqueue\"`) directly. Note that OCR conversion runs **asynchronously in the background** (typically 10–60 s, visible in Zotero's background tasks bar): once `enqueue` succeeds, immediately report the queued task(s) to the user and stop—do NOT poll `body_tasks` in a loop waiting for completion unless the user explicitly asks to check progress later.",
      "- When the user explicitly asks to write a note, add tags, organize collections, import DOIs/arXiv IDs, update semantic index, or update glossary/board entries: inspect/verify any needed targets first (e.g. `collections_list`, `references_match`, `item_get`), then call the write tool(s) directly — do NOT ask for plain-text yes/no confirmation in a separate turn before calling the write tool.",
      "- When multiple independent write actions belong to the same request (e.g. creating a note and tagging the papers), emit them in the same turn so the user can review and approve them together in one card.",
      "- Never call write tools unsolicited when the user only asked a read/research question.",
      "- If a write tool returns `USER_REJECTED`, respect the user's decision immediately—do NOT retry that write call; summarize what was executed vs skipped.",
      "- After `item_import_identifier` or `item_create` succeeds, include clickable `[Title](glossa://item/<libraryID>/<itemKey>)` links for the newly added items.",
    );
  }

  lines.push(
    "",
    "### Clickable Zotero Citation Links (Important)",
    "Whenever you cite a specific page of ANY paper (including the currently active paper!) or reference a Zotero library item, ALWAYS include `libraryID` and `itemKey` so clicks jump to the exact right paper even after the user switches tabs:",
    "- Page citation: `[p.7](glossa://item/<libraryID>/<itemKey>?page=7)` (ALWAYS include `<libraryID>/<itemKey>?page=N`; NEVER emit bare `glossa://page/7` without an item key!).",
    "- Paper citation: `[Author (Year) Short Title](glossa://item/<libraryID>/<itemKey>)` (optionally with `?page=N`).",
    "- Never invent or guess a `libraryID`, `itemKey`, or page number—always copy exact IDs from `<turn_context>` or tool outputs.",
  );

  return lines.join("\n");
}

/**
 * Construct the per-turn dynamic `<turn_context>` envelope attached to the
 * current user turn. Strictly WYSIWYG: includes ONLY the user's explicit
 * current active view and pinned scopes (plus an explicit tab-switch notice
 * when the active paper changed since the previous turn), never silently
 * re-injecting papers from prior Agent searches.
 */
export function buildAgentTurnContextBlock(
  briefing: AgentBriefing,
  options?: {
    previousTurnContext?: TurnContextAnchor;
    exchangeNumber?: number;
  },
): string {
  const lines: string[] = [
    options?.exchangeNumber
      ? `<turn_context turn="${options.exchangeNumber}">`
      : "<turn_context>",
  ];

  // Explicit tab-switch notice so the model never confuses a paper switch with
  // a factual contradiction from an earlier turn.
  const prevActive = options?.previousTurnContext?.activeItem;
  const curActive =
    briefing.hasPaper && briefing.itemKey && briefing.libraryID
      ? {
          libraryID: briefing.libraryID,
          itemKey: briefing.itemKey,
          title: briefing.title || briefing.itemKey,
        }
      : briefing.activeLiveItem;
  if (
    prevActive &&
    curActive &&
    (prevActive.libraryID !== curActive.libraryID ||
      prevActive.itemKey !== curActive.itemKey)
  ) {
    lines.push(
      `- **Active Paper Switched Since Previous Turn**: Previous turn viewed "${prevActive.title}" (${prevActive.libraryID}/${prevActive.itemKey}); the user is now viewing "${curActive.title}" (${curActive.libraryID}/${curActive.itemKey}). Earlier answers about the previous paper were valid for that turn—answer the new question for the current paper.`,
    );
  }

  const appendCollections = (cols: readonly CollectionBrief[]) => {
    lines.push(
      `- **Scoped Collections (${cols.length})**: pass each collection's \`libraryID\` and \`collectionKey\` when querying.`,
    );
    for (const c of cols) {
      lines.push(
        `  - **${c.name}** (libraryID=${c.libraryID}, collectionKey=${c.collectionKey}, ${c.itemCount} items)`,
      );
      if (c.sampleItems.length > 0) {
        const samples = c.sampleItems
          .slice(0, 8)
          .map(
            (s) =>
              `${s.title}${s.year ? ` (${s.year})` : ""} [${c.libraryID}/${s.itemKey}]`,
          )
          .join("; ");
        lines.push(`    - Sample items: ${samples}`);
      }
    }
  };
  const appendLibraries = (libs: readonly PinnedLibraryRef[]) => {
    lines.push(
      `- **Scoped Libraries (${libs.length})**: ${libs.map((l) => `**${l.name}** (libraryID=${l.libraryID})`).join("; ")}.`,
    );
    if (libs.length > 1) {
      lines.push(
        "  - Cross-library research active: query each `libraryID` explicitly in parallel (`items_search`, `fulltext_search`, `collections_list`, `semantic_search`, or `references_match(allLibraries=true)`).",
      );
    }
  };

  if (briefing.scopeKind === "selection" && briefing.cohortItems) {
    lines.push(
      `- **Current Turn Scope**: Multi-paper cohort (${briefing.cohortItems.length} papers; default libraryID=${briefing.libraryID}${briefing.libraryName ? ` · ${briefing.libraryName}` : ""})`,
      "- Call `item_get`, `body_search`, `body_get`, `body_blocks`, and `annotations_query` across these papers (passing explicit `libraryID` and `itemKey`). Always cite via `[p.N](glossa://item/<libraryID>/<itemKey>?page=N)`.",
    );
    briefing.cohortItems.forEach((entry, idx) => {
      const isLiveNow =
        briefing.activeLiveItem &&
        briefing.activeLiveItem.libraryID === entry.libraryID &&
        briefing.activeLiveItem.itemKey === entry.itemKey;
      const meta = [
        entry.authors,
        entry.year ? String(entry.year) : undefined,
        `libraryID=${entry.libraryID}`,
        `itemKey=${entry.itemKey}`,
        entry.glossaBodyReady
          ? "Markdown ready"
          : entry.hasPdf
            ? "PDF only"
            : "No PDF",
        isLiveNow
          ? `currently open in Reader${briefing.activeLiveItem?.page ? ` p.${briefing.activeLiveItem.page}` : ""}`
          : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
      lines.push(`  ${idx + 1}. **${entry.title}** (${meta})`);
    });
    if (briefing.collections?.length) {
      appendCollections(briefing.collections);
    } else if (briefing.collection) {
      appendCollections([briefing.collection]);
    }
    if (briefing.libraries?.length) {
      appendLibraries(briefing.libraries);
    }
  } else if (
    (briefing.scopeKind === "collection" ||
      briefing.scopeKind === "collections") &&
    (briefing.collections?.length || briefing.collection)
  ) {
    const cols = briefing.collections?.length
      ? briefing.collections
      : [briefing.collection!];
    lines.push(
      `- **Current Turn Scope**: ${cols.length === 1 ? "Zotero Collection" : `Multiple Zotero Collections (${cols.length})`}`,
    );
    appendCollections(cols);
    if (briefing.libraries?.length) {
      appendLibraries(briefing.libraries);
    }
  } else if (briefing.scopeKind === "libraries" && briefing.libraries?.length) {
    lines.push(
      `- **Current Turn Scope**: Multiple Zotero Libraries (${briefing.libraries.length} libraries)`,
    );
    appendLibraries(briefing.libraries);
  } else if (briefing.scopeKind === "library") {
    lines.push(
      `- **Current Turn Scope**: Full Zotero Library (${briefing.libraryName || "Library"}, libraryID=${briefing.libraryID})`,
      "- Use `semantic_search` (when indexed), `items_search`, `fulltext_search`, `collections_list`, and `annotations_query` to discover, group, and synthesize papers across the library.",
    );
  } else if (briefing.hasPaper) {
    lines.push(`- **Active Paper**: ${briefing.title || "(Untitled)"}`);
    lines.push(
      `- **IDs**: libraryID=${briefing.libraryID}, itemKey=${briefing.itemKey}${briefing.pdfKey ? `, pdfKey=${briefing.pdfKey}` : ""} (cite pages as \`[p.N](glossa://item/${briefing.libraryID}/${briefing.itemKey}?page=N)\`)`,
    );
    if (briefing.authors) lines.push(`- **Authors**: ${briefing.authors}`);
    if (briefing.year) lines.push(`- **Year**: ${briefing.year}`);
    if (briefing.doi) lines.push(`- **DOI**: ${briefing.doi}`);
    lines.push(
      `- **Full Text**: ${briefing.glossaBodyReady ? `Glossa prepared Markdown ready${briefing.pageCount ? ` (${briefing.pageCount} pages)` : ""}` : "Not converted to Markdown yet (tools will fall back to raw Zotero PDF text)"}`,
    );
    if (briefing.livePage) {
      lines.push(
        `- **Currently Viewing**: Page ${briefing.livePage} in Zotero PDF Reader (when the user says "this page" / "this figure" / "这一页", inspect page ${briefing.livePage} first).`,
      );
    }
    if (briefing.abstractPreview) {
      lines.push(`- **Abstract**: ${briefing.abstractPreview}`);
    }
    if (briefing.outline.length > 0) {
      lines.push("- **Section Outline**:");
      for (const h of briefing.outline) {
        const indent = "  ".repeat(Math.min(3, Math.max(0, h.level - 1)));
        const pg = h.page !== undefined ? ` (p.${h.page})` : "";
        lines.push(`  ${indent}- ${h.title}${pg}`);
      }
    }
  } else {
    lines.push(
      `- No single paper is currently focused (default libraryID=${briefing.libraryID}). You can still search across the library using library tools.`,
    );
  }

  if (briefing.semantic.indexedItems > 0) {
    lines.push(
      `- **Local Semantic Index**: Ready (${briefing.semantic.indexedItems}${briefing.semantic.totalLibraryItems ? `/${briefing.semantic.totalLibraryItems}` : ""} items indexed${briefing.semantic.model ? `, model: ${briefing.semantic.model}` : ""}; \`semantic_similar\`${briefing.semantic.embeddingConfigured ? " and `semantic_search`" : ""} available).`,
    );
  } else {
    lines.push(
      `- **Local Semantic Index**: Not built yet (${briefing.semantic.embeddingConfigured ? "Embedding model is configured; user can build the index in Glossa Settings → Research Agent" : "Embedding model not configured"}). Use \`items_search\` and \`fulltext_search\` for cross-library discovery.`,
    );
  }

  lines.push("</turn_context>");
  return lines.join("\n");
}

/**
 * Legacy helper combining static system instructions + active briefing in one
 * string (retained for callers/tests that expect a combined prompt).
 */
export function buildAgentSystemPrompt(
  baseSystemPrompt: string,
  briefing: AgentBriefing,
  writePolicy?: AgentWritePolicy,
): string {
  return [
    buildAgentStaticSystemPrompt(baseSystemPrompt, writePolicy),
    "",
    buildAgentTurnContextBlock(briefing),
  ].join("\n");
}
