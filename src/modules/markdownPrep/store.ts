/** Native Zotero Markdown attachments; resources are flat for native ZIP sync. */
import { config } from "../../../package.json";
import { mimeFromFilename, planHostedBody } from "./assets";
import {
  cacheEntryDirName,
  cacheEntryPath,
  ensureDirectory,
  findAnyCacheEntry,
  isSafeRelativePath,
  loadCacheEntry,
  loadCacheIndex,
  pathExists,
  readBytes,
  readText,
  saveCacheIndex,
  upsertCacheIndex,
  writeBytesAtomic,
  writeCacheEntry,
  writeTextAtomic,
  type CacheEntryMeta,
} from "./journal";
import { bodySha1, parseBodyMeta, serializeBodyMeta } from "./meta";
import { bodyStagingDir, paths } from "../../utils/paths";
import {
  BODY_SCHEMA_VERSION,
  CONVERTER_VERSION,
  type BlockLoc,
  type HostedBodyMeta,
  type HostedBodyPlan,
  type HostedResource,
  type ParsedBody,
  type PrepState,
  type SourceFingerprint,
} from "./types";
export const HOSTED_TITLE_PREFIX = "[Glossa] Body · ";
export const HOSTED_CONTENT_TYPE = "text/markdown";
export const HOSTED_BLOCKS_FILENAME = "glossa-blocks.json";
export const HOSTED_BLOCKS_VERSION = 1;
const MAX_BODY_BYTES = 64 * 1024 * 1024,
  META_SCAN_BYTES = 64 * 1024,
  ASSET_VERSION_LENGTH = 16;
const BUNDLE_ASSET_PREFIX = "glossa-asset-";
const ASSET_RE = /^glossa-asset-[0-9a-f]{16}-\d{1,4}\.[a-z0-9]{1,8}$/;

export type HostedBlocksFile = {
  v: typeof HOSTED_BLOCKS_VERSION;
  sourceKey: string;
  bodySha1: string;
  blocks: BlockLoc[];
};
export type HostedAttachmentRead = {
  attachment: Zotero.Item;
  meta: HostedBodyMeta;
  /** Body text without the first-line metadata comment. */
  markdown: string;
  userModified: boolean;
};

export type BundleWriteOptions = {
  status: "done" | "partial";
  configVersion: string;
  /** Explicit user choice: replace a body edited outside Glossa. */
  force?: boolean;
};
export function hostedTitleFor(pdfFilename: string): string {
  const name = String(pdfFilename || "paper.pdf").trim() || "paper.pdf";
  return `${HOSTED_TITLE_PREFIX}${name}`;
}

export function isHostedTitle(title: string | undefined): boolean {
  return Boolean(title && title.startsWith(HOSTED_TITLE_PREFIX));
}

/** Body after the first-line metadata comment. */
export function stripBodyMeta(text: string): string {
  const newline = text.indexOf("\n");
  return newline >= 0 ? text.slice(newline + 1) : "";
}

/** `relative` keeps real links; `placeholder` marks a body with no resources. */
export function hostedAssetMode(
  plan: HostedBodyPlan,
): "relative" | "placeholder" {
  return plan.resources.length > 0 || plan.placeholders === 0
    ? "relative"
    : "placeholder";
}

export type BuildHostedMetaInput = {
  source: SourceFingerprint;
  parser: HostedBodyMeta["parser"];
  processorVersion?: string;
  schemaVersion?: string;
  converterVersion?: string;
  configVersion: string;
  status: "done" | "partial";
  quality: HostedBodyMeta["quality"];
  pageCount: number;
  generatedAt: string;
  assetMode: "relative" | "placeholder";
  remote?: HostedBodyMeta["remote"];
  bodyMarkdown: string;
};

export function buildHostedMeta(input: BuildHostedMetaInput): HostedBodyMeta {
  return {
    v: BODY_SCHEMA_VERSION,
    sourceKey: input.source.attachmentKey,
    ...(input.source.parentKey ? { parentKey: input.source.parentKey } : {}),
    md5: input.source.md5,
    size: input.source.size,
    mtime: input.source.mtime,
    pageCount: Math.max(
      0,
      Math.round(input.pageCount || input.source.pageCount || 0),
    ),
    parser: input.parser,
    ...(input.processorVersion ? { modelVersion: input.processorVersion } : {}),
    ...(input.schemaVersion ? { schemaVersion: input.schemaVersion } : {}),
    converterVersion: input.converterVersion || CONVERTER_VERSION,
    configVersion: input.configVersion,
    status: input.status,
    quality: input.quality,
    generatedAt: input.generatedAt,
    assetMode: input.assetMode,
    ...(input.remote ? { remote: input.remote } : {}),
    bodySha1: bodySha1(input.bodyMarkdown),
  };
}

/** Cheap freshness check against the metadata written with the body. */
export function metaMatchesSource(
  meta: HostedBodyMeta,
  current: { size: number; mtime: number } | undefined,
): boolean {
  if (!current) return false;
  return meta.size === current.size && meta.mtime === current.mtime;
}
export function hostedAssetToken(
  meta: HostedBodyMeta,
  resources: { relativePath: string; bytes: Uint8Array }[],
): string {
  const parts = resources
    .filter((resource) => isSafeRelativePath(resource.relativePath))
    .map(
      (resource) => `${resource.relativePath}#${bytesHashHex(resource.bytes)}`,
    )
    .sort();
  return bodySha1(`${meta.bodySha1}|${parts.join("|")}`).slice(
    0,
    ASSET_VERSION_LENGTH,
  );
}

/** Safe lowercase extension for a flat asset filename; `bin` when unknown. */
export function bundleAssetExtension(relativePath: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(String(relativePath || ""));
  if (!match) return "bin";
  const lower = match[1].toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(lower) ? lower : "bin";
}

/**
 * Flat asset filename inside the PDF storage directory. No subdirectory is
 * used because Zotero's attachment ZIP download cannot create one. The name is
 * ASCII-safe (`glossa-asset-<token>-<index>.<ext>`), so a Windows download never
 * applies getValidFileName mangling.
 */
