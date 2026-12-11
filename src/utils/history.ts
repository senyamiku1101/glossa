/**
 * Conversation history as plain data. Pure functions only; loaded on its
 * own by scripts/check-logic.mjs, so imports must be `import type`.
 */
import type { AgentStepSummary } from "./agentLoop";
import type {
  AgentRoundMetric,
  TokenUsage,
  ToolCallMetric,
  TurnContextSnapshot,
} from "./contextMetrics";
import type { ChatMessage } from "./protocol";
import type {
  PinnedCollectionRef,
  PinnedLibraryRef,
  ScopeItemRef,
  SessionContextMeta,
  TurnContextAnchor,
} from "./workspaceScope";

export type Turn = {
  role: "user" | "assistant";
  /**
   * What the model gets on later turns. For user turns this is the compact
   * prompt: retrieved excerpts and full text are only sent on the turn they
   * were fetched for.
   */
  content: string;
  /** What the transcript shows, if different from `content`. */
  display?: string;
  /** Reasoning shown under an answer; kept in memory, never saved or resent. */
  reasoning?: string;
  /** Local record of the user message sent with this turn, capped in size. */
  source?: { text: string; truncated: boolean };
  /**
   * Present on a translation answer. Not sent back to the model: history
   * replay uses `content` only. `draft` is the first pass when `content` is
   * a later review.
   */
  translation?: TranslationInfo;
  /**
   * Compact tool-call trace recorded for an Agent assistant turn. Saved for
   * local inspection only; never replayed as raw tool payloads to the model.
   */
  agentSteps?: AgentStepSummary[];
  /**
   * Compact per-turn context occupancy & per-round breakdown recorded for the
   * Context Inspector UI; never replayed to the model.
   */
  contextSnapshot?: TurnContextSnapshot;
  /**
   * Immutable scope/paper anchor captured when a user turn was asked. Replayed
   * as a compact 1-line header on later turns so switching papers never makes
   * the model doubt earlier answers.
   */
  turnContext?: TurnContextAnchor;
};

export type TranslationMode = "quick" | "collaborative" | "review";
export type TranslationStatus =
  "draft" | "reviewed" | "review-failed" | "stopped" | "incomplete";

export type TranslationInfo = {
  mode: TranslationMode;
  /** Original text. A truncated copy is never a valid review source. */
  source: string;
  sourceTruncated?: boolean;
  status: TranslationStatus;
  draft?: string;
  /** Model id only. Keys and request URLs are never stored here. */
  translator?: string;
  reviewer?: string;
  /** Short text already localized for display. Not part of the answer. */
  warning?: string;
};

/** Stored source and draft cap. Longer sources are kept only as a prefix. */
export const TRANSLATION_TEXT_LIMIT = 100_000;

const TRANSLATION_MODES = new Set<TranslationMode>([
  "quick",
  "collaborative",
  "review",
]);
const TRANSLATION_STATUSES = new Set<TranslationStatus>([
  "draft",
  "reviewed",
  "review-failed",
  "stopped",
  "incomplete",
]);

function clip(value: string, max: number) {
  return value.length > max ? value.slice(0, max) : value;
}

/** `null` means the field was present but not a string. */
function optionalText(value: unknown, max: number): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return null;
  const text = clip(value, max);
  return text ? text : undefined;
}

function storedTranslation(info: TranslationInfo): TranslationInfo {
  const sourceTruncated =
    Boolean(info.sourceTruncated) ||
    info.source.length > TRANSLATION_TEXT_LIMIT;
  const draft = info.draft
    ? clip(info.draft, TRANSLATION_TEXT_LIMIT)
    : undefined;
  const translator = info.translator ? clip(info.translator, 200) : undefined;
  const reviewer = info.reviewer ? clip(info.reviewer, 200) : undefined;
  const warning = info.warning ? clip(info.warning, 500) : undefined;
  return {
    mode: info.mode,
    source: clip(info.source, TRANSLATION_TEXT_LIMIT),
    status: info.status,
    ...(sourceTruncated ? { sourceTruncated: true } : {}),
    ...(draft ? { draft } : {}),
    ...(translator ? { translator } : {}),
    ...(reviewer ? { reviewer } : {}),
    ...(warning ? { warning } : {}),
  };
}

