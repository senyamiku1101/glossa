/* global URL, TextDecoder, TextEncoder, console */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

async function load(path, imports = {}, globals = {}) {
  const source = await readFile(new URL("../" + path, import.meta.url), "utf8");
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
    require: (name) => imports[name] || {},
    URL,
    TextDecoder,
    TextEncoder,
    console,
    ...globals,
  });
  return module.exports;
}

const clone = (value) => JSON.parse(JSON.stringify(value));

const types = await load("src/modules/markdownPrep/types.ts");
const meta = await load("src/modules/markdownPrep/meta.ts", {
  "./types": types,
});
const assets = await load("src/modules/markdownPrep/assets.ts", {
  "./types": types,
});

// ---- 1. Pure remapping & codec checks ----
{
  const store = await load("src/modules/markdownPrep/store.ts", {
    "./types": types,
    "./meta": meta,
    "./assets": assets,
    "./journal": { isSafeRelativePath: (p) => !p.includes("..") },
  });

  const md = [
    "<!-- page 1 -->",
    "# Introduction",
    "",
    "![Fig 1](images/fig1.png)",
    "",
    "After figure one.",
    "",
    "<!-- page 2 -->",
    "![Fig 2a](images/p2_a.jpg)",
    "",
    '![Fig 2b](images/p2_b.jpg "caption")',
    "",
    "Tail paragraph.",
  ].join("\n");

  const idxHeading = md.indexOf("# Introduction");
  const idxFig1 = md.indexOf("![Fig 1](images/fig1.png)");
  const idxAfter = md.indexOf("After figure one.");
  const idxFig2a = md.indexOf("![Fig 2a](images/p2_a.jpg)");
  const idxFig2b = md.indexOf('![Fig 2b](images/p2_b.jpg "caption")');
  const idxTail = md.indexOf("Tail paragraph.");

  const blocks = [
    {
      type: "heading",
      pageIndex: 0,
      text: "# Introduction",
      mdStart: idxHeading,
      mdEnd: idxHeading + "# Introduction".length,
    },
    {
      type: "image",
      pageIndex: 0,
      text: "![Fig 1](images/fig1.png)",
      assetPath: "images/fig1.png",
      caption: "Figure 1: Rotor blade",
      pageRects: [[0, 0.1, 0.2, 0.8, 0.5]],
      pageRectsSpace: "page-fraction",
      mdStart: idxFig1,
      mdEnd: idxFig1 + "![Fig 1](images/fig1.png)".length,
    },
    {
      type: "paragraph",
      pageIndex: 0,
      text: "After figure one.",
      mdStart: idxAfter,
      mdEnd: idxAfter + "After figure one.".length,
    },
    // PaddleOCR multi-figure page where assetPath was omitted on both blocks.
    {
      type: "image",
      pageIndex: 1,
      pageRects: [[1, 0.05, 0.1, 0.45, 0.4]],
      pageRectsSpace: "page-fraction",
      mdStart: idxFig2a,
      mdEnd: idxFig2a + "![Fig 2a](images/p2_a.jpg)".length,
    },
    {
      type: "image",
      pageIndex: 1,
      pageRects: [[1, 0.55, 0.1, 0.95, 0.4]],
      pageRectsSpace: "page-fraction",
      mdStart: idxFig2b,
      mdEnd: idxFig2b + '![Fig 2b](images/p2_b.jpg "caption")'.length,
    },
    {
      type: "paragraph",
      pageIndex: 1,
      text: "Tail paragraph.",
      mdStart: idxTail,
      mdEnd: idxTail + "Tail paragraph.".length,
    },
  ];

  const resources = [
    { relativePath: "images/fig1.png", bytes: new Uint8Array([1, 2, 3]) },
    { relativePath: "images/p2_a.jpg", bytes: new Uint8Array([4, 5, 6]) },
    { relativePath: "images/p2_b.jpg", bytes: new Uint8Array([7, 8, 9]) },
  ];
  const token = store.hostedAssetToken({ bodySha1: "pre-sha" }, resources);
  const files = store.planBundleAssetFiles(token, resources);
  const remapped = store.remapBlocksForHostedBundle(blocks, md, files);

  assert.equal(remapped.blocks.length, blocks.length);
  // Exact character-for-character alignment after flat link expansion.
  assert.equal(
    remapped.markdown.slice(
      remapped.blocks[0].mdStart,
      remapped.blocks[0].mdEnd,
    ),
    "# Introduction",
  );
  assert.equal(
    remapped.markdown.slice(
      remapped.blocks[1].mdStart,
      remapped.blocks[1].mdEnd,
    ),
    `![Fig 1](${files.get("images/fig1.png")})`,
  );
  assert.equal(remapped.blocks[1].assetPath, files.get("images/fig1.png"));
  assert.equal(
    remapped.blocks[1].text,
    `![Fig 1](${files.get("images/fig1.png")})`,
  );
  assert.equal(
    remapped.markdown.slice(
      remapped.blocks[2].mdStart,
      remapped.blocks[2].mdEnd,
    ),
    "After figure one.",
  );
  // Multi-figure page fallback paired both missing assetPaths in order.
  assert.equal(remapped.blocks[3].assetPath, files.get("images/p2_a.jpg"));
  assert.equal(remapped.blocks[4].assetPath, files.get("images/p2_b.jpg"));
  assert.equal(
    remapped.markdown.slice(
      remapped.blocks[5].mdStart,
      remapped.blocks[5].mdEnd,
    ),
    "Tail paragraph.",
  );

  // Codec round-trip & validation guards.
  const serialized = store.serializeHostedBlocks({
    v: store.HOSTED_BLOCKS_VERSION,
    sourceKey: "PDFKEY01",
    bodySha1: "abc123",
    blocks: remapped.blocks,
  });
  const parsed = store.parseHostedBlocks(serialized, "PDFKEY01", "abc123");
  assert(parsed);
  assert.equal(parsed.blocks.length, blocks.length);
  assert.equal(
    store.parseHostedBlocks(serialized, "OTHERKEY", "abc123"),
    undefined,
  );
  assert.equal(
    store.parseHostedBlocks(serialized, "PDFKEY01", "stale-sha"),
    undefined,
  );
  assert.equal(store.parseHostedBlocks("{not-json", "PDFKEY01"), undefined);
  assert.equal(
    store.parseHostedBlocks(
      JSON.stringify({
        v: 99,
        sourceKey: "PDFKEY01",
        bodySha1: "a",
        blocks: [],
      }),
      "PDFKEY01",
    ),
    undefined,
  );
}

