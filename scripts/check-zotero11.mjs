/* global URL, console */
// Zotero 11 (Firefox 153 ESR + multi-window + multi-library-tab) regression suite.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const readText = (rel) => readFile(new URL(rel, root), "utf8");

async function loadTs(relPath, mocks = {}, globals = {}) {
  const source = await readText(relPath);
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const module = { exports: {} };
  const require = (spec) => {
    if (spec in mocks) return mocks[spec];
    throw new Error(`Unmocked import "${spec}" in ${relPath}`);
  };
  runInNewContext(outputText, {
    module,
    exports: module.exports,
    require,
    console,
    ...globals,
  });
  return module.exports;
}

class MockStyle {
  constructor() {
    this.map = new Map();
  }
  setProperty(name, value) {
    this.map.set(name, value);
    this[name] = value;
  }
  removeProperty(name) {
    this.map.delete(name);
    delete this[name];
  }
}

class MockElement {
  constructor(tag, id = "") {
    this.tagName = tag.toUpperCase();
    this.localName = tag.toLowerCase();
    this.id = id;
    this.className = "";
    this.children = [];
    this.dataset = {};
    this.attrs = new Map();
    this.listeners = new Map();
    this.style = new MockStyle();
    this.hidden = false;
    this.isConnected = true;
    this.parentElement = null;
    this.parentNode = null;
    this._rect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
    const classes = new Set();
    this.classList = {
      add: (...list) => {
        list.forEach((c) => classes.add(c));
        this.className = [...classes].join(" ");
      },
      remove: (...list) => {
        list.forEach((c) => classes.delete(c));
        this.className = [...classes].join(" ");
      },
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : Boolean(force);
        if (on) classes.add(c);
        else classes.delete(c);
        this.className = [...classes].join(" ");
        return on;
      },
      contains: (c) => classes.has(c),
    };
  }
  get previousElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1] : null;
  }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length
      ? this.parentElement.children[idx + 1]
      : null;
  }
  setRect(rect) {
    this._rect = {
      left: rect.left ?? 0,
      right: rect.right ?? (rect.left ?? 0) + (rect.width ?? 0),
      top: rect.top ?? 0,
      bottom: rect.bottom ?? (rect.top ?? 0) + (rect.height ?? 0),
      width: rect.width ?? 0,
      height: rect.height ?? 0,
    };
  }
  getBoundingClientRect() {
    return { ...this._rect };
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  hasAttribute(name) {
    return this.attrs.has(name);
  }
  toggleAttribute(name, force) {
    const on = force === undefined ? !this.attrs.has(name) : Boolean(force);
    if (on) this.attrs.set(name, "");
    else this.attrs.delete(name);
    return on;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentElement) node.remove();
      node.parentElement = this;
      node.parentNode = this;
      this.children.push(node);
    }
  }
  insertBefore(node, ref) {
    if (node.parentElement) node.remove();
    node.parentElement = this;
    node.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    return node;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) {
      child.parentElement = null;
      child.parentNode = null;
    }
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parentElement) {
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
      this.parentNode = null;
    }
    this.isConnected = false;
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  matchesSelector(selector) {
    for (const part of selector.split(",").map((s) => s.trim())) {
      if (!part) continue;
      if (part.startsWith("#") && this.id === part.slice(1)) return true;
      if (
        part.startsWith(".") &&
        this.className.split(/\s+/).includes(part.slice(1))
      ) {
        return true;
      }
      if (this.localName === part.toLowerCase()) return true;
    }
    return false;
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.matchesSelector(selector)) return child;
      const hit = child.querySelector(selector);
      if (hit) return hit;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    for (const child of this.children) {
      if (child.matchesSelector(selector)) out.push(child);
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matchesSelector(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  addEventListener(type, fn) {
    const set = this.listeners.get(type) || new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
  }
  focus() {}
}

function createMockDoc() {
  const rootEl = new MockElement("window");
  return {
    documentElement: rootEl,
    body: rootEl,
    activeElement: null,
    createElementNS: (_ns, tag) => new MockElement(tag),
    createXULElement: (tag) => new MockElement(tag),
    getElementById: (id) => rootEl.querySelector(`#${id}`),
    querySelector: (sel) => rootEl.querySelector(sel),
    querySelectorAll: (sel) => rootEl.querySelectorAll(sel),
    addEventListener: (type, fn) => rootEl.addEventListener(type, fn),
    removeEventListener: (type, fn) => rootEl.removeEventListener(type, fn),
  };
}

// ---------------------------------------------------------------------------
// Test 1: manifest.json targets Zotero 7.0 – 11.*
// ---------------------------------------------------------------------------
{
  const manifest = JSON.parse(await readText("addon/manifest.json"));
  assert.equal(manifest.applications.zotero.strict_min_version, "7.0");
  assert.equal(manifest.applications.zotero.strict_max_version, "11.*");
}

// ---------------------------------------------------------------------------
// Test 2: bootstrap.js uses loadSubScriptWithOptions + exposes libraryView hooks
// ---------------------------------------------------------------------------
{
  const rawBootstrap = (await readText("addon/bootstrap.js"))
    .replaceAll("__addonRef__", "glossa")
    .replaceAll("__addonInstance__", "Glossa");

  const runBootstrap = async (hasWithOptions) => {
    const calls = [];
    const hookEvents = [];
    const sandbox = {
      APP_SHUTDOWN: 2,
      Components: {
        classes: {
          "@mozilla.org/addons/addon-manager-startup;1": {
            getService: () => ({
              registerChrome: () => ({ destruct: () => {} }),
            }),
          },
        },
        interfaces: { amIAddonManagerStartup: {} },
      },
      Services: {
        io: { newURI: (s) => s },
        scriptloader: {
          ...(hasWithOptions
            ? {
                loadSubScriptWithOptions: (url, opts) => {
                  calls.push({ kind: "withOptions", url, opts });
                },
              }
            : {}),
          loadSubScript: (url, target) => {
            calls.push({ kind: "legacy", url, target });
          },
        },
      },
      Zotero: {
        Glossa: {
          hooks: {
            onStartup: async () => hookEvents.push(["startup"]),
            onMainWindowLoad: async (w) => hookEvents.push(["winLoad", w]),
            onMainWindowUnload: async (w) => hookEvents.push(["winUnload", w]),
            onLibraryViewLoad: async (w, lv) =>
              hookEvents.push(["lvLoad", w, lv]),
            onLibraryViewUnload: async (w, lv) =>
              hookEvents.push(["lvUnload", w, lv]),
            onShutdown: async () => hookEvents.push(["shutdown"]),
          },
        },
      },
    };
    runInNewContext(rawBootstrap, sandbox);
    await sandbox.startup(
      {
        id: "glossa@openzotero.org",
        version: "0.4.3",
        rootURI: "jar:file:///x.xpi!/",
      },
      1,
    );
    const fakeWin = { id: "win-1" };
    const fakeLv = { id: "lv-2" };
    await sandbox.onLibraryViewLoad(
      { window: fakeWin, libraryView: fakeLv },
      1,
    );
    await sandbox.onLibraryViewUnload(
      { window: fakeWin, libraryView: fakeLv },
      1,
    );
    return { calls, hookEvents };
  };

  const z11 = await runBootstrap(true);
  assert.equal(z11.calls.length, 1);
  assert.equal(z11.calls[0].kind, "withOptions");
  assert.equal(
    z11.calls[0].url,
    "jar:file:///x.xpi!/content/scripts/glossa.js",
  );
  assert.equal(z11.calls[0].opts.allowUnsafeURL, true);
  assert.equal(z11.calls[0].opts.target.rootURI, "jar:file:///x.xpi!/");
  assert.deepEqual(
    z11.hookEvents.map((e) => e[0]),
    ["startup", "lvLoad", "lvUnload"],
  );

  const zLegacy = await runBootstrap(false);
  assert.equal(zLegacy.calls.length, 1);
  assert.equal(zLegacy.calls[0].kind, "legacy");
  assert.equal(
    zLegacy.calls[0].url,
    "jar:file:///x.xpi!/content/scripts/glossa.js",
  );
}

// ---------------------------------------------------------------------------
// Test 3: preferences.xhtml CSP hygiene + prefsPane.ts mount & idempotency
// ---------------------------------------------------------------------------
{
  const xhtml = await readText("addon/content/preferences.xhtml");
  assert.equal(
    /\s+on[a-z]+\s*=/i.test(xhtml),
    false,
    "preferences.xhtml must not contain inline event handlers (Firefox 153 CSP)",
  );
  assert.equal(
    /<script\b/i.test(xhtml),
    false,
    "preferences.xhtml must not contain inline <script> tags",
  );

  // Immediate mount when #glossa-preferences already exists
  let immediateCalls = 0;
  const docImmediate = createMockDoc();
  docImmediate.documentElement.append(
    new MockElement("vbox", "glossa-preferences"),
  );
  const winImmediate = {
    document: docImmediate,
    addEventListener: () => {},
  };
  await loadTs(
    "src/prefsPane.ts",
    {
      "../package.json": {
        config: { addonRef: "glossa", addonInstance: "Glossa" },
      },
    },
    {
      window: winImmediate,
      document: docImmediate,
      Zotero: {
        Glossa: {
          hooks: {
            onPrefsEvent: (type, data) => {
              assert.equal(type, "load");
              assert.equal(data.window, winImmediate);
              immediateCalls++;
            },
          },
        },
      },
    },
  );
  assert.equal(immediateCalls, 1);

  // Deferred mount via MutationObserver when script executes before XHTML insertion
  let deferredCalls = 0;
  let observerCallback;
  let disconnected = false;
  const docDeferred = createMockDoc();
  const winDeferred = {
    document: docDeferred,
    MutationObserver: class {
      constructor(cb) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {
        disconnected = true;
      }
    },
    addEventListener: () => {},
  };
  await loadTs(
    "src/prefsPane.ts",
    {
      "../package.json": {
        config: { addonRef: "glossa", addonInstance: "Glossa" },
      },
    },
    {
      window: winDeferred,
      document: docDeferred,
      Zotero: {
        Glossa: {
          hooks: {
            onPrefsEvent: () => {
              deferredCalls++;
            },
          },
        },
      },
    },
  );
  assert.equal(deferredCalls, 0);
  docDeferred.documentElement.append(
    new MockElement("vbox", "glossa-preferences"),
  );
  observerCallback();
  assert.equal(deferredCalls, 1);
  assert.equal(disconnected, true);

  // Idempotency guard inside initPreferencesPane
  const prefMod = await loadTs(
    "src/modules/preferences.ts",
    {
      "../../package.json": {
        config: { addonRef: "glossa", prefsPrefix: "extensions.zotero.glossa" },
      },
      "../utils/locale": { getString: (k) => k },
      "../utils/prefs": { getPref: () => "", setPref: () => {} },
      "../utils/paths": { conversationsDir: () => "", io: () => ({}) },
      "../utils/secrets": { getSecret: () => "", setSecret: async () => {} },
      "../utils/config": {
        CHAT_PRESETS: [],
        DEFAULT_SYSTEM_PROMPT: "",
        EMBED_PRESETS: [],
        resolveProviderUrlForProtocol: () => undefined,
      },
      "../utils/protocol": {
        chatUrl: () => "",
        detectProtocol: () => undefined,
        embedModelsUrl: () => "",
        embeddingsUrl: () => "",
        looksLikeFullUrl: () => false,
        modelsUrl: () => "",
        parseExtraParams: () => ({}),
        stripEndpointUrl: (u) => u,
      },
      "./llm": {},
      "./markdownUI": {},
      "./markdownPrep/settings": { readSettings: () => ({}) },
      "../utils/mcpConfig": {},
      "./mcp/server": {},
      "./mcp/semanticStore": {},
      "./mcp/settings": {},
      "./glossary": {},
      "./glossaryUI": {},
      "./settings": {},
      "./tagEditor": {},
    },
    {},
  );
  // Missing root returns safely without throwing
  prefMod.initPreferencesPane({ document: { getElementById: () => null } });
  // Already-mounted root is a no-op
  const alreadyMounted = new MockElement("vbox", "glossa-preferences");
  alreadyMounted.dataset.glossaPrefsMounted = "1";
  prefMod.initPreferencesPane({
    document: { getElementById: () => alreadyMounted },
  });
}

// ---------------------------------------------------------------------------
// Test 4: markdownUI mounts independent Background Tasks widgets per <library-view>
// ---------------------------------------------------------------------------
{
  const queueMock = {
    getStates: () => [],
    subscribe: () => () => {},
    collectTargets: () => ({ pdfs: [] }),
    resumePending: () => {},
    clearFinishedStates: () => {},
  };
  const markdownUI = await loadTs(
    "src/modules/markdownUI.ts",
    {
      "../../package.json": {
        config: { addonRef: "glossa", addonID: "glossa@openzotero.org" },
      },
      "../utils/locale": { getString: (k) => k },
      "../utils/stylesheet": { ensureStylesheet: () => {} },
      "./markdownPrep/queue": queueMock,
      "./markdownPrep/store": {},
      "./markdownPrep/settings": { readSettings: () => ({}) },
      "./markdownPrep/paddle": {},
      "./markdownPrep/mineru": {},
    },
    {
      Zotero: {
        MenuManager: {
          registerMenu: () => {},
          unregisterMenu: () => {},
        },
        getMainWindow: () => undefined,
        getMainWindows: () => [],
      },
      ztoolkit: { log: () => {} },
    },
  );

  const doc = createMockDoc();
  const win = {
    document: doc,
    innerWidth: 1200,
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const makeLibraryView = (suffix) => {
    const lv = new MockElement("library-view", `lv-${suffix}`);
    const tb = new MockElement(
      "toolbar",
      suffix ? `zotero-items-toolbar-${suffix}` : "zotero-items-toolbar",
    );
    tb.classList.add("zotero-items-toolbar");
    const search = new MockElement(
      "search-textbox",
      suffix ? `zotero-tb-search-${suffix}` : "zotero-tb-search",
    );
    search.classList.add("zotero-tb-search");
    tb.append(search);
    lv.append(tb);
    lv.getElement = (baseId) => {
      if (baseId === "zotero-items-toolbar") return tb;
      return null;
    };
    doc.documentElement.append(lv);
    return { lv, tb, search };
  };

  const tab1 = makeLibraryView("");
  const tab2 = makeLibraryView("tab-2");

  // registerMarkdownUI must NOT double-mount into a <library-view> toolbar
  markdownUI.registerMarkdownUI(win);
  assert.equal(tab1.tb.children.length, 1);

  markdownUI.registerMarkdownLibraryView(win, tab1.lv);
  markdownUI.registerMarkdownLibraryView(win, tab2.lv);

  assert.equal(tab1.tb.children.length, 2);
  assert.equal(tab2.tb.children.length, 2);
  assert.equal(tab1.tb.children[0].id, "glossa-bgtasks-toolbar");
  assert.notEqual(tab2.tb.children[0].id, tab1.tb.children[0].id);
  assert.equal(tab1.tb.children[1], tab1.search);
  assert.equal(tab2.tb.children[1], tab2.search);

  // Unloading Tab 2 removes only Tab 2's widget
  markdownUI.unregisterMarkdownLibraryView(win, tab2.lv);
  assert.equal(tab1.tb.children.length, 2);
  assert.equal(tab2.tb.children.length, 1);

  markdownUI.unregisterMarkdownUI(win);
  assert.equal(tab1.tb.children.length, 1);
  markdownUI.disposeMarkdownUI();
}

// ---------------------------------------------------------------------------
// Test 5: workspace.ts multi-library-tab dock geometry, live view & window isolation
// ---------------------------------------------------------------------------
{
  const readerUtils = await loadTs(
    "src/utils/reader.ts",
    {},
    {
      Zotero: {
        getMainWindows: () => [],
        getMainWindow: () => undefined,
        Reader: { getByTabID: () => undefined },
      },
      ztoolkit: { getGlobal: () => undefined },
    },
  );
  const workspaceScope = await loadTs("src/utils/workspaceScope.ts", {});
  const contextTray = await loadTs("src/utils/contextTray.ts", {});
  const registeredMenus = [];
  const unregisteredMenus = [];

  class FakeChatView {
    syncFromGlobalHost() {}
    focus() {}
    dispose() {}
    addContext() {
      return true;
    }
  }

  let activeZoteroPane = {
    getSelectedItems: () => [
      {
        key: "OTHERWIN",
        libraryID: 1,
        getDisplayTitle: () => "Other Window Paper",
        getField: () => "",
        getCreators: () => [],
      },
    ],
    getSelectedCollection: () => undefined,
    getSelectedLibraryID: () => 1,
  };

  const openMainWindows = [];
  const zoteroGlobal = {
    Libraries: {
      userLibraryID: 1,
      get: (id) => ({ libraryID: id, name: "My Library", libraryType: "user" }),
      getAll: () => [{ libraryID: 1, name: "My Library", libraryType: "user" }],
    },
    Items: { get: () => undefined },
    Reader: { getByTabID: () => undefined },
    Notifier: {
      registerObserver: () => "n1",
      unregisterObserver: () => {},
    },
    MenuManager: {
      registerMenu: (opts) => registeredMenus.push(opts),
      unregisterMenu: (id) => unregisteredMenus.push(id),
    },
    getMainWindows: () => openMainWindows,
    getMainWindow: () => openMainWindows[0],
    getActiveZoteroPane: () => activeZoteroPane,
  };

  const { workspace } = await loadTs(
    "src/modules/workspace.ts",
    {
      "../../package.json": {
        config: { addonRef: "glossa", addonID: "glossa@openzotero.org" },
      },
      "../utils/contextTray": contextTray,
      "../utils/locale": { getString: (k) => k },
      "../utils/prefs": {
        getPref: (k) => (k === "workspace.width" ? 420 : false),
        setPref: () => {},
      },
      "../utils/reader": readerUtils,
      "../utils/stylesheet": { ensureStylesheet: () => {} },
      "../utils/workspaceScope": workspaceScope,
      "./chatView": { ChatView: FakeChatView },
      "./conversations": {
        conversations: {
          ensureLoaded: async () => {},
          active: () => ({ id: "s1" }),
          updateSessionContext: () => {},
        },
      },
      "./mcp/helpers": {
        extractYear: () => undefined,
        formatCreators: () => [],
        safeField: (item, field) => (field === "title" ? item.title || "" : ""),
      },
      "./readerOverlay": { syncReaderContextToggleRelocation: () => {} },
    },
    {
      Zotero: zoteroGlobal,
      ztoolkit: {
        log: () => {},
        Keyboard: { register: () => {}, unregister: () => {} },
      },
    },
  );

  workspace.init();
  assert.equal(
    registeredMenus.map((m) => m.target).join(","),
    "main/library/item,main/library/collection",
    "workspace must register MenuManager item and collection menus",
  );

  // Build Window 1 with TWO Zotero 11 <library-view> tabs
  const doc1 = createMockDoc();
  const titleBar = new MockElement("hbox", "zotero-title-bar");
  const syncBtn = new MockElement("toolbarbutton", "zotero-tb-sync");
  titleBar.append(syncBtn);
  const deck = new MockElement("deck", "zotero-tab-deck");
  deck.setRect({ top: 76, left: 0, width: 1280, height: 720 });
  doc1.documentElement.append(titleBar, deck);

  const buildLibView = (suffix, sidenavWidth, selectedItemsRef) => {
    const lv = new MockElement("library-view", `lv-${suffix || "1"}`);
    const hbox = new MockElement("hbox");
    const itemsPane = new MockElement(
      "vbox",
      suffix ? `zotero-items-pane-${suffix}` : "zotero-items-pane",
    );
    itemsPane.classList.add("zotero-items-pane");
    const itemsTree = new MockElement(
      "div",
      suffix ? `zotero-items-tree-${suffix}` : "zotero-items-tree",
    );
    itemsTree.classList.add("zotero-items-tree");
    itemsPane.append(itemsTree);
    const colTree = new MockElement(
      "div",
      suffix ? `zotero-collections-tree-${suffix}` : "zotero-collections-tree",
    );
    colTree.classList.add("zotero-collections-tree");
    const splitter = new MockElement("splitter");
    splitter.setRect({ left: 0, width: 0, height: 0 });
    const itemPane = new MockElement(
      "item-pane",
      suffix ? `zotero-item-pane-${suffix}` : "zotero-item-pane",
    );
    itemPane.setRect({ left: 0, width: 0, height: 0 });
    const sidenav = new MockElement(
      "item-pane-sidenav",
      suffix
        ? `zotero-item-pane-sidenav-${suffix}`
        : "zotero-item-pane-sidenav",
    );
    sidenav.classList.add("zotero-item-pane-sidenav");
    sidenav.setRect({
      left: 1280 - sidenavWidth,
      right: 1280,
      top: 76,
      width: sidenavWidth,
      height: sidenavWidth > 0 ? 720 : 0,
    });
    hbox.append(colTree, itemsPane, splitter, itemPane, sidenav);
    lv.append(hbox);
    lv.itemPane = itemPane;
    lv.getElement = (baseId) => {
      if (baseId === "zotero-items-pane") return itemsPane;
      if (baseId === "zotero-item-pane") return itemPane;
      if (baseId === "zotero-item-pane-sidenav") return sidenav;
      if (baseId === "zotero-items-tree") return itemsTree;
      if (baseId === "zotero-collections-tree") return colTree;
      return null;
    };
    deck.append(lv);
    return { lv, itemsPane, itemsTree, colTree, sidenav, selectedItemsRef };
  };

  // Tab 1 is in background (hidden 0px sidenav), Tab 2 is active (38px collapsed sidenav)
  const lv1 = buildLibView("", 0, []);
  const tab2Items = [
    {
      key: "TAB2PAPER",
      libraryID: 1,
      title: "Paper on Tab 2",
      getDisplayTitle: () => "Paper on Tab 2",
    },
  ];
  const lv2 = buildLibView("tab-2", 38, tab2Items);

  const pendingTimeouts = [];
  const win1 = {
    document: doc1,
    innerWidth: 1280,
    Zotero_Tabs: {
      deck,
      selectedType: "library",
      selectedID: "tab-2",
      selectedIsLibrary: true,
    },
    ZoteroPane: {
      libraryView: lv2.lv,
      libraryViews: [lv1.lv, lv2.lv],
      itemPane: lv2.lv.itemPane,
      getSelectedItems: () => lv2.selectedItemsRef,
      getSelectedCollection: () => undefined,
      getSelectedLibraryID: () => 1,
    },
    getComputedStyle: () => ({ display: "flex", flexDirection: "row" }),
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
    setTimeout: (fn) => {
      pendingTimeouts.push(fn);
      return pendingTimeouts.length;
    },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
  };
  openMainWindows.push(win1);

  workspace.register(win1);
  workspace.onLibraryViewLoad(win1, lv1.lv);
  workspace.onLibraryViewLoad(win1, lv2.lv);
  workspace.toggle(win1);

  const dockEl = doc1.getElementById("glossa-global-dock");
  assert(dockEl && !dockEl.hidden, "dock must open on Tab 2");
  assert.equal(
    dockEl.style.right,
    "38px",
    "dock must park beside Tab 2's 38px sidenav rather than Tab 1's hidden 0px #zotero-item-pane-sidenav",
  );
  assert.equal(
    lv2.itemsPane.style.map.get("margin-inline-end"),
    "420px",
    "dock must carve space on Tab 2's zotero-items-pane-tab-2",
  );
  assert.equal(
    lv1.itemsPane.style.map.has("margin-inline-end"),
    false,
    "Tab 1's background items-pane must not be mutated while Tab 2 is active",
  );

  // Selection event on Tab 2's items tree updates liveView
  tab2Items.push({
    key: "TAB2SECOND",
    libraryID: 1,
    title: "Second Paper on Tab 2",
    getDisplayTitle: () => "Second Paper on Tab 2",
  });
  lv2.itemsTree.dispatch("select");
  while (pendingTimeouts.length) pendingTimeouts.shift()();
  const state1 = workspace.windows.get(win1);
  assert.equal(state1.liveView.kind, "library-items");
  assert.deepEqual(
    Array.from(state1.liveView.items, (i) => i.itemKey),
    ["TAB2PAPER", "TAB2SECOND"],
  );

  // Unloading Tab 2 cleans up its dockGapTarget and selection tree listeners
  lv2.lv.unloaded = true;
  win1.ZoteroPane.libraryView = lv1.lv;
  win1.ZoteroPane.itemPane = lv1.lv.itemPane;
  workspace.onLibraryViewUnload(win1, lv2.lv);
  assert.equal(lv2.itemsPane.style.map.has("margin-inline-end"), false);
  assert.equal(lv2.itemsTree.listeners.get("select")?.size || 0, 0);

  // Window 2 with ZERO library views (e.g. detached note tab) must NOT leak Window 1's ZoteroPane
  const doc2 = createMockDoc();
  const win2 = {
    document: doc2,
    innerWidth: 1000,
    Zotero_Tabs: {
      selectedType: "note",
      selectedID: "note-1",
      selectedIsLibrary: false,
    },
    ZoteroPane: {
      libraryView: null,
      libraryViews: [],
      getSelectedItems: () => {
        throw new Error("should not query pane with null libraryView");
      },
      getSelectedCollection: () => undefined,
      getSelectedLibraryID: () => 1,
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    Event: class {},
  };
  openMainWindows.push(win2);
  workspace.register(win2);
  assert.equal(
    workspace.windows.get(win2).liveView.kind,
    "none",
    "a Zotero 11 window without any library view must not inherit another window's selection",
  );

  workspace.dispose();
  assert.equal(unregisteredMenus.length, 2);
}

// ---------------------------------------------------------------------------
// Test 6: Zotero 11 extended date parsing in extractYear
// ---------------------------------------------------------------------------
{
  const helpers = await loadTs("src/modules/mcp/helpers.ts", {
    "../../utils/mcpProtocol": { McpToolError: Error },
    "../markdownPrep/store": { isHostedTitle: () => false },
  });
  assert.equal(helpers.extractYear("ca. 1995"), 1995);
  assert.equal(helpers.extractYear("~2002"), 2002);
  assert.equal(helpers.extractYear("1995–1996"), 1995);
  assert.equal(helpers.extractYear("1995/1996"), 1995);
  assert.equal(helpers.extractYear("429 BCE"), undefined);
  assert.equal(helpers.extractYear("1600 BCE"), undefined);
  assert.equal(helpers.extractYear("1200 B.C."), undefined);
  assert.equal(helpers.extractYear("-0428"), undefined);
}

console.log(
  "Zotero 11 checks passed (manifest, bootstrap, CSP prefs, multi-tab toolbar, multi-window dock, extended dates)",
);
