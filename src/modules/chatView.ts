import { config } from "../../package.json";
import type { AgentApprovalBatch } from "../utils/agentApproval";
import type { AgentStepSummary, ParsedGlossaLink } from "../utils/agentLoop";
import { DEFAULT_SYSTEM_PROMPT } from "../utils/config";
import {
  buildSessionContextOverview,
  computeQuickContextMeter,
  formatTokenCount,
  type SessionContextOverview,
} from "../utils/contextMetrics";
import { getString } from "../utils/locale";
import { getPref, setPref } from "../utils/prefs";
import { asItem, getActiveReader, hasActiveLibraryView } from "../utils/reader";
import { boardDedupeKey, type BoardMode } from "../utils/board";
import {
  addContextItem,
  removeContextItem,
  summarizeContextItems,
  type ContextItem,
  type ContextItemInput,
  type ContextItemKind,
} from "../utils/contextTray";
import {
  GLOBAL_CONVERSATION_KEY,
  buildTurnContextAnchor,
  getPinnedCollections,
  getPinnedLibraries,
  liveViewCollections,
  liveViewItems,
  liveViewLibraries,
  mergeCohortItems,
  mergePinnedCollections,
  mergePinnedLibraries,
  removeCohortItem,
  removePinnedCollection,
  removePinnedLibrary,
  resolveEffectiveScope,
  sessionMatchesItem,
  shortScopeTitle,
  turnContextSignature,
  type LiveViewDescriptor,
  type PinnedCollectionRef,
  type PinnedLibraryRef,
  type ScopeItemRef,
  type SessionContextMeta,
  type TurnContextAnchor,
} from "../utils/workspaceScope";
import {
  renderQuestion,
  targetFor,
  targetForScope,
  type ContextMode,
  type Target,
} from "./context";
import { conversations, type Session, type StoreEvent } from "./conversations";
import type { Turn } from "../utils/history";
import { board, type BoardAddInput } from "./board";
import {
  createBoardPanel,
  parseBoardItemKey,
  type BoardPanel,
} from "./boardUI";
import { openGlossaryManager } from "./glossaryUI";
import { renderMarkdown } from "./markdown";
import { runner } from "./runner";
import { saveSessionNote } from "./notes";
import {
  applyProfile,
  getProfiles,
  matchingProfileId,
  readConfig,
  resolveAgentConfig,
} from "./settings";

const LOGO_ICON = `chrome://${config.addonRef}/content/icons/favicon.svg`;

export type GlobalAgentHost = {
  getLiveView(): LiveViewDescriptor;
  subscribeLiveView(listener: () => void): () => void;
  getQuickScopeOptions(): {
    selectedItems: ScopeItemRef[];
    collections: PinnedCollectionRef[];
    collection?: PinnedCollectionRef;
    library: PinnedLibraryRef;
    allLibraries: PinnedLibraryRef[];
  };
  getFollowLive(): boolean;
  setFollowLive(follow: boolean): void;
  getSharedDraft(): { text: string; items: ContextItem[] };
  setSharedDraft(text: string, items: ContextItem[]): void;
  getActiveConvoKey(): string;
  setActiveConvoKey(key: string): void;
  onClose(): void;
};

export type ChatViewOptions = {
  /** Show "Glossa" in the header; the item pane section has its own. */
  title?: boolean;
  /** Mount the shared board strip above the header. */
  board?: boolean;
  /** Legacy workspace flag; superseded by `globalHost`. */
  workspace?: boolean;
  /** Unified app-wide persistent Agent host controller. */
  globalHost?: GlobalAgentHost;
  onEscape?: () => void;
  /** Re-resolve the target before sending (the floating panel follows tabs). */
  resolveTarget?: () => Target;
};

const views = new Set<ChatView>();
let prefObservers: symbol[] = [];

/** Pref observers shared by all views, registered once. */
export function initChatViews() {
  const watch = (key: string, fn: (view: ChatView) => void) => {
    prefObservers.push(
      Zotero.Prefs.registerObserver(
        `${config.prefsPrefix}.${key}`,
        () => views.forEach(fn),
        true,
      ),
    );
  };
  watch("chat.contextMode", (view) => view.renderMode());
  watch("chat.agentMode", (view) => view.renderMode());
  for (const key of [
    "profiles",
    "profiles.active",
    "agent.profile",
    "api.model",
    "api.protocol",
    "api.url",
  ]) {
    watch(key, (view) => view.renderProfiles());
  }
}

export function disposeChatViews() {
  for (const symbol of prefObservers) Zotero.Prefs.unregisterObserver(symbol);
  prefObservers = [];
  for (const view of [...views]) view.dispose();
}

type PendingElements = {
  reasoningBtn: HTMLButtonElement;
  reasoningPane: HTMLDivElement;
  reasoningBody: HTMLElement;
  stepsBtn: HTMLButtonElement;
  stepsPane: HTMLDivElement;
  stepsBody: HTMLElement;
  approvalHost: HTMLDivElement;
  answer: HTMLElement;
};

/**
 * The chat UI for one conversation: header, transcript + sticky board, composer.
 * It keeps no conversation state of its own; every render reads the store,
 * so a view created mid-answer catches up on its first render.
 */
export class ChatView {
  readonly root: HTMLDivElement;
  private target?: Target;
  private unsubscribe: () => void;
  private readonly boardPanel?: BoardPanel;
  private unsubscribeBoard: () => void;
  private unsubscribeLive?: () => void;
  private boardButtonKeys = new WeakMap<HTMLButtonElement, string>();
  private boardErrorTimers = new WeakMap<HTMLElement, number>();
  private frame = 0;
  private fullRenderQueued = false;
  private pendingEls?: PendingElements;
  private lastPendingStepsRef?: AgentStepSummary[];
  private lastPendingApprovalSig = "";
  private lastPendingAnswerMd = "";
  private contextItems: ContextItem[] = [];
  private expandedContextId?: string;
  private attachPaperWithContext = false;
  private shownSession = "";
  private liveStepsUserToggled?: "open" | "closed";
  private approvalBatchId = "";
  private approvalPreviewOpen = new Map<string, boolean>();
  private ctxInspectorOpen = false;
  private ctxInspectorExpanded = new Map<string, boolean>();
  private workspaceAgentOn = true;
  private drafts = new Map<
    string,
    { text: string; items: ContextItem[]; attachPaper?: boolean }
  >();
  private savingNote = false;
  private editingSessionId?: string;
  private editingConvoKey?: string;
  private historyFilter: "all" | "current" = "all";
  private popoverEl?: HTMLDivElement;
  private popoverDismiss?: () => void;
  private popoverTimer?: number;

  constructor(
    private readonly win: Window,
    container: Element,
    private readonly options: ChatViewOptions = {},
  ) {
    this.root = this.build(container);
    if (this.options.globalHost) {
      this.root.classList.add("glossa-global-chat", "glossa-host-dock");
    }
    // Sticky-note board floats pinned at the top edge of the conversation stage.
    if (this.options.board) {
      this.boardPanel = createBoardPanel(this.win, {
        onJump: (itemKey) => void this.jumpToItem(itemKey),
        onAddToChat: (entry) => {
          this.addContext(
            {
              kind: "text",
              text: entry.translation,
              label: getString("board-note-badge"),
              ...(entry.itemKey && entry.itemKey !== "0/global"
                ? { sourceKey: entry.itemKey, sourceTitle: entry.itemTitle }
                : {}),
            },
            true,
          );
        },
      });
      this.root.querySelector(".glossa-stage")?.prepend(this.boardPanel.root);
    }
    this.unsubscribe = conversations.subscribe((event) =>
      this.onStoreEvent(event),
    );
    // Only button labels change on board events; the transcript is untouched.
    this.unsubscribeBoard = board.subscribe(() => this.refreshBoardButtons());
    if (this.options.globalHost) {
      this.unsubscribeLive = this.options.globalHost.subscribeLiveView(() =>
        this.onLiveViewChanged(),
      );
      this.syncFromGlobalHost();
    }
    views.add(this);
    this.renderProfiles();
    this.renderMode();
    this.renderAll(true);
    // The board may finish loading after the first cards were rendered.
    void board.ensureLoaded().then(
      () => this.refreshBoardButtons(),
      () => this.refreshBoardButtons(),
    );
  }

  dispose() {
    this.dismissCopyMenu();
    this.dismissPopover();
    this.unsubscribe();
    this.unsubscribeBoard();
    this.unsubscribeLive?.();
    this.unsubscribeLive = undefined;
    this.boardPanel?.dispose();
    views.delete(this);
    if (this.frame) this.win.cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.root.remove();
  }

  get key() {
    return this.target?.key;
  }

  /** Export current unsent prompt and staged excerpts for cross-host handoff. */
  exportDraft(): { text: string; items: ContextItem[] } {
    return {
      text: this.input?.value || "",
      items: [...this.contextItems],
    };
  }

  /** Synchronize target, live scope chips, and one-shot pre-mount staged items from the global host. */
  syncFromGlobalHost() {
    const host = this.options.globalHost;
    if (!host) return;
    const key = host.getActiveConvoKey() || GLOBAL_CONVERSATION_KEY;
    const nextTarget = this.buildStorageTarget(key);
    const shared = host.getSharedDraft();
    const changed = this.target?.key !== nextTarget.key;
    this.target = nextTarget;
    const convo = conversations.get(nextTarget.key, nextTarget.label);
    if (!convo.loaded) {
      void conversations.ensureLoaded(nextTarget.key, nextTarget.label);
    }
    this.syncSession();
    // Consume any one-shot pre-mount handoff (e.g. reader excerpt staged
    // before the dock finished mounting) without leaking across sessions.
    if (shared.text || shared.items.length) {
      if (!this.input.value && shared.text) {
        this.input.value = shared.text;
      }
      for (const item of shared.items) {
        const res = addContextItem(this.contextItems, item);
        if (res.added) this.contextItems = res.items;
      }
      host.setSharedDraft("", []);
    }
    this.renderLabel();
    this.renderScopeBar();
    this.syncContextTray();
    this.renderAll(changed);
  }

  private buildStorageTarget(key: string): Target {
    if (key === GLOBAL_CONVERSATION_KEY) {
      return {
        key: GLOBAL_CONVERSATION_KEY,
        label: getString("agent-window-title"),
      };
    }
    const parsed = parseBoardItemKey(key);
    if (parsed) {
      const item = Zotero.Items.getByLibraryAndKey(
        parsed.libraryID,
        parsed.key,
      );
      if (item && typeof item === "object") {
        return targetFor(item);
      }
    }
    return { key, label: key };
  }

  private onLiveViewChanged() {
    this.renderScopeBar();
    this.syncContextToggle();
    if (!this.part(".glossa-session-panel").hidden) {
      this.preloadActivePaperLegacy();
      this.renderSessions();
    }
  }

  private getActiveLivePaper(): ScopeItemRef | undefined {
    const live = this.options.globalHost?.getLiveView();
    if (!live) return undefined;
    if (live.kind === "reader") {
      return {
        libraryID: live.libraryID,
        itemKey: live.itemKey,
        title: live.title,
        ...(live.year !== undefined ? { year: live.year } : {}),
      };
    }
    if (live.kind === "library-items" && live.items.length === 1) {
      return live.items[0];
    }
    return undefined;
  }

  private preloadActivePaperLegacy() {
    const active = this.getActiveLivePaper();
    if (!active) return;
    const legacyKey = `${active.libraryID}/${active.itemKey}`;
    const convo = conversations.get(legacyKey, active.title);
    if (!convo.loaded) {
      void conversations.ensureLoaded(legacyKey, active.title);
    }
  }

  private syncSharedDraftToHost() {
    // Drafts are strictly scoped per (convoKey, sessionId) in `this.drafts`.
    // Keep the host handoff buffer clear so pre-mount staging never leaks.
    if (!this.options.globalHost) return;
    const shared = this.options.globalHost.getSharedDraft();
    if (shared.text || shared.items.length) {
      this.options.globalHost.setSharedDraft("", []);
    }
  }

  setTarget(target: Target) {
    const changed = this.target?.key !== target.key;
    this.target = target;
    this.renderLabel();
    if (!changed) return;
    const convo = conversations.get(target.key, target.label);
    this.renderAll(true);
    if (!convo.loaded)
      void conversations.ensureLoaded(target.key, target.label);
  }

  focus() {
    this.input.focus({ preventScroll: true });
  }

  /**
   * Append a text, figure, table or equation context item to the composer's
   * multi-context workbench (deduplicated) and optionally focus the input.
   */
  addContext(item: ContextItemInput, focus = true): boolean {
    const res = addContextItem(this.contextItems, item);
    if (res.added) {
      this.contextItems = res.items;
      this.syncContextTray();
      this.syncSharedDraftToHost();
      this.renderContextMeter();
    }
    if (focus) this.input.focus({ preventScroll: true });
    return res.added || res.duplicate;
  }

  /** Legacy helper: add a plain text selection to the context workbench. */
  prefillSelection(text: string, page?: number, focus = true) {
    const quoted = text.replace(/\s+/g, " ").trim();
    if (!quoted) return;
    this.addContext({ kind: "text", text: quoted, page }, focus);
  }

  // ---- DOM

  private get input() {
    return this.root.querySelector("textarea") as HTMLTextAreaElement;
  }

  private get contextTray() {
    return this.root.querySelector(".glossa-context-tray") as HTMLElement;
  }

  private contextKindLabels(): Record<ContextItemKind, string> {
    return {
      text: getString("context-kind-text"),
      figure: getString("context-kind-figure"),
      table: getString("context-kind-table"),
      equation: getString("context-kind-equation"),
    };
  }

  private isAgentActive(): boolean {
    return this.options.workspace ? this.workspaceAgentOn : useAgentMode();
  }

  private syncContextToggle() {
    const toggle = this.root.querySelector<HTMLButtonElement>(
      ".glossa-paper-toggle",
    );
    const agentToggle = this.root.querySelector<HTMLButtonElement>(
      ".glossa-agent-toggle",
    );
    const agentOn = this.isAgentActive();
    if (agentToggle) {
      agentToggle.textContent = getString("agent-toggle");
      agentToggle.title = getString("agent-toggle-tip");
      agentToggle.setAttribute("aria-pressed", String(agentOn));
      agentToggle.classList.toggle("glossa-toggle-active", agentOn);
    }
    const hasItems = this.contextItems.length > 0;
    if (agentOn || this.options.workspace) {
      if (toggle) toggle.hidden = true;
      this.input.placeholder = getString(
        hasItems
          ? "context-placeholder"
          : agentOn
            ? "composer-placeholder-agent"
            : "composer-placeholder-chat",
      );
      return;
    }
    if (toggle) toggle.hidden = false;
    if (hasItems) {
      this.input.placeholder = getString("context-placeholder");
      if (toggle) {
        toggle.textContent = getString("context-attach-paper");
        toggle.title = getString("context-attach-paper-tip");
        toggle.setAttribute(
          "aria-pressed",
          String(this.attachPaperWithContext),
        );
        toggle.classList.toggle(
          "glossa-toggle-active",
          this.attachPaperWithContext,
        );
      }
      return;
    }
    const usePaper = usePaperContext();
    this.input.placeholder = getString(
      usePaper ? "composer-placeholder-paper" : "composer-placeholder-chat",
    );
    if (toggle) {
      toggle.textContent = getString("context-use-paper");
      toggle.title = getString("context-use-paper-tip");
      toggle.setAttribute("aria-pressed", String(usePaper));
      toggle.classList.toggle("glossa-toggle-active", usePaper);
    }
  }

  private toggleAgentMode() {
    if (this.options.workspace) {
      this.workspaceAgentOn = !this.workspaceAgentOn;
    } else {
      setPref("chat.agentMode", !useAgentMode());
    }
    this.syncContextToggle();
  }

  private togglePaperContext() {
    if (this.contextItems.length > 0) {
      this.attachPaperWithContext = !this.attachPaperWithContext;
      this.syncContextToggle();
      return;
    }
    setPref("chat.contextMode", usePaperContext() ? "chat" : "related");
    this.syncContextToggle();
  }

  private syncContextTray() {
    const tray = this.contextTray;
    if (!tray) return;
    const count = this.contextItems.length;
    tray.hidden = count === 0;
    this.input.classList.remove("glossa-needs-input");
    if (!count) {
      this.expandedContextId = undefined;
      this.attachPaperWithContext = false;
      this.syncContextToggle();
      return;
    }
    this.syncContextToggle();
    const titleEl = tray.querySelector(".glossa-ctx-title") as HTMLElement;
    const clearBtn = tray.querySelector(
      ".glossa-ctx-clear",
    ) as HTMLButtonElement;
    const listEl = tray.querySelector(".glossa-ctx-list") as HTMLElement;
    titleEl.textContent = getString("context-tray-title", { args: { count } });
    clearBtn.hidden = count < 2;

    const doc = this.win.document;
    const kindLabels = this.contextKindLabels();
    const frag = doc.createDocumentFragment();
    for (const item of this.contextItems) {
      const expanded = this.expandedContextId === item.id;
      const card = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLDivElement;
      card.className = expanded
        ? "glossa-ctx-item glossa-ctx-expanded"
        : "glossa-ctx-item";

      const row = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLDivElement;
      row.className = "glossa-ctx-row";

      if (item.image) {
        const img = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "img",
        ) as HTMLImageElement;
        img.className = "glossa-ctx-thumb";
        img.src = `data:${item.image.mimeType};base64,${item.image.data}`;
        img.alt = item.caption || kindLabels[item.kind];
        row.append(img);
      } else {
        const icon = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "span",
        ) as HTMLSpanElement;
        icon.className = `glossa-ctx-icon glossa-ctx-icon-${item.kind}`;
        icon.textContent =
          item.kind === "equation"
            ? "∑"
            : item.kind === "table"
              ? "⊞"
              : item.kind === "figure"
                ? "◫"
                : "¶";
        row.append(icon);
      }

      const main = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLDivElement;
      main.className = "glossa-ctx-main";

      const meta = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLDivElement;
      meta.className = "glossa-ctx-meta";
      const metaParts = [item.label || kindLabels[item.kind]];
      if (item.sourceTitle) {
        metaParts.push(shortScopeTitle(item.sourceTitle, 20));
      }
      if (item.page) {
        metaParts.push(
          getString("context-page-label", { args: { page: item.page } }),
        );
      }
      if (item.kind === "text" && item.text) {
        metaParts.push(
          getString("context-words", { args: { words: wordCount(item.text) } }),
        );
      }
      meta.textContent = metaParts.join(" · ");
      if (item.sourceTitle) meta.title = item.sourceTitle;

      const preview = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLDivElement;
      preview.className = "glossa-ctx-preview";
      const snippet = (
        item.caption ||
        item.text ||
        item.comment ||
        getString("context-preview-empty")
      )
        .replace(/\s+/g, " ")
        .trim();
      preview.textContent = snippet;
      preview.title = snippet;
      main.append(meta, preview);

