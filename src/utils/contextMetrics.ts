/**
 * Pure context occupancy estimation, token usage aggregation, and per-turn
 * breakdown models for Glossa's Context Inspector UI.
 *
 * Zero Zotero runtime globals and `import type` only so Node check scripts
 * can load and verify this file directly.
 */
import type { ContextItem } from "./contextTray";
import type { Turn } from "./history";
import type { ChatMessage, ToolDeclaration } from "./protocol";
import type { TurnContextAnchor } from "./workspaceScope";

/** Estimated token cost of one attached multimodal image block. */
export const IMAGE_TOKENS_ESTIMATE = 1000;

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
};

export type ToolCallMetric = {
  id: string;
  tool: string;
  argsTokens: number;
  argsChars: number;
  /** Short ephemeral preview shown in live Inspector; omitted when persisted. */
  argsPreview?: string;
  resultTokens: number;
  resultChars: number;
  /** Short ephemeral preview shown in live Inspector; omitted when persisted. */
  resultPreview?: string;
  imageCount?: number;
  truncated?: boolean;
  isError?: boolean;
  write?: boolean;
  approval?: "pending" | "approved" | "rejected";
};

export type AgentRoundMetric = {
  round: number;
  estimatedInputTokens: number;
  usage?: TokenUsage;
  assistantTextTokens: number;
  reasoningTokens: number;
  toolCalls: ToolCallMetric[];
};

/**
 * Compact per-turn context telemetry persisted safely on committed assistant
 * Turns (no raw payloads; tiny JSON footprint).
 */
export type TurnContextSnapshot = {
  mode: "agent" | "chat" | "translation";
  model?: string;
  protocol?: string;
  systemTokens: number;
  toolsTokens: number;
  toolCount: number;
  historyTokens: number;
  historyTurnsIncluded: number;
  historyTurnsTotal: number;
  userTokens: number;
  userImages: number;
  toolLoopTokens: number;
  assistantTokens: number;
  reasoningTokens: number;
  peakInputTokens: number;
  lastUsage?: TokenUsage;
  totalUsage?: TokenUsage;
  rounds?: AgentRoundMetric[];
};

/**
 * Rich ephemeral detail kept in memory for the current/latest turn so the user
 * can expand the actual system prompt, per-tool schema token weights, and
 * tool argument/output snippets without bloating saved session files.
 */
export type LiveContextDetail = {
  systemPromptPreview: string;
  toolBreakdown: Array<{ name: string; tokens: number }>;
  rounds: AgentRoundMetric[];
};

export type ContextSegmentKind =
  "system" | "tools" | "history" | "toolLoop" | "draft";

export type ContextSegment = {
  kind: ContextSegmentKind;
  tokens: number;
  percent: number;
  detail?: string;
};

export type TurnBreakdownRow = {
  exchangeIndex: number;
  isLive: boolean;
  inWindow: boolean;
  mode: "agent" | "chat" | "translation";
  model?: string;
  protocol?: string;
  userTokens: number;
  userChars: number;
  userPreview: string;
  userFullPrompt?: string;
  userImages: number;
  assistantTokens: number;
  assistantChars: number;
  assistantPreview: string;
  reasoningTokens: number;
  systemTokens: number;
  toolsTokens: number;
  toolCount: number;
  toolLoopTokens: number;
  peakInputTokens: number;
  replayedTokens: number;
  lastUsage?: TokenUsage;
  totalUsage?: TokenUsage;
  rounds: AgentRoundMetric[];
  /** Immutable paper/scope anchor for this turn, if recorded. */
  turnContext?: TurnContextAnchor;
};

