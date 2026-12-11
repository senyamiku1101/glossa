/**
 * Pure intra-paper fulltext search with page-number and Markdown section
 * heading anchors, plus raw-PDF page/tail slicing fallback.
 *
 * Zero Zotero runtime globals so `scripts/check-agent-tools.mjs` can load and
 * test this module directly in Node.
 */

export type BodySearchHit = {
  page?: number;
  heading?: string;
  matchedTerms: string[];
  snippet: string;
  offset: number;
};

export type BodySearchOptions = {
  queries: string[];
  mode?: "any" | "all";
  regex?: boolean;
  caseSensitive?: boolean;
  pageStart?: number;
  pageEnd?: number;
  contextChars?: number;
  maxMatches?: number;
};

export type BodySearchResult = {
  totalMatches: number;
  returnedMatches: number;
  truncated: boolean;
  pageCount: number;
  pagesWithMatches: number[];
  hits: BodySearchHit[];
};

type SectionSegment = {
  page?: number;
  heading?: string;
  text: string;
  startOffset: number;
};

const PAGE_COMMENT_RE =
  /^\s*<!--\s*page\s+(\d+)(?:\s*\(printed\s+([^)]+)\))?\s*-->\s*$/i;
const HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/;

function cleanHeadingTitle(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .trim()
    .slice(0, 140);
}

/**
 * Segment prepared Markdown (or raw PDF text with `\f` breaks) into ordered
 * `(page, heading, text)` slices so search hits carry exact page and section
 * provenance.
 */