      const removeBtn = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "button",
      ) as HTMLButtonElement;
      removeBtn.type = "button";
      removeBtn.className = "glossa-ctx-remove";
      removeBtn.textContent = "×";
      removeBtn.title = getString("context-item-remove");
      removeBtn.setAttribute("aria-label", getString("context-item-remove"));
      removeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.contextItems = removeContextItem(this.contextItems, item.id);
        if (this.expandedContextId === item.id) {
          this.expandedContextId = undefined;
        }
        this.syncContextTray();
        this.syncSharedDraftToHost();
        this.input.focus({ preventScroll: true });
      });

      row.addEventListener("click", () => {
        this.expandedContextId = expanded ? undefined : item.id;
        this.syncContextTray();
      });
      row.append(main, removeBtn);
      card.append(row);

      if (expanded) {
        const detail = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "div",
        ) as HTMLDivElement;
        detail.className = "glossa-ctx-detail";
        if (item.image) {
          const big = doc.createElementNS(
            "http://www.w3.org/1999/xhtml",
            "img",
          ) as HTMLImageElement;
          big.className = "glossa-ctx-detail-img";
          big.src = `data:${item.image.mimeType};base64,${item.image.data}`;
          big.alt = item.caption || kindLabels[item.kind];
          detail.append(big);
        }
        const detailText = [item.caption, item.text, item.comment]
          .filter(Boolean)
          .join("\n\n");
        if (detailText) {
          const body = doc.createElementNS(
            "http://www.w3.org/1999/xhtml",
            "div",
          ) as HTMLDivElement;
          body.className = "glossa-ctx-detail-text";
          renderMarkdown(body, detailText);
          detail.append(body);
        }
        card.append(detail);
      }

      frag.append(card);
    }
    listEl.replaceChildren(frag);
    this.renderContextMeter();
  }

  private get transcript() {
    return this.root.querySelector(".glossa-transcript") as HTMLDivElement;
  }

  private part<T extends HTMLElement>(selector: string) {
    return this.root.querySelector(selector) as T;
  }

  private build(container: Element) {
    const html = "html" as const;
    return ztoolkit.UI.appendElement(
      {
        tag: "div",
        namespace: html,
        classList: ["glossa-chat"],
        listeners: [
          {
            type: "keydown",
            listener: (ev: Event) => {
              const key = ev as KeyboardEvent;
              // Zotero's chrome document has no native copy command for plain
              // text: copy the current selection ourselves on Ctrl+C.
              if (
                (key.ctrlKey || key.metaKey) &&
                !key.shiftKey &&
                !key.altKey &&
                (key.key === "c" || key.key === "C")
              ) {
                if (this.copySelection()) {
                  key.preventDefault();
                  key.stopPropagation();
                }
                return;
              }
              if (key.key !== "Escape") return;
              if (this.popoverEl) {
                key.preventDefault();
                key.stopPropagation();
                this.dismissPopover();
                return;
              }
              if (this.ctxInspectorOpen) {
                key.preventDefault();
                key.stopPropagation();
                this.toggleContextInspector(false);
                this.part(".glossa-ctx-meter")?.focus({
                  preventScroll: true,
                });
                return;
              }
              if (!this.part(".glossa-session-panel").hidden) {
                key.preventDefault();
                key.stopPropagation();
                this.toggleSessions(false);
                this.part(".glossa-session-toggle").focus({
                  preventScroll: true,
                });
                return;
              }
              if (!this.options.onEscape) return;
              key.preventDefault();
              this.options.onEscape();
            },
          },
          {
            type: "contextmenu",
            listener: (ev: Event) => this.onContextMenu(ev as MouseEvent),
          },
        ],
        children: [
          {
            tag: "div",
            namespace: html,
            classList: ["glossa-header"],
            children: [
              ...(this.options.globalHost
                ? [
                    {
                      tag: "img",
                      namespace: html,
                      classList: ["glossa-header-logo"],
                      attributes: { src: LOGO_ICON, alt: "" },
                    },
                  ]
                : this.options.title
                  ? [
                      {
                        tag: "span",
                        namespace: html,
                        classList: ["glossa-title"],
                        properties: {
                          textContent: "Glossa",
                          title: getString("shortcut-hint"),
                        },
                      },
                    ]
                  : []),
              {
                tag: "span",
                namespace: html,
                classList: ["glossa-session-current"],
              },
              ...(!this.options.globalHost
                ? [
                    {
                      tag: "select",
                      namespace: html,
                      classList: ["glossa-profile-select"],
                      listeners: [
                        {
                          type: "change",
                          listener: (ev: Event) =>
                            void this.switchProfile(
                              (ev.target as HTMLSelectElement).value,
                            ),
                        },
                      ],
                    },
                  ]
                : []),
              {
                tag: "button",
                namespace: html,
                classList: ["glossa-new", "glossa-icon-button"],
                attributes: {
                  type: "button",
                  "aria-label": getString("new-chat"),
                  title: getString("new-chat"),
                },
                properties: { innerHTML: COMPOSE_ICON },
                listeners: [
                  { type: "click", listener: () => this.newConversation() },
                ],
              },
              {
                tag: "button",
                namespace: html,
                classList: ["glossa-session-toggle", "glossa-icon-button"],
                attributes: {
                  type: "button",
                  "aria-expanded": "false",
                  "aria-label": getString("session-manage"),
                  title: getString("session-manage"),
                },
                properties: { innerHTML: HISTORY_ICON },
                listeners: [
                  { type: "click", listener: () => this.toggleSessions() },
                ],
              },
              {
                tag: "button",
                namespace: html,
                classList: ["glossa-glossary", "glossa-icon-button"],
                attributes: {
                  type: "button",
                  "aria-label": getString("glossary-title"),
                  title: getString("glossary-title"),
                },
                properties: { innerHTML: GLOSSARY_ICON },
                listeners: [
                  {
                    type: "click",
                    listener: () => void openGlossaryManager(),
                  },
                ],
              },
              ...(this.options.globalHost
                ? [
                    {
                      tag: "button",
                      namespace: html,
                      classList: ["glossa-close-host", "glossa-icon-button"],
                      attributes: {
                        type: "button",
                        "aria-label": getString("workspace-close"),
                        title: getString("workspace-close"),
                      },
                      properties: { innerHTML: CLOSE_ICON },
                      listeners: [
                        {
                          type: "click",
                          listener: () => this.options.globalHost?.onClose(),
                        },
                      ],
                    },
                  ]
                : []),
            ],
          },
          {
            tag: "div",
            namespace: html,
            classList: ["glossa-session-panel"],
            attributes: {
              hidden: "true",
              role: "region",
              "aria-label": getString("session-manage"),
            },
            children: [
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-history-head"],
                children: [
                  {
                    tag: "strong",
                    namespace: html,
                    classList: ["glossa-history-title"],
                    properties: { textContent: getString("history-title") },
                  },
                  {
                    tag: "button",
                    namespace: html,
                    classList: ["glossa-history-new", "glossa-icon-button"],
                    attributes: {
                      type: "button",
                      "aria-label": getString("new-chat"),
                      title: getString("new-chat"),
                    },
                    properties: { innerHTML: COMPOSE_ICON },
                    listeners: [
                      { type: "click", listener: () => this.newConversation() },
                    ],
                  },
                  {
                    tag: "button",
                    namespace: html,
                    classList: ["glossa-history-back", "glossa-icon-button"],
                    attributes: {
                      type: "button",
                      "aria-label": getString("history-back"),
                      title: getString("history-back"),
                    },
                    properties: { innerHTML: CLOSE_ICON },
                    listeners: [
                      {
                        type: "click",
                        listener: () => this.toggleSessions(false),
                      },
                    ],
                  },
                ],
              },
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-history-search"],
                children: [
                  {
                    tag: "span",
                    namespace: html,
                    classList: ["glossa-history-search-icon"],
                    properties: { innerHTML: SEARCH_ICON },
                  },
                  {
                    tag: "input",
                    namespace: html,
                    classList: ["glossa-session-search"],
                    attributes: {
                      type: "search",
                      placeholder: getString("session-search"),
                      "aria-label": getString("session-search"),
                    },
                    listeners: [
                      { type: "input", listener: () => this.renderSessions() },
                    ],
                  },
                ],
              },
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-history-scope"],
                children: [
                  ...(this.options.globalHost
                    ? [
                        {
                          tag: "div",
                          namespace: html,
                          classList: ["glossa-history-filter-tabs"],
                          children: [
                            {
                              tag: "button",
                              namespace: html,
                              classList: [
                                "glossa-history-filter-btn",
                                "glossa-hf-active",
                              ],
                              attributes: {
                                type: "button",
                                "data-filter": "all",
                              },
                              properties: {
                                textContent: getString("history-filter-all"),
                              },
                              listeners: [
                                {
                                  type: "click",
                                  listener: () => {
                                    this.historyFilter = "all";
                                    this.renderSessions();
                                  },
                                },
                              ],
                            },
                            {
                              tag: "button",
                              namespace: html,
                              classList: ["glossa-history-filter-btn"],
                              attributes: {
                                type: "button",
                                "data-filter": "current",
                              },
                              properties: {
                                textContent: getString(
                                  "history-filter-current",
                                ),
                              },
                              listeners: [
                                {
                                  type: "click",
                                  listener: () => {
                                    this.historyFilter = "current";
                                    this.preloadActivePaperLegacy();
                                    this.renderSessions();
                                  },
                                },
                              ],
                            },
                          ],
                        },
                      ]
                    : [
                        {
                          tag: "span",
                          namespace: html,
                          classList: ["glossa-history-scope-label"],
                          properties: {
                            textContent: getString("history-scope"),
                          },
                        },
                      ]),
                  {
                    tag: "span",
                    namespace: html,
                    classList: ["glossa-history-count"],
                  },
                  {
                    tag: "div",
                    namespace: html,
                    classList: ["glossa-history-paper"],
                  },
                ],
              },
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-session-list"],
              },
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-session-rename-form"],
                attributes: { hidden: "true" },
                children: [
                  {
                    tag: "input",
                    namespace: html,
                    classList: ["glossa-session-name"],
                    attributes: {
                      type: "text",
                      maxlength: "120",
                      "aria-label": getString("session-rename"),
                    },
                    listeners: [
                      {
                        type: "keydown",
                        listener: (ev: Event) => {
                          const key = ev as KeyboardEvent;
                          if (key.isComposing) return;
                          if (key.key === "Enter") {
                            key.preventDefault();
                            this.saveSessionName();
                          }
                        },
                      },
                    ],
                  },
                  {
                    tag: "button",
                    namespace: html,
                    properties: { textContent: getString("session-save-name") },
                    listeners: [
                      { type: "click", listener: () => this.saveSessionName() },
                    ],
                  },
                ],
              },
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-session-status"],
                attributes: { role: "status", "aria-live": "polite" },
              },
            ],
          },
          {
            tag: "div",
            namespace: html,
            classList: ["glossa-stage"],
            children: [
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-transcript"],
              },
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-ctx-inspector"],
                attributes: {
                  hidden: "true",
                  role: "region",
                  "aria-label": getString("ctx-inspector-title"),
                },
              },
            ],
          },
          {
            tag: "div",
            namespace: html,
            classList: ["glossa-composer"],
            children: [
              ...(this.options.globalHost
                ? [
                    {
                      tag: "div",
                      namespace: html,
                      classList: ["glossa-scope-bar"],
                    },
                  ]
                : []),
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-context-tray"],
                attributes: { hidden: "true" },
                children: [
                  {
                    tag: "div",
                    namespace: html,
                    classList: ["glossa-ctx-header"],
                    children: [
                      {
                        tag: "span",
                        namespace: html,
                        classList: ["glossa-ctx-title"],
                      },
                      {
                        tag: "button",
                        namespace: html,
                        classList: ["glossa-ctx-clear"],
                        attributes: { type: "button", hidden: "true" },
                        properties: {
                          textContent: getString("context-tray-clear"),
                        },
                        listeners: [
                          {
                            type: "click",
                            listener: () => {
                              this.contextItems = [];
                              this.expandedContextId = undefined;
                              this.attachPaperWithContext = false;
                              this.syncContextTray();
                              this.syncSharedDraftToHost();
                              this.input.focus({ preventScroll: true });
                            },
                          },
                        ],
                      },
                    ],
                  },
                  {
                    tag: "div",
                    namespace: html,
                    classList: ["glossa-ctx-list"],
                  },
                ],
              },
              {
                tag: "textarea",
                namespace: html,
                attributes: {
                  rows: "2",
                  placeholder: getString("composer-placeholder-paper"),
                },
                listeners: [
                  {
                    type: "keydown",
                    listener: (ev: Event) => {
                      const event = ev as KeyboardEvent;
                      // Enter also confirms an IME candidate; let it.
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.isComposing
                      ) {
                        event.preventDefault();
                        void this.send();
                      }
                    },
                  },
                  { type: "focus", listener: () => this.refreshTarget() },
                  {
                    type: "input",
                    listener: () => {
                      this.syncSharedDraftToHost();
                      this.renderContextMeter();
                      if (this.input.classList.contains("glossa-needs-input")) {
                        this.syncContextTray();
                      }
                    },
                  },
                ],
              },
              {
                tag: "div",
                namespace: html,
                classList: ["glossa-composer-bar"],
                children: [
                  {
                    tag: "button",
                    namespace: html,
                    classList: ["glossa-agent-toggle"],
                    attributes: {
                      type: "button",
                      "aria-pressed": "false",
                    },
                    listeners: [
                      {
                        type: "click",
                        listener: () => this.toggleAgentMode(),
                      },
                    ],
                  },
                  ...(this.options.globalHost
                    ? [
                        {
                          tag: "select",
                          namespace: html,
                          classList: [
                            "glossa-profile-select",
                            "glossa-composer-profile",
                          ],
                          listeners: [
                            {
                              type: "change",
                              listener: (ev: Event) =>
                                void this.switchProfile(
                                  (ev.target as HTMLSelectElement).value,
                                ),
                            },
                          ],
                        },
                      ]
                    : []),
                  {
                    tag: "button",
                    namespace: html,
                    classList: ["glossa-paper-toggle"],
                    attributes: {
                      type: "button",
                      "aria-pressed": "false",
                    },
                    listeners: [
                      {
                        type: "click",
                        listener: () => this.togglePaperContext(),
                      },
                    ],
                  },
                  {
                    tag: "button",
                    namespace: html,
                    classList: ["glossa-ctx-meter"],
                    attributes: {
                      type: "button",
                      "aria-expanded": "false",
                    },
                    listeners: [
                      {
                        type: "click",
                        listener: () => this.toggleContextInspector(),
                      },
                    ],
                  },
                  {
                    tag: "button",
                    namespace: html,
                    classList: ["glossa-stop"],
                    properties: {
                      textContent: getString("stop"),
                      hidden: true,
                    },
                    listeners: [
                      { type: "click", listener: () => runner.stop() },
                    ],
                  },
                  {
                    tag: "button",
                    namespace: html,
                    classList: ["glossa-send"],
                    attributes: {
                      type: "button",
                      title: getString("send"),
                    },
                    properties: { innerHTML: SEND_ICON },
                    listeners: [
                      { type: "click", listener: () => void this.send() },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      container,
    ) as HTMLDivElement;
  }

  // ---- rendering

  private onStoreEvent(event: StoreEvent) {
    if (event.kind === "busy") this.renderBusy();
    if (event.key !== this.key) {
      // Refresh unified history drawer when global or legacy paper history updates.
      if (
        this.options.globalHost &&
        !this.part(".glossa-session-panel").hidden &&
        (event.kind === "loaded" ||
          event.kind === "changed" ||
          event.kind === "session")
      ) {
        this.renderSessions();
      }
      return;
    }
    if (event.kind === "session") {
      this.renderAll(true);
      this.renderScopeBar();
      return;
    }
    if (event.kind === "busy") return;
    // Ignore streaming/step/context updates belonging to a non-active session.
    if (
      event.sessionId &&
      this.key &&
      event.sessionId !== conversations.active(this.key).id &&
      (event.kind === "delta" || event.kind === "pending")
    ) {
      return;
    }
    if (event.kind === "changed" || event.kind === "loaded") {
      this.renderScopeBar();
    }
    this.schedule(event.kind !== "delta" && event.kind !== "pending");
  }

  /** Coalesce store events into one paint per frame. */
  private schedule(full: boolean) {
    this.fullRenderQueued ||= full;
    if (this.frame) return;
    this.frame = this.win.requestAnimationFrame(() => {
      this.frame = 0;
      const full = this.fullRenderQueued || !this.pendingEls;
      this.fullRenderQueued = false;
      try {
        if (full) this.renderAll(false);
        else this.renderPending();
      } catch (error) {
        ztoolkit.log("[Glossa] render failed", error);
      }
    });
  }

  private renderLabel() {
    const title = this.root.querySelector<HTMLElement>(".glossa-title");
    if (title) {
      title.title = [
        this.target?.label || getString("no-context"),
        getString("shortcut-hint"),
      ].join("\n");
    }
  }

  private renderAll(forceScroll: boolean) {
    const out = this.transcript;
    const follow = forceScroll || isNearEnd(out);
    out.replaceChildren();
    this.pendingEls = undefined;
    this.lastPendingStepsRef = undefined;
    this.lastPendingApprovalSig = "";
    this.lastPendingAnswerMd = "";
    this.syncSession();
    this.renderSessions();
    this.renderBusy();
    if (!this.target) return;
    const bucket = conversations.get(this.target.key);
    const convo = conversations.active(this.target.key);
    if (bucket.storageError) {
      const warning = appendBubble(
        out,
        "error",
        getString("session-storage-error"),
      );
      const retry = this.win.document.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "button",
      ) as HTMLButtonElement;
      retry.type = "button";
      retry.textContent = getString("session-storage-retry");
      retry.addEventListener("click", () => {
        retry.disabled = true;
        void conversations.retryStorage(bucket.key);
      });
      warning.append(" ", retry);
      if (!bucket.loaded) return;
    }
    if (!bucket.loaded) {
      appendBubble(out, "hint", getString("loading"));
      return;
    }
    if (!convo.turns.length && !convo.pending && !convo.failed) {
      appendBubble(
        out,
        "hint",
        getString(
          this.options.globalHost || this.options.workspace
            ? "workspace-empty-hint"
            : "empty-hint",
        ),
      );
    }
    let prevUserCtxSig = "";
    let userTurnCount = 0;
    convo.turns.forEach((turn, turnIndex) => {
      const text = turn.display ?? turn.content;
      if (turn.role === "user") {
        userTurnCount++;
        const sig = turnContextSignature(turn.turnContext);
        if (
          turn.turnContext &&
          (userTurnCount === 1 || (sig && sig !== prevUserCtxSig))
        ) {
          this.appendTurnSourceTag(out, turn.turnContext);
        }
        if (sig) prevUserCtxSig = sig;
        appendBubble(out, "user", text);
        return;
      }
      const prevUser =
        turnIndex > 0 && convo.turns[turnIndex - 1]?.role === "user"
          ? convo.turns[turnIndex - 1]
          : undefined;
      const fallbackPaper = prevUser?.turnContext?.activeItem;
      const { card, body } = this.answerBlock(out, {
        reasoning: turn.reasoning,
        source: prevUser?.source,
        steps: turn.agentSteps,
      });
      renderMarkdown(
        body,
        text,
        (link) => void this.handleGlossaLink(link, fallbackPaper),
      );
      this.cardFooter(card, turn, prevUser, convo.id, turnIndex);
    });
    if (convo.failed) {
      // Not in the history: shown struck through, with the reason.
      appendBubble(out, "user", convo.failed.display).classList.add(
        "glossa-dropped",
      );
      appendBubble(out, "error", convo.failed.error);
    }
    if (convo.pending) {
      const pendingSig = turnContextSignature(convo.pending.turnContext);
      if (
        convo.pending.turnContext &&
        (userTurnCount === 0 || (pendingSig && pendingSig !== prevUserCtxSig))
      ) {
        this.appendTurnSourceTag(out, convo.pending.turnContext);
      }
      appendBubble(out, "user", convo.pending.display);
      const pendingCard = this.answerBlock(out, { livePending: true });
      this.pendingEls = {
        reasoningBtn: pendingCard.liveReasoningBtn!,
        reasoningPane: pendingCard.liveReasoningPane!,
        reasoningBody: pendingCard.liveReasoningBody!,
        stepsBtn: pendingCard.liveStepsBtn!,
        stepsPane: pendingCard.liveStepsPane!,
        stepsBody: pendingCard.liveStepsBody!,
        approvalHost: pendingCard.liveApprovalHost!,
        answer: pendingCard.body,
      };
      this.renderPending();
    } else {
      this.liveStepsUserToggled = undefined;
      this.approvalBatchId = "";
      this.approvalPreviewOpen.clear();
    }
    // Cards were rebuilt from the store; re-apply current board membership.
    this.refreshBoardButtons();
    this.renderContextMeter();
    if (follow) out.scrollTop = out.scrollHeight;
  }

  private renderPending() {
    const pending =
      this.target && conversations.active(this.target.key).pending;
    const els = this.pendingEls;
    if (!pending || !els) return;
    const out = this.transcript;
    const follow = isNearEnd(out);
    const stage = pending.stage;
    const hasReasoning = Boolean(pending.reasoning);
    els.reasoningBtn.hidden = !hasReasoning && !stage;
    els.reasoningBtn.textContent =
      stage === "reviewing"
        ? getString("translation-phase-review")
        : stage === "translating"
          ? getString("translation-phase-draft")
          : getString(
              pending.text ? "card-toggle-reasoning" : "reasoning-live",
            );
    els.reasoningBtn.disabled = !hasReasoning;
    els.reasoningBody.textContent = pending.reasoning;
    if (!hasReasoning) els.reasoningPane.hidden = true;

    const steps = pending.steps;
    if (steps && steps.length > 0) {
      if (this.lastPendingStepsRef !== steps) {
        this.lastPendingStepsRef = steps;
        const awaitingStep = steps.find((s) => s.approval === "pending");
        const runningStep = [...steps]
          .reverse()
          .find((s) => s.status === "running");
        els.stepsBtn.hidden = false;
        els.stepsBtn.textContent = awaitingStep
          ? getString("agent-steps-awaiting")
          : runningStep
            ? getString("agent-steps-running", {
                args: { tool: runningStep.tool },
              })
            : getString("agent-steps-toggle", {
                args: { count: steps.length },
              });
        els.stepsBtn.classList.toggle(
          "glossa-meta-running",
          Boolean(runningStep || awaitingStep),
        );
        renderAgentStepsList(this.win.document, els.stepsBody, steps);
      }
      const open =
        this.liveStepsUserToggled !== undefined
          ? this.liveStepsUserToggled === "open"
          : !pending.text && !pending.approval;
      els.stepsPane.hidden = !open;
      els.stepsBtn.setAttribute("aria-expanded", String(open));
      els.stepsBtn.classList.toggle("glossa-meta-active", open);
    } else {
      this.lastPendingStepsRef = undefined;
      els.stepsBtn.hidden = true;
      els.stepsPane.hidden = true;
    }

    const approvalSig =
      pending.approval && pending.approval.items.length > 0
        ? `${pending.approval.batchId}:${pending.approval.items.map((it) => (it.selected ? "1" : "0")).join("")}`
        : "";
    if (approvalSig && pending.approval && this.target) {
      if (this.lastPendingApprovalSig !== approvalSig) {
        this.lastPendingApprovalSig = approvalSig;
        const sessionId = conversations.active(this.target.key).id;
        if (this.approvalBatchId !== pending.approval.batchId) {
          this.approvalBatchId = pending.approval.batchId;
          this.approvalPreviewOpen.clear();
        }
        els.approvalHost.hidden = false;
        this.renderApprovalCard(
          els.approvalHost,
          this.target.key,
          sessionId,
          pending.approval,
        );
      }
    } else if (this.lastPendingApprovalSig || !els.approvalHost.hidden) {
      this.lastPendingApprovalSig = "";
      this.approvalBatchId = "";
      this.approvalPreviewOpen.clear();
      els.approvalHost.hidden = true;
      els.approvalHost.replaceChildren();
    }

    const answerMd =
      pending.text ||
      getString(pending.approval ? "agent-approval-waiting" : "thinking");
    if (this.lastPendingAnswerMd !== answerMd) {
      this.lastPendingAnswerMd = answerMd;
      renderMarkdown(
        els.answer,
        answerMd,
        (link) =>
          void this.handleGlossaLink(link, pending.turnContext?.activeItem),
      );
    }
    this.renderContextMeter();
    if (follow) out.scrollTop = out.scrollHeight;
  }

  private renderApprovalCard(
    host: HTMLElement,
    convoKey: string,
    sessionId: string,
    batch: AgentApprovalBatch,
  ) {
    const doc = this.win.document;
    const ns = "http://www.w3.org/1999/xhtml";
    const items = batch.items;
    const isMulti = items.length > 1;
    const hasDestructive = items.some(
      (it) => it.preview.risk === "destructive",
    );
    const selectedItems = items.filter((it) => it.selected);
    const selectedHasDestructive = selectedItems.some(
      (it) => it.preview.risk === "destructive",
    );

    const card = doc.createElementNS(ns, "div") as HTMLDivElement;
    card.className = hasDestructive
      ? "glossa-approval-card glossa-approval-destructive"
      : "glossa-approval-card";
    card.dataset.batchId = batch.batchId;

    const head = doc.createElementNS(ns, "div") as HTMLDivElement;
    head.className = "glossa-approval-head";
    const headIcon = doc.createElementNS(ns, "span") as HTMLSpanElement;
    headIcon.className = "glossa-approval-head-icon";
    headIcon.textContent = hasDestructive ? "⚠" : "✎";
    const title = doc.createElementNS(ns, "strong") as HTMLElement;
    title.className = "glossa-approval-title";
    title.textContent = hasDestructive
      ? getString("agent-approval-title-destructive")
      : isMulti
        ? getString("agent-approval-title-batch", {
            args: { count: items.length },
          })
        : getString("agent-approval-title-single");
    head.append(headIcon, title);
    card.append(head);

    const list = doc.createElementNS(ns, "div") as HTMLDivElement;
    list.className = "glossa-approval-list";

    for (const item of items) {
      const destructive = item.preview.risk === "destructive";
      const itemEl = doc.createElementNS(ns, "div") as HTMLDivElement;
      itemEl.className = [
        "glossa-approval-item",
        destructive ? "glossa-approval-item-destructive" : "",
        !item.selected ? "glossa-approval-item-unchecked" : "",
      ]
        .filter(Boolean)
        .join(" ");

      const itemHead = doc.createElementNS(ns, "div") as HTMLDivElement;
      itemHead.className = "glossa-approval-item-head";

      if (isMulti) {
        const cb = doc.createElementNS(ns, "input") as HTMLInputElement;
        cb.type = "checkbox";
        cb.className = "glossa-approval-check";
        cb.checked = item.selected;
        cb.addEventListener("change", () => {
          conversations.setPendingApprovalItemSelected(
            convoKey,
            sessionId,
            item.callId,
            cb.checked,
          );
        });
        itemHead.append(cb);
      }

      const badge = doc.createElementNS(ns, "span") as HTMLSpanElement;
      badge.className = destructive
        ? "glossa-ap-badge glossa-ap-badge-destructive"
        : "glossa-ap-badge";
      badge.textContent = approvalActionLabel(item.preview.actionKind);

      const summary = doc.createElementNS(ns, "span") as HTMLSpanElement;
      summary.className = "glossa-ap-summary";
      summary.textContent = item.preview.summary;
      summary.title = item.preview.summary;

      itemHead.append(badge, summary);
      itemEl.append(itemHead);

      if (item.preview.details.length > 0) {
        const detailsEl = doc.createElementNS(ns, "div") as HTMLDivElement;
        detailsEl.className = "glossa-ap-details";
        for (const row of item.preview.details) {
          const rowEl = doc.createElementNS(ns, "div") as HTMLDivElement;
          rowEl.className = "glossa-ap-row";
          const labelEl = doc.createElementNS(ns, "span") as HTMLSpanElement;
          labelEl.className = "glossa-ap-label";
          labelEl.textContent = row.label;
          const valEl = doc.createElementNS(ns, "span") as HTMLSpanElement;
          valEl.className = `glossa-ap-val glossa-ap-val-${row.kind || "text"}`;
          valEl.textContent = row.value;
          rowEl.append(labelEl, valEl);
          detailsEl.append(rowEl);
        }
        itemEl.append(detailsEl);
      }

      if (item.preview.warning) {
        const warnEl = doc.createElementNS(ns, "div") as HTMLDivElement;
        warnEl.className = "glossa-ap-warning";
        warnEl.textContent = `⚠ ${item.preview.warning}`;
        itemEl.append(warnEl);
      }

      if (item.preview.markdownPreview) {
        const detailsBox = doc.createElementNS(
          ns,
          "details",
        ) as HTMLDetailsElement;
        detailsBox.className = "glossa-ap-preview";
        const savedOpen = this.approvalPreviewOpen.get(item.callId);
        detailsBox.open = savedOpen !== undefined ? savedOpen : !isMulti;
        detailsBox.addEventListener("toggle", () => {
          this.approvalPreviewOpen.set(item.callId, detailsBox.open);
        });
        const sumEl = doc.createElementNS(ns, "summary") as HTMLElement;
        sumEl.textContent = getString("agent-approval-preview-toggle");
        const bodyEl = doc.createElementNS(ns, "div") as HTMLDivElement;
        bodyEl.className = "glossa-ap-preview-body glossa-msg";
        renderMarkdown(bodyEl, item.preview.markdownPreview);
        detailsBox.append(sumEl, bodyEl);
        itemEl.append(detailsBox);
      }

      list.append(itemEl);
    }
    card.append(list);

    const actions = doc.createElementNS(ns, "div") as HTMLDivElement;
    actions.className = "glossa-approval-actions";

    const approveBtn = doc.createElementNS(ns, "button") as HTMLButtonElement;
    approveBtn.type = "button";
    approveBtn.className = selectedHasDestructive
      ? "glossa-ap-approve glossa-ap-approve-destructive"
      : "glossa-ap-approve";
    approveBtn.disabled = selectedItems.length === 0;
    approveBtn.textContent = isMulti
      ? getString("agent-approval-approve-count", {
          args: { selected: selectedItems.length, total: items.length },
        })
      : getString("agent-approval-approve");

    const rejectBtn = doc.createElementNS(ns, "button") as HTMLButtonElement;
    rejectBtn.type = "button";
    rejectBtn.className = "glossa-ap-reject";
    rejectBtn.textContent = getString(
      isMulti ? "agent-approval-reject-all" : "agent-approval-reject",
    );

    approveBtn.addEventListener("click", () => {
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      runner.submitApproval(
        selectedItems.map((it) => it.callId),
        batch.batchId,
      );
    });
    rejectBtn.addEventListener("click", () => {
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      runner.rejectApproval(batch.batchId);
    });

    actions.append(approveBtn, rejectBtn);
    card.append(actions);
    host.replaceChildren(card);
  }

  private answerBlock(
    host: Element,
    inspector: {
      reasoning?: string;
      source?: { text: string; truncated: boolean };
      steps?: AgentStepSummary[];
      livePending?: boolean;
    } = {},
  ) {
    const doc = this.win.document;
    const card = ztoolkit.UI.appendElement(
      {
        tag: "div",
        namespace: "html",
        classList: ["glossa-answer-card"],
        children: [
          {
            tag: "div",
            namespace: "html",
            classList: ["glossa-answer-top"],
            children: [
              {
                tag: "div",
                namespace: "html",
                classList: ["glossa-answer-label"],
                properties: { textContent: getString("note-label") },
              },
              {
                tag: "div",
                namespace: "html",
                classList: ["glossa-answer-tools"],
                children: [
                  {
                    tag: "button",
                    namespace: "html",
                    classList: ["glossa-icon-button", "glossa-copy-answer"],
                    attributes: {
                      type: "button",
                      title: getString("copy"),
                      "aria-label": getString("copy"),
                    },
                    properties: { innerHTML: COPY_ICON },
                    listeners: [
                      {
                        type: "click",
                        listener: (ev: Event) => {
                          const btn = ev.currentTarget as HTMLElement;
                          const body = btn
                            .closest(".glossa-answer-card")
                            ?.querySelector(
                              ".glossa-assistant",
                            ) as HTMLElement | null;
                          this.copyText(body ? extractText(body) : "");
                          this.flashCopied(btn);
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            tag: "div",
            namespace: "html",
            classList: ["glossa-msg", "glossa-assistant"],
          },
        ],
      },
      host,
    ) as HTMLElement;

    const tools = card.querySelector(".glossa-answer-tools") as HTMLElement;
    const copyBtn = tools.querySelector(".glossa-copy-answer") as HTMLElement;
    const body = card.querySelector(".glossa-assistant") as HTMLElement;

    const makeToggle = (label: string, title: string) => {
      const btn = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "button",
      ) as HTMLButtonElement;
      btn.type = "button";
      btn.className = "glossa-meta-toggle";
      btn.textContent = label;
      btn.title = title;
      btn.setAttribute("aria-expanded", "false");
      return btn;
    };

    const makePane = (cls: string) => {
      const pane = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLDivElement;
      pane.className = `glossa-inline-inspector ${cls}`;
      pane.hidden = true;
      return pane;
    };

    const panes: Array<{ btn: HTMLButtonElement; pane: HTMLDivElement }> = [];
    const wireToggle = (btn: HTMLButtonElement, pane: HTMLDivElement) => {
      const entry = { btn, pane };
      panes.push(entry);
      btn.addEventListener("click", () => {
        const opening = pane.hidden;
        for (const other of panes) {
          other.pane.hidden = true;
          other.btn.setAttribute("aria-expanded", "false");
          other.btn.classList.remove("glossa-meta-active");
        }
        if (opening) {
          pane.hidden = false;
          btn.setAttribute("aria-expanded", "true");
          btn.classList.add("glossa-meta-active");
        }
      });
    };

    let liveReasoningBtn: HTMLButtonElement | undefined;
    let liveReasoningPane: HTMLDivElement | undefined;
    let liveReasoningBody: HTMLElement | undefined;
    let liveStepsBtn: HTMLButtonElement | undefined;
    let liveStepsPane: HTMLDivElement | undefined;
    let liveStepsBody: HTMLElement | undefined;
    let liveApprovalHost: HTMLDivElement | undefined;

    if (inspector.livePending) {
      liveStepsBtn = makeToggle(
        getString("agent-steps-title"),
        getString("agent-steps-title"),
      );
      liveStepsBtn.hidden = true;
      liveStepsPane = makePane("glossa-inspector-steps");
      liveStepsBody = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLDivElement;
      liveStepsBody.className = "glossa-agent-steps-list";
      liveStepsPane.append(liveStepsBody);
      tools.insertBefore(liveStepsBtn, copyBtn);
      card.insertBefore(liveStepsPane, body);
      wireToggle(liveStepsBtn, liveStepsPane);
      liveStepsBtn.addEventListener("click", () => {
        this.liveStepsUserToggled = liveStepsPane!.hidden ? "closed" : "open";
      });

      liveReasoningBtn = makeToggle(
        getString("reasoning-live"),
        getString("reasoning"),
      );
      liveReasoningBtn.hidden = true;
      liveReasoningPane = makePane("glossa-inspector-reasoning");
      liveReasoningBody = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLDivElement;
      liveReasoningBody.className = "glossa-reasoning-body";
      liveReasoningPane.append(liveReasoningBody);
      tools.insertBefore(liveReasoningBtn, copyBtn);
      card.insertBefore(liveReasoningPane, body);
      wireToggle(liveReasoningBtn, liveReasoningPane);

      liveApprovalHost = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLDivElement;
      liveApprovalHost.className = "glossa-approval-host";
      liveApprovalHost.hidden = true;
      card.insertBefore(liveApprovalHost, body);
    } else {
      if (inspector.steps && inspector.steps.length > 0) {
        const btn = makeToggle(
          getString("agent-steps-toggle", {
            args: { count: inspector.steps.length },
          }),
          getString("agent-steps-title"),
        );
        const pane = makePane("glossa-inspector-steps");
        const list = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "div",
        ) as HTMLDivElement;
        list.className = "glossa-agent-steps-list";
        renderAgentStepsList(doc, list, inspector.steps);
        pane.append(list);
        tools.insertBefore(btn, copyBtn);
        card.insertBefore(pane, body);
        wireToggle(btn, pane);
      }
      if (inspector.reasoning) {
        const btn = makeToggle(
          getString("card-toggle-reasoning"),
          getString("reasoning"),
        );
        const pane = makePane("glossa-inspector-reasoning");
        const content = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "div",
        ) as HTMLDivElement;
        content.className = "glossa-reasoning-body";
        content.textContent = inspector.reasoning;
        pane.append(content);
        tools.insertBefore(btn, copyBtn);
        card.insertBefore(pane, body);
        wireToggle(btn, pane);
      }
      if (inspector.source) {
        const btn = makeToggle(
          getString("card-toggle-context"),
          getString("source-trace"),
        );
        const pane = makePane("glossa-inspector-source");
        const help = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "p",
        ) as HTMLParagraphElement;
        help.className = "glossa-source-help";
        help.textContent = getString(
          inspector.source.truncated
            ? "source-truncated"
            : "source-description",
        );
        const pre = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "pre",
        ) as HTMLPreElement;
        pre.textContent = inspector.source.text;
        pane.append(help, pre);
        tools.insertBefore(btn, copyBtn);
        card.insertBefore(pane, body);
        wireToggle(btn, pane);
      }
    }

    return {
      card,
      body,
      liveReasoningBtn,
      liveReasoningPane,
      liveReasoningBody,
      liveStepsBtn,
      liveStepsPane,
      liveStepsBody,
      liveApprovalHost,
    };
  }

  /**
   * Unified action bar under every committed answer card: supports Pin to Board
   * and Delete for all Q&A notes as well as legacy translation metadata/review.
   */
  private cardFooter(
    card: Element,
    turn: Turn,
    prevUser: Turn | undefined,
    sessionId: string,
    turnIndex: number,
  ) {
    const info = turn.translation;
    const statusKey = info
      ? info.status === "reviewed"
        ? "translation-status-reviewed"
        : info.status === "review-failed"
          ? "translation-status-review-failed"
          : info.status === "stopped"
            ? "translation-status-stopped"
            : info.status === "incomplete"
              ? "translation-status-incomplete"
              : info.mode === "quick"
                ? "translation-status-quick"
                : info.mode === "review"
                  ? "translation-review-title"
                  : "selection-collaborative"
      : undefined;
    const reviewable = Boolean(
      info &&
      info.source &&
      !info.sourceTruncated &&
      info.status !== "incomplete" &&
      turn.content.trim(),
    );
    const key = this.key;
    const bucket = key ? conversations.get(key) : undefined;
    const actionDisabled =
      runner.busy || !bucket || !bucket.loaded || !!bucket.storageError;
    const boardSource = this.resolveBoardSource(sessionId);
    const itemKey = boardSource?.itemKey;
    const boardMode: BoardMode = info ? info.mode : "note";
    const canBoard = Boolean(
      itemKey && turn.content.trim() && info?.status !== "incomplete",
    );
    const boardKey = canBoard
      ? boardDedupeKey({
          itemKey: itemKey!,
          mode: boardMode,
          translation: turn.content,
        })
      : "";
    const boardAdded = boardKey ? board.has(boardKey) : false;
    const noteSource =
      info?.source ?? (prevUser?.display || prevUser?.content || "");
    const host = ztoolkit.UI.appendElement(
      {
        tag: "div",
        namespace: "html",
        classList: ["glossa-translation-meta", "glossa-card-footer"],
        children: [
          ...(info && statusKey
            ? [
                {
                  tag: "span",
                  namespace: "html" as const,
                  classList: [
                    "glossa-translation-chip",
                    `glossa-tl-${info.status}`,
                  ],
                  properties: { textContent: getString(statusKey) },
                },
              ]
            : []),
          ...(info?.translator
            ? [
                {
                  tag: "span",
                  namespace: "html" as const,
                  classList: ["glossa-translation-model"],
                  properties: {
                    textContent: getString("translation-translator", {
                      args: { model: info.translator },
                    }),
                    title: info.translator,
                  },
                },
              ]
            : []),
          ...(info?.reviewer
            ? [
                {
                  tag: "span",
                  namespace: "html" as const,
                  classList: ["glossa-translation-model"],
                  properties: {
                    textContent: getString("translation-reviewer", {
                      args: { model: info.reviewer },
                    }),
                    title: info.reviewer,
                  },
                },
              ]
            : []),
          ...(boardKey
            ? [
                {
                  tag: "button",
                  namespace: "html" as const,
                  classList: ["glossa-board-add"],
                  attributes: {
                    type: "button",
                  },
                  properties: {
                    textContent: getString(
                      boardAdded ? "board-added" : "board-add",
                    ),
                    disabled: boardAdded,
                  },
                  listeners: [
                    {
                      type: "click",
                      listener: (ev: Event) =>
                        void this.addToBoard(
                          ev.currentTarget as HTMLButtonElement,
                          {
                            itemKey: itemKey!,
                            itemTitle:
                              boardSource?.itemTitle ||
                              this.target?.label ||
                              "",
                            translation: info
                              ? {
                                  mode: info.mode,
                                  status: info.status,
                                  source: info.source,
                                  ...(info.sourceTruncated
                                    ? { sourceTruncated: true }
                                    : {}),
                                  ...(info.translator
                                    ? { translator: info.translator }
                                    : {}),
                                  ...(info.reviewer
                                    ? { reviewer: info.reviewer }
                                    : {}),
                                }
                              : {
                                  mode: "note",
                                  status: "draft",
                                  source: noteSource,
                                },
                            text: turn.content,
                          },
                        ),
                    },
                  ],
                },
              ]
            : []),
          {
            tag: "button",
            namespace: "html" as const,
            classList: ["glossa-translation-delete", "glossa-card-delete"],
            attributes: {
              type: "button",
              title: getString("card-delete"),
            },
            properties: {
              textContent: getString("card-delete"),
              disabled: actionDisabled,
            },
            listeners: [
              {
                type: "click",
                listener: () => this.deleteExchange(sessionId, turnIndex),
              },
            ],
          },
          ...(reviewable
            ? [
                {
                  tag: "button",
                  namespace: "html" as const,
                  classList: ["glossa-translation-review"],
                  attributes: { type: "button" },
                  properties: {
                    textContent: getString("translation-review-action"),
                    title: getString("translation-review-action"),
                    disabled: actionDisabled,
                  },
                  listeners: [
                    {
                      type: "click",
                      listener: (ev: Event) => {
                        const button = ev.currentTarget as HTMLButtonElement;
                        button.disabled = true;
                        void this.reviewTranslation(
                          sessionId,
                          turnIndex,
                        ).finally(() => this.renderBusy());
                      },
                    },
                  ],
                },
              ]
            : []),
        ],
      },
      card,
    ) as HTMLElement;
    const boardButton =
      host.querySelector<HTMLButtonElement>(".glossa-board-add");
    if (boardButton && boardKey)
      this.boardButtonKeys.set(boardButton, boardKey);
    if (info?.warning) {
      ztoolkit.UI.appendElement(
        {
          tag: "div",
          namespace: "html",
          classList: ["glossa-translation-warning"],
          properties: { textContent: info.warning },
        },
        host,
      );
    }
    if (info?.draft && info.draft !== turn.content) {
      const details = ztoolkit.UI.appendElement(
        {
          tag: "details",
          namespace: "html",
          classList: ["glossa-translation-draft"],
          children: [
            {
              tag: "summary",
              namespace: "html",
              properties: { textContent: getString("translation-draft-label") },
            },
            {
              tag: "div",
              namespace: "html",
              classList: ["glossa-translation-draft-body"],
            },
          ],
        },
        host,
      ) as HTMLDetailsElement;
      const body = details.querySelector(
        ".glossa-translation-draft-body",
      ) as HTMLElement;
      body.textContent = info.draft;
    }
  }

  /**
   * Ask the store to review one committed translation turn in place. The
   * runner reports configuration problems or a busy pipeline as a failed
   * pending turn itself; false only means nothing ran.
   */
  private async reviewTranslation(sessionId: string, turnIndex: number) {
    this.refreshTarget();
    if (!this.target) return;
    try {
      await runner.reviewTranslation({
        target: this.target,
        sessionId,
        turnIndex,
      });
    } catch (error) {
      ztoolkit.log("[Glossa] review translation failed", error);
    }
  }

  /**
   * Delete one committed Q&A exchange (answer and its user question). The
   * board keeps its own copy; this only edits the transcript.
   */
  private deleteExchange(sessionId: string, turnIndex: number) {
    const key = this.key;
    if (!key) return;
    const bucket = conversations.get(key);
    if (!bucket.loaded || bucket.storageError || runner.busy) return;
    if (
      !Services.prompt.confirm(
        this.win as any,
        "Glossa",
        getString("card-delete-confirm"),
      )
    )
      return;
    if (!conversations.deleteExchange(key, sessionId, turnIndex)) {
      Services.prompt.alert(
        this.win as any,
        "Glossa",
        getString("card-delete-failed"),
      );
    }
  }

  /** Add one committed translation card to the shared board. */
  private async addToBoard(button: HTMLButtonElement, input: BoardAddInput) {
    if (button.disabled) return;
    button.dataset.busy = "1";
    button.disabled = true;
    const card = button.closest(".glossa-answer-card");
    try {
      // A duplicate is a success too: the same text is already on the board.
      await board.add(input);
      button.textContent = getString("board-added");
      this.clearBoardError(card);
    } catch (error) {
      ztoolkit.log("[Glossa] board add failed", error);
      if (this.root.contains(button)) {
        button.disabled = false;
        button.textContent = getString("board-add");
      }
      this.showBoardError(card, messageOf(error, "board-save-error"));
    } finally {
      delete button.dataset.busy;
    }
  }

  /** Board membership changed elsewhere; only the meta rows need updating. */
  private refreshBoardButtons() {
    this.root
      .querySelectorAll<HTMLButtonElement>(".glossa-board-add")
      .forEach((button: HTMLButtonElement) => {
        const key = this.boardButtonKeys.get(button);
        if (!key) return;
        const added = board.has(key);
        button.textContent = getString(added ? "board-added" : "board-add");
        if (added) button.disabled = true;
        else if (button.dataset.busy !== "1") button.disabled = false;
      });
  }

  /** A failed add must stay visible on the card it belongs to. */
  private showBoardError(card: Element | null, message: string) {
    if (!card) return;
    let error = card.querySelector<HTMLElement>(".glossa-board-error");
    if (!error) {
      error = this.win.document.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "span",
      ) as HTMLSpanElement;
      error.className = "glossa-board-error";
      error.setAttribute("role", "status");
      const meta = card.querySelector(".glossa-translation-meta");
      (meta || card).append(error);
    }
    error.textContent = message;
    const node = error;
    const previous = this.boardErrorTimers.get(node);
    if (previous) this.win.clearTimeout(previous);
    const timer = this.win.setTimeout(() => {
      this.boardErrorTimers.delete(node);
      if (node.isConnected) node.remove();
    }, 6000);
    this.boardErrorTimers.set(node, timer);
  }

  private clearBoardError(card: Element | null) {
    const error = card?.querySelector<HTMLElement>(".glossa-board-error");
    if (!error) return;
    const timer = this.boardErrorTimers.get(error);
    if (timer) this.win.clearTimeout(timer);
    this.boardErrorTimers.delete(error);
    error.remove();
  }

  /** Render a subtle clickable source-paper/scope tag above a user bubble when starting or switching papers. */
  private appendTurnSourceTag(host: Element, anchor: TurnContextAnchor) {
    const info = this.formatTurnAnchorTag(anchor);
    if (!info) return;
    const doc = this.win.document;
    const ns = "http://www.w3.org/1999/xhtml";
    const wrap = doc.createElementNS(ns, "div") as HTMLDivElement;
    wrap.className = "glossa-turn-source-row";

    if (info.jumpKey) {
      const btn = doc.createElementNS(ns, "button") as HTMLButtonElement;
      btn.type = "button";
      btn.className = "glossa-turn-source-tag glossa-turn-source-clickable";
      btn.textContent = info.label;
      btn.title = `${info.title} (${getString("agent-link-item-tip")})`;
      btn.addEventListener("click", () => {
        void this.jumpToItem(info.jumpKey!, info.jumpPage);
      });
      wrap.append(btn);
    } else {
      const chip = doc.createElementNS(ns, "span") as HTMLSpanElement;
      chip.className = "glossa-turn-source-tag";
      chip.textContent = info.label;
      chip.title = info.title;
      wrap.append(chip);
    }
    host.append(wrap);
  }

  private formatTurnAnchorTag(
    anchor: TurnContextAnchor,
  ):
    | { label: string; title: string; jumpKey?: string; jumpPage?: number }
    | undefined {
    if (anchor.activeItem) {
      const a = anchor.activeItem;
      const firstAuthor = a.authors
        ? a.authors.split(";")[0]?.split(",")[0]?.trim()
        : "";
      const base =
        firstAuthor && a.year
          ? `${shortScopeTitle(firstAuthor, 16)} ${a.year}`
          : shortScopeTitle(a.title, 26);
      const pageSuffix = a.page ? ` · p.${a.page}` : "";
      const extraCount =
        anchor.items && anchor.items.length > 1 ? anchor.items.length - 1 : 0;
      const extraSuffix = extraCount > 0 ? ` +${extraCount}` : "";
      return {
        label: `📄 ${base}${pageSuffix}${extraSuffix}`,
        title: [a.title, a.authors, a.year ? String(a.year) : ""]
          .filter(Boolean)
          .join(" · "),
        jumpKey: `${a.libraryID}/${a.itemKey}`,
        jumpPage: a.page,
      };
    }
    if (anchor.items?.length) {
      if (anchor.items.length === 1) {
        const only = anchor.items[0];
        return {
          label: `📄 ${shortScopeTitle(only.title, 26)}`,
          title: only.title,
          jumpKey: `${only.libraryID}/${only.itemKey}`,
        };
      }
      return {
        label: `📌 ${getString("scope-papers-count", { args: { count: anchor.items.length } })}`,
        title: anchor.items.map((it) => it.title).join("\n"),
      };
    }
    if (anchor.collections?.length) {
      const first = anchor.collections[0];
      const extra =
        anchor.collections.length > 1
          ? ` +${anchor.collections.length - 1}`
          : "";
      return {
        label: `📁 ${shortScopeTitle(first.name, 22)}${extra}`,
        title: anchor.collections.map((c) => c.name).join(" · "),
      };
    }
    if (anchor.libraries?.length) {
      const first = anchor.libraries[0];
      const extra =
        anchor.libraries.length > 1 ? ` +${anchor.libraries.length - 1}` : "";
      return {
        label: `🌐 ${shortScopeTitle(first.name, 22)}${extra}`,
        title: anchor.libraries.map((l) => l.name).join(" · "),
      };
    }
    return undefined;
  }

  /** Navigate Zotero Reader or library when clicking an internal `glossa://` citation chip. */
  private async handleGlossaLink(
    link: ParsedGlossaLink,
    fallbackPaper?: { libraryID?: number; itemKey?: string },
  ) {
    if (link.kind === "page") {
      // Legacy bare `glossa://page/N` links honor the originating turn's paper
      // first so switching tabs never jumps to the wrong paper!
      if (fallbackPaper?.itemKey) {
        const libID = fallbackPaper.libraryID ?? Zotero.Libraries.userLibraryID;
        await this.jumpToItem(`${libID}/${fallbackPaper.itemKey}`, link.page);
        return;
      }
      const pageIndex = Math.max(0, link.page - 1);
      const effectiveTarget = this.resolveContextTarget();
      const targetAttId =
        effectiveTarget?.attachment?.id ?? this.target?.attachment?.id;
      const activeReader = getActiveReader();
      if (
        activeReader &&
        (!targetAttId || activeReader.itemID === targetAttId)
      ) {
        try {
          await activeReader.navigate({ pageIndex });
          return;
        } catch (error) {
          ztoolkit.log("[Glossa] reader page navigate failed", error);
        }
      }
      if (targetAttId) {
        try {
          await Zotero.Reader.open(targetAttId, { pageIndex });
          return;
        } catch (error) {
          ztoolkit.log("[Glossa] reader open page failed", error);
        }
      }
      const item = effectiveTarget?.item ?? this.target?.item;
      if (item) {
        try {
          const best = await item.getBestAttachment();
          if (best) {
            await Zotero.Reader.open(best.id, { pageIndex });
          }
        } catch (error) {
          ztoolkit.log("[Glossa] best attachment open page failed", error);
        }
      }
      return;
    }

    const effectiveTarget = this.resolveContextTarget();
    const libID =
      link.libraryID ??
      effectiveTarget?.item?.libraryID ??
      effectiveTarget?.scope?.libraryID ??
      this.target?.item?.libraryID ??
      Zotero.Libraries.userLibraryID;
    await this.jumpToItem(`${libID}/${link.itemKey}`, link.page);
  }

  /** Open a board or citation entry's PDF (optionally at a 1-based page), or select its item. */
  private async jumpToItem(itemKey: string, page?: number) {
    const parsed = parseBoardItemKey(itemKey);
    if (!parsed) return;
    let item = Zotero.Items.getByLibraryAndKey(parsed.libraryID, parsed.key);
    if (!item) {
      // After a restart the source item is not in memory yet.
      try {
        item = await Zotero.Items.getByLibraryAndKeyAsync(
          parsed.libraryID,
          parsed.key,
        );
      } catch (error) {
        ztoolkit.log("[Glossa] board item lookup failed", error);
        return;
      }
    }
    // A deleted item leaves nothing to jump to; the title is already disabled.
    if (!item) return;
    const location =
      page !== undefined && page >= 1 ? { pageIndex: page - 1 } : undefined;
    try {
      const attachment = item.isPDFAttachment?.()
        ? item
        : await item.getBestAttachment();
      if (attachment) {
        // When the target PDF is already open in the active reader tab, navigate
        // directly in place for instant zero-flicker page jumping.
        const activeReader = getActiveReader(this.win);
        if (location && activeReader && activeReader.itemID === attachment.id) {
          try {
            await activeReader.navigate(location);
            return;
          } catch {
            // Fall back to Zotero.Reader.open below.
          }
        }
        await Zotero.Reader.open(attachment.id, location);
        return;
      }
    } catch (error) {
      ztoolkit.log("[Glossa] board item open failed", error);
    }
    try {
      const winPane = hasActiveLibraryView(this.win)
        ? (this.win as any).ZoteroPane
        : undefined;
      (winPane || Zotero.getActiveZoteroPane())?.selectItem(item.id);
    } catch (error) {
      ztoolkit.log("[Glossa] board item select failed", error);
    }
  }

  private renderBusy() {
    const busy = runner.busy;
    const bucket = this.key ? conversations.get(this.key) : undefined;
    const current = this.key ? conversations.active(this.key) : undefined;
    const mine =
      busy &&
      conversations.busyKey === this.key &&
      (!conversations.busySessionId ||
        conversations.busySessionId === (current && current.id));
    this.part(".glossa-stop").hidden = !mine;
    this.part<HTMLButtonElement>(".glossa-send").hidden = mine;
    this.part<HTMLButtonElement>(".glossa-send").disabled =
      busy || !bucket || !bucket.loaded || !!bucket.storageError;
    this.root
      .querySelectorAll<HTMLButtonElement>(".glossa-new, .glossa-history-new")
      .forEach((button: HTMLButtonElement) => {
        button.disabled = !bucket || !bucket.loaded || !!bucket.storageError;
      });
    this.part<HTMLButtonElement>(".glossa-session-toggle").disabled =
      !bucket || !bucket.loaded;
    this.root
      .querySelectorAll<HTMLButtonElement>(".glossa-session-delete")
      .forEach((button: HTMLButtonElement) => {
        const rowKey = button.dataset.convoKey || this.key;
        const rowBucket = rowKey ? conversations.get(rowKey) : undefined;
        button.disabled =
          !rowBucket ||
          !rowBucket.loaded ||
          !!rowBucket.storageError ||
          (conversations.busyKey === rowKey &&
            conversations.busySessionId === button.dataset.sessionId);
      });
    this.root
      .querySelectorAll<HTMLButtonElement>(".glossa-session-note")
      .forEach((button: HTMLButtonElement) => {
        const rowKey = button.dataset.convoKey || this.key;
        const rowBucket = rowKey ? conversations.get(rowKey) : undefined;
        const session = rowBucket?.sessions.find(
          (entry) => entry.id === button.dataset.sessionId,
        );
        button.disabled =
          this.savingNote ||
          !rowBucket?.loaded ||
          !!rowBucket.storageError ||
          !session?.turns.length ||
          (!this.options.globalHost && !this.target?.item) ||
          (conversations.busyKey === rowKey &&
            conversations.busySessionId === session.id);
      });
    this.root
      .querySelectorAll<HTMLButtonElement>(
        ".glossa-session-rename, .glossa-session-more",
      )
      .forEach((button: HTMLButtonElement) => {
        button.disabled = !bucket || !bucket.loaded || !!bucket.storageError;
      });
    this.root
      .querySelectorAll<HTMLButtonElement>(
        ".glossa-translation-review, .glossa-card-delete",
      )
      .forEach((button: HTMLButtonElement) => {
        button.disabled =
          busy || !bucket || !bucket.loaded || !!bucket.storageError;
      });
    this.input.disabled = !bucket || !bucket.loaded || !!bucket.storageError;
    this.root.classList.toggle("glossa-busy", busy);
  }

  renderMode() {
    this.syncContextToggle();
    this.renderProfiles();
    this.renderContextMeter();
  }

  /** Profile switcher; hidden until the user saves a profile.
   *  When Agent mode is active with a dedicated `agent.profile`, displays and
   *  switches the effective Agent profile so the composer stays WYSIWYG. */
  renderProfiles() {
    const select = this.part<HTMLSelectElement>(".glossa-profile-select");
    const profiles = getProfiles();
    select.hidden = !profiles.length;
    select.replaceChildren();
    if (!profiles.length) return;
    const dedicatedId = this.isAgentActive()
      ? String(getPref("agent.profile") || "").trim()
      : "";
    const dedicatedProfile = dedicatedId
      ? profiles.find((p) => p.id === dedicatedId)
      : undefined;
    const active = dedicatedProfile ? dedicatedProfile.id : matchingProfileId();
    const options = [
      ...(active ? [] : [{ id: "", name: getString("profile-custom") }]),
      ...profiles,
    ];
    for (const { id, name } of options) {
      ztoolkit.UI.appendElement(
        {
          tag: "option",
          namespace: "html",
          properties: { value: id, textContent: name },
        },
        select,
      );
    }
    select.value = active || "";
    const effective = this.isAgentActive()
      ? resolveAgentConfig().config
      : undefined;
    const model = effective?.model || String(getPref("api.model") || "");
    const protocol =
      effective?.protocol || String(getPref("api.protocol") || "");
    select.title = [model, protocol].filter(Boolean).join(" · ");
    this.renderContextMeter();
  }

  private computeContextOverview(): SessionContextOverview {
    const agentMode = this.isAgentActive();
    const cfg = agentMode ? resolveAgentConfig().config : readConfig();
    const bucket = this.key ? conversations.get(this.key) : undefined;
    const session =
      this.key && bucket?.loaded ? conversations.active(this.key) : undefined;
    return buildSessionContextOverview({
      turns: session?.turns || [],
      pending: session?.pending,
      lastContextDetail: session?.lastContextDetail,
      agentMode,
      model: cfg.model,
      protocol: cfg.protocol,
      systemPrompt: cfg.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT,
      historyLimit: cfg.chatNumber.enabled ? cfg.chatNumber.value : null,
      draftText: this.input?.value || "",
      stagedItems: this.contextItems,
    });
  }

  private toggleContextInspector(open: boolean = !this.ctxInspectorOpen) {
    this.ctxInspectorOpen = open;
    const panel = this.root.querySelector<HTMLElement>(".glossa-ctx-inspector");
    const btn = this.root.querySelector<HTMLButtonElement>(".glossa-ctx-meter");
    if (panel) panel.hidden = !open;
    if (btn) {
      btn.setAttribute("aria-expanded", String(open));
      btn.classList.toggle("glossa-ctx-meter-open", open);
    }
    if (open) this.renderContextMeter();
  }

  private renderContextMeter() {
    const btn = this.root.querySelector<HTMLButtonElement>(".glossa-ctx-meter");
    if (!btn) return;
    const panel = this.root.querySelector<HTMLElement>(".glossa-ctx-inspector");
    if (!this.ctxInspectorOpen) {
      const agentMode = this.isAgentActive();
      const cfg = agentMode ? resolveAgentConfig().config : readConfig();
      const bucket = this.key ? conversations.get(this.key) : undefined;
      const session =
        this.key && bucket?.loaded ? conversations.active(this.key) : undefined;
      const meter = computeQuickContextMeter({
        turns: session?.turns || [],
        pending: session?.pending,
        agentMode,
        systemPrompt: cfg.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT,
        historyLimit: cfg.chatNumber.enabled ? cfg.chatNumber.value : null,
        draftText: this.input?.value || "",
        stagedItems: this.contextItems,
      });
      const formatted = formatTokenCount(meter.displayTokens);
      const prefix = meter.displayIsExact ? "" : "~";
      btn.innerHTML = `${CTX_METER_ICON}<span>${prefix}${formatted}</span>`;
      btn.title = getString("ctx-meter-tip", {
        args: { tokens: meter.displayTokens.toLocaleString() },
      });
      btn.classList.toggle("glossa-ctx-meter-live", meter.isLive);
      btn.classList.toggle("glossa-ctx-meter-open", false);
      btn.setAttribute("aria-expanded", "false");
      return;
    }

    const overview = this.computeContextOverview();
    const formatted = formatTokenCount(overview.displayTokens);
    const prefix = overview.displayIsExact ? "" : "~";
    btn.innerHTML = `${CTX_METER_ICON}<span>${prefix}${formatted}</span>`;
    btn.title = getString("ctx-meter-tip", {
      args: { tokens: overview.displayTokens.toLocaleString() },
    });
    btn.classList.toggle("glossa-ctx-meter-live", overview.isLive);
    btn.classList.toggle("glossa-ctx-meter-open", true);
    btn.setAttribute("aria-expanded", "true");

    if (panel) {
      panel.hidden = false;
      this.renderContextInspector(panel, overview);
    }
  }

  private renderContextInspector(
    host: HTMLElement,
    overview: SessionContextOverview,
  ) {
    const doc = this.win.document;
    const ns = "http://www.w3.org/1999/xhtml";
    const el = <K extends keyof HTMLElementTagNameMap>(
      tag: K,
      cls?: string,
      text?: string,
    ) => {
      const node = doc.createElementNS(ns, tag) as HTMLElementTagNameMap[K];
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    };

    const prevScroll =
      host.querySelector<HTMLElement>(".glossa-ctxi-body")?.scrollTop ?? 0;

    // Header
    const head = el("div", "glossa-ctxi-head");
    const title = el(
      "strong",
      "glossa-ctxi-title",
      getString("ctx-inspector-title"),
    );
    const badge = el(
      "span",
      overview.isLive
        ? "glossa-ctxi-pill glossa-ctxi-pill-live"
        : overview.displayIsExact || overview.lastUsage
          ? "glossa-ctxi-pill glossa-ctxi-pill-exact"
          : "glossa-ctxi-pill",
      getString(
        overview.isLive
          ? "ctx-badge-live"
          : overview.displayIsExact || overview.lastUsage
            ? "ctx-badge-exact"
            : "ctx-badge-estimated",
      ),
    );
    const closeBtn = el("button", "glossa-icon-button glossa-ctxi-close");
    closeBtn.type = "button";
    closeBtn.innerHTML = CLOSE_ICON;
    closeBtn.title = getString("ctx-inspector-close");
    closeBtn.setAttribute("aria-label", getString("ctx-inspector-close"));
    closeBtn.addEventListener("click", () =>
      this.toggleContextInspector(false),
    );
    head.append(title, badge, closeBtn);

    const body = el("div", "glossa-ctxi-body");

    // Meta line: mode · model (protocol) · history window
    const winText =
      overview.historyLimit !== null
        ? getString("ctx-window-limited", {
            args: {
              limit: overview.historyLimit,
              included: overview.includedExchanges,
              trimmed: overview.trimmedExchanges,
            },
          })
        : getString("ctx-window-all", {
            args: { total: overview.totalExchanges },
          });
    const modeLabel = getString(
      overview.mode === "agent" ? "ctx-turn-mode-agent" : "ctx-turn-mode-chat",
    );
    body.append(
      el(
        "div",
        "glossa-ctxi-meta",
        `${modeLabel} · ${overview.model} (${overview.protocol}) · ${winText}`,
      ),
    );

    // Hero summary + stacked proportional bar
    const hero = el("div", "glossa-ctxi-hero");
    const heroTop = el("div", "glossa-ctxi-hero-top");
    const bigNum = el(
      "div",
      "glossa-ctxi-total",
      `${overview.displayIsExact ? "" : "~"}${overview.displayTokens.toLocaleString()} tokens`,
    );
    const heroSub = el("div", "glossa-ctxi-sub");
    const subParts: string[] = [];
    if (!overview.isLive && overview.peakTurnTokens > overview.nextTurnTokens) {
      subParts.push(
        `${getString("ctx-hero-next")} ${formatTokenCount(overview.nextTurnTokens)}`,
      );
      subParts.push(
        `${getString("ctx-hero-peak")} ${formatTokenCount(overview.peakTurnTokens)}`,
      );
    }
    const usageToShow = overview.totalUsage || overview.lastUsage;
    if (usageToShow) {
      let uLine = getString("ctx-hero-usage", {
        args: {
          in: formatTokenCount(usageToShow.inputTokens),
          out: formatTokenCount(usageToShow.outputTokens),
        },
      });
      if (usageToShow.cachedTokens) {
        uLine +=
          " · " +
          getString("ctx-hero-cached", {
            args: { cached: formatTokenCount(usageToShow.cachedTokens) },
          });
      }
      subParts.push(uLine);
    }
    heroSub.textContent = subParts.join("  |  ");
    heroTop.append(bigNum);
    if (subParts.length) heroTop.append(heroSub);
    hero.append(heroTop);

    const bar = el("div", "glossa-ctxi-bar");
    const legend = el("div", "glossa-ctxi-legend");
    for (const seg of overview.segments) {
      const piece = el(
        "div",
        `glossa-ctxi-bar-seg glossa-ctxi-seg-${seg.kind}`,
      );
      piece.style.width = `${Math.max(2, seg.percent)}%`;
      bar.append(piece);

      const segLabel =
        seg.kind === "system"
          ? getString("ctx-seg-system")
          : seg.kind === "tools"
            ? getString("ctx-seg-tools", {
                args: { count: overview.toolCount },
              })
            : seg.kind === "history"
              ? getString("ctx-seg-history")
              : seg.kind === "toolLoop"
                ? getString("ctx-seg-tool-loop")
                : getString("ctx-seg-draft");
      const legItem = el("span", "glossa-ctxi-leg-item");
      legItem.append(
        el("span", `glossa-ctxi-dot glossa-ctxi-seg-${seg.kind}`),
        el(
          "span",
          undefined,
          `${segLabel} ${formatTokenCount(seg.tokens)} (${seg.percent}%)`,
        ),
      );
      legend.append(legItem);
    }
    hero.append(bar, legend);
    body.append(hero);

    // Helper for persisted <details> expansion state across live re-renders
    const wireDetails = (
      details: HTMLDetailsElement,
      stateKey: string,
      defaultOpen: boolean,
    ) => {
      const saved = this.ctxInspectorExpanded.get(stateKey);
      details.open = saved !== undefined ? saved : defaultOpen;
      details.addEventListener("toggle", () => {
        this.ctxInspectorExpanded.set(stateKey, details.open);
      });
    };

    // Section A: System prompt & active briefing
    const sysDetails = el("details", "glossa-ctxi-sec");
    wireDetails(sysDetails, "sec:system", false);
    const sysSum = el("summary", "glossa-ctxi-sec-sum");
    sysSum.append(
      el("span", "glossa-ctxi-dot glossa-ctxi-seg-system"),
      el("span", "glossa-ctxi-sec-name", getString("ctx-sec-system-title")),
      el(
        "span",
        "glossa-ctxi-sec-val",
        getString("ctx-tokens-unit", {
          args: { count: formatTokenCount(overview.systemTokens) },
        }),
      ),
    );
    const sysPre = el(
      "pre",
      "glossa-ctxi-pre",
      overview.systemPromptPreview || "",
    );
    sysDetails.append(sysSum, sysPre);
    body.append(sysDetails);

    // Section B: Mounted tool schemas (Agent mode)
    if (overview.toolCount > 0 || overview.toolBreakdown.length > 0) {
      const toolCount = overview.toolCount || overview.toolBreakdown.length;
      const toolsDetails = el("details", "glossa-ctxi-sec");
      wireDetails(toolsDetails, "sec:tools", false);
      const toolsSum = el("summary", "glossa-ctxi-sec-sum");
      toolsSum.append(
        el("span", "glossa-ctxi-dot glossa-ctxi-seg-tools"),
        el(
          "span",
          "glossa-ctxi-sec-name",
          getString("ctx-sec-tools-title", { args: { count: toolCount } }),
        ),
        el(
          "span",
          "glossa-ctxi-sec-val",
          getString("ctx-tokens-unit", {
            args: { count: formatTokenCount(overview.toolsTokens) },
          }),
        ),
      );
      toolsDetails.append(toolsSum);
      if (overview.toolBreakdown.length > 0) {
        const grid = el("div", "glossa-ctxi-tool-grid");
        for (const t of overview.toolBreakdown) {
          const item = el("div", "glossa-ctxi-tool-chip");
          item.append(
            el("code", undefined, t.name),
            el("span", "glossa-ctxi-muted", formatTokenCount(t.tokens)),
          );
          grid.append(item);
        }
        toolsDetails.append(grid);
      }
      body.append(toolsDetails);
    }

    // Section C: Current draft & excerpts (when non-empty and not running)
    if (!overview.isLive && overview.draftTokens > 0) {
      const draftRow = el("div", "glossa-ctxi-draft-row");
      const metaPieces = [
        getString("ctx-tokens-unit", {
          args: { count: formatTokenCount(overview.draftTokens) },
        }),
      ];
      if (overview.draftExcerpts > 0) {
        metaPieces.push(
          getString("context-tray-title", {
            args: { count: overview.draftExcerpts },
          }),
        );
      }
      if (overview.draftImages > 0) {
        metaPieces.push(
          getString("ctx-tool-images", {
            args: { count: overview.draftImages },
          }),
        );
      }
      draftRow.append(
        el("span", "glossa-ctxi-dot glossa-ctxi-seg-draft"),
        el("span", "glossa-ctxi-sec-name", getString("ctx-sec-draft-title")),
        el("span", "glossa-ctxi-sec-val", metaPieces.join(" · ")),
      );
      body.append(draftRow);
    }

    // Section D: Per-turn detailed breakdown
    const turnsHead = el(
      "div",
      "glossa-ctxi-turns-head",
      getString("ctx-sec-turns-title", {
        args: { count: overview.turns.length },
      }),
    );
    body.append(turnsHead);

    if (overview.turns.length === 0) {
      body.append(el("div", "glossa-ctxi-empty", getString("ctx-turns-empty")));
    } else {
      const turnsList = el("div", "glossa-ctxi-turns-list");
      const lastIdx = overview.turns.length - 1;
      overview.turns.forEach((row, idx) => {
        const turnBox = el(
          "details",
          row.inWindow
            ? "glossa-ctxi-turn"
            : "glossa-ctxi-turn glossa-ctxi-turn-trimmed",
        );
        wireDetails(
          turnBox,
          `turn:${row.exchangeIndex}:${row.isLive ? "live" : "done"}`,
          idx === lastIdx,
        );

        const sum = el("summary", "glossa-ctxi-turn-sum");
        sum.append(
          el(
            "span",
            "glossa-ctxi-turn-num",
            getString("ctx-turn-heading", { args: { n: row.exchangeIndex } }),
          ),
          el(
            "span",
            "glossa-ctxi-mini-pill",
            getString(
              row.mode === "agent"
                ? "ctx-turn-mode-agent"
                : row.mode === "translation"
                  ? "ctx-turn-mode-translation"
                  : "ctx-turn-mode-chat",
            ),
          ),
          el(
            "span",
            row.isLive
              ? "glossa-ctxi-mini-pill glossa-ctxi-pill-live"
              : row.inWindow
                ? "glossa-ctxi-mini-pill glossa-ctxi-pill-in"
                : "glossa-ctxi-mini-pill glossa-ctxi-pill-out",
            getString(
              row.isLive
                ? "ctx-badge-live"
                : row.inWindow
                  ? "ctx-turn-in-window"
                  : "ctx-turn-trimmed",
            ),
          ),
        );
        const turnPeak =
          row.lastUsage?.inputTokens ??
          Math.max(row.peakInputTokens, row.userTokens + row.assistantTokens);
        sum.append(
          el(
            "span",
            "glossa-ctxi-turn-tok",
            getString("ctx-tokens-unit", {
              args: { count: formatTokenCount(turnPeak) },
            }),
          ),
        );
        turnBox.append(sum);

        const content = el("div", "glossa-ctxi-turn-body");

        // Anchored scope/paper for this turn (cross-paper transparency)
        const anchorInfo = row.turnContext
          ? this.formatTurnAnchorTag(row.turnContext)
          : undefined;
        if (anchorInfo) {
          const anchorLine = el(
            "div",
            "glossa-ctxi-turn-anchor",
            anchorInfo.label,
          );
          anchorLine.title = anchorInfo.title;
          content.append(anchorLine);
        }

        // Compact per-turn overview stats
        const statParts: string[] = [];
        if (row.systemTokens > 0) {
          statParts.push(
            `${getString("ctx-seg-system")} ${formatTokenCount(row.systemTokens)}`,
          );
        }
        if (row.toolsTokens > 0) {
          statParts.push(
            `${getString("ctx-seg-tools", { args: { count: row.toolCount } })} ${formatTokenCount(row.toolsTokens)}`,
          );
        }
        if (row.toolLoopTokens > 0) {
          statParts.push(
            `${getString("ctx-seg-tool-loop")} ${formatTokenCount(row.toolLoopTokens)}`,
          );
        }
        if (row.totalUsage) {
          let uStr = getString("ctx-hero-usage", {
            args: {
              in: formatTokenCount(row.totalUsage.inputTokens),
              out: formatTokenCount(row.totalUsage.outputTokens),
            },
          });
          if (row.totalUsage.cachedTokens) {
            uStr +=
              " · " +
              getString("ctx-hero-cached", {
                args: { cached: formatTokenCount(row.totalUsage.cachedTokens) },
              });
          }
          statParts.push(uStr);
        }
        if (statParts.length) {
          content.append(
            el("div", "glossa-ctxi-turn-stats", statParts.join(" · ")),
          );
        }

        // 1. User message row
        const userBlock = el("div", "glossa-ctxi-part");
        const userHead = el("div", "glossa-ctxi-part-head");
        const userMetrics = [
          getString("ctx-tokens-unit", {
            args: { count: formatTokenCount(row.userTokens) },
          }),
          getString("ctx-chars-unit", {
            args: { count: row.userChars.toLocaleString() },
          }),
        ];
        if (row.userImages > 0) {
          userMetrics.push(
            getString("ctx-tool-images", { args: { count: row.userImages } }),
          );
        }
        userHead.append(
          el("span", "glossa-ctxi-part-role", getString("ctx-turn-user")),
          el("span", "glossa-ctxi-part-meta", userMetrics.join(" · ")),
        );
        userBlock.append(userHead);
        if (row.userPreview) {
          userBlock.append(el("div", "glossa-ctxi-snippet", row.userPreview));
        }
        if (row.userFullPrompt) {
          const promptDet = el("details", "glossa-ctxi-subdet");
          promptDet.append(
            el("summary", undefined, getString("ctx-turn-full-prompt")),
            el("pre", "glossa-ctxi-pre", row.userFullPrompt),
          );
          userBlock.append(promptDet);
        }
        content.append(userBlock);

        // 2. Agent loop rounds & tool calls
        if (row.rounds.length > 0) {
          const roundsWrap = el("div", "glossa-ctxi-part glossa-ctxi-rounds");
          roundsWrap.append(
            el(
              "div",
              "glossa-ctxi-rounds-note",
              getString("ctx-turn-rounds-note"),
            ),
          );
          for (const round of row.rounds) {
            const roundEl = el("div", "glossa-ctxi-round");
            const rHead = el("div", "glossa-ctxi-round-head");
            const rIn = round.usage?.inputTokens ?? round.estimatedInputTokens;
            const rMetaParts = [
              `${round.usage ? "" : "~"}${formatTokenCount(rIn)} in`,
            ];
            if (round.usage?.outputTokens) {
              rMetaParts.push(
                `${formatTokenCount(round.usage.outputTokens)} out`,
              );
            } else if (round.assistantTextTokens > 0) {
              rMetaParts.push(
                `~${formatTokenCount(round.assistantTextTokens)} out`,
              );
            }
            if (round.usage?.cachedTokens) {
              rMetaParts.push(
                getString("ctx-hero-cached", {
                  args: { cached: formatTokenCount(round.usage.cachedTokens) },
                }),
              );
            }
            rHead.append(
              el(
                "span",
                "glossa-ctxi-round-title",
                getString("ctx-round-label", { args: { round: round.round } }),
              ),
              el("span", "glossa-ctxi-part-meta", rMetaParts.join(" · ")),
            );
            roundEl.append(rHead);

            for (const tc of round.toolCalls) {
              const tcRow = el("div", "glossa-ctxi-tool-row");
              const tcLine = el("div", "glossa-ctxi-tool-line");
              tcLine.append(el("code", "glossa-agent-step-tool", tc.tool));
              if (tc.write && tc.approval) {
                const pillKind =
                  tc.approval === "pending"
                    ? "pending"
                    : tc.approval === "rejected"
                      ? "rejected"
                      : "written";
                tcLine.append(
                  el(
                    "span",
                    `glossa-agent-step-badge glossa-agent-step-badge-${pillKind}`,
                    getString(
                      pillKind === "pending"
                        ? "agent-step-pending"
                        : pillKind === "rejected"
                          ? "agent-step-rejected"
                          : "agent-step-written",
                    ),
                  ),
                );
              }
              const tcDetailParts = [
                getString("ctx-tool-args-result", {
                  args: {
                    args: formatTokenCount(tc.argsTokens),
                    result: formatTokenCount(tc.resultTokens),
                  },
                }),
              ];
              if (tc.imageCount) {
                tcDetailParts.push(
                  getString("ctx-tool-images", {
                    args: { count: tc.imageCount },
                  }),
                );
              }
              if (tc.truncated) {
                tcDetailParts.push(getString("ctx-tool-truncated"));
              }
              tcLine.append(
                el("span", "glossa-ctxi-part-meta", tcDetailParts.join(" · ")),
              );
              tcRow.append(tcLine);

              if (tc.argsPreview || tc.resultPreview) {
                const tcDet = el("details", "glossa-ctxi-subdet");
                tcDet.append(
                  el("summary", undefined, getString("ctx-tool-preview")),
                  el(
                    "pre",
                    "glossa-ctxi-pre",
                    [
                      tc.argsPreview ? `Args: ${tc.argsPreview}` : "",
                      tc.resultPreview ? `Output: ${tc.resultPreview}` : "",
                    ]
                      .filter(Boolean)
                      .join("\n"),
                  ),
                );
                tcRow.append(tcDet);
              }
              roundEl.append(tcRow);
            }
            roundsWrap.append(roundEl);
          }
          content.append(roundsWrap);
        }

        // 3. Reasoning (if present)
        if (row.reasoningTokens > 0) {
          const rPart = el("div", "glossa-ctxi-part");
          const rHead = el("div", "glossa-ctxi-part-head");
          rHead.append(
            el(
              "span",
              "glossa-ctxi-part-role",
              getString("ctx-turn-reasoning"),
            ),
            el(
              "span",
              "glossa-ctxi-part-meta",
              getString("ctx-tokens-unit", {
                args: { count: formatTokenCount(row.reasoningTokens) },
              }),
            ),
          );
          rPart.append(rHead);
          content.append(rPart);
        }

        // 4. Assistant response row
        const asstBlock = el("div", "glossa-ctxi-part");
        const asstHead = el("div", "glossa-ctxi-part-head");
        const asstMeta = [
          getString("ctx-tokens-unit", {
            args: { count: formatTokenCount(row.assistantTokens) },
          }),
          getString("ctx-chars-unit", {
            args: { count: row.assistantChars.toLocaleString() },
          }),
          getString(
            row.inWindow ? "ctx-turn-replayed" : "ctx-turn-not-replayed",
          ),
        ];
        asstHead.append(
          el("span", "glossa-ctxi-part-role", getString("ctx-turn-assistant")),
          el("span", "glossa-ctxi-part-meta", asstMeta.join(" · ")),
        );
        asstBlock.append(asstHead);
        if (row.assistantPreview) {
          asstBlock.append(
            el("div", "glossa-ctxi-snippet", row.assistantPreview),
          );
        }
        content.append(asstBlock);

        turnBox.append(content);
        turnsList.append(turnBox);
      });
      body.append(turnsList);
    }

    host.replaceChildren(head, body);
    if (prevScroll > 0) body.scrollTop = prevScroll;
  }

  // ---- actions

  private refreshTarget() {
    if (this.options.resolveTarget) {
      this.setTarget(this.options.resolveTarget());
    }
  }

  private resolveBoardSource(
    sessionId: string,
  ): { itemKey: string; itemTitle: string } | undefined {
    if (!this.options.globalHost) {
      if (!this.key) return undefined;
      return { itemKey: this.key, itemTitle: this.target?.label || "" };
    }
    if (this.target?.item) {
      return {
        itemKey: `${this.target.item.libraryID}/${this.target.item.key}`,
        itemTitle: this.target.label,
      };
    }
    const bucket = this.key ? conversations.get(this.key) : undefined;
    const session = bucket?.sessions.find((s) => s.id === sessionId);
    const firstRef =
      session?.context?.pinnedItems?.[0] ||
      session?.context?.relatedItems?.[0] ||
      this.getActiveLivePaper();
    if (firstRef) {
      return {
        itemKey: `${firstRef.libraryID}/${firstRef.itemKey}`,
        itemTitle: firstRef.title,
      };
    }
    return {
      itemKey: "0/global",
      itemTitle: session?.title || getString("agent-window-title"),
    };
  }

  private resolveContextTarget(): Target | undefined {
    const host = this.options.globalHost;
    if (!host) return this.target;
    const key = this.key || GLOBAL_CONVERSATION_KEY;
    const bucket = conversations.get(key);
    const session = bucket.loaded ? conversations.active(key) : undefined;
    const baseCtx: SessionContextMeta = { ...(session?.context || {}) };

    // When viewing a legacy per-paper conversation, keep its inherent paper pinned.
    if (key !== GLOBAL_CONVERSATION_KEY && this.target?.item) {
      const inherent: ScopeItemRef = {
        libraryID: this.target.item.libraryID,
        itemKey: this.target.item.key,
        title: this.target.label,
      };
      baseCtx.pinnedItems = mergeCohortItems(
        [inherent],
        baseCtx.pinnedItems || [],
      );
    }

    const live = host.getLiveView();
    const followLive = host.getFollowLive();
    const quick = host.getQuickScopeOptions();
    const scope = resolveEffectiveScope(
      baseCtx,
      live,
      followLive,
      quick.library.libraryID,
      quick.library.name,
    );
    const resolved = targetForScope(scope);
    if (
      scope.kind === "item" &&
      live.kind === "reader" &&
      live.libraryID === scope.libraryID &&
      live.itemKey === scope.itemKey
    ) {
      if (live.page) resolved.livePage = live.page;
      const reader = getActiveReader();
      if (reader?.itemID) {
        const att = asItem(Zotero.Items.get(reader.itemID));
        if (
          att?.parentItem?.key === scope.itemKey ||
          att?.key === scope.itemKey
        ) {
          resolved.attachment = att;
        }
      }
    }
    const anchor = buildTurnContextAnchor(scope, live, followLive);
    if (anchor) resolved.turnContext = anchor;
    return resolved;
  }

  private renderScopeBar() {
    const host = this.options.globalHost;
    const bar = this.root.querySelector<HTMLElement>(".glossa-scope-bar");
    if (!host || !bar) return;

    const doc = this.win.document;
    const ns = "http://www.w3.org/1999/xhtml";
    const key = this.key || GLOBAL_CONVERSATION_KEY;
    const bucket = conversations.get(key);
    const session = bucket.loaded ? conversations.active(key) : undefined;
    const ctx: SessionContextMeta = session?.context || {};
    const live = host.getLiveView();
    const followLive = host.getFollowLive();

    const pinnedCollections = getPinnedCollections(ctx);
    const pinnedLibraries = getPinnedLibraries(ctx);
    const pinnedItemIds = new Set(
      (ctx.pinnedItems || []).map((i) => `${i.libraryID}/${i.itemKey}`),
    );
    if (key !== GLOBAL_CONVERSATION_KEY && this.target?.item) {
      pinnedItemIds.add(
        `${this.target.item.libraryID}/${this.target.item.key}`,
      );
    }
    const pinnedColIds = new Set(
      pinnedCollections.map((c) => `${c.libraryID}/${c.collectionKey}`),
    );
    const pinnedLibIds = new Set(pinnedLibraries.map((l) => l.libraryID));

    const frag = doc.createDocumentFragment();

    // Legacy per-paper badge when continuing an older single-paper thread.
    if (key !== GLOBAL_CONVERSATION_KEY && this.target?.item) {
      const chip = doc.createElementNS(ns, "span") as HTMLSpanElement;
      chip.className = "glossa-scope-chip glossa-scope-pinned";
      chip.title = this.target.label;
      chip.textContent = `📄 ${shortScopeTitle(this.target.label)}`;
      frag.append(chip);
    }

    // Pinned paper chips (supports multiple across libraries)
    for (const ref of ctx.pinnedItems || []) {
      const chip = doc.createElementNS(ns, "span") as HTMLSpanElement;
      chip.className = "glossa-scope-chip glossa-scope-pinned";

      const openBtn = doc.createElementNS(ns, "button") as HTMLButtonElement;
      openBtn.type = "button";
      openBtn.className = "glossa-scope-chip-link";
      openBtn.textContent = `📌 ${shortScopeTitle(ref.title)}`;
      openBtn.title = ref.title;
      openBtn.addEventListener("click", () => {
        void this.jumpToItem(`${ref.libraryID}/${ref.itemKey}`);
      });

      const rmBtn = doc.createElementNS(ns, "button") as HTMLButtonElement;
      rmBtn.type = "button";
      rmBtn.className = "glossa-scope-chip-rm";
      rmBtn.textContent = "×";
      rmBtn.title = getString("scope-unpin");
      rmBtn.addEventListener("click", () => {
        if (!session) return;
        conversations.updateSessionContext(key, session.id, (prev) => ({
          ...prev,
          pinnedItems: removeCohortItem(
            prev.pinnedItems || [],
            ref.libraryID,
            ref.itemKey,
          ),
        }));
      });

      chip.append(openBtn, rmBtn);
      frag.append(chip);
    }

    // Pinned collection chips (supports multiple collections across libraries)
    for (const col of pinnedCollections) {
      const chip = doc.createElementNS(ns, "span") as HTMLSpanElement;
      chip.className = "glossa-scope-chip glossa-scope-pinned";
      const label = doc.createElementNS(ns, "span") as HTMLSpanElement;
      label.className = "glossa-scope-chip-text";
      label.textContent = `📌 📁 ${shortScopeTitle(col.name)}`;
      label.title = col.name;
      const rmBtn = doc.createElementNS(ns, "button") as HTMLButtonElement;
      rmBtn.type = "button";
      rmBtn.className = "glossa-scope-chip-rm";
      rmBtn.textContent = "×";
      rmBtn.title = getString("scope-unpin");
      rmBtn.addEventListener("click", () => {
        if (!session) return;
        conversations.updateSessionContext(key, session.id, (prev) => {
          const next = { ...prev };
          delete next.pinnedCollection;
          const remaining = removePinnedCollection(
            getPinnedCollections(prev),
            col.libraryID,
            col.collectionKey,
          );
          if (remaining.length) next.pinnedCollections = remaining;
          else delete next.pinnedCollections;
          return next;
        });
      });
      chip.append(label, rmBtn);
      frag.append(chip);
    }

    // Pinned library chips (supports multiple user + group libraries)
    for (const lib of pinnedLibraries) {
      const chip = doc.createElementNS(ns, "span") as HTMLSpanElement;
      chip.className = "glossa-scope-chip glossa-scope-pinned";
      const label = doc.createElementNS(ns, "span") as HTMLSpanElement;
      label.className = "glossa-scope-chip-text";
      label.textContent = `📌 🌐 ${shortScopeTitle(lib.name)}`;
      label.title = lib.name;
      const rmBtn = doc.createElementNS(ns, "button") as HTMLButtonElement;
      rmBtn.type = "button";
      rmBtn.className = "glossa-scope-chip-rm";
      rmBtn.textContent = "×";
      rmBtn.title = getString("scope-unpin");
      rmBtn.addEventListener("click", () => {
        if (!session) return;
        conversations.updateSessionContext(key, session.id, (prev) => {
          const next = { ...prev };
          delete next.pinnedLibrary;
          const remaining = removePinnedLibrary(
            getPinnedLibraries(prev),
            lib.libraryID,
          );
          if (remaining.length) next.pinnedLibraries = remaining;
          else delete next.pinnedLibraries;
          return next;
        });
      });
      chip.append(label, rmBtn);
      frag.append(chip);
    }

    // Live active view chip (dashed border)
    if (live.kind !== "none") {
      let liveLabel = "";
      let liveTitle = "";
      let alreadyPinned = false;

      if (live.kind === "reader") {
        liveTitle = live.title;
        liveLabel = `${shortScopeTitle(live.title, 20)}${live.page ? ` · p.${live.page}` : ""}`;
        alreadyPinned = pinnedItemIds.has(`${live.libraryID}/${live.itemKey}`);
      } else if (live.kind === "library-items") {
        if (live.items.length === 1) {
          liveTitle = live.items[0].title;
          liveLabel = shortScopeTitle(live.items[0].title, 22);
        } else {
          liveTitle = live.items.map((i) => i.title).join("\n");
          liveLabel = getString("scope-selected-count", {
            args: { count: live.items.length },
          });
        }
        alreadyPinned = live.items.every((i) =>
          pinnedItemIds.has(`${i.libraryID}/${i.itemKey}`),
        );
      } else if (live.kind === "collection") {
        liveTitle = live.name;
        liveLabel = `${shortScopeTitle(live.name, 20)}${live.itemCount !== undefined ? ` (${live.itemCount})` : ""}`;
        alreadyPinned = pinnedColIds.has(
          `${live.libraryID}/${live.collectionKey}`,
        );
      } else if (live.kind === "collections") {
        liveTitle = live.collections.map((c) => c.name).join("\n");
        liveLabel = getString("scope-collections-count", {
          args: { count: live.collections.length },
        });
        alreadyPinned = live.collections.every((c) =>
          pinnedColIds.has(`${c.libraryID}/${c.collectionKey}`),
        );
      } else if (live.kind === "library") {
        liveTitle = live.name;
        liveLabel = shortScopeTitle(live.name, 20);
        alreadyPinned = pinnedLibIds.has(live.libraryID);
      } else if (live.kind === "libraries") {
        liveTitle = live.libraries.map((l) => l.name).join("\n");
        liveLabel = getString("scope-libraries-count", {
          args: { count: live.libraries.length },
        });
        alreadyPinned = live.libraries.every((l) =>
          pinnedLibIds.has(l.libraryID),
        );
      }

      if (followLive) {
        const chip = doc.createElementNS(ns, "span") as HTMLSpanElement;
        chip.className = "glossa-scope-chip glossa-scope-live";
        chip.title = `${getString("scope-live-tip")}\n${liveTitle}`;

        const text = doc.createElementNS(ns, "span") as HTMLSpanElement;
        text.className = "glossa-scope-chip-text";
        text.textContent = `👁 ${liveLabel}`;
        chip.append(text);

        if (!alreadyPinned && session) {
          const pinBtn = doc.createElementNS(ns, "button") as HTMLButtonElement;
          pinBtn.type = "button";
          pinBtn.className = "glossa-scope-pin-action";
          pinBtn.textContent = getString("scope-pin");
          pinBtn.title = getString("scope-pin-tip");
          pinBtn.addEventListener("click", () => {
            this.pinLiveViewToSession(key, session.id, live);
          });
          chip.append(pinBtn);
        }

        const ignoreBtn = doc.createElementNS(
          ns,
          "button",
        ) as HTMLButtonElement;
        ignoreBtn.type = "button";
        ignoreBtn.className = "glossa-scope-chip-rm";
        ignoreBtn.textContent = "×";
        ignoreBtn.title = getString("scope-ignore-live");
        ignoreBtn.addEventListener("click", () => {
          host.setFollowLive(false);
          this.renderScopeBar();
        });
        chip.append(ignoreBtn);
        frag.append(chip);
      } else {
        const resumeBtn = doc.createElementNS(
          ns,
          "button",
        ) as HTMLButtonElement;
        resumeBtn.type = "button";
        resumeBtn.className = "glossa-scope-chip glossa-scope-live-off";
        resumeBtn.textContent = `+ 👁 ${liveLabel}`;
        resumeBtn.title = getString("scope-resume-live");
        resumeBtn.addEventListener("click", () => {
          host.setFollowLive(true);
          this.renderScopeBar();
        });
        frag.append(resumeBtn);
      }
    }

    // "+ Scope ▾" button
    const addBtn = doc.createElementNS(ns, "button") as HTMLButtonElement;
    addBtn.type = "button";
    addBtn.className = "glossa-scope-add-btn";
    addBtn.textContent = getString("scope-add-btn");
    addBtn.title = getString("scope-add-tip");
    addBtn.addEventListener("click", () => this.openScopeMenu(addBtn));
    frag.append(addBtn);

    bar.replaceChildren(frag);
  }

  private pinLiveViewToSession(
    convoKey: string,
    sessionId: string,
    live: LiveViewDescriptor,
  ) {
    if (live.kind === "reader" || live.kind === "library-items") {
      const refs = liveViewItems(live);
      if (!refs.length) return;
      conversations.updateSessionContext(convoKey, sessionId, (prev) => ({
        ...prev,
        pinnedItems: mergeCohortItems(prev.pinnedItems || [], refs),
        relatedItems: mergeCohortItems(prev.relatedItems || [], refs),
      }));
    } else if (live.kind === "collection" || live.kind === "collections") {
      const cols = liveViewCollections(live);
      if (!cols.length) return;
      conversations.updateSessionContext(convoKey, sessionId, (prev) => {
        const next = { ...prev };
        delete next.pinnedCollection;
        next.pinnedCollections = mergePinnedCollections(
          getPinnedCollections(prev),
          cols,
        );
        return next;
      });
    } else if (live.kind === "library" || live.kind === "libraries") {
      const libs = liveViewLibraries(live);
      if (!libs.length) return;
      conversations.updateSessionContext(convoKey, sessionId, (prev) => {
        const next = { ...prev };
        delete next.pinnedLibrary;
        next.pinnedLibraries = mergePinnedLibraries(
          getPinnedLibraries(prev),
          libs,
        );
        return next;
      });
    }
  }

  private openScopeMenu(anchor: HTMLButtonElement) {
    const host = this.options.globalHost;
    if (!host || !this.key) return;
    const bucket = conversations.get(this.key);
    if (!bucket.loaded || bucket.storageError) return;
    const session = conversations.active(this.key);
    const key = this.key;
    const quick = host.getQuickScopeOptions();
    const ctx = session.context || {};
    const pinnedCols = getPinnedCollections(ctx);
    const pinnedLibs = getPinnedLibraries(ctx);
    const pinnedColIds = new Set(
      pinnedCols.map((c) => `${c.libraryID}/${c.collectionKey}`),
    );
    const pinnedLibIds = new Set(pinnedLibs.map((l) => l.libraryID));

    const items: Array<{
      label: string;
      danger?: boolean;
      onClick: () => void;
    }> = [];

    if (quick.selectedItems.length > 0) {
      items.push({
        label: getString("scope-menu-pin-selected", {
          args: { count: quick.selectedItems.length },
        }),
        onClick: () => {
          conversations.updateSessionContext(key, session.id, (prev) => ({
            ...prev,
            pinnedItems: mergeCohortItems(
              prev.pinnedItems || [],
              quick.selectedItems,
            ),
            relatedItems: mergeCohortItems(
              prev.relatedItems || [],
              quick.selectedItems,
            ),
          }));
        },
      });
    }

    const unpinnedSelectedCols = (quick.collections || []).filter(
      (c) => !pinnedColIds.has(`${c.libraryID}/${c.collectionKey}`),
    );
    if (unpinnedSelectedCols.length === 1) {
      const col = unpinnedSelectedCols[0];
      items.push({
        label: getString("scope-menu-pin-collection", {
          args: { name: shortScopeTitle(col.name, 22) },
        }),
        onClick: () => {
          conversations.updateSessionContext(key, session.id, (prev) => {
            const next = { ...prev };
            delete next.pinnedCollection;
            next.pinnedCollections = mergePinnedCollections(
              getPinnedCollections(prev),
              [col],
            );
            return next;
          });
        },
      });
    } else if (unpinnedSelectedCols.length > 1) {
      items.push({
        label: getString("scope-menu-pin-collections", {
          args: { count: unpinnedSelectedCols.length },
        }),
        onClick: () => {
          conversations.updateSessionContext(key, session.id, (prev) => {
            const next = { ...prev };
            delete next.pinnedCollection;
            next.pinnedCollections = mergePinnedCollections(
              getPinnedCollections(prev),
              unpinnedSelectedCols,
            );
            return next;
          });
        },
      });
    }

    // List all unpinned libraries (My Library + every Group Library) for true
    // multi-library cross-library research.
    const availableLibs = (quick.allLibraries || [quick.library]).filter(
      (lib) => !pinnedLibIds.has(lib.libraryID),
    );
    for (const lib of availableLibs) {
      items.push({
        label: getString("scope-menu-pin-library", {
          args: { name: shortScopeTitle(lib.name, 22) },
        }),
        onClick: () => {
          conversations.updateSessionContext(key, session.id, (prev) => {
            const next = { ...prev };
            delete next.pinnedLibrary;
            next.pinnedLibraries = mergePinnedLibraries(
              getPinnedLibraries(prev),
              [lib],
            );
            return next;
          });
        },
      });
    }

    if (
      ctx.pinnedItems?.length ||
      pinnedCols.length > 0 ||
      pinnedLibs.length > 0
    ) {
      items.push({
        label: getString("scope-menu-clear-pinned"),
        danger: true,
        onClick: () => {
          conversations.updateSessionContext(key, session.id, (prev) => ({
            ...(prev.relatedItems?.length
              ? { relatedItems: prev.relatedItems }
              : {}),
          }));
        },
      });
    }

    if (!items.length) return;
    this.showPopover(anchor, "above", items);
  }

  private showPopover(
    anchor: HTMLElement,
    placement: "above" | "below",
    entries: Array<{ label: string; danger?: boolean; onClick: () => void }>,
  ) {
    const wasSame = this.popoverEl?.dataset.anchor === anchor.className;
    this.dismissPopover();
    if (wasSame) return;

    const doc = this.win.document;
    const ns = "http://www.w3.org/1999/xhtml";
    const menu = doc.createElementNS(ns, "div") as HTMLDivElement;
    menu.className = "glossa-popover-menu";
    menu.setAttribute("role", "menu");
    menu.dataset.anchor = anchor.className;

    for (const entry of entries) {
      const btn = doc.createElementNS(ns, "button") as HTMLButtonElement;
      btn.type = "button";
      btn.className = entry.danger
        ? "glossa-popover-item glossa-popover-danger"
        : "glossa-popover-item";
      btn.setAttribute("role", "menuitem");
      btn.textContent = entry.label;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.dismissPopover();
        entry.onClick();
      });
      menu.append(btn);
    }

    (doc.documentElement || doc.body)?.append(menu);
    const anchorRect = anchor.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const vw = this.win.innerWidth || 800;
    const vh = this.win.innerHeight || 600;
    let left =
      placement === "below"
        ? anchorRect.right - menuRect.width
        : anchorRect.left;
    left = Math.max(8, Math.min(left, vw - menuRect.width - 8));
    let top =
      placement === "below"
        ? anchorRect.bottom + 4
        : anchorRect.top - menuRect.height - 4;
    if (top < 8) top = anchorRect.bottom + 4;
    if (top + menuRect.height > vh - 8) {
      top = Math.max(8, vh - menuRect.height - 8);
    }
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;

    this.popoverEl = menu;
    const dismiss = (ev: Event) => {
      if (
        !menu.contains(ev.target as Node) &&
        !anchor.contains(ev.target as Node)
      ) {
        this.dismissPopover();
      }
    };
    const onBlur = () => this.dismissPopover();
    this.popoverTimer = this.win.setTimeout(() => {
      this.popoverTimer = undefined;
      if (this.popoverEl !== menu) return;
      doc.addEventListener("mousedown", dismiss, true);
      this.win.addEventListener("blur", onBlur);
      this.popoverDismiss = () => {
        doc.removeEventListener("mousedown", dismiss, true);
        this.win.removeEventListener("blur", onBlur);
      };
    });
  }

  private dismissPopover() {
    if (this.popoverTimer !== undefined) {
      this.win.clearTimeout(this.popoverTimer);
      this.popoverTimer = undefined;
    }
    this.popoverDismiss?.();
    this.popoverDismiss = undefined;
    this.popoverEl?.remove();
    this.popoverEl = undefined;
  }

  private async send() {
    this.refreshTarget();
    const box = this.input;
    const input = box.value.trim();
    if (!input || runner.busy || !this.target) return;
    const bucket = conversations.get(this.target.key);
    if (!bucket.loaded || bucket.storageError) return;
    const sentItems = [...this.contextItems];
    const sentAttachPaper = this.attachPaperWithContext;
    box.value = "";
    this.contextItems = [];
    this.expandedContextId = undefined;
    this.attachPaperWithContext = false;
    this.syncContextTray();
    this.syncSharedDraftToHost();
    this.renderContextMeter();
    const agentMode = this.isAgentActive();
    const contextTarget = this.resolveContextTarget() || this.target;
    const isMultiScope = Boolean(
      contextTarget.scope && contextTarget.scope.kind !== "item",
    );
    // WYSIWYG context rule:
    // - In Agent mode or multi-paper/collection/library scope, never stuff
    //   static RAG excerpts automatically (the Agent fetches exact pages,
    //   figures, and library items via tools); manually staged context items
    //   are still passed through directly.
    // - In single-paper direct chat mode, follow staged context or the
    //   "Use current paper" toggle.
    const mode: ContextMode =
      agentMode || this.options.workspace || isMultiScope
        ? "chat"
        : sentItems.length
          ? sentAttachPaper
            ? "related"
            : "chat"
          : usePaperContext()
            ? "related"
            : "chat";
    const sentKey = this.target.key;
    const sentSession = conversations.active(sentKey).id;

    // Record touched papers on global sessions for auto-linking & "Current paper" history filtering.
    if (this.options.globalHost && sentKey === GLOBAL_CONVERSATION_KEY) {
      const touched: ScopeItemRef[] = [];
      if (contextTarget.turnContext?.activeItem) {
        const a = contextTarget.turnContext.activeItem;
        touched.push({
          libraryID: a.libraryID,
          itemKey: a.itemKey,
          title: a.title,
          ...(a.authors ? { authors: a.authors } : {}),
          ...(a.year !== undefined ? { year: a.year } : {}),
        });
      } else if (contextTarget.scope?.kind === "item") {
        touched.push({
          libraryID: contextTarget.scope.libraryID,
          itemKey: contextTarget.scope.itemKey,
          title: contextTarget.scope.title,
        });
      }
      if (contextTarget.scope?.kind === "selection") {
        touched.push(...contextTarget.scope.items);
      }
      for (const ex of sentItems) {
        if (!ex.sourceKey) continue;
        const parsed = parseBoardItemKey(ex.sourceKey);
        if (parsed) {
          touched.push({
            libraryID: parsed.libraryID,
            itemKey: parsed.key,
            title: ex.sourceTitle || parsed.key,
          });
        }
      }
      if (touched.length) {
        conversations.recordSessionRelatedItems(sentKey, sentSession, touched);
      }
    }

    const summary = summarizeContextItems(sentItems, this.contextKindLabels());
    const answered = await runner.ask({
      target: this.target,
      contextTarget,
      sessionId: sentSession,
      display: summary ? `${summary} · ${input}` : input,
      agent: agentMode,
      build: (effTarget, snapshot) =>
        renderQuestion(input, effTarget, mode, snapshot, undefined, sentItems),
    });
    // A failed question restores both the typed text and the staged context.
    if (!answered) {
      if (
        this.key === sentKey &&
        conversations.active(sentKey).id === sentSession
      ) {
        if (!box.value) box.value = input;
        if (!this.contextItems.length && sentItems.length) {
          this.contextItems = sentItems;
          this.attachPaperWithContext = sentAttachPaper;
          this.syncContextTray();
        }
        this.syncSharedDraftToHost();
      } else {
        const draftKey = sentKey + "#" + sentSession;
        const draft = this.drafts.get(draftKey);
        if (!draft?.text) {
          this.drafts.set(draftKey, {
            text: input,
            items: draft?.items?.length ? draft.items : sentItems,
            attachPaper: draft?.attachPaper ?? sentAttachPaper,
          });
        }
      }
    }
  }

  private syncSession() {
    const next = this.key
      ? this.key + "#" + conversations.get(this.key).activeId
      : "";
    if (next === this.shownSession) return;
    if (this.shownSession) {
      if (this.input.value || this.contextItems.length) {
        this.drafts.set(this.shownSession, {
          text: this.input.value,
          items: [...this.contextItems],
          attachPaper: this.attachPaperWithContext,
        });
      } else {
        this.drafts.delete(this.shownSession);
      }
    }
    this.shownSession = next;
    this.liveStepsUserToggled = undefined;
    this.part<HTMLInputElement>(".glossa-session-search").value = "";
    const draft = this.drafts.get(next);
    if (draft) {
      this.input.value = draft.text || "";
      this.contextItems = draft.items ? [...draft.items] : [];
      this.attachPaperWithContext = Boolean(draft.attachPaper);
    } else {
      this.input.value = "";
      this.contextItems = [];
      this.attachPaperWithContext = false;
    }
    this.expandedContextId = undefined;
    this.syncContextTray();
    this.renderScopeBar();
    this.part(".glossa-session-status").textContent = "";
    this.part(".glossa-session-rename-form").hidden = true;
  }

  private toggleSessions(
    open: boolean = Boolean(this.part(".glossa-session-panel").hidden),
  ) {
    this.part(".glossa-session-panel").hidden = !open;
    this.part(".glossa-session-toggle").setAttribute(
      "aria-expanded",
      String(open),
    );
    this.root.classList.toggle("glossa-history-open", open);
    if (open) {
      if (this.options.globalHost) this.preloadActivePaperLegacy();
      this.renderSessions();
      this.part<HTMLInputElement>(".glossa-session-search").focus({
        preventScroll: true,
      });
    } else {
      this.editingSessionId = undefined;
      this.editingConvoKey = undefined;
      this.part(".glossa-session-rename-form").hidden = true;
    }
  }

  private sessionScopeBadge(
    convoKey: string,
    session: Session,
    isLegacy: boolean,
  ): string {
    if (isLegacy) return getString("history-legacy-badge");
    const ctx = session.context;
    if (!ctx) return "";
    if (ctx.pinnedItems?.length) {
      return ctx.pinnedItems.length === 1
        ? `📌 ${shortScopeTitle(ctx.pinnedItems[0].title, 18)}`
        : `📌 ${getString("scope-papers-count", { args: { count: ctx.pinnedItems.length } })}`;
    }
    const pinnedCols = getPinnedCollections(ctx);
    if (pinnedCols.length) {
      return pinnedCols.length === 1
        ? `📁 ${shortScopeTitle(pinnedCols[0].name, 18)}`
        : `📁 ${shortScopeTitle(pinnedCols[0].name, 14)} +${pinnedCols.length - 1}`;
    }
    const pinnedLibs = getPinnedLibraries(ctx);
    if (pinnedLibs.length) {
      return pinnedLibs.length === 1
        ? `🌐 ${shortScopeTitle(pinnedLibs[0].name, 18)}`
        : `🌐 ${getString("scope-libraries-count", { args: { count: pinnedLibs.length } })}`;
    }
    if (ctx.relatedItems?.length === 1) {
      return shortScopeTitle(ctx.relatedItems[0].title, 20);
    }
    if (ctx.relatedItems && ctx.relatedItems.length > 1) {
      return getString("scope-papers-count", {
        args: { count: ctx.relatedItems.length },
      });
    }
    return convoKey === GLOBAL_CONVERSATION_KEY ? "" : convoKey;
  }

  private renderSessions() {
    const list = this.part(".glossa-session-list");
    list.replaceChildren();
    const paper = this.part(".glossa-history-paper");
    const currentLabel = this.part(".glossa-session-current");
    if (!this.key) {
      paper.textContent = this.target?.label || getString("no-context");
      paper.title = this.target?.label || "";
      currentLabel.textContent = getString("session-untitled");
      this.part(".glossa-history-count").textContent = "";
      return;
    }

    const activeBucket = conversations.get(this.key);
    const activeSession = conversations.active(this.key);
    currentLabel.textContent =
      activeSession.title || getString("session-untitled");
    currentLabel.title = currentLabel.textContent;

    type HistoryRow = {
      convoKey: string;
      session: Session;
      isLegacy: boolean;
      badge: string;
    };

    const rows: HistoryRow[] = [];
    const activePaper = this.options.globalHost
      ? this.getActiveLivePaper()
      : undefined;
    const activePaperKey = activePaper
      ? `${activePaper.libraryID}/${activePaper.itemKey}`
      : undefined;

    if (this.options.globalHost) {
      // Update filter tab UI
      if (this.historyFilter === "current" && !activePaper) {
        this.historyFilter = "all";
      }
      this.root
        .querySelectorAll<HTMLButtonElement>(".glossa-history-filter-btn")
        .forEach((btn: HTMLButtonElement) => {
          const isCur = btn.dataset.filter === "current";
          btn.disabled = isCur && !activePaper;
          btn.classList.toggle(
            "glossa-hf-active",
            btn.dataset.filter === this.historyFilter,
          );
          if (isCur && activePaper) {
            btn.title = activePaper.title;
          }
        });
      paper.textContent =
        this.historyFilter === "current" && activePaper
          ? activePaper.title
          : getString("history-all-subtitle");
      paper.title = paper.textContent;

      // 1. Unified global sessions
      const globalBucket = conversations.get(GLOBAL_CONVERSATION_KEY);
      for (const s of globalBucket.sessions) {
        if (
          this.historyFilter === "current" &&
          activePaper &&
          !sessionMatchesItem(
            s.context,
            activePaper.libraryID,
            activePaper.itemKey,
          )
        ) {
          continue;
        }
        rows.push({
          convoKey: GLOBAL_CONVERSATION_KEY,
          session: s,
          isLegacy: false,
          badge: this.sessionScopeBadge(GLOBAL_CONVERSATION_KEY, s, false),
        });
      }

      // 2. Legacy per-paper sessions for active live paper (compatible read)
      const addedLegacyKeys = new Set<string>();
      const appendLegacyBucket = (legacyKey: string) => {
        if (
          legacyKey === GLOBAL_CONVERSATION_KEY ||
          addedLegacyKeys.has(legacyKey)
        ) {
          return;
        }
        addedLegacyKeys.add(legacyKey);
        const lb = conversations.get(legacyKey);
        if (!lb.loaded) return;
        for (const s of lb.sessions) {
          if (!s.turns.length && !s.pending && !s.failed) continue;
          rows.push({
            convoKey: legacyKey,
            session: s,
            isLegacy: true,
            badge: this.sessionScopeBadge(legacyKey, s, true),
          });
        }
      };

      if (activePaperKey) appendLegacyBucket(activePaperKey);
      if (this.key !== GLOBAL_CONVERSATION_KEY) {
        if (this.historyFilter === "all" || this.key === activePaperKey) {
          appendLegacyBucket(this.key);
        }
      }
    } else {
      paper.textContent = this.target?.label || getString("no-context");
      paper.title = this.target?.label || "";
      for (const s of activeBucket.sessions) {
        rows.push({
          convoKey: this.key,
          session: s,
          isLegacy: false,
          badge: "",
        });
      }
    }

    this.part(".glossa-history-count").textContent = getString(
      "history-count",
      { args: { count: rows.length } },
    );

    const query = this.part<HTMLInputElement>(".glossa-session-search")
      .value.trim()
      .toLocaleLowerCase();

    for (const row of [...rows].sort((a, b) =>
      b.session.updatedAt.localeCompare(a.session.updatedAt),
    )) {
      const { convoKey, session, badge } = row;
      const title = session.title || getString("session-untitled");
      const relatedTitles = [
        ...(session.context?.pinnedItems || []),
        ...(session.context?.relatedItems || []),
      ]
        .map((r) => r.title)
        .join(" ");
      const searchable =
        title +
        " " +
        badge +
        " " +
        relatedTitles +
        " " +
        session.turns.map((turn) => turn.display ?? turn.content).join(" ");
      if (query && !searchable.toLocaleLowerCase().includes(query)) continue;
      const when = session.pending
        ? getString("thinking")
        : formatSessionTime(session.updatedAt);
      const isCurrent =
        convoKey === this.key && session.id === activeSession.id;

      const item = ztoolkit.UI.appendElement(
        {
          tag: "div",
          namespace: "html",
          classList: ["glossa-history-item"],
          children: [
            {
              tag: "div",
              namespace: "html",
              classList: ["glossa-history-line"],
              children: [
                {
                  tag: "button",
                  namespace: "html",
                  classList: ["glossa-session-row"],
                  attributes: {
                    type: "button",
                    "aria-current": isCurrent ? "true" : "false",
                    title: getString("session-meta", {
                      args: {
                        count: Math.ceil(session.turns.length / 2),
                        date: new Date(session.updatedAt).toLocaleDateString(),
                      },
                    }),
                  },
                  children: [
                    {
                      tag: "div",
                      namespace: "html",
                      classList: ["glossa-session-row-main"],
                      children: [
                        {
                          tag: "span",
                          namespace: "html",
                          classList: ["glossa-session-row-title"],
                          properties: { textContent: title },
                        },
                        ...(badge
                          ? [
                              {
                                tag: "span",
                                namespace: "html",
                                classList: [
                                  row.isLegacy
                                    ? "glossa-session-row-badge glossa-legacy-badge"
                                    : "glossa-session-row-badge",
                                ],
                                properties: { textContent: badge },
                              },
                            ]
                          : []),
                      ],
                    },
                    {
                      tag: "span",
                      namespace: "html",
                      classList: ["glossa-session-row-meta"],
                      properties: { textContent: when },
                    },
                  ],
                  listeners: [
                    {
                      type: "click",
                      listener: () => {
                        this.selectHistorySession(convoKey, session.id);
                      },
                    },
                  ],
                },
                {
                  tag: "button",
                  namespace: "html",
                  classList: ["glossa-session-more", "glossa-icon-button"],
                  attributes: {
                    type: "button",
                    "aria-label": getString("history-actions"),
                    "aria-expanded": "false",
                    title: getString("history-actions"),
                  },
                  properties: { textContent: "···" },
                },
              ],
            },
            {
              tag: "div",
              namespace: "html",
              classList: ["glossa-session-actions"],
              attributes: { hidden: "true" },
              children: [
                {
                  tag: "button",
                  namespace: "html",
                  classList: ["glossa-session-rename"],
                  attributes: {
                    type: "button",
                    "data-session-id": session.id,
                    "data-convo-key": convoKey,
                  },
                  properties: { textContent: getString("session-rename") },
                  listeners: [
                    {
                      type: "click",
                      listener: () => this.renameSession(session.id, convoKey),
                    },
                  ],
                },
                {
                  tag: "button",
                  namespace: "html",
                  classList: ["glossa-session-note"],
                  attributes: {
                    type: "button",
                    "data-session-id": session.id,
                    "data-convo-key": convoKey,
                  },
                  properties: { textContent: getString("session-save-note") },
                  listeners: [
                    {
                      type: "click",
                      listener: () => void this.saveNote(session.id, convoKey),
                    },
                  ],
                },
                {
                  tag: "button",
                  namespace: "html",
                  classList: ["glossa-session-delete"],
                  attributes: {
                    type: "button",
                    "data-session-id": session.id,
                    "data-convo-key": convoKey,
                  },
                  properties: { textContent: getString("session-delete") },
                  listeners: [
                    {
                      type: "click",
                      listener: () => this.deleteSession(session.id, convoKey),
                    },
                  ],
                },
              ],
            },
          ],
        },
        list,
      ) as HTMLElement;
      const more = item.querySelector(
        ".glossa-session-more",
      ) as HTMLButtonElement;
      const actions = item.querySelector(
        ".glossa-session-actions",
      ) as HTMLElement;
      more.addEventListener("click", () => {
        const open = actions.hidden;
        list
          .querySelectorAll<HTMLElement>(".glossa-session-actions")
          .forEach((panel: HTMLElement) => {
            panel.hidden = true;
          });
        list
          .querySelectorAll<HTMLButtonElement>(".glossa-session-more")
          .forEach((button: HTMLButtonElement) =>
            button.setAttribute("aria-expanded", "false"),
          );
        actions.hidden = !open;
        more.setAttribute("aria-expanded", String(open));
      });
    }
    if (!list.childElementCount)
      list.textContent = getString("session-no-results");
    this.renderBusy();
  }

  private selectHistorySession(convoKey: string, sessionId: string) {
    if (this.options.globalHost) {
      this.options.globalHost.setActiveConvoKey(convoKey);
      this.target = this.buildStorageTarget(convoKey);
    }
    conversations.selectSession(convoKey, sessionId);
    this.renderScopeBar();
    this.renderAll(true);
    this.toggleSessions(false);
    this.focus();
  }

  private newConversation() {
    if (this.options.globalHost) {
      this.options.globalHost.setActiveConvoKey(GLOBAL_CONVERSATION_KEY);
      this.target = this.buildStorageTarget(GLOBAL_CONVERSATION_KEY);
      const bucket = conversations.get(
        GLOBAL_CONVERSATION_KEY,
        getString("agent-window-title"),
      );
      if (!bucket.loaded) {
        void conversations
          .ensureLoaded(
            GLOBAL_CONVERSATION_KEY,
            getString("agent-window-title"),
          )
          .then(() => {
            conversations.createSession(GLOBAL_CONVERSATION_KEY);
            this.renderScopeBar();
            this.renderAll(true);
            this.toggleSessions(false);
            this.focus();
          });
        return;
      }
      if (!conversations.createSession(GLOBAL_CONVERSATION_KEY)) return;
      this.renderScopeBar();
      this.renderAll(true);
      this.toggleSessions(false);
      this.focus();
      return;
    }
    if (!this.key || !conversations.createSession(this.key)) return;
    this.renderAll(true);
    this.toggleSessions(false);
    this.focus();
  }

  private renameSession(id: string, convoKey = this.key) {
    if (!convoKey) return;
    const session = conversations
      .get(convoKey)
      .sessions.find((entry) => entry.id === id);
    if (!session) return;
    this.editingSessionId = id;
    this.editingConvoKey = convoKey;
    const input = this.part<HTMLInputElement>(".glossa-session-name");
    this.part(".glossa-session-rename-form").hidden = false;
    input.value = session.title;
    input.focus({ preventScroll: true });
    input.select();
  }

  private saveSessionName() {
    const convoKey = this.editingConvoKey || this.key;
    if (!convoKey || !this.editingSessionId) return;
    const name = this.part<HTMLInputElement>(
      ".glossa-session-name",
    ).value.trim();
    if (!name) return;
    conversations.renameSession(convoKey, this.editingSessionId, name);
    this.editingSessionId = undefined;
    this.editingConvoKey = undefined;
    this.part(".glossa-session-rename-form").hidden = true;
    this.renderSessions();
  }

  private deleteSession(id: string, convoKey = this.key) {
    if (!convoKey) return;
    const session = conversations
      .get(convoKey)
      .sessions.find((entry) => entry.id === id);
    if (!session) return;
    if (
      !Services.prompt.confirm(
        this.win as any,
        "Glossa",
        getString("session-delete-confirm", {
          args: { name: session.title || getString("session-untitled") },
        }),
      )
    )
      return;
    if (conversations.deleteSession(convoKey, session.id)) {
      this.drafts.delete(convoKey + "#" + id);
      if (
        this.options.globalHost &&
        convoKey !== GLOBAL_CONVERSATION_KEY &&
        !conversations.get(convoKey).sessions.some((s) => s.turns.length > 0)
      ) {
        this.options.globalHost.setActiveConvoKey(GLOBAL_CONVERSATION_KEY);
        this.target = this.buildStorageTarget(GLOBAL_CONVERSATION_KEY);
      }
      this.renderScopeBar();
      this.renderAll(true);
    }
  }

  private async saveNote(id: string, convoKey = this.key) {
    if (!convoKey || this.savingNote) return;
    const session = conversations
      .get(convoKey)
      .sessions.find((entry) => entry.id === id);
    if (!session) return;
    const noteTarget =
      convoKey !== GLOBAL_CONVERSATION_KEY
        ? this.buildStorageTarget(convoKey)
        : this.resolveContextTarget() || this.target;
    if (!noteTarget) return;
    this.savingNote = true;
    this.renderBusy();
    try {
      await saveSessionNote(this.win.document, noteTarget, session);
      this.part(".glossa-session-status").textContent =
        getString("session-note-saved");
    } catch (error) {
      this.part(".glossa-session-status").textContent = String(error);
    } finally {
      this.savingNote = false;
      this.renderBusy();
    }
  }

  private async switchProfile(id: string) {
    if (!id) return;
    // If Agent mode is active with a dedicated agent.profile override, update
    // that override directly so switching in the composer immediately takes effect.
    const dedicatedId = this.isAgentActive()
      ? String(getPref("agent.profile") || "").trim()
      : "";
    if (dedicatedId) {
      setPref("agent.profile", id);
      this.renderProfiles();
      return;
    }
    if (
      !matchingProfileId() &&
      !Services.prompt.confirm(
        this.win as any,
        "Glossa",
        getString("profile-switch-unsaved"),
      )
    ) {
      this.renderProfiles();
      return;
    }
    await applyProfile(id);
  }

  // ---- copy support
  //
  // Zotero's chrome document does not route Ctrl+C or a context-menu Copy to
  // plain text nodes: only inputs/textareas copy natively. We copy the window
  // selection ourselves, and offer a small right-click Copy menu so selected
  // answer text can be copied without a keyboard.

  /** Copy the window's current selection. Returns false when nothing is selected. */
  private copySelection() {
    const selection = this.win.getSelection();
    const text = selection ? selection.toString() : "";
    if (!text) return false;
    this.copyText(text);
    return true;
  }

  private copyText(text: string) {
    if (!text) return;
    Zotero.Utilities.Internal.copyTextToClipboard(text);
  }

  /** Briefly switch a copy button to a check mark as feedback. */
  private flashCopied(button: HTMLElement) {
    const doc = this.win.document;
    const original = button.innerHTML;
    button.classList.add("glossa-copied");
    button.innerHTML = CHECK_ICON;
    this.win.setTimeout(() => {
      if (!doc.contains(button)) return;
      button.innerHTML = original;
      button.classList.remove("glossa-copied");
    }, 1200);
  }

  private onContextMenu(event: MouseEvent) {
    // Only take over when there is selectable, selected text inside the chat.
    const selection = this.win.getSelection();
    const selected = selection ? selection.toString() : "";
    if (!selected) return;
    const target = event.target as Node | null;
    if (target && !this.root.contains(target)) return;
    event.preventDefault();
    event.stopPropagation();
    this.showCopyMenu(event, selected);
  }

  private showCopyMenu(event: MouseEvent, text: string) {
    const doc = this.win.document;
    this.dismissCopyMenu();
    const menu = doc.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "div",
    ) as HTMLDivElement;
    menu.className = "glossa-context-menu";
    const item = doc.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "button",
    ) as HTMLButtonElement;
    item.className = "glossa-context-item";
    item.type = "button";
    item.textContent = getString("copy");
    item.addEventListener("click", () => {
      this.copyText(text);
      this.dismissCopyMenu();
    });
    menu.append(item);
    (doc.body || doc.documentElement || this.root).append(menu);
    // Keep the menu inside the window near the cursor.
    const rect = menu.getBoundingClientRect();
    const x = Math.min(event.clientX, this.win.innerWidth - rect.width - 8);
    const y = Math.min(event.clientY, this.win.innerHeight - rect.height - 8);
    menu.style.left = Math.max(4, x) + "px";
    menu.style.top = Math.max(4, y) + "px";
    this.copyMenu = menu;
    const dismiss = (ev: Event) => {
      if (!menu.contains(ev.target as Node)) this.dismissCopyMenu();
    };
    const onBlur = () => this.dismissCopyMenu();
    const onKeyDown = (e: Event) => {
      if ((e as KeyboardEvent).key === "Escape") this.dismissCopyMenu();
    };
    // Defer so the opening contextmenu/mousedown does not close it instantly.
    this.copyMenuTimer = this.win.setTimeout(() => {
      this.copyMenuTimer = undefined;
      // The menu may have been dismissed while this timer was pending.
      if (this.copyMenu !== menu) return;
      doc.addEventListener("mousedown", dismiss, true);
      doc.addEventListener("blur", onBlur, true);
      doc.addEventListener("keydown", onKeyDown);
      menu.dataset.dismiss = "1";
      this.copyMenuDismiss = () => {
        doc.removeEventListener("mousedown", dismiss, true);
        doc.removeEventListener("blur", onBlur, true);
        doc.removeEventListener("keydown", onKeyDown);
      };
    });
  }

  private copyMenu?: HTMLDivElement;
  private copyMenuDismiss?: () => void;
  private copyMenuTimer?: number;

  private dismissCopyMenu() {
    if (this.copyMenuTimer !== undefined) {
      this.win.clearTimeout(this.copyMenuTimer);
      this.copyMenuTimer = undefined;
    }
    this.copyMenuDismiss?.();
    this.copyMenuDismiss = undefined;
    this.copyMenu?.remove();
    this.copyMenu = undefined;
  }
}

