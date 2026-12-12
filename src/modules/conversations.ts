import { config } from "../../package.json";
import type { AgentApprovalBatch } from "../utils/agentApproval";
import type { AgentStepSummary } from "../utils/agentLoop";
import type {
  LiveContextDetail,
  TurnContextSnapshot,
} from "../utils/contextMetrics";
import {
  GLOBAL_CONVERSATION_KEY,
  recordRelatedItems,
  workspaceConversationFileName,
  type ScopeItemRef,
  type SessionContextMeta,
  type TurnContextAnchor,
} from "../utils/workspaceScope";
import { conversationsDir, io, paths } from "../utils/paths";
import {
  conversationFileName,
  parseSessionFile,
  removeExchange,
  serializeSessionFile,
  sessionTitle,
  type SessionRecord,
  type SessionFile,
  type Turn,
} from "../utils/history";

export type Pending = {
  display: string;
  text: string;
  reasoning: string;
  /** Set only while a collaborative draft or a review is streaming. */
  stage?: "translating" | "reviewing";
  /** Live tool-call steps while an Agent turn is executing. */
  steps?: AgentStepSummary[];
  /** Proposed write actions awaiting user approval during a paused Agent turn. */
  approval?: AgentApprovalBatch;
  /** Live context occupancy & per-round breakdown for the active turn. */
  contextSnapshot?: TurnContextSnapshot;
  /** Ephemeral expanded detail (system prompt, tool schema weights, snippets). */
  contextDetail?: LiveContextDetail;
  /** Turn context anchor for the live pending user bubble. */
  turnContext?: TurnContextAnchor;
};
export type Session = SessionRecord & {
  pending?: Pending;
  failed?: { display: string; error: string };
  /** Ephemeral in-memory detail for the most recent committed turn (never persisted). */
  lastContextDetail?: LiveContextDetail;
};
export type Conversation = {
  key: string;
  label: string;
  sessions: Session[];
  activeId: string;
  loaded: boolean;
  storageError?: boolean;
};
export type StoreEvent = {
  key: string;
  kind: "loaded" | "changed" | "pending" | "delta" | "busy" | "session";
  sessionId?: string;
};

function blankSession(): Session {
  const now = new Date().toISOString();
  return {
    id: Zotero.Utilities.randomString(16),
    title: "",
    createdAt: now,
    updatedAt: now,
    turns: [],
  };
}

/** One file per item; stream destinations are session IDs, never the current tab. */
export class ConversationStore {
  private convos = new Map<string, Conversation>();
  private loads = new Map<string, Promise<Conversation>>();
  private writes = new Map<string, Promise<void>>();
  private pendingSaves = new Set<string>();
  private saveLoops = new Set<string>();
  private listeners = new Set<(event: StoreEvent) => void>();
  private notifierID?: string;
  busyKey?: string;
  busySessionId?: string;

  init() {
    this.notifierID = Zotero.Notifier.registerObserver(
      {
        notify: (event: string, type: string, ids: unknown, extra: any) => {
          if (type !== "item" || event !== "delete") return;
          for (const id of ids as number[]) {
            const data = extra?.[id];
            if (data?.libraryID && data?.key)
              this.forget(data.libraryID + "/" + data.key);
          }
        },
      },
      ["item"],
      config.addonRef + "-conversations",
    );
  }

  dispose() {
    if (this.notifierID) Zotero.Notifier.unregisterObserver(this.notifierID);
    this.listeners.clear();
  }

