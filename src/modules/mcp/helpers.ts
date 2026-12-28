/**
 * Shared argument validators, text utilities, and Zotero item/collection/
 * annotation serializers for Glossa's MCP tools.
 */
import { McpToolError } from "../../utils/mcpProtocol";
import { isHostedTitle } from "../markdownPrep/store";

export type DetailLevel = "compact" | "standard" | "full";

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 200;

export function optString(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new McpToolError("INVALID_PARAMS", `"${key}" must be a string.`);
  }
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

export function reqString(args: Record<string, unknown>, key: string): string {
  const value = optString(args, key);
  if (!value) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `Missing required string parameter "${key}".`,
    );
  }
  return value;
}

export function optBool(
  args: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") {
    throw new McpToolError("INVALID_PARAMS", `"${key}" must be a boolean.`);
  }
  return value;
}

export function optInt(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new McpToolError("INVALID_PARAMS", `"${key}" must be a number.`);
  }
  const rounded = Math.trunc(value);
  if (rounded < min || rounded > max) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `"${key}" must be between ${min} and ${max}.`,
    );
  }
  return rounded;
}

export function optStringArray(
  args: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `"${key}" must be an array of strings.`,
    );
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new McpToolError(
        "INVALID_PARAMS",
        `Every element of "${key}" must be a string.`,
      );
    }
    const trimmed = entry.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

export function reqStringArray(
  args: Record<string, unknown>,
  key: string,
): string[] {
  const out = optStringArray(args, key);
  if (!out || out.length === 0) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `Missing required non-empty string array "${key}".`,
    );
  }
  return [...new Set(out)];
}

export function optDetail(
  args: Record<string, unknown>,
  fallback: DetailLevel = "standard",
): DetailLevel {
  const raw = optString(args, "detail");
  if (!raw) return fallback;
  if (raw === "compact" || raw === "standard" || raw === "full") return raw;
  throw new McpToolError(
    "INVALID_PARAMS",
    `"detail" must be one of "compact", "standard", or "full".`,
  );
}

export function paginationArgs(
  args: Record<string, unknown>,
  defaultLimit = DEFAULT_LIMIT,
  maxLimit = MAX_LIMIT,
): { limit: number; offset: number } {
  return {
    limit: optInt(args, "limit", defaultLimit, 1, maxLimit),
    offset: optInt(args, "offset", 0, 0, 100_000),
  };
}

export function resolveLibraryID(args: Record<string, unknown>): number {
  const raw = args["libraryID"];
  if (raw === undefined || raw === null || raw === 0) {
    return Zotero.Libraries.userLibraryID;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `"libraryID" must be a positive integer.`,
    );
  }
  const lib = Zotero.Libraries.get(raw);
  if (!lib) {
    throw new McpToolError("NOT_FOUND", `Library not found: ${raw}`);
  }
  return raw;
}

export function assertLibraryWritable(libraryID: number): void {
  const lib = Zotero.Libraries.get(libraryID);
  if (!lib) {
    throw new McpToolError("NOT_FOUND", `Library not found: ${libraryID}`);
  }
  if (!lib.editable) {
    throw new McpToolError(
      "READ_ONLY_LIBRARY",
      `Library "${lib.name}" (libraryID=${libraryID}) is read-only.`,
      "Target an editable library such as your personal library.",
    );
  }
}

export function optStringRecord(
  args: Record<string, unknown>,
  key: string,
): Record<string, string> | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `"${key}" must be a key-value object.`,
    );
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (
      typeof v !== "string" &&
      typeof v !== "number" &&
      typeof v !== "boolean"
    ) {
      throw new McpToolError(
        "INVALID_PARAMS",
        `Field "${k}" in "${key}" must be a string, number, or boolean.`,
      );
    }
    out[k] = String(v);
  }
  return out;
}

export type CreatorInput =
  | { creatorType: string; name: string }
  | { creatorType: string; firstName: string; lastName: string };

