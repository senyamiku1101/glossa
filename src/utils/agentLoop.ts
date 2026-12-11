/**
 * Pure helpers for Glossa's built-in sidebar Agent: step summaries, tool
 * output budgeting, duplicate-call loop detection, and internal `glossa://`
 * citation link parsing / Zotero Note conversion.
 *
 * Zero Zotero runtime globals so Node check scripts can import directly.
 */

export const DEFAULT_MAX_AGENT_STEPS = 10;
export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 24_000;
export const MAX_PERSISTED_AGENT_STEPS = 24;
export const MAX_TOOL_CALLS_PER_BATCH = 16;
export const DEFAULT_AGENT_INPUT_BUDGET = 96_000;

export type AgentStepStatus = "running" | "done" | "error";

export type AgentStepApproval = "pending" | "approved" | "rejected";

export type AgentStepSummary = {
  id: string;
  tool: string;
  argsSummary: string;
  status: AgentStepStatus;
  durationMs?: number;
  resultSummary?: string;
  error?: string;
  /** True when this step invoked a controlled write tool. */
  write?: boolean;
  /** Approval state for controlled write steps. */
  approval?: AgentStepApproval;
};

export type ParsedGlossaLink =
  | { kind: "page"; page: number }
  | { kind: "item"; libraryID?: number; itemKey: string; page?: number };

export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Truncate oversized tool JSON/text so one tool result cannot crowd out the
 * model's context window. When the payload is JSON, preserves valid JSON
 * structure so downstream models never see half-closed syntax.
 */
export function truncateToolOutput(
  text: string,
  maxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const note = `Original length ${text.length} chars exceeded ${maxChars} chars. Narrow your parameters (e.g., pageStart/pageEnd, query, or smaller limit) if you need more detail.`;
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      const envelope = {
        ok: typeof parsed?.ok === "boolean" ? parsed.ok : true,
        truncated: true,
        originalLength: text.length,
        note,
        preview: "",
      };
      const overhead = JSON.stringify(envelope).length;
      const previewBudget = Math.max(0, maxChars - overhead - 32);
      if (previewBudget > 64) {
        envelope.preview = text.slice(0, previewBudget);
        let encoded = JSON.stringify(envelope);
        // JSON escaping can expand quotes/newlines; shrink preview cleanly if needed.
        while (encoded.length > maxChars && envelope.preview.length > 32) {
          const excess = encoded.length - maxChars;
          envelope.preview = envelope.preview.slice(
            0,
            Math.max(0, envelope.preview.length - Math.max(32, excess)),
          );
          encoded = JSON.stringify(envelope);
        }
        if (encoded.length <= maxChars) {
          return { text: encoded, truncated: true };
        }
      }
    } catch {
      // Not valid JSON; fall through to plain-text truncation.
    }
  }
  const suffix = `\n\n[Truncated by Glossa Agent: ${note}]`;
  if (suffix.length >= maxChars) {
    return { text: text.slice(0, maxChars), truncated: true };
  }
  const keep = maxChars - suffix.length;
  return {
    text: text.slice(0, keep) + suffix,
    truncated: true,
  };
}