function readTranslation(value: unknown): TranslationInfo | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  if (!TRANSLATION_MODES.has(raw.mode as TranslationMode)) return undefined;
  if (typeof raw.source !== "string") return undefined;
  if (!TRANSLATION_STATUSES.has(raw.status as TranslationStatus)) {
    return undefined;
  }
  if (
    raw.sourceTruncated !== undefined &&
    typeof raw.sourceTruncated !== "boolean"
  ) {
    return undefined;
  }
  const draft = optionalText(raw.draft, TRANSLATION_TEXT_LIMIT);
  const translator = optionalText(raw.translator, 200);
  const reviewer = optionalText(raw.reviewer, 200);
  const warning = optionalText(raw.warning, 500);
  if (
    draft === null ||
    translator === null ||
    reviewer === null ||
    warning === null
  ) {
    return undefined;
  }
  const sourceTruncated =
    raw.sourceTruncated === true || raw.source.length > TRANSLATION_TEXT_LIMIT;
  return {
    mode: raw.mode as TranslationMode,
    source: clip(raw.source, TRANSLATION_TEXT_LIMIT),
    status: raw.status as TranslationStatus,
    ...(sourceTruncated ? { sourceTruncated: true } : {}),
    ...(draft ? { draft } : {}),
    ...(translator ? { translator } : {}),
    ...(reviewer ? { reviewer } : {}),
    ...(warning ? { warning } : {}),
  };
}

export const HISTORY_VERSION = 1;

/**
 * Format a compact 1-line immutable turn-context header for historical user
 * messages during multi-turn replay (~20–35 tokens, zero prompt bloat).
 */
export function formatTurnContextReplayHeader(
  anchor: TurnContextAnchor,
  exchangeNumber?: number,
): string {
  const prefix =
    exchangeNumber !== undefined
      ? `Turn ${exchangeNumber} context`
      : "Turn context";
  const parts: string[] = [];
  if (anchor.activeItem) {
    const a = anchor.activeItem;
    const meta = [
      `${a.libraryID}/${a.itemKey}`,
      a.authors ? clip(a.authors, 48) : undefined,
      a.year !== undefined ? String(a.year) : undefined,
      a.page !== undefined ? `p.${a.page}` : undefined,
    ]
      .filter(Boolean)
      .join(", ");
    parts.push(`Active paper: "${clip(a.title, 90)}" (${meta})`);
  }
  if (anchor.items?.length) {
    const others = anchor.activeItem
      ? anchor.items.filter(
          (it) =>
            !(
              it.libraryID === anchor.activeItem!.libraryID &&
              it.itemKey === anchor.activeItem!.itemKey
            ),
        )
      : anchor.items;
    if (others.length) {
      const list = others
        .slice(0, 5)
        .map((it) => `"${clip(it.title, 48)}" (${it.libraryID}/${it.itemKey})`)
        .join("; ");
      parts.push(
        `Papers (${others.length}): ${list}${others.length > 5 ? "…" : ""}`,
      );
    }
  }
  if (anchor.collections?.length) {
    const list = anchor.collections
      .slice(0, 4)
      .map((c) => `"${clip(c.name, 40)}" (${c.libraryID}/${c.collectionKey})`)
      .join("; ");
    parts.push(
      `Collections: ${list}${anchor.collections.length > 4 ? "…" : ""}`,
    );
  }
  if (anchor.libraries?.length) {
    const list = anchor.libraries
      .slice(0, 4)
      .map((l) => `"${clip(l.name, 40)}" (lib=${l.libraryID})`)
      .join("; ");
    parts.push(`Libraries: ${list}`);
  }
  return parts.length ? `[${prefix} · ${parts.join(" | ")}]` : "";
}

/**
 * Messages for one request: the stored turns plus the full prompt of the
 * new question, cut to the last `limit` messages (null = no limit).
 */
