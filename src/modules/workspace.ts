/**
 * Unified App-Wide Persistent Glossa Agent Host:
 * - Single global toggle button in Zotero's top-right title/tab bar (visible on
 *   Library AND every PDF Reader tab) + global `Ctrl+/` shortcut.
 * - True non-overlapping split dock sitting immediately left of Zotero's
 *   untouched native right sidebar (`Zotero_Tabs.deck` / `#zotero-items-pane`
 *   cleanly yield right-side space via CSS — zero overlap, zero PDF reload,
 *   stays completely stable across Library and all PDF tabs) with left-edge
 *   drag resizing and persisted width & open state.
 * - Live View tracker: Continuously tracks active PDF (+ 1-based page),
 *   selected library items, single or multiple collections, or libraries
 *   without ever switching or disrupting the active conversation.
 * - Context menus on Library items/collections + bridge for PDF "Add to Chat".
 */
import { config } from "../../package.json";
import {
  addContextItem,
  type ContextItem,
  type ContextItemInput,
} from "../utils/contextTray";
import { getString } from "../utils/locale";
import { getPref, setPref } from "../utils/prefs";
import {
  asItem,
  getActiveLibraryView,
  getActiveReader,
  getFocusedMainWindow,
  hasActiveLibraryView,
  isLibraryTabSelected,
  type ZoteroLibraryView,
} from "../utils/reader";
import { ensureStylesheet } from "../utils/stylesheet";
import {
  GLOBAL_CONVERSATION_KEY,
  getPinnedCollections,
  mergeCohortItems,
  mergePinnedCollections,
  type LiveViewDescriptor,
  type PinnedCollectionRef,
  type PinnedLibraryRef,
  type ScopeItemRef,
} from "../utils/workspaceScope";
import { ChatView, type GlobalAgentHost } from "./chatView";
import type { Target } from "./context";
import { conversations } from "./conversations";
import { extractYear, formatCreators, safeField } from "./mcp/helpers";
import { syncReaderContextToggleRelocation } from "./readerOverlay";

const HTML = "http://www.w3.org/1999/xhtml";
const ICON = `chrome://${config.addonRef}/content/icons/favicon.svg`;
const GLOBAL_BTN_ID = `${config.addonRef}-global-toggle-btn`;
const LEGACY_CTX_BTN_ID = `${config.addonRef}-context-pane-toggle-btn`;
const LEGACY_TOOLBAR_BTN_ID = `${config.addonRef}-workspace-toolbar-btn`;
const DOCK_ID = `${config.addonRef}-global-dock`;

const MIN_DOCK_WIDTH = 320;
const MAX_DOCK_WIDTH_RATIO = 0.65;
const DEFAULT_DOCK_WIDTH = 440;

type HostMode = "closed" | "dock";

type WindowHostState = {
  win: _ZoteroTypes.MainWindow;
  mode: HostMode;
  activeConvoKey: string;
  followLive: boolean;
  sharedDraft: { text: string; items: ContextItem[] };
  liveView: LiveViewDescriptor;
  liveKey: string;
  liveListeners: Set<() => void>;
  toggleBtn?: HTMLButtonElement;
  dockEl?: HTMLDivElement;
  dockView?: ChatView;
  dockGapTarget?: HTMLElement;
  railApplied: {
    hosts: HTMLElement[];
    hidden: HTMLElement[];
    sidenav?: HTMLElement;
    clickCleanup?: () => void;
  };
  draggingDock: boolean;
  dispatchingResize: boolean;
  geometryFrame?: number;
  pagePollTimer?: number;
  resizeObserver?: ResizeObserver;
  mutationObserver?: MutationObserver;
  observedEls: Set<Element>;
  libraryViewCleanups: Map<object, () => void>;
  scheduleLiveRefresh?: () => void;
  cleanups: Array<() => void>;
};

function readReaderPage(reader: any): number | undefined {
  const tryPage = (val: unknown): number | undefined =>
    typeof val === "number" && Number.isInteger(val) && val >= 1
      ? val
      : undefined;
  const tryIndex = (val: unknown): number | undefined =>
    typeof val === "number" && Number.isInteger(val) && val >= 0
      ? val + 1
      : undefined;
  try {
    const internal = reader?._internalReader || reader;
    const view = internal?._primaryView || reader?._primaryView || internal;
    const rawWin = view?._iframeWindow || view?._iframe?.contentWindow;
    const unwrapped = rawWin?.wrappedJSObject || rawWin;
    const fromApp = tryPage(unwrapped?.PDFViewerApplication?.page);
    if (fromApp !== undefined) return fromApp;
    const fromViewState = tryIndex(view?._state?.pageIndex);
    if (fromViewState !== undefined) return fromViewState;
    const fromInternalState = tryIndex(internal?._state?.pageIndex);
    if (fromInternalState !== undefined) return fromInternalState;
    const fromReaderState = tryIndex(reader?._state?.pageIndex);
    if (fromReaderState !== undefined) return fromReaderState;
  } catch {
    // Reader iframe may still be loading.
  }
  return undefined;
}

function itemToScopeRef(item: Zotero.Item): ScopeItemRef {
  const year = extractYear(safeField(item, "date"));
  const creators = formatCreators(item);
  const authors = creators.length ? creators.slice(0, 3).join("; ") : undefined;
  return {
    itemKey: item.key,
    libraryID: item.libraryID,
    title: safeField(item, "title") || item.getDisplayTitle() || item.key,
    ...(authors ? { authors } : {}),
    ...(year !== undefined ? { year } : {}),
  };
}

function windowZoteroPane(
  win: _ZoteroTypes.MainWindow,
): _ZoteroTypes.ZoteroPane | undefined {
  if ((win as any).ZoteroPane) {
    return hasActiveLibraryView(win) ? win.ZoteroPane : undefined;
  }
  try {
    return Zotero.getActiveZoteroPane?.() || undefined;
  } catch {
    return undefined;
  }
}

function regularItemsToScopeRefs(raw: readonly Zotero.Item[]): ScopeItemRef[] {
  const refs: ScopeItemRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || (item as any).deleted) continue;
    const primary =
      item.isAttachment?.() && item.parentItem ? item.parentItem : item;
    if (!primary || (primary as any).deleted) continue;
    if (primary.isNote?.() || primary.isAnnotation?.()) continue;
    const comp = `${primary.libraryID}/${primary.key}`;
    if (seen.has(comp)) continue;
    seen.add(comp);
    refs.push(itemToScopeRef(primary));
  }
  return refs;
}

function currentSelectedRegularItems(
  win: _ZoteroTypes.MainWindow,
): ScopeItemRef[] {
  let raw: Zotero.Item[];
  try {
    raw = windowZoteroPane(win)?.getSelectedItems?.() || [];
  } catch {
    raw = [];
  }
  return regularItemsToScopeRefs(raw);
}

function collectionToRef(col: Zotero.Collection): PinnedCollectionRef {
  const childIds = (col.getChildItems?.(true) as number[]) || [];
  return {
    libraryID: col.libraryID,
    collectionKey: col.key,
    name: col.name,
    itemCount: childIds.length,
  };
}

function currentSelectedCollection(
  win: _ZoteroTypes.MainWindow,
): PinnedCollectionRef | undefined {
  try {
    const col = windowZoteroPane(win)?.getSelectedCollection?.();
    if (!col) return undefined;
    return collectionToRef(col);
  } catch {
    return undefined;
  }
}

/**
 * Inspect Zotero's left collection/library tree for BOTH single and multi-row
 * selections so Ctrl/Shift-selecting 2+ collections or libraries is accurately
 * detected instead of collapsing into the whole library.
 */