  subscribe(listener: (event: StoreEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(key: string, kind: StoreEvent["kind"], sessionId?: string) {
    for (const listener of this.listeners) {
      try {
        listener(sessionId ? { key, kind, sessionId } : { key, kind });
      } catch (error) {
        ztoolkit.log("[Glossa] conversation listener failed", error);
      }
    }
  }

  get(key: string, label = ""): Conversation {
    let convo = this.convos.get(key);
    if (!convo) {
      const first = blankSession();
      convo = {
        key,
        label,
        sessions: [first],
        activeId: first.id,
        loaded: key === "none",
      };
      this.convos.set(key, convo);
      this.evict();
    } else if (label) convo.label = label;
    return convo;
  }

  active(key: string): Session {
    const convo = this.get(key);
    return convo.sessions.find((session) => session.id === convo.activeId)!;
  }

  private session(key: string, id: string) {
    return this.convos.get(key)?.sessions.find((session) => session.id === id);
  }

  private evict() {
    if (this.convos.size <= 100) return;
    for (const [key, convo] of this.convos) {
      if (this.convos.size <= 100) break;
      if (
        key !== this.busyKey &&
        key !== "none" &&
        key !== GLOBAL_CONVERSATION_KEY &&
        convo.loaded &&
        !convo.storageError &&
        !this.writes.has(key) &&
        !convo.sessions.some((session) => session.pending)
      )
        this.convos.delete(key);
    }
  }

  ensureLoaded(key: string, label = ""): Promise<Conversation> {
    const convo = this.get(key, label);
    // Failed reads leave an untrusted placeholder. Only an explicit retry may
    // read again; normal view refreshes must not spin on a damaged file.
    if (convo.loaded || convo.storageError) return Promise.resolve(convo);
    let loading = this.loads.get(key);
    if (!loading) {
      const queued = this.writes.get(key) || Promise.resolve();
      loading = queued
        .then(() => this.read(key))
        .then((data) => {
          // An item can be deleted while its file is being read.
          if (this.convos.get(key) !== convo) return convo;
          if (data) {
            convo.sessions = data.sessions;
            convo.activeId = data.activeId;
          }
          convo.loaded = true;
          return convo;
        })
        .catch((error) => {
          // Never persist the blank placeholder over an unreadable file.
          convo.storageError = true;
          ztoolkit.log("[Glossa] cannot load sessions", key, error);
          return convo;
        })
        .finally(() => {
          if (this.loads.get(key) === loading) this.loads.delete(key);
          if (this.convos.get(key) === convo) this.emit(key, "loaded");
        });
      this.loads.set(key, loading);
    }
    return loading;
  }

  createSession(key: string) {
    const convo = this.get(key);
    if (!convo.loaded || convo.storageError) return;
    const current = this.active(key);
    const hasCustomContext = Boolean(
      current.context?.pinnedItems?.length ||
      current.context?.pinnedCollections?.length ||
      current.context?.pinnedLibraries?.length ||
      current.context?.pinnedCollection ||
      current.context?.pinnedLibrary,
    );
    if (
      !current.turns.length &&
      !current.pending &&
      !current.failed &&
      !current.title &&
      !hasCustomContext
    )
      return current;
    const session = blankSession();
    convo.sessions.push(session);
    convo.activeId = session.id;
    this.save(convo);
    this.emit(key, "session");
    return session;
  }

  selectSession(key: string, id: string) {
    const convo = this.get(key);
    if (!convo.loaded || !this.session(key, id) || convo.activeId === id)
      return;
    convo.activeId = id;
    this.save(convo);
    this.emit(key, "session");
  }

  renameSession(key: string, id: string, title: string) {
    const session = this.session(key, id);
    const name = title.replace(/\s+/g, " ").trim().slice(0, 120);
    if (!session || !name || this.get(key).storageError) return;
    session.title = name;
    this.save(this.get(key));
    this.emit(key, "changed");
  }

  /** Update pinned/related research context metadata for one session. */
  updateSessionContext(
    key: string,
    id: string,
    updater: (prev: SessionContextMeta) => SessionContextMeta,
  ) {
    const convo = this.get(key);
    const session = this.session(key, id);
    if (!convo.loaded || convo.storageError || !session) return;
    const next = updater(session.context || {});
    const hasData = Boolean(
      next.pinnedItems?.length ||
      next.pinnedCollections?.length ||
      next.pinnedLibraries?.length ||
      next.pinnedCollection ||
      next.pinnedLibrary ||
      next.relatedItems?.length,
    );
    session.context = hasData ? next : undefined;
    this.save(convo);
    this.emit(key, "changed");
  }

  /** Record user-initiated papers for local history filtering (never injected into prompts). */
  recordSessionRelatedItems(
    key: string,
    id: string,
    items: readonly ScopeItemRef[],
  ) {
    if (!items.length) return;
    this.updateSessionContext(key, id, (prev) => ({
      ...prev,
      relatedItems: recordRelatedItems(prev.relatedItems, items),
    }));
  }

  deleteSession(key: string, id: string) {
    const convo = this.get(key);
    if (
      !convo.loaded ||
      convo.storageError ||
      (this.busyKey === key && this.busySessionId === id)
    )
      return false;
    if (!this.session(key, id)) return false;
    convo.sessions = convo.sessions.filter((session) => session.id !== id);
    if (!convo.sessions.length) convo.sessions.push(blankSession());
    if (convo.activeId === id) {
      convo.activeId = [...convo.sessions].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      )[0].id;
    }
    this.save(convo);
    this.emit(key, "session");
    return true;
  }

  /**
   * Delete one committed Q&A exchange (an assistant turn and the user turn
   * that produced it). The board keeps its own copy; this only edits the
   * transcript. Running or read-only sessions are refused.
   */
  deleteExchange(key: string, sessionId: string, turnIndex: number) {
    const convo = this.get(key);
    if (
      !convo.loaded ||
      convo.storageError ||
      (this.busyKey === key && this.busySessionId === sessionId)
    )
      return false;
    const session = this.session(key, sessionId);
    const turn = session?.turns[turnIndex];
    if (!session || !turn || turn.role !== "assistant") return false;
    const previousTitle = sessionTitle(session.turns);
    const turns = removeExchange(session.turns, turnIndex);
    if (!turns) return false;
    if (turnIndex === session.turns.length - 1)
      session.lastContextDetail = undefined;
    session.turns = turns;
    session.updatedAt = new Date().toISOString();
    // Keep a renamed title; refresh an automatic one after its first question
    // was removed, and reset a session that has no turns left.
    if (!turns.length) session.title = "";
    else if (session.title === previousTitle)
      session.title = sessionTitle(turns);
    this.save(convo);
    this.emit(key, "changed");
    return true;
  }

  /**
   * Delete one committed translation, together with the user turn that
   * produced it. The board keeps its own copy; this only edits the transcript.
   * Running or read-only sessions are refused, like the other destructive
   * actions.
   */
  deleteTranslation(key: string, sessionId: string, turnIndex: number) {
    const session = this.session(key, sessionId);
    const turn = session?.turns[turnIndex];
    if (!turn?.translation) return false;
    return this.deleteExchange(key, sessionId, turnIndex);
  }

  setBusy(key: string | undefined, sessionId?: string) {
    const previous = this.busyKey;
    this.busyKey = key;
    this.busySessionId = sessionId;
    this.emit(key || previous || "none", "busy");
  }

  startPending(
    key: string,
    id: string,
    display: string,
    turnContext?: TurnContextAnchor,
  ) {
    const session = this.session(key, id);
    if (!session) return;
    session.failed = undefined;
    session.pending = {
      display,
      text: "",
      reasoning: "",
      ...(turnContext ? { turnContext } : {}),
    };
    this.emit(key, "changed");
  }

  updatePending(key: string, id: string, text: string, reasoning: string) {
    const pending = this.session(key, id)?.pending;
    if (!pending) return;
    pending.text = text;
    pending.reasoning = reasoning;
    this.emit(key, "delta", id);
  }

  /** Update live Agent tool-call steps for the active pending turn. */
  updatePendingSteps(key: string, id: string, steps: AgentStepSummary[]) {
    const pending = this.session(key, id)?.pending;
    if (!pending) return;
    pending.steps = steps;
    this.emit(key, "pending", id);
  }

  /** Update live context occupancy & per-round breakdown for the pending turn. */
  updatePendingContext(
    key: string,
    id: string,
    snapshot: TurnContextSnapshot,
    detail?: LiveContextDetail,
  ) {
    const pending = this.session(key, id)?.pending;
    if (!pending) return;
    pending.contextSnapshot = snapshot;
    if (detail) pending.contextDetail = detail;
    this.emit(key, "pending", id);
  }

  /** Set or clear the inline write approval batch on the active pending turn. */
  setPendingApproval(
    key: string,
    id: string,
    approval: AgentApprovalBatch | undefined,
  ) {
    const pending = this.session(key, id)?.pending;
    if (!pending) return;
    pending.approval = approval;
    this.emit(key, "pending", id);
  }

  /** Toggle selection of a single write item inside an active approval batch. */
  setPendingApprovalItemSelected(
    key: string,
    id: string,
    callId: string,
    selected: boolean,
  ) {
    const approval = this.session(key, id)?.pending?.approval;
    if (!approval) return;
    const item = approval.items.find((entry) => entry.callId === callId);
    if (!item || item.selected === selected) return;
    item.selected = selected;
    this.emit(key, "pending", id);
  }

  /** Clear intermediate pre-tool text before the next Agent step streams. */
  resetPendingText(key: string, id: string) {
    const pending = this.session(key, id)?.pending;
    if (!pending) return;
    pending.text = "";
    this.emit(key, "delta", id);
  }

  /** Phase label for the current pending turn. Emits `pending`, not `delta`.
   * A real phase change clears the previous phase's streamed text so it is
   * never shown as output of the new phase. */
  setPendingStage(
    key: string,
    id: string,
    stage: NonNullable<Pending["stage"]>,
  ) {
    const pending = this.session(key, id)?.pending;
    if (!pending) return;
    if (pending.stage !== stage) {
      pending.text = "";
      pending.reasoning = "";
    }
    pending.stage = stage;
    this.emit(key, "pending", id);
  }

  commitPending(key: string, id: string, question: Turn, answer: Turn) {
    const session = this.session(key, id);
    if (!session) return;
    session.lastContextDetail = session.pending?.contextDetail;
    session.pending = undefined;
    session.turns.push(question, answer);
    if (!session.title) session.title = sessionTitle(session.turns);
    session.updatedAt = new Date().toISOString();
    this.save(this.get(key));
    this.emit(key, "changed");
  }

  failPending(key: string, id: string | undefined, error: string) {
    const session = id && this.session(key, id);
    if (!session) return;
    if (session.pending)
      session.failed = { display: session.pending.display, error };
    session.pending = undefined;
    this.emit(key, "changed");
  }

  private forget(key: string) {
    const path = this.filePath(key);
    const loading = this.loads.get(key);
    this.pendingSaves.delete(key);
    this.convos.delete(key);
    this.loads.delete(key);
    if (path)
      this.enqueue(key, async () => {
        // A v1 read may still be writing its backup. Remove it only afterward.
        await loading;
        await io().remove(path, { ignoreAbsent: true });
        await io().remove(path + ".v1.bak", { ignoreAbsent: true });
      });
  }

  /** Clear a transient storage error and retry persisting or reloading the bucket. */
  retryStorage(key: string) {
    const convo = this.convos.get(key);
    if (!convo || !convo.storageError) return;
    convo.storageError = false;
    if (!convo.loaded) return this.ensureLoaded(key, convo.label);
    this.save(convo);
    this.emit(key, "changed");
    return this.writes.get(key);
  }

  private filePath(key: string) {
    if (key.startsWith("ws:")) {
      const wsName = workspaceConversationFileName(key, (libraryID) => {
        const library = Zotero.Libraries.get(libraryID);
        if (!library) return undefined;
        if (library.libraryType === "user") return { type: "user" };
        if (library.libraryType === "group") {
          return {
            type: "group",
            groupID: Zotero.Groups.getGroupIDFromLibraryID(libraryID),
          };
        }
        return undefined;
      });
      return wsName ? paths().join(conversationsDir(), wsName) : undefined;
    }
    const [libraryIDText, itemKey] = key.split("/");
    const libraryID = Number(libraryIDText);
    if (!itemKey || !Number.isInteger(libraryID)) return;
    const library = Zotero.Libraries.get(libraryID);
    if (!library) return;
    let name: string | undefined;
    if (library.libraryType === "user")
      name = conversationFileName({ type: "user" }, itemKey);
    else if (library.libraryType === "group") {
      name = conversationFileName(
        {
          type: "group",
          groupID: Zotero.Groups.getGroupIDFromLibraryID(libraryID),
        },
        itemKey,
      );
    }
    return name ? paths().join(conversationsDir(), name) : undefined;
  }

  private async read(key: string): Promise<SessionFile | undefined> {
    const path = this.filePath(key);
    if (!path || !(await io().exists(path))) return;
    const raw = await io().readUTF8(path);
    const data = parseSessionFile(raw);
    if (!data) throw new Error("Unsupported or damaged session file");
    // Retain an untouched backup before the first write in the new format.
    if (data.migrated && !(await io().exists(path + ".v1.bak"))) {
      await io().writeUTF8(path + ".v1.bak", raw);
    }
    return data;
  }

  /**
   * Coalesce rapid mutations into a single in-flight write loop per bucket so
   * multiple updates never queue duplicate full-JSON copies in memory.
   */
  private save(convo: Conversation) {
    if (!convo.loaded || convo.storageError) return;
    const key = convo.key;
    if (!this.filePath(key)) return;
    this.pendingSaves.add(key);
    if (this.saveLoops.has(key)) return;
    this.saveLoops.add(key);
    this.enqueue(key, async () => {
      try {
        while (this.pendingSaves.has(key)) {
          this.pendingSaves.delete(key);
          const latest = this.convos.get(key);
          if (!latest || latest.storageError) break;
          const path = this.filePath(key);
          if (!path) break;
          const data = serializeSessionFile(latest.label, latest);
          await io().makeDirectory(conversationsDir(), {
            createAncestors: true,
            ignoreExisting: true,
          });
          await io().writeUTF8(path, data, { tmpPath: path + ".tmp" });
        }
      } finally {
        this.saveLoops.delete(key);
        // If another mutation arrived right as the loop exited, kick off one more pass.
        if (this.pendingSaves.has(key)) {
          const latest = this.convos.get(key);
          if (latest && !latest.storageError) this.save(latest);
        }
      }
    });
  }

  private enqueue(key: string, task: () => Promise<unknown>) {
    const previous = this.writes.get(key) || Promise.resolve();
    const next = previous
      .then(task)
      .then(() => undefined)
      .catch((error) => {
        const convo = this.convos.get(key);
        if (convo) convo.storageError = true;
        ztoolkit.log("[Glossa] session storage failed", error);
        this.emit(key, "changed");
      });
    this.writes.set(key, next);
    void next.finally(() => {
      if (this.writes.get(key) === next) this.writes.delete(key);
    });
  }
}

export const conversations = new ConversationStore();
