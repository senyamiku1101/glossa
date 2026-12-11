/**
 * Thin stylesheet & compatibility controller.
 * All global window hosting, `Ctrl+/`, and cross-tab persistence now live in
 * `workspace.ts` so there is a single unified Glossa Agent surface everywhere.
 */
import { config } from "../../package.json";
import {
  ensureStylesheet as ensureGlossaStylesheet,
  STYLESHEET_ID,
} from "../utils/stylesheet";
import { workspace } from "./workspace";

const LEGACY_PANEL_ID = `${config.addonRef}-panel`;
const LEGACY_MENU_ID = `${config.addonRef}-tools-menu`;

export class ChatController {
  init() {
    // Lifecycle managed by workspace.init().
  }

  dispose() {
    for (const win of Zotero.getMainWindows()) this.unregister(win);
  }

  register(win: _ZoteroTypes.MainWindow) {
    ensureGlossaStylesheet(win);
    win.document.getElementById(LEGACY_PANEL_ID)?.remove();
    win.document.getElementById(LEGACY_MENU_ID)?.remove();
  }

  unregister(win: Window) {
    for (const id of [LEGACY_PANEL_ID, STYLESHEET_ID, LEGACY_MENU_ID]) {
      win.document.getElementById(id)?.remove();
    }
  }

  toggle(win: _ZoteroTypes.MainWindow | undefined = Zotero.getMainWindow()) {
    workspace.toggle(win);
  }
}

export const chat = new ChatController();