function currentSelectedTreeScopes(win: _ZoteroTypes.MainWindow): {
  collections: PinnedCollectionRef[];
  libraries: PinnedLibraryRef[];
} {
  const collections: PinnedCollectionRef[] = [];
  const libraries: PinnedLibraryRef[] = [];
  const seenCols = new Set<string>();
  const seenLibs = new Set<number>();

  try {
    const pane = windowZoteroPane(win);
    const view = (pane as any)?.collectionsView;
    const sel = view?.selection;
    const indices: number[] = [];

    if (sel) {
      if (sel.selected && typeof sel.selected[Symbol.iterator] === "function") {
        for (const idx of sel.selected as Iterable<number>) {
          if (typeof idx === "number" && Number.isInteger(idx) && idx >= 0) {
            indices.push(idx);
          }
        }
      } else if (
        typeof sel.getRangeCount === "function" &&
        typeof sel.getRangeAt === "function"
      ) {
        const rangeCount = sel.getRangeCount();
        for (let r = 0; r < rangeCount; r++) {
          const start: { value?: number } = {};
          const end: { value?: number } = {};
          sel.getRangeAt(r, start, end);
          if (
            typeof start.value === "number" &&
            typeof end.value === "number"
          ) {
            for (let i = start.value; i <= end.value; i++) indices.push(i);
          }
        }
      }
    }

    for (const idx of indices) {
      const row = view?.getRow?.(idx);
      if (!row) continue;
      if (row.isCollection?.() || row.type === "collection") {
        const col = row.ref as Zotero.Collection | undefined;
        if (col?.key && col.libraryID) {
          const id = `${col.libraryID}/${col.key}`;
          if (!seenCols.has(id)) {
            seenCols.add(id);
            collections.push(collectionToRef(col));
          }
        }
      } else if (
        row.isLibrary?.() ||
        row.isGroup?.() ||
        row.type === "library" ||
        row.type === "group"
      ) {
        const libID = Number(
          row.ref?.libraryID ?? row.ref?.id ?? row.id?.replace?.(/^L/, ""),
        );
        if (Number.isInteger(libID) && libID > 0 && !seenLibs.has(libID)) {
          const libObj = Zotero.Libraries.get(libID);
          if (
            libObj &&
            (libObj.libraryType === "user" || libObj.libraryType === "group")
          ) {
            seenLibs.add(libID);
            libraries.push({
              libraryID: libID,
              name: libObj.name || getString("workspace-library-default"),
            });
          }
        }
      }
    }
  } catch {
    // Fall back to single-selection helpers below.
  }

  if (!collections.length) {
    const singleCol = currentSelectedCollection(win);
    if (singleCol) collections.push(singleCol);
  }
  return { collections, libraries };
}

function listAllLibraries(): PinnedLibraryRef[] {
  const out: PinnedLibraryRef[] = [];
  try {
    const all = (Zotero.Libraries.getAll?.() as Zotero.Library[]) || [];
    for (const lib of all) {
      if (!lib) continue;
      if (lib.libraryType !== "user" && lib.libraryType !== "group") continue;
      out.push({
        libraryID: lib.libraryID,
        name: lib.name || getString("workspace-library-default"),
      });
    }
    out.sort((a, b) => {
      if (a.libraryID === Zotero.Libraries.userLibraryID) return -1;
      if (b.libraryID === Zotero.Libraries.userLibraryID) return 1;
      return a.name.localeCompare(b.name);
    });
  } catch {
    // Ignore library enumeration failures.
  }
  return out;
}

function currentLibraryRef(win: _ZoteroTypes.MainWindow): PinnedLibraryRef {
  let libraryID = Zotero.Libraries.userLibraryID;
  try {
    const id = windowZoteroPane(win)?.getSelectedLibraryID?.();
    if (typeof id === "number" && id > 0) libraryID = id;
  } catch {
    // Fall back to user library.
  }
  const lib = Zotero.Libraries.get(libraryID);
  return {
    libraryID,
    name: lib ? lib.name : getString("workspace-library-default"),
  };
}

function resolveLiveView(win: _ZoteroTypes.MainWindow): LiveViewDescriptor {
  const tabs = (win as any).Zotero_Tabs as
    | {
        selectedType?: string;
        selectedID?: string;
        selectedIsLibrary?: boolean;
      }
    | undefined;

  if (tabs?.selectedType === "reader") {
    const reader =
      (tabs.selectedID
        ? Zotero.Reader.getByTabID(tabs.selectedID)
        : undefined) || getActiveReader(win);
    if (reader?.itemID) {
      const att = asItem(Zotero.Items.get(reader.itemID));
      const item = att?.parentItem || att;
      if (item && !(item as any).deleted) {
        const ref = itemToScopeRef(item);
        const page = readReaderPage(reader);
        return {
          kind: "reader",
          libraryID: ref.libraryID,
          itemKey: ref.itemKey,
          title: ref.title,
          ...(ref.authors ? { authors: ref.authors } : {}),
          ...(ref.year !== undefined ? { year: ref.year } : {}),
          ...(page !== undefined ? { page } : {}),
        };
      }
    }
  }

  if (!isLibraryTabSelected(tabs) && !hasActiveLibraryView(win)) {
    return { kind: "none" };
  }

  const items = currentSelectedRegularItems(win);
  const { collections, libraries } = currentSelectedTreeScopes(win);
  const primaryCol = collections[0];
  if (items.length > 0) {
    return {
      kind: "library-items",
      libraryID: items[0].libraryID,
      items,
      ...(primaryCol
        ? {
            collectionKey: primaryCol.collectionKey,
            collectionName: primaryCol.name,
          }
        : {}),
    };
  }
  if (collections.length > 1) {
    return {
      kind: "collections",
      libraryID: collections[0].libraryID,
      collections,
    };
  }
  if (collections.length === 1) {
    const col = collections[0];
    return {
      kind: "collection",
      libraryID: col.libraryID,
      collectionKey: col.collectionKey,
      name: col.name,
      ...(col.itemCount !== undefined ? { itemCount: col.itemCount } : {}),
    };
  }
  if (libraries.length > 1) {
    return {
      kind: "libraries",
      libraryID: libraries[0].libraryID,
      libraries,
    };
  }
  const lib = libraries[0] || currentLibraryRef(win);
  return {
    kind: "library",
    libraryID: lib.libraryID,
    name: lib.name,
  };
}

function liveViewFingerprint(lv: LiveViewDescriptor): string {
  switch (lv.kind) {
    case "reader":
      return `r:${lv.libraryID}/${lv.itemKey}:${lv.page ?? ""}`;
    case "library-items":
      return `li:${lv.libraryID}:${lv.collectionKey ?? ""}:${lv.items.map((i) => i.itemKey).join(",")}`;
    case "collection":
      return `c:${lv.libraryID}/${lv.collectionKey}:${lv.itemCount ?? ""}`;
    case "collections":
      return `cs:${lv.collections.map((c) => `${c.libraryID}/${c.collectionKey}`).join(",")}`;
    case "library":
      return `l:${lv.libraryID}:${lv.name}`;
    case "libraries":
      return `ls:${lv.libraries.map((l) => l.libraryID).join(",")}`;
    case "none":
      return "none";
  }
}

function readDockWidth(win: Window): number {
  const raw = Number(getPref("workspace.width"));
  const fallback =
    Number.isFinite(raw) && raw >= MIN_DOCK_WIDTH ? raw : DEFAULT_DOCK_WIDTH;
  const maxWidth = Math.max(
    MIN_DOCK_WIDTH,
    Math.floor((win.innerWidth || 1280) * MAX_DOCK_WIDTH_RATIO),
  );
  return Math.max(MIN_DOCK_WIDTH, Math.min(maxWidth, Math.round(fallback)));
}

function getTabDeck(win: Window): HTMLElement | null {
  const deck = (win as any).Zotero_Tabs?.deck as HTMLElement | undefined;
  if (deck) return deck;
  return win.document.getElementById("zotero-tab-deck") as HTMLElement | null;
}

type DockGeometry = {
  /** Element to the left of Zotero's untouched native right sidebar that gets `margin-inline-end: Wpx`. */
  gapTarget: HTMLElement | null;
  /** Exact top coordinate (flush under `#zotero-title-bar`). */
  top: number;
  /** Exact width occupied by Zotero's untouched native right sidebar (including splitter & sidenav strip). */
  rightOffset: number;
  /** Elements to observe for resize/collapse changes so Glossa stays pixel-locked against the sidebar. */
  watchEls: HTMLElement[];
};

