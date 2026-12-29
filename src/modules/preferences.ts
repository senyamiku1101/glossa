import { config } from "../../package.json";
import { getString } from "../utils/locale";
import { getPref, setPref } from "../utils/prefs";
import { conversationsDir, io } from "../utils/paths";
import {
  ensureSecretsLoaded,
  getSecret,
  setSecret,
  type SecretName,
} from "../utils/secrets";
import {
  CHAT_PRESETS,
  DEFAULT_SYSTEM_PROMPT,
  EMBED_PRESETS,
  resolveProviderUrlForProtocol,
  type ChatPreset,
  type Profile,
  type Protocol,
} from "../utils/config";
import {
  chatUrl,
  detectProtocol,
  embedModelsUrl,
  embeddingsUrl,
  looksLikeFullUrl,
  modelsUrl,
  parseExtraParams,
  stripEndpointUrl,
} from "../utils/protocol";
import {
  listEmbedModels,
  listModels,
  testConnection,
  type TestKind,
} from "./llm";
import {
  testCurrentProviderConnection,
  convertCurrentPdfInteractive,
  resumeQueue,
} from "./markdownUI";
import { readSettings } from "./markdownPrep/settings";
import {
  generateClientConfig,
  mcpEndpointUrl,
  type McpClientId,
} from "../utils/mcpConfig";
import {
  getMcpServerState,
  restartMcpServer,
  subscribeMcpState,
  testMcpLoopback,
} from "./mcp/server";
import { buildLibrarySemanticIndex, semanticStore } from "./mcp/semanticStore";
import { readMcpSettings } from "./mcp/settings";
import { glossary } from "./glossary";
import { openGlossaryManager } from "./glossaryUI";
import {
  applyProfile,
  deleteProfile,
  getProfiles,
  matchingProfileId,
  overwriteProfile,
  readActiveConfig,
  readAgentWritePolicy,
  readConfig,
  renameProfile,
  resolveAgentConfig,
  resolveProfile,
  saveCurrentAs,
  waitForConfigIdle,
} from "./settings";
import { initTagEditor } from "./tagEditor";

const ref = config.addonRef;
const PREFIX = config.prefsPrefix;

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
type MenuItem =
  "separator" | { label: string; disabled?: boolean; onCommand?: () => void };

/** Called from the preference pane script; runs once per mounted pane. */
export function initPreferencesPane(win: Window) {
  const root = win.document?.getElementById?.(
    `${ref}-preferences`,
  ) as HTMLElement | null;
  if (!root) return;
  if (
    root.getAttribute?.("data-glossa-prefs-mounted") === "1" ||
    root.dataset?.glossaPrefsMounted === "1"
  ) {
    return;
  }
  if (typeof root.setAttribute === "function") {
    root.setAttribute("data-glossa-prefs-mounted", "1");
  }
  if (root.dataset) root.dataset.glossaPrefsMounted = "1";
  new PreferencesPane(win).init();
}

class PreferencesPane {
  private readonly doc: Document;
  private readonly root: Element;
  private cleanup: (() => void)[] = [];
  private cancels = new Set<() => void>();
  private stopQueue = false;
  private modelCache = new Map<string, string[]>();
  private profilesTimer?: number;
  private markdownTestRunning = false;
  private mcpTestRunning = false;
  private dirtyControls = new Set<Control>();
  private dirtySecrets = new Map<SecretName, HTMLInputElement>();
  private secretInputs: Array<{ id: string; name: SecretName }> = [];
  private secretWrites = new Set<Promise<void>>();
  private disposed = false;

  constructor(private readonly win: Window) {
    this.doc = win.document;
    this.root = this.doc.getElementById(`${ref}-preferences`)!;
  }

  private switchTopTab?: (name: string) => void;

  init() {
    this.initTabs();
    this.bindPrefs();
    this.bindSecret("api-key", "api.key");
    this.bindSecret("embed-key", "embed.key");
    this.initKeyToggles();
    this.initUrlControls();
    this.initMenus();
    this.initProfiles();
    this.initAgentProfile();
    this.initTranslationProfiles();
    this.initTest();
    this.initStorage();
    this.initGlossary();
    this.initMarkdown();
    this.initMcp();
    initTagEditor(this.doc);
    this.refreshDerived();
    void this.hydrateSecrets();
    const onTeardown = () => this.dispose();
    this.win.addEventListener("pagehide", onTeardown, { once: true });
    this.win.addEventListener("unload", onTeardown, { once: true });
  }

  /** Primary functional tabs + inner Chat/Embeddings sub-tabs inside Models. */
  private initTabs() {
    const wireTabGroup = (
      tabs: HTMLElement[],
      panels: HTMLElement[],
      tabAttr: "topTab" | "tab",
      panelAttr: "topPanel" | "panel",
      prefix: string,
      fallback: string,
    ) => {
      const show = (name: string) => {
        for (const tab of tabs) {
          const active = tab.dataset[tabAttr] === name;
          tab.setAttribute("aria-selected", String(active));
          tab.tabIndex = active ? 0 : -1;
        }
        for (const panel of panels) {
          panel.hidden = panel.dataset[panelAttr] !== name;
        }
      };
      const activate = (tab: HTMLElement) => {
        show(tab.dataset[tabAttr] || fallback);
        tab.focus();
      };
      tabs.forEach((tab, index) => {
        const name = tab.dataset[tabAttr] || fallback;
        tab.id = `${ref}-${prefix}-${name}`;
        tab.setAttribute("aria-controls", `${ref}-${prefix}-panel-${name}`);
        tab.addEventListener("click", () => show(name));
        tab.addEventListener("keydown", (event: Event) => {
          const key = event as KeyboardEvent;
          let next = -1;
          if (key.key === "ArrowRight") next = (index + 1) % tabs.length;
          else if (key.key === "ArrowLeft")
            next = (index - 1 + tabs.length) % tabs.length;
          else if (key.key === "Home") next = 0;
          else if (key.key === "End") next = tabs.length - 1;
          if (next < 0) return;
          key.preventDefault();
          activate(tabs[next]);
        });
      });
      for (const panel of panels) {
        const name = panel.dataset[panelAttr] || fallback;
        panel.id = `${ref}-${prefix}-panel-${name}`;
        panel.setAttribute("aria-labelledby", `${ref}-${prefix}-${name}`);
      }
      show(fallback);
      return show;
    };

    this.switchTopTab = wireTabGroup(
      [...this.root.querySelectorAll<HTMLElement>(".glossa-top-tab")],
      [...this.root.querySelectorAll<HTMLElement>(".glossa-top-panel")],
      "topTab",
      "topPanel",
      "top",
      "models",
    );

    wireTabGroup(
      [...this.root.querySelectorAll<HTMLElement>(".glossa-tab")],
      [...this.root.querySelectorAll<HTMLElement>(".glossa-tabpanel")],
      "tab",
      "panel",
      "tab",
      "chat",
    );
  }