/** Stable signature for detecting repeated identical tool calls in one run. */
export function callSignature(
  name: string,
  args: Record<string, unknown>,
): string {
  const canonical = stableStringify(args);
  return `${name}:${canonical}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

/** Concise one-line human-readable summary of tool arguments for the trace UI. */
export function summarizeToolArgs(
  tool: string,
  args: Record<string, unknown>,
): string {
  const parts: string[] = [];

  if (tool === "references_match" && Array.isArray(args.references)) {
    parts.push(`${args.references.length} refs`);
    if (args.allLibraries === true) parts.push("all libraries");
    return clipText(parts.join(" · "), 120);
  }
  if (tool === "note_write") {
    const action = typeof args.action === "string" ? args.action : "create";
    parts.push(action);
    if (typeof args.parentKey === "string" && args.parentKey.trim()) {
      parts.push(args.parentKey.trim());
    }
    if (typeof args.content === "string") {
      parts.push(`${args.content.length} chars`);
    }
    return clipText(parts.join(" · "), 120);
  }
  if (tool === "tags_update") {
    const action = typeof args.action === "string" ? args.action : "add";
    const tags = Array.isArray(args.tags) ? args.tags.length : 0;
    const items = Array.isArray(args.itemKeys) ? args.itemKeys.length : 0;
    return clipText(`${action} ${tags} tags · ${items} items`, 120);
  }
  if (tool === "item_import_identifier" && Array.isArray(args.identifiers)) {
    parts.push(`${args.identifiers.length} IDs`);
    if (typeof args.collectionKey === "string" && args.collectionKey.trim()) {
      parts.push(`col:${args.collectionKey.trim()}`);
    }
    return clipText(parts.join(" · "), 120);
  }
  if (tool === "collection_items_update") {
    const action = typeof args.action === "string" ? args.action : "add";
    const items = Array.isArray(args.itemKeys) ? args.itemKeys.length : 0;
    parts.push(`${action} ${items} items`);
    if (typeof args.collectionKey === "string" && args.collectionKey.trim()) {
      parts.push(`col:${args.collectionKey.trim()}`);
    }
    return clipText(parts.join(" · "), 120);
  }
  if (tool === "collection_create" || tool === "collection_update") {
    if (typeof args.name === "string" && args.name.trim()) {
      parts.push(`"${clipText(args.name.trim(), 36)}"`);
    }
    if (typeof args.collectionKey === "string" && args.collectionKey.trim()) {
      parts.push(args.collectionKey.trim());
    }
    return clipText(parts.join(" · "), 120);
  }
  if (tool === "glossary_write") {
    const action = typeof args.action === "string" ? args.action : "upsert";
    const count =
      action === "remove"
        ? Array.isArray(args.sources)
          ? args.sources.length
          : 0
        : Array.isArray(args.terms)
          ? args.terms.length
          : 0;
    return clipText(`${action} ${count} terms`, 120);
  }
  if (tool === "item_trash" && Array.isArray(args.itemKeys)) {
    return clipText(`trash ${args.itemKeys.length} items`, 120);
  }
  if (tool === "body_convert") {
    const action = typeof args.action === "string" ? args.action : "enqueue";
    parts.push(action);
    if (Array.isArray(args.itemKeys) && args.itemKeys.length) {
      parts.push(`${args.itemKeys.length} items`);
    }
    if (typeof args.collectionKey === "string" && args.collectionKey.trim()) {
      parts.push(`col:${args.collectionKey.trim()}`);
    }
    if (args.force === true) parts.push("force");
    return clipText(parts.join(" · "), 120);
  }
  if (tool === "semantic_index") {
    const action = typeof args.action === "string" ? args.action : "index";
    parts.push(action);
    if (Array.isArray(args.itemKeys) && args.itemKeys.length) {
      parts.push(`${args.itemKeys.length} items`);
    }
    return clipText(parts.join(" · "), 120);
  }
  if (tool === "citation_format" || tool === "bibliography_export") {
    const items = Array.isArray(args.itemKeys) ? args.itemKeys.length : 0;
    if (items) parts.push(`${items} items`);
    if (typeof args.style === "string" && args.style.trim()) {
      parts.push(args.style.trim());
    }
    if (typeof args.format === "string" && args.format.trim()) {
      parts.push(args.format.trim());
    }
    return clipText(parts.join(" · "), 120);
  }

  if (typeof args.query === "string" && args.query.trim()) {
    parts.push(`"${clipText(args.query.trim(), 48)}"`);
  }
  if (Array.isArray(args.queries) && args.queries.length > 0) {
    const joined = args.queries
      .filter((q): q is string => typeof q === "string" && Boolean(q.trim()))
      .slice(0, 3)
      .map((q) => `"${clipText(q.trim(), 24)}"`)
      .join(", ");
    if (joined) {
      parts.push(
        args.queries.length > 3
          ? `${joined} (+${args.queries.length - 3})`
          : joined,
      );
    }
  }
  if (typeof args.title === "string" && args.title.trim()) {
    parts.push(`title:"${clipText(args.title.trim(), 32)}"`);
  }
  if (typeof args.author === "string" && args.author.trim()) {
    parts.push(`author:${clipText(args.author.trim(), 24)}`);
  }
  if (args.tail === true) {
    parts.push("tail");
  } else if (args.pageStart !== undefined || args.pageEnd !== undefined) {
    const s = args.pageStart ?? 1;
    const e = args.pageEnd ?? "end";
    parts.push(s === e ? `p.${s}` : `p.${s}-${e}`);
  }
  if (Array.isArray(args.types) && args.types.length > 0) {
    parts.push(args.types.slice(0, 3).join("/"));
  }
  if (args.includeImages === true) {
    parts.push("+images");
  }
  if (args.includeMarkdown === false) {
    parts.push("outline");
  }
  if (
    typeof args.itemKey === "string" &&
    args.itemKey.trim() &&
    parts.length < 2
  ) {
    parts.push(args.itemKey.trim());
  }
  if (typeof args.collectionKey === "string" && args.collectionKey.trim()) {
    parts.push(`col:${args.collectionKey.trim()}`);
  }
  if (typeof args.yearRange === "string" && args.yearRange.trim()) {
    parts.push(args.yearRange.trim());
  }

  return clipText(parts.join(" · "), 120);
}

/** Concise one-line summary of a tool JSON payload for the collapsible trace UI. */
export function summarizeToolResult(
  tool: string,
  rawText: string,
  isError = false,
  imageCount = 0,
): string {
  try {
    const parsed = JSON.parse(rawText);
    if (isError || parsed?.ok === false) {
      return clipText(
        String(parsed?.error?.message || rawText || "Error"),
        120,
      );
    }
    const data = parsed?.data;
    const meta = parsed?.meta;

    if (tool === "body_search" && data) {
      const total = Number(data.totalMatches ?? 0);
      const pages = Array.isArray(data.pagesWithMatches)
        ? data.pagesWithMatches.length
        : 0;
      return pages > 0 ? `${total} hits / ${pages} pages` : `${total} hits`;
    }
    if (tool === "references_match" && data?.summary) {
      const s = data.summary;
      const parts = [`${s.matchedCount}/${s.total} matched`];
      if (s.uncertainCount > 0) parts.push(`${s.uncertainCount} uncertain`);
      return parts.join(", ");
    }
    if (tool === "body_get" && data) {
      const pieces: string[] = [];
      if (Array.isArray(data.returnedPages)) {
        const [a, b] = data.returnedPages;
        pieces.push(a === b ? `p.${a}` : `p.${a}-${b}`);
      } else if (data.meta?.pageCount) {
        pieces.push(`${data.meta.pageCount} pages`);
      }
      if (
        Array.isArray(data.outline) &&
        data.outline.length > 0 &&
        !data.markdown
      ) {
        pieces.push(`${data.outline.length} headings`);
      } else if (typeof data.returnedLength === "number") {
        pieces.push(`${data.returnedLength} chars`);
      }
      return pieces.join(" · ") || "ok";
    }
    if (tool === "body_blocks" && data) {
      const count = Array.isArray(data.blocks) ? data.blocks.length : 0;
      const imgs = Number(data.attachedImageCount ?? imageCount);
      return imgs > 0 ? `${count} blocks, ${imgs} images` : `${count} blocks`;
    }
    if (tool === "semantic_search" && Array.isArray(data?.results)) {
      return `${data.results.length} matches`;
    }
    if (tool === "semantic_similar" && Array.isArray(data?.similar)) {
      return `${data.similar.length} similar papers`;
    }
    if (tool === "items_search" && Array.isArray(data?.items)) {
      const total = meta?.total ?? data.items.length;
      return `${data.items.length}/${total} items`;
    }
    if (tool === "fulltext_search" && Array.isArray(data?.results)) {
      const total = meta?.total ?? data.results.length;
      return `${data.results.length}/${total} papers`;
    }
    if (tool === "annotations_query" && Array.isArray(data?.annotations)) {
      return `${data.annotations.length} annotations`;
    }
    if (tool === "collections_list" && Array.isArray(data?.collections)) {
      return `${data.collections.length} collections`;
    }
    if (tool === "collection_get" && Array.isArray(data?.items)) {
      return `${data.items.length} items`;
    }
    if (tool === "sessions_query" && Array.isArray(data?.sessions)) {
      return `${data.sessions.length} sessions`;
    }
    if (tool === "glossary_query") {
      if (Array.isArray(data?.matched)) return `${data.matched.length} matched`;
      if (Array.isArray(data?.terms)) return `${data.terms.length} terms`;
    }
    if (tool === "board_list" && Array.isArray(data?.entries)) {
      return `${data.entries.length} cards`;
    }
    if (tool === "item_get" && typeof data?.title === "string") {
      return clipText(data.title, 70);
    }
    if (tool === "body_tasks" && data) {
      const count = Array.isArray(data.tasks) ? data.tasks.length : 0;
      return data.busy ? `${count} tasks (running)` : `${count} tasks`;
    }
    if (tool === "body_convert" && data) {
      if (data.summary && typeof data.summary === "object") {
        const queued = Number(data.summary.queued ?? 0);
        const skipped = Number(data.summary.skipped ?? 0);
        return `queued ${queued}${skipped ? `, skipped ${skipped}` : ""}`;
      }
      if (Array.isArray(data.retriedPdfKeys)) {
        return `retried ${data.retriedPdfKeys.length}`;
      }
      if (Array.isArray(data.cancelled)) {
        return `cancelled ${data.cancelled.length}`;
      }
      if (Array.isArray(data.deletedPdfKeys)) {
        return `deleted ${data.deletedPdfKeys.length}`;
      }
    }
    if (tool === "semantic_status" && data) {
      return `${Number(data.indexedItems ?? 0)} indexed`;
    }
    if (tool === "semantic_index" && data) {
      if (typeof data.indexed === "number") {
        return `${data.indexed} indexed`;
      }
      return String(data.action || "ok");
    }
    if (tool === "citation_format" && typeof data?.output === "string") {
      return `${data.output.length} chars`;
    }
    if (tool === "bibliography_export" && typeof data?.output === "string") {
      return `${String(data.format || "bib")} · ${data.output.length} chars`;
    }
    if (tool === "note_write" && data?.noteKey) {
      return `${String(data.action || "saved")} note ${String(data.noteKey)}`;
    }
    if (tool === "tags_update" && Array.isArray(data?.updated)) {
      return `${data.updated.length} items updated`;
    }
    if (tool === "item_update" && data?.itemKey) {
      const count =
        data.updatedFields && typeof data.updatedFields === "object"
          ? Object.keys(data.updatedFields).length
          : 0;
      return `updated ${count} fields`;
    }
    if (tool === "collection_create" && data?.name) {
      return `created "${clipText(String(data.name), 48)}"`;
    }
    if (tool === "collection_update" && data?.key) {
      return `updated ${String(data.key)}`;
    }
    if (
      tool === "collection_items_update" &&
      Array.isArray(data?.appliedKeys)
    ) {
      return `${String(data.action || "updated")} ${data.appliedKeys.length} items`;
    }
    if (tool === "item_import_identifier" && Array.isArray(data?.results)) {
      const imported = data.results.filter(
        (r: any) => r?.status === "imported",
      ).length;
      const dups = data.results.filter(
        (r: any) => r?.status === "duplicate",
      ).length;
      const failed = data.results.filter(
        (r: any) => r?.status === "failed",
      ).length;
      const summary = [`${imported} imported`];
      if (dups > 0) summary.push(`${dups} duplicate`);
      if (failed > 0) summary.push(`${failed} failed`);
      return summary.join(", ");
    }
    if (tool === "item_create" && (data?.itemKey || data?.attachmentKey)) {
      return `created ${String(data.itemKey || data.attachmentKey)}`;
    }
    if (tool === "glossary_write") {
      if (typeof data?.savedCount === "number")
        return `${data.savedCount} terms saved`;
      if (Array.isArray(data?.removedSources))
        return `${data.removedSources.length} terms removed`;
    }
    if (tool === "board_write") {
      if (data?.outcome) return String(data.outcome);
      if (Array.isArray(data?.removedIds))
        return `${data.removedIds.length} cards removed`;
    }
    if (tool === "item_trash" && Array.isArray(data?.trashedKeys)) {
      return `${data.trashedKeys.length} moved to Trash`;
    }
    if (tool === "collection_delete" && data?.name) {
      return `deleted "${clipText(String(data.name), 48)}"`;
    }
  } catch {
    // Non-JSON payload; fall through to length summary.
  }
  return isError ? clipText(rawText, 120) : `${rawText.length} chars`;
}

/**
 * Parse Glossa internal citation links emitted by the built-in Agent:
 * - `glossa://page/7`
 * - `glossa://item/1/ABCD1234`
 * - `glossa://item/1/ABCD1234?page=4`
 * - `glossa://item/ABCD1234`
 */
export function parseGlossaLink(href: string): ParsedGlossaLink | undefined {
  const trimmed = href.trim();
  const pageMatch = /^glossa:\/\/page\/(\d+)(?:[/?#].*)?$/i.exec(trimmed);
  if (pageMatch) {
    const page = Number(pageMatch[1]);
    if (Number.isInteger(page) && page >= 1) return { kind: "page", page };
    return undefined;
  }

  const itemMatch =
    /^glossa:\/\/item\/(?:(\d+)\/)?([A-Za-z0-9]{4,16})(?:\?([^#]*))?(?:#.*)?$/i.exec(
      trimmed,
    );
  if (itemMatch) {
    const libraryID = itemMatch[1] ? Number(itemMatch[1]) : undefined;
    const itemKey = itemMatch[2];
    let page: number | undefined;
    if (itemMatch[3]) {
      const p = /(?:^|&)page=(\d+)(?:&|$)/i.exec(itemMatch[3]);
      if (p) {
        const n = Number(p[1]);
        if (Number.isInteger(n) && n >= 1) page = n;
      }
    }
    return {
      kind: "item",
      ...(libraryID !== undefined ? { libraryID } : {}),
      itemKey,
      ...(page !== undefined ? { page } : {}),
    };
  }

  return undefined;
}

/**
 * Deterministically bind any bare `glossa://page/N` Markdown links to an
 * explicit paper (`glossa://item/<libraryID>/<itemKey>?page=N`), skipping
 * fenced code blocks and inline code spans. Guarantees page citations never
 * jump to the wrong paper after switching Zotero tabs.
 */
export function bindBarePageLinks(
  markdown: string,
  libraryID: number | undefined,
  itemKey: string | undefined,
): string {
  if (!markdown || !itemKey || !markdown.includes("glossa://page/")) {
    return markdown;
  }
  const safeKey = itemKey.replace(/[^A-Za-z0-9]/g, "");
  if (!safeKey) return markdown;
  const targetPrefix =
    typeof libraryID === "number" &&
    Number.isInteger(libraryID) &&
    libraryID > 0
      ? `glossa://item/${libraryID}/${safeKey}?page=`
      : `glossa://item/${safeKey}?page=`;

  // Split by fenced code blocks (``` or ~~~) and inline code (`...`) so code
  // examples remain untouched.
  const segments = markdown.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g);
  for (let i = 0; i < segments.length; i += 2) {
    segments[i] = segments[i].replace(
      /\]\(\s*glossa:\/\/page\/(\d+)(?:[/?#][^)\s]*)?\s*\)/gi,
      (_full, page: string) => `](${targetPrefix}${page})`,
    );
  }
  return segments.join("");
}

/**
 * Convert Glossa internal links into Zotero-native `zotero://select/...` links
 * (and plain page labels) before saving a conversation as a Zotero Note.
 */
export function convertGlossaLinksForZoteroNote(markdown: string): string {
  return markdown.replace(
    /\[([^\]]+)\]\((glossa:\/\/[^)\s]+)\)/gi,
    (_full, label: string, href: string) => {
      const parsed = parseGlossaLink(href);
      if (!parsed) return label;
      if (parsed.kind === "page") return label;
      return `[${label}](zotero://select/library/items/${parsed.itemKey})`;
    },
  );
}

/** Detect provider HTTP errors indicating tool calling is unsupported. */
export function isToolsUnsupportedError(message: string): boolean {
  const m = message.toLowerCase();
  if (
    !m.includes("http 400") &&
    !m.includes("http 422") &&
    !m.includes("unsupported")
  ) {
    return false;
  }
  return (
    /tools?\b.*\b(not supported|unsupported|unknown|invalid|disallowed|not allowed)/i.test(
      message,
    ) ||
    /tool_choice\b.*\b(not supported|unsupported|unknown|invalid)/i.test(
      message,
    ) ||
    /function calling.*not supported/i.test(message)
  );
}

/**
 * Detect provider HTTP errors specifically caused by sending multimodal images
 * to a text-only model/endpoint. Never matches auth (401/403), rate-limit (429),
 * server (5xx), or network/timeout errors so those fail cleanly without blind
 * image-stripping retries.
 */
export function isMultimodalUnsupportedError(message: string): boolean {
  if (!message) return false;
  if (/\bHTTP\s+(401|403|404|408|429|5\d\d)\b/i.test(message)) {
    return false;
  }
  if (
    /\b(unauthorized|invalid[_ ]api[_ ]key|rate[_ ]limit|quota|timed?\s*out|timeout|network|socket|econn|aborted)\b/i.test(
      message,
    )
  ) {
    return false;
  }
  return (
    /\b(image_url|input_image|multimodal|vision)\b/i.test(message) ||
    /\bimages?\s+(?:are|is)\s+not\s+supported\b/i.test(message) ||
    /\bdoes\s+not\s+support\s+(?:image|images|vision|multimodal)\b/i.test(
      message,
    ) ||
    /\b(?:cannot|can't|unable\s+to)\s+(?:read|process|accept|handle)\s+images?\b/i.test(
      message,
    ) ||
    /\bunsupported\s+(?:image|media)\s+type\b/i.test(message) ||
    /\bunknown\s+variant\s+[`'"]?(?:image|image_url|input_image)[`'"]?/i.test(
      message,
    ) ||
    /\binvalid\b[^.\n]*\b(?:image_url|input_image|image\s+content|image\s+block)\b/i.test(
      message,
    )
  );
}