export function bundleAssetFileName(
  token: string,
  index: number,
  relativePath: string,
): string {
  return `${BUNDLE_ASSET_PREFIX}${token}-${Math.max(0, Math.floor(index))}.${bundleAssetExtension(relativePath)}`;
}

/**
 * Map the plan's resources (sorted by relative path for determinism) to their
 * flat filenames. Pure: the same body/resources always produce the same names.
 */
export function planBundleAssetFiles(
  token: string,
  resources: { relativePath: string }[],
): Map<string, string> {
  const files = new Map<string, string>();
  const sorted = resources
    .filter((resource) => isSafeRelativePath(resource.relativePath))
    .map((resource) => resource.relativePath)
    .sort();
  sorted.forEach((relative, index) => {
    files.set(relative, bundleAssetFileName(token, index, relative));
  });
  return files;
}

/** Rewrite relative image links to the flat filenames used beside body.md. */
export function applyBundleAssetLinks(
  markdown: string,
  files: Map<string, string>,
): string {
  return rewriteBundleAssetLinks(markdown, files).markdown;
}

type OffsetSpan = { start: number; oldLen: number; newLen: number };

function rewriteBundleAssetLinks(
  markdown: string,
  files: Map<string, string>,
): { markdown: string; mapOffset: (pos: number) => number } {
  if (files.size === 0 || !markdown) {
    return { markdown, mapOffset: (pos) => pos };
  }
  const patterns: Array<{ needle: string; replacement: string }> = [];
  for (const [relative, fileName] of files) {
    patterns.push({ needle: `](${relative})`, replacement: `](${fileName})` });
    patterns.push({
      needle: `](<${relative}>)`,
      replacement: `](<${fileName}>)`,
    });
    for (const quote of ['"', "'"]) {
      patterns.push({
        needle: `](${relative} ${quote}`,
        replacement: `](${fileName} ${quote}`,
      });
      patterns.push({
        needle: `](<${relative}> ${quote}`,
        replacement: `](<${fileName}> ${quote}`,
      });
    }
  }
  // Longer needles first prevents prefix collisions at the same index.
  patterns.sort((a, b) => b.needle.length - a.needle.length);

  const edits: Array<OffsetSpan & { replacement: string }> = [];
  let cursor = 0;
  while (cursor < markdown.length) {
    let bestIdx = -1;
    let bestPat: { needle: string; replacement: string } | undefined;
    for (const pat of patterns) {
      const idx = markdown.indexOf(pat.needle, cursor);
      if (idx < 0) continue;
      if (
        bestIdx < 0 ||
        idx < bestIdx ||
        (idx === bestIdx && pat.needle.length > (bestPat?.needle.length || 0))
      ) {
        bestIdx = idx;
        bestPat = pat;
      }
    }
    if (bestIdx < 0 || !bestPat) break;
    edits.push({
      start: bestIdx,
      oldLen: bestPat.needle.length,
      newLen: bestPat.replacement.length,
      replacement: bestPat.replacement,
    });
    cursor = bestIdx + bestPat.needle.length;
  }

  if (edits.length === 0) {
    return { markdown, mapOffset: (pos) => pos };
  }

  const parts: string[] = [];
  let last = 0;
  for (const edit of edits) {
    parts.push(markdown.slice(last, edit.start), edit.replacement);
    last = edit.start + edit.oldLen;
  }
  parts.push(markdown.slice(last));
  const rewritten = parts.join("");

  const mapOffset = (pos: number): number => {
    let shift = 0;
    for (const edit of edits) {
      if (pos <= edit.start) break;
      const oldEnd = edit.start + edit.oldLen;
      if (pos >= oldEnd) {
        shift += edit.newLen - edit.oldLen;
      } else {
        // Position fell inside a replaced link token; clamp to replacement end.
        return edit.start + shift + edit.newLen;
      }
    }
    return Math.max(0, Math.min(rewritten.length, pos + shift));
  };

  return { markdown: rewritten, mapOffset };
}

const HOSTED_PAGE_RE =
  /<!--\s*page\s+(\d+)(?:\s*\(printed\s+([^)]+)\))?\s*-->/gi;
const HOSTED_IMG_LINK_RE =
  /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\s*\)/g;

function extractHostedPageAssetLinks(
  hostedMarkdown: string,
): Map<number, string[]> {
  const byPage = new Map<number, string[]>();
  const markers: Array<{ pageIndex: number; index: number }> = [];
  HOSTED_PAGE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HOSTED_PAGE_RE.exec(hostedMarkdown)) !== null) {
    const p = Number(m[1]);
    if (Number.isInteger(p) && p >= 1) {
      markers.push({ pageIndex: p - 1, index: m.index });
    }
  }
  for (let i = 0; i < markers.length; i++) {
    const start = markers[i].index;
    const end =
      i + 1 < markers.length ? markers[i + 1].index : hostedMarkdown.length;
    const slice = hostedMarkdown.slice(start, end);
    const links: string[] = [];
    HOSTED_IMG_LINK_RE.lastIndex = 0;
    let img: RegExpExecArray | null;
    while ((img = HOSTED_IMG_LINK_RE.exec(slice)) !== null) {
      const ref = (img[1] || img[2] || "").trim();
      if (ref && isSafeRelativePath(ref)) links.push(ref);
    }
    if (links.length) byPage.set(markers[i].pageIndex, links);
  }
  return byPage;
}

/**
 * Remap block offsets (`mdStart`/`mdEnd`), `assetPath` references, and inline
 * links to match the flat hosted Markdown bundle written inside
 * `storage/<attachmentKey>/`, so `glossa-blocks.json` syncs cleanly across
 * devices via Zotero / WebDAV without needing local cache files.
 */
