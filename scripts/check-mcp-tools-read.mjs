/* global URL, console, TextEncoder, TextDecoder */
/**
 * Mocked Zotero verification for read-only MCP tools and the research surface:
 * libraries_list, items_search, item_get, item_content, fulltext_search,
 * collections_list, collection_get, annotations_query, citation_styles_list,
 * citation_format, and bibliography_export.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { checkResearchMode } from "./check-mcp-research.mjs";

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

// ---- Mock Zotero dataset

function makeItem(spec) {
  const fields = spec.fields || {};
  const item = {
    id: spec.id,
    key: spec.key,
    libraryID: spec.libraryID ?? 1,
    itemType: spec.itemType || "journalArticle",
    parentKey: spec.parentKey || undefined,
    parentItem: undefined,
    dateAdded: spec.dateAdded || "2025-01-01T00:00:00Z",
    dateModified: spec.dateModified || "2025-02-01T00:00:00Z",
    deleted: Boolean(spec.deleted),
    attachmentContentType: spec.contentType || "",
    attachmentFilename: spec.filename || "",
    attachmentLinkMode: spec.linkMode ?? 0,
    annotationType: spec.annotationType || "",
    annotationText: spec.annotationText || "",
    annotationComment: spec.annotationComment || "",
    annotationColor: spec.annotationColor || "",
    annotationPageLabel: spec.annotationPageLabel || "",
    annotationSortIndex: spec.annotationSortIndex || "",
    isRegularItem: () =>
      !["attachment", "note", "annotation"].includes(item.itemType),
    isAttachment: () => item.itemType === "attachment",
    isPDFAttachment: () =>
      item.itemType === "attachment" &&
      item.attachmentContentType === "application/pdf",
    isNote: () => item.itemType === "note",
    isAnnotation: () => item.itemType === "annotation",
    getField: (f) => fields[f] || "",
    getCreators: () => spec.creators || [],
    getTags: () => (spec.tags || []).map((tag) => ({ tag })),
    getAttachments: () => spec.attachments || [],
    getNotes: () => spec.notes || [],
    getAnnotations: () => spec.annotations || [],
    getNote: () => spec.noteHtml || "",
    getCollections: () => spec.collections || [],
  };
  return item;
}

const pdf1 = makeItem({
  id: 101,
  key: "PDF00001",
  itemType: "attachment",
  parentKey: "ITEM0001",
  contentType: "application/pdf",
  filename: "turbulence-2024.pdf",
  fields: { title: "turbulence-2024.pdf" },
});
const hostedMd1 = makeItem({
  id: 102,
  key: "BODY0001",
  itemType: "attachment",
  parentKey: "ITEM0001",
  contentType: "text/markdown",
  filename: "turbulence-2024.md",
  fields: { title: "[Glossa] Body · turbulence-2024.pdf" },
});
const note1 = makeItem({
  id: 103,
  key: "NOTE0001",
  itemType: "note",
  parentKey: "ITEM0001",
  noteHtml:
    "<h1>Reading Note</h1><p>Key Reynolds number &amp; boundary layer insight.</p>",
  tags: ["important"],
  dateModified: "2025-03-01T00:00:00Z",
});
const ann1 = makeItem({
  id: 104,
  key: "ANNT0001",
  itemType: "annotation",
  parentKey: "PDF00001",
  annotationType: "highlight",
  annotationText: "Near-wall vortex shedding governs drag.",
  annotationComment: "Compare with DNS benchmark",
  annotationColor: "#ffd400",
  annotationPageLabel: "2",
  annotationSortIndex: "00001|00010|00000",
  tags: ["vortex", "key"],
  dateModified: "2025-03-02T00:00:00Z",
});
pdf1.getAnnotations = () => [ann1];

const item1 = makeItem({
  id: 1,
  key: "ITEM0001",
  itemType: "journalArticle",
  fields: {
    title: "Boundary Layer Turbulence in Transonic Flow",
    date: "2024-05-10",
    publicationTitle: "Journal of Fluid Mechanics",
    DOI: "10.1017/jfm.2024.100",
    abstractNote: "Direct numerical simulation of transonic boundary layers.",
  },
  creators: [
    { creatorTypeID: 1, firstName: "Alice", lastName: "Zhang" },
    { creatorTypeID: 1, firstName: "Bob", lastName: "Li" },
  ],
  tags: ["CFD", "turbulence"],
  // Put hosted Glossa body BEFORE the PDF to verify pass-1 deduplication.
  attachments: [102, 101],
  notes: [103],
  collections: [10],
  dateModified: "2025-03-05T00:00:00Z",
});

const pdf2 = makeItem({
  id: 201,
  key: "PDF00002",
  itemType: "attachment",
  parentKey: "ITEM0002",
  contentType: "application/pdf",
  filename: "acoustic-2021.pdf",
  fields: { title: "acoustic-2021.pdf" },
});
const item2 = makeItem({
  id: 2,
  key: "ITEM0002",
  itemType: "conferencePaper",
  fields: {
    title: "Aeroacoustic Noise Prediction via Neural Operators",
    date: "2021",
    abstractNote: "Fourier neural operators predict jet acoustics.",
  },
  creators: [{ creatorTypeID: 1, firstName: "Carol", lastName: "Wang" }],
  tags: ["acoustics", "ML"],
  attachments: [201],
  collections: [11],
  dateModified: "2025-02-10T00:00:00Z",
});

const standalonePdf = makeItem({
  id: 301,
  key: "STDPDF01",
  itemType: "attachment",
  contentType: "application/pdf",
  filename: "orphan-preprint.pdf",
  fields: { title: "Orphan Preprint PDF" },
  dateModified: "2025-01-15T00:00:00Z",
});

pdf1.parentItem = item1;
hostedMd1.parentItem = item1;
note1.parentItem = item1;
ann1.parentItem = pdf1;
pdf2.parentItem = item2;

const allItems = [
  item1,
  pdf1,
  hostedMd1,
  note1,
  ann1,
  item2,
  pdf2,
  standalonePdf,
];
const byId = new Map(allItems.map((it) => [it.id, it]));
const byKey = new Map(allItems.map((it) => [`${it.libraryID}/${it.key}`, it]));

const colChild = {
  id: 11,
  key: "COLCHILD",
  libraryID: 1,
  name: "Acoustics & ML",
  parentID: 10,
  parentKey: "COLROOT1",
  getChildCollections: () => [],
  getChildItems: (asIds) => (asIds ? [2] : [item2]),
};
const colRoot = {
  id: 10,
  key: "COLROOT1",
  libraryID: 1,
  name: "Aerodynamics",
  parentID: false,
  parentKey: null,
  getChildCollections: () => [colChild],
  getChildItems: (asIds) => (asIds ? [1, 102] : [item1, hostedMd1]),
};
const allCols = [colRoot, colChild];

let citeprocFreed = 0;

const mockZotero = {
  locale: "en-US",
  Libraries: {
    userLibraryID: 1,
    getAll: () => [
      { libraryID: 1, name: "My Library", libraryType: "user", editable: true },
      {
        libraryID: 2,
        name: "Lab Group",
        libraryType: "group",
        editable: false,
      },
    ],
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
              name: "Lab Group",
              libraryType: "group",
              editable: false,
            }
          : null,
  },
  CreatorTypes: {
    getName: () => "author",
  },
  Prefs: {
    get: () => "bibliography=http://www.zotero.org/styles/apa",
  },
  Items: {
    get: (ids) =>
      Array.isArray(ids)
        ? ids.map((id) => byId.get(id)).filter(Boolean)
        : byId.get(ids),
    getAll: async (libId) => allItems.filter((it) => it.libraryID === libId),
    getByLibraryAndKeyAsync: async (libId, key) =>
      byKey.get(`${libId}/${key}`) || null,
  },
  Collections: {
    get: (id) => allCols.find((c) => c.id === id) || null,
    getByLibrary: (libId, recursive) =>
      allCols.filter(
        (c) => c.libraryID === libId && (recursive ? true : !c.parentID),
      ),
    getByLibraryAndKey: (libId, key) =>
      allCols.find((c) => c.libraryID === libId && c.key === key) || null,
  },
  Styles: {
    getVisible: () => [
      {
        styleID: "http://www.zotero.org/styles/apa",
        title: "American Psychological Association 7th edition",
      },
      {
        styleID: "http://www.zotero.org/styles/ieee",
        title: "IEEE",
      },
    ],
    get: (styleID) => {
      const match = mockZotero.Styles.getVisible().find(
        (s) => s.styleID === styleID,
      );
      if (!match) return null;
      return {
        ...match,
        getCiteProc: (_locale, format) => ({
          updateItems: () => {},
          makeBibliography: () => [
            { bibstart: '<div class="csl-bib">', bibend: "</div>" },
            format === "html"
              ? ["<p>Zhang &amp; Li (2024).</p>"]
              : ["Zhang & Li (2024). Boundary Layer Turbulence."],
          ],
          makeCitationCluster: () => "(Zhang & Li, 2024)",
          free: () => {
            citeprocFreed++;
          },
        }),
      };
    },
  },
};

const mcpProtocol = await loadCjs("src/utils/mcpProtocol.ts");
const helpers = await loadCjs(
  "src/modules/mcp/helpers.ts",
  {
    "../../utils/mcpProtocol": mcpProtocol,
    "../markdownPrep/store": {
      isHostedTitle: (t) => Boolean(t && t.startsWith("[Glossa] Body · ")),
    },
  },
  { Zotero: mockZotero },
);

const referenceMatchUtil = await loadCjs("src/utils/referenceMatch.ts");

const toolsReadMod = await loadCjs(
  "src/modules/mcp/toolsRead.ts",
  {
    "../../utils/mcpProtocol": mcpProtocol,
    "../../utils/referenceMatch": referenceMatchUtil,
    "../../utils/paths": { io: () => ({ exists: async () => false }) },
    "../pdf": { getPDFPlainText: async () => "" },
    "../markdownPrep/queue": { getStateForPDF: () => undefined },
    "../markdownPrep/store": {
      findPreparedBody: async () => undefined,
      readBodyForContext: async () => undefined,
      readPreparedLayout: async () => undefined,
      stripBodyMeta: (t) => {
        const i = t.indexOf("\n");
        return i >= 0 ? t.slice(i + 1) : t;
      },
    },
    "./helpers": helpers,
  },
  { Zotero: mockZotero },
);

const PREPARED_MD_1 = [
  "<!-- page 1 -->",
  "# 1 Introduction",
  "Transonic boundary layer transition is sensitive to Mach number.",
  "",
  "<!-- page 2 -->",
  "# 2 Governing Equations",
  "The compressible momentum equation satisfies $$\\nabla \\cdot (\\rho \\mathbf{u}) = 0$$ with clean LaTeX.",
  "",
  "<!-- page 3 -->",
  "# 3 Conclusion",
  "Shock-induced separation scales with Reynolds number.",
].join("\n");

let mockHasBBT = true;
let markdownFresh = true;

const readTools = toolsReadMod.createReadTools({
  findPreparedBody: async (pdf) =>
    pdf.key === "PDF00001"
      ? {
          attachment: hostedMd1,
          fresh: markdownFresh,
          meta: {
            status: "done",
            parser: "paddleocr-cloud",
            quality: "high",
            pageCount: 3,
          },
        }
      : undefined,
  readBodyForContext: async (pdf) =>
    pdf.key === "PDF00001"
      ? {
          markdown: PREPARED_MD_1,
          fresh: markdownFresh,
          meta: {
            status: "done",
            parser: "paddleocr-cloud",
            quality: { level: "high", equations: "latex" },
            pageCount: 3,
          },
        }
      : undefined,
  readPreparedLayout: async (pdf) =>
    pdf.key === "PDF00001"
      ? {
          markdown: PREPARED_MD_1,
          blocks: [
            { type: "heading", pageIndex: 0 },
            { type: "paragraph", pageIndex: 0 },
            { type: "equation", pageIndex: 1 },
            { type: "image", pageIndex: 2 },
          ],
        }
      : undefined,
  getStateForPDF: (pdf) =>
    pdf.key === "PDF00002" ? { status: "queued" } : undefined,
  readZoteroFulltextCache: async (pdf) =>
    pdf.key === "PDF00002"
      ? "Cached PDF text discussing neural operators and jet acoustics."
      : pdf.key === "PDF00001"
        ? "Raw garbled PDF text from Zotero cache."
        : "",
  hasZoteroFulltextCache: async (pdf) =>
    pdf.key === "PDF00002" || pdf.key === "PDF00001",
  getPDFPlainText: async (pdf) =>
    pdf.key === "STDPDF01" ? "Extracted via PDFWorker fallback." : "",
  readAttachmentFileText: async (att) =>
    att.key === "BODY0001"
      ? `<!-- glossa-body {"v":1} -->\n${PREPARED_MD_1}`
      : "",
  hasBetterBibTeX: () => mockHasBBT,
  runExportTranslator: async (items, id) => {
    // Simulate Zotero.Translate.Export draining the array in-place.
    const keys = items.map((i) => i.key).join(",");
    items.length = 0;
    return `% translator=${id}\n@article{${keys}}`;
  },
});

const router = mcpProtocol.createMcpRouter({
  serverVersion: "0.3.0",
  getPermissions: () => mcpProtocol.DEFAULT_MCP_PERMISSIONS,
});
router.registerTools(readTools);

async function callTool(name, args = {}) {
  const reply = await router.handlePost(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  );
  const parsed = JSON.parse(reply.body);
  assert.ok(parsed.result, `Expected tool result for ${name}: ${reply.body}`);
  const payload = JSON.parse(parsed.result.content[0].text);
  return { isError: Boolean(parsed.result.isError), payload };
}

// Check the full read catalog
const listed = JSON.parse(
  (
    await router.handlePost(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    )
  ).body,
).result.tools;
assert.equal(listed.length, 12);
assert.ok(listed.every((t) => t.annotations?.readOnlyHint === true));

// 1. libraries_list
{
  const r = await callTool("libraries_list");
  assert.equal(r.payload.data.libraries.length, 2);
  assert.equal(r.payload.data.libraries[1].editable, false);

  const f = await callTool("libraries_list", { query: "lab" });
  assert.equal(f.payload.data.libraries.length, 1);
  assert.equal(f.payload.data.libraries[0].libraryID, 2);
}

// 2. items_search
{
  const r = await callTool("items_search", {
    query: "turbulence",
    yearRange: "2023-2025",
  });
  assert.equal(r.payload.data.items.length, 1);
  assert.equal(r.payload.data.items[0].key, "ITEM0001");

  const withStandalone = await callTool("items_search", {
    includeAttachments: true,
  });
  const keys = withStandalone.payload.data.items.map((i) => i.key);
  assert.ok(keys.includes("STDPDF01"));
  assert.ok(
    !keys.includes("BODY0001"),
    "Glossa hosted body must not pollute standalone search",
  );

  const ft = await callTool("items_search", {
    fulltext: "compressible momentum",
  });
  assert.equal(ft.payload.data.items.length, 1);
  assert.equal(
    ft.payload.data.items[0].fulltextMatch.source,
    "glossa-markdown",
  );

  const badRegex = await callTool("items_search", {
    title: "[invalid",
    titleOperator: "regex",
  });
  assert.equal(badRegex.isError, true);
  assert.equal(badRegex.payload.error.code, "INVALID_PARAMS");
}

// 3. item_get (with Glossa Markdown metadata)
{
  const r = await callTool("item_get", { itemKey: "ITEM0001" });
  assert.equal(r.payload.data.DOI, "10.1017/jfm.2024.100");
  assert.equal(r.payload.data.notes.length, 1);
  const pdfAtt = r.payload.data.attachments.find((a) => a.key === "PDF00001");
  assert.equal(pdfAtt.glossaBody.ready, true);
  assert.equal(pdfAtt.glossaBody.parser, "paddleocr-cloud");
  assert.equal(pdfAtt.glossaBody.blockCount, 4);
  assert.equal(pdfAtt.glossaBody.visualBlockCount, 2);

  const r2 = await callTool("item_get", { itemKey: "ITEM0002" });
  const pdf2Att = r2.payload.data.attachments.find((a) => a.key === "PDF00002");
  assert.equal(pdf2Att.glossaBody.ready, false);
  assert.equal(pdf2Att.glossaBody.status, "queued");
}

// 4. item_content (Glossa Markdown priority, page slicing, raw PDF fallback, truncation)
{
  const mdPage2 = await callTool("item_content", {
    itemKey: "ITEM0001",
    pageStart: 2,
    pageEnd: 2,
  });
  assert.equal(mdPage2.payload.data.documents.length, 1);
  const doc = mdPage2.payload.data.documents[0];
  assert.equal(doc.source, "glossa-markdown");
  assert.deepEqual(doc.returnedPages, [2, 2]);
  assert.ok(doc.content.includes("Governing Equations"));
  assert.ok(!doc.content.includes("Introduction"));
  assert.ok(!doc.content.includes("Conclusion"));
  assert.equal(mdPage2.payload.data.notes.length, 1);
  assert.ok(
    mdPage2.payload.data.notes[0].content.includes(
      "Reynolds number & boundary layer",
    ),
  );

  // Explicit preferMarkdown=false falls back to Zotero PDF text
  const rawFallback = await callTool("item_content", {
    itemKey: "ITEM0001",
    preferMarkdown: false,
  });
  assert.equal(rawFallback.payload.data.documents[0].source, "zotero-pdf");
  assert.ok(
    rawFallback.payload.data.documents[0].content.includes("Raw garbled"),
  );

  markdownFresh = false;
  const stale = await callTool("item_content", { itemKey: "ITEM0001" });
  assert.equal(stale.payload.data.documents[0].source, "zotero-pdf");
  const cached = await callTool("fulltext_search", { query: "Raw garbled" });
  assert.equal(cached.payload.data.results[0].source, "zotero-fulltext");
  const stats = await callTool("fulltext_search", { action: "stats" });
  assert.equal(stats.payload.data.glossaMarkdownReady, 0);
  assert.equal(stats.payload.data.zoteroFulltextCachedOnly, 2);
  markdownFresh = true;

  // Standalone PDF without cache falls back to PDFWorker
  const orphan = await callTool("item_content", { itemKey: "STDPDF01" });
  assert.equal(orphan.payload.data.documents[0].source, "zotero-pdf");
  assert.ok(
    orphan.payload.data.documents[0].content.includes("PDFWorker fallback"),
  );
}

// 5. fulltext_search (search + stats + list)
{
  const hitMd = await callTool("fulltext_search", { query: "clean LaTeX" });
  assert.equal(hitMd.payload.data.results.length, 1);
  assert.equal(hitMd.payload.data.results[0].source, "glossa-markdown");

  const hitCache = await callTool("fulltext_search", {
    query: "jet acoustics",
  });
  assert.equal(hitCache.payload.data.results.length, 1);
  assert.equal(hitCache.payload.data.results[0].source, "zotero-fulltext");

  const hitNote = await callTool("fulltext_search", {
    query: "boundary layer insight",
  });
  assert.equal(hitNote.payload.data.results.length, 1);
  assert.equal(hitNote.payload.data.results[0].source, "note");

  const stats = await callTool("fulltext_search", { action: "stats" });
  assert.equal(stats.payload.data.glossaMarkdownReady, 1);
  assert.equal(stats.payload.data.zoteroFulltextCachedOnly, 1);
  assert.equal(stats.payload.data.unindexedPdfItems, 1);

  const listRes = await callTool("fulltext_search", { action: "list" });
  assert.equal(listRes.payload.data.items.length, 2);
}

// 6. collections_list & 7. collection_get
{
  const tree = await callTool("collections_list", { recursive: true });
  assert.equal(tree.payload.data.collections.length, 1);
  assert.equal(tree.payload.data.collections[0].children.length, 1);
  assert.equal(tree.payload.data.collections[0].children[0].key, "COLCHILD");

  const sub = await callTool("collections_list", { parentKey: "COLROOT1" });
  assert.equal(sub.payload.data.collections.length, 1);
  assert.equal(sub.payload.data.collections[0].key, "COLCHILD");

  const col = await callTool("collection_get", { collectionKey: "COLROOT1" });
  assert.equal(
    col.payload.data.items.length,
    1,
    "Hosted Glossa body excluded from collection items",
  );
  assert.equal(col.payload.data.items[0].key, "ITEM0001");
}

// 8. annotations_query
{
  const byColor = await callTool("annotations_query", {
    colors: ["#ffd400"],
    query: "vortex",
  });
  assert.equal(byColor.payload.data.annotations.length, 1);
  assert.equal(byColor.payload.data.annotations[0].key, "ANNT0001");
  assert.equal(byColor.payload.data.annotations[0].parentItemKey, "ITEM0001");

  const byItem = await callTool("annotations_query", {
    itemKeys: ["ITEM0001"],
  });
  assert.equal(byItem.payload.data.annotations.length, 2);
}

// 9. citation_styles_list & 10. citation_format
{
  const styles = await callTool("citation_styles_list", { filter: "ieee" });
  assert.equal(styles.payload.data.styles.length, 1);
  assert.equal(styles.payload.data.styles[0].title, "IEEE");

  const bib = await callTool("citation_format", {
    itemKeys: ["ITEM0001"],
    style: "apa",
    mode: "bibliography",
    format: "text",
  });
  assert.ok(bib.payload.data.output.includes("Zhang & Li (2024)"));

  const cit = await callTool("citation_format", {
    itemKeys: ["ITEM0001"],
    mode: "citation",
  });
  assert.equal(cit.payload.data.output, "(Zhang & Li, 2024)");
  assert.equal(citeprocFreed, 2, "citeproc must always be freed");
}

// 11. bibliography_export (BBT + native fallback + cslyaml unavailable guard)
{
  mockHasBBT = true;
  const bbt = await callTool("bibliography_export", {
    itemKeys: ["ITEM0001"],
    format: "biblatex",
  });
  assert.equal(bbt.payload.data.engine, "better-bibtex");
  assert.equal(bbt.payload.data.itemCount, 1);
  assert.ok(bbt.payload.data.content.includes("@article{ITEM0001}"));

  mockHasBBT = false;
  const native = await callTool("bibliography_export", {
    itemKeys: ["ITEM0001"],
    format: "bibtex",
  });
  assert.equal(native.payload.data.engine, "zotero-native");
  assert.equal(native.payload.data.itemCount, 1);

  const yamlNoBbt = await callTool("bibliography_export", {
    itemKeys: ["ITEM0001"],
    format: "cslyaml",
  });
  assert.equal(yamlNoBbt.isError, true);
  assert.equal(yamlNoBbt.payload.error.code, "UNAVAILABLE");
}

// 12. references_match (batch matching + readiness enrichment)
{
  const res = await callTool("references_match", {
    references: [
      {
        refId: "[1]",
        title: "Boundary Layer Turbulence in Transonic Flow",
        authors: "Zhang, Alice; Li, Bob",
        year: "2024",
      },
      {
        refId: "[2]",
        title: "Unrelated Absent Reference Paper",
        year: "2025",
      },
    ],
  });
  assert.equal(res.isError, false);
  assert.equal(res.payload.data.summary.total, 2);
  assert.equal(res.payload.data.summary.matchedCount, 1);
  assert.equal(res.payload.data.summary.unmatchedCount, 1);
  assert.equal(res.payload.data.results[0].match.itemKey, "ITEM0001");
  assert.equal(res.payload.data.results[0].match.hasPdf, true);
  assert.equal(res.payload.data.results[0].match.glossaBodyReady, true);
  assert.equal(
    res.payload.data.results[0].match.link,
    "glossa://item/1/ITEM0001",
  );
}

console.log(
  "MCP read tools: all 12 read tools verified (libraries, search, metadata+glossaBody, Markdown-first content+page slicing, fulltext search/stats, collection tree, annotations, CSL citations, BBT/native bibliography export, batch references_match)",
);

await checkResearchMode({
  loadCjs,
  mockZotero,
  readTools,
  helpers,
  mcpProtocol,
  referenceMatchUtil,
});
