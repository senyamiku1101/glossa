/**
 * Phase 3 Glossa-exclusive MCP tools (10 tools: 7 read-only + 3 gated under
 * `mcp.write.glossa`):
 *
 * Read-only:
 * - body_get: Paginated clean Glossa Markdown body, quality metadata & outline
 * - body_search: Search within a paper with page and heading anchors
 * - body_blocks: Structured blocks (figure/table/equation/heading) + native MCP
 *                multimodal `image` content blocks from `blocks.json`
 * - body_tasks: PaddleOCR / MinerU background conversion queue state
 * - sessions_query: Read & search Glossa per-paper conversation histories
 * - glossary_query: List, search, or locally match personal terminology glossary
 * - board_list: Read pinned sticky-note board cards across papers
 *
 * Write (`mcp.write.glossa`, default OFF):
 * - body_convert: Enqueue (capped), cancel, retry, or delete Markdown bodies
 * - glossary_write: Upsert or remove personal terminology entries
 * - board_write: Pin new cards to or remove cards from the sticky-note board
 */
import type { BoardEntry, BoardMode, BoardStatus } from "../../utils/board";
import {
  glossaryKey,
  prepareTerm,
  type GlossaryTerm,
} from "../../utils/glossary";
import {
  parseSessionFile,
  sessionTitle,
  type SessionRecord,
} from "../../utils/history";
import {
  McpToolError,
  jsonToolResult,
  type McpContentBlock,
  type McpToolDef,
} from "../../utils/mcpProtocol";
import { searchPaperBody, sliceRawPdfText } from "../../utils/bodySearch";
import { getPDFPlainText } from "../pdf";
import { conversationsDir, io, paths } from "../../utils/paths";
import { board, type BoardAddInput } from "../board";
import { conversations } from "../conversations";
import { glossary } from "../glossary";
import { sniffImageMime } from "../markdownPrep/paddleAssets";
import {
  cancel as cancelQueueTask,
  deleteBodyForPDF as deleteQueueBodyForPDF,
  enqueueItems as enqueueQueueItems,
  getStates as getQueueStates,
  isBusy as isQueueBusy,
  retryItem as retryQueueItem,
} from "../markdownPrep/queue";
import { readSettings as readMarkdownSettings } from "../markdownPrep/settings";
import {
  readBodyForContext,
  readPreparedAsset,
  readPreparedLayout,
  type PreparedLayout,
} from "../markdownPrep/store";
import type { BlockLoc, PrepState } from "../markdownPrep/types";
import {
  assertLibraryWritable,
  extractSnippets,
  optBool,
  optInt,
  optString,
  optStringArray,
  paginationArgs,
  reqString,
  reqStringArray,
  resolveLibraryID,
  safeField,
  sliceMarkdownByPages,
  truncateText,
} from "./helpers";

export type GlossaToolDeps = {
  readBodyForContext: typeof readBodyForContext;
  readPreparedLayout: typeof readPreparedLayout;
  readPreparedAsset: typeof readPreparedAsset;
  readZoteroFulltextCache: (attachment: Zotero.Item) => Promise<string>;
  getPDFPlainText: typeof getPDFPlainText;
  getQueueStates: typeof getQueueStates;
  isQueueBusy: typeof isQueueBusy;
  enqueueItems: typeof enqueueQueueItems;
  cancelTask: typeof cancelQueueTask;
  retryItem: typeof retryQueueItem;
  deleteBodyForPDF: typeof deleteQueueBodyForPDF;
  readMarkdownSettings: typeof readMarkdownSettings;
  ensureConversationLoaded: (
    key: string,
    label: string,
  ) => Promise<{
    key: string;
    label: string;
    activeId: string;
    sessions: SessionRecord[];
    storageError?: boolean;
  }>;
  listConversationFiles: () => Promise<
    Array<{ filename: string; raw: string; label?: string }>
  >;
  glossaryEnsureLoaded: () => Promise<void>;
  glossaryList: (query?: string) => GlossaryTerm[];
  glossaryMatch: (text: string) => Promise<GlossaryTerm[]>;
  glossarySave: (term: GlossaryTerm, previousSource?: string) => Promise<void>;
  glossarySaveBatch?: (
    entries: ReadonlyArray<{ term: GlossaryTerm; previousSource?: string }>,
  ) => Promise<GlossaryTerm[]>;
  glossaryRemove: (source: string) => Promise<void>;
  boardEnsureLoaded: () => Promise<void>;
  boardList: () => BoardEntry[];
  boardAdd: (input: BoardAddInput) => Promise<"added" | "duplicate">;
  boardRemove: (id: string) => Promise<void>;
};

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MAX_ENQUEUE_PDFS = 20;
const DEFAULT_MAX_IMAGES = 4;
const HARD_MAX_IMAGES = 6;
const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const HARD_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    parts.push(
      BASE64_ALPHABET[(n >> 18) & 63],
      BASE64_ALPHABET[(n >> 12) & 63],
      has1 ? BASE64_ALPHABET[(n >> 6) & 63] : "=",
      has2 ? BASE64_ALPHABET[n & 63] : "=",
    );
  }
  return parts.join("");
}

export type OutlineEntry = {
  level: number;
  title: string;
  page?: number;
};

const PAGE_COMMENT_LINE_RE =
  /^\s*<!--\s*page\s+(\d+)(?:\s*\(printed\s+([^)]+)\))?\s*-->\s*$/i;
const HEADING_LINE_RE = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/;
const MARKDOWN_IMG_RE =
  /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\s*\)|<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;

function isLocalAssetLink(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (/^(?:https?:|data:|file:)/i.test(s)) return false;
  if (s.includes("..")) return false;
  return true;
}

function extractImageLinks(text: string): string[] {
  const links: string[] = [];
  MARKDOWN_IMG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_IMG_RE.exec(text)) !== null) {
    const raw = (match[1] || match[2] || match[3] || "").trim();
    if (isLocalAssetLink(raw)) links.push(raw);
  }
  return links;
}

/**
 * Resolve a block's visual asset path even on multi-figure PaddleOCR pages
 * where `blocks.json` leaves `block.assetPath` unset while the page Markdown
 * retains all relative image links in reading order.
 */