export type SessionContextOverview = {
  isLive: boolean;
  mode: "agent" | "chat";
  model: string;
  protocol: string;
  /** Primary number displayed in the composer meter pill. */
  displayTokens: number;
  /** True when `displayTokens` comes directly from provider API `usage`. */
  displayIsExact: boolean;
  /** Projected input tokens for the next turn (system + tools + active history + draft). */
  nextTurnTokens: number;
  /** Peak input tokens of the active or most recent turn (including in-turn tool loop). */
  peakTurnTokens: number;
  historyLimit: number | null;
  includedExchanges: number;
  trimmedExchanges: number;
  totalExchanges: number;
  lastUsage?: TokenUsage;
  totalUsage?: TokenUsage;
  segments: ContextSegment[];
  systemTokens: number;
  toolsTokens: number;
  toolCount: number;
  historyTokens: number;
  toolLoopTokens: number;
  draftTokens: number;
  draftExcerpts: number;
  draftImages: number;
  systemPromptPreview?: string;
  toolBreakdown: Array<{ name: string; tokens: number }>;
  turns: TurnBreakdownRow[];
};

/**
 * Multilingual token estimator balancing CJK (~1.4 chars/token) and
 * ASCII/Latin/JSON (~4 chars/token). Fast, deterministic, zero dependencies.
 */
export function estimateTokens(text: string | undefined | null): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 0.72 + other / 4);
}

/** Estimate tokens for an array of protocol messages (including tool calls, thinking & images). */
export function estimateMessagesTokens(
  messages: readonly ChatMessage[],
): number {
  let total = 0;
  for (const m of messages) {
    total += 4; // per-message role/framing overhead
    total += estimateTokens(m.content);
    if (m.reasoning) {
      total += estimateTokens(m.reasoning);
    }
    if (m.thinkingBlocks?.length) {
      for (const tb of m.thinkingBlocks) {
        total += 4 + estimateTokens(tb.thinking);
      }
    }
    if (m.images?.length) {
      total += m.images.length * IMAGE_TOKENS_ESTIMATE;
    }
    if (m.toolCalls?.length) {
      for (const tc of m.toolCalls) {
        total += 8 + estimateTokens(tc.name) + estimateTokens(tc.arguments);
      }
    }
  }
  return total;
}

/** Estimate token cost of every tool declaration and return sorted breakdown. */
export function estimateToolsTokens(declarations: readonly ToolDeclaration[]): {
  total: number;
  breakdown: Array<{ name: string; tokens: number }>;
} {
  const breakdown: Array<{ name: string; tokens: number }> = [];
  let total = 0;
  for (const decl of declarations) {
    const tokens =
      10 +
      estimateTokens(decl.name) +
      estimateTokens(decl.description) +
      estimateTokens(JSON.stringify(decl.parameters || {}));
    total += tokens;
    breakdown.push({ name: decl.name, tokens });
  }
  breakdown.sort((a, b) => b.tokens - a.tokens);
  return { total, breakdown };
}