export function optCreators(
  args: Record<string, unknown>,
  key = "creators",
): CreatorInput[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new McpToolError("INVALID_PARAMS", `"${key}" must be an array.`);
  }
  const out: CreatorInput[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new McpToolError(
        "INVALID_PARAMS",
        `Each creator in "${key}" must be an object.`,
      );
    }
    const obj = entry as Record<string, unknown>;
    const creatorType =
      typeof obj.creatorType === "string" && obj.creatorType.trim()
        ? obj.creatorType.trim()
        : "author";
    if (typeof obj.name === "string" && obj.name.trim()) {
      out.push({ creatorType, name: obj.name.trim() });
      continue;
    }
    const firstName =
      typeof obj.firstName === "string" ? obj.firstName.trim() : "";
    const lastName =
      typeof obj.lastName === "string" ? obj.lastName.trim() : "";
    if (!firstName && !lastName) {
      throw new McpToolError(
        "INVALID_PARAMS",
        `Each creator must provide either "name" or "firstName"/"lastName".`,
      );
    }
    out.push({ creatorType, firstName, lastName });
  }
  return out;
}

export async function runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const db = (Zotero as any).DB;
  if (typeof db?.executeTransaction === "function") {
    return await db.executeTransaction(fn);
  }
  return await fn();
}

export function extractYear(dateStr: string | undefined): number | undefined {
  if (!dateStr) return undefined;
  const str = String(dateStr).trim();
  if (
    /^\s*-\d/.test(str) ||
    /\b(?:BCE|BC|B\.C\.E\.|B\.C\.)(?![A-Za-z])/i.test(str)
  ) {
    return undefined;
  }
  const match = /(?<!-)\b(1[0-9]\d{2}|20\d{2}|21\d{2})\b/.exec(str);
  return match ? Number(match[1]) : undefined;
}

export function parseYearRange(
  raw: string | undefined,
): { start?: number; end?: number } | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const single = /^(\d{4})$/.exec(trimmed);
  if (single) {
    const year = Number(single[1]);
    return { start: year, end: year };
  }
  const range = /^(\d{4})?\s*[-–]\s*(\d{4})?$/.exec(trimmed);
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : undefined;
    const end = range[2] ? Number(range[2]) : undefined;
    if (start !== undefined && end !== undefined && start > end) {
      throw new McpToolError(
        "INVALID_PARAMS",
        `Invalid yearRange "${raw}": start year exceeds end year.`,
      );
    }
    return { start, end };
  }
  throw new McpToolError(
    "INVALID_PARAMS",
    `Invalid yearRange "${raw}". Use "YYYY", "YYYY-YYYY", "YYYY-", or "-YYYY".`,
  );
}

const HTML_ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
};

export function stripHtmlToText(html: string): string {
  if (!html) return "";
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(
      /&(?:nbsp|amp|lt|gt|quot|#39|apos);/g,
      (entity) => HTML_ENTITIES[entity] || entity,
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(Number(dec) || 32),
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16) || 32),
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function truncateText(
  text: string,
  maxChars: number,
): {
  text: string;
  truncated: boolean;
  originalLength: number;
  returnedLength: number;
} {
  const originalLength = text.length;
  if (originalLength <= maxChars) {
    return {
      text,
      truncated: false,
      originalLength,
      returnedLength: originalLength,
    };
  }
  const sliced = text.slice(0, maxChars);
  return {
    text: sliced,
    truncated: true,
    originalLength,
    returnedLength: sliced.length,
  };
}

const PAGE_MARKER_RE =
  /<!--\s*page\s+(\d+)(?:\s*\(printed\s+([^)]+)\))?\s*-->/gi;

/**
 * Slice a Glossa prepared Markdown document by 1-based page numbers using its
 * `<!-- page N -->` page markers. When no markers exist, returns the full text.
 */
