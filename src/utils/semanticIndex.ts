/**
 * Pure TypeScript local semantic vector store format, symmetric Int8 scalar
 * quantization, cosine / hybrid ranking, and manifest validation.
 *
 * Zero Zotero runtime globals and zero native binary dependencies, so
 * `scripts/check-mcp-semantic.mjs` can test every math and binary codec path
 * directly in Node.
 */

export const SEMANTIC_MANIFEST_VERSION = 1;
export const VECTOR_BINARY_VERSION = 1;

const MAGIC_BYTES = [0x47, 0x4c, 0x53, 0x56]; // "GLSV"
const HEADER_BYTES = 14; // 4 magic + 2 version + 4 count + 4 dim

export type SemanticSourceKind =
  "glossa-markdown" | "zotero-fulltext" | "abstract-only";

export type SemanticChunkMeta = {
  itemKey: string;
  libraryID: number;
  chunkIndex: number;
  page?: string;
  excerpt: string;
};

export type SemanticItemMeta = {
  itemKey: string;
  libraryID: number;
  title: string;
  year?: number;
  source: SemanticSourceKind;
  fingerprint: string;
  indexedAt: string;
  chunkOffset: number;
  chunkCount: number;
  centroidIndex: number;
};

export type SemanticManifest = {
  version: typeof SEMANTIC_MANIFEST_VERSION;
  identity: string;
  dim: number;
  updatedAt: string;
  items: SemanticItemMeta[];
  chunks: SemanticChunkMeta[];
};

export type QuantizedVectorStore = {
  count: number;
  dim: number;
  /** One scale factor per vector (`maxAbs / 127`). */
  scales: Float32Array;
  /** Flat signed Int8 matrix of length `count * dim`. */
  data: Int8Array;
};

/**
 * Deterministic 64-bit FNV-1a hex bucket hash (16 chars) for an embedding
 * model identity (`url|model`), isolating incompatible vector spaces.
 */