export function buildHistory(
  turns: Turn[],
  prompt: string,
  limit: number | null,
): ChatMessage[] {
  let exchangeNumber = 0;
  const all: ChatMessage[] = [
    ...turns.map((turn) => {
      if (turn.role === "user") {
        exchangeNumber++;
        if (turn.turnContext) {
          const header = formatTurnContextReplayHeader(
            turn.turnContext,
            exchangeNumber,
          );
          if (header) {
            return { role: turn.role, content: `${header}\n${turn.content}` };
          }
        }
      }
      return { role: turn.role, content: turn.content };
    }),
    { role: "user", content: prompt },
  ];
  const recent = limit === null ? all : all.slice(-Math.max(1, limit));
  // Some hosts (and Anthropic) reject a history that opens with a reply.
  while (recent.length > 1 && recent[0].role === "assistant") recent.shift();
  return recent;
}

/**
 * Remove one assistant turn together with the user turn that produced it.
 * Returns a new array, or undefined when the index is not an assistant turn.
 * Used by the store to delete a translation result and its question.
 */
export function removeExchange(
  turns: Turn[],
  turnIndex: number,
): Turn[] | undefined {
  if (!Number.isInteger(turnIndex)) return undefined;
  const turn = turns[turnIndex];
  if (!turn || turn.role !== "assistant") return undefined;
  const start =
    turnIndex > 0 && turns[turnIndex - 1].role === "user"
      ? turnIndex - 1
      : turnIndex;
  return [...turns.slice(0, start), ...turns.slice(turnIndex + 1)];
}

/**
 * File name for an item's conversation. Library IDs are local to one
 * installation and change when a group is re-added, so name files by
 * library type and group ID instead.
 */
export function conversationFileName(
  library: { type: "user" } | { type: "group"; groupID: number },
  itemKey: string,
) {
  const safeKey = itemKey.replace(/[^A-Za-z0-9]/g, "");
  if (!safeKey) return undefined;
  return library.type === "user"
    ? `u_${safeKey}.json`
    : `g${library.groupID}_${safeKey}.json`;
}

const AGENT_STEP_STATUSES = new Set<AgentStepSummary["status"]>([
  "running",
  "done",
  "error",
]);
const AGENT_STEP_APPROVALS = new Set<NonNullable<AgentStepSummary["approval"]>>(
  ["approved", "rejected"],
);

function storedAgentSteps(
  steps: AgentStepSummary[],
): AgentStepSummary[] | undefined {
  const cleaned = steps.slice(0, 24).map((step) => ({
    id: clip(String(step.id || ""), 64),
    tool: clip(String(step.tool || ""), 64),
    argsSummary: clip(String(step.argsSummary || ""), 160),
    status: AGENT_STEP_STATUSES.has(step.status) ? step.status : "done",
    ...(typeof step.durationMs === "number" && Number.isFinite(step.durationMs)
      ? { durationMs: Math.max(0, Math.round(step.durationMs)) }
      : {}),
    ...(step.resultSummary
      ? { resultSummary: clip(String(step.resultSummary), 160) }
      : {}),
    ...(step.error ? { error: clip(String(step.error), 160) } : {}),
    ...(step.write ? { write: true } : {}),
    ...(step.approval && AGENT_STEP_APPROVALS.has(step.approval)
      ? { approval: step.approval }
      : {}),
  }));
  return cleaned.length ? cleaned : undefined;
}

function readAgentSteps(value: unknown): AgentStepSummary[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: AgentStepSummary[] = [];
  for (const entry of value.slice(0, 24)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.tool !== "string" || !raw.tool) continue;
    const status = AGENT_STEP_STATUSES.has(
      raw.status as AgentStepSummary["status"],
    )
      ? (raw.status as AgentStepSummary["status"])
      : "done";
    const approval =
      typeof raw.approval === "string" &&
      AGENT_STEP_APPROVALS.has(
        raw.approval as NonNullable<AgentStepSummary["approval"]>,
      )
        ? (raw.approval as NonNullable<AgentStepSummary["approval"]>)
        : undefined;
    out.push({
      id: typeof raw.id === "string" ? clip(raw.id, 64) : `step-${out.length}`,
      tool: clip(raw.tool, 64),
      argsSummary:
        typeof raw.argsSummary === "string" ? clip(raw.argsSummary, 160) : "",
      status,
      ...(typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
        ? { durationMs: Math.max(0, Math.round(raw.durationMs)) }
        : {}),
      ...(typeof raw.resultSummary === "string" && raw.resultSummary
        ? { resultSummary: clip(raw.resultSummary, 160) }
        : {}),
      ...(typeof raw.error === "string" && raw.error
        ? { error: clip(raw.error, 160) }
        : {}),
      ...(raw.write === true ? { write: true } : {}),
      ...(approval ? { approval } : {}),
    });
  }
  return out.length ? out : undefined;
}