/**
 * Extract readable text from a rendered answer, preserving the line breaks
 * that textContent would drop between paragraphs, list items, code and rows.
 */
function extractText(root: HTMLElement): string {
  const BLOCK = new Set([
    "p",
    "div",
    "section",
    "article",
    "header",
    "footer",
    "li",
    "tr",
    "pre",
    "blockquote",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "ul",
    "ol",
    "table",
    "hr",
    "details",
    "summary",
  ]);
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      parts.push(node.nodeValue || "");
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    const tag = el.localName;
    if (tag === "br") {
      parts.push("\n");
      return;
    }
    const isBlock = BLOCK.has(tag);
    if (isBlock) parts.push("\n");
    if (tag === "li") parts.push("• ");
    if (tag === "td" || tag === "th") parts.push("\t");
    for (let i = 0; i < el.childNodes.length; i++) {
      const child = el.childNodes.item(i);
      if (child) walk(child);
    }
    if (isBlock) parts.push("\n");
  };
  walk(root);
  return parts
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Store errors already carry a localized message; keep odd ones generic. */
function messageOf(error: unknown, fallbackKey: string) {
  const text = String((error as Error)?.message || error || "");
  return text && text.length < 300 && !text.includes("\n")
    ? text
    : getString(fallbackKey);
}