export function hashEmbeddingIdentity(identity: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < identity.length; i++) {
    const ch = identity.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const a = (h1 >>> 0).toString(16).padStart(8, "0");
  const b = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${a}${b}`;
}

export function normalizeVector(vec: ArrayLike<number>): Float32Array {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]) || 0;
    out[i] = v;
    sumSq += v * v;
  }
  if (sumSq > 0) {
    const inv = 1 / Math.sqrt(sumSq);
    for (let i = 0; i < out.length; i++) out[i] *= inv;
  }
  return out;
}

export function computeCentroid(
  vectors: readonly ArrayLike<number>[],
  dim: number,
): Float32Array {
  const sum = new Float32Array(dim);
  if (vectors.length === 0) return sum;
  for (const vec of vectors) {
    const len = Math.min(dim, vec.length);
    for (let i = 0; i < len; i++) {
      sum[i] += Number(vec[i]) || 0;
    }
  }
  return normalizeVector(sum);
}

export function createEmptyVectorStore(dim: number): QuantizedVectorStore {
  return {
    count: 0,
    dim,
    scales: new Float32Array(0),
    data: new Int8Array(0),
  };
}

/**
 * Pack an array of vectors into a compact symmetric Int8 quantized store
 * (L2-normalized prior to quantization). Uses ~4x less disk/RAM than Float32
 * while preserving cosine similarity within ~0.002.
 */
export function quantizeVectors(
  vectors: readonly ArrayLike<number>[],
  dim: number,
): QuantizedVectorStore {
  const count = vectors.length;
  const scales = new Float32Array(count);
  const data = new Int8Array(count * dim);

  for (let row = 0; row < count; row++) {
    const unit = normalizeVector(vectors[row]);
    let maxAbs = 0;
    const len = Math.min(dim, unit.length);
    for (let i = 0; i < len; i++) {
      const a = Math.abs(unit[i]);
      if (a > maxAbs) maxAbs = a;
    }
    if (maxAbs === 0) {
      scales[row] = 0;
      continue;
    }
    const scale = maxAbs / 127;
    const invScale = 127 / maxAbs;
    scales[row] = scale;
    const base = row * dim;
    for (let i = 0; i < len; i++) {
      const q = Math.round(unit[i] * invScale);
      data[base + i] = q > 127 ? 127 : q < -127 ? -127 : q;
    }
  }

  return { count, dim, scales, data };
}

export function appendQuantizedVectors(
  existing: QuantizedVectorStore,
  incoming: readonly ArrayLike<number>[],
): QuantizedVectorStore {
  if (incoming.length === 0) return existing;
  const dim = existing.dim || incoming[0].length;
  const added = quantizeVectors(incoming, dim);
  const total = existing.count + added.count;
  const scales = new Float32Array(total);
  scales.set(existing.scales, 0);
  scales.set(added.scales, existing.count);

  const data = new Int8Array(total * dim);
  data.set(existing.data, 0);
  data.set(added.data, existing.count * dim);

  return { count: total, dim, scales, data };
}

/** Dequantize one vector row back into a normalized Float32Array. */
export function dequantizeRow(
  store: QuantizedVectorStore,
  index: number,
): Float32Array {
  const out = new Float32Array(store.dim);
  if (index < 0 || index >= store.count) return out;
  const scale = store.scales[index];
  if (!scale) return out;
  const base = index * store.dim;
  for (let i = 0; i < store.dim; i++) {
    out[i] = store.data[base + i] * scale;
  }
  return out;
}

/** Fast cosine similarity between a unit Float32 query and row `index`. */
export function dotQuantized(
  store: QuantizedVectorStore,
  index: number,
  unitQuery: Float32Array,
): number {
  const scale = store.scales[index];
  if (!scale) return 0;
  const base = index * store.dim;
  const len = Math.min(store.dim, unitQuery.length);
  let acc = 0;
  for (let i = 0; i < len; i++) {
    acc += store.data[base + i] * unitQuery[i];
  }
  return acc * scale;
}

export function encodeVectorStore(store: QuantizedVectorStore): Uint8Array {
  const scalesBytes = store.count * 4;
  const dataBytes = store.count * store.dim;
  const total = HEADER_BYTES + scalesBytes + dataBytes;
  const buffer = new ArrayBuffer(total);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  for (let i = 0; i < 4; i++) bytes[i] = MAGIC_BYTES[i];
  view.setUint16(4, VECTOR_BINARY_VERSION, true);
  view.setUint32(6, store.count, true);
  view.setUint32(10, store.dim, true);

  let offset = HEADER_BYTES;
  for (let i = 0; i < store.count; i++) {
    view.setFloat32(offset, store.scales[i], true);
    offset += 4;
  }
  bytes.set(
    new Uint8Array(
      store.data.buffer,
      store.data.byteOffset,
      store.data.byteLength,
    ),
    offset,
  );
  return bytes;
}

export function decodeVectorStore(
  bytes: Uint8Array,
): QuantizedVectorStore | undefined {
  if (!bytes || bytes.byteLength < HEADER_BYTES) return undefined;
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== MAGIC_BYTES[i]) return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== VECTOR_BINARY_VERSION) return undefined;
  const count = view.getUint32(6, true);
  const dim = view.getUint32(10, true);
  const expected = HEADER_BYTES + count * 4 + count * dim;
  if (bytes.byteLength !== expected) return undefined;

  const scales = new Float32Array(count);
  let offset = HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    scales[i] = view.getFloat32(offset, true);
    offset += 4;
  }
  const data = new Int8Array(count * dim);
  for (let i = 0; i < data.length; i++) {
    const raw = bytes[offset + i];
    data[i] = raw > 127 ? raw - 256 : raw;
  }
  return { count, dim, scales, data };
}

export function parseSemanticManifest(
  raw: string,
): SemanticManifest | undefined {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  if (parsed.version !== SEMANTIC_MANIFEST_VERSION) return undefined;
  if (typeof parsed.identity !== "string" || !parsed.identity) return undefined;
  if (typeof parsed.dim !== "number" || !Number.isInteger(parsed.dim)) {
    return undefined;
  }
  if (!Array.isArray(parsed.items) || !Array.isArray(parsed.chunks)) {
    return undefined;
  }
  return parsed as SemanticManifest;
}

/**
 * Rebuild compacted manifest + vector stores after removing a set of items
 * (used when re-indexing updated papers or removing deleted items).
 */
export function compactIndexWithoutItems(
  manifest: SemanticManifest,
  chunkStore: QuantizedVectorStore,
  centroidStore: QuantizedVectorStore,
  removeCompositeKeys: ReadonlySet<string>,
): {
  manifest: SemanticManifest;
  chunkStore: QuantizedVectorStore;
  centroidStore: QuantizedVectorStore;
} {
  if (removeCompositeKeys.size === 0) {
    return { manifest, chunkStore, centroidStore };
  }
  const nextItems: SemanticItemMeta[] = [];
  const nextChunks: SemanticChunkMeta[] = [];
  const keptChunkIndices: number[] = [];
  const keptCentroidIndices: number[] = [];

  for (const item of manifest.items) {
    const composite = `${item.libraryID}/${item.itemKey}`;
    if (removeCompositeKeys.has(composite)) continue;
    const newChunkOffset = nextChunks.length;
    const newCentroidIndex = keptCentroidIndices.length;
    for (let c = 0; c < item.chunkCount; c++) {
      const oldIdx = item.chunkOffset + c;
      if (oldIdx < manifest.chunks.length && oldIdx < chunkStore.count) {
        nextChunks.push(manifest.chunks[oldIdx]);
        keptChunkIndices.push(oldIdx);
      }
    }
    keptCentroidIndices.push(item.centroidIndex);
    nextItems.push({
      ...item,
      chunkOffset: newChunkOffset,
      chunkCount: nextChunks.length - newChunkOffset,
      centroidIndex: newCentroidIndex,
    });
  }

  return {
    manifest: {
      ...manifest,
      updatedAt: new Date().toISOString(),
      items: nextItems,
      chunks: nextChunks,
    },
    chunkStore: pickStoreRows(chunkStore, keptChunkIndices),
    centroidStore: pickStoreRows(centroidStore, keptCentroidIndices),
  };
}

function pickStoreRows(
  store: QuantizedVectorStore,
  indices: readonly number[],
): QuantizedVectorStore {
  const dim = store.dim;
  const count = indices.length;
  const scales = new Float32Array(count);
  const data = new Int8Array(count * dim);
  for (let i = 0; i < count; i++) {
    const src = indices[i];
    scales[i] = store.scales[src] ?? 0;
    const srcBase = src * dim;
    data.set(store.data.subarray(srcBase, srcBase + dim), i * dim);
  }
  return { count, dim, scales, data };
}

function lexicalOverlapScore(
  text: string,
  queryTokens: readonly string[],
): number {
  if (!queryTokens.length || !text) return 0;
  const lower = text.toLowerCase();
  let matched = 0;
  for (const token of queryTokens) {
    if (lower.includes(token)) matched++;
  }
  return matched / queryTokens.length;
}

export type SemanticSearchHit = {
  itemKey: string;
  libraryID: number;
  title: string;
  year?: number;
  source: SemanticSourceKind;
  score: number;
  semanticScore: number;
  matches: Array<{
    chunkIndex: number;
    page?: string;
    score: number;
    excerpt: string;
  }>;
};

export function searchSemanticIndex(
  manifest: SemanticManifest,
  chunkStore: QuantizedVectorStore,
  queryVector: ArrayLike<number>,
  options: {
    queryText?: string;
    libraryID?: number;
    allowedItemKeys?: ReadonlySet<string>;
    yearStart?: number;
    yearEnd?: number;
    topK?: number;
    minScore?: number;
    hybridWeight?: number;
    maxChunksPerItem?: number;
  } = {},
): SemanticSearchHit[] {
  if (chunkStore.count === 0 || manifest.items.length === 0) return [];
  const unitQuery = normalizeVector(queryVector);
  const topK = options.topK ?? 10;
  const minScore = options.minScore ?? 0.2;
  const hybridWeight = Math.max(0, Math.min(0.5, options.hybridWeight ?? 0.15));
  const maxChunksPerItem = options.maxChunksPerItem ?? 2;
  const queryTokens = (options.queryText || "")
    .toLowerCase()
    .split(/[\s,.;:!?()[\]{}"'`/\\]+/)
    .filter((t) => t.length >= 2);

  const hits: SemanticSearchHit[] = [];

  for (const item of manifest.items) {
    if (
      options.libraryID !== undefined &&
      item.libraryID !== options.libraryID
    ) {
      continue;
    }
    if (options.allowedItemKeys && !options.allowedItemKeys.has(item.itemKey)) {
      continue;
    }
    if (options.yearStart !== undefined) {
      if (item.year === undefined || item.year < options.yearStart) continue;
    }
    if (options.yearEnd !== undefined) {
      if (item.year === undefined || item.year > options.yearEnd) continue;
    }

    const chunkMatches: Array<{
      chunkIndex: number;
      page?: string;
      score: number;
      semanticScore: number;
      excerpt: string;
    }> = [];

    for (let c = 0; c < item.chunkCount; c++) {
      const idx = item.chunkOffset + c;
      if (idx >= chunkStore.count || idx >= manifest.chunks.length) break;
      const chunk = manifest.chunks[idx];
      const semScore = dotQuantized(chunkStore, idx, unitQuery);
      const lexScore =
        hybridWeight > 0 && queryTokens.length > 0
          ? lexicalOverlapScore(`${item.title}\n${chunk.excerpt}`, queryTokens)
          : 0;
      const combined = (1 - hybridWeight) * semScore + hybridWeight * lexScore;
      chunkMatches.push({
        chunkIndex: chunk.chunkIndex,
        ...(chunk.page ? { page: chunk.page } : {}),
        score: Number(combined.toFixed(4)),
        semanticScore: Number(semScore.toFixed(4)),
        excerpt: chunk.excerpt,
      });
    }

    if (chunkMatches.length === 0) continue;
    chunkMatches.sort((a, b) => b.score - a.score);
    const best = chunkMatches[0];
    if (best.score < minScore) continue;

    hits.push({
      itemKey: item.itemKey,
      libraryID: item.libraryID,
      title: item.title,
      ...(item.year !== undefined ? { year: item.year } : {}),
      source: item.source,
      score: best.score,
      semanticScore: best.semanticScore,
      matches: chunkMatches.slice(0, maxChunksPerItem).map((m) => ({
        chunkIndex: m.chunkIndex,
        ...(m.page ? { page: m.page } : {}),
        score: m.score,
        excerpt: m.excerpt,
      })),
    });
  }

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, topK);
}