const SNAPSHOT_MODES = new Set<TurnContextSnapshot["mode"]>([
  "agent",
  "chat",
  "translation",
]);

function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : 0;
}

function cleanUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const inputTokens = nonNegInt(raw.inputTokens);
  const outputTokens = nonNegInt(raw.outputTokens);
  if (inputTokens === 0 && outputTokens === 0) return undefined;
  const cachedTokens = nonNegInt(raw.cachedTokens);
  const reasoningTokens = nonNegInt(raw.reasoningTokens);
  return {
    inputTokens,
    outputTokens,
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  };
}

function cleanToolMetric(value: unknown): ToolCallMetric | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.tool !== "string" || !raw.tool) return undefined;
  const approval =
    typeof raw.approval === "string" &&
    AGENT_STEP_APPROVALS.has(
      raw.approval as NonNullable<AgentStepSummary["approval"]>,
    )
      ? (raw.approval as NonNullable<AgentStepSummary["approval"]>)
      : undefined;
  return {
    id: typeof raw.id === "string" ? clip(raw.id, 64) : "",
    tool: clip(raw.tool, 64),
    argsTokens: nonNegInt(raw.argsTokens),
    argsChars: nonNegInt(raw.argsChars),
    resultTokens: nonNegInt(raw.resultTokens),
    resultChars: nonNegInt(raw.resultChars),
    ...(nonNegInt(raw.imageCount) > 0
      ? { imageCount: nonNegInt(raw.imageCount) }
      : {}),
    ...(raw.truncated === true ? { truncated: true } : {}),
    ...(raw.isError === true ? { isError: true } : {}),
    ...(raw.write === true ? { write: true } : {}),
    ...(approval ? { approval } : {}),
  };
}

function cleanRounds(value: unknown): AgentRoundMetric[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: AgentRoundMetric[] = [];
  for (const entry of value.slice(0, 24)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    const toolCalls: ToolCallMetric[] = [];
    if (Array.isArray(raw.toolCalls)) {
      for (const tc of raw.toolCalls.slice(0, 24)) {
        const cleaned = cleanToolMetric(tc);
        if (cleaned) toolCalls.push(cleaned);
      }
    }
    const usage = cleanUsage(raw.usage);
    out.push({
      round: Math.max(1, nonNegInt(raw.round) || out.length + 1),
      estimatedInputTokens: nonNegInt(raw.estimatedInputTokens),
      ...(usage ? { usage } : {}),
      assistantTextTokens: nonNegInt(raw.assistantTextTokens),
      reasoningTokens: nonNegInt(raw.reasoningTokens),
      toolCalls,
    });
  }
  return out.length ? out : undefined;
}

function cleanContextSnapshot(value: unknown): TurnContextSnapshot | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const mode = SNAPSHOT_MODES.has(raw.mode as TurnContextSnapshot["mode"])
    ? (raw.mode as TurnContextSnapshot["mode"])
    : "chat";
  const lastUsage = cleanUsage(raw.lastUsage);
  const totalUsage = cleanUsage(raw.totalUsage);
  const rounds = cleanRounds(raw.rounds);
  return {
    mode,
    ...(typeof raw.model === "string" && raw.model
      ? { model: clip(raw.model, 120) }
      : {}),
    ...(typeof raw.protocol === "string" && raw.protocol
      ? { protocol: clip(raw.protocol, 40) }
      : {}),
    systemTokens: nonNegInt(raw.systemTokens),
    toolsTokens: nonNegInt(raw.toolsTokens),
    toolCount: nonNegInt(raw.toolCount),
    historyTokens: nonNegInt(raw.historyTokens),
    historyTurnsIncluded: nonNegInt(raw.historyTurnsIncluded),
    historyTurnsTotal: nonNegInt(raw.historyTurnsTotal),
    userTokens: nonNegInt(raw.userTokens),
    userImages: nonNegInt(raw.userImages),
    toolLoopTokens: nonNegInt(raw.toolLoopTokens),
    assistantTokens: nonNegInt(raw.assistantTokens),
    reasoningTokens: nonNegInt(raw.reasoningTokens),
    peakInputTokens: nonNegInt(raw.peakInputTokens),
    ...(lastUsage ? { lastUsage } : {}),
    ...(totalUsage ? { totalUsage } : {}),
    ...(rounds ? { rounds } : {}),
  };
}

