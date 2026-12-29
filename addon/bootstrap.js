/**
 * Bootstrap entry from the Zotero 7 plugin template / Make It Red example.
 * https://www.zotero.org/support/dev/zotero_7_for_developers
 */

var chromeHandle;

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  var aomStartup = Components.classes[
    "@mozilla.org/addons/addon-manager-startup;1"
  ].getService(Components.interfaces.amIAddonManagerStartup);
  var manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "__addonRef__", rootURI + "content/"],
  ]);

  const ctx = { rootURI };
  ctx._globalThis = ctx;

  try {
    Services.obs?.notifyObservers?.(null, "startupcache-invalidate");
  } catch {
    // Best-effort cache invalidation.
  }

  const scriptURL = `${rootURI}content/scripts/__addonRef__.js`;
  if (typeof Services.scriptloader.loadSubScriptWithOptions === "function") {
    Services.scriptloader.loadSubScriptWithOptions(scriptURL, {
      target: ctx,
      allowUnsafeURL: true,
    });
  } else {
    Services.scriptloader.loadSubScript(scriptURL, ctx);
  }
  await Zotero.__addonInstance__.hooks.onStartup();
}

async function onMainWindowLoad({ window }, reason) {
  await Zotero.__addonInstance__?.hooks.onMainWindowLoad(window);
}

async function onMainWindowUnload({ window }, reason) {
  await Zotero.__addonInstance__?.hooks.onMainWindowUnload(window);
}

async function onLibraryViewLoad({ window, libraryView }, reason) {
  await Zotero.__addonInstance__?.hooks.onLibraryViewLoad?.(
    window,
    libraryView,
  );
}

async function onLibraryViewUnload({ window, libraryView }, reason) {
  await Zotero.__addonInstance__?.hooks.onLibraryViewUnload?.(
    window,
    libraryView,
  );
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  if (reason === APP_SHUTDOWN) {
    return;
  }

  await Zotero.__addonInstance__?.hooks.onShutdown();

  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }

  try {
    Services.obs?.notifyObservers?.(null, "startupcache-invalidate");
  } catch {
    // Best-effort cache invalidation.
  }
}

async function uninstall(data, reason) {}
