/**
 * Local per-model semantic vector store for Glossa MCP.
 *
 * Reuses Glossa's existing Embedding settings (`embed.*` + login manager key)
 * and prefers Glossa's prepared Markdown bodies when chunking papers, with
 * Zotero fulltext cache and abstract-only fallbacks. Zero native binaries.
 */
import type { ResolvedConfig } from "../../utils/config";
import { McpToolError } from "../../utils/mcpProtocol";
import { io, paths, semanticDir } from "../../utils/paths";
import { embeddingsUrl } from "../../utils/protocol";
import {
  SEMANTIC_MANIFEST_VERSION,
  appendQuantizedVectors,
  compactIndexWithoutItems,
  computeCentroid,
  createEmptyVectorStore,
  decodeVectorStore,
  encodeVectorStore,
  findSimilarItemsInIndex,
  hashEmbeddingIdentity,
  parseSemanticManifest,
  searchSemanticIndex,
  type QuantizedVectorStore,
  type SemanticChunkMeta,
  type SemanticItemMeta,
  type SemanticManifest,
  type SemanticSearchHit,
  type SemanticSourceKind,
  type SimilarItemHit,
} from "../../utils/semanticIndex";
import { splitText } from "../../utils/text";
import { splitPreparedMarkdown } from "../context";
import { canEmbed, embedTexts, embeddingIdentity } from "../llm";
import { getBodyCacheTag, readBodyForContext } from "../markdownPrep/store";
import { readActiveConfig } from "../settings";
import { extractYear, safeField } from "./helpers";

const MAX_BODY_CHUNKS_PER_ITEM = 20;
const CHUNK_SIZE = 1000;
const EXCERPT_LIMIT = 400;
const SAVE_BATCH_INTERVAL = 5;

export type SemanticProgress = {
  running: boolean;
  processed: number;
  total: number;
  indexed: number;
  skipped: number;
  failed: number;
  currentTitle?: string;
  lastError?: string;
};

export type SemanticStatusReport = {
  embeddingConfigured: boolean;
  embeddingEnabled: boolean;
  embeddingModel: string;
  embeddingHost: string;
  identityHash: string;
  dim: number;
  indexedItems: number;
  chunkCount: number;
  totalLibraryItems?: number;
  sourceBreakdown: Record<SemanticSourceKind, number>;
  updatedAt?: string;
  progress: SemanticProgress;
};

type LoadedBucket = {
  identity: string;
  hash: string;
  manifest: SemanticManifest;
  chunks: QuantizedVectorStore;
  centroids: QuantizedVectorStore;
};

export type SemanticStoreDeps = {
  readConfig: () => ResolvedConfig;
  embedTexts: typeof embedTexts;
  readBodyForContext: typeof readBodyForContext;
  getBodyCacheTag: typeof getBodyCacheTag;
  readZoteroFulltextCache: (pdf: Zotero.Item) => Promise<string>;
  readBucketFiles: (hash: string) => Promise<{
    manifestRaw?: string;
    chunksBytes?: Uint8Array;
    centroidsBytes?: Uint8Array;
  }>;
  writeBucketFiles: (
    hash: string,
    payload: {
      manifestRaw: string;
      chunksBytes: Uint8Array;
      centroidsBytes: Uint8Array;
    },
  ) => Promise<void>;
  removeBucketFiles: (hash: string) => Promise<void>;
};

async function defaultReadZoteroFulltextCache(
  pdf: Zotero.Item,
): Promise<string> {
  try {
    const file = (Zotero.Fulltext as any)?.getItemCacheFile?.(pdf);
    if (!file) return "";
    const path = typeof file === "string" ? file : file.path;
    if (!path || !(await io().exists(path))) return "";
    return String((await io().readUTF8(path)) || "");
  } catch {
    return "";
  }
}

function bucketDir(hash: string): string {
  return paths().join(semanticDir(), hash);
}

const REVISION_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