export function remapBlocksForHostedBundle(
  blocks: readonly BlockLoc[],
  planMarkdown: string,
  files: Map<string, string>,
): { markdown: string; blocks: BlockLoc[] } {
  const { markdown, mapOffset } = rewriteBundleAssetLinks(planMarkdown, files);
  if (!blocks.length) return { markdown, blocks: [] };

  const normalizedFiles = new Map<string, string>();
  for (const [rel, flat] of files) {
    normalizedFiles.set(rel, flat);
    const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    normalizedFiles.set(clean, flat);
  }

  const pageAssets = extractHostedPageAssetLinks(markdown);
  const perPageImageOrd = new Map<number, number>();

  const remapped = blocks.map((block) => {
    const mdStart = mapOffset(block.mdStart);
    const mdEnd = Math.max(mdStart, mapOffset(block.mdEnd));
    let assetPath = block.assetPath;
    if (assetPath) {
      const clean = assetPath.replace(/\\/g, "/").replace(/^\.\//, "");
      assetPath =
        normalizedFiles.get(assetPath) ??
        normalizedFiles.get(clean) ??
        assetPath;
    }
    if (block.type === "image") {
      const ord = perPageImageOrd.get(block.pageIndex) ?? 0;
      perPageImageOrd.set(block.pageIndex, ord + 1);
      if (!assetPath) {
        const links = pageAssets.get(block.pageIndex);
        if (links && ord < links.length) assetPath = links[ord];
      }
    }
    const text =
      block.text !== undefined
        ? applyBundleAssetLinks(block.text, files)
        : undefined;
    return {
      ...block,
      mdStart,
      mdEnd,
      ...(assetPath ? { assetPath } : {}),
      ...(text !== undefined ? { text } : {}),
    };
  });

  return { markdown, blocks: remapped };
}

export function serializeHostedBlocks(file: HostedBlocksFile): string {
  return JSON.stringify(file);
}

export function parseHostedBlocks(
  raw: string,
  expectedSourceKey?: string,
  expectedBodySha1?: string,
): HostedBlocksFile | undefined {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  if (parsed.v !== HOSTED_BLOCKS_VERSION) return undefined;
  if (typeof parsed.sourceKey !== "string" || !parsed.sourceKey) {
    return undefined;
  }
  if (expectedSourceKey && parsed.sourceKey !== expectedSourceKey) {
    return undefined;
  }
  if (typeof parsed.bodySha1 !== "string") return undefined;
  if (expectedBodySha1 && parsed.bodySha1 !== expectedBodySha1) {
    return undefined;
  }
  if (!Array.isArray(parsed.blocks)) return undefined;
  return parsed as HostedBlocksFile;
}
function ioUtils(): typeof IOUtils {
  return ztoolkit.getGlobal("IOUtils") as typeof IOUtils;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  if (error && typeof error === "object") {
    const record = error as { message?: unknown };
    if (typeof record.message === "string") return record.message;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export async function fileStat(
  path: string,
): Promise<{ size: number; mtime: number } | undefined> {
  try {
    const stat = await ioUtils().stat(path);
    return { size: stat.size || 0, mtime: stat.lastModified || 0 };
  } catch {
    return undefined;
  }
}

async function currentStat(
  pdf: Zotero.Item,
): Promise<{ size: number; mtime: number } | undefined> {
  try {
    const path = await pdf.getFilePathAsync();
    return path ? await fileStat(path) : undefined;
  } catch {
    return undefined;
  }
}

/** Read at most the metadata line of a candidate legacy hosted attachment. */
async function readMetaHead(
  attachment: Zotero.Item,
): Promise<HostedBodyMeta | undefined> {
  let path: string | false;
  try {
    path = await attachment.getFilePathAsync();
  } catch {
    return undefined;
  }
  if (!path) return undefined;
  try {
    const bytes = await ioUtils().read(path, { maxBytes: META_SCAN_BYTES });
    const head = new TextDecoder("utf-8").decode(bytes);
    return parseBodyMeta(head);
  } catch {
    return undefined;
  }
}

/** True when items and files can be created in this library. */
export function isLibraryWritable(libraryID: number): boolean {
  try {
    const library = Zotero.Libraries.get(libraryID);
    if (!library) return false;
    return Boolean(library.editable) && library.filesEditable !== false;
  } catch {
    return false;
  }
}
const MAX_MD5_CACHE = 128;
const md5FallbackCache = new Map<
  string,
  { size: number; mtime: number; md5: string }
>();

async function readLocalPdfMd5Fallback(
  pdf: Zotero.Item,
  current: { size: number; mtime: number },
): Promise<string> {
  const key = `${pdf.libraryID}:${pdf.key}`;
  const cached = md5FallbackCache.get(key);
  if (
    cached &&
    cached.size === current.size &&
    cached.mtime === current.mtime
  ) {
    return cached.md5;
  }
  try {
    const path = await pdf.getFilePathAsync();
    if (!path || typeof Zotero.Utilities?.Internal?.md5Async !== "function") {
      return "";
    }
    const computed = String(
      (await Zotero.Utilities.Internal.md5Async(path)) || "",
    )
      .toLowerCase()
      .trim();
    if (computed) {
      if (md5FallbackCache.size >= MAX_MD5_CACHE) {
        const oldest = md5FallbackCache.keys().next().value;
        if (oldest !== undefined) md5FallbackCache.delete(oldest);
      }
      md5FallbackCache.set(key, {
        size: current.size,
        mtime: current.mtime,
        md5: computed,
      });
    }
    return computed;
  } catch {
    return "";
  }
}

async function bodyStillMatches(
  pdf: Zotero.Item,
  meta: HostedBodyMeta,
  current: { size: number; mtime: number } | undefined,
): Promise<boolean> {
  if (!current) return false;
  if (meta.size !== current.size) return false;
  const expectedMd5 = String(meta.md5 || "")
    .toLowerCase()
    .trim();
  let hash: string;
  try {
    hash = String((await pdf.attachmentHash) || "")
      .toLowerCase()
      .trim();
  } catch {
    hash = "";
  }
  if (metaMatchesSource(meta, current)) {
    if (!hash || !expectedMd5) return true;
    return hash === expectedMd5;
  }
  // Cross-device sync (e.g., Windows -> Linux via Zotero/WebDAV ZIP) often
  // shifts file mtime even though the PDF bytes are identical. Fall back to
  // content MD5 verification when size matches.
  if (!expectedMd5) return false;
  if (hash) return hash === expectedMd5;
  const computed = await readLocalPdfMd5Fallback(pdf, current);
  return Boolean(computed) && computed === expectedMd5;
}
async function itemFromRelated(
  pdf: Zotero.Item,
  key: string,
): Promise<Zotero.Item | undefined> {
  try {
    return (
      Zotero.Items.getByLibraryAndKey(pdf.libraryID, key) ||
      (await Zotero.Items.getByLibraryAndKeyAsync(pdf.libraryID, key)) ||
      undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * Find the legacy hosted attachment that belongs to exactly this source PDF.
 * The candidate's own first-line metadata (sourceKey) decides, so a parent with
 * several PDFs never mixes bodies.
 */
export async function findHostedAttachment(
  pdf: Zotero.Item,
  knownAttachmentKey?: string,
): Promise<Zotero.Item | undefined> {
  if (!pdf?.isPDFAttachment()) return undefined;
  const seen = new Set<string>();
  const candidates: Zotero.Item[] = [];
  const push = (item: Zotero.Item | undefined) => {
    if (!item || item.deleted || seen.has(item.key)) return;
    if (!isHostedTitle(item.getField("title") as string)) return;
    if (item.attachmentContentType !== HOSTED_CONTENT_TYPE) return;
    seen.add(item.key);
    candidates.push(item);
  };
  if (knownAttachmentKey) {
    try {
      const known =
        Zotero.Items.getByLibraryAndKey(pdf.libraryID, knownAttachmentKey) ||
        (await Zotero.Items.getByLibraryAndKeyAsync(
          pdf.libraryID,
          knownAttachmentKey,
        ));
      if (known) push(known);
    } catch {
      // A stale journal key is ignored; discovery below still runs.
    }
  }
  const parent = pdf.parentItem;
  if (parent) {
    const childIDs = parent.getAttachments();
    if (childIDs.length) {
      try {
        const children = await Zotero.Items.getAsync(childIDs);
        for (const child of children) push(child || undefined);
      } catch {
        for (const id of childIDs) {
          try {
            push(Zotero.Items.get(id) || undefined);
          } catch {
            // Skip an unreadable child.
          }
        }
      }
    }
  } else {
    // A file attachment cannot have children; the hosted body is related in
    // the same library instead.
    for (const key of pdf.relatedItems || []) {
      push(await itemFromRelated(pdf, key));
    }
  }
  for (const candidate of candidates) {
    const meta = await readMetaHead(candidate);
    if (meta && meta.sourceKey === pdf.key) return candidate;
  }
  return undefined;
}

/** True when the file exists and is our legacy hosted body for this source. */
export async function readHostedAttachment(
  attachment: Zotero.Item,
): Promise<HostedAttachmentRead | undefined> {
  let path: string | false;
  try {
    path = await attachment.getFilePathAsync();
  } catch {
    return undefined;
  }
  if (!path || !(await pathExists(path))) return undefined;
  const stat = await fileStat(path);
  if (!stat || stat.size > MAX_BODY_BYTES) return undefined;
  const text = await readText(path);
  if (text === undefined) return undefined;
  const meta = parseBodyMeta(text);
  if (!meta) return undefined;
  const body = stripBodyMeta(text);
  if (!body.trim()) return undefined;
  return {
    attachment,
    meta,
    markdown: body,
    userModified: bodySha1(body) !== meta.bodySha1,
  };
}

export type PreparedHostedBody = {
  plan: HostedBodyPlan;
  meta: HostedBodyMeta;
  /** Cache directory name derived from hash + parser/converter/config versions. */
  dirName: string;
};

/**
 * Deterministically turn a parsed body into the hosted Markdown + metadata.
 * Used both for the working cache and for the bundle, so the two can never
 * disagree about the body text.
 */
export function prepareHostedBody(
  body: ParsedBody,
  options: { status: "done" | "partial"; configVersion: string },
): PreparedHostedBody {
  const plan = planHostedBody(body);
  const meta = buildHostedMeta({
    source: body.source,
    parser: body.parserId,
    processorVersion: body.processorVersion,
    schemaVersion: body.schemaVersion,
    converterVersion: body.converterVersion,
    configVersion: options.configVersion,
    status: options.status,
    quality: body.quality.level,
    pageCount: body.source.pageCount,
    generatedAt: body.generatedAt,
    assetMode: hostedAssetMode(plan),
    remote: body.remote,
    bodyMarkdown: plan.markdown,
  });
  const dirName = cacheEntryDirName({
    md5: body.source.md5,
    parserId: body.parserId,
    converterVersion: body.converterVersion,
    configVersion: options.configVersion,
    processorVersion: body.processorVersion,
    schemaVersion: body.schemaVersion,
  });
  return { plan, meta, dirName };
}

/**
 * Write the parsed body into the content-addressed working cache. This happens
 * before the bundle so a cancelled/failed bundle write still leaves a
 * reconstructible result, and a repeat conversion never re-uploads.
 */
export async function cacheParsedBody(
  body: ParsedBody,
  options: { status: "done" | "partial"; configVersion: string },
): Promise<{ entry: CacheEntryMeta; prepared: PreparedHostedBody }> {
  const prepared = prepareHostedBody(body, options);
  const entry = await writeCacheEntry(
    {
      meta: prepared.meta,
      markdown: prepared.plan.markdown,
      blocks: body.blocks,
      resources: prepared.plan.resources,
    },
    prepared.dirName,
  );
  try {
    const index = upsertCacheIndex(await loadCacheIndex(), entry);
    await saveCacheIndex(index);
  } catch (error) {
    // The entry exists on disk even if the index update failed; the queue can
    // still reuse it next time via cache lookup fallbacks.
    ztoolkit.log("[Glossa] cache index update failed", error);
  }
  return { entry, prepared };
}
function bytesHashHex(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < bytes.length; index++) {
    hash ^= bytes[index];
    hash = Math.imul(hash, 0x01000193);
  }
  return (
    bytes.length.toString(16) + ":" + (hash >>> 0).toString(16).padStart(8, "0")
  );
}

async function readCachedBody(
  pdf: Zotero.Item,
  fingerprint: SourceFingerprint,
): Promise<{ markdown: string; meta: HostedBodyMeta } | undefined> {
  try {
    const index = await loadCacheIndex();
    const entry = findAnyCacheEntry(index, {
      md5: fingerprint.md5,
      size: fingerprint.size,
      mtime: fingerprint.mtime,
    });
    if (!entry) return undefined;
    const cached = await loadCacheEntry(entry.dir, "body");
    if (!cached || cached.meta.sourceKey !== pdf.key) return undefined;
    if (bodySha1(cached.markdown) !== cached.meta.bodySha1) return undefined;
    return { markdown: cached.markdown, meta: cached.meta };
  } catch {
    return undefined;
  }
}

export async function deleteBodyForPDF(
  pdf: Zotero.Item,
  key?: string,
): Promise<boolean> {
  return serializePdfTask(pdf, async () => {
    const attachment = await findHostedAttachment(pdf, key);
    if (!attachment || !isLibraryWritable(pdf.libraryID)) return false;
    const meta = await readMetaHead(attachment);
    if (!meta || meta.sourceKey !== pdf.key) return false;
    await Zotero.Items.trashTx([attachment.id]);
    return true;
  });
}
export type HostedWriteResult =
  | {
      ok: true;
      attachment: Zotero.Item;
      hostedAttachmentKey: string;
      bodyPath: string;
      assetCount: number;
      bodySha1: string;
    }
  | {
      ok: false;
      reason: "read-only" | "user-modified-body" | "internal-error";
      detail?: string;
      existing?: { valid: boolean };
    };
export type ContextBody = {
  markdown: string;
  meta: HostedBodyMeta;
  origin: "hosted-md" | "cache";
  bodyPath?: string;
  attachment?: Zotero.Item;
  fresh: boolean;
  userModified: boolean;
  sourceFileMissing?: boolean;
};
export type PreparedBodyRef = {
  origin: "hosted-md";
  fresh: boolean;
  userModified?: boolean;
  meta: HostedBodyMeta;
  attachment: Zotero.Item;
  info: { bodyPath?: string; legacyAttachmentKey: string };
};
export async function findPreparedBody(
  pdf: Zotero.Item,
  key?: string,
): Promise<PreparedBodyRef | undefined> {
  const attachment = await findHostedAttachment(pdf, key);
  const read = attachment && (await readHostedAttachment(attachment));
  if (!read || read.meta.sourceKey !== pdf.key) return undefined;
  return {
    origin: "hosted-md",
    fresh: await bodyStillMatches(pdf, read.meta, await currentStat(pdf)),
    userModified: read.userModified,
    meta: read.meta,
    attachment: read.attachment,
    info: {
      bodyPath: (await read.attachment.getFilePathAsync()) || undefined,
      legacyAttachmentKey: read.attachment.key,
    },
  };
}
export async function readBodyForContext(
  pdf: Zotero.Item,
  options: {
    legacyAttachmentKey?: string;
    fingerprint?: SourceFingerprint;
    allowCache?: boolean;
  } = {},
): Promise<ContextBody | undefined> {
  const attachment = await findHostedAttachment(
    pdf,
    options.legacyAttachmentKey,
  );
  const read = attachment && (await readHostedAttachment(attachment));
  const current = await currentStat(pdf);
  if (read && read.meta.sourceKey === pdf.key) {
    return {
      ...read,
      origin: "hosted-md",
      bodyPath: (await read.attachment.getFilePathAsync()) || undefined,
      fresh: await bodyStillMatches(pdf, read.meta, current),
      sourceFileMissing: !current,
    };
  }
  if (options.allowCache && options.fingerprint) {
    const cached = await readCachedBody(pdf, options.fingerprint);
    if (cached)
      return {
        ...cached,
        origin: "cache",
        fresh: await bodyStillMatches(pdf, cached.meta, current),
        userModified: false,
        sourceFileMissing: !current,
      };
  }
  return undefined;
}
export type PreparedLayout = {
  /** Clean Markdown text (matches `blocks` offsets when not user-modified). */
  markdown: string;
  meta: HostedBodyMeta;
  blocks: BlockLoc[];
  fresh: boolean;
  userModified: boolean;
  bodyPath?: string;
  hostedRoot?: string;
  cacheDir?: string;
};

const MAX_VISION_ASSET_BYTES = 10 * 1024 * 1024;

/**
 * Load the fresh Markdown body together with its cached layout map (`blocks.json`)
 * for PDF reader alignment. Never writes or hits the network.
 */
export async function readPreparedLayout(
  pdf: Zotero.Item,
  options: {
    legacyAttachmentKey?: string;
    fingerprint?: SourceFingerprint;
    allowCache?: boolean;
  } = {},
): Promise<PreparedLayout | undefined> {
  const body = await readBodyForContext(pdf, options);
  if (!body || !body.fresh) return undefined;
  const hostedRoot = body.bodyPath ? paths().parent(body.bodyPath) : undefined;
  let blocks: BlockLoc[] = [];
  let cacheDir: string | undefined;
  const markdown = body.markdown;

  // 1. Prefer the synced `glossa-blocks.json` shipped beside body.md inside
  //    the Zotero Markdown attachment storage directory (works across devices
  //    with zero local cache).
  // User edits can change both offsets and text, invalidating both maps.
  if (hostedRoot && !body.userModified) {
    try {
      const raw = await readText(
        paths().join(hostedRoot, HOSTED_BLOCKS_FILENAME),
      );
      if (raw) {
        const synced = parseHostedBlocks(raw, pdf.key, body.meta.bodySha1);
        if (synced && synced.blocks.length > 0) {
          blocks = synced.blocks;
        }
      }
    } catch {
      // Fall through to local cache lookup.
    }
  }

  // 2. Fallback to the local working cache for older bodies that have not yet
  //    been backfilled with `glossa-blocks.json`.
  if (blocks.length === 0 && !body.userModified) {
    try {
      const index = await loadCacheIndex();
      const entry = findAnyCacheEntry(index, {
        md5: body.meta.md5,
        size: body.meta.size,
        mtime: body.meta.mtime,
      });
      if (entry) {
        const cached = await loadCacheEntry(entry.dir, "layout");
        if (
          cached &&
          cached.meta.sourceKey === pdf.key &&
          bodySha1(cached.markdown) === cached.meta.bodySha1
        ) {
          if (cached.markdown === markdown) {
            blocks = cached.blocks;
            cacheDir = entry.dir;
          } else if (
            hostedRoot &&
            cached.meta.parser === body.meta.parser &&
            cached.meta.configVersion === body.meta.configVersion &&
            cached.meta.assetMode === "relative"
          ) {
            // Older bundles flatten image paths. Verify the remapped text,
            // rather than attaching offsets from another conversion of this PDF.
            const full = await loadCacheEntry(entry.dir);
            if (
              full &&
              full.markdown === cached.markdown &&
              full.resources.length
            ) {
              const files = planBundleAssetFiles(
                hostedAssetToken(full.meta, full.resources),
                full.resources,
              );
              const mapped = remapBlocksForHostedBundle(
                full.blocks,
                full.markdown,
                files,
              );
              if (mapped.markdown === markdown) blocks = mapped.blocks;
            }
          }
        }
      }
    } catch {
      // Missing or unreadable cache falls back to Markdown-only alignment.
    }
  }
  return {
    markdown,
    meta: body.meta,
    blocks,
    fresh: body.fresh,
    userModified: body.userModified,
    bodyPath: body.bodyPath,
    hostedRoot: hostedRoot || undefined,
    cacheDir,
  };
}

/** Read one figure/table asset referenced by a prepared layout block. */
export async function readPreparedAsset(
  layout: Pick<PreparedLayout, "hostedRoot" | "cacheDir">,
  assetPath: string,
  maxBytes?: number,
): Promise<
  { bytes: Uint8Array; mime: string; oversizedBytes?: number } | undefined
> {
  if (!isSafeRelativePath(assetPath)) return undefined;
  const normalized = assetPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (!segments.length) return undefined;
  const candidates: string[] = [];
  if (layout.hostedRoot && segments.length === 1) {
    candidates.push(paths().join(layout.hostedRoot, segments[0]));
  }
  if (layout.cacheDir) {
    candidates.push(
      paths().join(cacheEntryPath(layout.cacheDir), "resources", ...segments),
    );
  }
  if (layout.hostedRoot && segments.length > 1) {
    candidates.push(paths().join(layout.hostedRoot, ...segments));
  }
  const hardLimit =
    maxBytes !== undefined
      ? Math.min(MAX_VISION_ASSET_BYTES, maxBytes)
      : MAX_VISION_ASSET_BYTES;
  const mime = mimeFromFilename(normalized);
  for (const path of candidates) {
    const stat = await fileStat(path);
    if (!stat || stat.size <= 0) continue;
    if (stat.size > hardLimit) {
      if (maxBytes !== undefined) {
        return { bytes: new Uint8Array(0), mime, oversizedBytes: stat.size };
      }
      continue;
    }
    const bytes = await readBytes(path);
    if (!bytes || !bytes.byteLength) continue;
    if (bytes.byteLength > hardLimit) {
      if (maxBytes !== undefined) {
        return {
          bytes: new Uint8Array(0),
          mime,
          oversizedBytes: bytes.byteLength,
        };
      }
      continue;
    }
    return { bytes, mime };
  }
  return undefined;
}

/** Derive a tag from the same body the caller will actually index. */
export async function getBodyCacheTag(
  read: ContextBody | undefined,
  state?: Pick<PrepState, "updatedAt">,
): Promise<string> {
  const stat = read?.bodyPath && (await fileStat(read.bodyPath));
  return [
    state?.updatedAt || 0,
    read?.attachment?.key || "",
    read?.meta.bodySha1 || "",
    stat ? stat.size + ":" + stat.mtime : "",
    read?.userModified ? bodySha1(read.markdown) : read?.meta.bodySha1 || "",
  ].join("|");
}
export function safeMarkdownFilename(filename: string): string {
  let stem = String(filename || "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.pdf$/i, "")
    // Windows filenames cannot contain ASCII control characters.
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 61)
    .replace(/[. ]+$/g, "");
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem))
    stem = "_" + stem.slice(0, 60);
  return stem ? stem + ".md" : "glossa-body.md";
}
const writes = new Map<string, Promise<unknown>>();
function serializePdfTask<T>(
  pdf: Zotero.Item,
  fn: () => Promise<T>,
): Promise<T> {
  const key = pdf.libraryID + ":" + pdf.key;
  const next = (writes.get(key) || Promise.resolve()).catch(() => {}).then(fn);
  writes.set(key, next);
  const cleanup = () => {
    if (writes.get(key) === next) writes.delete(key);
  };
  // finally() would create a second, unobserved rejection when fn fails.
  void next.then(cleanup, cleanup);
  return next;
}
function serializeWrite(
  pdf: Zotero.Item,
  fn: () => Promise<HostedWriteResult>,
): Promise<HostedWriteResult> {
  return serializePdfTask(pdf, fn);
}
export function writeHostedBody(
  pdf: Zotero.Item,
  body: ParsedBody,
  options: BundleWriteOptions,
): Promise<HostedWriteResult> {
  return serializeWrite(pdf, () => {
    const p = prepareHostedBody(body, options);
    return commitHosted(pdf, p.meta, p.plan, body.blocks, options.force);
  });
}
export function writeHostedFromCache(
  pdf: Zotero.Item,
  cached: {
    meta: HostedBodyMeta;
    markdown: string;
    blocks?: BlockLoc[];
    resources: HostedResource[];
  },
  options: { force?: boolean } = {},
): Promise<HostedWriteResult> {
  return serializeWrite(pdf, async () => {
    if (bodySha1(cached.markdown) !== cached.meta.bodySha1)
      return {
        ok: false,
        reason: "internal-error",
        detail: "cache-body-corrupt",
      };
    return commitHosted(
      pdf,
      cached.meta,
      {
        markdown: cached.markdown,
        resources: cached.resources,
        resolved: cached.resources.length,
        placeholders: 0,
        warnings: [],
      },
      cached.blocks || [],
      options.force,
    );
  });
}
async function commitHosted(
  pdf: Zotero.Item,
  meta: HostedBodyMeta,
  plan: HostedBodyPlan,
  blocks: readonly BlockLoc[] = [],
  force = false,
): Promise<HostedWriteResult> {
  if (!isLibraryWritable(pdf.libraryID))
    return { ok: false, reason: "read-only" };
  if (meta.sourceKey !== pdf.key || !pdf.isPDFAttachment())
    return { ok: false, reason: "internal-error", detail: "source-mismatch" };
  let attachment = await findHostedAttachment(pdf);
  const old = attachment && (await readHostedAttachment(attachment));
  if (old?.userModified && !force)
    return {
      ok: false,
      reason: "user-modified-body",
      existing: { valid: true },
    };
  let staging: string | undefined;
  try {
    const resources = plan.resources.filter((r) =>
      isSafeRelativePath(r.relativePath),
    );
    if (resources.length > 10000) throw new Error("Too many assets");
    const files = planBundleAssetFiles(
      hostedAssetToken(meta, resources),
      resources,
    );
    const remapped = remapBlocksForHostedBundle(blocks, plan.markdown, files);
    const markdown = remapped.markdown;
    const { blocksFile: _ignoredBlocksFile, ...baseMeta } = meta;
    void _ignoredBlocksFile;
    meta = {
      ...baseMeta,
      ...(remapped.blocks.length > 0
        ? { blocksFile: HOSTED_BLOCKS_FILENAME }
        : {}),
      bodySha1: bodySha1(markdown),
    };
    const serialized = serializeBodyMeta(meta) + markdown;
    if (!attachment) {
      staging = paths().join(
        bodyStagingDir(),
        pdf.key + "-" + Date.now() + "-" + Math.random().toString(16).slice(2),
      );
      await ensureDirectory(staging);
      const stagedBody = paths().join(
        staging,
        safeMarkdownFilename(pdf.attachmentFilename || ""),
      );
      await writeTextAtomic(stagedBody, serialized);
      attachment = await Zotero.Attachments.importFromFile({
        file: stagedBody,
        libraryID: pdf.libraryID,
        parentItemID: pdf.parentItemID || undefined,
        collections: pdf.parentItemID ? undefined : pdf.getCollections(),
        title: hostedTitleFor(pdf.attachmentFilename || "paper.pdf"),
        contentType: HOSTED_CONTENT_TYPE,
      });
    }
    const wantedName = safeMarkdownFilename(pdf.attachmentFilename || "");
    if (attachment.attachmentFilename !== wantedName) {
      const renamed = await attachment.renameAttachmentFile(
        wantedName,
        false,
        false,
      );
      if (renamed !== true)
        throw new Error("Cannot safely rename Markdown attachment");
    }
    const bodyPath = await attachment.getFilePathAsync();
    if (!bodyPath) throw new Error("No local Markdown path");
    const root = paths().parent(bodyPath);
    if (!root) throw new Error("No Markdown storage directory");
    // Generation-addressed assets and position map first; the atomic Markdown
    // replacement commits the new generation for Zotero/WebDAV ZIP sync.
    for (const r of resources)
      await writeBytesAtomic(
        paths().join(root, files.get(r.relativePath)!),
        r.bytes,
      );
    if (remapped.blocks.length > 0) {
      await writeTextAtomic(
        paths().join(root, HOSTED_BLOCKS_FILENAME),
        serializeHostedBlocks({
          v: HOSTED_BLOCKS_VERSION,
          sourceKey: pdf.key,
          bodySha1: meta.bodySha1,
          blocks: remapped.blocks,
        }),
      );
    } else {
      await ioUtils().remove(paths().join(root, HOSTED_BLOCKS_FILENAME), {
        ignoreAbsent: true,
      });
    }
    await writeTextAtomic(bodyPath, serialized);
    attachment.setField(
      "title",
      hostedTitleFor(pdf.attachmentFilename || "paper.pdf"),
    );
    attachment.attachmentContentType = HOSTED_CONTENT_TYPE;
    if (!pdf.parentItemID) {
      attachment.addRelatedItem(pdf);
      pdf.addRelatedItem(attachment);
      await pdf.saveTx();
    }
    attachment.attachmentSyncState = "to_upload";
    await attachment.saveTx();
    const keep = new Set(files.values());
    for (const path of await ioUtils().getChildren(root)) {
      const name = paths().filename(path);
      if (
        ASSET_RE.test(name || "") &&
        !keep.has(name || "") &&
        (await ioUtils().stat(path)).type === "regular"
      )
        await ioUtils().remove(path);
    }
    return {
      ok: true,
      attachment,
      hostedAttachmentKey: attachment.key,
      bodyPath,
      assetCount: files.size,
      bodySha1: meta.bodySha1,
    };
  } catch (error) {
    return {
      ok: false,
      reason: "internal-error",
      detail: describeError(error),
      existing: { valid: !!old },
    };
  } finally {
    if (staging)
      await ioUtils().remove(staging, { recursive: true, ignoreAbsent: true });
  }
}
let cleanupPromise: Promise<void> | undefined;
export function cleanupLegacyPdfBundlesOnce(): Promise<void> {
  return (cleanupPromise ||= (async () => {
    const pref = config.prefsPrefix + ".markdown.bundleCleanupDone";
    if (Zotero.Prefs.get(pref, true)) return;
    await ioUtils().remove(
      paths().join(Zotero.DataDirectory.dir, "glossa", "bundle-sync"),
      { recursive: true, ignoreAbsent: true },
    );
    const search = new Zotero.Search();
    search.addCondition("itemType", "is", "attachment");
    const ids = await search.search();
    const items = ids.length ? await Zotero.Items.getAsync(ids) : [];
    for (const item of items) {
      if (!item || !item.isPDFAttachment() || !item.isStoredFileAttachment())
        continue;
      const pdfPath = await item.getFilePathAsync();
      if (!pdfPath || !(await pathExists(pdfPath))) continue;
      const root = paths().parent(pdfPath);
      if (!root) continue;
      for (const path of await ioUtils().getChildren(root)) {
        const name = paths().filename(path);
        if (
          (name === "glossa-body.md" ||
            name === "glossa-meta.json" ||
            ASSET_RE.test(name || "")) &&
          path !== pdfPath &&
          (await ioUtils().stat(path)).type === "regular"
        )
          await ioUtils().remove(path);
      }
    }
    Zotero.Prefs.set(pref, true, true);
  })().catch((error) => {
    cleanupPromise = undefined;
    throw error;
  }));
}

let backfillPromise: Promise<number> | undefined;

/**
 * Zero-cost migration for papers converted before v0.3.1: walks ONLY entries
 * already present in this machine's local `glossa/body/cache/`, and if the
 * corresponding hosted Markdown attachment exists on disk without
 * `glossa-blocks.json`, writes the remapped position map beside `body.md` and
 * marks the attachment `to_upload` so native Zotero/WebDAV sync propagates it
 * to other devices without re-running OCR.
 */
export function backfillHostedBlocksFromCacheOnce(): Promise<number> {
  return (backfillPromise ||= (async () => {
    const index = await loadCacheIndex();
    const allRows: CacheEntryMeta[] = [];
    const seenDirs = new Set<string>();
    for (const rows of Object.values(index.entries || {})) {
      for (const row of rows || []) {
        if (!row?.dir || seenDirs.has(row.dir)) continue;
        seenDirs.add(row.dir);
        allRows.push(row);
      }
    }
    if (!allRows.length) return 0;
    allRows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const libs =
      typeof Zotero.Libraries?.getAll === "function"
        ? Zotero.Libraries.getAll()
        : [];
    const writableLibIds = libs
      .filter((lib) => lib && isLibraryWritable(lib.libraryID))
      .map((lib) => lib.libraryID);
    if (
      !writableLibIds.length &&
      typeof Zotero.Libraries?.userLibraryID === "number" &&
      isLibraryWritable(Zotero.Libraries.userLibraryID)
    ) {
      writableLibIds.push(Zotero.Libraries.userLibraryID);
    }
    if (!writableLibIds.length) return 0;

    let backfilled = 0;
    for (const row of allRows) {
      try {
        const cached = await loadCacheEntry(row.dir);
        if (!cached || !cached.blocks.length || !cached.meta.sourceKey) {
          continue;
        }
        let pdf: Zotero.Item | undefined;
        for (const libId of writableLibIds) {
          const candidate =
            Zotero.Items.getByLibraryAndKey?.(libId, cached.meta.sourceKey) ||
            (await Zotero.Items.getByLibraryAndKeyAsync(
              libId,
              cached.meta.sourceKey,
            ));
          if (candidate && candidate.isPDFAttachment()) {
            pdf = candidate;
            break;
          }
        }
        if (!pdf) continue;

        const targetPdf = pdf;
        const wrote = await serializePdfTask(targetPdf, async () => {
          const hosted = await findHostedAttachment(targetPdf);
          if (!hosted) return false;
          const bodyPath = await hosted.getFilePathAsync();
          if (!bodyPath || !(await pathExists(bodyPath))) return false;
          const root = paths().parent(bodyPath);
          if (!root) return false;

          const read = await readHostedAttachment(hosted);
          if (
            !read ||
            read.userModified ||
            read.meta.sourceKey !== targetPdf.key
          )
            return false;
          if (
            read.meta.md5 &&
            cached.meta.md5 &&
            read.meta.md5.toLowerCase() !== cached.meta.md5.toLowerCase()
          ) {
            return false;
          }

          const blocksPath = paths().join(root, HOSTED_BLOCKS_FILENAME);
          if (
            read.meta.blocksFile === HOSTED_BLOCKS_FILENAME &&
            (await pathExists(blocksPath))
          ) {
            const existingRaw = await readText(blocksPath);
            if (
              existingRaw &&
              parseHostedBlocks(existingRaw, targetPdf.key, read.meta.bodySha1)
            ) {
              return false;
            }
          }

          const safeResources = cached.resources.filter((r) =>
            isSafeRelativePath(r.relativePath),
          );
          const files = planBundleAssetFiles(
            hostedAssetToken(cached.meta, safeResources),
            safeResources,
          );
          const remapped = remapBlocksForHostedBundle(
            cached.blocks,
            cached.markdown,
            files,
          );
          if (bodySha1(remapped.markdown) !== read.meta.bodySha1) {
            return false;
          }

          await writeTextAtomic(
            blocksPath,
            serializeHostedBlocks({
              v: HOSTED_BLOCKS_VERSION,
              sourceKey: targetPdf.key,
              bodySha1: read.meta.bodySha1,
              blocks: remapped.blocks,
            }),
          );
          // Update the first-line header comment with `blocksFile` (leaving the
          // Markdown body untouched) so the primary file's MD5/mtime change and
          // Zotero Storage / WebDAV reliably re-zip and sync `glossa-blocks.json`
          // to other devices.
          if (read.meta.blocksFile !== HOSTED_BLOCKS_FILENAME) {
            const nextMeta: HostedBodyMeta = {
              ...read.meta,
              blocksFile: HOSTED_BLOCKS_FILENAME,
            };
            await writeTextAtomic(
              bodyPath,
              serializeBodyMeta(nextMeta) + read.markdown,
            );
          }
          hosted.attachmentSyncState = "to_upload";
          await hosted.saveTx();
          return true;
        });
        if (wrote) backfilled++;
      } catch (error) {
        ztoolkit.log(
          `[Glossa] hosted blocks backfill skipped for cache ${row.dir}`,
          error,
        );
      }
    }
    if (backfilled > 0) {
      ztoolkit.log(
        `[Glossa] Backfilled ${HOSTED_BLOCKS_FILENAME} for ${backfilled} hosted Markdown attachment(s)`,
      );
    }
    return backfilled;
  })().catch((error) => {
    backfillPromise = undefined;
    throw error;
  }));
}
