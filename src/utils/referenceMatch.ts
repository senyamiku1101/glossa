/**
 * Deterministic batch reference-to-library matching engine.
 *
 * Matches a paper's parsed reference entries against all regular items in a
 * Zotero library in a single O(R * L) pass using normalized DOI, arXiv ID,
 * ISBN, exact title, and fuzzy token similarity + year/author corroboration.
 *
 * Pure TypeScript, zero Zotero runtime globals.
 */

export type ReferenceQuery = {
  refId?: string;
  title?: string;
  authors?: string | string[];
  year?: string | number;
  doi?: string;
  arxivId?: string;
  isbn?: string;
  raw?: string;
};

export type LibraryCandidate = {
  itemKey: string;
  libraryID: number;
  title: string;
  creators: string[];
  year?: number;
  doi?: string;
  isbn?: string;
  url?: string;
  extra?: string;
  hasPdf?: boolean;
  glossaBodyReady?: boolean;
};

export type ReferenceMatchConfidence =
  | "exact-doi"
  | "exact-id"
  | "exact-title"
  | "high"
  | "medium"
  | "uncertain"
  | "none";

export type MatchedItemSummary = {
  itemKey: string;
  libraryID: number;
  title: string;
  creators: string[];
  year?: number;
  doi?: string;
  hasPdf?: boolean;
  glossaBodyReady?: boolean;
  link: string;
  score: number;
};

export type ReferenceMatchEntry = {
  index: number;
  refId?: string;
  queryTitle?: string;
  queryYear?: number;
  queryDoi?: string;
  matched: boolean;
  confidence: ReferenceMatchConfidence;
  reason: string;
  match?: MatchedItemSummary;
  candidates?: MatchedItemSummary[];
};

export type ReferenceBatchResult = {
  summary: {
    total: number;
    matchedCount: number;
    uncertainCount: number;
    unmatchedCount: number;
  };
  results: ReferenceMatchEntry[];
};

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "into",
  "onto",
  "over",
  "under",
  "that",
  "this",
  "these",
  "those",
  "using",
  "based",
  "via",
  "study",
  "analysis",
  "approach",
  "method",
  "of",
  "in",
  "on",
  "to",
  "at",
  "by",
  "an",
  "as",
  "is",
  "are",
  "be",
  "or",
]);

const DOI_RE = /\b(10\.\d{4,9}\/[^\s"'<>\]}]+)/i;
const ARXIV_NEW_RE =
  /(?:arxiv(?:\.org\/(?:abs|pdf)\/|:\s*))(\d{4}\.\d{4,5})(?:v\d+)?/i;
const ARXIV_OLD_RE =
  /(?:arxiv(?:\.org\/(?:abs|pdf)\/|:\s*))([a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?/i;
const YEAR_RE = /\b((?:18|19|20)\d{2})\b/;

export function normalizeDoi(raw?: string): string {
  if (!raw) return "";
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "");
  const m = DOI_RE.exec(cleaned);
  if (!m) return "";
  return m[1].replace(/[.,;)\]]+$/, "").toLowerCase();
}

export function extractArxivId(raw?: string): string {
  if (!raw) return "";
  const m1 = ARXIV_NEW_RE.exec(raw);
  if (m1) return m1[1].toLowerCase();
  const m2 = ARXIV_OLD_RE.exec(raw);
  if (m2) return m2[1].toLowerCase();
  const bare = /^\s*(\d{4}\.\d{4,5})(?:v\d+)?\s*$/i.exec(raw);
  return bare ? bare[1].toLowerCase() : "";
}

export function normalizeIsbn(raw?: string): string {
  if (!raw) return "";
  const digits = raw.replace(/[^0-9Xx]/g, "").toUpperCase();
  if (digits.length === 10 || digits.length === 13) return digits;
  return "";
}

export function extractReferenceYear(
  raw?: string | number,
): number | undefined {
  if (
    typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= 1800 &&
    raw <= 2100
  ) {
    return raw;
  }
  if (typeof raw !== "string") return undefined;
  const m = YEAR_RE.exec(raw);
  return m ? Number(m[1]) : undefined;
}

export function normalizeTitle(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\u2010-\u2015-]+/g, " ")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeTitle(normTitle: string): string[] {
  if (!normTitle) return [];
  const rawTokens = normTitle.split(" ").filter((t) => {
    if (!t) return false;
    if (/[\u4e00-\u9fff]/.test(t)) return true;
    return t.length >= 2;
  });
  const expanded: string[] = [];
  for (const tok of rawTokens) {
    if (/[\u4e00-\u9fff]/.test(tok) && tok.length > 2) {
      // CJK bigrams for robust Chinese/Japanese title comparison.
      for (let i = 0; i < tok.length - 1; i++) {
        expanded.push(tok.slice(i, i + 2));
      }
    } else {
      expanded.push(tok);
    }
  }
  const filtered = expanded.filter((t) => !STOP_WORDS.has(t));
  return filtered.length >= 3 ? filtered : expanded;
}

