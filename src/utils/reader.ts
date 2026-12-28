export type ZoteroLibraryView = Element & {
  getElement?: (id: string) => HTMLElement | null;
  itemPane?: HTMLElement | null;
  itemsView?: unknown;
  collectionsView?: unknown;
  unloaded?: boolean;
};

/** Most recently focused Zotero main window across multi-window Zotero 11 sessions. */
export function getFocusedMainWindow(): _ZoteroTypes.MainWindow | undefined {
  try {
    const mains = Zotero.getMainWindows?.();
    if (
      typeof Services !== "undefined" &&
      typeof Services?.wm?.getMostRecentWindow === "function"
    ) {
      const recent = Services.wm.getMostRecentWindow(
        "navigator:browser",
      ) as _ZoteroTypes.MainWindow | null;
      if (recent && (!Array.isArray(mains) || mains.includes(recent))) {
        return recent;
      }
    }
    return Zotero.getMainWindow?.();
  } catch {
    try {
      return Zotero.getMainWindow?.();
    } catch {
      return undefined;
    }
  }
}

export function selectedTabID(win?: Window): string {
  const targetWin = win || getFocusedMainWindow();
  const winTabs = (targetWin as any)?.Zotero_Tabs as
    { selectedID?: string } | undefined;
  if (typeof winTabs?.selectedID === "string") return winTabs.selectedID;
  try {
    const tabs = ztoolkit.getGlobal("Zotero_Tabs") as
      { selectedID?: string } | undefined;
    return tabs?.selectedID || "";
  } catch {
    return "";
  }
}

/** The reader in the selected tab of `win` (or the focused main window). */
export function getActiveReader(win?: Window) {
  try {
    const tabID = selectedTabID(win);
    return tabID ? Zotero.Reader.getByTabID(tabID) : undefined;
  } catch {
    return undefined;
  }
}

export function isLibraryTabSelected(
  tabs: { selectedType?: string; selectedIsLibrary?: boolean } | undefined,
): boolean {
  if (!tabs) return false;
  if (typeof tabs.selectedIsLibrary === "boolean") {
    return tabs.selectedIsLibrary;
  }
  return tabs.selectedType === "library";
}

/**
 * Whether `win` currently has a loaded library view.
 * On Zotero 11 a main window may have zero library tabs open (`libraryView === null`);
 * on Zotero 7–10 `ZoteroPane` always hosts its single library view.
 */
export function hasActiveLibraryView(win: Window | undefined): boolean {
  if (!win) return false;
  try {
    const pane = (win as any).ZoteroPane;
    if (!pane) return false;
    return "libraryView" in pane ? Boolean(pane.libraryView) : true;
  } catch {
    return false;
  }
}

export function getActiveLibraryView(
  win: Window | undefined,
): ZoteroLibraryView | undefined {
  if (!win) return undefined;
  try {
    const lv = (win as any).ZoteroPane?.libraryView as
      ZoteroLibraryView | null | undefined;
    return lv && !lv.unloaded ? lv : undefined;
  } catch {
    return undefined;
  }
}

/** Enumerate all currently loaded `<library-view>` instances inside `win` (Zotero 11). */
export function getLoadedLibraryViews(
  win: Window | undefined,
): ZoteroLibraryView[] {
  if (!win) return [];
  const seen = new Set<ZoteroLibraryView>();
  const add = (candidate: unknown) => {
    if (!candidate || typeof candidate !== "object") return;
    const lv = candidate as ZoteroLibraryView;
    if (lv.unloaded) return;
    if (
      typeof lv.getElement === "function" &&
      !lv.getElement("zotero-items-toolbar") &&
      !lv.getElement("zotero-items-tree")
    ) {
      return;
    }
    seen.add(lv);
  };
  try {
    const nodes = win.document?.querySelectorAll?.("library-view");
    if (nodes) {
      for (const node of Array.from(nodes)) add(node);
    }
  } catch {
    // Ignore mock documents without querySelectorAll.
  }
  try {
    const raw = (win as any)?.ZoteroPane?.libraryViews;
    if (raw instanceof Map) {
      for (const val of raw.values()) add(val);
    } else if (raw && typeof raw[Symbol.iterator] === "function") {
      for (const val of raw as Iterable<unknown>) add(val);
    } else if (raw && typeof raw === "object") {
      for (const val of Object.values(raw as Record<string, unknown>)) add(val);
    }
    add((win as any)?.ZoteroPane?.libraryView);
  } catch {
    // Ignore unavailable pane state.
  }
  return [...seen];
}

export function asItem(value: Zotero.Item | false | undefined | null) {
  return value && typeof value === "object" ? value : undefined;
}