function measureRightEdgeSpan(
  win: Window,
  candidates: Array<HTMLElement | null | undefined>,
): { rightOffset: number; visible: HTMLElement[] } {
  const winW = win.innerWidth || 0;
  if (winW <= 0) return { rightOffset: 0, visible: [] };
  let minLeft = winW;
  const visible: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  for (const el of candidates) {
    if (!el || seen.has(el) || !el.isConnected) continue;
    seen.add(el);
    let rect: DOMRect;
    try {
      rect = el.getBoundingClientRect();
    } catch {
      continue;
    }
    if (rect.width <= 0 || rect.height <= 0) continue;
    // Ignore elements not anchored on the right side (e.g. stacked bottom layout).
    if (rect.right < winW - 48) continue;
    visible.push(el);
    if (rect.left < minLeft) minLeft = rect.left;
  }
  const offset = Math.max(0, Math.round(winW - minLeft));
  // Guard against degenerate full-width containers.
  if (offset >= winW * 0.75) {
    return { rightOffset: 0, visible: [] };
  }
  return { rightOffset: offset, visible };
}

/**
 * Resolve the exact untouched slot immediately to the LEFT of Zotero's native
 * right sidebar on BOTH the Library tab and PDF Reader tabs:
 * - Library tab: carve `W`px right margin on `#zotero-items-pane` (left of
 *   `<item-pane>` & its splitter); park Glossa at `right = nativeItemPaneWidth`.
 * - PDF / other tabs: carve `W`px right margin on `Zotero_Tabs.deck` (left of
 *   `ZoteroContextPane` & its splitter); park Glossa at `right = contextPaneWidth`.
 *
 * Zotero's native right sidebar DOM, styles, splitters, and sidenav icon strip
 * are NEVER modified or moved.
 */
function resolveDockGeometry(win: _ZoteroTypes.MainWindow): DockGeometry {
  const doc = win.document;
  const deck = getTabDeck(win);
  const deckRect = deck?.getBoundingClientRect();
  const top = deckRect && deckRect.top > 0 ? Math.round(deckRect.top) : 76;
  const tabs = (win as any).Zotero_Tabs as
    { selectedType?: string; selectedIsLibrary?: boolean } | undefined;

  if (isLibraryTabSelected(tabs)) {
    const activeLibView = getActiveLibraryView(win);
    const hasMultiViewPane = Boolean(
      (win.ZoteroPane as any) && "libraryView" in (win.ZoteroPane as any),
    );
    const itemPaneEl = activeLibView
      ? (activeLibView.itemPane as HTMLElement | null | undefined) ||
        activeLibView.getElement?.("zotero-item-pane") ||
        ((win.ZoteroPane as any)?.itemPane as HTMLElement | undefined) ||
        (activeLibView.querySelector?.("item-pane") as HTMLElement | null)
      : !hasMultiViewPane
        ? ((win.ZoteroPane as any)?.itemPane as HTMLElement | undefined) ||
          (doc.querySelector("item-pane") as HTMLElement | null) ||
          (doc.getElementById("zotero-item-pane") as HTMLElement | null)
        : null;

    if (itemPaneEl && itemPaneEl.isConnected) {
      const prev = itemPaneEl.previousElementSibling as HTMLElement | null;
      const splitter = prev && prev.localName === "splitter" ? prev : null;
      const leftNeighbor = activeLibView
        ? ((splitter
            ? splitter.previousElementSibling
            : prev) as HTMLElement | null) ||
          activeLibView.getElement?.("zotero-items-pane") ||
          (activeLibView.querySelector?.(
            ".zotero-items-pane",
          ) as HTMLElement | null)
        : ((splitter
            ? splitter.previousElementSibling
            : prev) as HTMLElement | null) ||
          (doc.getElementById("zotero-items-pane") as HTMLElement | null);
      const nextSib = itemPaneEl.nextElementSibling as HTMLElement | null;
      const sidenav = activeLibView
        ? activeLibView.getElement?.("zotero-item-pane-sidenav") ||
          (nextSib && nextSib.localName !== "splitter" ? nextSib : null) ||
          (activeLibView.querySelector?.(
            ".zotero-item-pane-sidenav",
          ) as HTMLElement | null)
        : (doc.getElementById(
            "zotero-item-pane-sidenav",
          ) as HTMLElement | null) ||
          (nextSib && nextSib.localName !== "splitter" ? nextSib : null);

      const parent = itemPaneEl.parentElement as HTMLElement | null;
      let isHorizontal = false;
      if (parent && leftNeighbor) {
        try {
          const cs = win.getComputedStyle(parent);
          const display = cs?.display || "";
          const flexDir = cs?.flexDirection || "";
          isHorizontal =
            (display.includes("flex") &&
              (flexDir === "row" || flexDir === "row-reverse")) ||
            parent.localName === "hbox" ||
            parent.getAttribute("orient") === "horizontal";
        } catch {
          isHorizontal = parent.localName === "hbox";
        }
      }

      if (isHorizontal && leftNeighbor) {
        const candidates = [splitter, itemPaneEl, sidenav];
        const { rightOffset } = measureRightEdgeSpan(win, candidates);
        const watchEls = [
          deck,
          leftNeighbor,
          splitter,
          itemPaneEl,
          sidenav,
        ].filter((e): e is HTMLElement => Boolean(e));
        return {
          gapTarget: leftNeighbor,
          top,
          rightOffset,
          watchEls,
        };
      }
    }
  }

  // Reader tabs (and fallback): keep ZoteroContextPane untouched on the far right.
  const zcp = (win as any).ZoteroContextPane as
    { sidenav?: HTMLElement; splitter?: HTMLElement } | undefined;
  const ctxSplitter =
    zcp?.splitter ||
    (doc.getElementById("zotero-context-splitter") as HTMLElement | null);
  const ctxPane =
    (doc.querySelector("context-pane") as HTMLElement | null) ||
    (doc.getElementById("zotero-context-pane") as HTMLElement | null) ||
    (ctxSplitter?.nextElementSibling as HTMLElement | null);
  const ctxSidenav =
    zcp?.sidenav ||
    (ctxPane?.querySelector?.("item-pane-sidenav") as HTMLElement | null) ||
    (doc.getElementById("zotero-context-pane-sidenav") as HTMLElement | null);
  const ctxNext = ctxPane?.nextElementSibling as HTMLElement | null;
  const candidates = [ctxSplitter, ctxPane, ctxSidenav, ctxNext];
  const { rightOffset } = measureRightEdgeSpan(win, candidates);
  const watchEls = [deck, ctxSplitter, ctxPane, ctxSidenav, ctxNext].filter(
    (e): e is HTMLElement => Boolean(e),
  );
  return {
    gapTarget: deck,
    top,
    rightOffset,
    watchEls,
  };
}

function mainWindowForEvent(event: Event): _ZoteroTypes.MainWindow | undefined {
  const view = (event as KeyboardEvent).view;
  return (
    Zotero.getMainWindows().find((win) => win === view || win === view?.top) ||
    getFocusedMainWindow()
  );
}

class GlobalAgentController {
  private windows = new Map<Window, WindowHostState>();
  private menuIDs: string[] = [];
  private notifierID?: string;
  private keyboardOwner?: ZToolkit;
  private handledKeys = new WeakSet<Event>();

  init() {
    this.registerMenuManagerMenus();
    this.notifierID = Zotero.Notifier.registerObserver(
      {
        notify: (_event: string, type: string) => {
          if (type === "tab") {
            for (const state of this.windows.values()) {
              this.refreshLiveView(state);
              if (state.mode === "dock") {
                this.syncDockGeometry(state, false);
                state.win.requestAnimationFrame(() => {
                  if (state.mode === "dock")
                    this.syncDockGeometry(state, false);
                });
                state.win.setTimeout(() => {
                  if (state.mode === "dock")
                    this.syncDockGeometry(state, false);
                }, 80);
              }
            }
          }
        },
      },
      ["tab"],
      `${config.addonRef}-global-agent`,
    );
  }