// ---- Helper: in-memory virtual FS + Zotero runtime mock ----
function createVirtualDevice({ sep, dataDir, md5ByPath = new Map() }) {
  const files = new Map(); // path -> { bytes: Uint8Array, mtime: number }
  const dirs = new Set();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8");

  const norm = (p) => p.replace(/[\\/]+/g, sep);
  const parent = (p) => {
    const clean = norm(p);
    const idx = clean.lastIndexOf(sep);
    return idx > 0 ? clean.slice(0, idx) : undefined;
  };
  const filename = (p) => {
    const clean = norm(p);
    const idx = clean.lastIndexOf(sep);
    return idx >= 0 ? clean.slice(idx + 1) : clean;
  };
  const join = (base, ...parts) => {
    for (const part of parts) {
      if (/[\\/]/.test(part) || part === "..") {
        throw new Error(`Invalid PathUtils.join segment: ${part}`);
      }
    }
    return norm([base, ...parts].join(sep));
  };

  let clock = 1700000000000;
  const writeBytes = (p, bytes, mtime) => {
    const k = norm(p);
    const dir = parent(k);
    if (dir) dirs.add(dir);
    files.set(k, {
      bytes: new Uint8Array(bytes),
      mtime: mtime ?? ++clock,
    });
  };
  const writeText = (p, text, mtime) =>
    writeBytes(p, encoder.encode(text), mtime);
  const readBytes = (p) => {
    const entry = files.get(norm(p));
    return entry ? new Uint8Array(entry.bytes) : undefined;
  };
  const readText = (p) => {
    const entry = files.get(norm(p));
    return entry ? decoder.decode(entry.bytes) : undefined;
  };

  const ioUtils = {
    exists: async (p) => files.has(norm(p)) || dirs.has(norm(p)),
    makeDirectory: async (p) => {
      dirs.add(norm(p));
    },
    stat: async (p) => {
      const k = norm(p);
      const entry = files.get(k);
      if (entry) {
        return {
          type: "regular",
          size: entry.bytes.byteLength,
          lastModified: entry.mtime,
        };
      }
      if (dirs.has(k)) {
        return { type: "directory", size: 0, lastModified: clock };
      }
      throw new Error(`ENOENT: ${k}`);
    },
    read: async (p, opts = {}) => {
      const entry = files.get(norm(p));
      if (!entry) throw new Error(`ENOENT: ${p}`);
      if (opts.maxBytes && entry.bytes.byteLength > opts.maxBytes) {
        return entry.bytes.slice(0, opts.maxBytes);
      }
      return new Uint8Array(entry.bytes);
    },
    readUTF8: async (p) => {
      const entry = files.get(norm(p));
      if (!entry) throw new Error(`ENOENT: ${p}`);
      return decoder.decode(entry.bytes);
    },
    write: async (p, bytes) => {
      writeBytes(p, bytes);
    },
    writeUTF8: async (p, text) => {
      writeText(p, text);
    },
    remove: async (p, opts = {}) => {
      const k = norm(p);
      if (opts.recursive) {
        for (const key of [...files.keys()]) {
          if (key === k || key.startsWith(k + sep)) files.delete(key);
        }
        for (const d of [...dirs]) {
          if (d === k || d.startsWith(k + sep)) dirs.delete(d);
        }
        return;
      }
      if (!files.delete(k) && !dirs.delete(k) && !opts.ignoreAbsent) {
        throw new Error(`ENOENT: ${k}`);
      }
    },
    getChildren: async (dir) => {
      const prefix = norm(dir) + sep;
      const out = [];
      for (const k of files.keys()) {
        if (k.startsWith(prefix) && !k.slice(prefix.length).includes(sep)) {
          out.push(k);
        }
      }
      return out;
    },
  };

  const pathApi = { join, parent, filename };
  const pathsModule = {
    bodyCacheDir: () => join(dataDir, "glossa", "body", "cache"),
    bodyQueueFile: () => join(dataDir, "glossa", "body", "queue.json"),
    bodyStagingDir: () => join(dataDir, "glossa", "body", "staging"),
    paths: () => pathApi,
    io: () => ioUtils,
  };

  const itemsById = new Map();
  const itemsByLibKey = new Map();
  const libraries = new Map();
  let nextItemId = 100;

  const registerLibrary = (lib) => libraries.set(lib.libraryID, lib);
  const registerItem = (item) => {
    itemsById.set(item.id, item);
    itemsByLibKey.set(`${item.libraryID}:${item.key}`, item);
    return item;
  };

  const makeAttachment = ({
    key,
    libraryID = 1,
    parentItem,
    title,
    contentType,
    filename: fname,
    filePath,
    hash = "",
    relatedItems = [],
  }) => {
    const id = nextItemId++;
    const fields = { title: title || fname };
    const item = {
      id,
      key,
      libraryID,
      parentItemID: parentItem ? parentItem.id : undefined,
      parentItem,
      attachmentFilename: fname,
      attachmentContentType: contentType,
      attachmentHash: hash,
      attachmentSyncState: "in_sync",
      relatedItems: [...relatedItems],
      saveCount: 0,
      isPDFAttachment: () => contentType === "application/pdf",
      isStoredFileAttachment: () => true,
      getField: (name) => fields[name] || "",
      setField: (name, value) => {
        fields[name] = value;
      },
      getCollections: () => [],
      getFilePathAsync: async () => filePath,
      renameAttachmentFile: async (newName) => {
        const oldPath = filePath;
        const newPath = join(parent(oldPath), newName);
        const existing = files.get(norm(oldPath));
        if (existing) {
          files.delete(norm(oldPath));
          files.set(norm(newPath), existing);
        }
        filePath = newPath;
        item.attachmentFilename = newName;
        return true;
      },
      addRelatedItem: (other) => {
        if (!item.relatedItems.includes(other.key)) {
          item.relatedItems.push(other.key);
        }
      },
      saveTx: async () => {
        item.saveCount += 1;
      },
      eraseTx: async () => {
        itemsById.delete(id);
        itemsByLibKey.delete(`${libraryID}:${key}`);
      },
    };
    if (parentItem) parentItem._attachments.push(id);
    return registerItem(item);
  };

  const makeParent = ({ key, libraryID = 1 }) => {
    const id = nextItemId++;
    const parentItem = {
      id,
      key,
      libraryID,
      _attachments: [],
      getAttachments: () => [...parentItem._attachments],
    };
    return registerItem(parentItem);
  };

  const Zotero = {
    DataDirectory: { dir: dataDir },
    Libraries: {
      userLibraryID: 1,
      get: (id) => libraries.get(id),
      getAll: () => [...libraries.values()],
    },
    Items: {
      get: (id) => itemsById.get(id),
      trashTx: async (ids) => {
        for (const id of ids) itemsById.get(id).deleted = true;
      },
      getAsync: async (ids) => ids.map((id) => itemsById.get(id)),
      getByLibraryAndKey: (libId, key) => itemsByLibKey.get(`${libId}:${key}`),
      getByLibraryAndKeyAsync: async (libId, key) =>
        itemsByLibKey.get(`${libId}:${key}`),
    },
    Attachments: {
      importFromFile: async ({
        file,
        libraryID,
        parentItemID,
        title,
        contentType,
      }) => {
        const hostedKey = "HOSTED" + String(nextItemId);
        const fname = filename(file);
        const destDir = join(dataDir, "storage", hostedKey);
        const destPath = join(destDir, fname);
        const bytes = readBytes(file);
        assert(bytes, "staged body must exist");
        writeBytes(destPath, bytes);
        const parentItem = parentItemID
          ? itemsById.get(parentItemID)
          : undefined;
        return makeAttachment({
          key: hostedKey,
          libraryID,
          parentItem,
          title,
          contentType,
          filename: fname,
          filePath: destPath,
        });
      },
    },
    Utilities: {
      Internal: {
        md5Async: async (p) => md5ByPath.get(norm(p)) || "",
      },
    },
  };

  const ztoolkit = {
    getGlobal: (name) => (name === "IOUtils" ? ioUtils : undefined),
    log: () => {},
  };

  async function loadStore() {
    const journal = await load(
      "src/modules/markdownPrep/journal.ts",
      {
        "./types": types,
        "../../utils/paths": pathsModule,
      },
      { Zotero, ztoolkit },
    );
    const store = await load(
      "src/modules/markdownPrep/store.ts",
      {
        "../../../package.json": {
          config: { prefsPrefix: "extensions.glossa" },
        },
        "./types": types,
        "./meta": meta,
        "./assets": assets,
        "./journal": journal,
        "../../utils/paths": pathsModule,
      },
      { Zotero, ztoolkit },
    );
    return { journal, store };
  }

  return {
    files,
    join,
    parent,
    filename,
    writeBytes,
    writeText,
    readBytes,
    readText,
    items: Zotero.Items,
    registerLibrary,
    makeParent,
    makeAttachment,
    loadStore,
  };
}