function wordCount(text: string) {
  return text.split(/\s+/).filter(Boolean).length;
}

const HISTORY_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 9a6.5 6.5 0 1 1 1.9 4.6"/><path d="M3.5 4.5V9H8"/><path d="M10 6.5V10l2.5 1.5"/></svg>';
const COMPOSE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 9v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h6"/><path d="m10 10 6-6 2 2-6 6-3 1z"/></svg>';
const CLOSE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><path d="M4 4l12 12M16 4 4 16"/></svg>';
const SEARCH_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><circle cx="8.6" cy="8.6" r="5.6"/><path d="m13 13 4.2 4.2"/></svg>';

function formatSessionTime(value: string) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000));
  if (minutes < 1) return getString("history-just-now");
  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (minutes < 60) return relative.format(-minutes, "minute");
  if (minutes < 24 * 60)
    return relative.format(-Math.floor(minutes / 60), "hour");
  if (minutes < 7 * 24 * 60)
    return relative.format(-Math.floor(minutes / (24 * 60)), "day");
  return new Date(time).toLocaleDateString();
}

const SEND_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 12.5V3.5"/><path d="M4.5 7 8 3.5 11.5 7"/></svg>`;

const COPY_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="9" rx="1.6"/><path d="M10.5 5.5v-2A1.6 1.6 0 0 0 8.9 1.9H3.6A1.6 1.6 0 0 0 2 3.5v5.3a1.6 1.6 0 0 0 1.6 1.6h2"/></svg>`;

const CHECK_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5 6.5 12 13 4.5"/></svg>`;

