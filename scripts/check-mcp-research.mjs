/* global console */
// Exercise the actual server registration and live preferences with the library
// fixture from check-mcp-tools-read. No socket, embedding API or Zotero process.
import assert from "node:assert/strict";

export async function checkResearchMode({
  loadCjs,
  mockZotero,
  readTools,
  helpers,
  mcpProtocol,
  referenceMatchUtil,
}) {
  const prefs = { "mcp.enabled": true };
  const config = await loadCjs("src/utils/mcpConfig.ts");
  const settings = await loadCjs(
    "src/modules/mcp/settings.ts",
    {
      "../../../package.json": { config: { prefsPrefix: "test" } },
      "../../utils/mcpConfig": config,
      "../../utils/prefs": { getPref: (name) => prefs[name] },
    },
    { Zotero: { Prefs: { registerObserver: () => 0 } } },
  );
  const common = {
    "../../utils/mcpProtocol": mcpProtocol,
    "../../utils/referenceMatch": referenceMatchUtil,
    "../../utils/paths": {},
    "./helpers": helpers,
  };
  const load = (file, deps = {}) =>
    loadCjs(
      `src/modules/mcp/${file}.ts`,
      { ...common, ...deps },
      { Zotero: mockZotero },
    );
  const research = await load("toolsResearch");
  const semantic = await load("toolsSemantic", { "./semanticStore": {} });
  const write = await load("toolsWrite", {
    "./localImport": await load("localImport", {
      "../../utils/paths": {
        io: () => ({
          stat: async () => ({ type: "regular" }),
          read: async () => [37, 80, 68, 70, 45, 49, 46, 55],
        }),
      },
    }),
    "../../utils/noteHtml": { markdownToNoteHtml: (md) => md },
  });
  const glossa = await load("toolsGlossa", {
    "../../utils/bodySearch": await loadCjs("src/utils/bodySearch.ts"),
    "../../utils/glossary": {},
    "../../utils/history": {},
    "../pdf": {},
    "../board": {},
    "../conversations": {},
    "../glossary": {},
    "../markdownPrep/paddleAssets": {},
    "../markdownPrep/queue": {},
    "../markdownPrep/settings": {},
    "../markdownPrep/store": {},
  });
  const itemKey = "ITEM0001";
  const markdown =
    "<!-- page 1 -->\n# Methods\n" +
    "Test phrase\n\n".repeat(1000) +
    "<!-- page 2 -->\n# References\nEnd";
  const indexed = {
    search: async ({ query, topK, maxChunksPerItem }) => ({
      hits: [{ query, topK, maxChunksPerItem }],
    }),
    findSimilar: async ({ itemKey, topK }) => ({
      found: true,
      hits: [{ itemKey, topK }],
    }),
  };
  const filed = [];
  mockZotero.Collections.get(10).addItems = (ids) => filed.push(...ids);
  const notes = [];
  mockZotero.Item = class {
    setNote(content) {
      this.content = content;
    }
    saveTx() {
      notes.push([this.parentKey, this.content]);
    }
  };
  let request;
  const server = await load("server", {
    "../../../package.json": { default: { version: "test" } },
    "../../utils/mcpConfig": config,
    "./settings": settings,
    "./httpServer": {
      McpHttpServer: class {
        constructor(handle) {
          request = handle;
        }
        start(port) {
          this.port = port;
          this.isRunning = true;
        }
      },
    },
    "./semanticStore": {},
    "./toolsResearch": research,
    "./toolsRead": { createReadTools: () => readTools },
    "./toolsSemantic": {
      createSemanticTools: () => semantic.createSemanticTools(indexed),
    },
    "./toolsGlossa": {
      createGlossaTools: () =>
        glossa.createGlossaTools({
          readBodyForContext: async () => ({
            markdown,
            fresh: true,
            meta: { pageCount: 2 },
          }),
          readPreparedLayout: async () => ({
            blocks: [
              { type: "paragraph", text: markdown, pageIndex: 0 },
              { type: "heading", text: "References", pageIndex: 1 },
            ],
          }),
        }),
    },
    "./toolsWrite": {
      createWriteTools: () =>
        write.createWriteTools({
          fileExists: async () => true,
          resolveIdentifier: async (id, { save }) =>
            save
              ? {
                  items: [
                    {
                      id: 42,
                      key: "NEW",
                      isRegularItem: () => true,
                      getField: (f) => (f === "DOI" ? id : ""),
                    },
                  ],
                }
              : { items: [], preview: [{ DOI: id }] },
        }),
    },
  });
  server.initMcpServer();
  async function rpc(method, params) {
    const res = await request({
      method: "POST",
      path: "/mcp",
      headers: {},
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return JSON.parse(res.body).result;
  }
  async function list() {
    const { tools } = await rpc("tools/list");
    assert.equal(tools.length, server.getMcpServerState().visibleToolCount);
    for (const tool of tools) {
      for (const key of tool.inputSchema.required ?? [])
        assert.ok(tool.inputSchema.properties[key], `${tool.name}.${key}`);
    }
    return tools;
  }
  async function call(name, args = {}, error) {
    const result = await rpc("tools/call", { name, arguments: args });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(
      payload.error?.code,
      error,
      `${name}: ${result.content[0].text.slice(0, 250)}`,
    );
    return payload;
  }

  const basic = await list();
  assert.deepEqual(
    basic.map((t) => t.name),
    [
      "items_search",
      "item_get",
      "body_get",
      "body_search",
      "body_blocks",
      "library_match",
      "annotations_query",
      "collections_list",
      "bibliography_export",
    ],
  );
  await call("semantic_search", { query: "test" }, "PERMISSION_DENIED");
  prefs["mcp.semantic.enabled"] = true;
  prefs["mcp.write.imports"] = true;
  prefs["mcp.write.notes"] = true;
  assert.equal((await list()).length, 10);
  await call("item_import", {}, "PERMISSION_DENIED");
  await call("note_write", {}, "PERMISSION_DENIED");
  prefs["mcp.write.enabled"] = true;
  const lite = await list();
  assert.equal(lite.length, 12);

  const search = await call("items_search", { fulltext: "Mach number" });
  assert.equal(search.meta.limit, 8);
  const [hit] = search.data.items;
  assert.equal(hit.key, itemKey);
  assert.ok(hit.hasPdf && hit.glossaBodyReady && hit.fulltextMatch);
  assert.equal(hit.abstract, undefined);
  assert.equal(hit.DOI, "10.1017/jfm.2024.100");
  const refs = [
    hit.DOI,
    hit.title,
    { doi: hit.DOI, refId: "[3]" },
    "10.5000/absent",
  ];
  const match = (await call("library_match", { references: refs })).data;
  assert.equal(match.summary.matchedCount, 3);
  assert.equal(match.results[0].itemKey, itemKey);
  assert.equal(match.results[1].confidence, "exact-title");
  assert.equal(match.results[2].refId, "[3]");
  assert.equal(match.results[3].matched, false);
  await call("library_match", { references: [""] }, "INVALID_PARAMS");
  assert.deepEqual((await call("item_get", { itemKey })).data.pdfKeys, [
    "PDF00001",
  ]);
  assert.equal((await call("item_get", { itemKey })).data.notes, undefined);
  assert.ok(
    (await call("item_get", { itemKey, detail: "full" })).data.notes.length,
  );
  assert.equal(
    (await call("annotations_query", { itemKeys: [itemKey] })).meta.limit,
    10,
  );
  const body = (await call("body_get", { itemKey })).data;
  assert.equal(body.markdown.length, 10000);
  assert.ok(body.truncated && !body.outline);
  assert.equal(body.nextOffset, 10000);
  const rest = (await call("body_get", { itemKey, offset: body.nextOffset }))
    .data;
  assert.equal(body.markdown + rest.markdown, markdown);
  assert.ok(!rest.truncated && !rest.nextOffset);
  await call("body_get", { itemKey, offset: 1, tail: true }, "INVALID_PARAMS");
  const outline = (await call("body_get", { itemKey, outlineOnly: true })).data;
  assert.ok(outline.outline.length === 2 && !outline.markdown);
  assert.ok(
    (await call("body_get", { itemKey, tail: true })).data.markdown.endsWith(
      "End",
    ),
  );
  assert.equal(
    (await call("body_search", { itemKey, query: "phrase" })).data
      .returnedMatches,
    8,
  );
  const blocks = await call("body_blocks", { itemKey });
  assert.equal(blocks.meta.limit, 10);
  assert.ok(blocks.data.blocks[0].textTruncated);
  assert.deepEqual(
    (await call("semantic_search", { query: "fluid" })).data.results,
    [{ query: "fluid", topK: 5, maxChunksPerItem: 1 }],
  );
  assert.deepEqual(
    (await call("semantic_search", { itemKey, limit: 3 })).data.similar,
    [{ itemKey, topK: 3 }],
  );
  await call("semantic_search", { itemKey, query: "fluid" }, "INVALID_PARAMS");
  const itemKeys = [itemKey];
  assert.equal(
    (await call("bibliography_export", { itemKeys })).data.format,
    "bibtex",
  );
  assert.equal(
    (await call("bibliography_export", { itemKeys, style: "ieee" })).data
      .styleTitle,
    "IEEE",
  );
  assert.equal(
    (await call("bibliography_export", { itemKeys, mode: "citation" })).data
      .output,
    "(Zhang & Li, 2024)",
  );
  // Some clients send every optional field, even for raw data exports.
  const exportArgs = {
    libraryID: 1,
    itemKeys,
    style: "",
    mode: "bibliography",
  };
  const bib = await call("bibliography_export", {
    ...exportArgs,
    format: "bibtex",
  });
  assert.equal(bib.data.format, "bibtex");
  assert.ok(bib.data.content.includes("@article{ITEM0001}"));
  for (const format of ["bibtex", "biblatex", "csljson"]) {
    const raw = await call("bibliography_export", {
      itemKeys,
      format,
      style: "not-installed",
      mode: "citation",
    });
    assert.equal(raw.data.format, format);
    assert.equal(raw.data.engine, "zotero-native");
  }
  // The fixture has no Better BibTeX: YAML should reach the exporter, not CSL.
  await call(
    "bibliography_export",
    { ...exportArgs, format: "cslyaml" },
    "UNAVAILABLE",
  );
  const html = await call("bibliography_export", {
    ...exportArgs,
    format: "html",
    style: "apa",
  });
  assert.ok(html.data.output.includes("<p>"));
  await call(
    "bibliography_export",
    { ...exportArgs, format: "text", mode: "bad" },
    "INVALID_PARAMS",
  );
  await call(
    "bibliography_export",
    { ...exportArgs, format: "unknown" },
    "INVALID_PARAMS",
  );
  await call("bibliography_export", { itemKeys: [] }, "INVALID_PARAMS");

  const headings = await call("body_blocks", {
    libraryID: 1,
    itemKey,
    types: ["heading"],
    query: "",
    pageStart: 1,
    pageEnd: 4,
    blockIndices: [],
    includeImages: false,
    limit: 5,
    offset: 0,
  });
  assert.deepEqual(
    headings.data.blocks.map((b) => b.index),
    [1],
  );
  const emptyFilters = await call("body_blocks", {
    itemKey,
    types: [],
    blockIndices: [],
    query: "  ",
  });
  assert.deepEqual(
    emptyFilters,
    blocks,
    "Empty filters must not enlarge compact previews",
  );
  assert.equal(emptyFilters.data.blocks[0].text.length, 1000);
  const exact = await call("body_blocks", {
    itemKey,
    types: [],
    blockIndices: [0],
  });
  assert.equal(exact.meta.total, 1);
  assert.equal(exact.data.blocks[0].text.length, 4000);
  await call("body_blocks", { itemKey, limit: 0 }, "INVALID_PARAMS");
  await call(
    "body_blocks",
    { itemKey: "  ", blockIndices: [] },
    "INVALID_PARAMS",
  );

  const collectionKey = (
    await call("collections_list", { query: "Aerodynamics" })
  ).data.collections[0].key;
  const batch = { identifiers: [hit.DOI, "10.1000/new"], collectionKey };
  await call(
    "item_import",
    { ...batch, duplicates: "allow" },
    "INVALID_PARAMS",
  );
  await call("item_import", { ...batch, libraryID: 2 }, "READ_ONLY_LIBRARY");
  await call("item_import", { ...batch, dryRun: true });
  assert.deepEqual(filed, []);
  assert.deepEqual(
    (await call("item_import", batch)).data.results.map((r) => r.status),
    ["duplicate", "imported"],
  );
  assert.deepEqual(filed, [42]);
  const supplied = {
    parentKey: itemKey,
    pdfPath: "C:\\Papers\\downloaded.pdf",
  };
  await call("item_import", supplied, "PERMISSION_DENIED");
  prefs["mcp.write.localPdf"] = true;
  const duplicate = (await call("item_import", supplied)).data.results[0];
  assert.equal(duplicate.pdfKey, "PDF00001");
  assert.equal(duplicate.status, "duplicate");
  assert.equal(
    (await call("item_get", { itemKey: "ITEM0002" })).data.markdownTasks[0]
      .status,
    "queued",
  );
  await call(
    "item_import",
    { ...batch, saveAttachments: true },
    "INVALID_PARAMS",
  );
  await call("note_write", { content: "orphan" }, "INVALID_PARAMS");
  await call(
    "note_write",
    { action: "update", noteKey: "NOTE0001", content: "replace" },
    "INVALID_PARAMS",
  );
  await call("note_write", { parentKey: itemKey, content: "takeaway" });
  assert.deepEqual(notes, [[itemKey, "takeaway"]]);

  // Same server, all permissions enabled: switching back must also block stale calls.
  for (const group of [
    "collections",
    "itemsAndTrash",
    "notesAndTags",
    "glossa",
  ])
    prefs[`mcp.write.${group}`] = true;
  prefs["mcp.mode"] = "full";
  const full = await list();
  assert.equal(full.length, 36);
  assert.ok(full.some((t) => t.name === "collection_items_update"));
  assert.equal((await call("body_get", { itemKey })).data.markdown, markdown);
  assert.equal(
    (await call("bibliography_export", { itemKeys })).data.format,
    "biblatex",
  );
  await call("library_match", {}, "NOT_FOUND");
  prefs["mcp.mode"] = "research";
  assert.deepEqual(await list(), lite);
  for (const name of [
    "collection_items_update",
    "collection_create",
    "item_trash",
    "item_import_identifier",
    "sessions_query",
    "semantic_index",
  ])
    await call(name, {}, "NOT_FOUND");
  prefs["mcp.mode"] = "unknown";
  assert.deepEqual(await list(), lite);
  const size = (tools) => JSON.stringify(tools).length;
  assert.ok(
    size(basic) <= 5800 && size(lite) <= 7100 && size(lite) < size(full) * 0.21,
    "Research schema budget exceeded",
  );
  console.log(
    `MCP research mode: ${size(basic)} chars (9 default), ${size(lite)} (12 enabled), ${size(full)} (36 full); permission and delegation checks passed`,
  );
}
