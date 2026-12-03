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

const store = new semanticStoreMod.SemanticStore({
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
  getBodyCacheTag: async (pdf) => (pdf.key === "PDF1" ? "tag-pdf1" : ""),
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
});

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

console.log(
  "MCP semantic search: Int8 quantization, GLSV binary codec, model-space isolation, incremental indexing, and all 4 Phase 4 tools verified",
);