function serializeTurns(turns: Turn[]) {
  return turns.map(
    ({
      role,
      content,
      display,
      source,
      translation,
      agentSteps,
      contextSnapshot,
      turnContext,
    }) => {
      const storedSteps = agentSteps?.length
        ? storedAgentSteps(agentSteps)
        : undefined;
      const storedContext = contextSnapshot
        ? cleanContextSnapshot(contextSnapshot)
        : undefined;
      const storedTurnCtx = turnContext
        ? sanitizeTurnContext(turnContext)
        : undefined;
      return {
        role,
        content,
        ...(display === undefined ? {} : { display }),
        ...(source === undefined ? {} : { source }),
        ...(translation ? { translation: storedTranslation(translation) } : {}),
        ...(storedSteps ? { agentSteps: storedSteps } : {}),
        ...(storedContext ? { contextSnapshot: storedContext } : {}),
        ...(storedTurnCtx ? { turnContext: storedTurnCtx } : {}),
      };
    },
  );
}

function parseTurns(rawTurns: unknown[]): Turn[] {
  return rawTurns.flatMap((turn: any): Turn[] => {
    if (turn?.role !== "user" && turn?.role !== "assistant") return [];
    if (typeof turn.content !== "string") return [];
    const source =
      turn.source &&
      typeof turn.source.text === "string" &&
      typeof turn.source.truncated === "boolean"
        ? { text: turn.source.text, truncated: turn.source.truncated }
        : undefined;
    // Invalid metadata is dropped. The text stays, and review stays refused
    // because there is no trustworthy source. A bad field does not reject
    // the rest of the file.
    const translation = readTranslation(turn.translation);
    const agentSteps = readAgentSteps(turn.agentSteps);
    const contextSnapshot = cleanContextSnapshot(turn.contextSnapshot);
    const turnContext = sanitizeTurnContext(turn.turnContext);
    return [
      {
        role: turn.role,
        content: turn.content,
        ...(typeof turn.display === "string" ? { display: turn.display } : {}),
        ...(source ? { source } : {}),
        ...(translation ? { translation } : {}),
        ...(agentSteps ? { agentSteps } : {}),
        ...(contextSnapshot ? { contextSnapshot } : {}),
        ...(turnContext ? { turnContext } : {}),
      },
    ];
  });
}

export function serializeConversation(label: string, turns: Turn[]) {
  return JSON.stringify(
    {
      version: HISTORY_VERSION,
      label,
      updatedAt: new Date().toISOString(),
      turns: serializeTurns(turns),
    },
    null,
    1,
  );
}

/** Stored turns, or undefined if the file is not a conversation. */
export function parseConversation(raw: string): Turn[] | undefined {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.turns)) {
    return undefined;
  }
  return parseTurns(data.turns);
}

/** Version 2 keeps multiple named sessions in the item's existing JSON file. */
export type SessionRecord = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  turns: Turn[];
  /** Optional pinned/related research context for unified global sessions. */
  context?: SessionContextMeta;
};
export type SessionFile = {
  activeId: string;
  sessions: SessionRecord[];
  migrated?: boolean;
};