  private dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.flushControlsSync();
    for (const [name, input] of [...this.dirtySecrets]) {
      void this.commitSecretInput(input, name);
    }
    if (this.profilesTimer !== undefined) {
      this.win.clearTimeout(this.profilesTimer);
      this.profilesTimer = undefined;
    }
    for (const fn of this.cleanup) fn();
    this.cleanup = [];
    this.stopTests();
  }

  private el<T extends HTMLElement = HTMLElement>(id: string) {
    return this.doc.getElementById(`${ref}-${id}`) as T;
  }

  // ---- pref binding

  private controls(key?: string) {
    const selector = key ? `[data-pref="${key}"]` : "[data-pref]";
    return [...this.root.querySelectorAll<Control>(selector)];
  }

  /**
   * Controls with data-pref read and write their pref; an observer per pref
   * keeps them current when something else (a profile switch, the sidebar)
   * changes it.
   */
  private bindPrefs() {
    const keys = new Set<string>();
    for (const control of this.controls()) {
      keys.add(control.dataset.pref!);
      const live = isInput(control) && control.type === "range";
      control.addEventListener(live ? "input" : "change", () =>
        this.write(control),
      );
      if (!live && !isCheckbox(control) && control.localName !== "select") {
        control.addEventListener("input", () => {
          this.dirtyControls.add(control);
        });
      }
    }
    for (const key of keys) {
      const symbol = Zotero.Prefs.registerObserver(
        `${PREFIX}.${key}`,
        () => this.sync(key),
        true,
      );
      this.cleanup.push(() => Zotero.Prefs.unregisterObserver(symbol));
      this.sync(key);
    }
  }

  private flushControlsSync() {
    for (const control of [...this.dirtyControls]) {
      this.write(control);
    }
  }

  private async flushPendingEdits() {
    this.flushControlsSync();
    const toCommit = new Map<SecretName, HTMLInputElement>(this.dirtySecrets);
    for (const { id, name } of this.secretInputs) {
      if (toCommit.has(name)) continue;
      const input = this.el<HTMLInputElement>(id);
      if (!input) continue;
      const domVal = input.value.trim();
      if (domVal && domVal !== getSecret(name)) {
        toCommit.set(name, input);
      }
    }
    const pending: Promise<void>[] = [];
    for (const [name, input] of toCommit) {
      pending.push(this.commitSecretInput(input, name));
    }
    if (pending.length) await Promise.allSettled(pending);
    if (this.secretWrites.size) {
      await Promise.allSettled([...this.secretWrites]);
    }
    if (typeof waitForConfigIdle === "function") {
      await waitForConfigIdle();
    }
  }

  private async hydrateSecrets() {
    if (typeof ensureSecretsLoaded !== "function") return;
    const ok = await ensureSecretsLoaded(true);
    if (!ok || this.disposed) return;
    for (const { id, name } of this.secretInputs) {
      if (this.dirtySecrets.has(name)) continue;
      const input = this.el<HTMLInputElement>(id);
      if (!input || this.doc.activeElement === input) continue;
      const stored = getSecret(name);
      if (!stored && input.value.trim()) continue;
      input.value = stored;
    }
    this.renderProfiles();
    this.renderAgentProfile();
    this.renderTranslationProfiles();
  }

  private write(control: Control) {
    this.dirtyControls.delete(control);
    const key = control.dataset.pref!;
    let value: string | number | boolean = control.value;
    if (isCheckbox(control)) {
      value = control.checked;
    } else if (control.dataset.type === "int") {
      const n = Math.round(Number(control.value));
      const min = isInput(control) && control.min ? Number(control.min) : 1;
      const max =
        isInput(control) && control.max
          ? Number(control.max)
          : Number.MAX_SAFE_INTEGER;
      if (!Number.isFinite(n) || n < min || n > max) {
        this.sync(key);
        return;
      }
      value = n;
    }
    if (control.dataset.validate === "json") {
      const error = this.el("api-extra-error");
      try {
        parseExtraParams(String(value));
        error.textContent = "";
      } catch (e: any) {
        error.textContent = e?.message || String(e);
        return;
      }
    }
    Zotero.Prefs.set(`${PREFIX}.${key}`, value, true);
    // The option rows are independent: editing the value never implicitly
    // turns a request option on; its own checkbox does that.
    if (key.endsWith(".enabled")) this.applyOptionToggle(key);
  }

  private sync(key: string) {
    const value = Zotero.Prefs.get(`${PREFIX}.${key}`, true);
    const text = value === undefined ? "" : String(value);
    for (const control of this.controls(key)) {
      if (isCheckbox(control)) control.checked = Boolean(value);
      else if (control.value !== text) control.value = text;
    }
    for (const out of this.root.querySelectorAll(`[data-show="${key}"]`)) {
      out.textContent = text;
    }
    if (key.endsWith(".enabled")) this.applyOptionToggle(key);
    this.refreshDerived();
  }

  /** Labels, previews and hints that depend on several prefs. */
  private refreshDerived() {
    const cfg = { ...readConfig(), keys: { api: "", embed: "" } };
    const full = cfg.urlMode === "full";
    this.el("api-url-label").textContent = getString(
      full ? "url-full-label" : "url-base-label",
    );
    this.el<HTMLInputElement>("api-url-full").checked = full;
    this.el("api-final-row").hidden = full;
    this.el("api-final-url").textContent = chatUrl(cfg);
    this.el("api-hint").textContent =
      cfg.protocol === "anthropic-messages" ? getString("hint-anthropic") : "";

    const derived = embeddingsUrl({ ...cfg, embed: { ...cfg.embed, url: "" } });
    this.el<HTMLInputElement>("embed-url").placeholder = derived;
    this.el("embed-hint").textContent = cfg.embed.url.trim()
      ? ""
      : derived
        ? getString("embed-hint-derived", { args: { url: derived } })
        : getString("embed-hint-anthropic");
    this.el<HTMLTextAreaElement>("api-system").placeholder =
      DEFAULT_SYSTEM_PROMPT;
    this.scheduleProfiles();
    this.renderAgentProfile();
    this.refreshAgentWriteState();
    this.refreshMarkdownState();
    this.refreshMcpState();
  }

  private refreshAgentWriteState() {
    const policy = readAgentWritePolicy();
    const sub = this.el("agent-write-sub");
    if (sub) {
      sub.classList.toggle("glossa-mcp-disabled", !policy.enabled);
      for (const input of sub.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]',
      )) {
        input.disabled = !policy.enabled;
      }
    }
    const pill = this.el("agent-cap-safety");
    if (pill) {
      pill.textContent = getString(
        policy.enabled
          ? policy.allowDestructive
            ? "agent-cap-write-destructive"
            : "agent-cap-write-gated"
          : "agent-cap-readonly",
      );
    }
  }

  // ---- Markdown provider configuration
  private initMarkdown() {
    this.bindSecret("markdown-token", "markdown.cloud.token");
    this.bindSecret("markdown-mineru-token", "markdown.mineru.token");
    for (const id of ["markdown-test", "markdown-mineru-test"])
      this.el(id).addEventListener(
        "click",
        () => void this.runMarkdownTest(id),
      );
    this.el("markdown-convert-current").addEventListener(
      "click",
      () => void convertCurrentPdfInteractive(),
    );
    for (const link of this.root.querySelectorAll<HTMLAnchorElement>(
      "[data-markdown-link]",
    ))
      link.addEventListener("click", (event: Event) => {
        event.preventDefault();
        Zotero.launchURL(link.href);
      });
    for (const control of this.controls())
      if (control.dataset.pref?.startsWith("markdown."))
        control.addEventListener("change", () => {
          resumeQueue();
          this.refreshMarkdownState();
        });
    this.refreshMarkdownState();
  }
  private refreshMarkdownState() {
    const provider = readSettings().provider;
    for (const panel of this.root.querySelectorAll<HTMLElement>(
      "[data-markdown-provider]",
    ))
      panel.hidden = panel.dataset.markdownProvider !== provider;
  }
  private async runMarkdownTest(id: string) {
    if (this.markdownTestRunning) return;
    this.markdownTestRunning = true;
    const button = this.el<HTMLButtonElement>(id),
      result = this.el(id + "-result");
    button.disabled = true;
    result.textContent = getString("markdown-test-running");
    try {
      await this.flushPendingEdits();
      const mineru = readSettings().provider === "mineru-cloud";
      await setSecret(
        mineru ? "markdown.mineru.token" : "markdown.cloud.token",
        this.el<HTMLInputElement>(
          mineru ? "markdown-mineru-token" : "markdown-token",
        ).value.trim(),
      );
      const outcome = await testCurrentProviderConnection();
      result.textContent = markdownTestLabel(outcome.detail);
      resumeQueue();
    } catch (error) {
      ztoolkit.log("[Glossa] Markdown connection test failed", error);
      result.textContent = getString("markdown-test-unknown");
    } finally {
      this.markdownTestRunning = false;
      button.disabled = false;
    }
  }

  // ---- Local MCP server configuration

  private initMcp() {
    this.el("mcp-client").addEventListener("change", () =>
      this.refreshMcpConfig(),
    );
    this.el("mcp-copy").addEventListener("click", () => {
      const text = this.el<HTMLTextAreaElement>("mcp-config").value;
      Zotero.Utilities.Internal.copyTextToClipboard(text);
      this.el("mcp-copy-status").textContent = getString("mcp-config-copied");
    });
    this.el("mcp-restart").addEventListener("click", () => {
      restartMcpServer();
      this.refreshMcpState();
    });
    this.el("mcp-test").addEventListener("click", () => void this.runMcpTest());
    this.el("mcp-semantic-build").addEventListener(
      "click",
      () => void this.runSemanticBuild(),
    );
    this.el("mcp-semantic-cancel").addEventListener("click", () => {
      semanticStore.cancel();
    });
    this.el("mcp-semantic-clear").addEventListener(
      "click",
      () => void this.runSemanticClear(),
    );
    this.el("mcp-semantic-goto")?.addEventListener("click", () => {
      this.switchTopTab?.("agent");
    });
    this.cleanup.push(subscribeMcpState(() => this.refreshMcpState()));
    this.cleanup.push(
      semanticStore.subscribe(() => void this.refreshSemanticState()),
    );
    this.refreshMcpState();
  }

  private refreshMcpState() {
    const endpointEl = this.el("mcp-endpoint");
    if (!endpointEl) return;
    const settings = readMcpSettings();
    const state = getMcpServerState();
    endpointEl.textContent = mcpEndpointUrl(settings.port);

    const statusEl = this.el("mcp-status");
    statusEl.classList.remove("glossa-mcp-running", "glossa-mcp-error");
    if (state.running) {
      statusEl.classList.add("glossa-mcp-running");
      statusEl.textContent = getString("mcp-status-running", {
        args: { url: state.url, count: state.visibleToolCount },
      });
    } else if (state.lastError) {
      statusEl.classList.add("glossa-mcp-error");
      statusEl.textContent = getString("mcp-status-error", {
        args: { error: state.lastError },
      });
    } else {
      statusEl.textContent = getString("mcp-status-stopped");
    }

    const restartBtn = this.el<HTMLButtonElement>("mcp-restart");
    const testBtn = this.el<HTMLButtonElement>("mcp-test");
    restartBtn.disabled = !settings.enabled;
    testBtn.disabled = !state.running || this.mcpTestRunning;

    const groups = this.el("mcp-write-groups");
    const writeOn = settings.permissions.writeEnabled;
    for (const row of groups.querySelectorAll<HTMLElement>(
      "[data-full-only]",
    )) {
      row.hidden = settings.mode !== "full";
    }
    groups.classList.toggle("glossa-mcp-disabled", !writeOn);
    for (const input of groups.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    )) {
      input.disabled =
        !writeOn ||
        Boolean(input.closest("[hidden][data-full-only]")) ||
        (input.dataset.pref === "mcp.write.localPdf" &&
          !settings.permissions.imports);
    }

    this.refreshMcpConfig();
    void this.refreshSemanticState();
  }

  private refreshMcpConfig() {
    const select = this.el<HTMLSelectElement>("mcp-client");
    const box = this.el<HTMLTextAreaElement>("mcp-config");
    if (!select || !box) return;
    const client = (select.value || "antigravity") as McpClientId;
    box.value = generateClientConfig(client, readMcpSettings().port);
  }

  private async runMcpTest() {
    if (this.mcpTestRunning) return;
    this.mcpTestRunning = true;
    const button = this.el<HTMLButtonElement>("mcp-test");
    const result = this.el("mcp-test-result");
    button.disabled = true;
    result.textContent = getString("mcp-test-running");
    try {
      const outcome = await testMcpLoopback();
      result.textContent = outcome.ok
        ? getString("mcp-test-ok", {
            args: {
              count: outcome.visibleTools ?? 0,
              version: outcome.protocolVersion || "2025-03-26",
            },
          })
        : getString("mcp-test-failed", {
            args: { error: outcome.error || "Unknown error" },
          });
    } catch (error) {
      result.textContent = getString("mcp-test-failed", {
        args: { error: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      this.mcpTestRunning = false;
      this.refreshMcpState();
    }
  }

  private async refreshSemanticState() {
    const statusEl = this.el("mcp-semantic-status");
    const mirrorEl = this.el("mcp-semantic-mirror");
    const buildBtn = this.el<HTMLButtonElement>("mcp-semantic-build");
    const cancelBtn = this.el<HTMLButtonElement>("mcp-semantic-cancel");
    const clearBtn = this.el<HTMLButtonElement>("mcp-semantic-clear");
    if (!statusEl || !buildBtn || !cancelBtn || !clearBtn) return;

    try {
      const report = await semanticStore.getStatus();
      const running = report.progress.running;
      cancelBtn.hidden = !running;
      buildBtn.disabled = running || !report.embeddingConfigured;
      clearBtn.disabled = running || report.indexedItems === 0;

      let summary: string;
      if (running) {
        summary = getString("mcp-semantic-progress", {
          args: {
            done: report.progress.processed,
            total: report.progress.total,
            indexed: report.progress.indexed,
          },
        });
      } else if (!report.embeddingConfigured) {
        summary = getString("mcp-semantic-unconfigured");
      } else {
        summary = getString("mcp-semantic-summary", {
          args: {
            model: report.embeddingModel,
            items: report.indexedItems,
            chunks: report.chunkCount,
          },
        });
      }
      statusEl.textContent = summary;
      if (mirrorEl) mirrorEl.textContent = summary;
    } catch (error) {
      ztoolkit.log("[Glossa MCP] semantic status refresh failed", error);
    }
  }

  private async runSemanticBuild() {
    const statusEl = this.el("mcp-semantic-status");
    try {
      const res = await buildLibrarySemanticIndex();
      statusEl.textContent = getString("mcp-semantic-done", {
        args: {
          indexed: res.indexed,
          skipped: res.skipped,
          failed: res.failed,
        },
      });
    } catch (error) {
      statusEl.textContent = getString("mcp-semantic-error", {
        args: { error: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      await this.refreshSemanticState();
    }
  }

  private async runSemanticClear() {
    const statusEl = this.el("mcp-semantic-status");
    try {
      await semanticStore.clear();
      statusEl.textContent = getString("mcp-semantic-cleared");
    } catch (error) {
      statusEl.textContent = getString("mcp-semantic-error", {
        args: { error: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      await this.refreshSemanticState();
    }
  }

  // ---- keys

  /** Key fields are not bound to prefs; they read and write the login store. */
  private bindSecret(id: string, name: SecretName) {
    const input = this.el<HTMLInputElement>(id);
    this.secretInputs.push({ id, name });
    input.value = getSecret(name);
    input.addEventListener("input", () => {
      this.dirtySecrets.set(name, input);
    });
    input.addEventListener("change", () => {
      void this.commitSecretInput(input, name);
    });
  }

  private commitSecretInput(
    input: HTMLInputElement,
    name: SecretName,
  ): Promise<void> {
    this.dirtySecrets.delete(name);
    const task = setSecret(name, input.value.trim())
      .then(() => {
        if (!this.disposed) {
          this.scheduleProfiles();
          if (name.startsWith("markdown.")) resumeQueue();
        }
      })
      .catch((error) => {
        ztoolkit.log(`[Glossa] cannot save ${name}`, error);
        if (!this.disposed) {
          this.dirtySecrets.set(name, input);
          this.reportError(formatError(error));
        }
      });
    this.secretWrites.add(task);
    void task.finally(() => {
      this.secretWrites.delete(task);
    });
    return task;
  }

  private refreshSecrets() {
    this.dirtySecrets.delete("api.key");
    this.dirtySecrets.delete("embed.key");
    this.el<HTMLInputElement>("api-key").value = getSecret("api.key");
    this.el<HTMLInputElement>("embed-key").value = getSecret("embed.key");
  }

  private initKeyToggles() {
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(
      ".glossa-key-toggle",
    )) {
      const input = this.doc.getElementById(
        button.dataset.for!,
      ) as HTMLInputElement;
      const render = () => {
        button.textContent = getString(
          input.type === "password" ? "key-show" : "key-hide",
        );
      };
      button.addEventListener("click", () => {
        input.type = input.type === "password" ? "text" : "password";
        render();
      });
      render();
    }
  }

  // ---- URL and model

  private initUrlControls() {
    const url = this.el<HTMLInputElement>("api-url");
    url.addEventListener("input", () => {
      this.el("api-final-url").textContent = chatUrl({
        ...readConfig(),
        url: url.value,
      });
    });
    // A typed endpoint or provider path names its protocol; follow it.
    url.addEventListener("change", () => {
      const detected = detectProtocol(url.value);
      if (detected) setPref("api.protocol", detected);
    });
    // Switching protocol while on a known provider auto-maps its Base URL
    // (e.g. DeepSeek `.../anthropic` <-> root) while leaving custom URLs intact.
    const protocol = this.el<HTMLSelectElement>("api-protocol");
    protocol?.addEventListener("change", () => {
      const cfg = readConfig();
      const nextProtocol = protocol.value as Protocol;
      if (cfg.urlMode === "base") {
        const mapped = resolveProviderUrlForProtocol(cfg.url, nextProtocol);
        if (mapped && mapped.url !== cfg.url) {
          setPref("api.url", mapped.url);
          setPref("api.urlMode", mapped.urlMode);
        }
      }
      if (nextProtocol === "anthropic-messages") {
        setPref("api.temperature.enabled", false);
      }
    });
    const toggle = this.el<HTMLInputElement>("api-url-full");
    toggle.addEventListener("change", () => {
      const cfg = readConfig();
      if (toggle.checked) {
        setPref("api.url", chatUrl(cfg));
        setPref("api.urlMode", "full");
      } else {
        setPref("api.url", stripEndpointUrl(cfg.url));
        setPref("api.urlMode", "base");
      }
    });
  }

  private initMenus() {
    const presets = this.el("api-url-presets");
    presets.addEventListener("click", () =>
      this.openMenu(
        presets,
        CHAT_PRESETS.map((preset) => ({
          label: `${preset.name}  ·  ${protocolShortName(preset.protocol)}  ·  ${preset.url}`,
          onCommand: () => applyChatPreset(preset),
        })),
      ),
    );
    const embedUrl = this.el("embed-url-presets");
    embedUrl.addEventListener("click", () =>
      this.openMenu(
        embedUrl,
        EMBED_PRESETS.map((preset) => ({
          label: `${preset.name}  ·  ${preset.url}`,
          onCommand: () => setPref("embed.url", preset.url),
        })),
      ),
    );
    const embedModels = this.el<HTMLButtonElement>("embed-model-list");
    embedModels?.addEventListener(
      "click",
      () => void this.openEmbedModelMenu(embedModels),
    );
    const models = this.el<HTMLButtonElement>("api-model-list");
    models.addEventListener("click", () => void this.openModelMenu(models));
  }

  private async openModelMenu(anchor: HTMLButtonElement, forceRefresh = false) {
    await this.flushPendingEdits();
    const cfg = readActiveConfig();
    const cacheKey = `chat|${modelsUrl(cfg)}|${cfg.keys.api}`;
    await this.openFetchedModelMenu(
      anchor,
      cacheKey,
      () => listModels(cfg),
      (model) => setPref("api.model", model),
      forceRefresh,
    );
  }

  private async openEmbedModelMenu(
    anchor: HTMLButtonElement,
    forceRefresh = false,
  ) {
    await this.flushPendingEdits();
    const cfg = readActiveConfig();
    const url = embedModelsUrl(cfg);
    if (!url) {
      this.openMenu(anchor, [
        { label: getString("models-failed"), disabled: true },
      ]);
      return;
    }
    const cacheKey = `embed|${url}|${cfg.keys.embed || cfg.keys.api}`;
    await this.openFetchedModelMenu(
      anchor,
      cacheKey,
      () => listEmbedModels(cfg),
      (model) => setPref("embed.model", model),
      forceRefresh,
    );
  }

  private async openFetchedModelMenu(
    anchor: HTMLButtonElement,
    cacheKey: string,
    fetcher: () => Promise<string[]>,
    onPick: (model: string) => void,
    forceRefresh = false,
  ) {
    const items: MenuItem[] = [];
    let fetched = forceRefresh ? undefined : this.modelCache.get(cacheKey);
    let failed = false;
    if (!fetched) {
      anchor.disabled = true;
      try {
        fetched = await fetcher();
        this.modelCache.set(cacheKey, fetched);
      } catch (error) {
        failed = true;
        ztoolkit.log("[Glossa] model list failed", error);
        items.push({ label: getString("models-failed"), disabled: true });
      } finally {
        anchor.disabled = false;
      }
    }
    if (!failed) {
      if (fetched && fetched.length > 0) {
        for (const model of fetched) {
          items.push({ label: model, onCommand: () => onPick(model) });
        }
        items.push("separator");
      } else {
        items.push({ label: getString("models-empty"), disabled: true });
      }
    }
    items.push({
      label: getString("models-refresh"),
      onCommand: () =>
        void this.openFetchedModelMenu(anchor, cacheKey, fetcher, onPick, true),
    });
    this.openMenu(anchor, items);
  }

  private openMenu(anchor: Element, items: MenuItem[]) {
    const popup = this.doc.createXULElement("menupopup") as XULPopupElement;
    for (const item of items) {
      if (item === "separator") {
        popup.append(this.doc.createXULElement("menuseparator"));
        continue;
      }
      const entry = this.doc.createXULElement("menuitem");
      entry.setAttribute("label", item.label);
      if (item.disabled) entry.toggleAttribute("disabled", true);
      if (item.onCommand) entry.addEventListener("command", item.onCommand);
      popup.append(entry);
    }
    popup.addEventListener("popuphidden", (event: Event) => {
      if (event.target === popup) popup.remove();
    });
    this.root.append(popup);
    popup.openPopup(anchor, "after_end");
  }

  // ---- profiles

  private initProfiles() {
    this.el("profile-save").addEventListener(
      "click",
      () => void this.saveProfile(),
    );
    this.el("profile-test-all").addEventListener(
      "click",
      () => void this.testAll(),
    );
    for (const key of ["profiles", "profiles.active"]) {
      const symbol = Zotero.Prefs.registerObserver(
        `${PREFIX}.${key}`,
        () => this.scheduleProfiles(),
        true,
      );
      this.cleanup.push(() => Zotero.Prefs.unregisterObserver(symbol));
    }
    this.renderProfiles();
  }

  /** Coalesce: a range drag fires many pref changes. */
  private scheduleProfiles() {
    if (this.profilesTimer !== undefined) return;
    this.profilesTimer = this.win.setTimeout(() => {
      this.profilesTimer = undefined;
      this.renderProfiles();
    }, 150);
  }

  private renderProfiles() {
    const list = this.el("profile-list");
    list.replaceChildren();
    const profiles = getProfiles();
    const active = matchingProfileId();
    this.el<HTMLButtonElement>("profile-test-all").disabled = !profiles.length;
    if (!profiles.length) {
      ztoolkit.UI.appendElement(
        {
          tag: "div",
          namespace: "html",
          classList: ["glossa-empty"],
          properties: { textContent: getString("profile-empty") },
        },
        list,
      );
      return;
    }
    for (const profile of profiles) {
      const isActive = profile.id === active;
      ztoolkit.UI.appendElement(
        {
          tag: "div",
          namespace: "html",
          classList: isActive
            ? ["glossa-profile", "glossa-active"]
            : ["glossa-profile"],
          children: [
            {
              tag: "button",
              namespace: "html",
              classList: ["glossa-profile-name"],
              properties: {
                textContent: `${isActive ? "✓ " : ""}${profile.name}`,
                title: getString("profile-use", {
                  args: { name: profile.name },
                }),
              },
              listeners: [
                {
                  type: "click",
                  listener: () => void this.switchProfile(profile),
                },
              ],
            },
            {
              tag: "button",
              namespace: "html",
              classList: ["glossa-profile-more"],
              properties: { textContent: "⋯" },
              listeners: [
                {
                  type: "click",
                  listener: (ev: Event) =>
                    this.openProfileMenu(ev.target as Element, profile),
                },
              ],
            },
          ],
        },
        list,
      );
    }
  }

  private openProfileMenu(anchor: Element, profile: Profile) {
    this.openMenu(anchor, [
      {
        label: getString("profile-rename"),
        onCommand: () => {
          const name = this.prompt(
            getString("profile-name-prompt"),
            profile.name,
          );
          if (!name || name === profile.name) return;
          if (getProfiles().some((p) => p.name === name)) {
            this.alert(getString("profile-name-exists", { args: { name } }));
            return;
          }
          renameProfile(profile.id, name);
        },
      },
      {
        label: getString("profile-save-here"),
        onCommand: () => void this.overwriteSavedProfile(profile.id),
      },
      {
        label: getString("profile-delete"),
        onCommand: () => {
          const text = getString("profile-delete-confirm", {
            args: { name: profile.name },
          });
          if (this.confirm(text)) void this.deleteSavedProfile(profile.id);
        },
      },
    ]);
  }

  private async overwriteSavedProfile(id: string) {
    try {
      await this.flushPendingEdits();
      await overwriteProfile(id);
      this.renderProfiles();
    } catch (error) {
      ztoolkit.log("[Glossa] cannot overwrite profile", error);
      this.reportError(formatError(error));
    }
  }

  private async deleteSavedProfile(id: string) {
    try {
      await deleteProfile(id);
      this.renderProfiles();
    } catch (error) {
      ztoolkit.log("[Glossa] cannot delete profile", error);
      this.reportError(formatError(error));
    }
  }

  private async saveProfile() {
    try {
      await this.flushPendingEdits();
      const profiles = getProfiles();
      const activeId =
        matchingProfileId() || String(getPref("profiles.active"));
      const current = profiles.find((p) => p.id === activeId);
      const name = this.prompt(
        getString("profile-name-prompt"),
        current?.name ||
          getString("profile-default-name", {
            args: { n: profiles.length + 1 },
          }),
      );
      if (!name) return;
      const exists = profiles.some((p) => p.name === name);
      if (
        exists &&
        !this.confirm(
          getString("profile-overwrite-confirm", { args: { name } }),
        )
      ) {
        return;
      }
      await saveCurrentAs(name);
      this.renderProfiles();
    } catch (error) {
      ztoolkit.log("[Glossa] cannot save profile", error);
      this.reportError(formatError(error));
    }
  }

  private async switchProfile(profile: Profile) {
    try {
      await this.flushPendingEdits();
      const matching = matchingProfileId();
      if (matching === profile.id) return;
      if (!matching && !this.confirm(getString("profile-switch-unsaved"))) {
        return;
      }
      await applyProfile(profile.id);
      // Prefs update through their observers; keys have none.
      this.refreshSecrets();
      this.renderProfiles();
    } catch (error) {
      ztoolkit.log("[Glossa] cannot switch profile", error);
      this.reportError(formatError(error));
    }
  }

  private prompt(text: string, value = "") {
    const box = { value };
    const ok = Services.prompt.prompt(
      this.win as any,
      "Glossa",
      text,
      box,
      null as unknown as string,
      { value: false },
    );
    return ok ? box.value.trim() : undefined;
  }

  private confirm(text: string) {
    return Services.prompt.confirm(this.win as any, "Glossa", text);
  }

  private alert(text: string) {
    try {
      const targetWin =
        this.win ||
        (typeof Zotero !== "undefined" ? Zotero.getMainWindow?.() : null);
      Services.prompt.alert(targetWin as any, "Glossa", text);
    } catch (error) {
      ztoolkit.log("[Glossa] alert dialog failed", error);
    }
  }

  private reportError(text: string) {
    if (this.output()) {
      this.line("error", text);
    }
    this.alert(text);
  }

  // ---- Research Agent dedicated profile

  private initAgentProfile() {
    const select = this.el<HTMLSelectElement>("agent-profile");
    if (!select) return;
    select.addEventListener("change", () => {
      setPref("agent.profile", select.value);
      this.renderAgentProfile();
    });
    for (const key of [
      "profiles",
      "profiles.active",
      "agent.profile",
      "api.model",
      "api.protocol",
    ]) {
      const symbol = Zotero.Prefs.registerObserver(
        `${PREFIX}.${key}`,
        () => this.renderAgentProfile(),
        true,
      );
      this.cleanup.push(() => Zotero.Prefs.unregisterObserver(symbol));
    }
    this.renderAgentProfile();
  }

  private renderAgentProfile() {
    const select = this.el<HTMLSelectElement>("agent-profile");
    const status = this.el("agent-profile-status");
    if (!select || !status) return;
    const profiles = getProfiles();
    const stored = String(getPref("agent.profile") || "");
    const exists = Boolean(stored) && profiles.some((p) => p.id === stored);
    while (select.options.length > 1) select.remove(1);
    for (const profile of profiles) {
      ztoolkit.UI.appendElement(
        {
          tag: "option",
          namespace: "html",
          properties: {
            value: profile.id,
            textContent: `${profile.name} (${profile.config.model} · ${profile.config.protocol})`,
          },
        },
        select,
      );
    }
    select.value = exists ? stored : "";

    const resolved = resolveAgentConfig();
    status.classList.toggle("glossa-error", Boolean(resolved.missingProfileId));
    status.classList.toggle("glossa-hint", !resolved.missingProfileId);
    if (resolved.missingProfileId) {
      status.textContent = getString("agent-profile-missing");
    } else if (resolved.profileName) {
      status.textContent = getString("agent-profile-selected-info", {
        args: {
          name: resolved.profileName,
          model: resolved.config.model,
          protocol: resolved.config.protocol,
        },
      });
    } else {
      status.textContent = getString("agent-profile-active-info", {
        args: {
          model: resolved.config.model,
          protocol: resolved.config.protocol,
        },
      });
    }
  }

  // ---- collaborative translation profiles

  /**
   * Two saved profiles used for draft → review translation. They are global
   * (not part of a chat profile) and only resolved when the user asks for a
   * collaborative or on-demand review, so picking them never changes the
   * current chat settings.
   */
  private initTranslationProfiles() {
    const draft = this.el<HTMLSelectElement>("translation-draft-profile");
    const review = this.el<HTMLSelectElement>("translation-review-profile");
    draft.addEventListener("change", () => {
      setPref("translation.draftProfile", draft.value);
      this.renderTranslationProfiles();
    });
    review.addEventListener("change", () => {
      setPref("translation.reviewProfile", review.value);
      this.renderTranslationProfiles();
    });
    // Profiles can be renamed, added or deleted elsewhere; the saved picks
    // themselves can also change from another open pane.
    for (const key of [
      "profiles",
      "profiles.active",
      "translation.draftProfile",
      "translation.reviewProfile",
    ]) {
      const symbol = Zotero.Prefs.registerObserver(
        `${PREFIX}.${key}`,
        () => this.renderTranslationProfiles(),
        true,
      );
      this.cleanup.push(() => Zotero.Prefs.unregisterObserver(symbol));
    }
    this.renderTranslationProfiles();
  }

  private renderTranslationProfiles() {
    const profiles = getProfiles();
    const hint = this.el("translation-hint");
    const fill = (
      select: HTMLSelectElement,
      prefKey: "translation.draftProfile" | "translation.reviewProfile",
    ) => {
      const stored = String(getPref(prefKey) || "");
      const exists = Boolean(stored) && profiles.some((p) => p.id === stored);
      // Keep the localized placeholder option; rebuild only the profile list.
      while (select.options.length > 1) select.remove(1);
      for (const profile of profiles) {
        ztoolkit.UI.appendElement(
          {
            tag: "option",
            namespace: "html",
            properties: { value: profile.id, textContent: profile.name },
          },
          select,
        );
      }
      // Restore the stored choice; if it was deleted show the placeholder and
      // flag it rather than silently dropping to the first profile.
      select.value = exists ? stored : "";
      return Boolean(stored) && !exists;
    };
    const draftMissing = fill(
      this.el<HTMLSelectElement>("translation-draft-profile"),
      "translation.draftProfile",
    );
    const reviewMissing = fill(
      this.el<HTMLSelectElement>("translation-review-profile"),
      "translation.reviewProfile",
    );
    const draftPick = String(getPref("translation.draftProfile") || "");
    const reviewPick = String(getPref("translation.reviewProfile") || "");
    const sameProfile =
      Boolean(draftPick) &&
      draftPick === reviewPick &&
      profiles.some((profile) => profile.id === draftPick);
    hint.textContent =
      draftMissing || reviewMissing
        ? getString("translation-profile-missing")
        : sameProfile
          ? getString("pref-translation-same-profile")
          : "";
  }

  // ---- connectivity test

  private initTest() {
    this.el("test-run").addEventListener("click", () => void this.runTest());
    this.el("test-cancel").addEventListener("click", () => this.stopTests());
    this.el("test-copy").addEventListener("click", () => this.copyOutput());
    this.el("test-help").addEventListener("click", () => {
      for (const id of [
        "test-help-chat",
        "test-help-embed",
        "test-help-network",
      ]) {
        this.line("info", getString(id));
      }
    });
    this.line("info", getString("test-idle"));
  }

  private output() {
    return this.el("test-output");
  }

  private line(kind: TestKind, text: string) {
    const out = this.output();
    ztoolkit.UI.appendElement(
      {
        tag: "div",
        namespace: "html",
        classList: ["glossa-line", `glossa-line-${kind}`],
        properties: { textContent: text },
      },
      out,
    );
    out.scrollTop = out.scrollHeight;
  }

  private setTesting(on: boolean) {
    this.el<HTMLButtonElement>("test-run").disabled = on;
    this.el<HTMLButtonElement>("profile-test-all").disabled =
      on || !getProfiles().length;
    this.el("test-cancel").hidden = !on;
    if (on) this.el("test-copy").hidden = true;
  }

  private stopTests() {
    this.stopQueue = true;
    for (const cancel of this.cancels) cancel();
    this.cancels.clear();
  }

  private async runTest() {
    await this.flushPendingEdits();
    let cfg = readActiveConfig();
    if (cfg.urlMode === "full" && !looksLikeFullUrl(cfg.url)) {
      if (this.confirm(getString("test-url-mismatch"))) {
        setPref("api.urlMode", "base");
        cfg = readActiveConfig();
      }
    }
    this.output().replaceChildren();
    this.stopQueue = false;
    this.setTesting(true);
    try {
      const outcome = await testConnection(
        cfg,
        (kind, text) => this.line(kind, text),
        (cancel) => this.cancels.add(cancel),
      );
      this.line(
        "info",
        getString("test-done", {
          args: { seconds: (outcome.ms / 1000).toFixed(1) },
        }),
      );
      this.el("test-copy").hidden =
        outcome.chat === "ok" && outcome.embed !== "error";
    } finally {
      this.cancels.clear();
      this.setTesting(false);
    }
  }

  /** Test every saved profile, three at a time, without switching to it. */
  private async testAll() {
    await this.flushPendingEdits();
    const profiles = getProfiles();
    if (!profiles.length) return;
    const out = this.output();
    out.replaceChildren();
    const table = ztoolkit.UI.appendElement(
      {
        tag: "table",
        namespace: "html",
        classList: ["glossa-results"],
        children: [
          {
            tag: "tr",
            namespace: "html",
            children: [
              "test-all-profile",
              "test-all-chat",
              "test-all-embed",
              "test-all-time",
              "",
            ].map((id) => ({
              tag: "th",
              namespace: "html",
              properties: { textContent: id ? getString(id) : "" },
            })),
          },
        ],
      },
      out,
    ) as HTMLTableElement;

    const rows = new Map<string, HTMLTableCellElement[]>();
    for (const profile of profiles) {
      const row = ztoolkit.UI.appendElement(
        {
          tag: "tr",
          namespace: "html",
          children: [
            {
              tag: "td",
              namespace: "html",
              properties: { textContent: profile.name },
            },
            { tag: "td", namespace: "html", properties: { textContent: "…" } },
            { tag: "td", namespace: "html", properties: { textContent: "…" } },
            { tag: "td", namespace: "html" },
            {
              tag: "td",
              namespace: "html",
              children: [
                {
                  tag: "button",
                  namespace: "html",
                  properties: { textContent: getString("test-all-use") },
                  listeners: [
                    {
                      type: "click",
                      listener: () => void this.switchProfile(profile),
                    },
                  ],
                },
              ],
            },
          ],
        },
        table,
      ) as HTMLElement;
      rows.set(profile.id, [
        ...row.querySelectorAll("td"),
      ] as HTMLTableCellElement[]);
    }

    const started = Date.now();
    const queue = [...profiles];
    let passed = 0;
    this.stopQueue = false;
    this.setTesting(true);
    const worker = async () => {
      while (queue.length && !this.stopQueue) {
        const profile = queue.shift()!;
        const [, chat, embed, time] = rows.get(profile.id)!;
        const outcome = await testConnection(
          resolveProfile(profile),
          () => {},
          (cancel) => this.cancels.add(cancel),
        );
        mark(
          chat,
          outcome.chat === "ok"
            ? "ok"
            : outcome.chat === "warn"
              ? "warn"
              : "error",
          outcome.chatDetail,
        );
        mark(
          embed,
          outcome.embed === "ok"
            ? "ok"
            : outcome.embed === "error"
              ? "error"
              : "info",
          outcome.embedDetail,
        );
        time.textContent = `${(outcome.ms / 1000).toFixed(1)} s`;
        if (outcome.chat === "ok" && outcome.embed !== "error") passed++;
      }
    };
    try {
      await Promise.all([worker(), worker(), worker()]);
    } finally {
      this.cancels.clear();
      this.setTesting(false);
    }
    this.line(
      "info",
      getString("test-all-summary", {
        args: {
          passed,
          total: profiles.length,
          seconds: ((Date.now() - started) / 1000).toFixed(1),
        },
      }),
    );
  }

  private copyOutput() {
    const text = [...this.output().querySelectorAll(".glossa-line, tr")]
      .map((node) =>
        node.localName === "tr"
          ? [...node.children].map((cell) => cell.textContent).join("\t")
          : node.textContent,
      )
      .join("\n");
    Zotero.Utilities.Internal.copyTextToClipboard(text);
    this.line("info", getString("test-copied"));
  }

  // ---- storage

  /** An `<x>.enabled` checkbox owns the controls in its own row. */
  private applyOptionToggle(key: string) {
    const toggle = this.root.querySelector<HTMLInputElement>(
      `input[type="checkbox"][data-pref="${key}"]`,
    );
    const row = toggle?.closest(".glossa-row") as HTMLElement | null;
    if (!toggle || !row) return;
    const on = toggle.checked;
    row.classList.toggle("glossa-row-off", !on);
    for (const control of row.querySelectorAll<Control>(
      ".glossa-field input, .glossa-field select, .glossa-field textarea",
    )) {
      control.disabled = !on;
    }
  }

  // ---- glossary

  /** Term count plus the entry point to the local glossary manager. */
  private initGlossary() {
    const count = this.el("glossary-count");
    const render = () => {
      count.textContent = getString("pref-glossary-count", {
        args: { count: glossary.list().length },
      });
    };
    render();
    this.cleanup.push(glossary.subscribe(render));
    void glossary.ensureLoaded().then(render, (error) => {
      ztoolkit.log("[Glossa] glossary load failed", error);
      count.textContent = getString("glossary-load-error");
    });
    this.el("glossary-open").addEventListener("click", () => {
      openGlossaryManager();
    });
  }

  private initStorage() {
    const dir = conversationsDir();
    this.el("storage-path").textContent = dir;
    this.el("storage-open").addEventListener("click", async () => {
      try {
        await io().makeDirectory(dir, {
          createAncestors: true,
          ignoreExisting: true,
        });
        await Zotero.File.reveal(dir);
      } catch (error) {
        ztoolkit.log("[Glossa] cannot open storage folder", error);
      }
    });
  }
}

/** Stable detail codes from the PaddleOCR connection probe → FTL labels. */
const MARKDOWN_TEST_KEYS: Record<string, string> = {
  ok: "markdown-test-ok",
  "no-token": "markdown-test-no-token",
  disabled: "markdown-test-disabled",
  network: "markdown-test-network",
  "bad-endpoint": "markdown-test-bad-endpoint",
  "bad-token": "markdown-test-bad-token",
  "rate-limited": "markdown-test-rate-limited",
  "api-error": "markdown-test-api-error",
  unsupported: "markdown-test-unsupported",
};

function markdownTestLabel(detail: string): string {
  return getString(MARKDOWN_TEST_KEYS[detail] || "markdown-test-unknown");
}

function protocolShortName(protocol: Protocol): string {
  if (protocol === "openai-responses") return "Responses";
  if (protocol === "anthropic-messages") return "Messages";
  return "Chat";
}

function applyChatPreset(preset: ChatPreset) {
  setPref("api.url", preset.url);
  setPref("api.urlMode", preset.urlMode);
  setPref("api.protocol", preset.protocol);
  // Current Claude models reject temperature.
  if (preset.protocol === "anthropic-messages") {
    setPref("api.temperature.enabled", false);
  }
}

function mark(cell: HTMLElement, kind: TestKind, detail: string) {
  cell.textContent = { ok: "✓", warn: "⚠", error: "✗", info: "–", request: "" }[
    kind
  ];
  cell.title = detail;
  cell.className = `glossa-line-${kind}`;
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const msg = (error as any)?.message;
  if (typeof msg === "string" && msg) return msg;
  return String(error);
}

function isInput(control: Control): control is HTMLInputElement {
  return control.localName === "input";
}

function isCheckbox(control: Control): control is HTMLInputElement {
  return isInput(control) && control.type === "checkbox";
}
