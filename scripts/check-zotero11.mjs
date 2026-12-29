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
      if (part === "[data-pref]" && this.dataset.pref !== undefined)
        return true;
      const prefEq = /^\[data-pref="([^"]+)"\]$/.exec(part);
      if (prefEq && this.dataset.pref === prefEq[1]) return true;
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
    const obsNotifications = [];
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
        obs: {
          notifyObservers: (subject, topic) => {
            obsNotifications.push([subject, topic]);
          },
        },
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
        version: "0.4.4",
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
    await sandbox.shutdown(
      {
        id: "glossa@openzotero.org",
        version: "0.4.4",
        rootURI: "jar:file:///x.xpi!/",
      },
      1,
    );
    return { calls, hookEvents, obsNotifications };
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
    ["startup", "lvLoad", "lvUnload", "shutdown"],
  );
  assert.deepEqual(
    z11.obsNotifications.map(([, topic]) => topic),
    ["startupcache-invalidate", "startupcache-invalidate"],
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

// ---------------------------------------------------------------------------
// Test 7: Zotero 11 async-only Services.logins (no findLogins/modifyLogin/removeLogin)
//         + PreferencesPane un-blurred input flushing
// ---------------------------------------------------------------------------
{
  const origin = "chrome://glossa";
  const realm = "Glossa";
  const store = new Map([
    [
      "api.key",
      {
        origin,
        httpRealm: realm,
        username: "api.key",
        password: "sk-initial-api",
      },
    ],
    [
      "profile:p-deepseek:api",
      {
        origin,
        httpRealm: realm,
        username: "profile:p-deepseek:api",
        password: "sk-deepseek-key",
      },
    ],
    [
      "profile:p-argon:api",
      {
        origin,
        httpRealm: realm,
        username: "profile:p-argon:api",
        password: "sk-argon-key",
      },
    ],
  ]);
  const calls = [];
  let failEmbedWrite = false;
  let seq = 0;

  // Strictly async-only Firefox 153 login manager: ZERO synchronous methods!
  const asyncLogins = {
    initializationPromise: Promise.resolve(),
    searchLoginsAsync: async (matchData) => {
      calls.push(["searchLoginsAsync", matchData.origin, matchData.httpRealm]);
      return [...store.values()].filter(
        (l) =>
          (!matchData.origin || l.origin === matchData.origin) &&
          (!matchData.httpRealm || l.httpRealm === matchData.httpRealm),
      );
    },
    addLoginAsync: async (login) => {
      calls.push(["addLoginAsync", login.username]);
      if (failEmbedWrite && login.username === "embed.key") {
        throw new Error("embed write blocked");
      }
      store.set(login.username, login);
      return login;
    },
    modifyLoginAsync: async (oldLogin, newLogin) => {
      calls.push(["modifyLoginAsync", newLogin.username]);
      assert.equal(oldLogin, store.get(newLogin.username));
      if (failEmbedWrite && newLogin.username === "embed.key") {
        throw new Error("embed write blocked");
      }
      store.set(newLogin.username, newLogin);
      return newLogin;
    },
    removeLoginAsync: async (login) => {
      calls.push(["removeLoginAsync", login.username]);
      store.delete(login.username);
    },
  };

  const prefs = new Map([
    ["api.protocol", "anthropic-messages"],
    ["api.url", "https://api.deepseek.com/anthropic"],
    ["api.urlMode", "base"],
    ["api.model", "deepseek-flash"],
    ["profiles.active", "p-deepseek"],
  ]);

  const configMod = await loadTs("src/utils/config.ts", {});
  prefs.set(
    "profiles",
    JSON.stringify([
      {
        id: "p-deepseek",
        name: "deepseek",
        config: {
          ...configMod.DEFAULT_CONFIG,
          protocol: "anthropic-messages",
          url: "https://api.deepseek.com/anthropic",
          model: "deepseek-flash",
        },
      },
      {
        id: "p-argon",
        name: "argon",
        config: {
          ...configMod.DEFAULT_CONFIG,
          protocol: "openai-responses",
          url: "https://api.openai.com",
          model: "gpt-5",
        },
      },
    ]),
  );

  const secretsMod = await loadTs(
    "src/utils/secrets.ts",
    {
      "../../package.json": {
        config: {
          addonRef: "glossa",
          addonName: "Glossa",
          prefsPrefix: "extensions.zotero.glossa",
        },
      },
    },
    {
      Services: { logins: asyncLogins },
      Components: {
        Constructor: () =>
          class LoginInfo {
            constructor(o, formActionOrigin, r, username, password) {
              Object.assign(this, {
                origin: o,
                formActionOrigin,
                httpRealm: r,
                username,
                password,
              });
            }
          },
      },
      Zotero: { Prefs: { get: () => undefined, clear: () => {} } },
      ztoolkit: { log: () => {} },
    },
  );

  const settingsMod = await loadTs(
    "src/modules/settings.ts",
    {
      "../utils/prefs": {
        getPref: (k) => prefs.get(k),
        setPref: (k, v) => prefs.set(k, v),
      },
      "../utils/secrets": secretsMod,
      "../utils/config": configMod,
    },
    {
      Zotero: { Utilities: { randomString: () => `gen-${++seq}` } },
    },
  );

  // 1. Startup hydration reads existing keys via searchLoginsAsync (no findLogins)
  await secretsMod.migrateLegacySecrets();
  assert.equal(secretsMod.getSecret("api.key"), "sk-initial-api");
  assert.equal(secretsMod.getSecret("profile:p-argon:api"), "sk-argon-key");

  // 2. Updating, clearing, and re-adding an API key uses modify/remove/addLoginAsync
  await secretsMod.setSecret("api.key", "sk-updated-api");
  assert.equal(secretsMod.getSecret("api.key"), "sk-updated-api");
  assert.equal(store.get("api.key").password, "sk-updated-api");
  assert(calls.some(([op, k]) => op === "modifyLoginAsync" && k === "api.key"));

  await secretsMod.setSecret("embed.key", "sk-embed-1");
  assert.equal(secretsMod.getSecret("embed.key"), "sk-embed-1");
  await secretsMod.setSecret("embed.key", "");
  assert.equal(secretsMod.getSecret("embed.key"), "");
  assert.equal(store.has("embed.key"), false);
  assert(
    calls.some(([op, k]) => op === "removeLoginAsync" && k === "embed.key"),
  );

  // 3. saveCurrentAs (+ 保存当前配置), overwriteProfile, applyProfile, deleteProfile
  const savedProfile = await settingsMod.saveCurrentAs("custom-z11");
  assert.equal(savedProfile.name, "custom-z11");
  assert.equal(
    store.get(`profile:${savedProfile.id}:api`)?.password,
    "sk-updated-api",
  );
  assert.equal(settingsMod.matchingProfileId(), savedProfile.id);

  // Switch to argon
  await settingsMod.applyProfile("p-argon");
  assert.equal(prefs.get("api.model"), "gpt-5");
  assert.equal(secretsMod.getSecret("api.key"), "sk-argon-key");
  assert.equal(settingsMod.matchingProfileId(), "p-argon");

  // Overwrite argon with modified model + key
  prefs.set("api.model", "gpt-5.2");
  await secretsMod.setSecret("api.key", "sk-argon-v2");
  await settingsMod.overwriteProfile("p-argon");
  assert.equal(store.get("profile:p-argon:api")?.password, "sk-argon-v2");
  assert.equal(settingsMod.matchingProfileId(), "p-argon");

  // Atomic rollback on second key failure
  await secretsMod.setSecret("embed.key", "sk-embed-keep");
  await secretsMod.setSecret("profile:p-deepseek:embed", "sk-embed-fail");
  failEmbedWrite = true;
  await assert.rejects(
    () => settingsMod.applyProfile("p-deepseek"),
    /embed write blocked/,
  );
  assert.equal(
    store.get("api.key")?.password,
    "sk-argon-v2",
    "api.key must roll back on async embed write failure",
  );
  assert.equal(prefs.get("api.model"), "gpt-5.2");
  failEmbedWrite = false;

  // Delete profile removes both profile keys via removeLoginAsync
  await settingsMod.deleteProfile(savedProfile.id);
  assert.equal(store.has(`profile:${savedProfile.id}:api`), false);

  // 4. PreferencesPane flushes un-blurred dirty API key & text input before saveProfile and on unload
  const prefSrc =
    (await readText("src/modules/preferences.ts")) +
    "\nexport { PreferencesPane as TestPreferencesPane };\n";
  const { outputText: prefJs } = ts.transpileModule(prefSrc, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const prefExports = {};
  const prefModObj = { exports: prefExports };
  const alerts = [];
  const prefDoc = createMockDoc();
  const prefRoot = new MockElement("vbox", "glossa-preferences");
  const apiKeyInput = new MockElement("input", "glossa-api-key");
  apiKeyInput.value = "sk-argon-v2";
  const modelInput = new MockElement("input", "glossa-api-model");
  modelInput.dataset.pref = "api.model";
  modelInput.value = "gpt-5.2";
  prefRoot.append(apiKeyInput, modelInput);
  prefDoc.documentElement.append(prefRoot);
  const prefWin = {
    document: prefDoc,
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener: () => {},
  };

  runInNewContext(prefJs, {
    module: prefModObj,
    exports: prefExports,
    console,
    require: (spec) => {
      if (spec === "../../package.json") {
        return {
          config: {
            addonRef: "glossa",
            prefsPrefix: "extensions.zotero.glossa",
          },
        };
      }
      if (spec === "../utils/secrets") return secretsMod;
      if (spec === "./settings") return settingsMod;
      if (spec === "../utils/locale") return { getString: (k) => k };
      if (spec === "../utils/prefs") {
        return {
          getPref: (k) => prefs.get(k),
          setPref: (k, v) => prefs.set(k, v),
        };
      }
      return {};
    },
    Services: {
      prompt: {
        prompt: (_w, _t, _q, box) => {
          box.value = "unblurred-profile";
          return true;
        },
        confirm: () => true,
        alert: (_w, _t, msg) => alerts.push(msg),
      },
    },
    Zotero: {
      Prefs: {
        get: (k) => prefs.get(k.replace(/^extensions\.zotero\.glossa\./, "")),
        set: (k, v) =>
          prefs.set(k.replace(/^extensions\.zotero\.glossa\./, ""), v),
        registerObserver: () => 1,
        unregisterObserver: () => {},
      },
    },
    ztoolkit: { log: () => {} },
  });

  const pane = new prefModObj.exports.TestPreferencesPane(prefWin);
  pane.refreshDerived = () => {};
  pane.renderProfiles = () => {};
  pane.bindPrefs();
  pane.bindSecret("api-key", "api.key");

  // User edits model + API key via `input` WITHOUT blurring (`change` never fires!)
  modelInput.value = "gpt-5.3-instant";
  modelInput.dispatch("input");
  apiKeyInput.value = "sk-typed-without-blur";
  apiKeyInput.dispatch("input");

  // Clicking "+ 保存当前配置" flushes both un-blurred inputs before saving profile
  await pane.saveProfile();
  assert.equal(alerts.length, 0);
  assert.equal(prefs.get("api.model"), "gpt-5.3-instant");
  assert.equal(store.get("api.key")?.password, "sk-typed-without-blur");
  const savedUnblurred = settingsMod
    .getProfiles()
    .find((p) => p.name === "unblurred-profile");
  assert(savedUnblurred, "un-blurred profile must be saved");
  assert.equal(savedUnblurred.config.model, "gpt-5.3-instant");
  assert.equal(
    store.get(`profile:${savedUnblurred.id}:api`)?.password,
    "sk-typed-without-blur",
  );

  // Closing Settings without blurring flushes dirty API key + model via dispose()
  modelInput.value = "gpt-5.4-on-close";
  modelInput.dispatch("input");
  apiKeyInput.value = "sk-saved-on-close";
  apiKeyInput.dispatch("input");
  pane.dispose();
  await secretsMod.setSecret("embed.key", ""); // drains secretQueue
  assert.equal(prefs.get("api.model"), "gpt-5.4-on-close");
  assert.equal(store.get("api.key")?.password, "sk-saved-on-close");
}

// ---------------------------------------------------------------------------
// Test 8: Hybrid Firefox 153 Services.logins (findLogins present but throws
//         or returns empty, legacy chrome://glossa upgraded to https://,
//         DOM reconciliation & retry on failed secret write)
// ---------------------------------------------------------------------------
{
  const runHybridCase = async (findLoginsMode) => {
    const legacyOrigin = "chrome://glossa";
    const httpsOrigin = "https://glossa.openzotero.org";
    const realm = "Glossa";
    const records = [
      {
        origin: legacyOrigin,
        formActionOrigin: null,
        httpRealm: realm,
        username: "api.key",
        password: "sk-legacy-deepseek",
      },
      {
        origin: legacyOrigin,
        formActionOrigin: null,
        httpRealm: realm,
        username: "profile:p-deepseek:api",
        password: "sk-legacy-deepseek",
      },
      {
        origin: "https://other.example.com",
        formActionOrigin: null,
        httpRealm: "Other",
        username: "api.key",
        password: "unrelated-password",
      },
    ];
    let findLoginsCalled = 0;
    let blockWrites = false;

    const hybridLogins = {
      initializationPromise: Promise.resolve(),
      findLogins: () => {
        findLoginsCalled++;
        if (findLoginsMode === "throw") {
          throw new Error("NS_ERROR_NOT_IMPLEMENTED: findLogins deprecated");
        }
        return [];
      },
      getAllLogins: async () => [...records],
      searchLoginsAsync: async () => {
        throw new Error(
          "searchLoginsAsync should not be preferred over getAllLogins",
        );
      },
      addLoginAsync: async (login) => {
        if (blockWrites) {
          throw { message: "XPCOM login store temporarily unavailable" };
        }
        if (login.origin.startsWith("chrome://")) {
          throw new Error("Invalid login origin scheme: chrome://");
        }
        records.push(login);
        return login;
      },
      modifyLoginAsync: async (oldLogin, newLogin) => {
        if (blockWrites) {
          throw { message: "XPCOM login store temporarily unavailable" };
        }
        if (
          oldLogin.origin.startsWith("chrome://") ||
          newLogin.origin.startsWith("chrome://")
        ) {
          throw new Error("chrome:// origin cannot be modified in place");
        }
        const idx = records.indexOf(oldLogin);
        assert(idx >= 0, "oldLogin must exist in store");
        records[idx] = newLogin;
        return newLogin;
      },
      removeLoginAsync: async (login) => {
        const idx = records.indexOf(login);
        if (idx >= 0) records.splice(idx, 1);
      },
    };

    const configMod = await loadTs("src/utils/config.ts", {});
    const prefs = new Map([
      ["api.protocol", "anthropic-messages"],
      ["api.url", "https://api.deepseek.com/anthropic"],
      ["api.urlMode", "base"],
      ["api.model", "deepseek-flash"],
      ["profiles.active", "p-deepseek"],
      [
        "profiles",
        JSON.stringify([
          {
            id: "p-deepseek",
            name: "deepseek",
            config: {
              ...configMod.DEFAULT_CONFIG,
              protocol: "anthropic-messages",
              url: "https://api.deepseek.com/anthropic",
              model: "deepseek-flash",
            },
          },
        ]),
      ],
    ]);

    const secretsMod = await loadTs(
      "src/utils/secrets.ts",
      {
        "../../package.json": {
          config: {
            addonRef: "glossa",
            addonName: "Glossa",
            prefsPrefix: "extensions.zotero.glossa",
          },
        },
      },
      {
        Services: { logins: hybridLogins },
        Components: {
          Constructor: () =>
            class LoginInfo {
              constructor(o, formActionOrigin, r, username, password) {
                Object.assign(this, {
                  origin: o,
                  formActionOrigin,
                  httpRealm: r,
                  username,
                  password,
                });
              }
            },
        },
        Zotero: { Prefs: { get: () => undefined, clear: () => {} } },
        ztoolkit: { log: () => {} },
      },
    );

    const settingsMod = await loadTs(
      "src/modules/settings.ts",
      {
        "../utils/prefs": {
          getPref: (k) => prefs.get(k),
          setPref: (k, v) => prefs.set(k, v),
        },
        "../utils/secrets": secretsMod,
        "../utils/config": configMod,
      },
      {
        Zotero: { Utilities: { randomString: () => "gen-hybrid" } },
      },
    );

    // 1. Hydrate legacy chrome://glossa logins via getAllLogins without touching findLogins
    await secretsMod.migrateLegacySecrets();
    assert.equal(findLoginsCalled, 0, "findLogins must never be called");
    assert.equal(secretsMod.getSecret("api.key"), "sk-legacy-deepseek");
    assert.equal(
      secretsMod.getSecret("profile:p-deepseek:api"),
      "sk-legacy-deepseek",
    );
    assert.equal(settingsMod.readActiveConfig().keys.api, "sk-legacy-deepseek");
    assert.equal(settingsMod.matchingProfileId(), "p-deepseek");

    // 2. Updating api.key upgrades legacy chrome://glossa record to https://glossa.openzotero.org
    await secretsMod.setSecret("api.key", "sk-deepseek-v2");
    assert.equal(findLoginsCalled, 0);
    assert.equal(secretsMod.getSecret("api.key"), "sk-deepseek-v2");
    assert.equal(settingsMod.readActiveConfig().keys.api, "sk-deepseek-v2");
    const activeEntries = records.filter(
      (r) => r.username === "api.key" && r.httpRealm === realm,
    );
    assert.equal(activeEntries.length, 1);
    assert.equal(activeEntries[0].origin, httpsOrigin);
    assert.equal(activeEntries[0].password, "sk-deepseek-v2");

    // 3. Profile match must NOT falsely match when api.key != profile:p-deepseek:api
    assert.equal(settingsMod.matchingProfileId(), undefined);
    await settingsMod.overwriteProfile("p-deepseek");
    assert.equal(settingsMod.matchingProfileId(), "p-deepseek");
    const profEntries = records.filter(
      (r) => r.username === "profile:p-deepseek:api" && r.httpRealm === realm,
    );
    assert.equal(profEntries.length, 1);
    assert.equal(profEntries[0].origin, httpsOrigin);
    assert.equal(profEntries[0].password, "sk-deepseek-v2");

    // 4. PreferencesPane reconciles non-empty DOM API key even when dirtySecrets is empty,
    //    and preserves dirtySecrets + reports error inline when write fails.
    const prefSrc =
      (await readText("src/modules/preferences.ts")) +
      "\nexport { PreferencesPane as TestPreferencesPane };\n";
    const { outputText: prefJs } = ts.transpileModule(prefSrc, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    });
    const prefExports = {};
    const prefModObj = { exports: prefExports };
    const alerts = [];
    const inlineErrors = [];
    const prefDoc = createMockDoc();
    const prefRoot = new MockElement("vbox", "glossa-preferences");
    const apiKeyInput = new MockElement("input", "glossa-api-key");
    const testOutput = new MockElement("div", "glossa-test-output");
    prefRoot.append(apiKeyInput, testOutput);
    prefDoc.documentElement.append(prefRoot);
    const prefWin = {
      document: prefDoc,
      setTimeout: () => 1,
      clearTimeout: () => {},
      addEventListener: () => {},
    };

    runInNewContext(prefJs, {
      module: prefModObj,
      exports: prefExports,
      console,
      require: (spec) => {
        if (spec === "../../package.json") {
          return {
            config: {
              addonRef: "glossa",
              prefsPrefix: "extensions.zotero.glossa",
            },
          };
        }
        if (spec === "../utils/secrets") return secretsMod;
        if (spec === "./settings") return settingsMod;
        if (spec === "../utils/locale") return { getString: (k) => k };
        if (spec === "../utils/prefs") {
          return {
            getPref: (k) => prefs.get(k),
            setPref: (k, v) => prefs.set(k, v),
          };
        }
        return {};
      },
      Services: {
        prompt: {
          alert: (_w, _t, msg) => alerts.push(msg),
        },
      },
      Zotero: {
        Prefs: {
          get: (k) => prefs.get(k.replace(/^extensions\.zotero\.glossa\./, "")),
          set: (k, v) =>
            prefs.set(k.replace(/^extensions\.zotero\.glossa\./, ""), v),
          registerObserver: () => 1,
          unregisterObserver: () => {},
        },
      },
      ztoolkit: {
        log: () => {},
        UI: {
          appendElement: (spec) => {
            if (spec?.properties?.textContent) {
              inlineErrors.push(spec.properties.textContent);
            }
            return new MockElement(spec.tag || "div");
          },
        },
      },
    });

    // XUL <vbox> mount idempotency uses attribute, not HTMLElement.dataset alone
    const xulBox = new MockElement("vbox", "glossa-preferences");
    xulBox.dataset = undefined;
    xulBox.setAttribute("data-glossa-prefs-mounted", "1");
    prefModObj.exports.initPreferencesPane({
      document: { getElementById: () => xulBox },
    });

    const pane = new prefModObj.exports.TestPreferencesPane(prefWin);
    pane.refreshDerived = () => {};
    pane.renderProfiles = () => {};
    pane.bindSecret("api-key", "api.key");

    // Simulate non-empty value placed in DOM without firing `input` (dirtySecrets empty)
    apiKeyInput.value = "sk-autofilled-reconciled";
    await pane.flushPendingEdits();
    assert.equal(
      settingsMod.readActiveConfig().keys.api,
      "sk-autofilled-reconciled",
    );

    // Failed write preserves dirty state and surfaces XPCOM error object message
    blockWrites = true;
    apiKeyInput.value = "sk-retry-after-error";
    apiKeyInput.dispatch("input");
    await pane.flushPendingEdits();
    assert.equal(alerts.at(-1), "XPCOM login store temporarily unavailable");
    assert.equal(
      inlineErrors.at(-1),
      "XPCOM login store temporarily unavailable",
    );
    assert.equal(
      settingsMod.readActiveConfig().keys.api,
      "sk-autofilled-reconciled",
    );

    // Next flush retries cleanly once login store succeeds
    blockWrites = false;
    await pane.flushPendingEdits();
    assert.equal(
      settingsMod.readActiveConfig().keys.api,
      "sk-retry-after-error",
    );
    assert.equal(findLoginsCalled, 0);
  };

  await runHybridCase("throw");
  await runHybridCase("empty");
}

console.log(
  "Zotero 11 checks passed (manifest, bootstrap, CSP prefs, multi-tab toolbar, multi-window dock, extended dates, async & hybrid logins)",
);
