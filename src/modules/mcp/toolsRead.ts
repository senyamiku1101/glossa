/**
 * Phase 1 read-only MCP tools (12 tools) with clean Glossa naming
 * and Glossa prepared-Markdown-first fulltext reading.
 */
import {
  McpToolError,
  jsonToolResult,
  type McpToolDef,
} from "../../utils/mcpProtocol";
import {
  matchReferencesBatch,
  type LibraryCandidate,
  type ReferenceQuery,
} from "../../utils/referenceMatch";
import { io } from "../../utils/paths";
import { getPDFPlainText } from "../pdf";
import { getStateForPDF } from "../markdownPrep/queue";
import {
  findPreparedBody,
  readBodyForContext,
  readPreparedLayout,
  stripBodyMeta,
} from "../markdownPrep/store";
import {
  extractSnippets,
  extractYear,
  formatCreators,
  isHostedBodyAttachment,
  itemTags,
  optBool,
  optDetail,
  optInt,
  optString,
  optStringArray,
  paginationArgs,
  parseYearRange,
  reqString,
  reqStringArray,
  resolveLibraryID,
  safeField,
  scoreQueryMatch,
  serializeAnnotation,
  serializeItemSummary,
  sliceMarkdownByPages,
  stripHtmlToText,
  truncateText,
  type DetailLevel,
  type GlossaBodySummary,
} from "./helpers";

export type ReadToolDeps = {
  readBodyForContext: typeof readBodyForContext;
  findPreparedBody: typeof findPreparedBody;
  readPreparedLayout: typeof readPreparedLayout;
  getStateForPDF: typeof getStateForPDF;
  getPDFPlainText: typeof getPDFPlainText;
  readZoteroFulltextCache: (attachment: Zotero.Item) => Promise<string>;
  hasZoteroFulltextCache: (attachment: Zotero.Item) => Promise<boolean>;
  readAttachmentFileText: (attachment: Zotero.Item) => Promise<string>;
  runExportTranslator: (
    items: Zotero.Item[],
    translatorID: string,
  ) => Promise<string>;
  hasBetterBibTeX: () => boolean;
};

const BBT_TRANSLATORS: Record<string, string> = {
  biblatex: "f895aa0d-f28e-47fe-b247-2eaaa4c68f8c",
  bibtex: "ca65189f-8815-4afe-8c8b-8c7c15f0edca",
  csljson: "f4b52ab0-f878-4556-85a0-c7aeedd09dfc",
  cslyaml: "0f238e69-043e-4882-93bf-342f007de193",
};

const NATIVE_TRANSLATORS: Record<string, string> = {
  biblatex: "b6e39b57-8942-4d11-8259-342c46ce395f",
  bibtex: "9cb70025-a888-4a29-a210-93ec52da40d4",
  csljson: "bc03b4fe-436d-4a1f-ba59-de4d2d7a63f7",
};

async function defaultReadZoteroFulltextCache(
  attachment: Zotero.Item,
): Promise<string> {
  try {
    const file = (Zotero.Fulltext as any)?.getItemCacheFile?.(attachment);
    if (!file) return "";
    const path = typeof file === "string" ? file : file.path;
    if (!path) return "";
    if (!(await io().exists(path))) return "";
    return String((await io().readUTF8(path)) || "");
  } catch {
    return "";
  }
}

async function defaultHasZoteroFulltextCache(
  attachment: Zotero.Item,
): Promise<boolean> {
  try {
    const ft = Zotero.Fulltext as any;
    if (typeof ft?.getIndexedState === "function") {
      const state = await ft.getIndexedState(attachment);
      if (state === ft.INDEX_STATE_INDEXED || state === 2) return true;
      if (state === ft.INDEX_STATE_UNINDEXED || state === 0) return false;
    }
    const file = ft?.getItemCacheFile?.(attachment);
    if (!file) return false;
    const path = typeof file === "string" ? file : file.path;
    return Boolean(path && (await io().exists(path)));
  } catch {
    return false;
  }
}

async function defaultReadAttachmentFileText(
  attachment: Zotero.Item,
): Promise<string> {
  try {
    const path = await attachment.getFilePathAsync?.();
    if (!path || !(await io().exists(path))) return "";
    const raw = String((await io().readUTF8(path)) || "");
    const ct = String((attachment as any).attachmentContentType || "");
    return ct.includes("html") ? stripHtmlToText(raw) : raw;
  } catch {
    return "";
  }
}

function defaultHasBetterBibTeX(): boolean {
  try {
    return Boolean((Zotero as any).BetterBibTeX);
  } catch {
    return false;
  }
}

function defaultRunExportTranslator(
  items: Zotero.Item[],
  translatorID: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      const exporter = new (Zotero.Translate as any).Export();
      // Pass a shallow copy: Zotero's Export translator drains the array in-place.
      exporter.setItems([...items]);
      exporter.setTranslator(translatorID);
      exporter.setHandler("done", (obj: any, worked: boolean) => {
        if (!worked) {
          reject(new Error(`Translator ${translatorID} failed to export.`));
          return;
        }
        resolve(String(obj?.string || ""));
      });
      exporter.setHandler("error", (_obj: any, error: unknown) => {
        reject(error instanceof Error ? error : new Error(String(error)));
      });
      exporter.translate();
    } catch (error) {
      reject(error);
    }
  });
}

function defaultDeps(): ReadToolDeps {
  return {
    readBodyForContext,
    findPreparedBody,
    readPreparedLayout,
    getStateForPDF,
    getPDFPlainText,
    readZoteroFulltextCache: defaultReadZoteroFulltextCache,
    hasZoteroFulltextCache: defaultHasZoteroFulltextCache,
    readAttachmentFileText: defaultReadAttachmentFileText,
    runExportTranslator: defaultRunExportTranslator,
    hasBetterBibTeX: defaultHasBetterBibTeX,
  };
}

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function defaultMaxChars(detail: DetailLevel): number {
  if (detail === "compact") return 8_000;
  if (detail === "full") return 120_000;
  return 40_000;
}