async function readSnapshotDir(dir: string): Promise<{
  manifestRaw?: string;
  chunksBytes?: Uint8Array;
  centroidsBytes?: Uint8Array;
}> {
  const mPath = paths().join(dir, "manifest.json");
  const cPath = paths().join(dir, "chunks.glsv");
  const ePath = paths().join(dir, "centroids.glsv");
  const [hasM, hasC, hasE] = await Promise.all([
    io().exists(mPath),
    io().exists(cPath),
    io().exists(ePath),
  ]);
  if (!hasM || !hasC || !hasE) return {};
  const [manifestRaw, chunksBytes, centroidsBytes] = await Promise.all([
    io().readUTF8(mPath),
    io().read(cPath),
    io().read(ePath),
  ]);
  return { manifestRaw, chunksBytes, centroidsBytes };
}

async function readCurrentRevision(dir: string): Promise<string | undefined> {
  const pointerPath = paths().join(dir, "current.json");
  if (!(await io().exists(pointerPath))) return undefined;
  try {
    const parsed = JSON.parse(await io().readUTF8(pointerPath));
    const rev = typeof parsed?.rev === "string" ? parsed.rev : "";
    return REVISION_ID_RE.test(rev) ? rev : undefined;
  } catch {
    return undefined;
  }
}

async function defaultReadBucketFiles(hash: string) {
  const dir = bucketDir(hash);
  if (!(await io().exists(dir))) return {};
  const rev = await readCurrentRevision(dir);
  if (rev) {
    const revDir = paths().join(dir, `rev_${rev}`);
    if (await io().exists(revDir)) {
      const snap = await readSnapshotDir(revDir);
      if (snap.manifestRaw && snap.chunksBytes && snap.centroidsBytes) {
        return snap;
      }
    }
  }
  // Fallback to legacy root layout for seamless upgrades.
  return await readSnapshotDir(dir);
}

async function writeAtomicText(path: string, text: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await io().writeUTF8(tmp, text);
  await io().move(tmp, path);
}

async function writeAtomicBytes(
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  const tmp = `${path}.tmp`;
  await io().write(tmp, bytes);
  await io().move(tmp, path);
}

async function defaultWriteBucketFiles(
  hash: string,
  payload: {
    manifestRaw: string;
    chunksBytes: Uint8Array;
    centroidsBytes: Uint8Array;
  },
): Promise<void> {
  const dir = bucketDir(hash);
  await io().makeDirectory(dir, {
    createAncestors: true,
    ignoreExisting: true,
  });
  const prevRev = await readCurrentRevision(dir);
  const rev = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const revDir = paths().join(dir, `rev_${rev}`);
  await io().makeDirectory(revDir, {
    createAncestors: true,
    ignoreExisting: true,
  });
  await Promise.all([
    writeAtomicBytes(paths().join(revDir, "chunks.glsv"), payload.chunksBytes),
    writeAtomicBytes(
      paths().join(revDir, "centroids.glsv"),
      payload.centroidsBytes,
    ),
    writeAtomicText(paths().join(revDir, "manifest.json"), payload.manifestRaw),
  ]);
  // Atomically switch the active snapshot pointer only after all 3 files land.
  await writeAtomicText(
    paths().join(dir, "current.json"),
    JSON.stringify({ rev }),
  );
  if (prevRev && prevRev !== rev) {
    await io()
      .remove(paths().join(dir, `rev_${prevRev}`), {
        recursive: true,
        ignoreAbsent: true,
      })
      .catch(() => {});
  }
}

async function defaultRemoveBucketFiles(hash: string): Promise<void> {
  const dir = bucketDir(hash);
  if (await io().exists(dir)) {
    await io().remove(dir, { recursive: true, ignoreAbsent: true });
  }
}

function defaultDeps(): SemanticStoreDeps {
  return {
    readConfig: readActiveConfig,
    embedTexts,
    readBodyForContext,
    getBodyCacheTag,
    readZoteroFulltextCache: defaultReadZoteroFulltextCache,
    readBucketFiles: defaultReadBucketFiles,
    writeBucketFiles: defaultWriteBucketFiles,
    removeBucketFiles: defaultRemoveBucketFiles,
  };
}

function safeHost(url: string): string {
  try {
    return url ? new URL(url).host : "";
  } catch {
    return "";
  }
}

function getChildPdfs(item: Zotero.Item): Zotero.Item[] {
  if (item.isPDFAttachment?.()) return [item];
  if (!item.isRegularItem?.()) return [];
  const ids = item.getAttachments?.() || [];
  if (!ids.length) return [];
  const loaded = Zotero.Items.get(ids);
  return (Array.isArray(loaded) ? loaded : []).filter(
    (att) => att && !(att as any).deleted && att.isPDFAttachment?.(),
  );
}