  dispose() {
    if (this.notifierID) {
      Zotero.Notifier.unregisterObserver(this.notifierID);
      this.notifierID = undefined;
    }
    for (const id of this.menuIDs.splice(0)) {
      try {
        Zotero.MenuManager?.unregisterMenu(id);
      } catch {
        // Ignore teardown errors.
      }
    }
    this.keyboardOwner?.Keyboard.unregister(this.onKeyboard);
    this.keyboardOwner = undefined;
    for (const win of [...this.windows.keys()]) {
      this.unregister(win);
    }
  }

  register(win: _ZoteroTypes.MainWindow) {
    if (this.windows.has(win)) return;
    ensureStylesheet(win);
    this.bindKeyboard();

    // Remove any leftover legacy Library toolbar button from earlier builds.
    win.document.getElementById(LEGACY_TOOLBAR_BTN_ID)?.remove();

    const initialLive = resolveLiveView(win);
    const state: WindowHostState = {
      win,
      mode: "closed",
      activeConvoKey: GLOBAL_CONVERSATION_KEY,
      followLive: true,
      sharedDraft: { text: "", items: [] },
      liveView: initialLive,
      liveKey: liveViewFingerprint(initialLive),
      liveListeners: new Set(),
      draggingDock: false,
      dispatchingResize: false,
      observedEls: new Set(),
      libraryViewCleanups: new Map(),
      railApplied: { hosts: [], hidden: [] },
      cleanups: [],
    };
    this.windows.set(win, state);

    const onWinKeydown = (ev: KeyboardEvent) =>
      this.onKeyboard(ev, { type: "keydown" });
    win.addEventListener("keydown", onWinKeydown);
    state.cleanups.push(() => win.removeEventListener("keydown", onWinKeydown));

    this.mountGlobalToggleButton(state);
    if (!this.menuIDs.length) {
      this.registerContextMenus(state);
    }
    this.watchLiveSelections(state);
    this.watchWindowLayout(state);

    // Preload unified global conversation file in background so first open is instant.
    void conversations.ensureLoaded(
      GLOBAL_CONVERSATION_KEY,
      getString("agent-window-title"),
    );

    // Restore last open/collapsed state across Zotero restarts.
    if (getPref("workspace.open") === true) {
      win.requestAnimationFrame(() => {
        if (this.windows.get(win) === state && state.mode === "closed") {
          this.openDock(state, false);
        }
      });
    }
  }

  onLibraryViewLoad(
    win: _ZoteroTypes.MainWindow,
    libraryView: ZoteroLibraryView,
  ) {
    const state = this.windows.get(win);
    if (!state || !libraryView) return;

    state.libraryViewCleanups.get(libraryView)?.();
    const itemTree =
      libraryView.getElement?.("zotero-items-tree") ||
      (libraryView.querySelector?.(".zotero-items-tree") as HTMLElement | null);
    const colTree =
      libraryView.getElement?.("zotero-collections-tree") ||
      (libraryView.querySelector?.(
        ".zotero-collections-tree",
      ) as HTMLElement | null);
    const cleanup = this.bindSelectionTrees(state, [itemTree, colTree]);
    state.libraryViewCleanups.set(libraryView, cleanup);

    if (!state.toggleBtn?.isConnected) {
      this.mountGlobalToggleButton(state);
    }
    this.refreshLiveView(state);
    if (state.mode === "dock") {
      this.syncDockGeometry(state, false);
      state.win.requestAnimationFrame(() => {
        if (state.mode === "dock") this.syncDockGeometry(state, false);
      });
    }
  }

  onLibraryViewUnload(win: Window, libraryView: ZoteroLibraryView) {
    const state = this.windows.get(win);
    if (!state || !libraryView) return;

    const cleanup = state.libraryViewCleanups.get(libraryView);
    if (cleanup) {
      state.libraryViewCleanups.delete(libraryView);
      try {
        cleanup();
      } catch {
        // Ignore teardown errors.
      }
    }

    for (const el of [...state.observedEls]) {
      if (el === libraryView || libraryView.contains?.(el)) {
        try {
          state.resizeObserver?.unobserve(el);
        } catch {
          // Ignore unobserve failures.
        }
        state.observedEls.delete(el);
      }
    }
    if (
      state.dockGapTarget &&
      (state.dockGapTarget === libraryView ||
        libraryView.contains?.(state.dockGapTarget))
    ) {
      this.clearGapTarget(state.dockGapTarget);
      state.dockGapTarget = undefined;
    }

    this.refreshLiveView(state);
    if (state.mode === "dock") {
      this.scheduleGeometrySync(state);
    }
  }

  unregister(win: Window) {
    const state = this.windows.get(win);
    if (!state) return;
    this.windows.delete(win);

    if (state.geometryFrame) {
      win.cancelAnimationFrame(state.geometryFrame);
      state.geometryFrame = undefined;
    }
    if (state.pagePollTimer) {
      win.clearInterval(state.pagePollTimer);
      state.pagePollTimer = undefined;
    }
    state.resizeObserver?.disconnect();
    state.resizeObserver = undefined;
    state.mutationObserver?.disconnect();
    state.mutationObserver = undefined;
    state.observedEls.clear();

    for (const fn of state.libraryViewCleanups.values()) {
      try {
        fn();
      } catch {
        // Ignore teardown errors.
      }
    }
    state.libraryViewCleanups.clear();

    for (const fn of state.cleanups) {
      try {
        fn();
      } catch {
        // Ignore teardown errors.
      }
    }
    state.cleanups = [];

    this.clearDockLayout(state);
    this.clearContextPaneRail(state);
    syncReaderContextToggleRelocation(win, false);
    state.dockView?.dispose();
    state.dockEl?.remove();

    state.toggleBtn?.remove();
    win.document.getElementById(GLOBAL_BTN_ID)?.remove();
    win.document.getElementById(LEGACY_CTX_BTN_ID)?.remove();
    win.document.getElementById(LEGACY_TOOLBAR_BTN_ID)?.remove();
    win.document.getElementById(DOCK_ID)?.remove();
  }

  /** Toggle global Glossa split pane (called by titlebar button & Ctrl+/). */
  toggle(win: _ZoteroTypes.MainWindow | undefined = getFocusedMainWindow()) {
    const state = win ? this.windows.get(win) : undefined;
    if (!state) return;
    if (state.mode === "closed") {
      this.openDock(state, true);
      return;
    }
    this.closeDock(state);
  }

  /** Ensure Glossa split pane is open & visible. */
  reveal(win: _ZoteroTypes.MainWindow | undefined = getFocusedMainWindow()) {
    const state = win ? this.windows.get(win) : undefined;
    if (!state) return;
    if (state.mode === "closed") {
      this.openDock(state, true);
      return;
    }
    state.dockView?.focus();
  }

  /**
   * Append a PDF text/figure/table/equation excerpt with source paper
   * attribution straight into the active unified Glossa window.
   */
  addContextFromReader(
    target: Target,
    item: ContextItemInput,
    reader?: _ZoteroTypes.ReaderInstance,
  ): boolean {
    const readerWin = (reader as any)?._iframeWindow?.top as Window | undefined;
    const mainWin =
      Zotero.getMainWindows().find((w) => w === readerWin) ||
      getFocusedMainWindow();
    const state = mainWin ? this.windows.get(mainWin) : undefined;
    if (!state) return false;

    const enriched: ContextItemInput = {
      ...item,
      sourceKey: item.sourceKey || target.key,
      sourceTitle: item.sourceTitle || target.label,
    };

    this.reveal(mainWin);
    const activeView = this.getActiveView(state);
    if (activeView) {
      return activeView.addContext(enriched, true);
    }
    // Window/tab may still be initializing asynchronously; stage into sharedDraft.
    const res = addContextItem(state.sharedDraft.items, enriched);
    if (res.added) {
      state.sharedDraft = {
        text: state.sharedDraft.text,
        items: res.items,
      };
    }
    return res.added || res.duplicate;
  }

  /** Passively offer a PDF selection without stealing focus. */
  offerSelection(
    target: Target,
    selection: string,
    page?: number,
    focus = false,
    reader?: _ZoteroTypes.ReaderInstance,
  ) {
    const quoted = selection.replace(/\s+/g, " ").trim();
    if (!quoted) return;
    if (focus) {
      this.addContextFromReader(
        target,
        { kind: "text", text: quoted, page },
        reader,
      );
    }
  }