export function sliceMarkdownByPages(
  markdown: string,
  pageStart?: number,
  pageEnd?: number,
): {
  text: string;
  pageCount: number;
  returnedPages?: [number, number];
} {
  const markers: Array<{ page: number; index: number }> = [];
  PAGE_MARKER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PAGE_MARKER_RE.exec(markdown)) !== null) {
    const page = Number(match[1]);
    if (Number.isInteger(page) && page >= 1) {
      markers.push({ page, index: match.index });
    }
  }
  if (markers.length === 0) {
    return { text: markdown, pageCount: 0 };
  }

  const maxPage = markers.reduce((acc, m) => Math.max(acc, m.page), 0);
  if (pageStart === undefined && pageEnd === undefined) {
    return {
      text: markdown,
      pageCount: maxPage,
      returnedPages: [markers[0].page, maxPage],
    };
  }

  const from = pageStart ?? 1;
  const to = pageEnd ?? maxPage;
  const parts: string[] = [];
  let minReturned = Infinity;
  let maxReturned = 0;

  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i];
    if (cur.page < from || cur.page > to) continue;
    const end = i + 1 < markers.length ? markers[i + 1].index : markdown.length;
    parts.push(markdown.slice(cur.index, end).trim());
    if (cur.page < minReturned) minReturned = cur.page;
    if (cur.page > maxReturned) maxReturned = cur.page;
  }

  return {
    text: parts.join("\n\n"),
    pageCount: maxPage,
    ...(parts.length > 0 ? { returnedPages: [minReturned, maxReturned] } : {}),
  };
}

export function extractSnippets(
  text: string,
  query: string,
  options: {
    caseSensitive?: boolean;
    contextLength?: number;
    maxMatches?: number;
  } = {},
): { snippets: string[]; matchCount: number } {
  const q = query.trim();
  if (!text || !q) return { snippets: [], matchCount: 0 };
  const caseSensitive = Boolean(options.caseSensitive);
  const contextLength = options.contextLength ?? 200;
  const maxMatches = options.maxMatches ?? 3;
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? q : q.toLowerCase();

  const snippets: string[] = [];
  let matchCount = 0;
  let pos = 0;

  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    matchCount++;
    if (snippets.length < maxMatches) {
      const start = Math.max(0, idx - contextLength);
      const end = Math.min(text.length, idx + needle.length + contextLength);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < text.length ? "…" : "";
      snippets.push(
        `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`,
      );
    }
    pos = idx + Math.max(1, needle.length);
  }

  return { snippets, matchCount };
}

export function scoreQueryMatch(
  fields: {
    title?: string;
    creators?: string;
    abstract?: string;
    tags?: string;
    fulltext?: string;
  },
  query: string,
): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const tokens = q.split(/\s+/).filter(Boolean);
  let score = 0;

  const check = (
    value: string | undefined,
    exactWeight: number,
    tokenWeight: number,
  ) => {
    if (!value) return;
    const lower = value.toLowerCase();
    if (lower.includes(q)) score += exactWeight;
    for (const token of tokens) {
      if (lower.includes(token)) score += tokenWeight;
    }
  };

  check(fields.title, 10, 3);
  check(fields.creators, 6, 2);
  check(fields.tags, 5, 2);
  check(fields.abstract, 4, 1);
  check(fields.fulltext, 3, 0.5);
  return score;
}

export function formatCreators(item: Zotero.Item): string[] {
  try {
    const creators = item.getCreators?.() || [];
    return creators.map((c: any) => {
      if (c.name) return String(c.name);
      return [c.firstName, c.lastName].filter(Boolean).join(" ").trim();
    });
  } catch {
    return [];
  }
}

export function formatCreatorObjects(item: Zotero.Item) {
  try {
    const creators = item.getCreators?.() || [];
    return creators.map((c: any) => {
      const creatorType =
        (c.creatorTypeID && Zotero.CreatorTypes?.getName?.(c.creatorTypeID)) ||
        c.creatorType ||
        "author";
      return c.name
        ? { creatorType, name: String(c.name) }
        : {
            creatorType,
            firstName: String(c.firstName || ""),
            lastName: String(c.lastName || ""),
          };
    });
  } catch {
    return [];
  }
}

export function safeField(item: Zotero.Item, field: string): string {
  try {
    const value = item.getField?.(field as any);
    return value ? String(value) : "";
  } catch {
    return "";
  }
}