function matchesTitle(
  title: string,
  pattern: string,
  operator: string,
): boolean {
  const t = title.toLowerCase();
  const p = pattern.toLowerCase();
  switch (operator) {
    case "exact":
      return t === p;
    case "startsWith":
      return t.startsWith(p);
    case "endsWith":
      return t.endsWith(p);
    case "regex": {
      if (pattern.length > 200) {
        throw new McpToolError(
          "INVALID_PARAMS",
          "title regex pattern exceeds 200 characters.",
        );
      }
      try {
        return new RegExp(pattern, "i").test(title);
      } catch (error) {
        throw new McpToolError(
          "INVALID_PARAMS",
          `Invalid regex in title: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    case "contains":
    default:
      return t.includes(p);
  }
}

async function getItemsByKeys(
  libraryID: number,
  keys: string[],
): Promise<{ items: Zotero.Item[]; missing: string[] }> {
  const items: Zotero.Item[] = [];
  const missing: string[] = [];
  for (const key of keys) {
    const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
    if (!item || (item as any).deleted) missing.push(key);
    else items.push(item);
  }
  return { items, missing };
}

function getChildItems(ids: number[] | undefined): Zotero.Item[] {
  if (!ids || ids.length === 0) return [];
  const loaded = Zotero.Items.get(ids);
  return (Array.isArray(loaded) ? loaded : []).filter(
    (item) => item && !(item as any).deleted,
  );
}

function getPdfAttachmentsForItem(item: Zotero.Item): Zotero.Item[] {
  if (item.isPDFAttachment?.()) return [item];
  if (!item.isRegularItem?.()) return [];
  return getChildItems(item.getAttachments?.()).filter((att) =>
    att.isPDFAttachment?.(),
  );
}

// Check readiness on the returned page only; skip the detailed layout scan.
async function itemReadiness(item: Zotero.Item, deps: ReadToolDeps) {
  const pdfs = getPdfAttachmentsForItem(item);
  for (const pdf of pdfs) {
    try {
      const body = await deps.findPreparedBody(pdf);
      if (body && body.fresh !== false) {
        return { hasPdf: true, glossaBodyReady: true };
      }
    } catch {
      // An unavailable attachment must not hide the rest of the search page.
    }
  }
  return { hasPdf: pdfs.length > 0, glossaBodyReady: false };
}

async function inspectGlossaBody(
  pdf: Zotero.Item,
  deps: ReadToolDeps,
): Promise<GlossaBodySummary> {
  const queueState = deps.getStateForPDF(pdf);
  try {
    const prepared = await deps.findPreparedBody(pdf);
    if (prepared) {
      if (prepared.fresh === false) return { ready: false, status: "stale" };
      let blockCount: number | undefined;
      let visualBlockCount: number | undefined;
      try {
        const layout = await deps.readPreparedLayout(pdf);
        if (layout) {
          blockCount = layout.blocks.length;
          visualBlockCount = layout.blocks.filter(
            (b) =>
              b.type === "image" || b.type === "table" || b.type === "equation",
          ).length;
        }
      } catch {
        // Layout map is optional for older bodies.
      }
      return {
        ready: true,
        status: prepared.meta.status,
        parser: prepared.meta.parser,
        quality: prepared.meta.quality,
        pageCount: prepared.meta.pageCount,
        ...(blockCount !== undefined ? { blockCount } : {}),
        ...(visualBlockCount !== undefined ? { visualBlockCount } : {}),
        hostedAttachmentKey: prepared.attachment.key,
      };
    }
  } catch {
    // Fall back to queue status if attachment scan fails.
  }
  return {
    ready: false,
    status: queueState?.status || "not-converted",
  };
}

function formatCollectionNode(col: Zotero.Collection): Record<string, unknown> {
  const childCols = col.getChildCollections?.() || [];
  const childItems = col.getChildItems?.(true) || [];
  let parentKey: string | null = null;
  try {
    if (col.parentKey) parentKey = col.parentKey;
    else if (col.parentID) {
      const parentCol = Zotero.Collections.get(col.parentID);
      parentKey = parentCol ? parentCol.key || null : null;
    }
  } catch {
    parentKey = null;
  }
  return {
    key: col.key,
    libraryID: col.libraryID,
    name: col.name,
    parentKey,
    subcollectionCount: childCols.length,
    itemCount: childItems.length,
  };
}

function buildCollectionTree(
  col: Zotero.Collection,
  depth = 0,
): Record<string, unknown> {
  const node = formatCollectionNode(col);
  if (depth >= 12) return node;
  const children = (col.getChildCollections?.() || []).map(
    (child: Zotero.Collection) => buildCollectionTree(child, depth + 1),
  );
  return { ...node, children };
}

function resolveDefaultCslStyle(): string {
  try {
    const raw = String(
      Zotero.Prefs.get("export.quickCopy.setting", true) || "",
    );
    const match = /^bibliography=(.+)$/.exec(raw.trim());
    if (match?.[1]) return match[1].trim();
  } catch {
    // Ignore pref lookup errors.
  }
  return "http://www.zotero.org/styles/apa";
}

function findStyleByIdOrName(input: string | undefined): any {
  const styles = (Zotero.Styles as any)?.getVisible?.() || [];
  const target = (input || resolveDefaultCslStyle()).trim();
  const exact = (Zotero.Styles as any)?.get?.(target);
  if (exact) return exact;

  const lower = target.toLowerCase();
  const byShort = styles.find((s: any) => {
    const id = String(s.styleID || "").toLowerCase();
    const title = String(s.title || "").toLowerCase();
    return (
      id === lower ||
      id.endsWith(`/${lower}`) ||
      title === lower ||
      title.includes(lower)
    );
  });
  if (byShort) {
    return (Zotero.Styles as any)?.get?.(byShort.styleID) || byShort;
  }
  throw new McpToolError(
    "NOT_FOUND",
    `Citation style not found: ${target}`,
    "Use an installed Zotero CSL style name or ID.",
  );
}

export function createReadTools(
  overrides: Partial<ReadToolDeps> = {},
): McpToolDef[] {
  const deps: ReadToolDeps = { ...defaultDeps(), ...overrides };

  const librariesList: McpToolDef = {
    name: "libraries_list",
    description:
      "List available Zotero libraries (personal and group libraries) with optional name filtering and editability flags.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional case-insensitive substring filter on name.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const query = optString(args, "query")?.toLowerCase();
      const { limit, offset } = paginationArgs(args, 50, 200);
      const all = (Zotero.Libraries.getAll() || []).map((lib) => ({
        libraryID: lib.libraryID,
        name: lib.name,
        type: lib.libraryType,
        editable: Boolean(lib.editable),
      }));
      const filtered = query
        ? all.filter((lib) => lib.name.toLowerCase().includes(query))
        : all;
      const page = filtered.slice(offset, offset + limit);
      return jsonToolResult(
        { libraries: page },
        {
          total: filtered.length,
          limit,
          offset,
          hasMore: offset + page.length < filtered.length,
        },
      );
    },
  };

  const itemsSearch: McpToolDef = {
    name: "items_search",
    description:
      "Search items in a Zotero library by keyword, title, author, tags, year range, item type, collection, or fulltext with relevance ranking and pagination.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        libraryID: { type: "integer", minimum: 1 },
        query: {
          type: "string",
          description:
            "General search query across title, authors, abstract, and tags.",
        },
        title: { type: "string", description: "Title filter string or regex." },
        titleOperator: {
          type: "string",
          enum: ["contains", "exact", "startsWith", "endsWith", "regex"],
        },
        author: {
          type: "string",
          description: "Creator name substring filter.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "All listed tags must be present on matching items.",
        },
        yearRange: {
          type: "string",
          description: 'Year filter: "2024", "2020-2024", "2020-", or "-2022".',
        },
        itemType: {
          type: "string",
          description:
            'Filter by Zotero itemType (e.g. "journalArticle", "attachment").',
        },
        collectionKey: {
          type: "string",
          description: "Restrict search to items inside this collection.",
        },
        includeAttachments: {
          type: "boolean",
          description:
            "Include standalone attachments (such as PDFs without parent metadata).",
        },
        fulltext: {
          type: "string",
          description:
            "Require fulltext substring match (checks Glossa Markdown bodies first, then Zotero cache and notes).",
        },
        sort: {
          type: "string",
          enum: ["relevance", "dateModified", "dateAdded", "year", "title"],
        },
        detail: { type: "string", enum: ["compact", "standard", "full"] },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const libraryID = resolveLibraryID(args);
      const query = optString(args, "query");
      const title = optString(args, "title");
      const titleOp = optString(args, "titleOperator") || "contains";
      const author = optString(args, "author")?.toLowerCase();
      const tags = optStringArray(args, "tags");
      const yearRange = parseYearRange(optString(args, "yearRange"));
      const itemType = optString(args, "itemType");
      const collectionKey = optString(args, "collectionKey");
      const includeAttachments =
        optBool(args, "includeAttachments", false) || itemType === "attachment";
      const fulltext = optString(args, "fulltext");
      const sort =
        optString(args, "sort") || (query ? "relevance" : "dateModified");
      const detail = optDetail(args, "standard");
      const { limit, offset } = paginationArgs(args, 20, 200);

      let candidates: Zotero.Item[];
      if (collectionKey) {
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

      const scored: Array<{
        item: Zotero.Item;
        score: number;
        year: number;
        title: string;
        fulltextSnippet?: string;
        fulltextSource?: string;
      }> = [];

      for (const item of candidates) {
        if (!item || (item as any).deleted) continue;
        if (item.isAnnotation?.() || item.isNote?.()) continue;
        if (item.isAttachment?.()) {
          if (!includeAttachments) continue;
          if (item.parentKey) continue;
          if (isHostedBodyAttachment(item)) continue;
        }
        if (itemType && item.itemType !== itemType) continue;

        const itemTitle = safeField(item, "title");
        if (title && !matchesTitle(itemTitle, title, titleOp)) continue;

        const creatorsList = formatCreators(item);
        const creatorsJoined = creatorsList.join("; ");
        if (author && !creatorsJoined.toLowerCase().includes(author)) continue;

        const tagsList = itemTags(item);
        if (tags && tags.length > 0) {
          const lowerTags = new Set(tagsList.map((t) => t.toLowerCase()));
          if (!tags.every((wanted) => lowerTags.has(wanted.toLowerCase()))) {
            continue;
          }
        }

        const itemYear = extractYear(safeField(item, "date"));
        if (yearRange) {
          if (itemYear === undefined) continue;
          if (yearRange.start !== undefined && itemYear < yearRange.start) {
            continue;
          }
          if (yearRange.end !== undefined && itemYear > yearRange.end) {
            continue;
          }
        }

        const abstract = safeField(item, "abstractNote");
        let ftSnippet: string | undefined;
        let ftSource: string | undefined;
        if (fulltext) {
          const matched = await searchItemFulltext(item, fulltext, deps, {
            caseSensitive: false,
            contextLength: 140,
            maxMatches: 1,
          });
          if (!matched || matched.matchCount === 0) continue;
          ftSnippet = matched.snippets[0];
          ftSource = matched.source;
        }

        let score = 0;
        if (query) {
          score = scoreQueryMatch(
            {
              title: itemTitle,
              creators: creatorsJoined,
              abstract,
              tags: tagsList.join(" "),
              fulltext: ftSnippet,
            },
            query,
          );
          if (score <= 0) continue;
        }

        scored.push({
          item,
          score,
          year: itemYear ?? -Infinity,
          title: itemTitle.toLowerCase(),
          fulltextSnippet: ftSnippet,
          fulltextSource: ftSource,
        });
      }

      scored.sort((a, b) => {
        switch (sort) {
          case "relevance":
            return (
              b.score - a.score ||
              String(b.item.dateModified || "").localeCompare(
                String(a.item.dateModified || ""),
              )
            );
          case "year":
            return b.year - a.year || a.title.localeCompare(b.title);
          case "title":
            return a.title.localeCompare(b.title);
          case "dateAdded":
            return String(b.item.dateAdded || "").localeCompare(
              String(a.item.dateAdded || ""),
            );
          case "dateModified":
          default:
            return String(b.item.dateModified || "").localeCompare(
              String(a.item.dateModified || ""),
            );
        }
      });

      const page = [];
      for (const entry of scored.slice(offset, offset + limit)) {
        const summary = serializeItemSummary(entry.item, detail);
        if (ctx?.mode === "research") {
          const doi = safeField(entry.item, "DOI");
          if (doi) summary.DOI = doi;
          Object.assign(summary, await itemReadiness(entry.item, deps));
        }
        if (query) summary.score = entry.score;
        if (entry.fulltextSnippet) {
          summary.fulltextMatch = {
            source: entry.fulltextSource,
            snippet: entry.fulltextSnippet,
          };
        }
        page.push(summary);
      }

      return jsonToolResult(
        { items: page },
        {
          libraryID,
          total: scored.length,
          limit,
          offset,
          hasMore: offset + page.length < scored.length,
        },
      );
    },
  };

  const itemGet: McpToolDef = {
    name: "item_get",
    description:
      "Get full bibliographic metadata, abstract, tags, child notes summary, attachments, and Glossa Markdown conversion status for one item.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        itemKey: { type: "string", description: "Zotero item key." },
        libraryID: { type: "integer", minimum: 1 },
        detail: { type: "string", enum: ["compact", "standard", "full"] },
      },
      required: ["itemKey"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const libraryID = resolveLibraryID(args);
      const itemKey = reqString(args, "itemKey");
      const detail = optDetail(args, "full");
      const item = await Zotero.Items.getByLibraryAndKeyAsync(
        libraryID,
        itemKey,
      );
      if (!item || (item as any).deleted) {
        throw new McpToolError("NOT_FOUND", `Item not found: ${itemKey}`);
      }

      const data = serializeItemSummary(item, detail);

      if (ctx?.mode === "research" && detail !== "full") {
        const pdfs = getPdfAttachmentsForItem(item);
        data.pdfKeys = pdfs.map((pdf) => pdf.key);
        Object.assign(data, await itemReadiness(item, deps));
        const tasks = pdfs.flatMap((pdf) => {
          const state = deps.getStateForPDF(pdf);
          return state
            ? [{ pdfKey: pdf.key, status: state.status, reason: state.reason }]
            : [];
        });
        if (tasks.length) data.markdownTasks = tasks;
        if (
          detail === "standard" &&
          safeField(item, "abstractNote").length > 400
        ) {
          data.abstractTruncated = true;
        }
        return jsonToolResult(data);
      }

      if (item.isRegularItem?.()) {
        const attachments = getChildItems(item.getAttachments?.());
        const visibleAttachments = [];
        for (const att of attachments) {
          const hosted = isHostedBodyAttachment(att);
          const entry: Record<string, unknown> = {
            key: att.key,
            title: safeField(att, "title"),
            filename: (att as any).attachmentFilename || "",
            contentType: (att as any).attachmentContentType || "",
            linkMode: (att as any).attachmentLinkMode,
            isGlossaBody: hosted,
          };
          if (att.isPDFAttachment?.()) {
            entry.glossaBody = await inspectGlossaBody(att, deps);
          }
          visibleAttachments.push(entry);
        }
        data.attachments = visibleAttachments;

        const notes = getChildItems(item.getNotes?.()).map((note) => {
          const plain = stripHtmlToText(note.getNote?.() || "");
          return {
            key: note.key,
            tags: itemTags(note),
            preview: truncateText(plain, 240).text,
            length: plain.length,
            dateModified: note.dateModified,
          };
        });
        data.notes = notes;
      } else if (item.isPDFAttachment?.()) {
        data.glossaBody = await inspectGlossaBody(item, deps);
      }

      return jsonToolResult(data);
    },
  };

  const itemContent: McpToolDef = {
    name: "item_content",
    description:
      "Extract text content from an item or attachment (PDF, notes, abstract, webpage). Automatically prefers Glossa's prepared clean Markdown body (with intact LaTeX and tables) when available, falling back to Zotero PDF text.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        itemKey: {
          type: "string",
          description: "Regular or attachment item key.",
        },
        attachmentKey: {
          type: "string",
          description: "Optional specific attachment key to read directly.",
        },
        libraryID: { type: "integer", minimum: 1 },
        preferMarkdown: {
          type: "boolean",
          description:
            "Prefer Glossa prepared Markdown over raw PDF text (default: true).",
        },
        include: {
          type: "object",
          properties: {
            pdf: { type: "boolean" },
            notes: { type: "boolean" },
            abstract: { type: "boolean" },
            webpage: { type: "boolean" },
            otherAttachments: { type: "boolean" },
          },
          additionalProperties: false,
        },
        pageStart: {
          type: "integer",
          minimum: 1,
          description:
            "Optional 1-based start page when reading prepared Markdown.",
        },
        pageEnd: {
          type: "integer",
          minimum: 1,
          description:
            "Optional 1-based end page when reading prepared Markdown.",
        },
        maxChars: {
          type: "integer",
          minimum: 200,
          maximum: 500000,
          description: "Maximum characters returned per text section.",
        },
        detail: { type: "string", enum: ["compact", "standard", "full"] },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const itemKey = optString(args, "itemKey");
      const attachmentKey = optString(args, "attachmentKey");
      if (!itemKey && !attachmentKey) {
        throw new McpToolError(
          "INVALID_PARAMS",
          'Provide either "itemKey" or "attachmentKey".',
        );
      }
      const preferMarkdown = optBool(args, "preferMarkdown", true);
      const detail = optDetail(args, "standard");
      const maxChars = optInt(
        args,
        "maxChars",
        defaultMaxChars(detail),
        200,
        500_000,
      );
      const pageStart =
        args["pageStart"] !== undefined
          ? optInt(args, "pageStart", 1, 1, 10_000)
          : undefined;
      const pageEnd =
        args["pageEnd"] !== undefined
          ? optInt(args, "pageEnd", 1, 1, 10_000)
          : undefined;
      if (
        pageStart !== undefined &&
        pageEnd !== undefined &&
        pageStart > pageEnd
      ) {
        throw new McpToolError(
          "INVALID_PARAMS",
          "pageStart cannot be greater than pageEnd.",
        );
      }

      const rawInclude =
        args["include"] && typeof args["include"] === "object"
          ? (args["include"] as Record<string, unknown>)
          : {};
      const include = {
        pdf: rawInclude.pdf !== false,
        notes: rawInclude.notes !== false,
        abstract: rawInclude.abstract !== false,
        webpage: rawInclude.webpage !== false,
        otherAttachments: rawInclude.otherAttachments !== false,
      };

      const targetKey = attachmentKey || itemKey!;
      const target = await Zotero.Items.getByLibraryAndKeyAsync(
        libraryID,
        targetKey,
      );
      if (!target || (target as any).deleted) {
        throw new McpToolError("NOT_FOUND", `Item not found: ${targetKey}`);
      }

      const readOnePdf = async (pdf: Zotero.Item) => {
        if (preferMarkdown) {
          const prepared = await deps.readBodyForContext(pdf);
          if (
            prepared &&
            prepared.fresh !== false &&
            prepared.markdown.trim()
          ) {
            const sliced = sliceMarkdownByPages(
              prepared.markdown,
              pageStart,
              pageEnd,
            );
            const bounded = truncateText(sliced.text, maxChars);
            return {
              attachmentKey: pdf.key,
              filename:
                (pdf as any).attachmentFilename || safeField(pdf, "title"),
              source: "glossa-markdown" as const,
              parser: prepared.meta.parser,
              quality: prepared.meta.quality,
              pageCount: prepared.meta.pageCount || sliced.pageCount,
              ...(sliced.returnedPages
                ? { returnedPages: sliced.returnedPages }
                : {}),
              content: bounded.text,
              truncated: bounded.truncated,
              originalLength: bounded.originalLength,
              returnedLength: bounded.returnedLength,
            };
          }
        }

        let rawText = await deps.readZoteroFulltextCache(pdf);
        if (!rawText.trim()) {
          rawText = await deps.getPDFPlainText(pdf);
        }
        const bounded = truncateText(rawText.trim(), maxChars);
        return {
          attachmentKey: pdf.key,
          filename: (pdf as any).attachmentFilename || safeField(pdf, "title"),
          source: "zotero-pdf" as const,
          content: bounded.text,
          truncated: bounded.truncated,
          originalLength: bounded.originalLength,
          returnedLength: bounded.returnedLength,
          ...(pageStart !== undefined || pageEnd !== undefined
            ? {
                pageFilterNote:
                  "Page-range slicing requires a Glossa prepared Markdown body; returned raw PDF text.",
              }
            : {}),
        };
      };

      if (target.isAttachment?.()) {
        if (target.isPDFAttachment?.()) {
          const pdfDoc = await readOnePdf(target);
          return jsonToolResult({
            itemKey: target.parentKey || target.key,
            title: safeField(target, "title"),
            documents: [pdfDoc],
          });
        }
        const hosted = isHostedBodyAttachment(target);
        const rawFile = await deps.readAttachmentFileText(target);
        const cleaned = hosted ? stripBodyMeta(rawFile) : rawFile;
        const sliced = hosted
          ? sliceMarkdownByPages(cleaned, pageStart, pageEnd)
          : { text: cleaned, pageCount: 0 };
        const bounded = truncateText(sliced.text.trim(), maxChars);
        return jsonToolResult({
          itemKey: target.parentKey || target.key,
          title: safeField(target, "title"),
          documents: [
            {
              attachmentKey: target.key,
              filename:
                (target as any).attachmentFilename ||
                safeField(target, "title"),
              contentType: (target as any).attachmentContentType || "",
              source: hosted ? "glossa-markdown" : "attachment",
              ...(sliced.returnedPages
                ? { returnedPages: sliced.returnedPages }
                : {}),
              content: bounded.text,
              truncated: bounded.truncated,
              originalLength: bounded.originalLength,
              returnedLength: bounded.returnedLength,
            },
          ],
        });
      }

      const documents: Array<Record<string, unknown>> = [];
      const childAttachments = getChildItems(target.getAttachments?.());
      let pdfCount = 0;

      // Pass 1: PDF attachments first so hosted `[Glossa] Body · ...` mirrors
      // are deduplicated regardless of Zotero's attachment ordering.
      for (const att of childAttachments) {
        if (!att.isPDFAttachment?.()) continue;
        pdfCount++;
        if (!include.pdf) continue;
        documents.push(await readOnePdf(att));
      }

      // Pass 2: non-PDF attachments (webpages, text, standalone markdown).
      for (const att of childAttachments) {
        if (att.isPDFAttachment?.()) continue;
        const hosted = isHostedBodyAttachment(att);
        if (hosted && pdfCount > 0 && include.pdf) continue;
        const ct = String(
          (att as any).attachmentContentType || "",
        ).toLowerCase();
        const isHtml = ct.includes("html");
        const isText = ct.startsWith("text/") || ct.includes("markdown");
        if (isHtml && !include.webpage) continue;
        if (!isHtml && (!include.otherAttachments || !isText)) continue;
        const rawFile = await deps.readAttachmentFileText(att);
        const text = hosted ? stripBodyMeta(rawFile) : rawFile;
        if (!text.trim()) continue;
        const bounded = truncateText(text.trim(), maxChars);
        documents.push({
          attachmentKey: att.key,
          filename: (att as any).attachmentFilename || safeField(att, "title"),
          contentType: ct,
          source: hosted
            ? "glossa-markdown"
            : isHtml
              ? "webpage"
              : "attachment",
          content: bounded.text,
          truncated: bounded.truncated,
          originalLength: bounded.originalLength,
          returnedLength: bounded.returnedLength,
        });
      }

      const notes = include.notes
        ? getChildItems(target.getNotes?.()).map((note) => {
            const plain = stripHtmlToText(note.getNote?.() || "");
            const bounded = truncateText(plain, maxChars);
            return {
              noteKey: note.key,
              tags: itemTags(note),
              content: bounded.text,
              truncated: bounded.truncated,
              originalLength: bounded.originalLength,
              dateModified: note.dateModified,
            };
          })
        : [];

      const abstract = include.abstract
        ? safeField(target, "abstractNote")
        : "";

      return jsonToolResult({
        itemKey: target.key,
        libraryID: target.libraryID,
        title: safeField(target, "title"),
        ...(abstract ? { abstract } : {}),
        documents,
        notes,
      });
    },
  };

  const fulltextSearch: McpToolDef = {
    name: "fulltext_search",
    description:
      'Search inside full-text content across the library ("search"), list indexed documents ("list"), or inspect coverage statistics ("stats"). Prefers Glossa prepared Markdown bodies with Zotero fulltext cache fallback.',
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["search", "list", "stats"],
          description: 'Operation to perform (default: "search").',
        },
        query: {
          type: "string",
          description: 'Search phrase (required when action is "search").',
        },
        libraryID: { type: "integer", minimum: 1 },
        itemKeys: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of item keys to restrict scope.",
        },
        collectionKey: {
          type: "string",
          description: "Optional collection key to restrict scope.",
        },
        caseSensitive: { type: "boolean" },
        contextLength: { type: "integer", minimum: 40, maximum: 1000 },
        maxMatchesPerItem: { type: "integer", minimum: 1, maximum: 10 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const action = optString(args, "action") || "search";
      const itemKeys = optStringArray(args, "itemKeys");
      const collectionKey = optString(args, "collectionKey");
      const { limit, offset } = paginationArgs(args, 20, 100);

      let scopeItems: Zotero.Item[];
      if (itemKeys && itemKeys.length > 0) {
        scopeItems = (await getItemsByKeys(libraryID, itemKeys)).items;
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
        scopeItems = (col.getChildItems?.(false) as Zotero.Item[]) || [];
      } else {
        scopeItems = (await Zotero.Items.getAll(libraryID, true, false)).filter(
          (it) =>
            it &&
            !(it as any).deleted &&
            (it.isRegularItem?.() || (it.isPDFAttachment?.() && !it.parentKey)),
        );
      }

      if (action === "stats" || action === "list") {
        let glossaMarkdownCount = 0;
        let zoteroCacheCount = 0;
        let withPdfCount = 0;
        const listed: Array<Record<string, unknown>> = [];

        for (const item of scopeItems) {
          const pdfs = getPdfAttachmentsForItem(item);
          if (pdfs.length === 0) continue;
          withPdfCount++;
          let hasMarkdown = false;
          let hasCache = false;
          for (const pdf of pdfs) {
            const prepared = await deps.findPreparedBody(pdf);
            if (prepared && prepared.fresh !== false) {
              hasMarkdown = true;
              break;
            } else if (await deps.hasZoteroFulltextCache(pdf)) {
              hasCache = true;
            }
          }
          if (hasMarkdown) glossaMarkdownCount++;
          else if (hasCache) zoteroCacheCount++;
          if (action === "list" && (hasMarkdown || hasCache)) {
            listed.push({
              itemKey: item.key,
              title: safeField(item, "title"),
              source: hasMarkdown ? "glossa-markdown" : "zotero-fulltext",
              pdfCount: pdfs.length,
            });
          }
        }

        if (action === "stats") {
          return jsonToolResult({
            libraryID,
            itemsScanned: scopeItems.length,
            itemsWithPdf: withPdfCount,
            glossaMarkdownReady: glossaMarkdownCount,
            zoteroFulltextCachedOnly: zoteroCacheCount,
            unindexedPdfItems: Math.max(
              0,
              withPdfCount - glossaMarkdownCount - zoteroCacheCount,
            ),
          });
        }

        const page = listed.slice(offset, offset + limit);
        return jsonToolResult(
          { items: page },
          {
            libraryID,
            total: listed.length,
            limit,
            offset,
            hasMore: offset + page.length < listed.length,
          },
        );
      }

      if (action !== "search") {
        throw new McpToolError(
          "INVALID_PARAMS",
          `Unknown fulltext_search action: ${action}`,
        );
      }

      const query = reqString(args, "query");
      const caseSensitive = optBool(args, "caseSensitive", false);
      const contextLength = optInt(args, "contextLength", 200, 40, 1000);
      const maxMatchesPerItem = optInt(args, "maxMatchesPerItem", 3, 1, 10);

      const hits: Array<Record<string, unknown> & { matchCount: number }> = [];
      for (const item of scopeItems) {
        const res = await searchItemFulltext(item, query, deps, {
          caseSensitive,
          contextLength,
          maxMatches: maxMatchesPerItem,
        });
        if (res && res.matchCount > 0) {
          hits.push({
            itemKey: item.key,
            title: safeField(item, "title"),
            creators: formatCreators(item),
            year: extractYear(safeField(item, "date")),
            source: res.source,
            matchCount: res.matchCount,
            snippets: res.snippets,
          });
        }
      }

      hits.sort((a, b) => b.matchCount - a.matchCount);
      const page = hits.slice(offset, offset + limit);
      return jsonToolResult(
        { query, results: page },
        {
          libraryID,
          total: hits.length,
          limit,
          offset,
          hasMore: offset + page.length < hits.length,
        },
      );
    },
  };

  const collectionsList: McpToolDef = {
    name: "collections_list",
    description:
      "Browse or search collections in a Zotero library. Supports flat listing, name search, child lookup via parentKey, or full nested tree via recursive=true.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        libraryID: { type: "integer", minimum: 1 },
        query: {
          type: "string",
          description: "Optional case-insensitive collection name filter.",
        },
        parentKey: {
          type: "string",
          description: "Restrict to direct children of this collection key.",
        },
        recursive: {
          type: "boolean",
          description: "Include nested descendant collections recursively.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const query = optString(args, "query")?.toLowerCase();
      const parentKey = optString(args, "parentKey");
      const recursive = optBool(args, "recursive", false);
      const { limit, offset } = paginationArgs(args, 50, 200);

      let roots: Zotero.Collection[];
      if (parentKey) {
        const parent = Zotero.Collections.getByLibraryAndKey(
          libraryID,
          parentKey,
        );
        if (!parent) {
          throw new McpToolError(
            "NOT_FOUND",
            `Parent collection not found: ${parentKey}`,
          );
        }
        roots = (parent.getChildCollections?.() as Zotero.Collection[]) || [];
      } else if (query) {
        roots = (
          (Zotero.Collections.getByLibrary(
            libraryID,
            true,
          ) as Zotero.Collection[]) || []
        ).filter((col) => col.name.toLowerCase().includes(query));
      } else {
        roots =
          (Zotero.Collections.getByLibrary(
            libraryID,
            false,
          ) as Zotero.Collection[]) || [];
      }

      if (query && parentKey) {
        roots = roots.filter((col) => col.name.toLowerCase().includes(query));
      }

      const pageCols = roots.slice(offset, offset + limit);
      const collections = pageCols.map((col) =>
        recursive ? buildCollectionTree(col) : formatCollectionNode(col),
      );

      return jsonToolResult(
        { collections },
        {
          libraryID,
          total: roots.length,
          limit,
          offset,
          hasMore: offset + pageCols.length < roots.length,
        },
      );
    },
  };

  const collectionGet: McpToolDef = {
    name: "collection_get",
    description:
      "Get metadata for one collection along with a paginated list of items inside it.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        collectionKey: {
          type: "string",
          description: "Zotero collection key.",
        },
        libraryID: { type: "integer", minimum: 1 },
        includeItems: {
          type: "boolean",
          description:
            "Include paginated items inside the collection (default: true).",
        },
        detail: { type: "string", enum: ["compact", "standard", "full"] },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      required: ["collectionKey"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const collectionKey = reqString(args, "collectionKey");
      const includeItems = optBool(args, "includeItems", true);
      const detail = optDetail(args, "standard");
      const { limit, offset } = paginationArgs(args, 30, 200);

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

      const info = formatCollectionNode(col);
      if (!includeItems) {
        return jsonToolResult({ collection: info });
      }

      const childItems = (
        (col.getChildItems?.(false) as Zotero.Item[]) || []
      ).filter(
        (it) => it && !(it as any).deleted && !isHostedBodyAttachment(it),
      );
      const page = childItems
        .slice(offset, offset + limit)
        .map((it) => serializeItemSummary(it, detail));

      return jsonToolResult(
        { collection: info, items: page },
        {
          libraryID,
          total: childItems.length,
          limit,
          offset,
          hasMore: offset + page.length < childItems.length,
        },
      );
    },
  };

  const annotationsQuery: McpToolDef = {
    name: "annotations_query",
    description:
      "Retrieve or search PDF annotations, highlights, and notes by itemKeys, annotationKeys, keyword query, colors, tags, or annotation types.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        libraryID: { type: "integer", minimum: 1 },
        itemKeys: {
          type: "array",
          items: { type: "string" },
          description:
            "Filter annotations belonging to these parent or attachment item keys.",
        },
        annotationKeys: {
          type: "array",
          items: { type: "string" },
          description: "Fetch specific annotation/note keys directly.",
        },
        query: {
          type: "string",
          description:
            "Optional keyword query matching highlight text, comments, or tags.",
        },
        colors: {
          type: "array",
          items: { type: "string" },
          description: 'Filter by highlight color hex (e.g. ["#ffd400"]).',
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Filter annotations containing all specified tags.",
        },
        types: {
          type: "array",
          items: {
            type: "string",
            enum: ["highlight", "note", "image", "ink", "underline", "text"],
          },
        },
        detail: { type: "string", enum: ["compact", "standard", "full"] },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const libraryID = resolveLibraryID(args);
      const itemKeys = optStringArray(args, "itemKeys");
      const annotationKeys = optStringArray(args, "annotationKeys");
      const query = optString(args, "query");
      const colors = optStringArray(args, "colors")?.map((c) =>
        c.toLowerCase(),
      );
      const tags = optStringArray(args, "tags")?.map((t) => t.toLowerCase());
      const types = optStringArray(args, "types")?.map((t) => t.toLowerCase());
      const detail = optDetail(args, "standard");
      const { limit, offset } = paginationArgs(args, 30, 200);

      type AnnotatedRow = {
        ann: Zotero.Item;
        parentItemKey?: string;
        parentTitle?: string;
      };
      const pool: AnnotatedRow[] = [];
      const seen = new Set<string>();

      const pushRow = (
        ann: Zotero.Item,
        parentItemKey?: string,
        parentTitle?: string,
      ) => {
        if (!ann || (ann as any).deleted || seen.has(ann.key)) return;
        seen.add(ann.key);
        pool.push({ ann, parentItemKey, parentTitle });
      };

      const resolveParentInfo = (ann: Zotero.Item) => {
        try {
          const parent = ann.parentItem;
          if (!parent) return {};
          if (parent.isAttachment?.() && parent.parentItem) {
            return {
              parentItemKey: parent.parentItem.key,
              parentTitle: safeField(parent.parentItem, "title"),
            };
          }
          return {
            parentItemKey: parent.key,
            parentTitle: safeField(parent, "title"),
          };
        } catch {
          return {};
        }
      };

      if (annotationKeys && annotationKeys.length > 0) {
        const { items } = await getItemsByKeys(libraryID, annotationKeys);
        for (const it of items) {
          if (it.isAnnotation?.() || it.isNote?.()) {
            const p = resolveParentInfo(it);
            pushRow(it, p.parentItemKey, p.parentTitle);
          }
        }
      } else if (itemKeys && itemKeys.length > 0) {
        const { items } = await getItemsByKeys(libraryID, itemKeys);
        for (const it of items) {
          if (it.isAnnotation?.() || it.isNote?.()) {
            const p = resolveParentInfo(it);
            pushRow(it, p.parentItemKey, p.parentTitle);
            continue;
          }
          const title = safeField(it, "title");
          if (it.isPDFAttachment?.()) {
            const anns = (it.getAnnotations?.() as Zotero.Item[]) || [];
            for (const ann of anns) pushRow(ann, it.parentKey || it.key, title);
          } else if (it.isRegularItem?.()) {
            for (const note of getChildItems(it.getNotes?.())) {
              pushRow(note, it.key, title);
            }
            for (const pdf of getPdfAttachmentsForItem(it)) {
              const anns = (pdf.getAnnotations?.() as Zotero.Item[]) || [];
              for (const ann of anns) pushRow(ann, it.key, title);
            }
          }
        }
      } else {
        // Notes and PDF annotations are child items, not top-level papers.
        const all = await Zotero.Items.getAll(libraryID, false, false);
        for (const it of all) {
          if (!it || (it as any).deleted) continue;
          if (!it.isAnnotation?.() && !it.isNote?.()) continue;
          const p = resolveParentInfo(it);
          pushRow(it, p.parentItemKey, p.parentTitle);
        }
      }

      const matched: Array<{
        row: Record<string, unknown>;
        score: number;
        modified: string;
      }> = [];

      for (const entry of pool) {
        // A short preview must not exclude matches later in the note.
        const preview = ctx?.mode === "research" && detail !== "full";
        const serialized = serializeAnnotation(
          entry.ann,
          preview ? "full" : detail,
          {
            parentItemKey: entry.parentItemKey,
            parentTitle: entry.parentTitle,
          },
        );
        const type = String(serialized.type || "").toLowerCase();
        const color = String(serialized.color || "").toLowerCase();
        const entryTags = ((serialized.tags as string[]) || []).map((t) =>
          t.toLowerCase(),
        );

        if (types && types.length > 0 && !types.includes(type)) continue;
        if (colors && colors.length > 0 && !colors.includes(color)) continue;
        if (
          tags &&
          tags.length > 0 &&
          !tags.every((t) => entryTags.includes(t))
        ) {
          continue;
        }

        let score = 0;
        if (query) {
          score = scoreQueryMatch(
            {
              title: String(serialized.text || ""),
              abstract: String(serialized.comment || ""),
              tags: entryTags.join(" "),
            },
            query,
          );
          if (score <= 0) continue;
          serialized.score = score;
        }

        if (preview) {
          const max = detail === "compact" ? 200 : 800;
          for (const key of ["text", "comment"]) {
            const value = serialized[key];
            if (typeof value === "string" && value.length > max) {
              serialized[key] = value.slice(0, max);
              serialized.truncated = true;
            }
          }
          delete serialized.sortIndex;
          if (detail === "compact") delete serialized.dateModified;
        }
        matched.push({
          row: serialized,
          score,
          modified: String(entry.ann.dateModified || ""),
        });
      }

      matched.sort((a, b) =>
        query
          ? b.score - a.score || b.modified.localeCompare(a.modified)
          : b.modified.localeCompare(a.modified),
      );

      const page = matched.slice(offset, offset + limit).map((m) => m.row);
      return jsonToolResult(
        { annotations: page },
        {
          libraryID,
          total: matched.length,
          limit,
          offset,
          hasMore: offset + page.length < matched.length,
        },
      );
    },
  };

  const citationStylesList: McpToolDef = {
    name: "citation_styles_list",
    description:
      "List installed CSL citation styles available in Zotero for use with citation_format.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description:
            "Optional case-insensitive filter matching style ID or title.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const filter = optString(args, "filter")?.toLowerCase();
      const { limit, offset } = paginationArgs(args, 50, 200);
      const visible = ((Zotero.Styles as any)?.getVisible?.() || []).map(
        (style: any) => ({
          id: String(style.styleID || ""),
          title: String(style.title || ""),
        }),
      );
      const filtered = filter
        ? visible.filter(
            (s: { id: string; title: string }) =>
              s.id.toLowerCase().includes(filter) ||
              s.title.toLowerCase().includes(filter),
          )
        : visible;
      const page = filtered.slice(offset, offset + limit);
      return jsonToolResult(
        { styles: page },
        {
          total: filtered.length,
          limit,
          offset,
          hasMore: offset + page.length < filtered.length,
        },
      );
    },
  };

  const citationFormat: McpToolDef = {
    name: "citation_format",
    description:
      "Format references (bibliography) or in-text citations for one or more items using Zotero's native CSL citeproc engine (works without Better BibTeX).",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        itemKeys: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
        },
        libraryID: { type: "integer", minimum: 1 },
        style: {
          type: "string",
          description:
            "CSL style ID or short name (defaults to Zotero Quick Copy style or APA).",
        },
        mode: { type: "string", enum: ["bibliography", "citation"] },
        format: { type: "string", enum: ["text", "html"] },
      },
      required: ["itemKeys"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const itemKeys = reqStringArray(args, "itemKeys");
      const mode = optString(args, "mode") || "bibliography";
      const format = optString(args, "format") || "text";
      if (mode !== "bibliography" && mode !== "citation") {
        throw new McpToolError(
          "INVALID_PARAMS",
          'mode must be "bibliography" or "citation".',
        );
      }
      if (format !== "text" && format !== "html") {
        throw new McpToolError(
          "INVALID_PARAMS",
          'format must be "text" or "html".',
        );
      }

      const { items, missing } = await getItemsByKeys(libraryID, itemKeys);
      if (items.length === 0) {
        throw new McpToolError(
          "NOT_FOUND",
          `No items found for keys: ${itemKeys.join(", ")}`,
        );
      }

      const styleObj = findStyleByIdOrName(optString(args, "style"));
      const citeproc = styleObj.getCiteProc(
        Zotero.locale || "en-US",
        format === "html" ? "html" : "text",
      );
      try {
        citeproc.updateItems(items.map((it) => it.id));
        let output = "";
        if (mode === "citation") {
          output = String(
            citeproc.makeCitationCluster(items.map((it) => ({ id: it.id }))) ||
              "",
          ).trim();
        } else {
          const bib = citeproc.makeBibliography();
          if (bib && Array.isArray(bib[1])) {
            output =
              format === "html"
                ? `${bib[0]?.bibstart || ""}${bib[1].join("")}${bib[0]?.bibend || ""}`.trim()
                : bib[1].map((s: string) => s.trim()).join("\n\n");
          }
        }
        return jsonToolResult({
          styleID: styleObj.styleID,
          styleTitle: styleObj.title,
          mode,
          format,
          output,
          itemCount: items.length,
          ...(missing.length ? { missingKeys: missing } : {}),
        });
      } finally {
        try {
          citeproc?.free?.();
        } catch {
          // Ignore citeproc cleanup errors.
        }
      }
    },
  };

  const bibliographyExport: McpToolDef = {
    name: "bibliography_export",
    description:
      "Export items as BibLaTeX, BibTeX, CSL-JSON, or CSL-YAML. Uses Better BibTeX automatically when installed and falls back to Zotero native exporters otherwise.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        itemKeys: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
        },
        libraryID: { type: "integer", minimum: 1 },
        format: {
          type: "string",
          enum: ["biblatex", "bibtex", "csljson", "cslyaml"],
        },
      },
      required: ["itemKeys"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const itemKeys = reqStringArray(args, "itemKeys");
      const format = optString(args, "format") || "biblatex";
      if (!BBT_TRANSLATORS[format]) {
        throw new McpToolError(
          "INVALID_PARAMS",
          `Unsupported bibliography format: ${format}`,
        );
      }

      const { items, missing } = await getItemsByKeys(libraryID, itemKeys);
      if (items.length === 0) {
        throw new McpToolError(
          "NOT_FOUND",
          `No items found for keys: ${itemKeys.join(", ")}`,
        );
      }

      const itemCount = items.length;
      const useBBT = deps.hasBetterBibTeX();
      let engine: "better-bibtex" | "zotero-native" = "zotero-native";
      let exported = "";

      if (useBBT) {
        try {
          exported = await deps.runExportTranslator(
            [...items],
            BBT_TRANSLATORS[format],
          );
          engine = "better-bibtex";
        } catch (error) {
          if (!NATIVE_TRANSLATORS[format]) {
            throw new McpToolError(
              "UNAVAILABLE",
              `Better BibTeX export failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }

      if (!exported) {
        const nativeId = NATIVE_TRANSLATORS[format];
        if (!nativeId) {
          throw new McpToolError(
            "UNAVAILABLE",
            `Format "${format}" requires the Better BibTeX plugin.`,
            'Use "biblatex", "bibtex", or "csljson" when Better BibTeX is not installed.',
          );
        }
        exported = await deps.runExportTranslator([...items], nativeId);
        engine = "zotero-native";
      }

      return jsonToolResult({
        format,
        engine,
        itemCount,
        content: exported,
        ...(missing.length ? { missingKeys: missing } : {}),
      });
    },
  };

  const referencesMatch: McpToolDef = {
    name: "references_match",
    description:
      "Batch-match up to 120 reference entries (DOI, arXiv ID, ISBN, title, authors, year, or raw citation line) against the Zotero library in a single call. Reports matched itemKeys, confidence, PDF/Markdown readiness, uncertain candidates, and clickable glossa://item links.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        references: {
          type: "array",
          minItems: 1,
          maxItems: 120,
          items: {
            type: "object",
            properties: {
              refId: {
                type: "string",
                description: 'Citation marker such as "[1]" or "Ref 1".',
              },
              title: { type: "string" },
              authors: {
                type: "string",
                description:
                  'Author names string (e.g. "Ffowcs Williams, J. E.; Hawkings, D. L.").',
              },
              year: {
                type: "string",
                description: '4-digit publication year (e.g. "1969").',
              },
              doi: { type: "string" },
              arxivId: { type: "string" },
              isbn: { type: "string" },
              raw: {
                type: "string",
                description: "Original unparsed reference string fallback.",
              },
            },
          },
          description: "List of reference objects extracted from a paper.",
        },
        libraryID: { type: "integer", minimum: 1 },
        allLibraries: {
          type: "boolean",
          description:
            "Search across all personal and group libraries (default: false).",
        },
        includeReadiness: {
          type: "boolean",
          description:
            "Check PDF attachment and Glossa Markdown readiness for matched items (default: true).",
        },
      },
      required: ["references"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const rawRefs = args["references"];
      if (!Array.isArray(rawRefs) || rawRefs.length === 0) {
        throw new McpToolError(
          "INVALID_PARAMS",
          '"references" must be a non-empty array.',
        );
      }
      if (rawRefs.length > 120) {
        throw new McpToolError(
          "INVALID_PARAMS",
          "At most 120 references can be matched in one call; split larger lists into batches.",
        );
      }

      const queries: ReferenceQuery[] = rawRefs.map((entry, idx) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new McpToolError(
            "INVALID_PARAMS",
            `references[${idx}] must be an object.`,
          );
        }
        const rec = entry as Record<string, unknown>;
        return {
          ...(typeof rec.refId === "string" ? { refId: rec.refId } : {}),
          ...(typeof rec.title === "string" ? { title: rec.title } : {}),
          ...(typeof rec.authors === "string" || Array.isArray(rec.authors)
            ? {
                authors: Array.isArray(rec.authors)
                  ? rec.authors.filter(
                      (a): a is string => typeof a === "string",
                    )
                  : rec.authors,
              }
            : {}),
          ...(typeof rec.year === "string" || typeof rec.year === "number"
            ? { year: rec.year }
            : {}),
          ...(typeof rec.doi === "string" ? { doi: rec.doi } : {}),
          ...(typeof rec.arxivId === "string" ? { arxivId: rec.arxivId } : {}),
          ...(typeof rec.isbn === "string" ? { isbn: rec.isbn } : {}),
          ...(typeof rec.raw === "string" ? { raw: rec.raw } : {}),
        };
      });

      const allLibraries = optBool(args, "allLibraries", false);
      const includeReadiness = optBool(args, "includeReadiness", true);
      const libraryIDs = allLibraries
        ? (Zotero.Libraries.getAll() || []).map((l) => l.libraryID)
        : [resolveLibraryID(args)];

      const itemByComposite = new Map<string, Zotero.Item>();
      const candidates: LibraryCandidate[] = [];

      for (const libID of libraryIDs) {
        const all = await Zotero.Items.getAll(libID, true, false);
        for (const item of all) {
          if (!item || (item as any).deleted || !item.isRegularItem?.()) {
            continue;
          }
          const comp = `${item.libraryID}/${item.key}`;
          itemByComposite.set(comp, item);
          candidates.push({
            itemKey: item.key,
            libraryID: item.libraryID,
            title: safeField(item, "title"),
            creators: formatCreators(item),
            year: extractYear(safeField(item, "date")),
            doi: safeField(item, "DOI") || undefined,
            isbn: safeField(item, "ISBN") || undefined,
            url: safeField(item, "url") || undefined,
            extra: safeField(item, "extra") || undefined,
          });
        }
      }

      const batch = matchReferencesBatch(queries, candidates);

      if (includeReadiness) {
        const readinessCache = new Map<
          string,
          { hasPdf: boolean; glossaBodyReady: boolean }
        >();
        const enrich = async (summary?: {
          libraryID: number;
          itemKey: string;
          hasPdf?: boolean;
          glossaBodyReady?: boolean;
        }) => {
          if (!summary) return;
          const comp = `${summary.libraryID}/${summary.itemKey}`;
          let cached = readinessCache.get(comp);
          if (!cached) {
            const zItem = itemByComposite.get(comp);
            if (!zItem) return;
            cached = await itemReadiness(zItem, deps);
            readinessCache.set(comp, cached);
          }
          summary.hasPdf = cached.hasPdf;
          summary.glossaBodyReady = cached.glossaBodyReady;
        };

        for (const row of batch.results) {
          if (row.match) await enrich(row.match);
          if (row.candidates) {
            for (const c of row.candidates) await enrich(c);
          }
        }
      }

      if (ctx?.mode === "research") {
        return jsonToolResult({
          summary: batch.summary,
          results: batch.results.map(
            ({ index, refId, confidence, matched, match, candidates }) => ({
              index,
              refId,
              matched,
              confidence,
              ...(match
                ? {
                    itemKey: match.itemKey,
                    libraryID: match.libraryID,
                    hasPdf: match.hasPdf,
                    glossaBodyReady: match.glossaBodyReady,
                    ...(confidence === "high" || confidence === "medium"
                      ? { title: match.title }
                      : {}),
                  }
                : {}),
              candidates,
            }),
          ),
        });
      }
      return jsonToolResult(
        {
          libraryIDs,
          libraryItemCount: candidates.length,
          summary: batch.summary,
          results: batch.results,
        },
        {
          total: batch.summary.total,
          matched: batch.summary.matchedCount,
          uncertain: batch.summary.uncertainCount,
          unmatched: batch.summary.unmatchedCount,
        },
      );
    },
  };

  return [
    librariesList,
    itemsSearch,
    itemGet,
    itemContent,
    fulltextSearch,
    collectionsList,
    collectionGet,
    annotationsQuery,
    citationStylesList,
    citationFormat,
    bibliographyExport,
    referencesMatch,
  ];
}