  // ---- keyboard shortcut (Ctrl+/)

  private bindKeyboard() {
    if (this.keyboardOwner === ztoolkit) return;
    this.keyboardOwner?.Keyboard.unregister(this.onKeyboard);
    ztoolkit.Keyboard.register(this.onKeyboard);
    this.keyboardOwner = ztoolkit;
  }

  private onKeyboard = (event: KeyboardEvent, options: { type: string }) => {
    if (options.type !== "keydown" || this.handledKeys.has(event)) return;
    const accel = event.ctrlKey || event.metaKey;
    if (!accel || event.altKey || event.key !== "/") return;
    this.handledKeys.add(event);
    event.preventDefault();
    event.stopPropagation();
    this.toggle(mainWindowForEvent(event));
  };

  // ---- top-right title/tab bar entry button

  private mountGlobalToggleButton(state: WindowHostState) {
    const doc = state.win.document;
    doc.getElementById(GLOBAL_BTN_ID)?.remove();
    doc.getElementById(LEGACY_CTX_BTN_ID)?.remove();

    const createButton = (): HTMLButtonElement => {
      const btn = doc.createElementNS(HTML, "button") as HTMLButtonElement;
      btn.id = GLOBAL_BTN_ID;
      btn.type = "button";
      btn.className = "glossa-global-tb-btn";
      btn.title = getString("global-toggle-tip");
      btn.setAttribute("aria-label", getString("global-toggle-tip"));
      btn.setAttribute("aria-pressed", "false");

      const img = doc.createElementNS(HTML, "img") as HTMLImageElement;
      img.src = ICON;
      img.alt = "";
      img.className = "glossa-global-tb-icon";
      const label = doc.createElementNS(HTML, "span") as HTMLSpanElement;
      label.textContent = "Glossa";
      btn.append(img, label);
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this.toggle(state.win);
      });
      return btn;
    };

    const insertIntoBar = (): boolean => {
      if (doc.getElementById(GLOBAL_BTN_ID)) return true;
      const syncBtn = doc.getElementById("zotero-tb-sync");
      if (syncBtn?.parentElement) {
        const btn = createButton();
        syncBtn.parentElement.insertBefore(btn, syncBtn.nextSibling);
        state.toggleBtn = btn;
        this.syncToggleButton(state);
        return true;
      }
      const fallbackHost =
        doc.getElementById("zotero-title-bar") ||
        doc.getElementById("tab-bar-container") ||
        doc.getElementById("zotero-items-toolbar");
      if (fallbackHost) {
        const btn = createButton();
        fallbackHost.append(btn);
        state.toggleBtn = btn;
        this.syncToggleButton(state);
        return true;
      }
      return false;
    };

    if (!insertIntoBar()) {
      state.win.requestAnimationFrame(() => {
        if (this.windows.get(state.win) === state) insertIntoBar();
      });
    }
  }

  private syncToggleButton(state: WindowHostState) {
    const btn = state.toggleBtn;
    if (btn) {
      const active = state.mode !== "closed";
      btn.classList.toggle("glossa-tb-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  }

  /**
   * Keep Zotero's native far-right 38px vertical icon strip (`sidenav`) visible
   * on PDF tabs even when `ZoteroContextPane` is collapsed — matching the main
   * Library tab's collapsed sidebar appearance — using purely reversible CSS
   * classes without mutating Zotero's DOM tree or attributes.
   */
  private clearContextPaneRail(state: WindowHostState) {
    const applied = state.railApplied;
    applied.clickCleanup?.();
    applied.clickCleanup = undefined;
    for (const el of applied.hosts) {
      el.classList.remove("glossa-ctx-rail-host", "glossa-ctx-rail-unhide");
    }
    for (const el of applied.hidden) {
      el.classList.remove("glossa-ctx-rail-hide");
    }
    if (applied.sidenav) {
      applied.sidenav.classList.remove(
        "glossa-ctx-rail-sidenav",
        "glossa-ctx-rail-unhide",
      );
    }
    applied.hosts = [];
    applied.hidden = [];
    applied.sidenav = undefined;
  }

  private syncContextPaneRail(state: WindowHostState) {
    const win = state.win;
    const tabs = (win as any).Zotero_Tabs as
      { selectedType?: string } | undefined;
    const dockOpen = state.mode === "dock";
    const isReader = tabs?.selectedType === "reader";
    const zcp = (win as any).ZoteroContextPane as
      | {
          collapsed?: boolean;
          sidenav?: HTMLElement;
          togglePane?: () => void;
        }
      | undefined;
    const isCollapsed = Boolean(zcp?.collapsed);
    const ctxPane =
      (win.document.querySelector("context-pane") as HTMLElement | null) ||
      (win.document.getElementById(
        "zotero-context-pane",
      ) as HTMLElement | null);
    const sidenav =
      zcp?.sidenav ||
      (ctxPane?.querySelector?.("item-pane-sidenav") as HTMLElement | null) ||
      (win.document.getElementById(
        "zotero-context-pane-sidenav",
      ) as HTMLElement | null);

    if (
      !dockOpen ||
      !isReader ||
      !isCollapsed ||
      !sidenav ||
      !sidenav.isConnected
    ) {
      if (
        state.railApplied.sidenav ||
        state.railApplied.hosts.length ||
        state.railApplied.hidden.length
      ) {
        this.clearContextPaneRail(state);
      }
      syncReaderContextToggleRelocation(win, dockOpen);
      return;
    }

    // Already applied to the exact same sidenav element.
    if (state.railApplied.sidenav === sidenav) {
      syncReaderContextToggleRelocation(win, dockOpen);
      return;
    }

    this.clearContextPaneRail(state);
    const doc = win.document;
    const deck = getTabDeck(win);

    // Walk up from `sidenav` until right below the shared horizontal shell
    // holding `deck` (so we never touch the outer window/tab shell).
    const hosts: HTMLElement[] = [];
    const hidden: HTMLElement[] = [];
    let childInChain: HTMLElement = sidenav;
    let cur = sidenav.parentElement as HTMLElement | null;
    while (
      cur &&
      cur !== doc.documentElement &&
      cur !== doc.body &&
      (!deck || !cur.contains(deck))
    ) {
      hosts.push(cur);
      for (const sib of Array.from(cur.children) as HTMLElement[]) {
        if (sib !== childInChain) hidden.push(sib);
      }
      childInChain = cur;
      cur = cur.parentElement as HTMLElement | null;
    }

    // Apply reversible CSS classes (only override `display` when computed `none`).
    for (const host of hosts) {
      const wasNone = win.getComputedStyle(host)?.display === "none";
      host.classList.add("glossa-ctx-rail-host");
      if (wasNone) host.classList.add("glossa-ctx-rail-unhide");
    }
    for (const h of hidden) {
      h.classList.add("glossa-ctx-rail-hide");
    }
    const navWasNone = win.getComputedStyle(sidenav)?.display === "none";
    sidenav.classList.add("glossa-ctx-rail-sidenav");
    if (navWasNone) sidenav.classList.add("glossa-ctx-rail-unhide");

    // Ensure clicking any section icon on the kept collapsed rail expands
    // ZoteroContextPane cleanly (just like clicking icons on the Library tab).
    const onRailClick = (ev: MouseEvent) => {
      const target = ev.target as Element | null;
      if (!target?.closest?.("button, toolbarbutton, [role='tab'], .btn")) {
        return;
      }
      win.setTimeout(() => {
        if (zcp?.collapsed) {
          try {
            zcp.togglePane?.();
          } catch {
            // Ignore toggle errors.
          }
        }
        this.scheduleGeometrySync(state);
      }, 0);
    };
    sidenav.addEventListener("click", onRailClick, false);

    state.railApplied = {
      hosts,
      hidden,
      sidenav,
      clickCleanup: () =>
        sidenav.removeEventListener("click", onRailClick, false),
    };
    syncReaderContextToggleRelocation(win, dockOpen);
  }

  // ---- real non-overlapping global rightmost split dock

  private openDock(state: WindowHostState, focusInput: boolean) {
    const doc = state.win.document;
    let dock = state.dockEl;
    if (!dock || !dock.isConnected) {
      dock = doc.createElementNS(HTML, "div") as HTMLDivElement;
      dock.id = DOCK_ID;
      dock.className = "glossa-global-dock";

      const resizer = doc.createElementNS(HTML, "div") as HTMLDivElement;
      resizer.className = "glossa-dock-resizer";
      resizer.title = getString("workspace-resize-tip");
      this.bindDockResizer(state, resizer, dock);

      const chatHost = doc.createElementNS(HTML, "div") as HTMLDivElement;
      chatHost.className = "glossa-dock-chat-host";

      dock.append(resizer, chatHost);
      (doc.documentElement || doc.body)?.append(dock);
      state.dockEl = dock;
      state.dockView = new ChatView(state.win, chatHost, {
        board: true,
        globalHost: this.createHost(state),
        onEscape: () => this.closeDock(state),
      });
    }

    state.mode = "dock";
    this.applyDockLayout(state, readDockWidth(state.win), true);
    this.syncToggleButton(state);
    this.ensurePagePolling(state);
    setPref("workspace.open", true);
    this.refreshLiveView(state);
    state.dockView?.syncFromGlobalHost();
    if (focusInput) state.dockView?.focus();
  }

  private closeDock(state: WindowHostState) {
    if (state.mode !== "dock") return;
    state.mode = "closed";
    this.clearDockLayout(state);
    this.syncToggleButton(state);
    this.stopPagePolling(state);
    setPref("workspace.open", false);
  }

  private clearGapTarget(target: HTMLElement | undefined) {
    if (!target) return;
    target.style.removeProperty("margin-inline-end");
    target.style.removeProperty("min-width");
  }

  private clampDockWidthForSpace(
    win: Window,
    requested: number,
    rightOffset: number,
  ): number {
    const winW = win.innerWidth || 1280;
    const maxByRatio = Math.floor(winW * MAX_DOCK_WIDTH_RATIO);
    const maxByLeftSpace = Math.max(MIN_DOCK_WIDTH, winW - rightOffset - 260);
    const maxW = Math.max(MIN_DOCK_WIDTH, Math.min(maxByRatio, maxByLeftSpace));
    return Math.max(MIN_DOCK_WIDTH, Math.min(maxW, Math.round(requested)));
  }

  private syncDockGeometry(state: WindowHostState, notifyResize: boolean) {
    if (state.mode !== "dock") return;
    this.applyDockLayout(state, readDockWidth(state.win), notifyResize);
  }

  private scheduleGeometrySync(state: WindowHostState) {
    if (state.mode !== "dock" || state.draggingDock || state.geometryFrame)
      return;
    state.geometryFrame = state.win.requestAnimationFrame(() => {
      state.geometryFrame = undefined;
      if (state.mode === "dock") {
        this.syncDockGeometry(state, false);
      }
    });
  }

  private syncObservedElements(
    state: WindowHostState,
    watchEls: HTMLElement[],
  ) {
    const ro = state.resizeObserver;
    const mo = state.mutationObserver;
    for (const el of watchEls) {
      if (state.observedEls.has(el)) continue;
      state.observedEls.add(el);
      try {
        ro?.observe(el);
      } catch {
        // Ignore unobservable nodes.
      }
      try {
        mo?.observe(el, {
          attributes: true,
          attributeFilter: ["collapsed", "hidden", "style", "width"],
        });
      } catch {
        // Ignore unobservable nodes.
      }
    }
  }

  private applyDockLayout(
    state: WindowHostState,
    requestedWidth: number,
    notifyResize: boolean,
  ) {
    const dock = state.dockEl;
    if (!dock) return;

    // Ensure the collapsed reader sidenav rail is visible BEFORE measuring
    // `rightOffset`, so Glossa parks flush against the 38px rail in one pass.
    this.syncContextPaneRail(state);

    const geom = resolveDockGeometry(state.win);
    const width = this.clampDockWidthForSpace(
      state.win,
      requestedWidth,
      geom.rightOffset,
    );

    // If switching between Library (#zotero-items-pane) and PDF (deck), release
    // the previous gap target cleanly before carving space on the new one.
    if (state.dockGapTarget && state.dockGapTarget !== geom.gapTarget) {
      this.clearGapTarget(state.dockGapTarget);
    }
    state.dockGapTarget = geom.gapTarget || undefined;
    if (geom.gapTarget) {
      geom.gapTarget.style.setProperty(
        "margin-inline-end",
        `${width}px`,
        "important",
      );
      geom.gapTarget.style.setProperty("min-width", "0", "important");
    }

    dock.style.top = `${geom.top}px`;
    dock.style.right = `${geom.rightOffset}px`;
    dock.style.width = `${width}px`;
    dock.hidden = false;

    this.syncObservedElements(state, geom.watchEls);
    if (notifyResize) this.dispatchLayoutResize(state);
  }

  private clearDockLayout(state: WindowHostState) {
    if (state.dockEl) state.dockEl.hidden = true;
    this.clearGapTarget(state.dockGapTarget);
    state.dockGapTarget = undefined;
    this.clearContextPaneRail(state);
    syncReaderContextToggleRelocation(state.win, false);
    this.dispatchLayoutResize(state);
  }

  private dispatchLayoutResize(state: WindowHostState) {
    if (state.dispatchingResize) return;
    state.win.requestAnimationFrame(() => {
      if (this.windows.get(state.win) !== state) return;
      state.dispatchingResize = true;
      try {
        state.win.dispatchEvent(new state.win.Event("resize"));
      } finally {
        state.dispatchingResize = false;
      }
    });
  }

  private bindDockResizer(
    state: WindowHostState,
    resizer: HTMLDivElement,
    dock: HTMLDivElement,
  ) {
    let dragging = false;
    let startX = 0;
    let startWidth = 0;
    let pendingWidth = 0;
    let appliedWidth = 0;
    let dragRaf = 0;
    let frozenRightOffset = 0;
    let frozenGapTarget: HTMLElement | undefined;
    let shield: HTMLDivElement | undefined;

    const flushWidth = () => {
      dragRaf = 0;
      if (!dragging || pendingWidth === appliedWidth) return;
      appliedWidth = pendingWidth;
      if (frozenGapTarget) {
        frozenGapTarget.style.setProperty(
          "margin-inline-end",
          `${appliedWidth}px`,
          "important",
        );
      }
      dock.style.width = `${appliedWidth}px`;
    };

    const onMove = (ev: MouseEvent) => {
      if (!dragging) return;
      ev.preventDefault();
      const raw = Math.round(startWidth + (startX - ev.clientX));
      const clamped = this.clampDockWidthForSpace(
        state.win,
        raw,
        frozenRightOffset,
      );
      if (clamped === pendingWidth) return;
      pendingWidth = clamped;
      if (!dragRaf) {
        dragRaf = state.win.requestAnimationFrame(flushWidth);
      }
    };

    const finishDrag = () => {
      if (!dragging) return;
      dragging = false;
      state.draggingDock = false;
      if (dragRaf) {
        state.win.cancelAnimationFrame(dragRaf);
        dragRaf = 0;
      }
      if (pendingWidth >= MIN_DOCK_WIDTH && pendingWidth !== appliedWidth) {
        appliedWidth = pendingWidth;
        if (frozenGapTarget) {
          frozenGapTarget.style.setProperty(
            "margin-inline-end",
            `${appliedWidth}px`,
            "important",
          );
        }
        dock.style.width = `${appliedWidth}px`;
      }
      shield?.remove();
      shield = undefined;
      dock.classList.remove("glossa-resizing");
      state.win.removeEventListener("mousemove", onMove, true);
      state.win.removeEventListener("mouseup", finishDrag, true);
      state.win.removeEventListener("blur", finishDrag);
      const finalWidth = Math.round(
        appliedWidth || dock.getBoundingClientRect().width,
      );
      if (finalWidth >= MIN_DOCK_WIDTH) {
        setPref("workspace.width", finalWidth);
      }
      this.applyDockLayout(state, finalWidth, true);
    };

    resizer.addEventListener("mousedown", (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const geom = resolveDockGeometry(state.win);
      dragging = true;
      state.draggingDock = true;
      startX = ev.clientX;
      startWidth = Math.round(dock.getBoundingClientRect().width);
      pendingWidth = startWidth;
      appliedWidth = startWidth;
      frozenRightOffset = geom.rightOffset;
      frozenGapTarget = geom.gapTarget || state.dockGapTarget;

      // Full-window transparent shield prevents OOP PDF <browser> iframes from
      // swallowing mousemove events or flickering cursor/hover states.
      const doc = state.win.document;
      shield = doc.createElementNS(HTML, "div") as HTMLDivElement;
      shield.className = "glossa-drag-shield";
      (doc.documentElement || doc.body)?.append(shield);

      dock.classList.add("glossa-resizing");
      state.win.addEventListener("mousemove", onMove, true);
      state.win.addEventListener("mouseup", finishDrag, true);
      state.win.addEventListener("blur", finishDrag);
    });
  }

  private watchWindowLayout(state: WindowHostState) {
    const onResize = () => {
      if (state.dispatchingResize || state.mode !== "dock") return;
      this.scheduleGeometrySync(state);
    };
    state.win.addEventListener("resize", onResize);
    state.cleanups.push(() =>
      state.win.removeEventListener("resize", onResize),
    );

    if (typeof (state.win as any).ResizeObserver === "function") {
      const RO = (state.win as any).ResizeObserver as typeof ResizeObserver;
      state.resizeObserver = new RO(() => {
        if (state.dispatchingResize || state.mode !== "dock") return;
        this.scheduleGeometrySync(state);
      });
    }
    if (typeof (state.win as any).MutationObserver === "function") {
      const MO = (state.win as any).MutationObserver as typeof MutationObserver;
      state.mutationObserver = new MO(() => {
        if (state.dispatchingResize || state.mode !== "dock") return;
        this.scheduleGeometrySync(state);
      });
    }
  }

  // ---- GlobalAgentHost bridge into ChatView

  private createHost(state: WindowHostState): GlobalAgentHost {
    return {
      getLiveView: () => state.liveView,
      subscribeLiveView: (listener) => {
        state.liveListeners.add(listener);
        return () => state.liveListeners.delete(listener);
      },
      getQuickScopeOptions: () => {
        const { collections, libraries } = currentSelectedTreeScopes(state.win);
        const library = libraries[0] || currentLibraryRef(state.win);
        const allLibraries = listAllLibraries();
        return {
          selectedItems: currentSelectedRegularItems(state.win),
          collections,
          collection: collections[0],
          library,
          allLibraries: allLibraries.length ? allLibraries : [library],
        };
      },
      getFollowLive: () => state.followLive,
      setFollowLive: (follow) => {
        state.followLive = follow;
      },
      getSharedDraft: () => ({
        text: state.sharedDraft.text,
        items: [...state.sharedDraft.items],
      }),
      setSharedDraft: (text, items) => {
        state.sharedDraft = { text, items: [...items] };
      },
      getActiveConvoKey: () => state.activeConvoKey,
      setActiveConvoKey: (key) => {
        state.activeConvoKey = key || GLOBAL_CONVERSATION_KEY;
      },
      onClose: () => this.closeDock(state),
    };
  }

  private getActiveView(state: WindowHostState): ChatView | undefined {
    return state.mode === "dock" ? state.dockView : undefined;
  }

  // ---- live Zotero view observation

  private bindSelectionTrees(
    state: WindowHostState,
    trees: Array<HTMLElement | null | undefined>,
  ): () => void {
    const scheduleRefresh = state.scheduleLiveRefresh;
    if (!scheduleRefresh) return () => {};
    const events = ["select", "mouseup", "keyup"] as const;
    const bound: HTMLElement[] = [];
    for (const el of trees) {
      if (!el) continue;
      bound.push(el);
      for (const ev of events) {
        el.addEventListener(ev, scheduleRefresh);
      }
    }
    return () => {
      for (const el of bound) {
        for (const ev of events) {
          el.removeEventListener(ev, scheduleRefresh);
        }
      }
    };
  }

  private watchLiveSelections(state: WindowHostState) {
    const doc = state.win.document;
    let timer: number | undefined;
    const scheduleRefresh = () => {
      if (timer !== undefined) state.win.clearTimeout(timer);
      timer = state.win.setTimeout(() => {
        timer = undefined;
        this.refreshLiveView(state);
      }, 90);
    };
    state.scheduleLiveRefresh = scheduleRefresh;

    const itemTree = doc.getElementById("zotero-items-tree");
    const colTree = doc.getElementById("zotero-collections-tree");
    // On Zotero 7–10 the trees live directly in the main window document.
    // On Zotero 11 each `<library-view>` binds its own trees in `onLibraryViewLoad`.
    const legacyTrees = [itemTree, colTree].filter((el): el is HTMLElement =>
      Boolean(el && !el.closest?.("library-view")),
    );
    const unbindLegacy = this.bindSelectionTrees(state, legacyTrees);
    state.cleanups.push(unbindLegacy);
    state.cleanups.push(() => {
      if (timer !== undefined) state.win.clearTimeout(timer);
    });
  }

  private ensurePagePolling(state: WindowHostState) {
    if (state.pagePollTimer) return;
    state.pagePollTimer = state.win.setInterval(() => {
      if (state.mode === "closed") return;
      const tabs = (state.win as any).Zotero_Tabs as
        { selectedType?: string } | undefined;
      if (tabs?.selectedType === "reader") {
        this.refreshLiveView(state);
      }
    }, 1000);
  }

  private stopPagePolling(state: WindowHostState) {
    if (!state.pagePollTimer) return;
    state.win.clearInterval(state.pagePollTimer);
    state.pagePollTimer = undefined;
  }

  private refreshLiveView(state: WindowHostState) {
    const next = resolveLiveView(state.win);
    const key = liveViewFingerprint(next);
    if (key === state.liveKey) return;
    state.liveView = next;
    state.liveKey = key;
    for (const listener of [...state.liveListeners]) {
      try {
        listener();
      } catch (error) {
        ztoolkit.log("[Glossa] live view listener failed", error);
      }
    }
  }

  // ---- Library right-click context menus

  private stateForMenuEvent(
    event: Event,
    context?: _ZoteroTypes.MenuManager.LibraryMenuContext,
  ): WindowHostState | undefined {
    const candidates = [
      (event as any)?.view,
      (context?.menuElem as any)?.ownerDocument?.defaultView,
      (event?.target as any)?.ownerDocument?.defaultView,
      getFocusedMainWindow(),
    ];
    for (const candidate of candidates) {
      if (candidate && this.windows.has(candidate as Window)) {
        return this.windows.get(candidate as Window);
      }
    }
    return this.windows.values().next().value;
  }

  private resolveMenuRegularItems(
    state: WindowHostState | undefined,
    contextItems?: Zotero.Item[],
  ): ScopeItemRef[] {
    if (contextItems?.length) {
      return regularItemsToScopeRefs(contextItems);
    }
    return state ? currentSelectedRegularItems(state.win) : [];
  }

  private resolveMenuCollections(
    state: WindowHostState | undefined,
    row?: _ZoteroTypes.MenuManager.LibraryMenuContext["collectionTreeRow"],
  ): PinnedCollectionRef[] {
    const fromRow =
      row?.isCollection?.() || (row as any)?.type === "collection"
        ? (row?.ref as Zotero.Collection | undefined)
        : undefined;
    const selected = state
      ? currentSelectedTreeScopes(state.win).collections
      : [];
    if (fromRow?.key && fromRow.libraryID) {
      const ref = collectionToRef(fromRow);
      if (
        selected.some(
          (c) =>
            c.libraryID === ref.libraryID &&
            c.collectionKey === ref.collectionKey,
        )
      ) {
        return selected;
      }
      return [ref];
    }
    return selected;
  }

  private registerMenuManagerMenus() {
    if (this.menuIDs.length || !Zotero.MenuManager?.registerMenu) return;

    const itemMenuId = `${config.addonRef}-workspace-item`;
    try {
      Zotero.MenuManager.registerMenu({
        menuID: itemMenuId,
        pluginID: config.addonID,
        target: "main/library/item",
        menus: [
          {
            menuType: "menuitem",
            onShowing: (
              event: Event,
              context: _ZoteroTypes.MenuManager.LibraryMenuContext,
            ) => {
              const state = this.stateForMenuEvent(event, context);
              const show =
                this.resolveMenuRegularItems(state, context.items).length > 0;
              context.menuElem.setAttribute(
                "label",
                getString("workspace-menu-pin-items"),
              );
              if (typeof (context as any).setVisible === "function") {
                (context as any).setVisible(show);
              } else {
                context.setEnabled(show);
              }
            },
            onCommand: (
              event: Event,
              context: _ZoteroTypes.MenuManager.LibraryMenuContext,
            ) => {
              const state = this.stateForMenuEvent(event, context);
              const items = this.resolveMenuRegularItems(state, context.items);
              if (!state || !items.length) return;
              void this.pinItemsFromMenu(state, items, false);
            },
          },
          {
            menuType: "menuitem",
            onShowing: (
              event: Event,
              context: _ZoteroTypes.MenuManager.LibraryMenuContext,
            ) => {
              const state = this.stateForMenuEvent(event, context);
              const show =
                this.resolveMenuRegularItems(state, context.items).length > 0;
              context.menuElem.setAttribute(
                "label",
                getString("workspace-menu-new-items"),
              );
              if (typeof (context as any).setVisible === "function") {
                (context as any).setVisible(show);
              } else {
                context.setEnabled(show);
              }
            },
            onCommand: (
              event: Event,
              context: _ZoteroTypes.MenuManager.LibraryMenuContext,
            ) => {
              const state = this.stateForMenuEvent(event, context);
              const items = this.resolveMenuRegularItems(state, context.items);
              if (!state || !items.length) return;
              void this.pinItemsFromMenu(state, items, true);
            },
          },
        ],
      });
      this.menuIDs.push(itemMenuId);
    } catch (error) {
      ztoolkit.log(
        "[Glossa] workspace item MenuManager register failed",
        error,
      );
    }

    const colMenuId = `${config.addonRef}-workspace-collection`;
    try {
      Zotero.MenuManager.registerMenu({
        menuID: colMenuId,
        pluginID: config.addonID,
        target: "main/library/collection",
        menus: [
          {
            menuType: "menuitem",
            onShowing: (
              event: Event,
              context: _ZoteroTypes.MenuManager.LibraryMenuContext,
            ) => {
              const state = this.stateForMenuEvent(event, context);
              const show =
                this.resolveMenuCollections(state, context.collectionTreeRow)
                  .length > 0;
              context.menuElem.setAttribute(
                "label",
                getString("workspace-menu-pin-collection"),
              );
              if (typeof (context as any).setVisible === "function") {
                (context as any).setVisible(show);
              } else {
                context.setEnabled(show);
              }
            },
            onCommand: (
              event: Event,
              context: _ZoteroTypes.MenuManager.LibraryMenuContext,
            ) => {
              const state = this.stateForMenuEvent(event, context);
              const cols = this.resolveMenuCollections(
                state,
                context.collectionTreeRow,
              );
              if (!state || !cols.length) return;
              void this.pinCollectionsFromMenu(state, cols);
            },
          },
        ],
      });
      this.menuIDs.push(colMenuId);
    } catch (error) {
      ztoolkit.log(
        "[Glossa] workspace collection MenuManager register failed",
        error,
      );
    }
  }

  private registerContextMenus(state: WindowHostState) {
    const doc = state.win.document;

    const itemMenu = doc.getElementById("zotero-itemmenu");
    if (itemMenu) {
      const sepId = `${config.addonRef}-ws-item-sep`;
      const pinId = `${config.addonRef}-ws-menu-pin-items`;
      const newId = `${config.addonRef}-ws-menu-new-items`;
      for (const id of [sepId, pinId, newId]) doc.getElementById(id)?.remove();

      const sep = doc.createXULElement("menuseparator") as XUL.MenuSeparator;
      sep.id = sepId;
      const pinItem = doc.createXULElement("menuitem") as XUL.MenuItem;
      pinItem.id = pinId;
      pinItem.setAttribute("label", getString("workspace-menu-pin-items"));
      pinItem.addEventListener("command", () => {
        const items = currentSelectedRegularItems(state.win);
        if (!items.length) return;
        void this.pinItemsFromMenu(state, items, false);
      });

      const newItem = doc.createXULElement("menuitem") as XUL.MenuItem;
      newItem.id = newId;
      newItem.setAttribute("label", getString("workspace-menu-new-items"));
      newItem.addEventListener("command", () => {
        const items = currentSelectedRegularItems(state.win);
        if (!items.length) return;
        void this.pinItemsFromMenu(state, items, true);
      });

      const onItemPopup = () => {
        const items = currentSelectedRegularItems(state.win);
        const hide = items.length === 0;
        sep.hidden = hide;
        pinItem.hidden = hide;
        newItem.hidden = hide;
      };
      itemMenu.addEventListener("popupshowing", onItemPopup);
      itemMenu.append(sep, pinItem, newItem);
      state.cleanups.push(() => {
        itemMenu.removeEventListener("popupshowing", onItemPopup);
        sep.remove();
        pinItem.remove();
        newItem.remove();
      });
    }

    const colMenu = doc.getElementById("zotero-collectionmenu");
    if (colMenu) {
      const sepId = `${config.addonRef}-ws-col-sep`;
      const pinColId = `${config.addonRef}-ws-menu-pin-collection`;
      for (const id of [sepId, pinColId]) doc.getElementById(id)?.remove();

      const sep = doc.createXULElement("menuseparator") as XUL.MenuSeparator;
      sep.id = sepId;
      const pinColItem = doc.createXULElement("menuitem") as XUL.MenuItem;
      pinColItem.id = pinColId;
      pinColItem.setAttribute(
        "label",
        getString("workspace-menu-pin-collection"),
      );
      pinColItem.addEventListener("command", () => {
        const { collections } = currentSelectedTreeScopes(state.win);
        if (!collections.length) return;
        void this.pinCollectionsFromMenu(state, collections);
      });

      const onColPopup = () => {
        const { collections } = currentSelectedTreeScopes(state.win);
        const hasCol = collections.length > 0;
        sep.hidden = !hasCol;
        pinColItem.hidden = !hasCol;
      };
      colMenu.addEventListener("popupshowing", onColPopup);
      colMenu.append(sep, pinColItem);
      state.cleanups.push(() => {
        colMenu.removeEventListener("popupshowing", onColPopup);
        sep.remove();
        pinColItem.remove();
      });
    }
  }

  private async pinItemsFromMenu(
    state: WindowHostState,
    items: ScopeItemRef[],
    startNewSession: boolean,
  ) {
    this.reveal(state.win);
    const key = startNewSession
      ? GLOBAL_CONVERSATION_KEY
      : state.activeConvoKey;
    state.activeConvoKey = key;
    await conversations.ensureLoaded(key, getString("agent-window-title"));
    if (startNewSession) {
      conversations.createSession(key);
    }
    const session = conversations.active(key);
    conversations.updateSessionContext(key, session.id, (prev) => ({
      ...prev,
      pinnedItems: mergeCohortItems(prev.pinnedItems || [], items),
      relatedItems: mergeCohortItems(prev.relatedItems || [], items),
    }));
    const view = this.getActiveView(state);
    view?.syncFromGlobalHost();
    view?.focus();
  }

  private async pinCollectionsFromMenu(
    state: WindowHostState,
    cols: PinnedCollectionRef[],
  ) {
    this.reveal(state.win);
    const key = state.activeConvoKey;
    await conversations.ensureLoaded(key, getString("agent-window-title"));
    const session = conversations.active(key);
    conversations.updateSessionContext(key, session.id, (prev) => {
      const next = { ...prev };
      delete next.pinnedCollection;
      next.pinnedCollections = mergePinnedCollections(
        getPinnedCollections(prev),
        cols,
      );
      return next;
    });
    const view = this.getActiveView(state);
    view?.syncFromGlobalHost();
    view?.focus();
  }
}

export const workspace = new GlobalAgentController();
