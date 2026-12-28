/**
 * Unified PDF / Reader bridge into Glossa's global persistent Agent window.
 *
 * The legacy Zotero native right-sidebar section (`ItemPaneManager` green `G+`
 * icon) has been removed so there is a single unified Glossa window across the
 * entire application (Library + all PDF tabs) that never duplicates or resets.
 */
import { config } from "../../package.json";
import type { ContextItemInput } from "../utils/contextTray";
import { getFocusedMainWindow } from "../utils/reader";
import type { Target } from "./context";
import { workspace } from "./workspace";

const LEGACY_SECTION_PANE_ID = `${config.addonRef}-chat`;

/** Clean up any leftover legacy `sidenav.order` entry from older Glossa versions. */
export function registerSidebar() {
  try {
    const storedOrder = Zotero.Prefs.get("sidenav.order");
    if (typeof storedOrder === "string") {
      const parts = storedOrder.split(",");
      const filtered = parts.filter(
        (id) =>
          id !== LEGACY_SECTION_PANE_ID &&
          !id.endsWith(`-${LEGACY_SECTION_PANE_ID}`),
      );
      if (filtered.length !== parts.length) {
        Zotero.Prefs.set("sidenav.order", filtered.join(","));
      }
    }
  } catch {
    // Ignore preference cleanup failures.
  }
}

export function unregisterSidebar() {
  // No native ItemPaneManager section is registered anymore.
}

/**
 * Append a text, figure, table, or equation excerpt from any PDF straight into
 * the unified global Glossa Agent window (auto-opening the dock if collapsed).
 */
export function addContextToChat(
  target: Target,
  item: ContextItemInput,
  reader?: _ZoteroTypes.ReaderInstance,
): boolean {
  return workspace.addContextFromReader(target, item, reader);
}

/** Offer selected PDF text to the unified global Glossa window. */
export function offerSelection(
  target: Target,
  selection: string,
  page?: number,
  focus = false,
  reader?: _ZoteroTypes.ReaderInstance,
) {
  workspace.offerSelection(target, selection, page, focus, reader);
}

/** Reveal the unified global Glossa window (dock, detached window, or tab). */
export function revealSidebar(
  _target?: Target,
  reader?: _ZoteroTypes.ReaderInstance,
) {
  const readerWin = (reader as any)?._iframeWindow?.top as Window | undefined;
  const mainWin =
    Zotero.getMainWindows().find((w) => w === readerWin) ||
    getFocusedMainWindow();
  workspace.reveal(mainWin);
}
