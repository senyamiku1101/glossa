import { config } from "../package.json";

declare const window: Window & {
  MutationObserver?: typeof MutationObserver;
};
declare const document: Document;

(() => {
  const rootId = `${config.addonRef}-preferences`;
  const tryMount = (): boolean => {
    const root = document.getElementById(rootId);
    if (!root) return false;
    (Zotero as any)[config.addonInstance]?.hooks?.onPrefsEvent?.("load", {
      window,
    });
    return true;
  };

  if (tryMount()) return;

  const target = document.documentElement || document;
  const observer =
    typeof window.MutationObserver === "function" && target
      ? new window.MutationObserver(() => {
          if (tryMount()) observer?.disconnect();
        })
      : undefined;
  observer?.observe(target, { childList: true, subtree: true });

  window.addEventListener(
    "load",
    () => {
      if (tryMount()) observer?.disconnect();
    },
    { once: true },
  );
  window.addEventListener("unload", () => observer?.disconnect(), {
    once: true,
  });
})();