// ---- 2. End-to-end Windows -> Linux cross-device sync (empty cache + mtime drift) ----
{
  const win = createVirtualDevice({ sep: "\\", dataDir: "D:\\ZoteroData" });
  win.registerLibrary({ libraryID: 1, editable: true, filesEditable: true });
  const parentWin = win.makeParent({ key: "PARENT01", libraryID: 1 });
  const pdfWinPath = win.join(
    "D:\\ZoteroData",
    "storage",
    "PDFWIN01",
    "paper.pdf",
  );
  const pdfBytes = new Uint8Array([
    0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
  ]);
  const pdfMd5 = "0123456789abcdef0123456789abcdef";
  win.writeBytes(pdfWinPath, pdfBytes, 1700000100123);
  const pdfWin = win.makeAttachment({
    key: "PDFWIN01",
    libraryID: 1,
    parentItem: parentWin,
    title: "paper.pdf",
    contentType: "application/pdf",
    filename: "paper.pdf",
    filePath: pdfWinPath,
    hash: pdfMd5,
  });

  const { store: winStore } = await win.loadStore();
  const rawMd = [
    "<!-- page 1 -->",
    "# Aerodynamics",
    "",
    "![Figure 1](images/fig1.png)",
    "",
    "Pressure coefficient rises near stall.",
  ].join("\n");
  const figBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
  const idxFig = rawMd.indexOf("![Figure 1](images/fig1.png)");
  const idxPara = rawMd.indexOf("Pressure coefficient rises near stall.");

  const parsedBody = {
    markdown: rawMd,
    assets: [
      {
        kind: "figure",
        pageIndex: 0,
        filename: "images/fig1.png",
        mime: "image/png",
        bytes: figBytes,
      },
    ],
    blocks: [
      {
        type: "image",
        pageIndex: 0,
        assetPath: "images/fig1.png",
        caption: "Figure 1: Pressure profile",
        pageRects: [[0, 0.1, 0.2, 0.9, 0.6]],
        pageRectsSpace: "page-fraction",
        mdStart: idxFig,
        mdEnd: idxFig + "![Figure 1](images/fig1.png)".length,
      },
      {
        type: "paragraph",
        pageIndex: 0,
        text: "Pressure coefficient rises near stall.",
        pageRects: [[0, 0.1, 0.65, 0.9, 0.72]],
        pageRectsSpace: "page-fraction",
        mdStart: idxPara,
        mdEnd: idxPara + "Pressure coefficient rises near stall.".length,
      },
    ],
    source: {
      attachmentKey: "PDFWIN01",
      parentKey: "PARENT01",
      libraryID: 1,
      filename: "paper.pdf",
      md5: pdfMd5,
      size: pdfBytes.byteLength,
      mtime: 1700000100123,
      pageCount: 1,
    },
    parserId: "paddleocr-cloud",
    converterVersion: "2",
    quality: {
      level: "high",
      textLayer: "ocr",
      structure: "full",
      tables: "preserved",
      equations: "latex",
      images: "embedded",
      caveats: [],
    },
    warnings: [],
    generatedAt: "2026-12-03T10:00:00Z",
  };

  const writeRes = await winStore.writeHostedBody(pdfWin, parsedBody, {
    status: "done",
    configVersion: "cfg-v1",
  });
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.assetCount, 1);
  assert.equal(writeRes.attachment.attachmentSyncState, "to_upload");
  assert(writeRes.attachment.saveCount >= 1);

  const hostedWinRoot = win.parent(writeRes.bodyPath);
  const syncedBlocksPath = win.join(
    hostedWinRoot,
    winStore.HOSTED_BLOCKS_FILENAME,
  );
  const syncedBlocksRaw = win.readText(syncedBlocksPath);
  assert(syncedBlocksRaw, "glossa-blocks.json must be written beside body.md");
  const writtenHeaderMeta = meta.parseBodyMeta(win.readText(writeRes.bodyPath));
  assert.equal(writtenHeaderMeta.blocksFile, winStore.HOSTED_BLOCKS_FILENAME);

  // Now simulate Zotero/WebDAV ZIP sync onto a brand-new Linux device with:
  // - EMPTY glossa/body/cache/
  // - Shifted PDF mtime (ZIP/WebDAV/ext4 drift)
  const linuxPdfPath = "/home/user/Zotero/storage/PDFWIN01/paper.pdf";
  const linuxMd5Map = new Map([[linuxPdfPath, pdfMd5]]);
  const linux = createVirtualDevice({
    sep: "/",
    dataDir: "/home/user/Zotero",
    md5ByPath: linuxMd5Map,
  });
  linux.registerLibrary({ libraryID: 1, editable: true, filesEditable: true });
  const parentLinux = linux.makeParent({ key: "PARENT01", libraryID: 1 });
  // Different mtime (+987654 ms), identical size and md5.
  linux.writeBytes(linuxPdfPath, pdfBytes, 1700001087777);
  const pdfLinux = linux.makeAttachment({
    key: "PDFWIN01",
    libraryID: 1,
    parentItem: parentLinux,
    title: "paper.pdf",
    contentType: "application/pdf",
    filename: "paper.pdf",
    filePath: linuxPdfPath,
    hash: pdfMd5,
  });

  // Copy every flat file from Windows storage/<HOSTED_KEY>/ to Linux.
  const hostedKey = writeRes.hostedAttachmentKey;
  const linuxHostedRoot = linux.join("/home/user/Zotero", "storage", hostedKey);
  const winPrefix = hostedWinRoot + "\\";
  let copiedCount = 0;
  for (const [winPath, entry] of win.files.entries()) {
    if (!winPath.startsWith(winPrefix)) continue;
    const name = winPath.slice(winPrefix.length);
    if (name.includes("\\")) continue;
    linux.writeBytes(
      linux.join(linuxHostedRoot, name),
      entry.bytes,
      1700002000000,
    );
    copiedCount++;
  }
  assert.equal(
    copiedCount,
    3,
    "expected body.md + 1 asset + glossa-blocks.json",
  );

  const hostedLinux = linux.makeAttachment({
    key: hostedKey,
    libraryID: 1,
    parentItem: parentLinux,
    title: writeRes.attachment.getField("title"),
    contentType: winStore.HOSTED_CONTENT_TYPE,
    filename: writeRes.attachment.attachmentFilename,
    filePath: linux.join(
      linuxHostedRoot,
      writeRes.attachment.attachmentFilename,
    ),
  });

  const { store: linuxStore } = await linux.loadStore();
  const layout = await linuxStore.readPreparedLayout(pdfLinux);
  assert(
    layout,
    "Linux must load prepared layout even with empty cache & drifted PDF mtime",
  );
  assert.equal(layout.fresh, true);
  assert.equal(layout.cacheDir, undefined);
  assert.equal(layout.blocks.length, 2);

  const imgBlock = layout.blocks[0];
  assert.match(imgBlock.assetPath, /^glossa-asset-[0-9a-f]{16}-0\.png$/);
  assert.equal(
    layout.markdown.slice(imgBlock.mdStart, imgBlock.mdEnd),
    `![Figure 1](${imgBlock.assetPath})`,
  );
  const paraBlock = layout.blocks[1];
  assert.equal(
    layout.markdown.slice(paraBlock.mdStart, paraBlock.mdEnd),
    "Pressure coefficient rises near stall.",
  );

  const asset = await linuxStore.readPreparedAsset(layout, imgBlock.assetPath);
  assert(asset, "Linux must load figure image directly from synced hostedRoot");
  assert.equal(asset.mime, "image/png");
  assert.deepEqual(Array.from(asset.bytes), Array.from(figBytes));

  // Linked-PDF fallback: empty attachmentHash still validates via md5Async when mtime drifts.
  pdfLinux.attachmentHash = "";
  const linkedLayout = await linuxStore.readPreparedLayout(pdfLinux);
  assert(linkedLayout && linkedLayout.fresh);
  assert.equal(linkedLayout.blocks.length, 2);

  // A user's text edits invalidate the original text and offsets in the layout.
  const original = linux.readText(layout.bodyPath);
  linux.writeText(
    layout.bodyPath,
    original.replace("Pressure coefficient", "Edited value"),
  );
  const edited = await linuxStore.readPreparedLayout(pdfLinux);
  assert.equal(edited.userModified, true);
  assert.match(edited.markdown, /Edited value/);
  assert.equal(edited.blocks.length, 0);
  linux.writeText(layout.bodyPath, original);

  // Modified PDF (wrong md5) must be detected as stale!
  linuxMd5Map.set(linuxPdfPath, "ffffffffffffffffffffffffffffffff");
  // Bump mtime so the in-memory md5 fallback cache re-reads the updated file.
  linux.writeBytes(linuxPdfPath, pdfBytes, 1700009999999);
  const staleLayout = await linuxStore.readPreparedLayout(pdfLinux);
  assert.equal(staleLayout, undefined);

  // Restore valid hash, then corrupt glossa-blocks.json bodySha1 -> safely falls back to empty blocks (never misaligned).
  pdfLinux.attachmentHash = pdfMd5;
  const corrupted = clone(JSON.parse(syncedBlocksRaw));
  corrupted.bodySha1 = "0000000000000000000000000000000000000000";
  linux.writeText(
    linux.join(linuxHostedRoot, linuxStore.HOSTED_BLOCKS_FILENAME),
    JSON.stringify(corrupted),
  );
  const fallbackLayout = await linuxStore.readPreparedLayout(pdfLinux);
  assert(fallbackLayout && fallbackLayout.fresh);
  assert.equal(fallbackLayout.blocks.length, 0);

  const trash = linux.items.trashTx;
  linux.items.trashTx = async () => {
    throw new Error("delete failed");
  };
  await assert.rejects(linuxStore.deleteBodyForPDF(pdfLinux), /delete failed/);
  linux.items.trashTx = trash;
  assert.equal(await linuxStore.deleteBodyForPDF(pdfLinux), true);
  assert.equal(hostedLinux.deleted, true);
  assert.equal(linux.items.get(hostedLinux.id), hostedLinux);
  assert.equal(
    await linuxStore.findHostedAttachment(pdfLinux, hostedKey),
    undefined,
  );
  assert.equal(await linuxStore.deleteBodyForPDF(pdfLinux), false);
}