const GLOSSARY_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14.5A1.5 1.5 0 0 1 2.5 13V3a1.5 1.5 0 0 1 1.5-1.5H13.5v11H4.5A1.5 1.5 0 0 0 3 14z"/><path d="M4 12.5h9.5"/><path d="M6.5 5h3M6.5 7.5h5"/></svg>`;

const CTX_METER_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6" opacity="0.35"/><path d="M8 2a6 6 0 0 1 5.6 8.2"/><path d="M8 8l3-2.5"/></svg>`;

/** Whether direct questions without staged context should query the current paper. */
function usePaperContext(): boolean {
  return String(getPref("chat.contextMode") || "") !== "chat";
}

/** Whether the built-in multi-step research Agent mode is enabled. */
function useAgentMode(): boolean {
  return Boolean(getPref("chat.agentMode"));
}

const APPROVAL_ACTION_KEYS: Record<string, string> = {
  "note-create": "agent-action-note-create",
  "note-update": "agent-action-note-update",
  "note-append": "agent-action-note-append",
  "tags-add": "agent-action-tags-add",
  "tags-remove": "agent-action-tags-remove",
  "tags-set": "agent-action-tags-set",
  "item-update": "agent-action-item-update",
  "collection-create": "agent-action-collection-create",
  "collection-update": "agent-action-collection-update",
  "collection-items-add": "agent-action-collection-items-add",
  "collection-items-remove": "agent-action-collection-items-remove",
  "item-import": "agent-action-item-import",
  "item-create": "agent-action-item-create",
  "body-convert-enqueue": "agent-action-body-convert-enqueue",
  "body-convert-retry": "agent-action-body-convert-retry",
  "body-convert-cancel": "agent-action-body-convert-cancel",
  "body-convert-delete": "agent-action-body-convert-delete",
  "semantic-index-build": "agent-action-semantic-index-build",
  "semantic-index-clear": "agent-action-semantic-index-clear",
  "semantic-index-cancel": "agent-action-semantic-index-cancel",
  "glossary-upsert": "agent-action-glossary-upsert",
  "glossary-remove": "agent-action-glossary-remove",
  "board-add": "agent-action-board-add",
  "board-remove": "agent-action-board-remove",
  "item-trash": "agent-action-item-trash",
  "collection-delete": "agent-action-collection-delete",
  "generic-write": "agent-action-generic-write",
};