/** Aggregate provider-reported token usage across multiple Agent LLM rounds. */
export function sumTokenUsage(
  usages: readonly (TokenUsage | undefined)[],
): TokenUsage | undefined {
  let found = false;
  let hasCached = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let reasoningTokens = 0;
  for (const u of usages) {
    if (!u) continue;
    found = true;
    inputTokens += Math.max(0, Math.round(u.inputTokens || 0));
    outputTokens += Math.max(0, Math.round(u.outputTokens || 0));
    if (u.cachedTokens !== undefined) {
      hasCached = true;
      cachedTokens += Math.max(0, Math.round(u.cachedTokens || 0));
    }
    reasoningTokens += Math.max(0, Math.round(u.reasoningTokens || 0));
  }
  if (!found) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(hasCached ? { cachedTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  };
}

/** Format a token count compactly for badges and tables (`0`, `842`, `3.4k`, `128k`). */
export function formatTokenCount(tokens: number): string {
  const n = Math.max(0, Math.round(tokens || 0));
  if (n < 1000) return String(n);
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${Math.round(n / 1000)}k`;
}

function clipPreview(text: string | undefined, max = 160): string {
  if (!text) return "";
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function estimateDraftContext(
  draftText: string,
  stagedItems: readonly ContextItem[],
): { tokens: number; images: number } {
  let tokens = estimateTokens(draftText);
  let images = 0;
  for (const item of stagedItems) {
    tokens += estimateTokens(item.text);
    tokens += estimateTokens(item.caption);
    tokens += estimateTokens(item.comment);
    if (item.image) {
      images++;
      tokens += IMAGE_TOKENS_ESTIMATE;
    }
  }
  return { tokens, images };
}

export type SessionContextInput = {
  turns: readonly Turn[];
  pending?: {
    display: string;
    text: string;
    reasoning: string;
    contextSnapshot?: TurnContextSnapshot;
    contextDetail?: LiveContextDetail;
    turnContext?: TurnContextAnchor;
  };
  lastContextDetail?: LiveContextDetail;
  agentMode: boolean;
  model: string;
  protocol: string;
  systemPrompt: string;
  historyLimit: number | null;
  draftText: string;
  stagedItems: readonly ContextItem[];
};

/**
 * Compute the exact starting index in `turns` kept by `buildHistory(turns, prompt, limit)`.
 * Accounts for the incoming user turn occupying 1 slot in `limit` AND stripping
 * any leading orphan `assistant` message so window indicators stay 100% accurate.
 */
export function computeHistoryCutoffIndex(
  turns: readonly Turn[],
  historyLimit: number | null,
): number {
  let start =
    historyLimit === null
      ? 0
      : Math.max(0, turns.length + 1 - Math.max(1, historyLimit));
  while (start < turns.length && turns[start].role === "assistant") {
    start++;
  }
  return start;
}

export type QuickContextMeter = {
  isLive: boolean;
  displayTokens: number;
  displayIsExact: boolean;
};

/**
 * Fast pill-only context readout used on every streaming frame and keystroke
 * when the detailed Context Inspector drawer is closed (avoids allocating full
 * per-turn breakdown rows and string previews).
 */
export function computeQuickContextMeter(
  input: Pick<
    SessionContextInput,
    | "turns"
    | "pending"
    | "agentMode"
    | "systemPrompt"
    | "historyLimit"
    | "draftText"
    | "stagedItems"
  >,
): QuickContextMeter {
  const {
    turns,
    pending,
    agentMode,
    systemPrompt,
    historyLimit,
    draftText,
    stagedItems,
  } = input;
  const liveUsage = pending?.contextSnapshot?.lastUsage;
  if (pending) {
    const exact = liveUsage?.inputTokens;
    if (exact && exact > 0) {
      return { isLive: true, displayTokens: exact, displayIsExact: true };
    }
    if (pending.contextSnapshot?.peakInputTokens) {
      return {
        isLive: true,
        displayTokens: pending.contextSnapshot.peakInputTokens,
        displayIsExact: false,
      };
    }
  }
  let lastCommittedSnap: TurnContextSnapshot | undefined;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "assistant" && turns[i].contextSnapshot) {
      lastCommittedSnap = turns[i].contextSnapshot;
      break;
    }
  }
  const activeSnap = pending?.contextSnapshot ?? lastCommittedSnap;
  const snapMatchesMode =
    activeSnap &&
    ((agentMode && activeSnap.mode === "agent") ||
      (!agentMode && activeSnap.mode !== "agent"));
  const systemTokens = snapMatchesMode
    ? activeSnap!.systemTokens
    : estimateTokens(systemPrompt);
  const toolsTokens =
    agentMode && snapMatchesMode ? activeSnap!.toolsTokens : 0;
  const cutoff = computeHistoryCutoffIndex(turns, historyLimit);
  let historyTokens = 0;
  for (let i = cutoff; i < turns.length; i++) {
    const t = turns[i];
    historyTokens +=
      estimateTokens(t.content) +
      4 +
      (t.role === "user" && t.turnContext ? 24 : 0);
  }
  if (pending) {
    const liveToolLoopTokens = pending.contextSnapshot?.toolLoopTokens ?? 0;
    return {
      isLive: true,
      displayTokens:
        systemTokens +
        toolsTokens +
        historyTokens +
        liveToolLoopTokens +
        estimateTokens(pending.display),
      displayIsExact: false,
    };
  }
  const draft = estimateDraftContext(draftText, stagedItems);
  return {
    isLive: false,
    displayTokens: systemTokens + toolsTokens + historyTokens + draft.tokens,
    displayIsExact: false,
  };
}

/**
 * Assemble the complete Context Occupancy + Per-Turn Breakdown model for the
 * active session, unifying live running turns, persisted snapshots, and
 * projected next-request cost.
 */
export function buildSessionContextOverview(
  input: SessionContextInput,
): SessionContextOverview {
  const {
    turns,
    pending,
    lastContextDetail,
    agentMode,
    model,
    protocol,
    systemPrompt,
    historyLimit,
    draftText,
    stagedItems,
  } = input;

  // Pair raw turns into Q&A exchanges (mirroring how chat transcripts render).
  const exchanges: Array<{
    user?: Turn;
    assistant?: Turn;
    userIdx?: number;
    assistantIdx?: number;
  }> = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t.role === "user") {
      if (i + 1 < turns.length && turns[i + 1].role === "assistant") {
        exchanges.push({
          user: t,
          assistant: turns[i + 1],
          userIdx: i,
          assistantIdx: i + 1,
        });
        i++;
      } else {
        exchanges.push({ user: t, userIdx: i });
      }
    } else {
      exchanges.push({ assistant: t, assistantIdx: i });
    }
  }

  // Exact match with `buildHistory(turns, prompt, limit)`.
  const cutoffTurnIndex = computeHistoryCutoffIndex(turns, historyLimit);

  const lastCommittedSnap = [...exchanges]
    .reverse()
    .find((ex) => ex.assistant?.contextSnapshot)?.assistant?.contextSnapshot;
  const activeSnap = pending?.contextSnapshot ?? lastCommittedSnap;
  const activeDetail = pending?.contextDetail ?? lastContextDetail;

  const isLive = Boolean(pending);
  let historyTokens = 0;
  let includedExchanges = 0;
  let trimmedExchanges = 0;

  const turnRows: TurnBreakdownRow[] = exchanges.map((ex, idx) => {
    const isLatestCommitted = idx === exchanges.length - 1;
    const snap = ex.assistant?.contextSnapshot;
    const uText = ex.user?.content || "";
    const aText = ex.assistant?.content || "";
    const uTokens =
      snap?.userTokens ?? estimateTokens(ex.user?.source?.text || uText);
    const aTokens = snap?.assistantTokens ?? estimateTokens(aText);
    const replayUser =
      ex.userIdx !== undefined && ex.userIdx >= cutoffTurnIndex
        ? estimateTokens(uText) + 4 + (ex.user?.turnContext ? 24 : 0)
        : 0;
    const replayAssistant =
      ex.assistantIdx !== undefined && ex.assistantIdx >= cutoffTurnIndex
        ? estimateTokens(aText) + 4
        : 0;
    const inWindow = replayUser > 0 || replayAssistant > 0;
    if (inWindow) {
      includedExchanges++;
      historyTokens += replayUser + replayAssistant;
    } else {
      trimmedExchanges++;
    }

    const rounds =
      isLatestCommitted && !pending && lastContextDetail?.rounds?.length
        ? lastContextDetail.rounds
        : snap?.rounds || [];

    return {
      exchangeIndex: idx + 1,
      isLive: false,
      inWindow,
      mode:
        snap?.mode ??
        (ex.assistant?.agentSteps?.length
          ? "agent"
          : ex.assistant?.translation
            ? "translation"
            : "chat"),
      ...(snap?.model ? { model: snap.model } : {}),
      ...(snap?.protocol ? { protocol: snap.protocol } : {}),
      userTokens: uTokens,
      userChars: (ex.user?.source?.text || uText).length,
      userPreview: clipPreview(ex.user?.display || uText, 120),
      ...(ex.user?.source?.text ? { userFullPrompt: ex.user.source.text } : {}),
      userImages: snap?.userImages ?? 0,
      assistantTokens: aTokens,
      assistantChars: aText.length,
      assistantPreview: clipPreview(aText, 140),
      reasoningTokens:
        snap?.reasoningTokens ?? estimateTokens(ex.assistant?.reasoning),
      systemTokens: snap?.systemTokens ?? 0,
      toolsTokens: snap?.toolsTokens ?? 0,
      toolCount: snap?.toolCount ?? 0,
      toolLoopTokens: snap?.toolLoopTokens ?? 0,
      peakInputTokens: snap?.peakInputTokens ?? uTokens,
      replayedTokens: replayUser + replayAssistant,
      ...(snap?.lastUsage ? { lastUsage: snap.lastUsage } : {}),
      ...(snap?.totalUsage ? { totalUsage: snap.totalUsage } : {}),
      rounds,
      ...(ex.user?.turnContext ? { turnContext: ex.user.turnContext } : {}),
    };
  });

  if (pending) {
    const pSnap = pending.contextSnapshot;
    const pRounds = pending.contextDetail?.rounds || pSnap?.rounds || [];
    const uTokens = pSnap?.userTokens ?? estimateTokens(pending.display);
    const aTokens = estimateTokens(pending.text);
    turnRows.push({
      exchangeIndex: exchanges.length + 1,
      isLive: true,
      inWindow: true,
      mode: pSnap?.mode ?? (agentMode ? "agent" : "chat"),
      ...(pSnap?.model ? { model: pSnap.model } : {}),
      ...(pSnap?.protocol ? { protocol: pSnap.protocol } : {}),
      userTokens: uTokens,
      userChars: pending.display.length,
      userPreview: clipPreview(pending.display, 120),
      userImages: pSnap?.userImages ?? 0,
      assistantTokens: aTokens,
      assistantChars: pending.text.length,
      assistantPreview: clipPreview(pending.text, 140),
      reasoningTokens:
        pSnap?.reasoningTokens ?? estimateTokens(pending.reasoning),
      systemTokens: pSnap?.systemTokens ?? 0,
      toolsTokens: pSnap?.toolsTokens ?? 0,
      toolCount: pSnap?.toolCount ?? 0,
      toolLoopTokens: pSnap?.toolLoopTokens ?? 0,
      peakInputTokens: pSnap?.peakInputTokens ?? uTokens,
      replayedTokens: uTokens + aTokens,
      ...(pSnap?.lastUsage ? { lastUsage: pSnap.lastUsage } : {}),
      ...(pSnap?.totalUsage ? { totalUsage: pSnap.totalUsage } : {}),
      rounds: pRounds,
      ...(pending.turnContext ? { turnContext: pending.turnContext } : {}),
    });
  }

  // Baseline system & tools cost: use exact measured snapshot when mode matches,
  // otherwise estimate cleanly from the configured system prompt.
  const snapMatchesMode =
    activeSnap &&
    ((agentMode && activeSnap.mode === "agent") ||
      (!agentMode && activeSnap.mode !== "agent"));
  const systemTokens = snapMatchesMode
    ? activeSnap!.systemTokens
    : estimateTokens(systemPrompt);
  const toolsTokens = agentMode
    ? snapMatchesMode
      ? activeSnap!.toolsTokens
      : 0
    : 0;
  const toolCount = agentMode
    ? snapMatchesMode
      ? activeSnap!.toolCount
      : 0
    : 0;

  const draft = estimateDraftContext(draftText, stagedItems);
  const liveToolLoopTokens = pending?.contextSnapshot?.toolLoopTokens ?? 0;

  // Next-turn projected input tokens vs live active turn input tokens.
  const nextTurnTokens =
    systemTokens + toolsTokens + historyTokens + draft.tokens;
  const liveUsage = pending?.contextSnapshot?.lastUsage;
  const liveDisplayTokens = pending
    ? (liveUsage?.inputTokens ??
      pending.contextSnapshot?.peakInputTokens ??
      systemTokens +
        toolsTokens +
        historyTokens +
        liveToolLoopTokens +
        estimateTokens(pending.display))
    : nextTurnTokens;

  // If idle and last turn has a fresh exact usage and no new draft text, we still
  // show next-turn projected context on the pill (or exact live usage while running),
  // while exposing last turn's peak + exact provider usage inside the Inspector.
  const displayIsExact = Boolean(pending && liveUsage?.inputTokens);
  const peakTurnTokens =
    pending?.contextSnapshot?.lastUsage?.inputTokens ??
    pending?.contextSnapshot?.peakInputTokens ??
    lastCommittedSnap?.lastUsage?.inputTokens ??
    lastCommittedSnap?.peakInputTokens ??
    nextTurnTokens;

  // Stacked breakdown bar reflects the active request when running, or the
  // next-request composition when idle (plus last tool-loop noted per turn).
  const barSystem = systemTokens;
  const barTools = toolsTokens;
  const barHistory = pending
    ? (pending.contextSnapshot?.historyTokens ?? historyTokens)
    : historyTokens;
  const barToolLoop = pending ? liveToolLoopTokens : 0;
  const barDraft = pending
    ? (pending.contextSnapshot?.userTokens ?? estimateTokens(pending.display))
    : draft.tokens;
  const barTotal = Math.max(
    1,
    barSystem + barTools + barHistory + barToolLoop + barDraft,
  );

  const segments: ContextSegment[] = [
    {
      kind: "system",
      tokens: barSystem,
      percent: Math.round((barSystem / barTotal) * 100),
    },
    ...(barTools > 0
      ? [
          {
            kind: "tools" as const,
            tokens: barTools,
            percent: Math.round((barTools / barTotal) * 100),
            detail: `${toolCount}`,
          },
        ]
      : []),
    ...(barHistory > 0
      ? [
          {
            kind: "history" as const,
            tokens: barHistory,
            percent: Math.round((barHistory / barTotal) * 100),
          },
        ]
      : []),
    ...(barToolLoop > 0
      ? [
          {
            kind: "toolLoop" as const,
            tokens: barToolLoop,
            percent: Math.round((barToolLoop / barTotal) * 100),
          },
        ]
      : []),
    ...(barDraft > 0
      ? [
          {
            kind: "draft" as const,
            tokens: barDraft,
            percent: Math.round((barDraft / barTotal) * 100),
          },
        ]
      : []),
  ];

  return {
    isLive,
    mode: agentMode ? "agent" : "chat",
    model: activeSnap?.model || model,
    protocol: activeSnap?.protocol || protocol,
    displayTokens: liveDisplayTokens,
    displayIsExact,
    nextTurnTokens,
    peakTurnTokens,
    historyLimit,
    includedExchanges,
    trimmedExchanges,
    totalExchanges: exchanges.length,
    ...(activeSnap?.lastUsage ? { lastUsage: activeSnap.lastUsage } : {}),
    ...(activeSnap?.totalUsage ? { totalUsage: activeSnap.totalUsage } : {}),
    segments,
    systemTokens: barSystem,
    toolsTokens: barTools,
    toolCount,
    historyTokens: barHistory,
    toolLoopTokens: barToolLoop,
    draftTokens: barDraft,
    draftExcerpts: stagedItems.length,
    draftImages: draft.images,
    systemPromptPreview: activeDetail?.systemPromptPreview || systemPrompt,
    toolBreakdown: activeDetail?.toolBreakdown || [],
    turns: turnRows,
  };
}