export type SimilarItemHit = {
  itemKey: string;
  libraryID: number;
  title: string;
  year?: number;
  source: SemanticSourceKind;
  score: number;
};

export function findSimilarItemsInIndex(
  manifest: SemanticManifest,
  centroidStore: QuantizedVectorStore,
  targetItemKey: string,
  options: {
    libraryID?: number;
    allowedItemKeys?: ReadonlySet<string>;
    topK?: number;
    minScore?: number;
  } = {},
): { found: boolean; hits: SimilarItemHit[] } {
  const target = manifest.items.find(
    (it) =>
      it.itemKey === targetItemKey &&
      (options.libraryID === undefined || it.libraryID === options.libraryID),
  );
  if (!target || target.centroidIndex >= centroidStore.count) {
    return { found: false, hits: [] };
  }

  const targetVec = normalizeVector(
    dequantizeRow(centroidStore, target.centroidIndex),
  );
  const topK = options.topK ?? 10;
  const minScore = options.minScore ?? 0.25;
  const hits: SimilarItemHit[] = [];

  for (const item of manifest.items) {
    if (
      item.itemKey === target.itemKey &&
      item.libraryID === target.libraryID
    ) {
      continue;
    }
    if (
      options.libraryID !== undefined &&
      item.libraryID !== options.libraryID
    ) {
      continue;
    }
    if (options.allowedItemKeys && !options.allowedItemKeys.has(item.itemKey)) {
      continue;
    }
    if (item.centroidIndex >= centroidStore.count) continue;
    const score = dotQuantized(centroidStore, item.centroidIndex, targetVec);
    if (score < minScore) continue;
    hits.push({
      itemKey: item.itemKey,
      libraryID: item.libraryID,
      title: item.title,
      ...(item.year !== undefined ? { year: item.year } : {}),
      source: item.source,
      score: Number(score.toFixed(4)),
    });
  }

  hits.sort((a, b) => b.score - a.score);
  return { found: true, hits: hits.slice(0, topK) };
}