function buildBlockAssetResolver(layout: PreparedLayout) {
  const pageLinksCache = new Map<number, string[]>();
  const pageImageOrdinals = new Map<number, number>();
  const perPageCount = new Map<number, number>();

  for (let i = 0; i < layout.blocks.length; i++) {
    const b = layout.blocks[i];
    if (b.type !== "image") continue;
    const ord = perPageCount.get(b.pageIndex) ?? 0;
    pageImageOrdinals.set(i, ord);
    perPageCount.set(b.pageIndex, ord + 1);
  }

  return (index: number): string | undefined => {
    const block = layout.blocks[index];
    if (!block) return undefined;
    if (block.assetPath?.trim()) return block.assetPath.trim();
    if (block.type !== "image" && block.type !== "table") return undefined;

    if (block.mdEnd > block.mdStart && block.mdEnd <= layout.markdown.length) {
      const sliceLinks = extractImageLinks(
        layout.markdown.slice(block.mdStart, block.mdEnd),
      );
      if (sliceLinks[0]) return sliceLinks[0];
    }

    if (block.type !== "image") return undefined;
    const pageNum = block.pageIndex + 1;
    let pageLinks = pageLinksCache.get(pageNum);
    if (!pageLinks) {
      const sliced = sliceMarkdownByPages(layout.markdown, pageNum, pageNum);
      pageLinks = extractImageLinks(sliced.text);
      pageLinksCache.set(pageNum, pageLinks);
    }
    const ord = pageImageOrdinals.get(index);
    if (ord !== undefined && ord < pageLinks.length) {
      return pageLinks[ord];
    }
    return undefined;
  };
}

/** Extract Markdown headings with 1-based page numbers from prepared Markdown. */
export function extractMarkdownOutline(markdown: string): OutlineEntry[] {
  const outline: OutlineEntry[] = [];
  let currentPage: number | undefined;
  let inFence = false;

  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const pageMatch = PAGE_COMMENT_LINE_RE.exec(line);
    if (pageMatch) {
      const p = Number(pageMatch[1]);
      if (Number.isInteger(p) && p >= 1) currentPage = p;
      continue;
    }
    const hMatch = HEADING_LINE_RE.exec(line);
    if (hMatch) {
      const title = hMatch[2].replace(/\s+/g, " ").trim();
      if (title) {
        outline.push({
          level: hMatch[1].length,
          title: title.slice(0, 200),
          ...(currentPage !== undefined ? { page: currentPage } : {}),
        });
      }
    }
  }
  return outline;
}

async function defaultListConversationFiles(): Promise<
  Array<{ filename: string; raw: string; label?: string }>
> {
  const dir = conversationsDir();
  if (!(await io().exists(dir))) return [];
  const children = await io().getChildren(dir);
  const out: Array<{ filename: string; raw: string; label?: string }> = [];
  for (const fullPath of children) {
    const filename = paths().filename(fullPath);
    if (!filename.endsWith(".json") || filename.endsWith(".v1.bak")) continue;
    try {
      const raw = await io().readUTF8(fullPath);
      let label: string | undefined;
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.label === "string") label = parsed.label;
      } catch {
        // Handled by parseSessionFile downstream.
      }
      out.push({ filename, raw, label });
    } catch {
      // Skip unreadable file.
    }
  }
  return out;
}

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

function defaultDeps(): GlossaToolDeps {
  return {
    readBodyForContext,
    readPreparedLayout,
    readPreparedAsset,
    readZoteroFulltextCache: defaultReadZoteroFulltextCache,
    getPDFPlainText,
    getQueueStates,
    isQueueBusy,
    enqueueItems: enqueueQueueItems,
    cancelTask: cancelQueueTask,
    retryItem: retryQueueItem,
    deleteBodyForPDF: deleteQueueBodyForPDF,
    readMarkdownSettings,
    ensureConversationLoaded: (key, label) =>
      conversations.ensureLoaded(key, label),
    listConversationFiles: defaultListConversationFiles,
    glossaryEnsureLoaded: () => glossary.ensureLoaded(),
    glossaryList: (q) => glossary.list(q),
    glossaryMatch: async (text) => (await glossary.snapshot()).match(text),
    glossarySave: (term, prev) => glossary.save(term, prev),
    glossarySaveBatch: (entries) => glossary.saveBatch(entries),
    glossaryRemove: (source) => glossary.remove(source),
    boardEnsureLoaded: () => board.ensureLoaded(),
    boardList: () => board.list(),
    boardAdd: (input) => board.add(input),
    boardRemove: (id) => board.remove(id),
  };
}

function getChildItems(ids: number[] | undefined): Zotero.Item[] {
  if (!ids || ids.length === 0) return [];
  const loaded = Zotero.Items.get(ids);
  return (Array.isArray(loaded) ? loaded : []).filter(
    (it) => it && !(it as any).deleted,
  );
}

async function resolveTargetPdf(
  libraryID: number,
  itemKey?: string,
  attachmentKey?: string,
): Promise<{ item: Zotero.Item; pdf: Zotero.Item }> {
  const key = attachmentKey || itemKey;
  if (!key) {
    throw new McpToolError(
      "INVALID_PARAMS",
      'Provide either "itemKey" or "attachmentKey".',
    );
  }
  const target = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
  if (!target || (target as any).deleted) {
    throw new McpToolError("NOT_FOUND", `Item not found: ${key}`);
  }
  if (target.isPDFAttachment?.()) {
    return { item: target.parentItem || target, pdf: target };
  }
  if (target.isRegularItem?.()) {
    const pdfs = getChildItems(target.getAttachments?.()).filter((att) =>
      att.isPDFAttachment?.(),
    );
    if (pdfs.length === 0) {
      throw new McpToolError(
        "NOT_FOUND",
        `Item "${key}" has no PDF attachment.`,
      );
    }
    return { item: target, pdf: pdfs[0] };
  }
  throw new McpToolError(
    "INVALID_PARAMS",
    `Item "${key}" is a ${target.itemType}; expected a regular item or PDF attachment.`,
  );
}

function parseConversationFilename(
  filename: string,
): { scope: "user" | "group"; groupID?: number; itemKey: string } | undefined {
  const userMatch = /^u_(.+)\.json$/.exec(filename);
  if (userMatch) return { scope: "user", itemKey: userMatch[1] };
  const groupMatch = /^g(\d+)_(.+)\.json$/.exec(filename);
  if (groupMatch) {
    return {
      scope: "group",
      groupID: Number(groupMatch[1]),
      itemKey: groupMatch[2],
    };
  }
  return undefined;
}

function normalizeCompositeItemKey(rawKey: string, libraryID: number): string {
  return rawKey.includes("/") ? rawKey : `${libraryID}/${rawKey}`;
}

function normalizeBlockFilterType(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower === "figure" ? "image" : lower;
}

function resolveAdjacentCaption(
  blocks: readonly BlockLoc[],
  index: number,
): string | undefined {
  const block = blocks[index];
  if (block.caption?.trim()) return block.caption.trim();
  if (block.type !== "image" && block.type !== "table") return undefined;
  const page = block.pageIndex;
  const next = blocks[index + 1];
  if (next && next.type === "caption" && next.pageIndex === page && next.text) {
    return next.text.trim();
  }
  const prev = blocks[index - 1];
  if (prev && prev.type === "caption" && prev.pageIndex === page && prev.text) {
    return prev.text.trim();
  }
  return undefined;
}