function segmentDocument(source: string): {
  segments: SectionSegment[];
  pageCount: number;
} {
  const normalized = source.replace(/\r\n?/g, "\n");
  const hasPageComments = /<!--\s*page\s+\d+/i.test(normalized);

  if (!hasPageComments && normalized.includes("\f")) {
    const rawPages = normalized.split("\f");
    const segments: SectionSegment[] = [];
    let offset = 0;
    for (let i = 0; i < rawPages.length; i++) {
      const pageText = rawPages[i];
      if (pageText.trim()) {
        segments.push({
          page: i + 1,
          text: pageText,
          startOffset: offset,
        });
      }
      offset += pageText.length + 1;
    }
    return { segments, pageCount: rawPages.length };
  }

  const lines = normalized.split("\n");
  const segments: SectionSegment[] = [];
  const headingStack: Array<{ level: number; title: string }> = [];
  let currentPage: number | undefined;
  let maxPage = 0;
  let inFence = false;

  let bufLines: string[] = [];
  let bufStart = 0;
  let cursor = 0;

  const currentHeading = () =>
    headingStack.length
      ? headingStack[headingStack.length - 1].title
      : undefined;

  const flush = () => {
    if (!bufLines.length) return;
    const text = bufLines.join("\n");
    if (text.trim()) {
      segments.push({
        ...(currentPage !== undefined ? { page: currentPage } : {}),
        ...(currentHeading() ? { heading: currentHeading() } : {}),
        text,
        startOffset: bufStart,
      });
    }
    bufLines = [];
  };

  for (const line of lines) {
    const lineLen = line.length + 1;
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      if (!bufLines.length) bufStart = cursor;
      bufLines.push(line);
      cursor += lineLen;
      continue;
    }
    if (!inFence) {
      const pageMatch = PAGE_COMMENT_RE.exec(line);
      if (pageMatch) {
        flush();
        const p = Number(pageMatch[1]);
        if (Number.isInteger(p) && p >= 1) {
          currentPage = p;
          if (p > maxPage) maxPage = p;
        }
        cursor += lineLen;
        continue;
      }
      const hMatch = HEADING_RE.exec(line);
      if (hMatch) {
        flush();
        const level = hMatch[1].length;
        const title = cleanHeadingTitle(hMatch[2]);
        if (title) {
          while (
            headingStack.length > 0 &&
            headingStack[headingStack.length - 1].level >= level
          ) {
            headingStack.pop();
          }
          headingStack.push({ level, title });
        }
        bufStart = cursor;
        bufLines.push(line);
        cursor += lineLen;
        continue;
      }
    }
    if (!bufLines.length) bufStart = cursor;
    bufLines.push(line);
    cursor += lineLen;
  }
  flush();

  return {
    segments,
    pageCount: maxPage || (segments.length > 0 ? 1 : 0),
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePattern(
  query: string,
  regex: boolean,
  caseSensitive: boolean,
): RegExp {
  if (regex && query.length > 200) {
    throw new Error("Regex query exceeds 200 characters.");
  }
  const source = regex ? query : escapeRegExp(query);
  const flags = caseSensitive ? "g" : "gi";
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new Error(
      `Invalid search pattern "${query}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function makeSnippet(
  text: string,
  index: number,
  matchLen: number,
  windowSize: number,
): string {
  const half = Math.max(30, Math.floor((windowSize - matchLen) / 2));
  const start = Math.max(0, index - half);
  const end = Math.min(text.length, index + matchLen + half);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${body}${suffix}`;
}

/**
 * Search within a single paper's Markdown or plain text, returning ordered
 * snippets annotated with 1-based page numbers and enclosing section headings.
 */
export function searchPaperBody(
  source: string,
  options: BodySearchOptions,
): BodySearchResult {
  const cleanedQueries = options.queries.map((q) => q.trim()).filter(Boolean);
  if (cleanedQueries.length === 0) {
    throw new Error("At least one non-empty search query is required.");
  }
  const mode = options.mode === "all" ? "all" : "any";
  const regex = Boolean(options.regex);
  const caseSensitive = Boolean(options.caseSensitive);
  const contextChars = Math.min(
    1200,
    Math.max(60, options.contextChars ?? 280),
  );
  const maxMatches = Math.min(60, Math.max(1, options.maxMatches ?? 25));

  const patterns = cleanedQueries.map((q) => ({
    query: q,
    re: compilePattern(q, regex, caseSensitive),
  }));

  const { segments, pageCount } = segmentDocument(source);
  const hits: BodySearchHit[] = [];
  const pagesSet = new Set<number>();
  let totalMatches = 0;

  for (const seg of segments) {
    if (
      options.pageStart !== undefined &&
      seg.page !== undefined &&
      seg.page < options.pageStart
    ) {
      continue;
    }
    if (
      options.pageEnd !== undefined &&
      seg.page !== undefined &&
      seg.page > options.pageEnd
    ) {
      continue;
    }

    if (mode === "all" && patterns.length > 1) {
      // Split segment into paragraphs so `all` requires co-occurrence in the same paragraph.
      const paragraphs = seg.text.split(/\n{2,}/);
      let relOffset = 0;
      for (const para of paragraphs) {
        const trimmedPara = para.trim();
        if (trimmedPara) {
          let firstIdx = Infinity;
          let firstLen = 0;
          let allMatched = true;
          for (const entry of patterns) {
            entry.re.lastIndex = 0;
            const m = entry.re.exec(para);
            if (!m) {
              allMatched = false;
              break;
            }
            if (m.index < firstIdx) {
              firstIdx = m.index;
              firstLen = Math.max(1, m[0].length);
            }
          }
          if (allMatched && Number.isFinite(firstIdx)) {
            totalMatches++;
            if (seg.page !== undefined) pagesSet.add(seg.page);
            if (hits.length < maxMatches) {
              hits.push({
                ...(seg.page !== undefined ? { page: seg.page } : {}),
                ...(seg.heading ? { heading: seg.heading } : {}),
                matchedTerms: cleanedQueries,
                snippet: makeSnippet(para, firstIdx, firstLen, contextChars),
                offset: seg.startOffset + relOffset + firstIdx,
              });
            }
          }
        }
        relOffset += para.length + 2;
      }
      continue;
    }

    // `any` mode: collect all occurrences in segment, sort by position, and
    // coalesce nearby hits within half a snippet window so one sentence does
    // not burn multiple slots.
    const rawHits: Array<{ index: number; length: number; query: string }> = [];
    for (const entry of patterns) {
      entry.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      let guard = 0;
      while ((m = entry.re.exec(seg.text)) !== null) {
        const len = Math.max(1, m[0].length);
        rawHits.push({ index: m.index, length: len, query: entry.query });
        if (m[0].length === 0) entry.re.lastIndex++;
        guard++;
        if (guard > 500) break;
      }
    }
    if (rawHits.length === 0) continue;
    rawHits.sort((a, b) => a.index - b.index);

    const minGap = Math.max(40, Math.floor(contextChars * 0.45));
    let lastIndex = -Infinity;
    let lastHit: BodySearchHit | undefined;

    for (const item of rawHits) {
      totalMatches++;
      if (seg.page !== undefined) pagesSet.add(seg.page);
      if (item.index - lastIndex < minGap && lastHit) {
        if (!lastHit.matchedTerms.includes(item.query)) {
          lastHit.matchedTerms.push(item.query);
        }
        continue;
      }
      lastIndex = item.index;
      if (hits.length < maxMatches) {
        lastHit = {
          ...(seg.page !== undefined ? { page: seg.page } : {}),
          ...(seg.heading ? { heading: seg.heading } : {}),
          matchedTerms: [item.query],
          snippet: makeSnippet(seg.text, item.index, item.length, contextChars),
          offset: seg.startOffset + item.index,
        };
        hits.push(lastHit);
      } else {
        lastHit = undefined;
      }
    }
  }

  return {
    totalMatches,
    returnedMatches: hits.length,
    truncated: totalMatches > hits.length,
    pageCount,
    pagesWithMatches: [...pagesSet].sort((a, b) => a - b),
    hits,
  };
}

/**
 * Slice raw PDF plain text (without Glossa Markdown conversion) by `\f` page
 * breaks, or extract the trailing portion (`tail=true`) to reach References.
 */
export function sliceRawPdfText(
  rawText: string,
  options: {
    pageStart?: number;
    pageEnd?: number;
    tail?: boolean;
    maxChars?: number;
  } = {},
): {
  text: string;
  pageCount: number;
  returnedPages?: [number, number];
} {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  const maxChars = options.maxChars ?? 60_000;

  if (normalized.includes("\f")) {
    const pages = normalized.split("\f");
    const pageCount = pages.length;
    if (options.pageStart !== undefined || options.pageEnd !== undefined) {
      const start = Math.max(1, options.pageStart ?? 1);
      const end = Math.min(pageCount, options.pageEnd ?? pageCount);
      if (start > end) {
        return { text: "", pageCount };
      }
      const chunk = pages
        .slice(start - 1, end)
        .map((p, idx) => `<!-- page ${start + idx} -->\n${p.trim()}`)
        .join("\n\n");
      return { text: chunk, pageCount, returnedPages: [start, end] };
    }
    if (options.tail) {
      // Take trailing pages that fit inside maxChars (at least last 4 pages when small).
      const picked: Array<{ page: number; body: string }> = [];
      let total = 0;
      for (let i = pageCount - 1; i >= 0; i--) {
        const body = pages[i].trim();
        if (!body) continue;
        const formatted = `<!-- page ${i + 1} -->\n${body}`;
        if (picked.length > 0 && total + formatted.length > maxChars) break;
        picked.unshift({ page: i + 1, body: formatted });
        total += formatted.length + 2;
        if (picked.length >= 8 && total >= maxChars * 0.5) break;
      }
      if (!picked.length) return { text: "", pageCount };
      return {
        text: picked.map((p) => p.body).join("\n\n"),
        pageCount,
        returnedPages: [picked[0].page, picked[picked.length - 1].page],
      };
    }
    const all = pages
      .map((p, idx) => `<!-- page ${idx + 1} -->\n${p.trim()}`)
      .join("\n\n");
    return { text: all, pageCount, returnedPages: [1, pageCount] };
  }

  if (options.tail) {
    const tailLen = Math.min(normalized.length, maxChars);
    return {
      text: normalized.slice(Math.max(0, normalized.length - tailLen)).trim(),
      pageCount: 1,
    };
  }

  return { text: normalized.trim(), pageCount: normalized.trim() ? 1 : 0 };
}
