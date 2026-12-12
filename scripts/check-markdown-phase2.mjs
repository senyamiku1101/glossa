/* global URL, setTimeout, clearTimeout, TextDecoder, console */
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
    require: (n) => imports[n] || {},
    setTimeout,
    clearTimeout,
    URL,
    TextDecoder,
    console,
    ...globals,
  });
  return module.exports;
}
const types = await load("src/modules/markdownPrep/types.ts");
const meta = await load("src/modules/markdownPrep/meta.ts", {
  "./types": types,
});
const store = await load("src/modules/markdownPrep/store.ts", {
  "./types": types,
  "./meta": meta,
  "./journal": { isSafeRelativePath: (p) => !p.includes("..") },
});
for (const name of [
  "paper.pdf",
  "CON.pdf",
  'a<>:"|?*.pdf',
  "x".repeat(100) + ".pdf",
  "...pdf",
  "",
  "中 文.pdf",
]) {
  const safe = store.safeMarkdownFilename(name);
  assert(safe.length <= 64);
  assert(safe.endsWith(".md"));
  assert(!/[<>:"/\\|?*]/.test(safe));
  assert(!/^(con|prn|aux|nul)\./i.test(safe));
}
assert.equal(store.safeMarkdownFilename(""), "glossa-body.md");
const resources = [
  { relativePath: "images/foo.PNG", bytes: new Uint8Array([1, 2, 3]) },
];
const token = store.hostedAssetToken({ bodySha1: "test" }, resources);
assert.match(token, /^[0-9a-f]{16}$/);
const files = store.planBundleAssetFiles(token, resources);
const filename = files.get("images/foo.PNG");
assert.match(filename, /^glossa-asset-[0-9a-f]{16}-0\.png$/);
assert.equal(
  store.applyBundleAssetLinks("![](images/foo.PNG)", files),
  "![](" + filename + ")",
);
const queue = await load("src/modules/markdownPrep/queue.ts", {
  "./settings": { endpointHost: (v) => new URL(v).host },
});
for (const provider of ["paddleocr-cloud", "mineru-cloud"]) {
  const settings = {
    provider,
    cloud: { endpoint: "https://paddle.test/api", model: "paddle-model" },
    mineru: {
      endpoint: "https://mineru.test",
      modelVersion: "vlm",
      selfHosted: false,
    },
  };
  const remote = {
    provider: provider === "mineru-cloud" ? "mineru" : "paddleocr",
    host: provider === "mineru-cloud" ? "mineru.test" : "paddle.test",
    modelVersion: provider === "mineru-cloud" ? "vlm" : "paddle-model",
    jobId: "job-123",
  };
  const row = { status: "queued", detail: "resume-polling", remote };
  assert.equal(queue.resumeJobFor(row, settings), "job-123");
  for (const changed of [
    { provider: "other" },
    { host: "other.test" },
    { modelVersion: "other" },
    { modelVersion: undefined },
  ])
    assert.equal(
      queue.resumeJobFor(
        { ...row, remote: { ...remote, ...changed } },
        settings,
      ),
      undefined,
    );
  assert.equal(
    queue.resumeJobFor({ ...row, status: "done" }, settings),
    undefined,
  );
  assert.equal(
    queue.resumeJobFor({ ...row, detail: undefined }, settings),
    undefined,
  );
}
// Idle recovery must not create a 600 ms timer loop. Cancellation while
// resolving the attachment must not let the job start once it resolves.
{
  const timers = new Map();
  let id = 0;
  let lookups = 0;
  const pdf = { id: 1, key: "PDF", libraryID: 1, isPDFAttachment: () => true };
  const offline = await load(
    "src/modules/markdownPrep/queue.ts",
    {
      "../../../package.json": { config: { addonRef: "test" } },
      "./settings": { readSettings: () => ({ enabled: true }) },
      "./journal": {
        stateKey: (lib, key) => `${lib}/${key}`,
        loadJournal: async () => ({ states: [] }),
        recoverStates: () => ({ states: [], resume: [] }),
        saveJournal: async () => {},
      },
      "./store": {
        isLibraryWritable: () => {
          lookups++;
          return false;
        },
      },
    },
    {
      Zotero: {
        Notifier: { registerObserver() {} },
        Items: { getByLibraryAndKey: () => pdf },
      },
      ztoolkit: {
        log() {},
        getGlobal: (name) =>
          name === "setTimeout"
            ? (fn, delay) => {
                timers.set(++id, { fn, delay });
                return id;
              }
            : (key) => timers.delete(key),
      },
    },
  );
  const tick = () => {
    for (const [key, { fn }] of [...timers]) {
      timers.delete(key);
      fn();
    }
  };
  await offline.initMarkdownQueue();
  tick();
  assert.equal(timers.size, 0, "a settled queue does not keep waking up");
  const enqueued = offline.enqueueItems([pdf], { force: true });
  assert.equal(offline.cancel("1/PDF"), true);
  await enqueued;
  await Promise.resolve();
  tick();
  assert.equal(offline.getStates()[0].status, "cancelled");
  assert.equal(lookups, 0);
  assert.equal(offline.cancel("1/PDF"), false);
  offline.disposeMarkdownQueue();
}

// Round-trip a submitted cloud job through the real journal recovery logic.
// Neither an unverified source nor changed settings may cause a fresh upload.
{
  const journal = await load("src/modules/markdownPrep/journal.ts", {
    "./types": types,
  });
  const settings = {
    enabled: true,
    provider: "paddleocr-cloud",
    cloud: { endpoint: "https://ocr.test/jobs", model: "model" },
  };
  const pdf = {
    id: 2,
    key: "DOC",
    libraryID: 1,
    isPDFAttachment: () => true,
    getFilePathAsync: async () => "paper.pdf",
  };
  const remote = {
    provider: "paddleocr",
    host: "ocr.test",
    modelVersion: "model",
    jobId: "accepted",
    uploadedAt: 100,
  };
  const source = { md5: "original", size: 10 };
  const calls = [];
  const makeQueue = async (states, fingerprint = source, version = "cfg") => {
    const q = await load(
      "src/modules/markdownPrep/queue.ts",
      {
        "../../../package.json": { config: { addonRef: "test" } },
        "./types": types,
        "./settings": {
          readSettings: () => settings,
          configVersion: () => version,
          endpointHost: (s) => new URL(s).host,
        },
        "./journal": {
          ...journal,
          loadJournal: async () => ({ states }),
          saveJournal: async () => {},
          loadCacheIndex: async () => undefined,
        },
        "./store": { isLibraryWritable: () => true },
        "./meta": { sourceFingerprintFromItem: async () => fingerprint },
        "./engines": {
          resolveCloudGate: async () => ({
            ok: true,
            apiKey: "test",
            source: {
              parse: async (_input, opts) => {
                calls.push(opts.resumeJobId);
                if (!opts.resumeJobId) opts.onSubmitted(remote);
                submitted = q.getStates()[0];
                return {
                  ok: false,
                  status: "failed",
                  reason: "internal-error",
                };
              },
            },
          }),
        },
      },
      {
        Zotero: {
          Notifier: { registerObserver() {} },
          Items: { getByLibraryAndKey: () => pdf },
          getMainWindow: () => undefined,
        },
        ztoolkit: { log() {}, getGlobal() {} },
      },
    );
    await q.initMarkdownQueue();
    return q;
  };
  let submitted;
  const first = await makeQueue([]);
  await first.enqueueItems([pdf], { force: true });
  await first.queueIdle();
  const original = submitted;
  assert.equal(original.submittedConfig, "cfg");
  assert.equal(original.submittedSource.md5, "original");
  first.disposeMarkdownQueue();
  const resumed = await makeQueue([original]);
  await resumed.queueIdle();
  assert.deepEqual(calls, [undefined, "accepted"]);
  resumed.disposeMarkdownQueue();
  for (const [row, fingerprint, version] of [
    [original, { ...source, md5: "changed" }],
    [original, source, "different-settings"],
    [{ ...original, submittedConfig: undefined }],
    [{ ...original, remote: { ...remote, host: "old.test" } }],
  ]) {
    const blocked = await makeQueue([row], fingerprint, version);
    await blocked.queueIdle();
    assert.equal(blocked.getStates()[0].status, "cancelled");
    assert.equal(
      calls.length,
      2,
      "no automatic upload or polling for an unverifiable job",
    );
    blocked.disposeMarkdownQueue();
  }
}

// Attachment keys may repeat across libraries. A deletion notification that
// has only a numeric hosted ID must not clear a different library's mapping.
{
  const states = [1, 2].map((libraryID) => ({
    libraryID,
    key: libraryID + "/PDF",
    attachmentKey: "PDF",
    hostedAttachmentKey: "BODY",
    status: "done",
  }));
  let observer;
  const trashed = [];
  const q = await load(
    "src/modules/markdownPrep/queue.ts",
    {
      "../../../package.json": { config: { addonRef: "test" } },
      "./journal": {
        stateKey: (lib, key) => lib + "/" + key,
        loadJournal: async () => ({ states }),
        recoverStates: () => ({ states, resume: [] }),
        saveJournal: async () => {},
      },
      "./store": {
        readHostedAttachment: async () => ({
          meta: { sourceKey: "PDF" },
          userModified: true,
        }),
      },
    },
    {
      Zotero: {
        Notifier: {
          registerObserver(o) {
            observer = o;
          },
        },
        getMainWindow: () => undefined,
        Items: {
          getByLibraryAndKey: (libraryID, key) => ({
            id: 10 * libraryID + (key === "BODY" ? 1 : 0),
            libraryID,
            key,
            isPDFAttachment: () => key === "PDF",
          }),
          trashTx: async (ids) => {
            trashed.push(...ids);
          },
        },
      },
      ztoolkit: { log() {}, getGlobal() {} },
    },
  );
  await q.initMarkdownQueue();
  observer.notify("delete", "item", [11], { 11: { key: "BODY" } });
  assert.equal(
    q.getStateForPDF({ libraryID: 1, key: "PDF" }).hostedAttachmentKey,
    undefined,
  );
  assert.equal(
    q.getStateForPDF({ libraryID: 2, key: "PDF" }).hostedAttachmentKey,
    "BODY",
  );
  observer.notify("delete", "item", [20]);
  await Promise.resolve();
  assert.equal(
    trashed.length,
    0,
    "source cleanup must preserve manually edited attachments",
  );
  q.disposeMarkdownQueue();
}

const context = await load("src/modules/context.ts");
const split = context.splitPreparedMarkdown(
  "<!-- glossa-body {} -->\n<!-- hidden\nsecret -->\n<!-- page 1 -->\nHello\n<!-- page 2 (printed iv) -->\nWorld",
);
assert(!split.body.includes("secret"));
assert(!split.body.includes("<!--"));
assert.equal(split.sections[0].label, "1");
assert.equal(split.sections[1].label, "iv");
const withPreface = context.splitPreparedMarkdown(
  "Title\n<!-- metadata -->\n<!-- page 1 -->\nMain text",
);
assert.deepEqual(
  Array.from(withPreface.sections, (s) => [s.label, s.text]),
  [
    ["", "Title"],
    ["1", "Main text"],
  ],
);
assert.equal(context.splitPreparedMarkdown("Plain").sections[0].text, "Plain");
assert.equal(
  context.rankByKeywords(
    ["引言与背景介绍", "本文提出一种边界层分离控制方法", "结论与展望"],
    "边界层分离是怎么控制的？",
    1,
  )[0],
  "本文提出一种边界层分离控制方法",
);
assert.equal(
  context.rankByKeywords(
    [
      "The main experiment uses wind tunnels.",
      "Unsteady CFD simulations resolve the tip vortex.",
    ],
    "CFD simulation",
    1,
  )[0],
  "Unsteady CFD simulations resolve the tip vortex.",
);
assert.equal(
  context.rankByKeywords(
    ["The main domain is large.", "An AI model predicts stall."],
    "AI",
    1,
  )[0],
  "An AI model predicts stall.",
);
console.log(
  "Phase 2 pure checks passed: safe filenames, flat asset links, both provider resumptions, clean page-labelled AI text.",
);
assert.equal(
  store.applyBundleAssetLinks('![](images/foo.PNG "caption")', files),
  "![](" + filename + ' "caption")',
);
{
  const memText = new Map();
  const memBytes = new Map();
  let assetReads = 0;
  const journal = await load("src/modules/markdownPrep/journal.ts", {
    "./types": types,
    "../../utils/paths": {
      bodyCacheDir: () => "D:\\Zotero\\glossa\\body\\cache",
      bodyQueueFile: () => "D:\\Zotero\\glossa\\body\\queue.json",
      paths: () => ({
        join: (base, ...parts) => {
          for (const part of parts) {
            if (/[\\/]/.test(part) || part === "..") {
              throw new Error(`Invalid PathUtils.join segment: ${part}`);
            }
          }
          return [base, ...parts].join("\\");
        },
        parent: (p) => {
          const idx = p.lastIndexOf("\\");
          return idx > 0 ? p.slice(0, idx) : undefined;
        },
      }),
      io: () => ({
        remove: async () => {},
        makeDirectory: async () => {},
        writeUTF8: async (p, v) => {
          memText.set(p, v);
        },
        write: async (p, v) => {
          memBytes.set(p, v);
        },
        readUTF8: async (p) => {
          if (!memText.has(p)) throw new Error("ENOENT");
          return memText.get(p);
        },
        read: async (p) => {
          assetReads++;
          if (!memBytes.has(p)) throw new Error("ENOENT");
          return memBytes.get(p);
        },
      }),
    },
  });
  await journal.writeCacheEntry(
    {
      meta: {
        v: 1,
        sourceKey: "K",
        md5: "abc",
        size: 10,
        mtime: 1,
        pageCount: 1,
        parser: "paddleocr-cloud",
        converterVersion: "2",
        configVersion: "cfg",
        status: "done",
        quality: "high",
        generatedAt: "2026-11-18T00:00:00Z",
        assetMode: "relative",
        bodySha1: "sha",
      },
      markdown: "# Title\n\n![](images/foo.png)",
      blocks: [],
      resources: [
        {
          relativePath: "images/foo.png",
          mime: "image/png",
          bytes: new Uint8Array([7, 8, 9]),
        },
      ],
    },
    "entry-1",
  );
  const bodyOnly = await journal.loadCacheEntry("entry-1", "body");
  const layoutOnly = await journal.loadCacheEntry("entry-1", "layout");
  assert.equal(bodyOnly.markdown, layoutOnly.markdown);
  assert.equal(bodyOnly.resources.length, 0);
  assert.equal(layoutOnly.resources.length, 0);
  assert.equal(assetReads, 0);
  const loaded = await journal.loadCacheEntry("entry-1");
  assert.equal(assetReads, 1);
  assert(loaded);
  assert.equal(loaded.resources.length, 1);
  assert.equal(loaded.resources[0].relativePath, "images/foo.png");
}