export function itemTags(item: Zotero.Item): string[] {
  try {
    return (item.getTags?.() || [])
      .map((t: any) => String(t.tag || ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function isHostedBodyAttachment(item: Zotero.Item): boolean {
  try {
    if (!item.isAttachment?.()) return false;
    return isHostedTitle(safeField(item, "title"));
  } catch {
    return false;
  }
}

export type GlossaBodySummary = {
  ready: boolean;
  status: string;
  parser?: string;
  quality?: string;
  pageCount?: number;
  blockCount?: number;
  visualBlockCount?: number;
  hostedAttachmentKey?: string;
};

export function serializeItemSummary(
  item: Zotero.Item,
  detail: DetailLevel,
): Record<string, unknown> {
  const title = safeField(item, "title");
  const date = safeField(item, "date");
  const year = extractYear(date);
  const creators = formatCreators(item);
  const base: Record<string, unknown> = {
    key: item.key,
    libraryID: item.libraryID,
    itemType: item.itemType,
    title,
    creators,
    ...(year !== undefined ? { year } : {}),
    ...(date ? { date } : {}),
  };

  if (item.isAttachment?.()) {
    base.contentType = (item as any).attachmentContentType || "";
    base.filename = (item as any).attachmentFilename || "";
    base.isGlossaBody = isHostedBodyAttachment(item);
    if (item.parentKey) base.parentKey = item.parentKey;
  }

  if (detail === "compact") return base;

  const publicationTitle = safeField(item, "publicationTitle");
  const doi = safeField(item, "DOI");
  const url = safeField(item, "url");
  const abstractNote = safeField(item, "abstractNote");
  const tags = itemTags(item);

  Object.assign(base, {
    ...(publicationTitle ? { publicationTitle } : {}),
    ...(doi ? { DOI: doi } : {}),
    ...(url ? { url } : {}),
    tags,
    dateModified: item.dateModified,
    ...(abstractNote
      ? {
          abstract:
            detail === "full"
              ? abstractNote
              : truncateText(abstractNote, 400).text,
        }
      : {}),
  });

  if (detail === "full") {
    const extraFields = [
      "volume",
      "issue",
      "pages",
      "ISBN",
      "ISSN",
      "publisher",
      "place",
      "proceedingsTitle",
      "bookTitle",
      "conferenceName",
      "archiveID",
      "extra",
      "language",
    ];
    for (const field of extraFields) {
      const value = safeField(item, field);
      if (value) base[field] = value;
    }
    base.creatorDetails = formatCreatorObjects(item);
    base.dateAdded = item.dateAdded;
    try {
      const colIds: number[] = (item.getCollections?.() as number[]) || [];
      const colKeys: string[] = [];
      for (const id of colIds) {
        const col = Zotero.Collections.get(id);
        if (col && col.key) colKeys.push(col.key);
      }
      base.collections = colKeys;
    } catch {
      base.collections = [];
    }
  }

  return base;
}

export function serializeAnnotation(
  ann: Zotero.Item,
  detail: DetailLevel,
  parentInfo?: { parentItemKey?: string; parentTitle?: string },
): Record<string, unknown> {
  const isNote = ann.isNote?.();
  const type = isNote
    ? "note"
    : String((ann as any).annotationType || "annotation");
  const text = isNote
    ? stripHtmlToText(ann.getNote?.() || "")
    : String((ann as any).annotationText || "");
  const comment = isNote ? "" : String((ann as any).annotationComment || "");
  const color = isNote ? "" : String((ann as any).annotationColor || "");
  const pageLabel = isNote
    ? ""
    : String((ann as any).annotationPageLabel || "");
  const tags = itemTags(ann);

  const maxLen =
    detail === "compact" ? 200 : detail === "standard" ? 800 : 100_000;

  return {
    key: ann.key,
    libraryID: ann.libraryID,
    type,
    ...(parentInfo?.parentItemKey
      ? { parentItemKey: parentInfo.parentItemKey }
      : {}),
    ...(parentInfo?.parentTitle ? { parentTitle: parentInfo.parentTitle } : {}),
    ...(ann.parentKey ? { parentKey: ann.parentKey } : {}),
    ...(text ? { text: truncateText(text, maxLen).text } : {}),
    ...(comment ? { comment: truncateText(comment, maxLen).text } : {}),
    ...(color ? { color } : {}),
    ...(pageLabel ? { pageLabel } : {}),
    tags,
    ...(detail !== "compact" ? { dateModified: ann.dateModified } : {}),
    ...(detail === "full" && !isNote && (ann as any).annotationSortIndex
      ? { sortIndex: String((ann as any).annotationSortIndex) }
      : {}),
  };
}