async function searchItemFulltext(
  item: Zotero.Item,
  query: string,
  deps: ReadToolDeps,
  options: {
    caseSensitive: boolean;
    contextLength: number;
    maxMatches: number;
  },
): Promise<{
  source: "glossa-markdown" | "zotero-fulltext" | "note";
  snippets: string[];
  matchCount: number;
} | null> {
  for (const pdf of getPdfAttachmentsForItem(item)) {
    const prepared = await deps.readBodyForContext(pdf);
    if (prepared && prepared.fresh !== false && prepared.markdown.trim()) {
      const hit = extractSnippets(prepared.markdown, query, options);
      if (hit.matchCount > 0) {
        return { source: "glossa-markdown", ...hit };
      }
      continue;
    }
    const cached = await deps.readZoteroFulltextCache(pdf);
    if (cached) {
      const hit = extractSnippets(cached, query, options);
      if (hit.matchCount > 0) {
        return { source: "zotero-fulltext", ...hit };
      }
    }
  }

  if (item.isRegularItem?.()) {
    for (const note of getChildItems(item.getNotes?.())) {
      const plain = stripHtmlToText(note.getNote?.() || "");
      const hit = extractSnippets(plain, query, options);
      if (hit.matchCount > 0) {
        return { source: "note", ...hit };
      }
    }
  }

  return null;
}