export class SemanticStore {
  private readonly deps: SemanticStoreDeps;
  private bucket?: LoadedBucket;
  private loadingBucket?: { hash: string; promise: Promise<LoadedBucket> };
  private indexing = false;
  private clearing = false;
  private cancelFlag = false;
  private progress: SemanticProgress = {
    running: false,
    processed: 0,
    total: 0,
    indexed: 0,
    skipped: 0,
    failed: 0,
  };
  private listeners = new Set<(progress: SemanticProgress) => void>();

  constructor(overrides: Partial<SemanticStoreDeps> = {}) {
    this.deps = { ...defaultDeps(), ...overrides };
  }

  subscribe(listener: (progress: SemanticProgress) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snap = { ...this.progress };
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Ignore UI subscriber errors.
      }
    }
  }

  cancel(): boolean {
    if (!this.indexing) return false;
    this.cancelFlag = true;
    return true;
  }

  private resolveEmbeddingConfig(): {
    config: ResolvedConfig;
    identity: string;
    hash: string;
    configured: boolean;
  } {
    const config = this.deps.readConfig();
    const identity = embeddingIdentity(config);
    const hash = hashEmbeddingIdentity(identity);
    const configured =
      canEmbed(config) && Boolean(config.keys.embed || config.keys.api);
    return { config, identity, hash, configured };
  }

  private emptyBucket(identity: string, hash: string): LoadedBucket {
    return {
      identity,
      hash,
      manifest: {
        version: SEMANTIC_MANIFEST_VERSION,
        identity,
        dim: 0,
        updatedAt: "",
        items: [],
        chunks: [],
      },
      chunks: createEmptyVectorStore(0),
      centroids: createEmptyVectorStore(0),
    };
  }

  private async ensureBucket(): Promise<{
    config: ResolvedConfig;
    configured: boolean;
    bucket: LoadedBucket;
  }> {
    const { config, identity, hash, configured } =
      this.resolveEmbeddingConfig();
    if (this.bucket && this.bucket.hash === hash) {
      return { config, configured, bucket: this.bucket };
    }
    if (this.loadingBucket && this.loadingBucket.hash === hash) {
      const bucket = await this.loadingBucket.promise;
      return { config, configured, bucket };
    }
    const loadPromise = (async (): Promise<LoadedBucket> => {
      const files = await this.deps.readBucketFiles(hash);
      if (files.manifestRaw && files.chunksBytes && files.centroidsBytes) {
        const manifest = parseSemanticManifest(files.manifestRaw);
        const chunks = decodeVectorStore(files.chunksBytes);
        const centroids = decodeVectorStore(files.centroidsBytes);
        if (
          manifest &&
          chunks &&
          centroids &&
          manifest.identity === identity &&
          chunks.dim === manifest.dim &&
          centroids.dim === manifest.dim &&
          chunks.count === manifest.chunks.length &&
          centroids.count === manifest.items.length
        ) {
          return { identity, hash, manifest, chunks, centroids };
        }
      }
      return this.emptyBucket(identity, hash);
    })();
    this.loadingBucket = { hash, promise: loadPromise };
    try {
      const bucket = await loadPromise;
      // A model switch, successful write or clear can supersede a cold read.
      if (this.loadingBucket?.promise === loadPromise) this.bucket = bucket;
      return { config, configured, bucket };
    } finally {
      if (this.loadingBucket?.promise === loadPromise) {
        this.loadingBucket = undefined;
      }
    }
  }

  /** Return `${libraryID}/${itemKey}` keys currently indexed in the active bucket. */
  async getIndexedItemKeys(libraryID?: number): Promise<Set<string>> {
    const { bucket } = await this.ensureBucket();
    const out = new Set<string>();
    for (const item of bucket.manifest.items) {
      if (libraryID !== undefined && item.libraryID !== libraryID) continue;
      out.add(`${item.libraryID}/${item.itemKey}`);
    }
    return out;
  }

  /**
   * Partition candidate items into unindexed, stale (fingerprint changed since
   * last index), and up-to-date so repeated batched `semantic_index` calls
   * refresh changed items anywhere in a large library without starving tail items.
   */
  async prioritizeCandidates(items: Zotero.Item[]): Promise<{
    ordered: Zotero.Item[];
    unindexedCount: number;
    staleCount: number;
  }> {
    const { bucket } = await this.ensureBucket();
    const existingByKey = new Map<string, SemanticItemMeta>();
    for (const m of bucket.manifest.items) {
      existingByKey.set(`${m.libraryID}/${m.itemKey}`, m);
    }
    const unindexed: Zotero.Item[] = [];
    const stale: Zotero.Item[] = [];
    const upToDate: Zotero.Item[] = [];
    for (const item of items) {
      const existing = existingByKey.get(`${item.libraryID}/${item.key}`);
      if (!existing) {
        unindexed.push(item);
        continue;
      }
      try {
        const built = await this.buildChunksForItem(item);
        if (
          built.chunks.length > 0 &&
          built.fingerprint !== existing.fingerprint
        ) {
          stale.push(item);
        } else {
          upToDate.push(item);
        }
      } catch {
        stale.push(item);
      }
    }
    return {
      ordered: [...unindexed, ...stale, ...upToDate],
      unindexedCount: unindexed.length,
      staleCount: stale.length,
    };
  }

  private async persistBucket(bucket: LoadedBucket): Promise<void> {
    await this.deps.writeBucketFiles(bucket.hash, {
      manifestRaw: JSON.stringify(bucket.manifest),
      chunksBytes: encodeVectorStore(bucket.chunks),
      centroidsBytes: encodeVectorStore(bucket.centroids),
    });
  }

  async getStatus(libraryID?: number): Promise<SemanticStatusReport> {
    const { config, configured, bucket } = await this.ensureBucket();
    const url = embeddingsUrl(config);
    const breakdown: Record<SemanticSourceKind, number> = {
      "glossa-markdown": 0,
      "zotero-fulltext": 0,
      "abstract-only": 0,
    };
    const items =
      libraryID !== undefined
        ? bucket.manifest.items.filter((it) => it.libraryID === libraryID)
        : bucket.manifest.items;
    for (const item of items) {
      breakdown[item.source] = (breakdown[item.source] || 0) + 1;
    }

    let totalLibraryItems: number | undefined;
    if (libraryID !== undefined) {
      try {
        const all = await Zotero.Items.getAll(libraryID, true, false);
        totalLibraryItems = all.filter(
          (it) =>
            it &&
            !(it as any).deleted &&
            (it.isRegularItem?.() || (it.isPDFAttachment?.() && !it.parentKey)),
        ).length;
      } catch {
        // Optional count.
      }
    }

    return {
      embeddingConfigured: configured,
      embeddingEnabled: config.embed.enabled,
      embeddingModel: config.embed.model,
      embeddingHost: safeHost(url),
      identityHash: bucket.hash,
      dim: bucket.manifest.dim,
      indexedItems: items.length,
      chunkCount:
        libraryID !== undefined
          ? items.reduce((acc, it) => acc + it.chunkCount, 0)
          : bucket.manifest.chunks.length,
      ...(totalLibraryItems !== undefined ? { totalLibraryItems } : {}),
      sourceBreakdown: breakdown,
      ...(bucket.manifest.updatedAt
        ? { updatedAt: bucket.manifest.updatedAt }
        : {}),
      progress: { ...this.progress },
    };
  }

  private async buildChunksForItem(item: Zotero.Item): Promise<{
    source: SemanticSourceKind;
    fingerprint: string;
    chunks: Array<{ text: string; page?: string }>;
  }> {
    const title = safeField(item, "title");
    const abstract = safeField(item, "abstractNote");
    const headerText = [title, abstract].filter(Boolean).join("\n\n").trim();

    const chunks: Array<{ text: string; page?: string }> = [];
    if (headerText) {
      chunks.push({ text: headerText.slice(0, CHUNK_SIZE * 2) });
    }

    let source: SemanticSourceKind = "abstract-only";
    let bodyTag = "";
    const pdfs = getChildPdfs(item);

    for (const pdf of pdfs) {
      const prepared = await this.deps.readBodyForContext(pdf);
      if (prepared && prepared.fresh !== false && prepared.markdown.trim()) {
        source = "glossa-markdown";
        bodyTag =
          (await this.deps.getBodyCacheTag(prepared).catch(() => "")) ||
          prepared.meta.bodySha1 ||
          String(prepared.markdown.length);
        const { sections, body } = splitPreparedMarkdown(prepared.markdown);
        if (sections.length > 0) {
          for (const section of sections) {
            if (chunks.length >= MAX_BODY_CHUNKS_PER_ITEM + 1) break;
            for (const piece of splitText(section.text, CHUNK_SIZE)) {
              if (chunks.length >= MAX_BODY_CHUNKS_PER_ITEM + 1) break;
              chunks.push({ text: piece, page: section.label });
            }
          }
        } else {
          for (const piece of splitText(body, CHUNK_SIZE)) {
            if (chunks.length >= MAX_BODY_CHUNKS_PER_ITEM + 1) break;
            chunks.push({ text: piece });
          }
        }
        break;
      }

      const cached = await this.deps.readZoteroFulltextCache(pdf);
      if (cached.trim()) {
        source = "zotero-fulltext";
        bodyTag = `ft:${cached.length}:${fnv1aHex(cached)}`;
        for (const piece of splitText(cached, CHUNK_SIZE)) {
          if (chunks.length >= MAX_BODY_CHUNKS_PER_ITEM + 1) break;
          chunks.push({ text: piece });
        }
        break;
      }
    }

    const fingerprint = `${item.dateModified || ""}|${source}|${bodyTag}|${headerText.length}`;
    return { source, fingerprint, chunks };
  }

  async indexItems(options: {
    items: Zotero.Item[];
    force?: boolean;
  }): Promise<{
    indexed: number;
    skipped: number;
    failed: number;
    cancelled: boolean;
    totalIndexedItems: number;
    errors: Array<{ itemKey: string; error: string }>;
  }> {
    // Acquire the write lock synchronously BEFORE the very first `await` so
    // two concurrent cold invocations cannot race through `ensureBucket()`.
    if (this.indexing || this.clearing) {
      throw new McpToolError(
        "UNAVAILABLE",
        this.clearing
          ? "Cannot start semantic indexing while the index is being cleared."
          : "A semantic indexing task is already running.",
        "Wait for the current task to complete or cancel it first.",
      );
    }
    this.indexing = true;
    this.cancelFlag = false;

    const errors: Array<{ itemKey: string; error: string }> = [];

    try {
      const { config, configured, bucket } = await this.ensureBucket();
      if (!configured) {
        throw new McpToolError(
          "UNAVAILABLE",
          "Glossa embedding model is not configured or enabled.",
          "Configure the Embedding tab (model, URL, and API key) in Zotero → Settings → Glossa.",
        );
      }

      const seen = new Set<string>();
      const eligible = options.items.filter((it) => {
        if (
          !it ||
          it.deleted ||
          !(it.isRegularItem?.() || (it.isPDFAttachment?.() && !it.parentKey))
        )
          return false;
        const key = `${it.libraryID}/${it.key}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      this.progress = {
        running: true,
        processed: 0,
        total: eligible.length,
        indexed: 0,
        skipped: 0,
        failed: 0,
      };
      this.emit();

      type StagedItem = {
        key: string;
        itemKey: string;
        libraryID: number;
        title: string;
        year?: number;
        source: SemanticSourceKind;
        fingerprint: string;
        indexedAt: string;
        dim: number;
        chunks: SemanticChunkMeta[];
        vectors: ArrayLike<number>[];
        centroid: ArrayLike<number>;
        replacesExisting: boolean;
      };

      const existingByKey = new Map<string, SemanticItemMeta>();
      for (const m of bucket.manifest.items) {
        existingByKey.set(`${m.libraryID}/${m.itemKey}`, m);
      }
      const stagedBatch: StagedItem[] = [];
      let stagedDim = bucket.manifest.dim;

      const flushStagedBatch = async () => {
        if (stagedBatch.length === 0) return;
        const replaceKeys = new Set<string>();
        for (const s of stagedBatch) {
          if (s.replacesExisting) replaceKeys.add(s.key);
        }
        // Build a private snapshot. Readers and retries must only see batches
        // whose manifest and both vector files have been committed.
        const {
          manifest: base,
          chunkStore,
          centroidStore,
        } = compactIndexWithoutItems(
          bucket.manifest,
          bucket.chunks,
          bucket.centroids,
          replaceKeys,
        );
        const manifest =
          base === bucket.manifest
            ? { ...base, items: [...base.items], chunks: [...base.chunks] }
            : base;
        manifest.dim ||= stagedBatch[0].dim;
        const baseChunkOffset = manifest.chunks.length;
        const baseCentroidOffset = manifest.items.length;
        const allChunkVectors: ArrayLike<number>[] = [];
        const allCentroids: ArrayLike<number>[] = [];
        for (const s of stagedBatch) {
          const chunkOffset = baseChunkOffset + allChunkVectors.length;
          const centroidIndex = baseCentroidOffset + allCentroids.length;
          allChunkVectors.push(...s.vectors);
          allCentroids.push(s.centroid);
          const itemMeta: SemanticItemMeta = {
            itemKey: s.itemKey,
            libraryID: s.libraryID,
            title: s.title,
            ...(s.year !== undefined ? { year: s.year } : {}),
            source: s.source,
            fingerprint: s.fingerprint,
            indexedAt: s.indexedAt,
            chunkOffset,
            chunkCount: s.chunks.length,
            centroidIndex,
          };
          manifest.items.push(itemMeta);
          manifest.chunks.push(...s.chunks);
          manifest.updatedAt = s.indexedAt;
        }
        const next = {
          ...bucket,
          manifest,
          chunks: appendQuantizedVectors(chunkStore, allChunkVectors),
          centroids: appendQuantizedVectors(centroidStore, allCentroids),
        };
        try {
          await this.persistBucket(next);
        } catch (error) {
          this.progress.failed += stagedBatch.length;
          this.progress.lastError = String(error);
          throw error;
        }
        Object.assign(bucket, next);
        if (this.loadingBucket?.hash === bucket.hash)
          this.loadingBucket = undefined;
        if (this.bucket?.hash === bucket.hash) this.bucket = bucket;
        this.progress.indexed += stagedBatch.length;
        stagedBatch.length = 0;
      };

      for (const item of eligible) {
        if (this.cancelFlag) break;
        const title = safeField(item, "title") || item.key;
        this.progress.currentTitle = title;
        this.emit();

        try {
          const built = await this.buildChunksForItem(item);
          const itemCompositeKey = `${item.libraryID}/${item.key}`;
          const existing = existingByKey.get(itemCompositeKey);
          if (
            !options.force &&
            existing &&
            existing.fingerprint === built.fingerprint
          ) {
            this.progress.skipped++;
            this.progress.processed++;
            this.emit();
            continue;
          }
          if (built.chunks.length === 0) {
            this.progress.skipped++;
            this.progress.processed++;
            this.emit();
            continue;
          }

          const vectors = await this.deps.embedTexts(
            config,
            built.chunks.map((c) => c.text),
          );
          if (!vectors.length || !vectors[0]?.length) {
            throw new Error("Embedding service returned empty vectors.");
          }
          const dim = vectors[0].length;
          if (stagedDim > 0 && stagedDim !== dim) {
            throw new Error(
              `Embedding dimension mismatch (index=${stagedDim}, received=${dim}). Clear and rebuild the index.`,
            );
          }
          stagedDim = dim;

          const centroid = computeCentroid(vectors, dim);
          const newChunks: SemanticChunkMeta[] = built.chunks.map((c, idx) => ({
            itemKey: item.key,
            libraryID: item.libraryID,
            chunkIndex: idx,
            ...(c.page ? { page: c.page } : {}),
            excerpt: c.text.slice(0, EXCERPT_LIMIT),
          }));

          const indexedAt = new Date().toISOString();
          stagedBatch.push({
            key: itemCompositeKey,
            itemKey: item.key,
            libraryID: item.libraryID,
            title,
            year: extractYear(safeField(item, "date")),
            source: built.source,
            fingerprint: built.fingerprint,
            indexedAt,
            dim,
            chunks: newChunks,
            vectors,
            centroid,
            replacesExisting: Boolean(existing),
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          this.progress.failed++;
          this.progress.lastError = msg;
          errors.push({ itemKey: item.key, error: msg });
        }

        this.progress.processed++;
        // A failed snapshot affects the whole batch, not just the last item.
        if (stagedBatch.length >= SAVE_BATCH_INTERVAL) await flushStagedBatch();
        this.emit();
      }

      if (stagedBatch.length > 0) {
        await flushStagedBatch();
      }

      return {
        indexed: this.progress.indexed,
        skipped: this.progress.skipped,
        failed: this.progress.failed,
        cancelled: this.cancelFlag,
        totalIndexedItems: bucket.manifest.items.length,
        errors,
      };
    } finally {
      this.indexing = false;
      this.progress.running = false;
      this.progress.currentTitle = undefined;
      this.emit();
    }
  }

  async search(options: {
    query: string;
    libraryID?: number;
    allowedItemKeys?: ReadonlySet<string>;
    yearStart?: number;
    yearEnd?: number;
    topK?: number;
    minScore?: number;
    hybridWeight?: number;
    maxChunksPerItem?: number;
  }): Promise<{
    hits: SemanticSearchHit[];
    indexedItems: number;
    model: string;
  }> {
    const { config, configured, bucket } = await this.ensureBucket();
    if (!configured) {
      throw new McpToolError(
        "UNAVAILABLE",
        "Glossa embedding model is not configured or enabled.",
        "Configure the Embedding tab in Zotero → Settings → Glossa.",
      );
    }
    if (bucket.manifest.items.length === 0) {
      return { hits: [], indexedItems: 0, model: config.embed.model };
    }
    const vectors = await this.deps.embedTexts(config, [options.query]);
    if (!vectors.length || !vectors[0]?.length) {
      throw new McpToolError(
        "INTERNAL_ERROR",
        "Embedding service returned no vector for query.",
      );
    }
    if (bucket.manifest.dim > 0 && vectors[0].length !== bucket.manifest.dim) {
      throw new McpToolError(
        "INTERNAL_ERROR",
        `Query vector dimension (${vectors[0].length}) does not match index (${bucket.manifest.dim}). Rebuild the semantic index.`,
      );
    }
    const hits = searchSemanticIndex(
      bucket.manifest,
      bucket.chunks,
      vectors[0],
      {
        queryText: options.query,
        libraryID: options.libraryID,
        allowedItemKeys: options.allowedItemKeys,
        yearStart: options.yearStart,
        yearEnd: options.yearEnd,
        topK: options.topK,
        minScore: options.minScore,
        hybridWeight: options.hybridWeight,
        maxChunksPerItem: options.maxChunksPerItem,
      },
    );
    return {
      hits,
      indexedItems: bucket.manifest.items.length,
      model: config.embed.model,
    };
  }

  async findSimilar(options: {
    itemKey: string;
    libraryID?: number;
    allowedItemKeys?: ReadonlySet<string>;
    topK?: number;
    minScore?: number;
  }): Promise<{
    found: boolean;
    hits: SimilarItemHit[];
    indexedItems: number;
  }> {
    const { bucket } = await this.ensureBucket();
    const res = findSimilarItemsInIndex(
      bucket.manifest,
      bucket.centroids,
      options.itemKey,
      {
        libraryID: options.libraryID,
        allowedItemKeys: options.allowedItemKeys,
        topK: options.topK,
        minScore: options.minScore,
      },
    );
    return {
      found: res.found,
      hits: res.hits,
      indexedItems: bucket.manifest.items.length,
    };
  }

  async clear(): Promise<void> {
    if (this.indexing || this.clearing) {
      throw new McpToolError(
        "UNAVAILABLE",
        this.clearing
          ? "Semantic index clear is already running."
          : "Cannot clear semantic index while indexing is running.",
      );
    }
    this.clearing = true;
    try {
      const { identity, hash } = this.resolveEmbeddingConfig();
      await this.deps.removeBucketFiles(hash);
      if (this.loadingBucket?.hash === hash) this.loadingBucket = undefined;
      this.bucket = this.emptyBucket(identity, hash);
      this.emit();
    } finally {
      this.clearing = false;
    }
  }
}

export const semanticStore = new SemanticStore();

export async function buildLibrarySemanticIndex(
  libraryID = Zotero.Libraries.userLibraryID,
  force = false,
) {
  const all = await Zotero.Items.getAll(libraryID, true, false);
  return await semanticStore.indexItems({ items: all, force });
}