function serializePrepState(row: PrepState): Record<string, unknown> {
  return {
    key: row.key,
    attachmentKey: row.attachmentKey,
    ...(row.parentKey ? { parentKey: row.parentKey } : {}),
    libraryID: row.libraryID,
    ...(row.title ? { title: row.title } : {}),
    ...(row.source?.filename ? { filename: row.source.filename } : {}),
    status: row.status,
    ...(row.parserId ? { parser: row.parserId } : {}),
    ...(row.hostedAttachmentKey
      ? { hostedAttachmentKey: row.hostedAttachmentKey }
      : {}),
    ...(row.pageCount !== undefined ? { pageCount: row.pageCount } : {}),
    ...(row.progress ? { progress: row.progress } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.detail ? { detail: row.detail } : {}),
    attempts: row.attempts,
    ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
  };
}

export function createGlossaTools(
  overrides: Partial<GlossaToolDeps> = {},
): McpToolDef[] {
  const deps: GlossaToolDeps = {
    ...defaultDeps(),
    ...(overrides.glossarySave && !overrides.glossarySaveBatch
      ? { glossarySaveBatch: undefined }
      : {}),
    ...overrides,
  };

  // =========================================================================
  // 1. body_get (read-only)
  // =========================================================================

  const bodyGet: McpToolDef = {
    name: "body_get",
    description:
      "Read a paper's Glossa prepared Markdown body (PaddleOCR/MinerU) with quality metadata, extracted heading outline, and optional 1-based page slicing or tail reading (useful for References). Automatically falls back to raw Zotero PDF text when Markdown is not yet prepared. Set includeMarkdown=false to inspect metadata and section outline cheaply first.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        itemKey: {
          type: "string",
          description: "Regular item or PDF attachment key.",
        },
        attachmentKey: {
          type: "string",
          description: "Optional explicit PDF attachment key.",
        },
        libraryID: { type: "integer", minimum: 1 },
        pageStart: { type: "integer", minimum: 1 },
        pageEnd: { type: "integer", minimum: 1 },
        tail: {
          type: "boolean",
          description:
            "Read the trailing pages/portion of the document (e.g. References section) when pageStart/pageEnd are omitted (default: false).",
        },
        includeOutline: {
          type: "boolean",
          description:
            "Extract Markdown heading outline with page numbers (default: true).",
        },
        includeMarkdown: {
          type: "boolean",
          description: "Include Markdown text body (default: true).",
        },
        maxChars: { type: "integer", minimum: 200, maximum: 300000 },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const libraryID = resolveLibraryID(args);
      const { item, pdf } = await resolveTargetPdf(
        libraryID,
        optString(args, "itemKey"),
        optString(args, "attachmentKey"),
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
          "pageStart cannot exceed pageEnd.",
        );
      }
      const tail = optBool(args, "tail", false);
      const includeOutline = optBool(args, "includeOutline", true);
      const includeMarkdown = optBool(args, "includeMarkdown", true);
      const maxChars = optInt(args, "maxChars", 60_000, 200, 300_000);
      const fromEnd = tail && pageStart === undefined && pageEnd === undefined;
      const offset = ctx?.mode === "research" ? optInt(args, "offset", 0) : 0;
      if (offset && (fromEnd || !includeMarkdown)) {
        throw new McpToolError(
          "INVALID_PARAMS",
          "offset requires a forward text read.",
        );
      }
      const bound = (text: string) => {
        if (!includeMarkdown) return {};
        const bounded = truncateText(text.slice(offset), maxChars);
        // With a small budget the first part of the last five pages may not
        // contain the actual end of the paper. Keep the trailing characters.
        if (ctx?.mode === "research" && fromEnd && bounded.truncated) {
          bounded.text = text.slice(-maxChars);
        }
        return {
          markdown: bounded.text,
          truncated: bounded.truncated,
          originalLength: text.length,
          returnedLength: bounded.returnedLength,
          ...(ctx?.mode === "research" && !fromEnd && bounded.truncated
            ? { nextOffset: offset + bounded.returnedLength }
            : {}),
        };
      };

      const body = await deps.readBodyForContext(pdf);
      if (!body || body.fresh === false || !body.markdown.trim()) {
        let rawText: string;
        try {
          rawText = (await deps.readZoteroFulltextCache(pdf)).trim();
          if (!rawText) {
            rawText = (await deps.getPDFPlainText(pdf)).trim();
          }
        } catch {
          rawText = "";
        }
        if (!rawText) {
          throw new McpToolError(
            "NOT_FOUND",
            `No prepared Glossa Markdown body found for PDF "${pdf.key}".`,
            "Convert the PDF in Zotero or check that its text is indexed.",
          );
        }
        const rawSliced = sliceRawPdfText(rawText, {
          pageStart,
          pageEnd,
          tail: fromEnd,
          maxChars,
        });
        return jsonToolResult({
          itemKey: item.key,
          pdfKey: pdf.key,
          title: safeField(item, "title"),
          filename: (pdf as any).attachmentFilename || safeField(pdf, "title"),
          source: "zotero-pdf",
          meta: {
            parser: "zotero-pdf-fallback",
            status: body?.fresh === false ? "stale" : "not-converted",
            pageCount: rawSliced.pageCount,
          },
          ...(rawSliced.returnedPages
            ? { returnedPages: rawSliced.returnedPages }
            : {}),
          ...bound(rawSliced.text),
        });
      }
      const outline = includeOutline
        ? extractMarkdownOutline(body.markdown)
        : undefined;

      let effectiveStart = pageStart;
      let effectiveEnd = pageEnd;
      if (fromEnd) {
        const totalPages =
          body.meta.pageCount || sliceMarkdownByPages(body.markdown).pageCount;
        if (totalPages > 0) {
          effectiveStart = Math.max(1, totalPages - 4);
          effectiveEnd = totalPages;
        }
      }

      const sliced = sliceMarkdownByPages(
        body.markdown,
        effectiveStart,
        effectiveEnd,
      );
      return jsonToolResult({
        itemKey: item.key,
        pdfKey: pdf.key,
        ...(body.attachment?.key
          ? { hostedAttachmentKey: body.attachment.key }
          : {}),
        title: safeField(item, "title"),
        filename: (pdf as any).attachmentFilename || safeField(pdf, "title"),
        source: "glossa-markdown",
        meta: {
          parser: body.meta.parser,
          ...(body.meta.modelVersion
            ? { modelVersion: body.meta.modelVersion }
            : {}),
          status: body.meta.status,
          quality: body.meta.quality,
          pageCount: body.meta.pageCount || sliced.pageCount,
          assetMode: body.meta.assetMode,
          generatedAt: body.meta.generatedAt,
          fresh: body.fresh,
          userModified: body.userModified,
        },
        ...(outline ? { outline } : {}),
        ...(sliced.returnedPages
          ? { returnedPages: sliced.returnedPages }
          : {}),
        ...bound(sliced.text),
      });
    },
  };

  // =========================================================================
  // 1b. body_search (read-only intra-paper search with page & heading anchors)
  // =========================================================================

  const bodySearch: McpToolDef = {
    name: "body_search",
    description:
      "Search inside a single paper's full text (prefers Glossa prepared Markdown, falls back to Zotero PDF text) and return all relevant occurrences annotated with 1-based page numbers, enclosing section headings, and context snippets. Ideal for tracing every discussion of a concept, variable, method, or figure across the paper.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        itemKey: {
          type: "string",
          description: "Regular item or PDF attachment key.",
        },
        attachmentKey: {
          type: "string",
          description: "Optional explicit PDF attachment key.",
        },
        libraryID: { type: "integer", minimum: 1 },
        query: {
          type: "string",
          description: "Search phrase or regex pattern.",
        },
        queries: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of multiple terms/aliases to match (combined with query if both given).",
        },
        mode: {
          type: "string",
          enum: ["any", "all"],
          description:
            '"any" matches any term (default); "all" requires all terms in the same paragraph.',
        },
        regex: {
          type: "boolean",
          description: "Treat queries as regular expressions (default: false).",
        },
        caseSensitive: { type: "boolean" },
        pageStart: { type: "integer", minimum: 1 },
        pageEnd: { type: "integer", minimum: 1 },
        contextChars: {
          type: "integer",
          minimum: 60,
          maximum: 1200,
          description: "Context window characters per hit (default: 280).",
        },
        maxMatches: {
          type: "integer",
          minimum: 1,
          maximum: 60,
          description: "Maximum hits returned (default: 25, max: 60).",
        },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const { item, pdf } = await resolveTargetPdf(
        libraryID,
        optString(args, "itemKey"),
        optString(args, "attachmentKey"),
      );
      const single = optString(args, "query");
      const multi = optStringArray(args, "queries") || [];
      const queries = [...(single ? [single] : []), ...multi];
      if (queries.length === 0) {
        throw new McpToolError(
          "INVALID_PARAMS",
          'Provide "query" or a non-empty "queries" array.',
        );
      }
      const mode = (optString(args, "mode") || "any") as "any" | "all";
      if (mode !== "any" && mode !== "all") {
        throw new McpToolError(
          "INVALID_PARAMS",
          'mode must be "any" or "all".',
        );
      }
      const regex = optBool(args, "regex", false);
      const caseSensitive = optBool(args, "caseSensitive", false);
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
          "pageStart cannot exceed pageEnd.",
        );
      }
      const contextChars = optInt(args, "contextChars", 280, 60, 1200);
      const maxMatches = optInt(args, "maxMatches", 25, 1, 60);

      let source: "glossa-markdown" | "zotero-pdf" = "glossa-markdown";
      let fullText: string;
      const body = await deps.readBodyForContext(pdf);
      if (body && body.fresh !== false && body.markdown.trim()) {
        fullText = body.markdown;
      } else {
        source = "zotero-pdf";
        try {
          fullText = (await deps.readZoteroFulltextCache(pdf)).trim();
          if (!fullText) {
            fullText = (await deps.getPDFPlainText(pdf)).trim();
          }
        } catch {
          fullText = "";
        }
      }

      if (!fullText) {
        throw new McpToolError(
          "NOT_FOUND",
          `No searchable text found for PDF "${pdf.key}".`,
          "Convert the PDF to Markdown or ensure Zotero has indexed its text.",
        );
      }

      let result;
      try {
        result = searchPaperBody(fullText, {
          queries,
          mode,
          regex,
          caseSensitive,
          pageStart,
          pageEnd,
          contextChars,
          maxMatches,
        });
      } catch (error) {
        throw new McpToolError(
          "INVALID_PARAMS",
          error instanceof Error ? error.message : String(error),
        );
      }

      return jsonToolResult({
        itemKey: item.key,
        pdfKey: pdf.key,
        title: safeField(item, "title"),
        source,
        queries,
        mode,
        ...result,
      });
    },
  };

  // =========================================================================
  // 2. body_blocks (read-only, multimodal images from blocks.json)
  // =========================================================================

  const bodyBlocks: McpToolDef = {
    name: "body_blocks",
    description:
      "List or inspect structured layout blocks (figures, tables, display equations, headings, paragraphs) from Glossa's unified position map (`blocks.json`). Set includeImages=true to return native MCP multimodal image blocks for matching figures/tables.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        itemKey: {
          type: "string",
          description: "Regular item or PDF attachment key.",
        },
        attachmentKey: { type: "string" },
        libraryID: { type: "integer", minimum: 1 },
        types: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "figure",
              "image",
              "table",
              "equation",
              "heading",
              "caption",
              "paragraph",
              "list",
              "listitem",
              "blockquote",
              "preformatted",
              "note",
            ],
          },
          description:
            'Filter block types (e.g. ["figure","table","equation"]). "figure" is an alias for "image".',
        },
        pageStart: { type: "integer", minimum: 1 },
        pageEnd: { type: "integer", minimum: 1 },
        query: {
          type: "string",
          description:
            "Optional case-insensitive filter across caption, text, and assetPath.",
        },
        blockIndices: {
          type: "array",
          items: { type: "integer", minimum: 0 },
          description: "Optional exact 0-based block indices to retrieve.",
        },
        includeImages: {
          type: "boolean",
          description:
            "Attach native MCP image blocks for matching figure/table assets (default: false).",
        },
        maxImages: {
          type: "integer",
          minimum: 1,
          maximum: HARD_MAX_IMAGES,
          description: `Max image attachments per call (default: ${DEFAULT_MAX_IMAGES}, max: ${HARD_MAX_IMAGES}).`,
        },
        maxImageBytes: {
          type: "integer",
          minimum: 1024,
          maximum: HARD_MAX_IMAGE_BYTES,
        },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const libraryID = resolveLibraryID(args);
      const { item, pdf } = await resolveTargetPdf(
        libraryID,
        optString(args, "itemKey"),
        optString(args, "attachmentKey"),
      );
      // Some clients populate unused filters with []. Only non-empty sets
      // narrow the result or request the longer exact-index preview.
      const typeSet = new Set(
        optStringArray(args, "types")?.map(normalizeBlockFilterType),
      );
      const pageStart =
        args["pageStart"] !== undefined
          ? optInt(args, "pageStart", 1, 1, 10_000)
          : undefined;
      const pageEnd =
        args["pageEnd"] !== undefined
          ? optInt(args, "pageEnd", 1, 1, 10_000)
          : undefined;
      const query = optString(args, "query")?.toLowerCase();
      const rawIndices = args["blockIndices"];
      const indexSet = new Set<number>();
      if (rawIndices !== undefined && rawIndices !== null) {
        if (!Array.isArray(rawIndices)) {
          throw new McpToolError(
            "INVALID_PARAMS",
            '"blockIndices" must be an array of non-negative integers.',
          );
        }
        for (const v of rawIndices) {
          if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
            throw new McpToolError(
              "INVALID_PARAMS",
              '"blockIndices" entries must be non-negative integers.',
            );
          }
          indexSet.add(v);
        }
      }

      const includeImages = optBool(args, "includeImages", false);
      const maxImages = optInt(
        args,
        "maxImages",
        DEFAULT_MAX_IMAGES,
        1,
        HARD_MAX_IMAGES,
      );
      const maxImageBytes = optInt(
        args,
        "maxImageBytes",
        DEFAULT_MAX_IMAGE_BYTES,
        1024,
        HARD_MAX_IMAGE_BYTES,
      );
      const { limit, offset } = paginationArgs(args, 40, 200);

      const layout: PreparedLayout | undefined =
        await deps.readPreparedLayout(pdf);
      if (!layout) {
        throw new McpToolError(
          "NOT_FOUND",
          `No prepared layout map found for PDF "${pdf.key}".`,
          "Convert the PDF via PaddleOCR or MinerU first.",
        );
      }

      const resolveAssetPath = buildBlockAssetResolver(layout);
      const matched: Array<{
        index: number;
        block: BlockLoc;
        caption?: string;
        assetPath?: string;
      }> = [];

      for (let i = 0; i < layout.blocks.length; i++) {
        const block = layout.blocks[i];
        const pageNum = block.pageIndex + 1;
        if (indexSet.size && !indexSet.has(i)) continue;
        if (typeSet.size && !typeSet.has(block.type)) continue;
        if (pageStart !== undefined && pageNum < pageStart) continue;
        if (pageEnd !== undefined && pageNum > pageEnd) continue;
        const caption = resolveAdjacentCaption(layout.blocks, i);
        const assetPath = resolveAssetPath(i);
        if (query) {
          const hay = [caption, block.text, assetPath]
            .filter(Boolean)
            .join("\n")
            .toLowerCase();
          if (!hay.includes(query)) continue;
        }
        matched.push({ index: i, block, caption, assetPath });
      }

      const pageSlice = matched.slice(offset, offset + limit);
      const imageBlocks: McpContentBlock[] = [];
      let skippedImages = 0;

      const compact = ctx?.mode === "research";
      const textLimit = compact && indexSet.size === 0 ? 1000 : 4000;
      const serialized = [];
      for (const entry of pageSlice) {
        const { index, block, caption, assetPath } = entry;
        let imageBlockIndex: number | undefined;
        let imageSkippedReason: string | undefined;

        if (includeImages && assetPath) {
          if (imageBlocks.length >= maxImages) {
            skippedImages++;
            imageSkippedReason = `maxImages limit (${maxImages}) reached`;
          } else {
            const asset = await deps.readPreparedAsset(
              layout,
              assetPath,
              maxImageBytes,
            );
            if (asset?.oversizedBytes !== undefined) {
              skippedImages++;
              imageSkippedReason = `asset exceeds maxImageBytes (${asset.oversizedBytes} > ${maxImageBytes})`;
            } else if (!asset || !asset.bytes.byteLength) {
              skippedImages++;
              imageSkippedReason = "asset file not found";
            } else if (asset.bytes.byteLength > maxImageBytes) {
              skippedImages++;
              imageSkippedReason = `asset exceeds maxImageBytes (${asset.bytes.byteLength} > ${maxImageBytes})`;
            } else {
              const mime = sniffImageMime(asset.bytes) || asset.mime;
              imageBlockIndex = imageBlocks.length;
              imageBlocks.push({
                type: "image",
                mimeType: mime,
                data: bytesToBase64(asset.bytes),
              });
            }
          }
        }

        const displayKind = block.type === "image" ? "figure" : block.type;
        const text = block.text && truncateText(block.text, textLimit);
        serialized.push({
          index,
          kind: displayKind,
          ...(!compact ? { rawType: block.type } : {}),
          page: block.pageIndex + 1,
          ...(block.pageLabel ? { pageLabel: block.pageLabel } : {}),
          ...(caption ? { caption } : {}),
          ...(text ? { text: text.text } : {}),
          ...(compact && text && text.truncated ? { textTruncated: true } : {}),
          ...(!compact && assetPath ? { assetPath } : {}),
          hasImage: Boolean(assetPath),
          ...(imageBlockIndex !== undefined ? { imageBlockIndex } : {}),
          ...(imageSkippedReason ? { imageSkippedReason } : {}),
          ...(!compact && block.pageRects?.length
            ? {
                pageRects: block.pageRects,
                pageRectsSpace: block.pageRectsSpace || "page-fraction",
              }
            : {}),
        });
      }

      return jsonToolResult(
        {
          itemKey: item.key,
          pdfKey: pdf.key,
          totalBlocksInPaper: layout.blocks.length,
          attachedImageCount: imageBlocks.length,
          ...(skippedImages > 0 ? { skippedImageCount: skippedImages } : {}),
          blocks: serialized,
        },
        {
          total: matched.length,
          limit,
          offset,
          hasMore: offset + serialized.length < matched.length,
        },
        imageBlocks,
      );
    },
  };

  // =========================================================================
  // 3. body_tasks (read-only)
  // =========================================================================

  const bodyTasks: McpToolDef = {
    name: "body_tasks",
    description:
      "Inspect Glossa's PaddleOCR / MinerU background conversion queue, active progress, failure reasons, and recent task states.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        statuses: {
          type: "array",
          items: { type: "string" },
          description:
            'Optional status filter (e.g. ["running","queued","failed","done"]).',
        },
        itemKey: {
          type: "string",
          description: "Optional filter matching parentKey or attachmentKey.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const statuses = optStringArray(args, "statuses")?.map((s) =>
        s.toLowerCase(),
      );
      const itemKey = optString(args, "itemKey");
      const { limit, offset } = paginationArgs(args, 50, 200);

      const mdSettings = deps.readMarkdownSettings();
      const all = deps.getQueueStates();
      const summary: Record<string, number> = {};
      for (const row of all) {
        summary[row.status] = (summary[row.status] || 0) + 1;
      }

      const filtered = all.filter((row) => {
        if (
          statuses &&
          statuses.length > 0 &&
          !statuses.includes(row.status.toLowerCase())
        ) {
          return false;
        }
        if (
          itemKey &&
          row.attachmentKey !== itemKey &&
          row.parentKey !== itemKey &&
          row.key !== itemKey
        ) {
          return false;
        }
        return true;
      });

      const page = filtered
        .slice(offset, offset + limit)
        .map(serializePrepState);

      return jsonToolResult(
        {
          busy: deps.isQueueBusy(),
          enabled: mdSettings.enabled,
          provider: mdSettings.provider,
          autoOnImport: mdSettings.autoOnImport,
          summary,
          tasks: page,
        },
        {
          total: filtered.length,
          limit,
          offset,
          hasMore: offset + page.length < filtered.length,
        },
      );
    },
  };

  // =========================================================================
  // 4. body_convert (writeGroup: "glossa")
  // =========================================================================

  const bodyConvert: McpToolDef = {
    name: "body_convert",
    description:
      'Control Glossa\'s PaddleOCR / MinerU conversion queue: "enqueue" items or a collection (capped at 20 PDFs per call to protect cloud quota), "cancel" queued/running tasks, "retry" failed PDFs, or "delete_body" to move generated Markdown attachments to Zotero Trash.',
    writeGroup: "glossa",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["enqueue", "cancel", "retry", "delete_body"],
        },
        libraryID: { type: "integer", minimum: 1 },
        itemKeys: {
          type: "array",
          items: { type: "string" },
          description: "Regular item or PDF attachment keys.",
        },
        collectionKey: {
          type: "string",
          description: 'Optional collection key when action is "enqueue".',
        },
        taskKeys: {
          type: "array",
          items: { type: "string" },
          description:
            'Queue task keys (`libraryID/attachmentKey`) when action is "cancel".',
        },
        force: {
          type: "boolean",
          description:
            "Re-parse even if a fresh or user-edited body already exists (default: false).",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async handler(args) {
      const action = reqString(args, "action");
      const libraryID = resolveLibraryID(args);

      if (action === "cancel") {
        const taskKeys = optStringArray(args, "taskKeys") || [];
        const itemKeys = optStringArray(args, "itemKeys") || [];
        const targets = [
          ...taskKeys,
          ...itemKeys.map((k) => normalizeCompositeItemKey(k, libraryID)),
        ];
        if (targets.length === 0) {
          throw new McpToolError(
            "INVALID_PARAMS",
            'Provide "taskKeys" or "itemKeys" for action="cancel".',
          );
        }
        const cancelled: string[] = [];
        const notActive: string[] = [];
        for (const key of [...new Set(targets)]) {
          if (deps.cancelTask(key)) cancelled.push(key);
          else notActive.push(key);
        }
        return jsonToolResult({ action: "cancel", cancelled, notActive });
      }

      assertLibraryWritable(libraryID);

      if (action === "enqueue") {
        const itemKeys = optStringArray(args, "itemKeys") || [];
        const collectionKey = optString(args, "collectionKey");
        const force = optBool(args, "force", false);
        if (itemKeys.length === 0 && !collectionKey) {
          throw new McpToolError(
            "INVALID_PARAMS",
            'Provide "itemKeys" and/or "collectionKey" for action="enqueue".',
          );
        }

        const targets: Zotero.Item[] = [];
        const missingKeys: string[] = [];
        const seenIds = new Set<number>();
        const pushItem = (it: Zotero.Item) => {
          if (!it || (it as any).deleted || seenIds.has(it.id)) return;
          seenIds.add(it.id);
          targets.push(it);
        };

        for (const key of itemKeys) {
          const it = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
          if (!it || (it as any).deleted) missingKeys.push(key);
          else pushItem(it);
        }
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
          const colItems = (col.getChildItems?.(false) as Zotero.Item[]) || [];
          for (const it of colItems) pushItem(it);
        }

        // Enforce per-call quota guard across resolved PDFs.
        const pdfSet = new Set<number>();
        const cappedItems: Zotero.Item[] = [];
        let truncatedCount = 0;
        for (const it of targets) {
          const pdfs = it.isPDFAttachment?.()
            ? [it]
            : it.isRegularItem?.()
              ? getChildItems(it.getAttachments?.()).filter((a) =>
                  a.isPDFAttachment?.(),
                )
              : [];
          if (pdfs.length === 0) continue;
          if (pdfSet.size + pdfs.length > MAX_ENQUEUE_PDFS) {
            truncatedCount += pdfs.length;
            continue;
          }
          for (const p of pdfs) pdfSet.add(p.id);
          cappedItems.push(it);
        }

        if (cappedItems.length === 0) {
          throw new McpToolError(
            "NOT_FOUND",
            "No PDF attachments found in the specified items or collection.",
          );
        }

        const summary = await deps.enqueueItems(cappedItems, { force });
        return jsonToolResult({
          action: "enqueue",
          libraryID,
          force,
          summary,
          ...(truncatedCount > 0
            ? {
                quotaCappedPdfCount: truncatedCount,
                maxPdfsPerCall: MAX_ENQUEUE_PDFS,
              }
            : {}),
          ...(missingKeys.length ? { missingKeys } : {}),
        });
      }

      if (action === "retry") {
        const itemKeys = reqStringArray(args, "itemKeys");
        const retried: string[] = [];
        const failed: Array<{ key: string; error: string }> = [];
        for (const key of itemKeys) {
          try {
            const { pdf } = await resolveTargetPdf(libraryID, key);
            if (await deps.retryItem(pdf)) retried.push(pdf.key);
            else failed.push({ key, error: "No task was queued for retry." });
          } catch (error) {
            failed.push({
              key,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return jsonToolResult({
          action: "retry",
          libraryID,
          retriedPdfKeys: retried,
          ...(failed.length ? { failed } : {}),
        });
      }

      if (action === "delete_body") {
        const itemKeys = reqStringArray(args, "itemKeys");
        const deleted: string[] = [];
        const notFound: string[] = [];
        for (const key of itemKeys) {
          const { pdf } = await resolveTargetPdf(libraryID, key);
          const removed = await deps.deleteBodyForPDF(pdf);
          if (removed) deleted.push(pdf.key);
          else notFound.push(pdf.key);
        }
        return jsonToolResult({
          action: "delete_body",
          libraryID,
          deletedPdfKeys: deleted,
          ...(notFound.length ? { noBodyFoundPdfKeys: notFound } : {}),
        });
      }

      throw new McpToolError(
        "INVALID_PARAMS",
        `Unknown body_convert action: ${action}`,
      );
    },
  };

  // =========================================================================
  // 5. sessions_query (read-only)
  // =========================================================================

  const sessionsQuery: McpToolDef = {
    name: "sessions_query",
    description:
      "List, read, or search Glossa's local per-paper AI conversation sessions. Provide itemKey to list a paper's sessions, add sessionId to read full Q&A turns, or omit itemKey to search across saved per-paper files (not global dock history).",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        itemKey: {
          type: "string",
          description:
            "Optional Zotero item key to inspect sessions for one paper.",
        },
        sessionId: {
          type: "string",
          description:
            "Specific session ID to return complete turns (requires itemKey).",
        },
        query: {
          type: "string",
          description:
            "Optional keyword search across session titles and turn contents.",
        },
        includeContext: {
          type: "boolean",
          description:
            "Include capped sent-context traces (`turn.source`) when reading a full session (default: false).",
        },
        libraryID: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      const itemKey = optString(args, "itemKey");
      const sessionId = optString(args, "sessionId");
      const query = optString(args, "query");
      const includeContext = optBool(args, "includeContext", false);
      const { limit, offset } = paginationArgs(args, 20, 100);

      if (sessionId && !itemKey) {
        throw new McpToolError(
          "INVALID_PARAMS",
          '"sessionId" requires "itemKey".',
        );
      }

      if (itemKey) {
        const compositeKey = normalizeCompositeItemKey(itemKey, libraryID);
        let label = "";
        try {
          const plainKey = itemKey.includes("/")
            ? itemKey.split("/").slice(1).join("/")
            : itemKey;
          const item = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID,
            plainKey,
          );
          if (item) label = safeField(item, "title");
        } catch {
          // Label lookup is best-effort.
        }
        const convo = await deps.ensureConversationLoaded(compositeKey, label);
        if (convo.storageError) {
          throw new McpToolError(
            "INTERNAL_ERROR",
            `Conversation storage file for "${compositeKey}" is damaged.`,
          );
        }

        if (sessionId) {
          const session = convo.sessions.find((s) => s.id === sessionId);
          if (!session) {
            throw new McpToolError(
              "NOT_FOUND",
              `Session "${sessionId}" not found for item "${itemKey}".`,
            );
          }
          return jsonToolResult({
            itemKey: compositeKey,
            label: convo.label || label,
            session: {
              id: session.id,
              title: session.title || sessionTitle(session.turns),
              createdAt: session.createdAt,
              updatedAt: session.updatedAt,
              turnCount: session.turns.length,
              turns: session.turns.map((turn) => ({
                role: turn.role,
                content: turn.content,
                ...(turn.display ? { display: turn.display } : {}),
                ...(includeContext && turn.source
                  ? { source: turn.source }
                  : {}),
                ...(turn.translation
                  ? {
                      translation: {
                        mode: turn.translation.mode,
                        status: turn.translation.status,
                        source: truncateText(turn.translation.source, 2000)
                          .text,
                        ...(turn.translation.translator
                          ? { translator: turn.translation.translator }
                          : {}),
                        ...(turn.translation.reviewer
                          ? { reviewer: turn.translation.reviewer }
                          : {}),
                      },
                    }
                  : {}),
              })),
            },
          });
        }

        const qLower = query?.toLowerCase();
        const sessions = convo.sessions
          .filter((s) => {
            if (!qLower) return true;
            const hay = [
              s.title,
              ...s.turns.map((t) => `${t.display || ""}\n${t.content}`),
            ]
              .join("\n")
              .toLowerCase();
            return hay.includes(qLower);
          })
          .map((s) => ({
            id: s.id,
            title: s.title || sessionTitle(s.turns),
            active: s.id === convo.activeId,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            turnCount: s.turns.length,
            preview:
              s.turns.length > 0
                ? truncateText(
                    s.turns[s.turns.length - 1].display ??
                      s.turns[s.turns.length - 1].content,
                    240,
                  ).text
                : "",
          }));

        const page = sessions.slice(offset, offset + limit);
        return jsonToolResult(
          {
            itemKey: compositeKey,
            label: convo.label || label,
            sessions: page,
          },
          {
            total: sessions.length,
            limit,
            offset,
            hasMore: offset + page.length < sessions.length,
          },
        );
      }

      // Cross-library listing / keyword search across saved conversation files.
      const files = await deps.listConversationFiles();
      const rows: Array<Record<string, unknown> & { updatedAt: string }> = [];

      for (const file of files) {
        const parsedName = parseConversationFilename(file.filename);
        if (!parsedName) continue;
        const parsedFile = parseSessionFile(file.raw);
        if (!parsedFile) continue;

        for (const session of parsedFile.sessions) {
          if (session.turns.length === 0) continue;
          const title = session.title || sessionTitle(session.turns);
          let snippets: string[] | undefined;
          if (query) {
            const fullText = [
              file.label || "",
              title,
              ...session.turns.map((t) => `${t.display || ""}\n${t.content}`),
            ].join("\n");
            const hit = extractSnippets(fullText, query, {
              caseSensitive: false,
              contextLength: 140,
              maxMatches: 2,
            });
            if (hit.matchCount === 0) continue;
            snippets = hit.snippets;
          }
          rows.push({
            itemKey: parsedName.itemKey,
            scope: parsedName.scope,
            ...(parsedName.groupID !== undefined
              ? { groupID: parsedName.groupID }
              : {}),
            ...(file.label ? { label: file.label } : {}),
            sessionId: session.id,
            title,
            turnCount: session.turns.length,
            updatedAt: session.updatedAt,
            ...(snippets ? { snippets } : {}),
          });
        }
      }

      rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const page = rows.slice(offset, offset + limit);
      return jsonToolResult(
        { ...(query ? { query } : {}), sessions: page },
        {
          total: rows.length,
          limit,
          offset,
          hasMore: offset + page.length < rows.length,
        },
      );
    },
  };

  // =========================================================================
  // 6. glossary_query (read-only) & 7. glossary_write (writeGroup: "glossa")
  // =========================================================================

  const glossaryQuery: McpToolDef = {
    name: "glossary_query",
    description:
      'Read Glossa\'s personal terminology glossary: "list" / search terms, or "match" to run Glossa\'s local matcher against an input passage and return only matching domain terms.',
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "match"] },
        query: {
          type: "string",
          description: 'Optional filter substring when action is "list".',
        },
        text: {
          type: "string",
          description:
            'Passage to match against the glossary (required when action is "match").',
        },
        limit: { type: "integer", minimum: 1, maximum: 500 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const action = optString(args, "action") || "list";
      if (action === "match") {
        const text = reqString(args, "text");
        const matched = await deps.glossaryMatch(text);
        return jsonToolResult(
          { matched },
          { matchCount: matched.length, textLength: text.length },
        );
      }
      if (action !== "list") {
        throw new McpToolError(
          "INVALID_PARAMS",
          `Unknown glossary_query action: ${action}`,
        );
      }
      await deps.glossaryEnsureLoaded();
      const query = optString(args, "query");
      const { limit, offset } = paginationArgs(args, 100, 500);
      const all = deps.glossaryList(query);
      const page = all.slice(offset, offset + limit);
      return jsonToolResult(
        { terms: page },
        {
          total: all.length,
          limit,
          offset,
          hasMore: offset + page.length < all.length,
        },
      );
    },
  };

  const glossaryWrite: McpToolDef = {
    name: "glossary_write",
    description:
      'Add/update ("upsert") or delete ("remove") entries in Glossa\'s local personal terminology glossary.',
    writeGroup: "glossa",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["upsert", "remove"] },
        terms: {
          type: "array",
          items: {
            type: "object",
            properties: {
              source: { type: "string" },
              target: { type: "string" },
              previousSource: { type: "string" },
            },
            required: ["source", "target"],
            additionalProperties: false,
          },
          description: 'Terms to save when action is "upsert".',
        },
        sources: {
          type: "array",
          items: { type: "string" },
          description: 'Source terms to delete when action is "remove".',
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async handler(args) {
      const action = reqString(args, "action");
      if (action === "upsert") {
        const raw = args["terms"];
        if (!Array.isArray(raw) || raw.length === 0) {
          throw new McpToolError(
            "INVALID_PARAMS",
            '"terms" must be a non-empty array for action="upsert".',
          );
        }
        if (raw.length > 100) {
          throw new McpToolError(
            "INVALID_PARAMS",
            "At most 100 glossary terms may be upserted per call.",
          );
        }
        // Reject malformed batches (including unsupported fields or length/key
        // violations) before persisting any earlier entries.
        const entries = raw.map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            throw new McpToolError(
              "INVALID_PARAMS",
              "Each glossary entry must be an object with source and target.",
            );
          }
          const rec = entry as Record<string, unknown>;
          for (const key of Object.keys(rec)) {
            if (
              key !== "source" &&
              key !== "target" &&
              key !== "previousSource"
            ) {
              throw new McpToolError(
                "INVALID_PARAMS",
                `Unsupported glossary term field "${key}". Only "source", "target", and optional "previousSource" are persisted.`,
              );
            }
          }
          const source = reqString(rec, "source");
          const target = reqString(rec, "target");
          const previousSource = optString(rec, "previousSource");
          const prepared = prepareTerm({ source, target });
          if (!prepared.ok) {
            throw new McpToolError(
              "INVALID_PARAMS",
              `Invalid glossary term "${source.slice(0, 40)}": source (max 200 chars) and target (max 500 chars) must be non-empty.`,
            );
          }
          if (previousSource !== undefined && !glossaryKey(previousSource)) {
            throw new McpToolError(
              "INVALID_PARAMS",
              `Invalid previousSource "${previousSource.slice(0, 40)}".`,
            );
          }
          return { term: prepared.term, previousSource };
        });
        if (deps.glossarySaveBatch) {
          const saved = await deps.glossarySaveBatch(entries);
          return jsonToolResult({
            action: "upsert",
            savedCount: saved.length,
            saved,
          });
        }
        for (const { term, previousSource } of entries) {
          await deps.glossarySave(term, previousSource);
        }
        return jsonToolResult({
          action: "upsert",
          savedCount: entries.length,
          saved: entries.map(({ term }) => term),
        });
      }

      if (action === "remove") {
        const sources = reqStringArray(args, "sources");
        for (const source of sources) {
          await deps.glossaryRemove(source);
        }
        return jsonToolResult({
          action: "remove",
          removedSources: sources,
        });
      }

      throw new McpToolError(
        "INVALID_PARAMS",
        `Unknown glossary_write action: ${action}`,
      );
    },
  };

  // =========================================================================
  // 8. board_list (read-only) & 9. board_write (writeGroup: "glossa")
  // =========================================================================

  const boardList: McpToolDef = {
    name: "board_list",
    description:
      "Read pinned cards on Glossa's cross-paper sticky-note board (translations, notes, and AI answers).",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        itemKey: {
          type: "string",
          description: "Optional filter to cards belonging to one paper.",
        },
        query: {
          type: "string",
          description:
            "Optional substring filter across title, source, and text.",
        },
        mode: {
          type: "string",
          enum: ["note", "quick", "collaborative", "review"],
        },
        includeSource: {
          type: "boolean",
          description: "Include original source excerpt (default: true).",
        },
        libraryID: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    async handler(args) {
      await deps.boardEnsureLoaded();
      const libraryID = resolveLibraryID(args);
      const rawItemKey = optString(args, "itemKey");
      const targetComposite = rawItemKey
        ? normalizeCompositeItemKey(rawItemKey, libraryID)
        : undefined;
      const query = optString(args, "query")?.toLowerCase();
      const mode = optString(args, "mode");
      const includeSource = optBool(args, "includeSource", true);
      const { limit, offset } = paginationArgs(args, 50, 50);

      const all = deps.boardList().filter((entry) => {
        if (targetComposite && entry.itemKey !== targetComposite) return false;
        if (mode && entry.mode !== mode) return false;
        if (query) {
          const hay = [entry.itemTitle, entry.source, entry.translation]
            .join("\n")
            .toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      });

      const page = all.slice(offset, offset + limit).map((entry) => ({
        id: entry.id,
        addedAt: entry.addedAt,
        itemKey: entry.itemKey,
        itemTitle: entry.itemTitle,
        mode: entry.mode,
        status: entry.status,
        text: entry.translation,
        ...(includeSource ? { source: entry.source } : {}),
        ...(entry.translator ? { translator: entry.translator } : {}),
        ...(entry.reviewer ? { reviewer: entry.reviewer } : {}),
      }));

      return jsonToolResult(
        { entries: page },
        {
          total: all.length,
          limit,
          offset,
          hasMore: offset + page.length < all.length,
        },
      );
    },
  };

  const boardWrite: McpToolDef = {
    name: "board_write",
    description:
      'Pin a new note/translation card onto Glossa\'s sticky-note board ("add") or remove specific cards by ID ("remove").',
    writeGroup: "glossa",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "remove"] },
        itemKey: {
          type: "string",
          description:
            'Zotero item key (or "libraryID/itemKey") for action="add".',
        },
        itemTitle: {
          type: "string",
          description:
            "Optional display title (auto-resolved from Zotero if omitted).",
        },
        text: {
          type: "string",
          description: 'Card body text (Markdown supported) for action="add".',
        },
        source: {
          type: "string",
          description: "Optional source excerpt or question.",
        },
        mode: {
          type: "string",
          enum: ["note", "quick", "collaborative", "review"],
          description: 'Card mode (default: "note").',
        },
        ids: {
          type: "array",
          items: { type: "string" },
          description: 'Board entry IDs to remove when action is "remove".',
        },
        libraryID: { type: "integer", minimum: 1 },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async handler(args) {
      const action = reqString(args, "action");
      if (action === "add") {
        const libraryID = resolveLibraryID(args);
        const rawKey = reqString(args, "itemKey");
        const compositeKey = normalizeCompositeItemKey(rawKey, libraryID);
        const text = reqString(args, "text");
        const mode = (optString(args, "mode") || "note") as BoardMode;
        if (
          mode !== "note" &&
          mode !== "quick" &&
          mode !== "collaborative" &&
          mode !== "review"
        ) {
          throw new McpToolError(
            "INVALID_PARAMS",
            'mode must be "note", "quick", "collaborative", or "review".',
          );
        }

        let itemTitle = optString(args, "itemTitle") || "";
        if (!itemTitle) {
          const plainKey = rawKey.includes("/")
            ? rawKey.split("/").slice(1).join("/")
            : rawKey;
          const item = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID,
            plainKey,
          );
          itemTitle = item ? safeField(item, "title") || plainKey : plainKey;
        }
        const source = optString(args, "source") || itemTitle;
        const status: BoardStatus = mode === "note" ? "reviewed" : "draft";

        const outcome = await deps.boardAdd({
          itemKey: compositeKey,
          itemTitle,
          translation: {
            mode,
            status,
            source,
          },
          text,
        });
        return jsonToolResult({
          action: "add",
          outcome,
          itemKey: compositeKey,
          itemTitle,
          mode,
        });
      }

      if (action === "remove") {
        const ids = reqStringArray(args, "ids");
        for (const id of ids) {
          await deps.boardRemove(id);
        }
        return jsonToolResult({ action: "remove", removedIds: ids });
      }

      throw new McpToolError(
        "INVALID_PARAMS",
        `Unknown board_write action: ${action}`,
      );
    },
  };

  return [
    bodyGet,
    bodySearch,
    bodyBlocks,
    bodyTasks,
    bodyConvert,
    sessionsQuery,
    glossaryQuery,
    glossaryWrite,
    boardList,
    boardWrite,
  ];
}