function normalizeSurnameToken(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z\u4e00-\u9fff]/g, "");
}

function extractSurnamesFromList(authors?: string | string[]): Set<string> {
  const out = new Set<string>();
  if (!authors) return out;
  const parts = Array.isArray(authors)
    ? authors
    : authors.replace(/\bet\s+al\.?/gi, "").split(/[;&]|\band\b/i);

  for (const rawPart of parts) {
    const piece = rawPart.trim();
    if (!piece) continue;
    // "Last, First" format
    if (piece.includes(",")) {
      const beforeComma = piece.split(",")[0].trim();
      const words = beforeComma.split(/\s+/).filter(Boolean);
      const last = words[words.length - 1];
      const norm = normalizeSurnameToken(last || "");
      if (norm.length >= 2) out.add(norm);
      continue;
    }
    // "F. M. Last" or "First Last" format: take last non-initial word
    const words = piece
      .split(/\s+/)
      .map((w) => w.replace(/\.+$/, ""))
      .filter((w) => w.length >= 2);
    if (words.length > 0) {
      const last = normalizeSurnameToken(words[words.length - 1]);
      if (last.length >= 2) out.add(last);
      // Also accept first word in case of "Last FM" citation formatting
      const first = normalizeSurnameToken(words[0]);
      if (first.length >= 3) out.add(first);
    }
  }
  return out;
}

type IndexedLibraryItem = {
  item: LibraryCandidate;
  doi: string;
  arxiv: string;
  isbn: string;
  normTitle: string;
  tokenSet: Set<string>;
  surnames: Set<string>;
};

function toSummary(item: LibraryCandidate, score: number): MatchedItemSummary {
  return {
    itemKey: item.itemKey,
    libraryID: item.libraryID,
    title: item.title,
    creators: item.creators,
    ...(item.year !== undefined ? { year: item.year } : {}),
    ...(item.doi ? { doi: item.doi } : {}),
    ...(item.hasPdf !== undefined ? { hasPdf: item.hasPdf } : {}),
    ...(item.glossaBodyReady !== undefined
      ? { glossaBodyReady: item.glossaBodyReady }
      : {}),
    link: `glossa://item/${item.libraryID}/${item.itemKey}`,
    score: Math.round(score * 1000) / 1000,
  };
}

function setsOverlapCount(a: Set<string>, b: Set<string>): number {
  let count = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of small) {
    if (large.has(tok)) count++;
  }
  return count;
}

function hasSurnameOverlap(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const s of a) {
    if (b.has(s)) return true;
  }
  return false;
}

/**
 * Match a batch of reference entries against a Zotero library snapshot.
 */
