/* global Buffer, URL, console, TextEncoder, TextDecoder */
/**
 * Mocked Zotero verification for Phase 3 Glossa-exclusive MCP tools (10 tools):
 * body_get, body_search, body_blocks (multimodal image attachments), body_tasks,
 * body_convert (with 20-PDF quota guard), sessions_query, glossary_query,
 * glossary_write, board_list, and board_write.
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

const mcpProtocol = await loadCjs("src/utils/mcpProtocol.ts");
const bodySearchUtil = await loadCjs("src/utils/bodySearch.ts");
const historyMod = await loadCjs("src/utils/history.ts");
const glossaryUtil = await loadCjs("src/utils/glossary.ts");
const boardUtil = await loadCjs("src/utils/board.ts");

// ---- Mock Zotero library with 1 primary paper + 25-PDF collection for cap test
const itemsById = new Map();
const itemsByKey = new Map();

function makeItem(spec) {
  const item = {
    id: spec.id,
    key: spec.key,
    libraryID: spec.libraryID ?? 1,
    itemType: spec.itemType || "journalArticle",
    parentKey: spec.parentKey,
    parentItem: undefined,
    deleted: false,
    attachmentContentType: spec.contentType || "",
    attachmentFilename: spec.filename || "",
    isRegularItem: () =>
      !["attachment", "note", "annotation"].includes(item.itemType),
    isPDFAttachment: () =>
      item.itemType === "attachment" &&
      item.attachmentContentType === "application/pdf",
    getField: (f) => (spec.fields || {})[f] || "",
    getAttachments: () => spec.attachments || [],
  };
  itemsById.set(item.id, item);
  itemsByKey.set(`${item.libraryID}/${item.key}`, item);
  return item;
}

const pdf1 = makeItem({
  id: 101,
  key: "PDF00001",
  itemType: "attachment",
  parentKey: "ITEM0001",
  contentType: "application/pdf",
  filename: "intake-noise.pdf",
  fields: { title: "intake-noise.pdf" },
});
const paper1 = makeItem({
  id: 1,
  key: "ITEM0001",
  fields: { title: "Turbofan Intake Noise Propagation" },
  attachments: [101],
});
pdf1.parentItem = paper1;

const pdfNoBody = makeItem({
  id: 102,
  key: "PDF00002",
  itemType: "attachment",
  parentKey: "ITEM0002",
  contentType: "application/pdf",
  filename: "raw-only.pdf",
});
const paper2 = makeItem({
  id: 2,
  key: "ITEM0002",
  fields: { title: "Unconverted Paper" },
  attachments: [102],
});
pdfNoBody.parentItem = paper2;

const bigColItems = [];
for (let i = 1; i <= 25; i++) {
  const p = makeItem({
    id: 1000 + i,
    key: `BPDF${String(i).padStart(4, "0")}`,
    itemType: "attachment",
    contentType: "application/pdf",
    filename: `batch-${i}.pdf`,
  });
  bigColItems.push(p);
}

const bigCollection = {
  id: 99,
  key: "COLBIG25",
  libraryID: 1,
  name: "Big Batch",
  getChildItems: () => bigColItems,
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
        : id === 2
          ? {
              libraryID: 2,
              name: "ReadOnly",
              libraryType: "group",
              editable: false,
            }
          : null,
  },
  Items: {
    get: (ids) =>
      Array.isArray(ids)
        ? ids.map((id) => itemsById.get(id)).filter(Boolean)
        : itemsById.get(ids),
    getByLibraryAndKeyAsync: async (libId, key) =>
      itemsByKey.get(`${libId}/${key}`) || null,
  },
  Collections: {
    getByLibraryAndKey: (libId, key) =>
      libId === 1 && key === "COLBIG25" ? bigCollection : false,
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

const toolsGlossaMod = await loadCjs(
  "src/modules/mcp/toolsGlossa.ts",
  {
    "../../utils/bodySearch": bodySearchUtil,
    "../../utils/glossary": await loadCjs("src/utils/glossary.ts"),
    "../../utils/history": historyMod,
    "../../utils/mcpProtocol": mcpProtocol,
    "../../utils/paths": {
      conversationsDir: () => "",
      io: () => ({ exists: async () => false }),
      paths: () => ({ filename: (p) => p }),
    },
    "../pdf": { getPDFPlainText: async () => "" },
    "../board": { board: {} },
    "../conversations": { conversations: {} },
    "../glossary": { glossary: {} },
    "../markdownPrep/paddleAssets": {
      sniffImageMime: (bytes) =>
        bytes[0] === 0x89 && bytes[1] === 0x50 ? "image/png" : undefined,
    },
    "../markdownPrep/queue": {},
    "../markdownPrep/settings": {},
    "../markdownPrep/store": {},
    "./helpers": helpers,
  },
  { Zotero: mockZotero },
);

// 1. Pure helpers: base64 & outline extraction (ignores fenced `# comment`)
{
  const bytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  assert.equal(
    toolsGlossaMod.bytesToBase64(bytes),
    Buffer.from(bytes).toString("base64"),
  );
  const md = [
    "<!-- page 1 -->",
    "# 1 Introduction",
    "```python",
    "# not a heading",
    "```",
    "<!-- page 2 -->",
    "## 2.1 Acoustic Model",
  ].join("\n");
  assert.deepEqual(
    JSON.parse(JSON.stringify(toolsGlossaMod.extractMarkdownOutline(md))),
    [
      { level: 1, title: "1 Introduction", page: 1 },
      { level: 2, title: "2.1 Acoustic Model", page: 2 },
    ],
  );
}

// ---- Stateful mocks for Glossa stores
const SAMPLE_MD = [
  "<!-- page 1 -->",
  "# 1 Introduction",
  "Fan tone propagation in drooped intakes.",
  "<!-- page 2 -->",
  "## 2 Governing Equations",
  "$$\\nabla^2 p - \\frac{1}{c^2} \\frac{\\partial^2 p}{\\partial t^2} = 0$$",
  "<!-- page 3 -->",
  "## 3 Results",
  "![Image](fig-1.bin)",
  "![Image](fig-2.png)",
  "![Image](fig-huge.png)",
].join("\n");

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);
const BIG_PNG = new Uint8Array(5000);
BIG_PNG.set(PNG_BYTES, 0);

const SAMPLE_LAYOUT = {
  markdown: SAMPLE_MD,
  meta: {
    parser: "paddleocr-cloud",
    modelVersion: "PaddleOCR-VL-1.6",
    status: "done",
    quality: "high",
    pageCount: 3,
    assetMode: "relative",
    generatedAt: "2026-12-01T00:00:00Z",
  },
  fresh: true,
  userModified: false,
  blocks: [
    {
      type: "heading",
      pageIndex: 0,
      text: "1 Introduction",
      mdStart: 0,
      mdEnd: 10,
    },
    {
      type: "equation",
      pageIndex: 1,
      text: "$$\\nabla^2 p = 0$$",
      pageRects: [[1, 0.1, 0.2, 0.8, 0.3]],
      pageRectsSpace: "page-fraction",
      mdStart: 20,
      mdEnd: 40,
    },
    {
      type: "image",
      pageIndex: 2,
      assetPath: "fig-1.bin",
      pageRects: [[2, 0.1, 0.1, 0.9, 0.45]],
      pageRectsSpace: "page-fraction",
      mdStart: 50,
      mdEnd: 70,
    },
    {
      type: "caption",
      pageIndex: 2,
      text: "Figure 1: Directivity spectrum at BPF.",
      mdStart: 71,
      mdEnd: 110,
    },
    {
      type: "image",
      pageIndex: 2,
      // Intentionally omit assetPath to verify multi-figure page Markdown pairing!
      caption: "Figure 2: Modal power distribution.",
      mdStart: 111,
      mdEnd: 111,
    },
    {
      type: "image",
      pageIndex: 2,
      assetPath: "fig-huge.png",
      caption: "Figure 3: Oversized figure.",
      mdStart: 131,
      mdEnd: 150,
    },
  ],
};

let glossaryTerms = [
  { source: "boundary layer", target: "边界层" },
  { source: "blade passing frequency", target: "叶片通过频率", note: "BPF" },
];
let boardEntries = [];
let boardSeq = 1;
let lastEnqueuedCount = 0;
const cancelledKeys = [];
const retriedKeys = [];
const deletedBodyKeys = [];

const SAMPLE_SESSION_FILE = JSON.stringify({
  version: 2,
  label: "Turbofan Intake Noise Propagation",
  activeId: "s1",
  sessions: [
    {
      id: "s1",
      title: "Explain droop effect",
      createdAt: "2026-11-20T10:00:00Z",
      updatedAt: "2026-11-20T10:05:00Z",
      turns: [
        {
          role: "user",
          content: "How does nacelle droop affect modal scattering?",
          source: { text: "Full context excerpt...", truncated: false },
        },
        {
          role: "assistant",
          content:
            "Nacelle droop induces azimuthal mode scattering across blade passing frequency harmonics.",
        },
      ],
    },
  ],
});

const glossaTools = toolsGlossaMod.createGlossaTools({
  readBodyForContext: async (pdf) =>
    pdf.key === "PDF00001"
      ? {
          markdown: SAMPLE_MD,
          attachment: { key: "BODY0001" },
          meta: SAMPLE_LAYOUT.meta,
          fresh: true,
          userModified: false,
        }
      : undefined,
  readPreparedLayout: async (pdf) =>
    pdf.key === "PDF00001" ? SAMPLE_LAYOUT : undefined,
  readPreparedAsset: async (_layout, assetPath) => {
    if (assetPath === "fig-1.bin")
      return { bytes: PNG_BYTES, mime: "application/octet-stream" };
    if (assetPath === "fig-2.png")
      return { bytes: PNG_BYTES, mime: "image/png" };
    if (assetPath === "fig-huge.png")
      return { bytes: BIG_PNG, mime: "image/png" };
    return undefined;
  },
  getQueueStates: () => [
    {
      key: "1/PDF00001",
      attachmentKey: "PDF00001",
      parentKey: "ITEM0001",
      libraryID: 1,
      title: "Turbofan Intake Noise Propagation",
      status: "done",
      parserId: "paddleocr-cloud",
      hostedAttachmentKey: "BODY0001",
      pageCount: 3,
      attempts: 1,
      updatedAt: 2000,
    },
    {
      key: "1/PDF00002",
      attachmentKey: "PDF00002",
      parentKey: "ITEM0002",
      libraryID: 1,
      status: "failed",
      reason: "paddle-network",
      attempts: 1,
      updatedAt: 1000,
    },
  ],
  isQueueBusy: () => false,
  readMarkdownSettings: () => ({
    enabled: true,
    provider: "paddleocr-cloud",
    autoOnImport: true,
  }),
  enqueueItems: async (items) => {
    lastEnqueuedCount = items.length;
    return { queued: items.length, skipped: 0 };
  },
  cancelTask: (key) => {
    cancelledKeys.push(key);
    return key === "1/PDF00002";
  },
  retryItem: async (pdf) => {
    retriedKeys.push(pdf.key);
    return pdf.key === "PDF00002";
  },
  deleteBodyForPDF: async (pdf) => {
    deletedBodyKeys.push(pdf.key);
    return pdf.key === "PDF00001";
  },
  ensureConversationLoaded: async (key, label) => {
    const parsed = historyMod.parseSessionFile(SAMPLE_SESSION_FILE);
    return { key, label, activeId: parsed.activeId, sessions: parsed.sessions };
  },
  listConversationFiles: async () => [
    {
      filename: "u_ITEM0001.json",
      raw: SAMPLE_SESSION_FILE,
      label: "Turbofan Intake Noise Propagation",
    },
    {
      filename: "u_ITEM0001.json.v1.bak",
      raw: SAMPLE_SESSION_FILE,
    },
  ],
  glossaryEnsureLoaded: async () => {},
  glossaryList: (q) => glossaryUtil.buildGlossaryIndex(glossaryTerms).list(q),
  glossaryMatch: async (text) =>
    glossaryUtil.buildGlossaryIndex(glossaryTerms).match(text),
  glossarySave: async (term, prev) => {
    const k = glossaryUtil.glossaryKey(prev || term.source);
    glossaryTerms = [
      ...glossaryTerms.filter((t) => glossaryUtil.glossaryKey(t.source) !== k),
      term,
    ];
  },
  glossaryRemove: async (source) => {
    const k = glossaryUtil.glossaryKey(source);
    glossaryTerms = glossaryTerms.filter(
      (t) => glossaryUtil.glossaryKey(t.source) !== k,
    );
  },
  boardEnsureLoaded: async () => {},
  boardList: () => boardEntries.map((e) => ({ ...e })),
  boardAdd: async (input) => {
    const dedupe = boardUtil.boardDedupeKey({
      itemKey: input.itemKey,
      mode: input.translation.mode,
      translation: input.text,
    });
    if (boardEntries.some((e) => boardUtil.boardEntryKey(e) === dedupe)) {
      return "duplicate";
    }
    boardEntries.unshift({
      id: `b_${boardSeq++}`,
      addedAt: "2026-12-03T00:00:00Z",
      itemKey: input.itemKey,
      itemTitle: input.itemTitle,
      mode: input.translation.mode,
      status: input.translation.status,
      source: input.translation.source,
      translation: input.text,
    });
    return "added";
  },
  boardRemove: async (id) => {
    boardEntries = boardEntries.filter((e) => e.id !== id);
  },
});

let perms = { ...mcpProtocol.DEFAULT_MCP_PERMISSIONS };
const router = mcpProtocol.createMcpRouter({
  serverVersion: "0.3.0",
  getPermissions: () => perms,
});
router.registerTools(glossaTools);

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
  assert.ok(body.result, `Unexpected response for ${name}: ${res.body}`);
  return {
    isError: Boolean(body.result.isError),
    content: body.result.content,
    payload: JSON.parse(body.result.content[0].text),
  };
}

// 2. Permission gating check
assert.deepEqual(await listTools(), [
  "body_get",
  "body_search",
  "body_blocks",
  "body_tasks",
  "sessions_query",
  "glossary_query",
  "board_list",
]);
{
  const denied = await callTool("body_convert", {
    action: "enqueue",
    itemKeys: ["ITEM0002"],
  });
  assert.equal(denied.isError, true);
  assert.equal(denied.payload.error.code, "PERMISSION_DENIED");
}

perms = {
  ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
  writeEnabled: true,
  glossa: true,
};
assert.equal((await listTools()).length, 10);

// 3. body_get (outline-only & page slicing & missing)
{
  const outlineOnly = await callTool("body_get", {
    itemKey: "ITEM0001",
    includeMarkdown: false,
  });
  assert.equal(outlineOnly.isError, false);
  assert.equal(outlineOnly.payload.data.markdown, undefined);
  assert.equal(outlineOnly.payload.data.outline.length, 3);
  assert.equal(outlineOnly.payload.data.hostedAttachmentKey, "BODY0001");

  const page2 = await callTool("body_get", {
    itemKey: "ITEM0001",
    pageStart: 2,
    pageEnd: 2,
  });
  assert.deepEqual(page2.payload.data.returnedPages, [2, 2]);
  assert.ok(page2.payload.data.markdown.includes("Governing Equations"));
  assert.ok(!page2.payload.data.markdown.includes("Introduction"));

  const missing = await callTool("body_get", { itemKey: "ITEM0002" });
  assert.equal(missing.isError, true);
  assert.equal(missing.payload.error.code, "NOT_FOUND");
}

// 4. body_blocks (figure alias, adjacent caption pairing, multimodal MCP image + caps)
{
  const headings = await callTool("body_blocks", {
    itemKey: "ITEM0001",
    types: ["heading"],
    blockIndices: [],
    includeImages: false,
  });
  assert.deepEqual(
    headings.payload.data.blocks.map((b) => b.index),
    [0],
  );
  const unfiltered = await callTool("body_blocks", {
    itemKey: "ITEM0001",
    types: ["  "],
    blockIndices: [],
  });
  assert.equal(unfiltered.payload.meta.total, SAMPLE_LAYOUT.blocks.length);
  for (const blockIndices of ["0", [-1], [0.5], ["1"]]) {
    const invalid = await callTool("body_blocks", {
      itemKey: "ITEM0001",
      blockIndices,
    });
    assert.equal(invalid.payload.error.code, "INVALID_PARAMS");
  }
  const res = await callTool("body_blocks", {
    itemKey: "ITEM0001",
    types: ["figure", "equation"],
    includeImages: true,
    maxImages: 1,
    maxImageBytes: 2048,
  });
  assert.equal(res.isError, false);
  assert.equal(res.payload.data.blocks.length, 4);
  const fig1 = res.payload.data.blocks.find((b) => b.assetPath === "fig-1.bin");
  assert.equal(fig1.kind, "figure");
  assert.equal(fig1.caption, "Figure 1: Directivity spectrum at BPF.");
  assert.equal(fig1.imageBlockIndex, 0);
  const fig2 = res.payload.data.blocks.find((b) => b.index === 4);
  assert.equal(fig2.assetPath, "fig-2.png");
  assert.equal(fig2.hasImage, true);
  // Attached MCP native image block with sniffed image/png MIME
  assert.equal(res.content.length, 2);
  assert.equal(res.content[1].type, "image");
  assert.equal(res.content[1].mimeType, "image/png");
  assert.equal(res.content[1].data, Buffer.from(PNG_BYTES).toString("base64"));
  assert.equal(res.payload.data.skippedImageCount, 2);

  // Oversized image check when maxImages allows it
  const bigCheck = await callTool("body_blocks", {
    itemKey: "ITEM0001",
    blockIndices: [5],
    includeImages: true,
    maxImageBytes: 2048,
  });
  assert.equal(bigCheck.content.length, 1);
  assert.ok(
    bigCheck.payload.data.blocks[0].imageSkippedReason.includes(
      "maxImageBytes",
    ),
  );
}

// 5. body_tasks & body_convert (quota cap at 20 PDFs + cancel/retry/delete)
{
  const tasks = await callTool("body_tasks", { statuses: ["failed"] });
  assert.equal(tasks.payload.data.tasks.length, 1);
  assert.equal(tasks.payload.data.summary.done, 1);
  assert.equal(tasks.payload.data.summary.failed, 1);

  const enq = await callTool("body_convert", {
    action: "enqueue",
    collectionKey: "COLBIG25",
  });
  assert.equal(enq.isError, false);
  assert.equal(lastEnqueuedCount, 20, "Must enforce 20-PDF quota cap per call");
  assert.equal(enq.payload.data.quotaCappedPdfCount, 5);

  const cancel = await callTool("body_convert", {
    action: "cancel",
    itemKeys: ["PDF00002"],
  });
  assert.deepEqual(cancel.payload.data.cancelled, ["1/PDF00002"]);

  const retry = await callTool("body_convert", {
    action: "retry",
    itemKeys: ["ITEM0002", "ITEM0001"],
  });
  assert.deepEqual(retry.payload.data.retriedPdfKeys, ["PDF00002"]);
  assert.equal(retry.payload.data.failed[0].key, "ITEM0001");

  const del = await callTool("body_convert", {
    action: "delete_body",
    itemKeys: ["ITEM0001"],
  });
  assert.deepEqual(del.payload.data.deletedPdfKeys, ["PDF00001"]);
  assert.deepEqual(deletedBodyKeys, ["PDF00001"]);
}

// 6. sessions_query (item list, full session with/without context, cross-paper search)
{
  const list = await callTool("sessions_query", { itemKey: "ITEM0001" });
  assert.equal(list.payload.data.sessions.length, 1);
  assert.equal(list.payload.data.sessions[0].id, "s1");

  const full = await callTool("sessions_query", {
    itemKey: "ITEM0001",
    sessionId: "s1",
    includeContext: true,
  });
  assert.equal(full.payload.data.session.turns.length, 2);
  assert.equal(
    full.payload.data.session.turns[0].source.text,
    "Full context excerpt...",
  );

  const search = await callTool("sessions_query", { query: "azimuthal mode" });
  assert.equal(search.payload.data.sessions.length, 1);
  assert.equal(search.payload.data.sessions[0].itemKey, "ITEM0001");
  assert.ok(search.payload.data.sessions[0].snippets.length > 0);
}

// 7. glossary_query & glossary_write
{
  const match = await callTool("glossary_query", {
    action: "match",
    text: "The blade passing frequency interacts with the boundary layer.",
  });
  assert.equal(match.payload.data.matched.length, 2);

  const invalidBatch = await callTool("glossary_write", {
    action: "upsert",
    terms: [
      { source: "not committed", target: "未提交" },
      { source: "missing target" },
    ],
  });
  assert.equal(invalidBatch.payload.error.code, "INVALID_PARAMS");
  assert.equal(
    (await callTool("glossary_query", { query: "未提交" })).payload.data.terms
      .length,
    0,
  );

  // Reject unpersisted `note` field and oversized `source` on later item before saving any earlier item
  const noteRejected = await callTool("glossary_write", {
    action: "upsert",
    terms: [{ source: "aero", target: "气动", note: "not persisted" }],
  });
  assert.equal(noteRejected.payload.error.code, "INVALID_PARAMS");

  const oversizeBatch = await callTool("glossary_write", {
    action: "upsert",
    terms: [
      { source: "should rollback", target: "不应落盘" },
      { source: "x".repeat(205), target: "超长原词" },
    ],
  });
  assert.equal(oversizeBatch.payload.error.code, "INVALID_PARAMS");
  assert.equal(
    (await callTool("glossary_query", { query: "不应落盘" })).payload.data.terms
      .length,
    0,
  );

  const upsert = await callTool("glossary_write", {
    action: "upsert",
    terms: [{ source: "modal scattering", target: "模态散射" }],
  });
  assert.equal(upsert.payload.data.savedCount, 1);

  const listed = await callTool("glossary_query", { query: "散射" });
  assert.equal(listed.payload.data.terms.length, 1);
  assert.equal(listed.payload.data.terms[0].source, "modal scattering");

  const rm = await callTool("glossary_write", {
    action: "remove",
    sources: ["modal scattering"],
  });
  assert.deepEqual(rm.payload.data.removedSources, ["modal scattering"]);
  assert.equal(
    (await callTool("glossary_query", { query: "散射" })).payload.data.terms
      .length,
    0,
  );
}

// 8. board_list & board_write
{
  const add1 = await callTool("board_write", {
    action: "add",
    itemKey: "ITEM0001",
    text: "Key finding: droop scatters dominant rotor-locked tones.",
  });
  assert.equal(add1.payload.data.outcome, "added");
  assert.equal(
    add1.payload.data.itemTitle,
    "Turbofan Intake Noise Propagation",
  );

  const addDup = await callTool("board_write", {
    action: "add",
    itemKey: "ITEM0001",
    text: "Key finding: droop scatters dominant rotor-locked tones.",
  });
  assert.equal(addDup.payload.data.outcome, "duplicate");

  const cards = await callTool("board_list", {
    itemKey: "ITEM0001",
    includeSource: false,
  });
  assert.equal(cards.payload.data.entries.length, 1);
  assert.equal(cards.payload.data.entries[0].source, undefined);
  const cardId = cards.payload.data.entries[0].id;

  await callTool("board_write", { action: "remove", ids: [cardId] });
  assert.equal((await callTool("board_list")).payload.data.entries.length, 0);
}

// 9. body_search (page + heading anchors) & body_get(tail=true)
{
  const searched = await callTool("body_search", {
    itemKey: "ITEM0001",
    query: "drooped intakes",
  });
  assert.equal(searched.isError, false);
  assert.equal(searched.payload.data.source, "glossa-markdown");
  assert.equal(searched.payload.data.totalMatches, 1);
  assert.equal(searched.payload.data.hits[0].page, 1);
  assert.equal(searched.payload.data.hits[0].heading, "1 Introduction");

  const tail = await callTool("body_get", {
    itemKey: "ITEM0001",
    tail: true,
  });
  assert.equal(tail.isError, false);
  assert.ok(tail.payload.data.markdown.includes("## 3 Results"));
}

// 10. C01 + D02 regressions: body_blocks oversizedBytes short-circuit & body_search stale fallback
{
  const staleTools = toolsGlossaMod.createGlossaTools({
    readBodyForContext: async () => ({
      markdown: "Stale markdown containing obsolete term",
      meta: { parser: "paddle", status: "done", quality: "good", pageCount: 1 },
      origin: "hosted-md",
      fresh: false,
      userModified: false,
    }),
    readPreparedLayout: async () => ({
      markdown: "Body",
      meta: { parser: "paddle", status: "done", quality: "good", pageCount: 1 },
      fresh: true,
      userModified: false,
      blocks: [
        {
          type: "image",
          pageIndex: 0,
          assetPath: "huge_figure.png",
        },
      ],
    }),
    readPreparedAsset: async (_layout, _assetPath, maxBytes) => ({
      bytes: new Uint8Array(0),
      mime: "image/png",
      oversizedBytes: (maxBytes || 1024) + 500_000,
    }),
    readZoteroFulltextCache: async () =>
      "Fresh Zotero PDF text with updated term",
    getPDFPlainText: async () => "",
    getQueueStates: () => [],
    isQueueBusy: () => false,
    enqueueItems: async () => ({}),
    cancelTask: () => false,
    retryItem: async () => false,
    deleteBodyForPDF: async () => false,
    readMarkdownSettings: () => ({}),
    ensureConversationLoaded: async () => ({ sessions: [] }),
    glossaryList: async () => [],
    glossarySnapshot: async () => ({ match: () => [] }),
    glossaryUpsert: async () => ({ saved: 0 }),
    glossaryRemove: async () => ({ removed: [] }),
    boardList: async () => [],
    boardAdd: async () => "added",
    boardRemove: async () => {},
  });
  const staleRouter = mcpProtocol.createMcpRouter({
    serverVersion: "0.3.1",
    getPermissions: () => ({ ...mcpProtocol.DEFAULT_MCP_PERMISSIONS }),
  });
  staleRouter.registerTools(staleTools);
  const sCall = async (name, args) => {
    const res = await staleRouter.handlePost(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    );
    return JSON.parse(JSON.parse(res.body).result.content[0].text);
  };
  // D02: stale markdown (fresh: false) falls back to Zotero fulltext
  const staleRes = await sCall("body_search", {
    itemKey: "ITEM0001",
    query: "updated term",
  });
  assert.equal(staleRes.data.source, "zotero-pdf");
  assert.equal(staleRes.data.totalMatches, 1);
  const current = await sCall("body_get", { itemKey: "ITEM0001" });
  assert.equal(current.data.source, "zotero-pdf");
  assert.match(current.data.markdown, /updated term/);

  // C01: oversizedBytes skips image cleanly without reading file bytes
  const bigImgRes = await sCall("body_blocks", {
    itemKey: "ITEM0001",
    includeImages: true,
    maxImageBytes: 2048,
  });
  assert.equal(bigImgRes.data.attachedImageCount, 0);
  assert.equal(bigImgRes.data.skippedImageCount, 1);
  assert.ok(
    bigImgRes.data.blocks[0].imageSkippedReason.includes(
      "exceeds maxImageBytes",
    ),
  );
}

console.log(
  "MCP Glossa tools: all 10 Phase 3 tools verified (body_search, body_get outline/pages, body_blocks multimodal images+caps, body_tasks, body_convert 20-PDF quota guard, sessions_query, glossary_query/write, board_list/write)",
);