function sanitizeItemRefs(value: unknown): ScopeItemRef[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const out: ScopeItemRef[] = [];
  const seen = new Set<string>();
  for (const entry of value.slice(0, 30)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    const itemKey =
      typeof raw.itemKey === "string"
        ? raw.itemKey.replace(/[^A-Za-z0-9]/g, "")
        : "";
    const libraryID = Number(raw.libraryID);
    if (!itemKey || !Number.isInteger(libraryID) || libraryID <= 0) continue;
    const dedupe = `${libraryID}/${itemKey}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const title =
      typeof raw.title === "string" && raw.title.trim()
        ? clip(raw.title.trim(), 240)
        : itemKey;
    const authors =
      typeof raw.authors === "string" && raw.authors.trim()
        ? clip(raw.authors.trim(), 120)
        : undefined;
    const year =
      typeof raw.year === "number" && Number.isInteger(raw.year)
        ? raw.year
        : undefined;
    out.push({
      itemKey,
      libraryID,
      title,
      ...(authors ? { authors } : {}),
      ...(year !== undefined ? { year } : {}),
    });
  }
  return out.length ? out : undefined;
}

function sanitizePinnedCollection(
  value: unknown,
): PinnedCollectionRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const collectionKey =
    typeof raw.collectionKey === "string"
      ? raw.collectionKey.replace(/[^A-Za-z0-9]/g, "")
      : "";
  const libraryID = Number(raw.libraryID);
  if (!collectionKey || !Number.isInteger(libraryID) || libraryID <= 0)
    return undefined;
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? clip(raw.name.trim(), 160)
      : collectionKey;
  const itemCount =
    typeof raw.itemCount === "number" &&
    Number.isInteger(raw.itemCount) &&
    raw.itemCount >= 0
      ? raw.itemCount
      : undefined;
  return {
    libraryID,
    collectionKey,
    name,
    ...(itemCount !== undefined ? { itemCount } : {}),
  };
}

function sanitizePinnedCollections(
  arr: unknown,
  legacySingle?: unknown,
): PinnedCollectionRef[] | undefined {
  const out: PinnedCollectionRef[] = [];
  const seen = new Set<string>();
  const add = (entry: unknown) => {
    const clean = sanitizePinnedCollection(entry);
    if (!clean) return;
    const id = `${clean.libraryID}/${clean.collectionKey}`;
    if (seen.has(id) || out.length >= 16) return;
    seen.add(id);
    out.push(clean);
  };
  if (Array.isArray(arr)) {
    for (const entry of arr) add(entry);
  }
  if (legacySingle !== undefined) add(legacySingle);
  return out.length ? out : undefined;
}

function sanitizePinnedLibrary(value: unknown): PinnedLibraryRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const libraryID = Number(raw.libraryID);
  if (!Number.isInteger(libraryID) || libraryID <= 0) return undefined;
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? clip(raw.name.trim(), 160)
      : "Library";
  return { libraryID, name };
}

function sanitizePinnedLibraries(
  arr: unknown,
  legacySingle?: unknown,
): PinnedLibraryRef[] | undefined {
  const out: PinnedLibraryRef[] = [];
  const seen = new Set<number>();
  const add = (entry: unknown) => {
    const clean = sanitizePinnedLibrary(entry);
    if (!clean) return;
    if (seen.has(clean.libraryID) || out.length >= 12) return;
    seen.add(clean.libraryID);
    out.push(clean);
  };
  if (Array.isArray(arr)) {
    for (const entry of arr) add(entry);
  }
  if (legacySingle !== undefined) add(legacySingle);
  return out.length ? out : undefined;
}

const TURN_CONTEXT_SCOPE_KINDS = new Set<TurnContextAnchor["scopeKind"]>([
  "item",
  "selection",
  "collection",
  "collections",
  "library",
  "libraries",
  "none",
]);

function sanitizeTurnContext(value: unknown): TurnContextAnchor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const scopeKind = TURN_CONTEXT_SCOPE_KINDS.has(
    raw.scopeKind as TurnContextAnchor["scopeKind"],
  )
    ? (raw.scopeKind as TurnContextAnchor["scopeKind"])
    : "none";
  let activeItem: (ScopeItemRef & { page?: number }) | undefined;
  if (
    raw.activeItem &&
    typeof raw.activeItem === "object" &&
    !Array.isArray(raw.activeItem)
  ) {
    const cleaned = sanitizeItemRefs([raw.activeItem])?.[0];
    if (cleaned) {
      const pageRaw = Number((raw.activeItem as Record<string, unknown>).page);
      const page =
        Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : undefined;
      activeItem = { ...cleaned, ...(page !== undefined ? { page } : {}) };
    }
  }
  const items = sanitizeItemRefs(raw.items)?.slice(0, 12);
  const collections = sanitizePinnedCollections(raw.collections)?.slice(0, 8);
  const libraries = sanitizePinnedLibraries(raw.libraries)?.slice(0, 6);
  if (!activeItem && !items && !collections && !libraries) return undefined;
  return {
    scopeKind,
    ...(activeItem ? { activeItem } : {}),
    ...(items ? { items } : {}),
    ...(collections ? { collections } : {}),
    ...(libraries ? { libraries } : {}),
  };
}

function sanitizeSessionContext(
  value: unknown,
): SessionContextMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const pinnedItems = sanitizeItemRefs(raw.pinnedItems);
  const pinnedCollections = sanitizePinnedCollections(
    raw.pinnedCollections,
    raw.pinnedCollection,
  );
  const pinnedLibraries = sanitizePinnedLibraries(
    raw.pinnedLibraries,
    raw.pinnedLibrary,
  );
  const relatedItems = sanitizeItemRefs(raw.relatedItems);
  if (!pinnedItems && !pinnedCollections && !pinnedLibraries && !relatedItems) {
    return undefined;
  }
  return {
    ...(pinnedItems ? { pinnedItems } : {}),
    ...(pinnedCollections ? { pinnedCollections } : {}),
    ...(pinnedLibraries ? { pinnedLibraries } : {}),
    ...(relatedItems ? { relatedItems } : {}),
  };
}

export function sessionTitle(turns: Turn[]) {
  const first = turns.find((turn) => turn.role === "user");
  return (first?.display ?? first?.content ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
}

export function parseSessionFile(raw: string): SessionFile | undefined {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object") return undefined;
  const date = (value: unknown) =>
    typeof value === "string" && Number.isFinite(Date.parse(value))
      ? new Date(value).toISOString()
      : new Date(0).toISOString();
  if (
    data.version === 1 ||
    (data.version === undefined && Array.isArray(data.turns))
  ) {
    if (!Array.isArray(data.turns)) return undefined;
    const turns = parseTurns(data.turns);
    if (turns.length !== data.turns.length) return undefined;
    return {
      activeId: "legacy",
      sessions: [
        {
          id: "legacy",
          title: sessionTitle(turns),
          createdAt: date(data.updatedAt),
          updatedAt: date(data.updatedAt),
          turns,
        },
      ],
      migrated: true,
    };
  }
  if (
    data.version !== 2 ||
    !Array.isArray(data.sessions) ||
    !data.sessions.length
  )
    return undefined;
  const ids = new Set<string>();
  const sessions: SessionRecord[] = [];
  for (const entry of data.sessions) {
    if (
      !entry ||
      typeof entry.id !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(entry.id) ||
      ids.has(entry.id) ||
      typeof entry.title !== "string" ||
      !Array.isArray(entry.turns)
    )
      return undefined;
    const turns = parseTurns(entry.turns);
    if (turns.length !== entry.turns.length) return undefined;
    ids.add(entry.id);
    const context = sanitizeSessionContext(entry.context);
    sessions.push({
      id: entry.id,
      title: entry.title.slice(0, 120),
      createdAt: date(entry.createdAt),
      updatedAt: date(entry.updatedAt),
      turns,
      ...(context ? { context } : {}),
    });
  }
  return {
    activeId: ids.has(data.activeId) ? data.activeId : sessions[0].id,
    sessions,
  };
}

export function serializeSessionFile(label: string, data: SessionFile) {
  return JSON.stringify(
    {
      version: 2,
      label,
      activeId: data.activeId,
      sessions: data.sessions.map((session) => {
        const context = sanitizeSessionContext(session.context);
        return {
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          // Share the existing rule: reasoning and runtime state never reach disk.
          turns: serializeTurns(session.turns),
          ...(context ? { context } : {}),
        };
      }),
    },
    null,
    1,
  );
}
