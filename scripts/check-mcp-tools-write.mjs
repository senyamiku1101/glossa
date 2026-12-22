/* global URL, console, TextEncoder, TextDecoder */
/**
 * Mocked Zotero verification for Phase 2 write MCP tools (10 tools) and
 * XSS-safe Markdown-to-Zotero-Note-HTML conversion.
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

const markdownMod = await loadCjs("src/utils/markdown.ts");
const noteHtmlMod = await loadCjs("src/utils/noteHtml.ts", {
  "./markdown": markdownMod,
});

// 1. Verify XSS-safe Markdown -> Note HTML
{
  const html = noteHtmlMod.markdownToNoteHtml(
    [
      "# Title <script>alert(1)</script>",
      "",
      "Body with **bold**, `code`, $E=mc^2$, [good](https://example.com) and [evil](javascript:alert(2)).",
      "",
      "- Item 1",
      "- Item 2",
      "",
      "> Quote block",
      "",
      "```python",
      "x = 1 < 2",
      "```",
    ].join("\n"),
  );
  assert.ok(!html.includes("<script>"), "Raw HTML tags must be escaped");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes('href="https://example.com/"'));
  assert.ok(
    !html.includes('href="javascript:'),
    "Unsafe link must never produce an anchor href",
  );
  assert.equal(noteHtmlMod.sanitizeHref("javascript:alert(2)"), null);
  assert.equal(noteHtmlMod.sanitizeHref("data:text/html,<h1>x</h1>"), null);
  assert.equal(
    noteHtmlMod.sanitizeHref("zotero://select/library/items/ABCD1234"),
    "zotero://select/library/items/ABCD1234",
  );
  assert.ok(html.includes("<strong>bold</strong>"));
  assert.ok(html.includes("<ul><li>Item 1</li><li>Item 2</li></ul>"));
  assert.ok(html.includes("<blockquote><p>Quote block</p></blockquote>"));
  assert.ok(
    html.includes(
      '<pre><code class="language-python">x = 1 &lt; 2</code></pre>',
    ),
  );

  const plain = noteHtmlMod.plainTextToNoteHtml(
    "Line 1 <tag>\nLine 2\n\nPara 2",
  );
  assert.equal(plain, "<p>Line 1 &lt;tag&gt;<br />Line 2</p>\n<p>Para 2</p>");
}

// 2. Mock stateful Zotero runtime
let nextId = 500;
let nextKeySeq = 1;
const itemsById = new Map();
const itemsByKey = new Map();
const colsById = new Map();
const colsByKey = new Map();
let txCount = 0;

function registerItem(item) {
  itemsById.set(item.id, item);
  itemsByKey.set(`${item.libraryID}/${item.key}`, item);
  return item;
}

function registerCol(col) {
  colsById.set(col.id, col);
  colsByKey.set(`${col.libraryID}/${col.key}`, col);
  return col;
}

class MockItem {
  constructor(itemType = "journalArticle") {
    this.id = ++nextId;
    this.key = `NEWI${String(nextKeySeq++).padStart(4, "0")}`;
    this.libraryID = 1;
    this.itemType = itemType;
    this.parentKey = undefined;
    this.deleted = false;
    this._fields = {};
    this._creators = [];
    this._tags = [];
    this._note = "";
    this._collections = new Set();
  }
  isRegularItem() {
    return !["note", "attachment", "annotation"].includes(this.itemType);
  }
  isNote() {
    return this.itemType === "note";
  }
  isAttachment() {
    return this.itemType === "attachment";
  }
  isPDFAttachment() {
    return (
      this.isAttachment() && this.attachmentContentType === "application/pdf"
    );
  }
  getAttachments() {
    return [...itemsById.values()]
      .filter((i) => i.parentKey === this.key && i.isAttachment())
      .map((i) => i.id);
  }
  isAnnotation() {
    return this.itemType === "annotation";
  }
  getField(f) {
    return this._fields[f] || "";
  }
  setField(f, v) {
    if (f === "invalidFieldName") throw new Error("Unknown field");
    this._fields[f] = String(v);
  }
  getCreators() {
    return this._creators;
  }
  setCreators(list) {
    this._creators = list.map((c) => ({ ...c }));
  }
  getTags() {
    return this._tags.map((tag) => ({ tag }));
  }
  addTag(tag) {
    if (!this._tags.includes(tag)) this._tags.push(tag);
  }
  removeTag(tag) {
    this._tags = this._tags.filter((t) => t !== tag);
  }
  getNote() {
    return this._note;
  }
  setNote(html) {
    this._note = html;
  }
  getCollections() {
    return [...this._collections];
  }
  setCollections(ids) {
    this._collections = new Set(ids);
  }
  async saveTx() {
    registerItem(this);
  }
}

class MockCollection {
  constructor(params = {}) {
    this.id = ++nextId;
    this.key = `NEWC${String(nextKeySeq++).padStart(4, "0")}`;
    this.libraryID = params.libraryID ?? 1;
    this.name = params.name ?? "";
    this.parentID = params.parentID ?? false;
    this._items = new Set();
    this.deleted = false;
  }
  get parentKey() {
    if (!this.parentID) return false;
    return colsById.get(this.parentID)?.key || false;
  }
  getChildCollections() {
    return [...colsById.values()].filter(
      (c) =>
        !c.deleted && c.libraryID === this.libraryID && c.parentID === this.id,
    );
  }
  getChildItems(asIds) {
    const arr = [...this._items]
      .map((id) => itemsById.get(id))
      .filter((it) => it && !it.deleted);
    return asIds ? arr.map((it) => it.id) : arr;
  }
  async addItems(ids) {
    for (const id of ids) {
      this._items.add(id);
      itemsById.get(id)?._collections.add(this.id);
    }
  }
  async removeItems(ids) {
    for (const id of ids) {
      this._items.delete(id);
      itemsById.get(id)?._collections.delete(this.id);
    }
  }
  async saveTx() {
    registerCol(this);
  }
  async eraseTx() {
    this.deleted = true;
    colsById.delete(this.id);
    colsByKey.delete(`${this.libraryID}/${this.key}`);
  }
}

// Seed data
const paper1 = new MockItem("journalArticle");
paper1.key = "PAPER001";
paper1.setField("title", "Original Title");
paper1.setField("DOI", "10.1000/existing");
paper1.addTag("old");
registerItem(paper1);

const standaloneAtt = new MockItem("attachment");
standaloneAtt.key = "STDATT01";
standaloneAtt.setField("title", "Draft.pdf");
registerItem(standaloneAtt);

const readonlyItem = new MockItem("journalArticle");
readonlyItem.key = "ROITEM01";
readonlyItem.libraryID = 2;
readonlyItem.setField("title", "Group Paper");
registerItem(readonlyItem);

const colRoot = new MockCollection();
colRoot.key = "COLROOT1";
colRoot.name = "Root";
registerCol(colRoot);

const colChild = new MockCollection();
colChild.key = "COLCHLD1";
colChild.name = "Child";
colChild.parentID = colRoot.id;
registerCol(colChild);

const mockZotero = {
  Item: MockItem,
  Collection: MockCollection,
  CreatorTypes: { getName: () => "author" },
  DB: {
    executeTransaction: async (fn) => {
      txCount++;
      return await fn();
    },
  },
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
              name: "ReadOnly Group",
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
    getAll: async (libId) =>
      [...itemsById.values()].filter((it) => it.libraryID === libId),
    getByLibraryAndKeyAsync: async (libId, key) =>
      itemsByKey.get(`${libId}/${key}`) || null,
  },
  Collections: {
    get: (id) => colsById.get(id) || false,
    getByLibraryAndKey: (libId, key) =>
      colsByKey.get(`${libId}/${key}`) || false,
  },
};

const mcpProtocol = await loadCjs("src/utils/mcpProtocol.ts");
const helpers = await loadCjs(
  "src/modules/mcp/helpers.ts",
  {
    "../../utils/mcpProtocol": mcpProtocol,
    "../markdownPrep/store": { isHostedTitle: () => false },
  },
  { Zotero: mockZotero },
);

let lastImportCall = null;
const trashedLog = [];
let headerReads = 0;
const localImport = await loadCjs(
  "src/modules/mcp/localImport.ts",
  {
    "../../utils/mcpProtocol": mcpProtocol,
    "./helpers": helpers,
    "../../utils/paths": {
      io: () => ({
        stat: async () => ({ type: "regular" }),
        read: async (path, { maxBytes }) => {
          headerReads++;
          assert.equal(maxBytes, 8);
          return new TextEncoder().encode(
            path.endsWith("error.pdf") ? "<html>" : "%PDF-1.7",
          );
        },
      }),
    },
  },
  { Zotero: mockZotero },
);

const toolsWriteMod = await loadCjs(
  "src/modules/mcp/toolsWrite.ts",
  {
    "../../utils/mcpProtocol": mcpProtocol,
    "../../utils/noteHtml": noteHtmlMod,
    "./localImport": localImport,
    "../../utils/paths": { io: () => ({ exists: async () => false }) },
    "./helpers": helpers,
  },
  { Zotero: mockZotero },
);

const writeTools = toolsWriteMod.createWriteTools({
  fileExists: async (p) => p.endsWith(".pdf") && !p.endsWith("missing.pdf"),
  importFileAttachment: async (opts) => {
    lastImportCall = opts;
    if (opts.filePath.endsWith("fail.pdf")) throw new Error("copy failed");
    const att = new MockItem("attachment");
    att.libraryID = opts.libraryID;
    att.parentKey = itemsById.get(opts.parentItemID)?.key;
    att.attachmentContentType = opts.contentType;
    att.setField("title", opts.title || "Imported.pdf");
    registerItem(att);
    return att;
  },
  trashItems: async (items) => {
    for (const it of items) {
      it.deleted = true;
      trashedLog.push(it.key);
    }
  },
  resolveIdentifier: async (raw, opts) => {
    assert.equal(opts.saveAttachments, false);
    if (raw === "10.1000/local")
      throw new Error("Supplied metadata must not invoke a translator");
    if (raw === "bad-id") throw new Error("Unrecognized identifier");
    if (!opts.save) {
      return {
        identifier: raw,
        items: [],
        preview: [{ title: "Preview Paper", DOI: raw }],
      };
    }
    const created = new MockItem("journalArticle");
    created.libraryID = opts.libraryID;
    created.setField("title", `Imported ${raw}`);
    created.setField("DOI", raw);
    registerItem(created);
    return { identifier: raw, items: [created] };
  },
});

let perms = { ...mcpProtocol.DEFAULT_MCP_PERMISSIONS };
const router = mcpProtocol.createMcpRouter({
  serverVersion: "0.3.0",
  getPermissions: () => perms,
});
router.registerTools(writeTools);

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
  assert.ok(
    body.result,
    `Unexpected JSON-RPC response for ${name}: ${res.body}`,
  );
  return {
    isError: Boolean(body.result.isError),
    payload: JSON.parse(body.result.content[0].text),
  };
}

// 3. Permission matrix checks
assert.deepEqual(await listTools(), [], "All write tools hidden by default");
{
  const denied = await callTool("note_write", {
    action: "create",
    content: "hello",
  });
  assert.equal(denied.isError, true);
  assert.equal(denied.payload.error.code, "PERMISSION_DENIED");
}

perms = {
  ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
  writeEnabled: true,
  notesAndTags: true,
};
assert.deepEqual(await listTools(), ["tags_update", "item_update"]);
perms = {
  ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
  writeEnabled: true,
  notes: true,
};
assert.deepEqual(await listTools(), ["note_write"]);

perms = {
  ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
  writeEnabled: true,
  collections: true,
};
assert.deepEqual(await listTools(), [
  "collection_create",
  "collection_update",
  "collection_delete",
  "collection_items_update",
]);

perms = {
  ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
  writeEnabled: true,
  itemsAndTrash: true,
};
assert.deepEqual(await listTools(), ["item_create", "item_trash"]);
assert.equal(
  (await callTool("item_import_identifier")).payload.error.code,
  "PERMISSION_DENIED",
);
perms = {
  ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
  writeEnabled: true,
  imports: true,
};
assert.deepEqual(await listTools(), ["item_import_identifier"]);
assert.equal(
  (await callTool("item_trash")).payload.error.code,
  "PERMISSION_DENIED",
);

// Enable all Zotero write groups for functional tests
perms = {
  ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
  writeEnabled: true,
  notes: true,
  imports: true,
  notesAndTags: true,
  collections: true,
  itemsAndTrash: true,
};
assert.equal((await listTools()).length, 10);

// 4. Read-only library protection
{
  const ro = await callTool("item_update", {
    itemKey: "ROITEM01",
    libraryID: 2,
    fields: { title: "Hacked" },
  });
  assert.equal(ro.isError, true);
  assert.equal(ro.payload.error.code, "READ_ONLY_LIBRARY");
}

// 5. note_write (create, update, append, invalid parent)
{
  const created = await callTool("note_write", {
    action: "create",
    parentKey: "PAPER001",
    content: "# Summary\nHello <script>x</script>",
    tags: ["ai-note"],
  });
  assert.equal(created.isError, false);
  const noteKey = created.payload.data.noteKey;
  const noteObj = itemsByKey.get(`1/${noteKey}`);
  assert.ok(noteObj.getNote().includes("<h1>Summary</h1>"));
  assert.ok(!noteObj.getNote().includes("<script>"));

  const appended = await callTool("note_write", {
    action: "append",
    noteKey,
    content: "Second paragraph",
  });
  assert.equal(appended.isError, false);
  assert.ok(noteObj.getNote().includes("<p>Second paragraph</p>"));

  const badParent = await callTool("note_write", {
    action: "create",
    parentKey: noteKey,
    content: "nested note",
  });
  assert.equal(badParent.isError, true);
  assert.equal(badParent.payload.error.code, "INVALID_PARAMS");
}

// 6. tags_update & item_update
{
  const tAdd = await callTool("tags_update", {
    action: "add",
    itemKeys: ["PAPER001"],
    tags: ["cfd", "verified"],
  });
  assert.deepEqual(tAdd.payload.data.updated[0].afterTags, [
    "old",
    "cfd",
    "verified",
  ]);

  const tSet = await callTool("tags_update", {
    action: "set",
    itemKeys: ["PAPER001"],
    tags: ["clean"],
  });
  assert.deepEqual(tSet.payload.data.updated[0].afterTags, ["clean"]);

  const upd = await callTool("item_update", {
    itemKey: "PAPER001",
    fields: { title: "Updated Title" },
    creators: [{ creatorType: "author", firstName: "Jane", lastName: "Doe" }],
  });
  assert.equal(upd.isError, false);
  assert.equal(upd.payload.data.updatedFields.title.before, "Original Title");
  assert.equal(upd.payload.data.updatedFields.title.after, "Updated Title");
  assert.equal(upd.payload.data.creatorsUpdated, true);
}

// 7. Collections CRUD + circular hierarchy guard + collection_items_update
{
  const cNew = await callTool("collection_create", {
    name: "Grandchild",
    parentKey: "COLCHLD1",
  });
  assert.equal(cNew.isError, false);
  const grandKey = cNew.payload.data.key;

  // Moving COLROOT1 under its grandchild must fail (circular hierarchy)!
  const cycle = await callTool("collection_update", {
    collectionKey: "COLROOT1",
    parentKey: grandKey,
    name: "Rejected rename",
  });
  assert.equal(
    colRoot.name,
    "Root",
    "invalid moves must not mutate the cached collection",
  );
  assert.equal(cycle.isError, true);
  assert.equal(cycle.payload.error.code, "INVALID_PARAMS");

  // Moving grandchild to top level + rename succeeds
  const moved = await callTool("collection_update", {
    collectionKey: grandKey,
    name: "Promoted",
    parentKey: null,
  });
  assert.equal(moved.isError, false);
  assert.equal(moved.payload.data.after.name, "Promoted");
  assert.equal(moved.payload.data.after.parentKey, null);

  // Add & remove item from collection in transaction
  const added = await callTool("collection_items_update", {
    action: "add",
    collectionKey: grandKey,
    itemKeys: ["PAPER001"],
  });
  assert.equal(added.isError, false);
  assert.ok(txCount > 0);
  assert.equal(colsByKey.get(`1/${grandKey}`).getChildItems(true).length, 1);

  // The collections permission alone never implies permission to trash papers.
  perms.itemsAndTrash = false;
  const denied = await callTool("collection_delete", {
    collectionKey: grandKey,
    trashItems: true,
  });
  assert.equal(denied.payload.error?.code, "PERMISSION_DENIED");
  assert.equal(paper1.deleted, false);
  assert.equal(colsByKey.get(`1/${grandKey}`).deleted, false);
  perms.itemsAndTrash = true;

  // Deleting collection with default trashItems=false keeps PAPER001 intact
  const delKeep = await callTool("collection_delete", {
    collectionKey: grandKey,
  });
  assert.equal(delKeep.isError, false);
  assert.equal(delKeep.payload.data.trashedItemCount, 0);
  assert.equal(
    colsByKey.get(`1/${grandKey}`)?.deleted,
    true,
    "the trashed collection remains recoverable",
  );
  assert.equal(paper1.deleted, false);
}

// 8. item_create (create + reparent + import_file)
{
  const created = await callTool("item_create", {
    action: "create",
    itemType: "conferencePaper",
    fields: { title: "New Paper" },
    collectionKeys: ["COLROOT1"],
    attachmentKeys: ["STDATT01"],
  });
  assert.equal(created.isError, false);
  assert.deepEqual(created.payload.data.reparentedAttachments, ["STDATT01"]);
  assert.equal(standaloneAtt.parentKey, created.payload.data.itemKey);

  const imported = await callTool("item_create", {
    action: "import_file",
    filePath: "D:/papers/sample.pdf",
    parentKey: "PAPER001",
    title: "Sample PDF",
  });
  assert.equal(imported.isError, false);
  assert.equal(lastImportCall.linkMode, "imported_file");
  assert.equal(lastImportCall.parentItemID, paper1.id);

  const missingFile = await callTool("item_create", {
    action: "import_file",
    filePath: "D:/papers/missing.txt",
  });
  assert.equal(missingFile.isError, true);
  assert.equal(missingFile.payload.error.code, "NOT_FOUND");
}

// 9. item_import_identifier (duplicate skip, dryRun preview, real import into collection)
{
  const res = await callTool("item_import_identifier", {
    identifiers: ["10.1000/existing", "10.1000/new-paper", "bad-id"],
    collectionKey: "COLROOT1",
    duplicates: "skip",
  });
  assert.equal(res.isError, false);
  const rows = res.payload.data.results;
  assert.equal(rows[0].status, "duplicate");
  assert.equal(rows[0].existingItemKey, "PAPER001");
  assert.equal(rows[1].status, "imported");
  assert.equal(rows[2].status, "failed");

  const dry = await callTool("item_import_identifier", {
    identifiers: ["10.1000/dry-run"],
    dryRun: true,
  });
  assert.equal(dry.payload.data.results[0].status, "preview");

  // Intra-batch duplicate identifiers: second equivalent DOI in the same call is skipped as duplicate
  const sameBatchDup = await callTool("item_import_identifier", {
    identifiers: [
      "10.1000/intra-batch-1",
      "https://doi.org/10.1000/INTRA-BATCH-1",
    ],
    duplicates: "skip",
  });
  assert.equal(sameBatchDup.isError, false);
  assert.equal(sameBatchDup.payload.data.results[0].status, "imported");
  assert.equal(
    sameBatchDup.payload.data.results[1].status,
    "duplicate",
    "Equivalent identifier later in the same batch must be deduplicated immediately",
  );
}

// External agent supplies the PDF. Never grant move/trash access for this.
{
  const previous = perms;
  perms = {
    ...mcpProtocol.DEFAULT_MCP_PERMISSIONS,
    writeEnabled: true,
    imports: true,
  };
  const local = (args) => callTool("item_import_identifier", args);
  const metadata = {
    title: "External paper",
    doi: "10.1000/local",
    year: 2026,
    venue: "Test Journal",
    creators: [{ firstName: "Jane", lastName: "Doe" }],
  };
  const pdfPath = "D:\\Papers\\本地文献.pdf";
  const input = { metadata, pdfPath, collectionKey: colRoot.key };
  const count = itemsById.size;
  assert.equal((await local(input)).payload.error.code, "PERMISSION_DENIED");
  assert.equal(headerReads, 0);
  perms.localPdf = true;
  for (const path of [
    "https://example.org/x.pdf",
    "relative.pdf",
    "\\\\remote\\folder\\file.pdf",
    "/tmp/file.txt",
    "/tmp/error.pdf",
  ]) {
    assert.equal(
      (await local({ ...input, pdfPath: path })).payload.error.code,
      "INVALID_PARAMS",
    );
  }
  assert.equal(
    (await local({ ...input, pdfPath: "/tmp/missing.pdf" })).payload.error.code,
    "NOT_FOUND",
  );
  assert.equal(
    (await local({ ...input, dryRun: true })).payload.data.results[0].status,
    "preview",
  );
  assert.equal(
    (await local({ identifiers: ["10.1000/foo", "10.1000/bar"], pdfPath }))
      .payload.error.code,
    "INVALID_PARAMS",
  );
  assert.equal(
    (await local({ identifiers: ["10.1000/foo"], saveAttachments: true }))
      .payload.error.code,
    "INVALID_PARAMS",
  );
  assert.equal(itemsById.size, count);
  const [first, repeated] = await Promise.all([local(input), local(input)]);
  const added = first.payload.data.results[0];
  assert.equal(added.status, "imported");
  assert.equal(repeated.payload.data.results[0].status, "duplicate");
  const parent = itemsByKey.get(`1/${added.itemKey}`);
  assert.equal(parent.getField("DOI"), metadata.doi);
  assert.equal(parent.getField("date"), "2026");
  assert.equal(parent.getField("publicationTitle"), metadata.venue);
  assert.equal(parent.getCreators()[0].lastName, "Doe");
  assert.deepEqual(parent.getCollections(), [colRoot.id]);
  assert.equal(lastImportCall.parentItemID, parent.id);
  assert.equal(lastImportCall.filePath, pdfPath);
  assert.equal(lastImportCall.linkMode, "imported_file");
  assert.equal(lastImportCall.contentType, "application/pdf");
  assert.equal(
    (await local(input)).payload.data.results[0].pdfKey,
    added.pdfKey,
  );
  assert.equal(itemsById.size, count + 2);
  const filled = (await local({ parentKey: paper1.key, pdfPath })).payload.data
    .results[0];
  assert.equal(filled.status, "attached");
  assert.equal(filled.itemKey, paper1.key);
  const failed = (
    await local({
      metadata: { title: "Partial", DOI: "10.1000/partial" },
      pdfPath: "/tmp/fail.pdf",
    })
  ).payload.data.results[0];
  assert.equal(failed.status, "partial");
  const retry = (await local({ identifiers: ["10.1000/partial"], pdfPath }))
    .payload.data.results[0];
  assert.equal(retry.itemKey, failed.itemKey);
  assert.equal(retry.status, "attached");
  assert.equal(
    (await local({ identifiers: ["10.1000/from-doi"], pdfPath })).payload.data
      .results[0].status,
    "imported",
  );
  // Check the production translator adapter too, not just the injected stub.
  const translateCalls = [];
  mockZotero.Utilities = { extractIdentifiers: (doi) => [{ DOI: doi }] };
  mockZotero.Translate = {
    Search: class {
      setIdentifier() {}
      getTranslators() {
        return [{}];
      }
      setTranslator() {}
      setHandler() {}
      async translate({ libraryID, saveAttachments }) {
        translateCalls.push([libraryID, saveAttachments]);
        return [];
      }
    },
  };
  const resolver = toolsWriteMod
    .createWriteTools()
    .find((t) => t.name === "item_import_identifier");
  for (const dryRun of [true, false]) {
    await resolver.handler(
      { identifiers: ["10.1000/new-metadata"], dryRun },
      { permissions: perms },
    );
  }
  assert.deepEqual(translateCalls, [
    [false, false],
    [1, false],
  ]);
  perms = previous;
}

// 10. item_trash (safe trash-only, permanent rejected)
{
  const permDenied = await callTool("item_trash", {
    itemKeys: ["PAPER001"],
    permanent: true,
  });
  assert.equal(permDenied.isError, true);
  assert.equal(permDenied.payload.error.code, "PERMISSION_DENIED");
  assert.equal(paper1.deleted, false);

  const trashed = await callTool("item_trash", {
    itemKeys: ["PAPER001", "MISSING1"],
  });
  assert.equal(trashed.isError, false);
  assert.deepEqual(trashed.payload.data.trashedKeys, ["PAPER001"]);
  assert.deepEqual(trashed.payload.data.missingKeys, ["MISSING1"]);
  assert.equal(paper1.deleted, true);
  assert.ok(trashedLog.includes("PAPER001"));
}

console.log(
  "MCP write tools: all 10 Phase 2 tools, XSS-safe note HTML, permission matrix, read-only guard, circular collection guard, and trash-only boundary verified",
);
