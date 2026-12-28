import { config } from "../package.json";
import { getString, initLocale } from "./utils/locale";
import { getLoadedLibraryViews, type ZoteroLibraryView } from "./utils/reader";
import { migrateLegacySecrets } from "./utils/secrets";
import { createZToolkit } from "./utils/ztoolkit";
import { chat } from "./modules/chat";
import { disposeChatViews, initChatViews } from "./modules/chatView";
import { conversations } from "./modules/conversations";
import { disposeGlossaryWindows } from "./modules/glossaryUI";
import { initPaddleCloud } from "./modules/markdownPrep/paddle";
import { initMineruCloud } from "./modules/markdownPrep/mineru";
import {
  backfillHostedBlocksFromCacheOnce,
  cleanupLegacyPdfBundlesOnce,
} from "./modules/markdownPrep/store";
import {
  disposeMarkdownQueue,
  initMarkdownQueue,
} from "./modules/markdownPrep/queue";
import {
  disposeMarkdownUI,
  registerMarkdownLibraryView,
  registerMarkdownUI,
  unregisterMarkdownLibraryView,
  unregisterMarkdownUI,
} from "./modules/markdownUI";
import { disposeMcpServer, initMcpServer } from "./modules/mcp/server";
import { runner } from "./modules/runner";
import { initPreferencesPane } from "./modules/preferences";
import {
  registerSelectionPopup,
  unregisterSelectionPopup,
} from "./modules/selectionPopup";
import {
  registerReaderOverlay,
  unregisterReaderOverlay,
} from "./modules/readerOverlay";
import { registerSidebar, unregisterSidebar } from "./modules/sidebar";
import { workspace } from "./modules/workspace";

let startupReady = false;

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();
  registerPrefs();
  try {
    await migrateLegacySecrets();
  } catch (error) {
    ztoolkit.log("[Glossa] secret migration failed", error);
  }
  conversations.init();
  initChatViews();
  chat.init();
  workspace.init();
  registerSidebar();
  registerSelectionPopup();
  registerReaderOverlay();

  // Cloud source first, then the queue that reads it. Both are defensive: a
  // failure here must not stop the rest of the plugin from starting.
  try {
    await initPaddleCloud();
  } catch (error) {
    ztoolkit.log("[Glossa] PaddleOCR cloud init failed", error);
  }
  try {
    await initMineruCloud();
  } catch (error) {
    ztoolkit.log("[Glossa] MinerU cloud init failed", error);
  }
  try {
    await initMarkdownQueue();
  } catch (error) {
    ztoolkit.log("[Glossa] markdown queue init failed", error);
  }
  void cleanupLegacyPdfBundlesOnce().catch((error) =>
    ztoolkit.log("[Glossa] legacy Markdown cleanup failed", error),
  );
  void backfillHostedBlocksFromCacheOnce().catch((error) =>
    ztoolkit.log("[Glossa] hosted blocks backfill failed", error),
  );
  try {
    initMcpServer();
  } catch (error) {
    ztoolkit.log("[Glossa] MCP server init failed", error);
  }

  startupReady = true;
  await Promise.all(
    Zotero.getMainWindows().map(async (win) => {
      await onMainWindowLoad(win);
      for (const libraryView of getLoadedLibraryViews(win)) {
        await onLibraryViewLoad(win, libraryView);
      }
    }),
  );
  addon.data.initialized = true;
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow) {
  if (!startupReady) return;
  addon.data.ztoolkit ||= createZToolkit();
  win.MozXULElement.insertFTLIfNeeded(`${config.addonRef}-mainWindow.ftl`);
  chat.register(win);
  try {
    registerMarkdownUI(win);
  } catch (error) {
    ztoolkit.log("[Glossa] markdown UI registration failed", error);
  }
  try {
    workspace.register(win);
  } catch (error) {
    ztoolkit.log("[Glossa] workspace registration failed", error);
  }
}

async function onLibraryViewLoad(
  win: _ZoteroTypes.MainWindow,
  libraryView: ZoteroLibraryView,
) {
  if (!startupReady) return;
  try {
    registerMarkdownLibraryView(win, libraryView);
  } catch (error) {
    ztoolkit.log("[Glossa] markdown library view registration failed", error);
  }
  try {
    workspace.onLibraryViewLoad(win, libraryView);
  } catch (error) {
    ztoolkit.log("[Glossa] workspace library view registration failed", error);
  }
}

async function onLibraryViewUnload(
  win: Window,
  libraryView: ZoteroLibraryView,
) {
  try {
    workspace.onLibraryViewUnload(win, libraryView);
  } catch (error) {
    ztoolkit.log("[Glossa] workspace library view unregister failed", error);
  }
  try {
    unregisterMarkdownLibraryView(win, libraryView);
  } catch (error) {
    ztoolkit.log("[Glossa] markdown library view unregister failed", error);
  }
}

async function onMainWindowUnload(win: Window) {
  try {
    workspace.unregister(win);
  } catch (error) {
    ztoolkit.log("[Glossa] workspace unregister failed", error);
  }
  try {
    unregisterMarkdownUI(win);
  } catch (error) {
    ztoolkit.log("[Glossa] markdown UI unregister failed", error);
  }
  chat.unregister(win);
}

function onShutdown() {
  startupReady = false;
  runner.stop();
  try {
    disposeMcpServer();
  } catch (error) {
    ztoolkit.log("[Glossa] MCP server dispose failed", error);
  }
  workspace.dispose();
  chat.dispose();
  try {
    disposeMarkdownUI();
  } catch (error) {
    ztoolkit.log("[Glossa] markdown UI dispose failed", error);
  }
  try {
    disposeMarkdownQueue();
  } catch (error) {
    ztoolkit.log("[Glossa] markdown queue dispose failed", error);
  }
  unregisterSidebar();
  unregisterReaderOverlay();
  unregisterSelectionPopup();
  disposeChatViews();
  disposeGlossaryWindows();
  conversations.dispose();
  ztoolkit.unregisterAll();
  addon.data.alive = false;
  // @ts-expect-error runtime instance
  delete Zotero[addon.data.config.addonInstance];
}

async function onPrefsEvent(type: "load", data: { window: Window }) {
  if (type === "load") initPreferencesPane(data.window);
}

function registerPrefs() {
  Zotero.PreferencePanes.register({
    pluginID: config.addonID,
    src: rootURI + "content/preferences.xhtml",
    label: getString("prefs-title"),
    image: `chrome://${config.addonRef}/content/icons/favicon.svg`,
    scripts: [
      `chrome://${config.addonRef}/content/scripts/${config.addonRef}-preferences.js`,
    ],
    stylesheets: [`chrome://${config.addonRef}/content/preferences.css`],
  });
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onLibraryViewLoad,
  onLibraryViewUnload,
  onPrefsEvent,
};