function approvalActionLabel(actionKind: string): string {
  const key = APPROVAL_ACTION_KEYS[actionKind] || "agent-action-generic-write";
  return getString(key as any);
}

function renderAgentStepsList(
  doc: Document,
  host: HTMLElement,
  steps: readonly AgentStepSummary[],
) {
  const ns = "http://www.w3.org/1999/xhtml";
  const frag = doc.createDocumentFragment();
  for (const step of steps) {
    const row = doc.createElementNS(ns, "div") as HTMLDivElement;
    row.className = [
      "glossa-agent-step",
      `glossa-agent-step-${step.status}`,
      step.write ? "glossa-agent-step-write" : "",
      step.approval ? `glossa-agent-step-${step.approval}` : "",
    ]
      .filter(Boolean)
      .join(" ");

    const badge = doc.createElementNS(ns, "span") as HTMLSpanElement;
    badge.className = "glossa-agent-step-icon";
    badge.textContent =
      step.approval === "pending"
        ? "?"
        : step.approval === "rejected"
          ? "⊘"
          : step.status === "running"
            ? "◌"
            : step.status === "error"
              ? "✕"
              : "✓";

    const name = doc.createElementNS(ns, "code") as HTMLElement;
    name.className = "glossa-agent-step-tool";
    name.textContent = step.tool;

    row.append(badge, name);

    if (step.write && step.approval) {
      const pill = doc.createElementNS(ns, "span") as HTMLSpanElement;
      const pillKind =
        step.approval === "pending"
          ? "pending"
          : step.approval === "rejected"
            ? "rejected"
            : step.status === "running"
              ? "writing"
              : "written";
      pill.className = `glossa-agent-step-badge glossa-agent-step-badge-${pillKind}`;
      pill.textContent = getString(
        pillKind === "pending"
          ? "agent-step-pending"
          : pillKind === "rejected"
            ? "agent-step-rejected"
            : pillKind === "writing"
              ? "agent-step-writing"
              : "agent-step-written",
      );
      row.append(pill);
    }

    const detail = doc.createElementNS(ns, "span") as HTMLSpanElement;
    detail.className = "glossa-agent-step-detail";
    const pieces: string[] = [];
    if (step.argsSummary) pieces.push(step.argsSummary);
    if (step.error) pieces.push(`→ ${step.error}`);
    else if (step.resultSummary) pieces.push(`→ ${step.resultSummary}`);
    detail.textContent = pieces.join(" ");
    detail.title = detail.textContent;

    row.append(detail);

    if (step.durationMs !== undefined && step.status !== "running") {
      const time = doc.createElementNS(ns, "span") as HTMLSpanElement;
      time.className = "glossa-agent-step-time";
      time.textContent =
        step.durationMs < 1000
          ? `${step.durationMs}ms`
          : `${(step.durationMs / 1000).toFixed(1)}s`;
      row.append(time);
    }

    frag.append(row);
  }
  host.replaceChildren(frag);
}

function appendBubble(
  host: Element,
  kind: "user" | "assistant" | "hint" | "error",
  text?: string,
) {
  return ztoolkit.UI.appendElement(
    {
      tag: "div",
      namespace: "html",
      classList: ["glossa-msg", `glossa-${kind}`],
      properties: text === undefined ? {} : { textContent: text },
    },
    host,
  ) as HTMLDivElement;
}

/** Keep up with streamed text unless the user scrolled up to read. */
function isNearEnd(el: HTMLElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 60;
}
