/* global URL, console, TextEncoder, TextDecoder */
/**
 * Verification for Phase 4 local semantic search:
 * - Pure Int8 vector quantization accuracy & GLSV binary codec round-trip
 * - Embedding identity hashing & model-space bucket isolation
 * - Incremental indexing, fingerprint skipping, re-index compaction
 * - All 4 MCP tools (semantic_search, semantic_similar, semantic_status,
 *   semantic_index) + double permission gating (mcp.semantic.enabled &
 *   mcp.write.glossa)
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

async function loadCjs(path, imports = {}, globals = {}) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const module = { exports: {} };
  runInNewContext(outputText, {
    module,
    exports: module.exports,
    require: (id) => {
      if (id in imports) return imports[id];
      throw new Error(`Unmocked import "${id}" in ${path}`);
    },
    URL,
    TextEncoder,
    TextDecoder,
    console,
    ...globals,
  });
  return module.exports;
}

const textMod = await loadCjs("src/utils/text.ts");
const protocolUtil = await loadCjs("src/utils/protocol.ts");
const mcpProtocol = await loadCjs("src/utils/mcpProtocol.ts");
const semIdx = await loadCjs("src/utils/semanticIndex.ts");

// 1. Pure quantization accuracy, binary encode/decode, and bucket isolation
{
  const hA = semIdx.hashEmbeddingIdentity(
    "https://api.openai.com/v1/embeddings|text-embedding-3-small",
  );
  const hB = semIdx.hashEmbeddingIdentity(
    "http://127.0.0.1:11434/v1/embeddings|nomic-embed-text",
  );
  assert.equal(hA.length, 16);
  assert.notEqual(hA, hB);

  const v1 = [0.9, 0.2, 0.1, 0.0, -0.3, 0.4, 0.1, -0.1];
  const v2 = [-0.2, 0.85, 0.4, 0.1, 0.2, -0.1, 0.3, 0.05];
  const store = semIdx.quantizeVectors([v1, v2], 8);
  const bytes = semIdx.encodeVectorStore(store);
  const decoded = semIdx.decodeVectorStore(bytes);
  assert.ok(decoded);
  assert.equal(decoded.count, 2);
  assert.equal(decoded.dim, 8);

  const q = semIdx.normalizeVector(v1);
  const approxSelf = semIdx.dotQuantized(decoded, 0, q);
  const exactCross = textMod.cosine(v1, v2);
  const approxCross = semIdx.dotQuantized(decoded, 1, q);
  assert.ok(
    Math.abs(approxSelf - 1) < 0.01,
    `Self similarity drift: ${approxSelf}`,
  );
  assert.ok(
    Math.abs(approxCross - exactCross) < 0.015,
    `Cross similarity drift: exact=${exactCross} approx=${approxCross}`,
  );
  // Corrupt header fails cleanly
  assert.equal(
    semIdx.decodeVectorStore(new Uint8Array([1, 2, 3, 4])),
    undefined,
  );
}

// 2. Mock Zotero items + deterministic concept-axis embedding function
function fakeEmbed(text) {
  const t = text.toLowerCase();
  const aero = (
    t.match(/acoustic|noise|duct|fan|intake|aeroacoustic|tone/g) || []
  ).length;
  const solar = (
    t.match(/solar|perovskite|silicon|cell|photovoltaic|tandem/g) || []
  ).length;
  const turb = (t.match(/turbulence|boundary|reynolds|vortex|cfd|rans/g) || [])
    .length;
  const ml = (t.match(/neural|operator|learning|model|network/g) || []).length;
  return [aero + 0.1, solar + 0.1, turb + 0.1, ml + 0.1];
}

const items = [];
const byId = new Map();
const byKey = new Map();

function makeItem(spec) {
  const it = {
    id: spec.id,
    key: spec.key,
    libraryID: 1,
    itemType: spec.itemType || "journalArticle",
    parentKey: spec.parentKey,
    dateModified: spec.dateModified || "2026-11-01",
    deleted: false,
    attachmentContentType: spec.contentType || "",
    isRegularItem: () =>
      !["attachment", "note", "annotation"].includes(it.itemType),
    isPDFAttachment: () =>
      it.itemType === "attachment" &&
      it.attachmentContentType === "application/pdf",
    getField: (f) => (spec.fields || {})[f] || "",
    getAttachments: () => spec.attachments || [],
  };
  items.push(it);
  byId.set(it.id, it);
  byKey.set(`1/${it.key}`, it);
  return it;
}

makeItem({
  id: 101,
  key: "PDF1",
  itemType: "attachment",
  parentKey: "P_AERO1",
  contentType: "application/pdf",
});
makeItem({
  id: 1,
  key: "P_AERO1",
  fields: {
    title: "Fan Tone Noise in Drooped Turbofan Intakes",
    date: "2024",
    abstractNote: "Acoustic propagation in curved lined ducts.",
  },
  attachments: [101],
});

makeItem({
  id: 102,
  key: "PDF2",
  itemType: "attachment",
  parentKey: "P_AERO2",
  contentType: "application/pdf",
});
makeItem({
  id: 2,
  key: "P_AERO2",
  fields: {
    title: "Aeroacoustic Duct Mode Attenuation",
    date: "2023",
    abstractNote: "Fan intake noise and duct liner acoustic damping.",
  },
  attachments: [102],
});

makeItem({
  id: 3,
  key: "P_SOLAR",
  fields: {
    title: "Perovskite Silicon Tandem Solar Cell",
    date: "2025",
    abstractNote: "Photovoltaic efficiency of monolithic tandem solar cells.",
  },
});

const colAero = {
  id: 50,
  key: "COLAERO",
  libraryID: 1,
  getChildItems: () => [byId.get(1), byId.get(2)],
};

const mockZotero = {
  Libraries: {
    userLibraryID: 1,
    get: (id) =>
      id === 1
        ? {
            libraryID: 1,
            name: "My Library",
            libraryType: "user",
            editable: true,
          }
        : null,
  },
  Items: {
    get: (ids) =>
      Array.isArray(ids)
        ? ids.map((id) => byId.get(id)).filter(Boolean)
        : byId.get(ids),
    getAll: async () => items,
    getByLibraryAndKeyAsync: async (_lib, key) => byKey.get(`1/${key}`) || null,
  },
  Collections: {
    getByLibraryAndKey: (_lib, key) => (key === "COLAERO" ? colAero : false),
  },
};

const helpers = await loadCjs(
  "src/modules/mcp/helpers.ts",
  {
    "../../utils/mcpProtocol": mcpProtocol,
    "../markdownPrep/store": { isHostedTitle: () => false },
  },
  { Zotero: mockZotero },
);

const semanticStoreMod = await loadCjs(
  "src/modules/mcp/semanticStore.ts",
  {
    "../../utils/mcpProtocol": mcpProtocol,
    "../../utils/paths": {
      io: () => ({}),
      paths: () => ({ join: (...p) => p.join("/") }),
      semanticDir: () => "/semantic",
    },
    "../../utils/protocol": protocolUtil,
    "../../utils/semanticIndex": semIdx,
    "../../utils/text": textMod,
    "../context": {
      splitPreparedMarkdown: (md) => ({
        body: md,
        sections: [{ label: "1", text: md }],
      }),
    },
    "../llm": {
      canEmbed: (cfg) => cfg.embed.enabled && Boolean(cfg.embed.url || cfg.url),
      embedTexts: async () => [],
      embeddingIdentity: (cfg) =>
        `${cfg.embed.url || cfg.url}|${cfg.embed.model}`,
    },
    "../markdownPrep/store": {
      getBodyCacheTag: async () => "",
      readBodyForContext: async () => undefined,
    },
    "../settings": { readActiveConfig: () => ({}) },
    "./helpers": helpers,
  },
  { Zotero: mockZotero },
);

const toolsSemanticMod = await loadCjs(
  "src/modules/mcp/toolsSemantic.ts",
  {
    "../../utils/mcpProtocol": mcpProtocol,
    "./helpers": helpers,
    "./semanticStore": semanticStoreMod,
  },
  { Zotero: mockZotero },
);

// In-memory bucket storage keyed by model hash
const buckets = new Map();
let activeModel = "text-embedding-3-small";
let embedCalls = 0;

const storeDeps = {
  readConfig: () => ({
    protocol: "openai-chat",
    url: "https://api.openai.com",
    urlMode: "base",
    embed: { enabled: true, url: "", model: activeModel, batchSize: 16 },
    keys: { api: "sk-test", embed: "" },
  }),
  embedTexts: async (_cfg, texts) => {
    embedCalls++;
    return texts.map(fakeEmbed);
  },
  readBodyForContext: async (pdf) =>
    pdf.key === "PDF1"
      ? {
          markdown:
            "Turbofan intake fan tone acoustic noise propagation in lined ducts.",
          meta: { bodySha1: "sha-pdf1" },
        }
      : undefined,
  getBodyCacheTag: async (body) => body.meta.bodySha1,
  readZoteroFulltextCache: async (pdf) =>
    pdf.key === "PDF2"
      ? "Cached fulltext about aeroacoustic duct mode attenuation and fan noise."
      : "",
  readBucketFiles: async (hash) => buckets.get(hash) || {},
  writeBucketFiles: async (hash, payload) => {
    buckets.set(hash, payload);
  },
  removeBucketFiles: async (hash) => {
    buckets.delete(hash);
  },
};
const store = new semanticStoreMod.SemanticStore(storeDeps);

// Never publish a failed snapshot, including at a full batch boundary.
for (const size of [1, 5]) {
  let fail = true;
  const isolated = new semanticStoreMod.SemanticStore({
    ...storeDeps,
    writeBucketFiles: async () => {
      if (fail) throw new Error("disk full");
    },
  });
  const batch = Array.from({ length: size }, (_, i) => ({
    ...byId.get(3),
    key: `B${i}`,
  }));
  await assert.rejects(isolated.indexItems({ items: batch }), /disk full/);
  const failed = await isolated.getStatus();
  assert.equal(failed.indexedItems, 0);
  assert.equal(failed.progress.indexed, 0);
  fail = false;
  assert.equal((await isolated.indexItems({ items: batch })).indexed, size);
  fail = true;
  await assert.rejects(
    isolated.indexItems({ items: [{ ...batch[0], dateModified: "changed" }] }),
    /disk full/,
  );
  assert.equal(
    (await isolated.indexItems({ items: batch })).skipped,
    size,
    "failed replacements keep the old fingerprint",
  );
}

let perms = { ...mcpProtocol.DEFAULT_MCP_PERMISSIONS };
const router = mcpProtocol.createMcpRouter({
  serverVersion: "0.3.0",
  getPermissions: () => perms,
});
router.registerTools(toolsSemanticMod.createSemanticTools(store));

async function listTools() {
  const res = await router.handlePost(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  );
  return JSON.parse(res.body).result.tools.map((t) => t.name);
}

async function callTool(name, args = {}) {
  const res = await router.handlePost(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  );
  const body = JSON.parse(res.body);
  return {
    isError: Boolean(body.result.isError),
    payload: JSON.parse(body.result.content[0].text),
  };
}

// Duplicates in the same request must not incur repeated embedding calls.
{
  const isolated = new semanticStoreMod.SemanticStore({
    ...storeDeps,
    writeBucketFiles: async () => {},
  });
  const before = embedCalls;
  const res = await isolated.indexItems({
    items: [byId.get(3), byId.get(3)],
    force: true,
  });
  assert.equal(res.indexed, 1);
  assert.equal(embedCalls - before, 1);
}

// 3. Double permission gate (mcp.semantic.enabled + mcp.write.glossa)
assert.deepEqual(
  await listTools(),
  [],
  "Semantic tools hidden when mcp.semantic.enabled=false",
);

perms = { ...mcpProtocol.DEFAULT_MCP_PERMISSIONS, semanticEnabled: true };
assert.deepEqual(await listTools(), [
  "semantic_search",
  "semantic_similar",
  "semantic_status",
]);
{
  const denied = await callTool("semantic_index", { action: "index" });
  assert.equal(denied.isError, true);
  assert.equal(denied.payload.error.code, "PERMISSION_DENIED");
}

perms = {
  ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
  semanticEnabled: true,
  writeEnabled: true,
  glossa: true,
};
assert.equal((await listTools()).length, 4);

// 4. Incremental indexing & source breakdown
{
  const idx1 = await callTool("semantic_index", { action: "index" });
  assert.equal(idx1.isError, false);
  assert.equal(idx1.payload.data.indexed, 3);
  assert.equal(idx1.payload.data.skipped, 0);

  // Re-running without changes skips all 3 without extra embed API calls!
  const beforeCalls = embedCalls;
  const idx2 = await callTool("semantic_index", { action: "index" });
  assert.equal(idx2.payload.data.indexed, 0);
  assert.equal(idx2.payload.data.skipped, 3);
  assert.equal(embedCalls, beforeCalls);

  const status = await callTool("semantic_status");
  assert.equal(status.payload.data.indexedItems, 3);
  assert.equal(status.payload.data.sourceBreakdown["glossa-markdown"], 1);
  assert.equal(status.payload.data.sourceBreakdown["zotero-fulltext"], 1);
  assert.equal(status.payload.data.sourceBreakdown["abstract-only"], 1);
}

// A cold read started before clear must not republish the removed snapshot.
{
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const cold = new semanticStoreMod.SemanticStore({
    ...storeDeps,
    readBucketFiles: async (hash) => {
      const snapshot = buckets.get(hash);
      await gate;
      return snapshot;
    },
    removeBucketFiles: async () => {},
  });
  const stale = cold.getStatus();
  await cold.clear();
  release();
  await stale;
  assert.equal((await cold.getStatus()).indexedItems, 0);
}

// 5. semantic_search & semantic_similar
{
  const aeroSearch = await callTool("semantic_search", {
    query: "perovskite tandem photovoltaic solar cell",
    topK: 3,
    minScore: 0.1,
  });
  assert.equal(aeroSearch.isError, false);
  assert.equal(aeroSearch.payload.data.results[0].itemKey, "P_SOLAR");

  const scoped = await callTool("semantic_search", {
    query: "fan acoustic duct noise",
    collectionKey: "COLAERO",
    topK: 5,
  });
  assert.ok(scoped.payload.data.results.every((r) => r.itemKey !== "P_SOLAR"));

  const sim = await callTool("semantic_similar", {
    itemKey: "P_AERO1",
    topK: 2,
    minScore: 0.1,
  });
  assert.equal(sim.isError, false);
  assert.equal(sim.payload.data.similar[0].itemKey, "P_AERO2");
}

// 6. Switching embedding model isolates into a fresh bucket without corrupting old index
{
  activeModel = "nomic-embed-text";
  const statusNewModel = await callTool("semantic_status");
  assert.equal(statusNewModel.payload.data.indexedItems, 0);
  assert.equal(statusNewModel.payload.data.embeddingModel, "nomic-embed-text");

  // Switching back restores previous 3 indexed papers cleanly!
  activeModel = "text-embedding-3-small";
  const statusOldModel = await callTool("semantic_status");
  assert.equal(statusOldModel.payload.data.indexedItems, 3);

  const cleared = await callTool("semantic_index", { action: "clear" });
  assert.equal(cleared.payload.data.cleared, true);
  assert.equal(
    (await callTool("semantic_status")).payload.data.indexedItems,
    0,
  );
}

// 7. C03 + D02 regressions: cold concurrency lock, equal-length fulltext hash,
//    stale markdown fallback, and multi-batch cursor prioritization
{
  let releaseRead;
  let readGateCount = 0;
  let fulltextVersion = "Alpha fan duct acoustic mode 001";
  let mdFresh = false;
  const raceStore = new semanticStoreMod.SemanticStore({
    readConfig: () => ({
      embed: {
        enabled: true,
        model: "race-model",
        url: "https://api.example.com/v1/embeddings",
        batchSize: 8,
      },
      keys: { api: "k", embed: "k" },
    }),
    embedTexts: async (_cfg, texts) => texts.map(fakeEmbed),
    readBodyForContext: async (pdf) =>
      pdf.key === "PDF1"
        ? {
            markdown: "Stale markdown body",
            meta: { bodySha1: "old" },
            fresh: mdFresh,
          }
        : undefined,
    getBodyCacheTag: async () => "tag1",
    readZoteroFulltextCache: async (pdf) =>
      pdf.key === "PDF1" || pdf.key === "PDF2" ? fulltextVersion : "",
    readBucketFiles: async () => {
      readGateCount++;
      if (readGateCount === 1) {
        await new Promise((r) => {
          releaseRead = r;
        });
      }
      return {};
    },
    writeBucketFiles: async () => {},
    removeBucketFiles: async () => {},
  });

  // Cold concurrent indexItems: second call must fail synchronously before ensureBucket
  const p1 = raceStore.indexItems({ items: [byKey.get("1/P_AERO1")] });
  await assert.rejects(
    () => raceStore.indexItems({ items: [byKey.get("1/P_AERO2")] }),
    /already running/i,
  );
  // clear() during indexing must also fail
  await assert.rejects(() => raceStore.clear(), /while indexing/i);
  releaseRead?.();
  const r1 = await p1;
  assert.equal(r1.indexed, 1);

  // D02: stale prepared markdown (fresh: false) fell back to zotero-fulltext!
  const stStale = await raceStore.getStatus();
  assert.equal(stStale.sourceBreakdown["zotero-fulltext"], 1);
  assert.equal(stStale.sourceBreakdown["glossa-markdown"], 0);

  // D02: equal-length fulltext modification MUST invalidate fingerprint & re-index!
  const beforeSameLen = "Alpha fan duct acoustic mode 001";
  const afterSameLen = "Omega solar cell tandem test 999";
  assert.equal(beforeSameLen.length, afterSameLen.length);
  fulltextVersion = afterSameLen;
  const r2 = await raceStore.indexItems({ items: [byKey.get("1/P_AERO1")] });
  assert.equal(
    r2.indexed,
    1,
    "Equal-length Zotero fulltext edit must invalidate fingerprint via content hash",
  );

  // D02: batched semantic_index without itemKeys prioritizes unindexed items across calls
  const batchTools = toolsSemanticMod.createSemanticTools(raceStore);
  const batchRouter = mcpProtocol.createMcpRouter({
    serverVersion: "0.3.1",
    getPermissions: () => ({
      ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
      semanticEnabled: true,
      writeEnabled: true,
      glossa: true,
    }),
  });
  batchRouter.registerTools(batchTools);
  const bCall = async (args) => {
    const res = await batchRouter.handlePost(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "semantic_index", arguments: args },
      }),
    );
    return JSON.parse(JSON.parse(res.body).result.content[0].text);
  };
  const b1 = await bCall({ action: "index", maxItems: 1 });
  assert.equal(b1.data.indexed, 1);
  assert.equal(b1.data.totalIndexedItems, 2);
  const b2 = await bCall({ action: "index", maxItems: 1 });
  assert.equal(b2.data.indexed, 1);
  assert.equal(b2.data.totalIndexedItems, 3);

  // When all 3 items are indexed and the tail item (`P_SOLAR`) changes later,
  // `maxItems: 1` must prioritize the stale tail item instead of skipping head items!
  const solarItem = byKey.get("1/P_SOLAR");
  const prevMod = solarItem.dateModified;
  solarItem.dateModified = "2026-12-12T16:00:00Z";
  const bStale = await bCall({ action: "index", maxItems: 1 });
  solarItem.dateModified = prevMod;
  assert.equal(bStale.data.staleCandidates, 1);
  assert.equal(
    bStale.data.indexed,
    1,
    "Changed tail item must be scheduled ahead of up-to-date head items",
  );
}

console.log(
  "MCP semantic search: Int8 quantization, GLSV binary codec, model-space isolation, incremental indexing, and all 4 Phase 4 tools verified",
);