// ---- 3. Zero-cost startup backfill for pre-v0.3.1 papers ----
{
  const win = createVirtualDevice({ sep: "\\", dataDir: "D:\\ZoteroData" });
  win.registerLibrary({ libraryID: 1, editable: true, filesEditable: true });
  win.registerLibrary({ libraryID: 2, editable: false, filesEditable: false });

  // Writable paper converted before v0.3.1 (no glossa-blocks.json, no blocksFile in header).
  const parent1 = win.makeParent({ key: "PAR_OLD1", libraryID: 1 });
  const pdf1Path = win.join("D:\\ZoteroData", "storage", "PDF_OLD1", "old.pdf");
  const pdf1Bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const pdf1Md5 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  win.writeBytes(pdf1Path, pdf1Bytes, 1700000200000);
  const pdf1 = win.makeAttachment({
    key: "PDF_OLD1",
    libraryID: 1,
    parentItem: parent1,
    title: "old.pdf",
    contentType: "application/pdf",
    filename: "old.pdf",
    filePath: pdf1Path,
    hash: pdf1Md5,
  });

  // Read-only library paper must never be touched by backfill.
  const parentRO = win.makeParent({ key: "PAR_RO", libraryID: 2 });
  const pdfROPath = win.join("D:\\ZoteroData", "storage", "PDF_RO", "ro.pdf");
  win.writeBytes(pdfROPath, pdf1Bytes, 1700000200000);
  win.makeAttachment({
    key: "PDF_RO",
    libraryID: 2,
    parentItem: parentRO,
    title: "ro.pdf",
    contentType: "application/pdf",
    filename: "ro.pdf",
    filePath: pdfROPath,
    hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  });

  const { journal, store } = await win.loadStore();
  const preMd =
    "<!-- page 1 -->\n## Results\n\n![Chart](images/chart.jpg)\n\nDone.";
  const chartBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const preMeta = store.buildHostedMeta({
    source: {
      attachmentKey: "PDF_OLD1",
      parentKey: "PAR_OLD1",
      libraryID: 1,
      filename: "old.pdf",
      md5: pdf1Md5,
      size: pdf1Bytes.byteLength,
      mtime: 1700000200000,
      pageCount: 1,
    },
    parser: "paddleocr-cloud",
    converterVersion: "2",
    configVersion: "cfg-paddle",
    status: "done",
    quality: "high",
    pageCount: 1,
    generatedAt: "2026-11-20T00:00:00Z",
    assetMode: "relative",
    bodyMarkdown: preMd,
  });

  const resources = [
    { relativePath: "images/chart.jpg", mime: "image/jpeg", bytes: chartBytes },
  ];
  const token = store.hostedAssetToken(preMeta, resources);
  const files = store.planBundleAssetFiles(token, resources);
  const flatChart = files.get("images/chart.jpg");
  const hostedMd = store.applyBundleAssetLinks(preMd, files);
  const legacyHostedMeta = {
    ...preMeta,
    bodySha1: meta.bodySha1(hostedMd),
  };

  // Write the legacy pre-v0.3.1 hosted attachment (no blocksFile, no glossa-blocks.json).
  const hostedDir = win.join("D:\\ZoteroData", "storage", "HOST_OLD1");
  const hostedBodyPath = win.join(hostedDir, "old.md");
  const legacySerialized = meta.serializeBodyMeta(legacyHostedMeta) + hostedMd;
  win.writeText(hostedBodyPath, legacySerialized, 1700000200500);
  win.writeBytes(win.join(hostedDir, flatChart), chartBytes, 1700000200500);
  const hostedOld = win.makeAttachment({
    key: "HOST_OLD1",
    libraryID: 1,
    parentItem: parent1,
    title: store.hostedTitleFor("old.pdf"),
    contentType: store.HOSTED_CONTENT_TYPE,
    filename: "old.md",
    filePath: hostedBodyPath,
  });

  // Seed TWO cache entries for the same PDF:
  // (a) A newer-timestamped mismatched MinerU entry (wrong bodySha1 -> must be skipped!)
  const wrongMd = "<!-- page 1 -->\nDifferent MinerU output";
  const wrongMeta = {
    ...preMeta,
    parser: "mineru-cloud",
    configVersion: "cfg-mineru",
    bodySha1: meta.bodySha1(wrongMd),
  };
  const wrongEntry = await journal.writeCacheEntry(
    {
      meta: wrongMeta,
      markdown: wrongMd,
      blocks: [
        {
          type: "paragraph",
          pageIndex: 0,
          text: "Different MinerU output",
          mdStart: 18,
          mdEnd: 41,
        },
      ],
      resources: [],
    },
    "cache-mineru-mismatch",
  );
  // (b) The actual matching PaddleOCR cache entry.
  const idxChart = preMd.indexOf("![Chart](images/chart.jpg)");
  const idxDone = preMd.indexOf("Done.");
  const matchingEntry = await journal.writeCacheEntry(
    {
      meta: preMeta,
      markdown: preMd,
      blocks: [
        {
          type: "image",
          pageIndex: 0,
          assetPath: "images/chart.jpg",
          caption: "Figure 3: Loss curve",
          pageRects: [[0, 0.2, 0.2, 0.8, 0.7]],
          pageRectsSpace: "page-fraction",
          mdStart: idxChart,
          mdEnd: idxChart + "![Chart](images/chart.jpg)".length,
        },
        {
          type: "paragraph",
          pageIndex: 0,
          text: "Done.",
          mdStart: idxDone,
          mdEnd: idxDone + "Done.".length,
        },
      ],
      resources,
    },
    "cache-paddle-match",
  );
  // (c) A read-only library cache entry (must be skipped).
  const roEntry = await journal.writeCacheEntry(
    {
      meta: {
        ...preMeta,
        sourceKey: "PDF_RO",
        md5: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
      markdown: preMd,
      blocks: [{ type: "paragraph", pageIndex: 0, mdStart: 0, mdEnd: 5 }],
      resources: [],
    },
    "cache-ro",
  );

  let idx = journal.upsertCacheIndex(undefined, matchingEntry);
  await journal.saveCacheIndex(idx);
  const legacyLayout = await store.readPreparedLayout(pdf1);
  assert.equal(legacyLayout.markdown, hostedMd);
  assert.equal(legacyLayout.blocks[0].assetPath, flatChart);
  assert.equal(
    legacyLayout.markdown.slice(
      legacyLayout.blocks[1].mdStart,
      legacyLayout.blocks[1].mdEnd,
    ),
    "Done.",
  );
  idx = journal.upsertCacheIndex(idx, {
    ...wrongEntry,
    updatedAt: matchingEntry.updatedAt + 5000,
  });
  idx = journal.upsertCacheIndex(idx, roEntry);
  await journal.saveCacheIndex(idx);

  // A newer conversion of the same PDF must not replace the hosted version.
  const preBackfill = await store.readPreparedLayout(pdf1);
  assert.equal(preBackfill.markdown, hostedMd);
  assert.equal(preBackfill.blocks.length, 0);

  // Run backfill #1.
  const count1 = await store.backfillHostedBlocksFromCacheOnce();
  assert.equal(count1, 1);
  assert.equal(hostedOld.attachmentSyncState, "to_upload");
  assert.equal(hostedOld.saveCount, 1);

  // Primary file header gained blocksFile (changing MD5/mtime for Zotero/WebDAV sync),
  // while the body text after line 1 stayed byte-identical!
  const updatedBodyRaw = win.readText(hostedBodyPath);
  assert.notEqual(updatedBodyRaw, legacySerialized);
  const updatedMeta = meta.parseBodyMeta(updatedBodyRaw);
  assert.equal(updatedMeta.blocksFile, store.HOSTED_BLOCKS_FILENAME);
  assert.equal(store.stripBodyMeta(updatedBodyRaw), hostedMd);
  assert.equal(
    meta.bodySha1(store.stripBodyMeta(updatedBodyRaw)),
    updatedMeta.bodySha1,
  );

  // glossa-blocks.json was written with exact remapped flat assetPath & offsets!
  const backfilledRaw = win.readText(
    win.join(hostedDir, store.HOSTED_BLOCKS_FILENAME),
  );
  assert(backfilledRaw);
  const backfilled = store.parseHostedBlocks(
    backfilledRaw,
    pdf1.key,
    updatedMeta.bodySha1,
  );
  assert(backfilled);
  assert.equal(backfilled.blocks.length, 2);
  assert.equal(backfilled.blocks[0].assetPath, flatChart);
  assert.equal(
    hostedMd.slice(backfilled.blocks[0].mdStart, backfilled.blocks[0].mdEnd),
    `![Chart](${flatChart})`,
  );
  assert.equal(
    hostedMd.slice(backfilled.blocks[1].mdStart, backfilled.blocks[1].mdEnd),
    "Done.",
  );

  // Simulate Zotero restart #2: backfill must be completely idempotent (0 writes).
  const { store: storeAfterRestart } = await win.loadStore();
  hostedOld.attachmentSyncState = "in_sync";
  const count2 = await storeAfterRestart.backfillHostedBlocksFromCacheOnce();
  assert.equal(count2, 0);
  assert.equal(hostedOld.attachmentSyncState, "in_sync");
  assert.equal(hostedOld.saveCount, 1);
}

console.log(
  "Cross-device blocks sync checks passed: offset/asset remapping, empty-cache Linux read with mtime drift, stale-sha guard, and idempotent pre-v0.3.1 backfill.",
);