export function matchReferencesBatch(
  queries: readonly ReferenceQuery[],
  libraryItems: readonly LibraryCandidate[],
): ReferenceBatchResult {
  const byDoi = new Map<string, IndexedLibraryItem>();
  const byArxiv = new Map<string, IndexedLibraryItem>();
  const byIsbn = new Map<string, IndexedLibraryItem>();
  const byNormTitle = new Map<string, IndexedLibraryItem[]>();
  const indexed: IndexedLibraryItem[] = [];

  for (const item of libraryItems) {
    const doi =
      normalizeDoi(item.doi) ||
      normalizeDoi(item.url) ||
      normalizeDoi(item.extra);
    const arxiv =
      extractArxivId(item.url) ||
      extractArxivId(item.extra) ||
      extractArxivId(item.doi);
    const isbn = normalizeIsbn(item.isbn);
    const normTitle = normalizeTitle(item.title || "");
    const tokenSet = new Set(tokenizeTitle(normTitle));
    const surnames = extractSurnamesFromList(item.creators);
    const entry: IndexedLibraryItem = {
      item,
      doi,
      arxiv,
      isbn,
      normTitle,
      tokenSet,
      surnames,
    };
    indexed.push(entry);
    if (doi && !byDoi.has(doi)) byDoi.set(doi, entry);
    if (arxiv && !byArxiv.has(arxiv)) byArxiv.set(arxiv, entry);
    if (isbn && !byIsbn.has(isbn)) byIsbn.set(isbn, entry);
    if (normTitle.length >= 6) {
      const list = byNormTitle.get(normTitle);
      if (list) list.push(entry);
      else byNormTitle.set(normTitle, [entry]);
    }
  }

  const results: ReferenceMatchEntry[] = [];
  let matchedCount = 0;
  let uncertainCount = 0;

  for (let i = 0; i < queries.length; i++) {
    const q = queries[i];
    const queryDoi = normalizeDoi(q.doi) || normalizeDoi(q.raw);
    const queryArxiv = extractArxivId(q.arxivId) || extractArxivId(q.raw);
    const queryIsbn = normalizeIsbn(q.isbn);
    const queryYear =
      extractReferenceYear(q.year) ?? extractReferenceYear(q.raw);
    const rawTitle = (q.title || "").trim();
    const normQueryTitle = normalizeTitle(rawTitle);
    const queryTitleTokens = new Set(tokenizeTitle(normQueryTitle));
    const rawTokens =
      queryTitleTokens.size === 0 && q.raw
        ? new Set(tokenizeTitle(normalizeTitle(q.raw)))
        : undefined;
    const querySurnames = extractSurnamesFromList(
      q.authors || (q.raw ? q.raw.slice(0, 140) : undefined),
    );

    const base: Pick<
      ReferenceMatchEntry,
      "index" | "refId" | "queryTitle" | "queryYear" | "queryDoi"
    > = {
      index: i,
      ...(q.refId ? { refId: q.refId } : {}),
      ...(rawTitle ? { queryTitle: rawTitle } : {}),
      ...(queryYear !== undefined ? { queryYear } : {}),
      ...(queryDoi ? { queryDoi } : {}),
    };

    // 1. Exact DOI match
    if (queryDoi && byDoi.has(queryDoi)) {
      const hit = byDoi.get(queryDoi)!;
      matchedCount++;
      results.push({
        ...base,
        matched: true,
        confidence: "exact-doi",
        reason: `DOI exact match (${queryDoi})`,
        match: toSummary(hit.item, 1.0),
      });
      continue;
    }

    // 2. Exact arXiv ID or ISBN match
    if (queryArxiv && byArxiv.has(queryArxiv)) {
      const hit = byArxiv.get(queryArxiv)!;
      matchedCount++;
      results.push({
        ...base,
        matched: true,
        confidence: "exact-id",
        reason: `arXiv ID exact match (${queryArxiv})`,
        match: toSummary(hit.item, 0.98),
      });
      continue;
    }
    if (queryIsbn && byIsbn.has(queryIsbn)) {
      const hit = byIsbn.get(queryIsbn)!;
      matchedCount++;
      results.push({
        ...base,
        matched: true,
        confidence: "exact-id",
        reason: `ISBN exact match (${queryIsbn})`,
        match: toSummary(hit.item, 0.98),
      });
      continue;
    }

    // 3. Exact normalized title match
    if (normQueryTitle.length >= 8 && byNormTitle.has(normQueryTitle)) {
      const list = byNormTitle.get(normQueryTitle)!;
      // Pick best matching year/author if duplicates exist in library.
      const best =
        list.find(
          (cand) =>
            (queryYear !== undefined &&
              cand.item.year !== undefined &&
              Math.abs(cand.item.year - queryYear) <= 1) ||
            hasSurnameOverlap(querySurnames, cand.surnames),
        ) || list[0];
      const yearMismatch =
        queryYear !== undefined &&
        best.item.year !== undefined &&
        Math.abs(best.item.year - queryYear) > 2;
      const authorOk = hasSurnameOverlap(querySurnames, best.surnames);

      if (
        yearMismatch &&
        querySurnames.size > 0 &&
        !authorOk &&
        normQueryTitle.length < 24
      ) {
        uncertainCount++;
        results.push({
          ...base,
          matched: false,
          confidence: "uncertain",
          reason: "Short exact title matched, but year and author differ.",
          candidates: [toSummary(best.item, 0.65)],
        });
      } else {
        matchedCount++;
        results.push({
          ...base,
          matched: true,
          confidence: "exact-title",
          reason: "Exact normalized title match",
          match: toSummary(best.item, 0.96),
        });
      }
      continue;
    }

    // 4. Fuzzy title + author/year scoring across library
    const scored: Array<{
      entry: IndexedLibraryItem;
      titleSim: number;
      authorMatch: boolean;
      yearDiff?: number;
      combined: number;
    }> = [];

    for (const entry of indexed) {
      if (entry.tokenSet.size === 0) continue;

      let titleSim: number;
      if (queryTitleTokens.size > 0) {
        const overlap = setsOverlapCount(queryTitleTokens, entry.tokenSet);
        if (overlap === 0) continue;
        const dice =
          (2 * overlap) / (queryTitleTokens.size + entry.tokenSet.size);
        const minSize = Math.min(queryTitleTokens.size, entry.tokenSet.size);
        const maxSize = Math.max(queryTitleTokens.size, entry.tokenSet.size);
        const containment =
          minSize >= 4 && maxSize / minSize <= 2.4
            ? (overlap / minSize) * 0.92
            : 0;
        titleSim = Math.max(dice, containment);
      } else if (rawTokens && rawTokens.size > 0 && entry.tokenSet.size >= 3) {
        // Fallback when only unparsed `raw` citation string was provided:
        // check what fraction of the library item's title tokens appear in `raw`.
        const overlap = setsOverlapCount(entry.tokenSet, rawTokens);
        const coverage = overlap / entry.tokenSet.size;
        if (coverage < 0.72) continue;
        titleSim = coverage * 0.9;
      } else {
        continue;
      }

      if (titleSim < 0.5) continue;

      const authorMatch = hasSurnameOverlap(querySurnames, entry.surnames);
      const yearDiff =
        queryYear !== undefined && entry.item.year !== undefined
          ? Math.abs(queryYear - entry.item.year)
          : undefined;

      let combined = titleSim;
      if (authorMatch) combined += 0.08;
      if (yearDiff === 0) combined += 0.06;
      else if (yearDiff === 1) combined += 0.03;
      else if (yearDiff !== undefined && yearDiff >= 3) combined -= 0.1;

      scored.push({
        entry,
        titleSim,
        authorMatch,
        yearDiff,
        combined: Math.min(0.95, Math.max(0, combined)),
      });
    }

    scored.sort((a, b) => b.combined - a.combined || b.titleSim - a.titleSim);
    const top = scored[0];

    if (!top) {
      results.push({
        ...base,
        matched: false,
        confidence: "none",
        reason: "No matching item found in library",
      });
      continue;
    }

    const yearOk = top.yearDiff !== undefined && top.yearDiff <= 1;
    const yearSevereMismatch = top.yearDiff !== undefined && top.yearDiff >= 3;
    const corroborated = top.authorMatch || yearOk;

    if (
      (top.titleSim >= 0.85 && !yearSevereMismatch) ||
      (top.titleSim >= 0.72 && top.authorMatch && !yearSevereMismatch) ||
      (top.titleSim >= 0.76 && yearOk)
    ) {
      matchedCount++;
      const confidence: ReferenceMatchConfidence =
        top.titleSim >= 0.85 || (top.authorMatch && yearOk) ? "high" : "medium";
      const signals: string[] = [
        `title similarity ${Math.round(top.titleSim * 100)}%`,
      ];
      if (top.authorMatch) signals.push("author matched");
      if (yearOk) signals.push("year matched");
      results.push({
        ...base,
        matched: true,
        confidence,
        reason: signals.join(", "),
        match: toSummary(top.entry.item, top.combined),
      });
      continue;
    }

    if (top.titleSim >= 0.55 && corroborated && top.combined >= 0.58) {
      uncertainCount++;
      results.push({
        ...base,
        matched: false,
        confidence: "uncertain",
        reason: `Possible candidate (title similarity ${Math.round(top.titleSim * 100)}%)`,
        candidates: scored
          .slice(0, 2)
          .filter((s) => s.combined >= 0.55)
          .map((s) => toSummary(s.entry.item, s.combined)),
      });
      continue;
    }

    results.push({
      ...base,
      matched: false,
      confidence: "none",
      reason: "No confident match found in library",
    });
  }

  return {
    summary: {
      total: queries.length,
      matchedCount,
      uncertainCount,
      unmatchedCount: queries.length - matchedCount - uncertainCount,
    },
    results,
  };
}
