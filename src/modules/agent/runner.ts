/**
 * Multi-step streaming Tool-Calling execution loop for Glossa's built-in
 * sidebar Agent.
 *
 * Works across all three configured protocols (prioritizing `openai-responses`,
 * plus full `anthropic-messages` and `openai-chat` support) with step limits,
 * output budgeting, duplicate-call loop breaking, and instant cancellation.
 */
import type {
  AgentApprovalBatch,
  AgentApprovalDecision,
  AgentApprovalItem,
  AgentWritePolicy,
} from "../../utils/agentApproval";
import {
  DEFAULT_AGENT_INPUT_BUDGET,
  DEFAULT_MAX_AGENT_STEPS,
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  MAX_TOOL_CALLS_PER_BATCH,
  bindBarePageLinks,
  callSignature,
  isMultimodalUnsupportedError,
  isToolsUnsupportedError,
  summarizeToolArgs,
  summarizeToolResult,
  truncateToolOutput,
  type AgentStepSummary,
} from "../../utils/agentLoop";
import {
  IMAGE_TOKENS_ESTIMATE,
  estimateMessagesTokens,
  estimateTokens,
  estimateToolsTokens,
  sumTokenUsage,
  type AgentRoundMetric,
  type LiveContextDetail,
  type ToolCallMetric,
  type TurnContextSnapshot,
} from "../../utils/contextMetrics";
import { DEFAULT_SYSTEM_PROMPT, type ResolvedConfig } from "../../utils/config";
import { buildHistory, type Turn } from "../../utils/history";
import { getString } from "../../utils/locale";
import type { ChatMessage, PromptImage, ToolCall } from "../../utils/protocol";
import type { TurnContextAnchor } from "../../utils/workspaceScope";
import type { Target } from "../context";
import { streamChat, type Delta, type StreamResult } from "../llm";
import {
  buildAgentStaticSystemPrompt,
  buildAgentSystemPrompt,
  buildAgentTurnContextBlock,
  createAgentToolbox,
} from "./tools";

const MAX_IMAGES_PER_STEP = 4;
const READ_TOOL_CONCURRENCY = 3;

/**
 * Evict older tool-result images (retaining images only for the latest tool
 * round) and compact oldest tool outputs if the loop approaches the input
 * token budget. Always preserves assistant<->tool callId pairing.
 */
function budgetLoopMessages(
  loopMessages: ChatMessage[],
  loopStartIndex: number,
  toolsTokens: number,
  budget = DEFAULT_AGENT_INPUT_BUDGET,
) {
  // Find the most recent assistant message with toolCalls so its tool results
  // stay completely intact for the immediate next LLM step.
  let latestAssistantIdx = -1;
  for (let i = loopMessages.length - 1; i >= loopStartIndex; i--) {
    if (
      loopMessages[i].role === "assistant" &&
      loopMessages[i].toolCalls?.length
    ) {
      latestAssistantIdx = i;
      break;
    }
  }
  if (latestAssistantIdx < 0) return;

  // 1. Always evict inline images from earlier tool rounds so base64 payloads
  //    do not accumulate across multi-step Agent loops.
  for (let i = loopStartIndex; i < latestAssistantIdx; i++) {
    const msg = loopMessages[i];
    if (msg.role === "tool" && msg.images?.length) {
      const count = msg.images.length;
      delete msg.images;
      msg.content = `${msg.content}\n[Note: ${count} image(s) from this earlier step were omitted from later replay to conserve context.]`;
    }
  }

  // 2. If still over the conservative input budget, compact oldest prior-round
  //    tool outputs first while keeping the latest round untouched.
  let estimated = estimateMessagesTokens(loopMessages) + toolsTokens;
  if (estimated <= budget) return;
  for (let i = loopStartIndex; i < latestAssistantIdx; i++) {
    if (estimated <= budget) break;
    const msg = loopMessages[i];
    if (msg.role !== "tool" || msg.content.length <= 900) continue;
    const before = estimateMessagesTokens([msg]);
    const compact = truncateToolOutput(msg.content, 800);
    msg.content = compact.text;
    const after = estimateMessagesTokens([msg]);
    estimated -= Math.max(0, before - after);
  }
}

export type AgentRunInput = {
  config: ResolvedConfig;
  target: Target;
  turns: Turn[];
  userPrompt: string;
  userImages?: PromptImage[];
  /** Previous user turn's immutable context anchor (for tab-switch detection). */
  previousTurnContext?: TurnContextAnchor;
  maxSteps?: number;
  writePolicy?: AgentWritePolicy;
  onDelta: (delta: Delta) => void;
  onResetText: () => void;
  onStepsChange: (steps: AgentStepSummary[]) => void;
  onContextChange?: (
    snapshot: TurnContextSnapshot,
    detail: LiveContextDetail,
  ) => void;
  requestApproval?: (
    batch: AgentApprovalBatch,
  ) => Promise<AgentApprovalDecision>;
  onCancelReady: (cancel: () => void) => void;
  /** Optional push notification fired synchronously when the user clicks Stop. */
  onStop?: (listener: () => void) => () => void;
  isStopped: () => boolean;
};

export type AgentRunOutcome = {
  text: string;
  reasoning: string;
  steps: AgentStepSummary[];
  contextSnapshot?: TurnContextSnapshot;
  contextDetail?: LiveContextDetail;
  /** Exact user prompt sent on this turn (including `<turn_context>` envelope). */
  sentUserPrompt?: string;
  /** Enriched immutable turn anchor to persist on the committed user Turn. */
  resolvedTurnContext?: TurnContextAnchor;
  aborted: boolean;
  incomplete: string;
};

function parseToolArguments(raw: string):
  | {
      ok: true;
      args: Record<string, unknown>;
    }
  | {
      ok: false;
      error: string;
    } {
  if (!raw || !raw.trim()) return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Tool arguments must be a JSON object." };
    }
    return { ok: true, args: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON arguments: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function extractResultParts(result: {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}): { text: string; images: PromptImage[] } {
  const texts: string[] = [];
  const images: PromptImage[] = [];
  for (const block of result.content || []) {
    if (block.type === "text") texts.push(block.text);
    else if (block.type === "image" && block.data && block.mimeType) {
      images.push({ mimeType: block.mimeType, data: block.data });
    }
  }
  return { text: texts.join("\n"), images };
}

export async function runAgentTurn(
  input: AgentRunInput,
): Promise<AgentRunOutcome> {
  const maxSteps = Math.max(2, input.maxSteps ?? DEFAULT_MAX_AGENT_STEPS);
  const toolbox = await createAgentToolbox(
    input.target,
    input.writePolicy ? { writePolicy: input.writePolicy } : undefined,
  );
  if (input.isStopped()) {
    return {
      text: "",
      reasoning: "",
      steps: [],
      aborted: true,
      incomplete: "",
    };
  }

  const baseSystem = input.config.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT;
  const exchangeNumber =
    input.turns.filter((t) => t.role === "user").length + 1;
  // Keep System Prompt session-invariant across tab switches (preventing model
  // self-contradiction on earlier turns & maximizing provider prompt caching),
  // while attaching the current turn's exact `<turn_context>` envelope directly
  // to the current user message.
  const hasSplitBuilders =
    typeof buildAgentStaticSystemPrompt === "function" &&
    typeof buildAgentTurnContextBlock === "function";
  const systemPrompt = hasSplitBuilders
    ? buildAgentStaticSystemPrompt(baseSystem, toolbox.writePolicy)
    : buildAgentSystemPrompt(baseSystem, toolbox.briefing, toolbox.writePolicy);
  const turnContextBlock = hasSplitBuilders
    ? buildAgentTurnContextBlock(toolbox.briefing, {
        previousTurnContext: input.previousTurnContext,
        exchangeNumber,
      })
    : "";
  const effectiveUserPrompt = turnContextBlock
    ? `${turnContextBlock}\n\n${input.userPrompt}`
    : input.userPrompt;

  const limit = input.config.chatNumber.enabled
    ? input.config.chatNumber.value
    : null;
  const history = buildHistory(input.turns, effectiveUserPrompt, limit);
  if (input.userImages?.length && history.length > 0) {
    const last = history[history.length - 1];
    if (last.role === "user") {
      history[history.length - 1] = { ...last, images: input.userImages };
    }
  }

  const loopMessages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    ...history,
  ];
  const loopStartIndex = loopMessages.length;

  // Build enriched immutable turn anchor for persistence & UI badge rendering.
  const briefing = toolbox.briefing;
  let resolvedTurnContext: TurnContextAnchor | undefined =
    input.target.turnContext;
  if (briefing.hasPaper && briefing.itemKey && briefing.libraryID) {
    resolvedTurnContext = {
      scopeKind: "item",
      activeItem: {
        libraryID: briefing.libraryID,
        itemKey: briefing.itemKey,
        title: briefing.title || input.target.label || briefing.itemKey,
        ...(briefing.authors ? { authors: briefing.authors } : {}),
        ...(briefing.year !== undefined ? { year: briefing.year } : {}),
        ...(briefing.livePage !== undefined
          ? { page: briefing.livePage }
          : resolvedTurnContext?.activeItem?.page !== undefined
            ? { page: resolvedTurnContext.activeItem.page }
            : {}),
      },
    };
  } else if (!resolvedTurnContext && briefing.scopeKind !== "none") {
    resolvedTurnContext = {
      scopeKind: briefing.scopeKind,
      ...(briefing.activeLiveItem
        ? { activeItem: briefing.activeLiveItem }
        : {}),
      ...(briefing.cohortItems?.length
        ? {
            items: briefing.cohortItems.slice(0, 12).map((it) => ({
              libraryID: it.libraryID,
              itemKey: it.itemKey,
              title: it.title,
              ...(it.authors ? { authors: it.authors } : {}),
              ...(it.year !== undefined ? { year: it.year } : {}),
            })),
          }
        : {}),
      ...(briefing.collections?.length
        ? {
            collections: briefing.collections.slice(0, 8).map((c) => ({
              libraryID: c.libraryID,
              collectionKey: c.collectionKey,
              name: c.name,
              itemCount: c.itemCount,
            })),
          }
        : {}),
      ...(briefing.libraries?.length
        ? { libraries: briefing.libraries.slice(0, 6) }
        : {}),
    };
  }

  const queriedBodyPapers = new Map<
    string,
    { libraryID: number; itemKey: string }
  >();
  const bindOutputPageLinks = (text: string): string => {
    if (!text || !text.includes("glossa://page/")) return text;
    if (briefing.hasPaper && briefing.itemKey) {
      return bindBarePageLinks(text, briefing.libraryID, briefing.itemKey);
    }
    if (queriedBodyPapers.size === 1) {
      const only = [...queriedBodyPapers.values()][0];
      return bindBarePageLinks(text, only.libraryID, only.itemKey);
    }
    if (briefing.activeLiveItem) {
      return bindBarePageLinks(
        text,
        briefing.activeLiveItem.libraryID,
        briefing.activeLiveItem.itemKey,
      );
    }
    return text;
  };
  const onBoundDelta = (delta: Delta) => {
    input.onDelta({
      ...delta,
      text: bindOutputPageLinks(delta.text),
    });
  };

  const systemTokens = estimateTokens(systemPrompt);
  const toolsEst = estimateToolsTokens(toolbox.declarations);
  const priorHistory = history.slice(0, -1);
  const currentUserMsg = history[history.length - 1];
  const historyTokens = estimateMessagesTokens(priorHistory);
  const userTokens = currentUserMsg
    ? estimateMessagesTokens([currentUserMsg])
    : 0;
  const userImages = input.userImages?.length || 0;
  const rounds: AgentRoundMetric[] = [];

  const steps: AgentStepSummary[] = [];
  const seenSignatures = new Set<string>();
  const rejectedSignatures = new Set<string>();
  const reasoningParts: string[] = [];
  let finalText = "";
  let incomplete = "";

  const clipSnippet = (text: string, max = 260) => {
    const clean = text.replace(/\s+/g, " ").trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  };

  const buildContextState = (
    assistantText: string,
  ): { snapshot: TurnContextSnapshot; detail: LiveContextDetail } => {
    let toolLoopTokens = 0;
    for (const r of rounds) {
      if (r.toolCalls.length > 0) {
        toolLoopTokens += r.assistantTextTokens;
      }
      for (const tc of r.toolCalls) {
        toolLoopTokens +=
          8 +
          tc.argsTokens +
          tc.resultTokens +
          (tc.imageCount || 0) * IMAGE_TOKENS_ESTIMATE;
      }
    }
    const baseInput =
      systemTokens + toolsEst.total + historyTokens + userTokens;
    let peakInputTokens = baseInput;
    let lastUsage: TurnContextSnapshot["lastUsage"];
    for (const r of rounds) {
      const roundIn = r.usage?.inputTokens ?? r.estimatedInputTokens;
      if (roundIn > peakInputTokens) peakInputTokens = roundIn;
      if (r.usage) lastUsage = r.usage;
    }
    const totalUsage = sumTokenUsage(rounds.map((r) => r.usage));
    const clonedRounds = rounds.map((r) => ({
      ...r,
      toolCalls: r.toolCalls.map((tc) => ({ ...tc })),
    }));
    const snapshot: TurnContextSnapshot = {
      mode: "agent",
      model: input.config.model,
      protocol: input.config.protocol,
      systemTokens,
      toolsTokens: toolsEst.total,
      toolCount: toolbox.declarations.length,
      historyTokens,
      historyTurnsIncluded: priorHistory.length,
      historyTurnsTotal: input.turns.length,
      userTokens,
      userImages,
      toolLoopTokens,
      assistantTokens: estimateTokens(assistantText),
      reasoningTokens: estimateTokens(reasoningParts.join("\n\n")),
      peakInputTokens,
      ...(lastUsage ? { lastUsage } : {}),
      ...(totalUsage ? { totalUsage } : {}),
      rounds: clonedRounds,
    };
    const detail: LiveContextDetail = {
      systemPromptPreview:
        systemPrompt.length > 8000
          ? `${systemPrompt.slice(0, 8000)}…`
          : systemPrompt,
      toolBreakdown: toolsEst.breakdown,
      rounds: clonedRounds,
    };
    return { snapshot, detail };
  };

  const emitContext = (assistantText = finalText) => {
    if (!input.onContextChange) return;
    const { snapshot, detail } = buildContextState(assistantText);
    input.onContextChange(snapshot, detail);
  };

  const buildOutcome = (text: string, aborted: boolean): AgentRunOutcome => {
    const bound = bindOutputPageLinks(text);
    const { snapshot, detail } = buildContextState(bound);
    return {
      text: bound,
      reasoning: reasoningParts.join("\n\n"),
      steps: [...steps],
      contextSnapshot: snapshot,
      contextDetail: detail,
      sentUserPrompt: effectiveUserPrompt,
      ...(resolvedTurnContext ? { resolvedTurnContext } : {}),
      aborted,
      incomplete,
    };
  };

  for (let stepIdx = 0; stepIdx < maxSteps; stepIdx++) {
    if (input.isStopped()) {
      return buildOutcome(finalText, true);
    }

    const isFinalSynthesisStep = stepIdx === maxSteps - 1;
    if (stepIdx > 0) {
      budgetLoopMessages(
        loopMessages,
        loopStartIndex,
        isFinalSynthesisStep ? 0 : toolsEst.total,
      );
    }
    if (isFinalSynthesisStep) {
      loopMessages.push({
        role: "user",
        content:
          "You have reached the maximum tool-call step limit for this turn. Please synthesize a clear, complete answer now based on all evidence gathered so far.",
      });
    }

    const roundMetric: AgentRoundMetric = {
      round: stepIdx + 1,
      estimatedInputTokens:
        estimateMessagesTokens(loopMessages) +
        (isFinalSynthesisStep ? 0 : toolsEst.total),
      assistantTextTokens: 0,
      reasoningTokens: 0,
      toolCalls: [],
    };
    rounds.push(roundMetric);
    emitContext(finalText);

    const hasExecutedWrite = () =>
      steps.some(
        (s) => s.write && s.approval === "approved" && s.status === "done",
      );

    let result: StreamResult;
    try {
      result = await streamChat(
        input.config,
        loopMessages,
        onBoundDelta,
        input.onCancelReady,
        isFinalSynthesisStep ? undefined : { tools: toolbox.declarations },
      );
    } catch (error: any) {
      const msg = error?.message || String(error);
      const hasImages = loopMessages.some((m) => Boolean(m.images?.length));
      if (
        !isToolsUnsupportedError(msg) &&
        hasImages &&
        !input.isStopped() &&
        isMultimodalUnsupportedError(msg)
      ) {
        // Text-only models reject multimodal images from tool results or staged
        // figures; strip transient images and retry once seamlessly.
        ztoolkit.log(
          "[Glossa Agent] multimodal request rejected, retrying without images",
          error,
        );
        for (const m of loopMessages) {
          if (m.images?.length) delete m.images;
        }
        try {
          result = await streamChat(
            input.config,
            loopMessages,
            onBoundDelta,
            input.onCancelReady,
            isFinalSynthesisStep ? undefined : { tools: toolbox.declarations },
          );
        } catch (retryError: any) {
          const retryMsg = retryError?.message || String(retryError);
          if (hasExecutedWrite()) {
            return buildOutcome(finalText || `⚠️ ${retryMsg}`, false);
          }
          throw retryError;
        }
      } else {
        const finalErr = isToolsUnsupportedError(msg)
          ? new Error(getString("agent-tools-unsupported"), { cause: error })
          : error;
        // Preserve executed write audit steps if a follow-up LLM call fails
        // instead of discarding the pending turn and restoring the draft.
        if (hasExecutedWrite()) {
          const errText = finalErr?.message || msg;
          if (finalText) incomplete = errText;
          return buildOutcome(finalText || `⚠️ ${errText}`, false);
        }
        throw finalErr;
      }
    }

    if (result.reasoning.trim()) {
      reasoningParts.push(result.reasoning.trim());
    }
    if (result.incomplete) {
      incomplete = result.incomplete;
    }
    if (result.usage) {
      roundMetric.usage = result.usage;
    }
    roundMetric.assistantTextTokens = estimateTokens(result.text);
    roundMetric.reasoningTokens = estimateTokens(result.reasoning);

    if (result.aborted || input.isStopped()) {
      return buildOutcome(result.text || finalText, true);
    }

    // Never execute tool calls from an incomplete or truncated model stream.
    const toolCalls: ToolCall[] =
      isFinalSynthesisStep || result.incomplete ? [] : result.toolCalls;
    if (toolCalls.length === 0) {
      finalText = result.text;
      emitContext(finalText);
      break;
    }

    // Approval checkboxes and tool results are keyed by call ID. Ambiguous
    // IDs could turn approval of one write into approval of another.
    const ids = new Set(toolCalls.map((call) => call.callId));
    if (
      ids.size !== toolCalls.length ||
      toolCalls.some((call) => !call.callId?.trim())
    ) {
      const message = getString("agent-invalid-tool-ids");
      if (!hasExecutedWrite()) throw new Error(message);
      return buildOutcome(`⚠️ ${message}`, false);
    }

    // Record assistant's tool-call turn before executing tools.
    loopMessages.push({
      role: "assistant",
      content: result.text,
      toolCalls,
      ...(result.reasoning ? { reasoning: result.reasoning } : {}),
      ...(result.thinkingBlocks.length
        ? { thinkingBlocks: result.thinkingBlocks }
        : {}),
    });

    // Clear pre-tool commentary so the next model step streams cleanly.
    if (result.text) {
      input.onResetText();
    }

    // Create live running step records for every tool call in this turn.
    type BatchRecord = {
      idx: number;
      call: ToolCall;
      step: AgentStepSummary;
      metric: ToolCallMetric;
      startedAt: number;
      isWrite: boolean;
      parsed: ReturnType<typeof parseToolArguments>;
    };
    const batchRecords: BatchRecord[] = toolCalls.map((call, idx) => {
      const parsed = parseToolArguments(call.arguments);
      const isWrite = toolbox.isWriteTool(call.name);
      const stepId = call.callId || `step-${stepIdx}-${idx}`;
      const step: AgentStepSummary = {
        id: stepId,
        tool: call.name,
        argsSummary: parsed.ok
          ? summarizeToolArgs(call.name, parsed.args)
          : call.arguments.slice(0, 80),
        status: "running",
        ...(isWrite ? { write: true } : {}),
      };
      const metric: ToolCallMetric = {
        id: stepId,
        tool: call.name,
        argsTokens: estimateTokens(call.arguments || "{}"),
        argsChars: (call.arguments || "{}").length,
        argsPreview: clipSnippet(call.arguments || "{}", 200),
        resultTokens: 0,
        resultChars: 0,
        ...(isWrite ? { write: true } : {}),
      };
      steps.push(step);
      roundMetric.toolCalls.push(metric);
      return {
        idx,
        call,
        step,
        metric,
        startedAt: Date.now(),
        isWrite,
        parsed,
      };
    });
    input.onStepsChange(steps.map((s) => ({ ...s })));
    emitContext("");

    const toolMessages = new Array<ChatMessage>(batchRecords.length);
    let remainingImageBudget = MAX_IMAGES_PER_STEP;

    const makeErrorMessage = (
      call: ToolCall,
      code: string,
      message: string,
      metric?: ToolCallMetric,
    ): ChatMessage => {
      const content = JSON.stringify({ ok: false, error: { code, message } });
      if (metric) {
        metric.resultChars = content.length;
        metric.resultTokens = estimateTokens(content);
        metric.resultPreview = clipSnippet(message, 220);
        metric.isError = true;
      }
      return {
        role: "tool",
        toolCallId: call.callId,
        toolName: call.name,
        content,
        isError: true,
      };
    };

    const finalizeToolResult = (
      rec: BatchRecord,
      toolResult: Awaited<ReturnType<typeof toolbox.execute>>,
      execStartedAt: number,
    ): ChatMessage => {
      const { text, images } = extractResultParts(toolResult);
      // Track single-paper body reads solely as a local fallback for binding
      // bare `glossa://page/N` citation links; NEVER mutates session scopes.
      if (
        !toolResult.isError &&
        (rec.call.name === "body_search" ||
          rec.call.name === "body_get" ||
          rec.call.name === "body_blocks")
      ) {
        try {
          const parsedRes = JSON.parse(text);
          const data = parsedRes?.data;
          const callArgs = rec.parsed.ok ? rec.parsed.args : {};
          const rawLib = Number(
            data?.libraryID ?? callArgs.libraryID ?? briefing.libraryID,
          );
          const rawKey = String(
            data?.parentItemKey ||
              data?.itemKey ||
              data?.key ||
              callArgs.itemKey ||
              "",
          ).replace(/[^A-Za-z0-9]/g, "");
          if (rawKey && Number.isInteger(rawLib) && rawLib > 0) {
            queriedBodyPapers.set(`${rawLib}/${rawKey}`, {
              libraryID: rawLib,
              itemKey: rawKey,
            });
          }
        } catch {
          // Ignore non-JSON body tool output.
        }
      }
      const bounded = truncateToolOutput(text, DEFAULT_TOOL_OUTPUT_MAX_CHARS);
      const takeImages =
        images.length > 0 && remainingImageBudget > 0
          ? images.slice(0, remainingImageBudget)
          : [];
      remainingImageBudget = Math.max(
        0,
        remainingImageBudget - takeImages.length,
      );

      rec.metric.resultChars = bounded.text.length;
      rec.metric.resultTokens = estimateTokens(bounded.text);
      rec.metric.resultPreview = clipSnippet(bounded.text, 260);
      if (takeImages.length > 0) rec.metric.imageCount = takeImages.length;
      if (bounded.truncated) rec.metric.truncated = true;
      if (toolResult.isError) rec.metric.isError = true;
      if (rec.step.approval) rec.metric.approval = rec.step.approval;

      rec.step.durationMs = Date.now() - execStartedAt;
      if (toolResult.isError) {
        rec.step.status = "error";
        rec.step.error = summarizeToolResult(rec.call.name, text, true);
      } else {
        rec.step.status = "done";
        rec.step.resultSummary = summarizeToolResult(
          rec.call.name,
          text,
          false,
          takeImages.length,
        );
      }
      input.onStepsChange(steps.map((s) => ({ ...s })));
      emitContext("");

      return {
        role: "tool",
        toolCallId: rec.call.callId,
        toolName: rec.call.name,
        content: bounded.text,
        ...(takeImages.length ? { images: takeImages } : {}),
        ...(toolResult.isError ? { isError: true } : {}),
      };
    };

    const readRecords: BatchRecord[] = [];
    const writeRecords: BatchRecord[] = [];
    for (const rec of batchRecords) {
      if (rec.idx >= MAX_TOOL_CALLS_PER_BATCH) {
        const errMsg = `Batch limit exceeded (${MAX_TOOL_CALLS_PER_BATCH} tool calls per step). Call remaining tools in a follow-up step.`;
        rec.step.status = "error";
        rec.step.error = errMsg;
        rec.step.durationMs = Date.now() - rec.startedAt;
        toolMessages[rec.idx] = makeErrorMessage(
          rec.call,
          "BATCH_LIMIT_EXCEEDED",
          errMsg,
          rec.metric,
        );
        continue;
      }
      if (!rec.parsed.ok) {
        rec.step.status = "error";
        rec.step.error = rec.parsed.error;
        rec.step.durationMs = Date.now() - rec.startedAt;
        toolMessages[rec.idx] = makeErrorMessage(
          rec.call,
          "INVALID_PARAMS",
          rec.parsed.error,
          rec.metric,
        );
        continue;
      }
      if (rec.isWrite) writeRecords.push(rec);
      else readRecords.push(rec);
    }

    // 1. Execute read-only tool calls with bounded concurrency, racing against
    //    the Stop signal so slow read tools never wedge cancellation.
    if (readRecords.length > 0) {
      let batchStopped = false;
      let cursor = 0;
      const runOneRead = async (rec: BatchRecord) => {
        if (batchStopped || input.isStopped()) return;
        const args = (rec.parsed as { ok: true; args: Record<string, unknown> })
          .args;
        const sig = callSignature(rec.call.name, args);
        if (seenSignatures.has(sig)) {
          rec.step.status = "done";
          rec.step.durationMs = Date.now() - rec.startedAt;
          rec.step.resultSummary = "duplicate call skipped";
          if (!batchStopped && !input.isStopped()) {
            input.onStepsChange(steps.map((s) => ({ ...s })));
          }
          toolMessages[rec.idx] = makeErrorMessage(
            rec.call,
            "DUPLICATE_CALL",
            "You already called this tool with identical arguments earlier in this turn. Reuse the earlier result or adjust your parameters.",
            rec.metric,
          );
          return;
        }
        seenSignatures.add(sig);

        let toolResult: Awaited<ReturnType<typeof toolbox.execute>>;
        try {
          toolResult = await toolbox.execute(rec.call.name, args);
        } catch (err: any) {
          if (batchStopped || input.isStopped()) return;
          const msg = err?.message || String(err);
          rec.step.status = "error";
          rec.step.error = msg;
          rec.step.durationMs = Date.now() - rec.startedAt;
          toolMessages[rec.idx] = makeErrorMessage(
            rec.call,
            "TOOL_EXECUTION_ERROR",
            msg,
            rec.metric,
          );
          input.onStepsChange(steps.map((s) => ({ ...s })));
          emitContext("");
          return;
        }
        if (batchStopped || input.isStopped()) return;
        toolMessages[rec.idx] = finalizeToolResult(
          rec,
          toolResult,
          rec.startedAt,
        );
      };

      const workerCount = Math.min(READ_TOOL_CONCURRENCY, readRecords.length);
      const workersPromise = Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!batchStopped && !input.isStopped()) {
            const idx = cursor++;
            if (idx >= readRecords.length) break;
            await runOneRead(readRecords[idx]);
          }
        }),
      );

      let unsubStop: (() => void) | undefined;
      if (input.onStop) {
        const stopPromise = new Promise<void>((resolve) => {
          if (input.isStopped()) {
            batchStopped = true;
            resolve();
            return;
          }
          unsubStop = input.onStop!(() => {
            batchStopped = true;
            resolve();
          });
        });
        await Promise.race([workersPromise, stopPromise]);
        unsubStop?.();
        // Suppress unhandled rejections if detached slow read tools finish later.
        void workersPromise.catch(() => {});
      } else {
        await workersPromise;
      }

      if (input.isStopped()) {
        for (const rec of readRecords) {
          if (rec.step.status === "running") {
            rec.step.status = "error";
            rec.step.error = getString("stopped");
            rec.step.durationMs = Date.now() - rec.startedAt;
          }
        }
        return buildOutcome(finalText, true);
      }
    }

    if (input.isStopped()) {
      return buildOutcome(finalText, true);
    }

    // 2. Partition write calls into an inline approval batch, deduplicating
    //    equivalent writes by normalized arguments before requesting approval,
    //    then execute approved writes sequentially with the exact previewed args.
    if (writeRecords.length > 0) {
      const pendingWrites: Array<{
        rec: BatchRecord;
        normalizedArgs: Record<string, unknown>;
        sig: string;
        normalizedSig: string;
        item: AgentApprovalItem;
      }> = [];
      const batchWriteSigs = new Set<string>();

      for (const rec of writeRecords) {
        const args = (rec.parsed as { ok: true; args: Record<string, unknown> })
          .args;
        const sig = callSignature(rec.call.name, args);
        if (rejectedSignatures.has(sig)) {
          rec.step.approval = "rejected";
          rec.metric.approval = "rejected";
          rec.step.status = "done";
          rec.step.durationMs = Date.now() - rec.startedAt;
          rec.step.resultSummary = "rejected by user";
          toolMessages[rec.idx] = makeErrorMessage(
            rec.call,
            "USER_REJECTED",
            "The user already declined this write action earlier in this turn. Do not retry it unless explicitly asked.",
            rec.metric,
          );
          continue;
        }
        if (seenSignatures.has(sig)) {
          rec.step.status = "done";
          rec.step.durationMs = Date.now() - rec.startedAt;
          rec.step.resultSummary = "duplicate call skipped";
          toolMessages[rec.idx] = makeErrorMessage(
            rec.call,
            "DUPLICATE_CALL",
            "You already executed this exact write operation earlier in this turn.",
            rec.metric,
          );
          continue;
        }

        const { preview, normalizedArgs, blockedError } =
          await toolbox.previewWrite(rec.call.name, args);
        if (blockedError) {
          rec.step.status = "error";
          rec.step.error = blockedError.message;
          rec.step.durationMs = Date.now() - rec.startedAt;
          toolMessages[rec.idx] = makeErrorMessage(
            rec.call,
            blockedError.code,
            blockedError.message,
            rec.metric,
          );
          continue;
        }

        const normalizedSig = callSignature(rec.call.name, normalizedArgs);
        if (rejectedSignatures.has(normalizedSig)) {
          rec.step.approval = "rejected";
          rec.metric.approval = "rejected";
          rec.step.status = "done";
          rec.step.durationMs = Date.now() - rec.startedAt;
          rec.step.resultSummary = "rejected by user";
          toolMessages[rec.idx] = makeErrorMessage(
            rec.call,
            "USER_REJECTED",
            "The user already declined this write action earlier in this turn. Do not retry it unless explicitly asked.",
            rec.metric,
          );
          continue;
        }
        if (
          seenSignatures.has(normalizedSig) ||
          batchWriteSigs.has(normalizedSig)
        ) {
          rec.step.status = "done";
          rec.step.durationMs = Date.now() - rec.startedAt;
          rec.step.resultSummary = "duplicate call skipped";
          toolMessages[rec.idx] = makeErrorMessage(
            rec.call,
            "DUPLICATE_CALL",
            "Duplicate write operation skipped because an identical write is already included or executed in this turn.",
            rec.metric,
          );
          continue;
        }
        batchWriteSigs.add(normalizedSig);

        rec.step.approval = "pending";
        rec.metric.approval = "pending";
        pendingWrites.push({
          rec,
          normalizedArgs,
          sig,
          normalizedSig,
          item: {
            callId: rec.step.id,
            tool: rec.call.name,
            args: normalizedArgs,
            preview,
            selected: true,
          },
        });
      }

      input.onStepsChange(steps.map((s) => ({ ...s })));

      if (pendingWrites.length > 0) {
        if (input.isStopped()) {
          return buildOutcome(finalText, true);
        }

        const batch: AgentApprovalBatch = {
          batchId: `approval-${stepIdx}-${Date.now()}`,
          items: pendingWrites.map((entry) => entry.item),
        };
        const decision: AgentApprovalDecision = input.requestApproval
          ? await input.requestApproval(batch)
          : { cancelled: false, approvedIds: [] };

        if (decision.cancelled || input.isStopped()) {
          for (const entry of pendingWrites) {
            entry.rec.step.status = "error";
            entry.rec.step.error = getString("stopped");
            entry.rec.step.durationMs = Date.now() - entry.rec.startedAt;
          }
          input.onStepsChange(steps.map((s) => ({ ...s })));
          return buildOutcome(finalText, true);
        }

        const approvedSet = new Set(decision.approvedIds);
        const approvedEntries: typeof pendingWrites = [];

        for (const entry of pendingWrites) {
          if (approvedSet.has(entry.item.callId)) {
            entry.rec.step.approval = "approved";
            entry.rec.metric.approval = "approved";
            approvedEntries.push(entry);
          } else {
            rejectedSignatures.add(entry.sig);
            rejectedSignatures.add(entry.normalizedSig);
            entry.rec.step.approval = "rejected";
            entry.rec.metric.approval = "rejected";
            entry.rec.step.status = "done";
            entry.rec.step.durationMs = Date.now() - entry.rec.startedAt;
            entry.rec.step.resultSummary = "rejected by user";
            toolMessages[entry.rec.idx] = makeErrorMessage(
              entry.rec.call,
              "USER_REJECTED",
              "The user declined this write action. Do not retry it unless explicitly asked.",
              entry.rec.metric,
            );
          }
        }
        input.onStepsChange(steps.map((s) => ({ ...s })));
        emitContext("");

        // Execute approved writes sequentially to avoid Zotero SQLite write lock contention.
        for (const entry of approvedEntries) {
          if (input.isStopped()) {
            entry.rec.step.status = "error";
            entry.rec.step.error = getString("stopped");
            entry.rec.step.durationMs = Date.now() - entry.rec.startedAt;
            input.onStepsChange(steps.map((s) => ({ ...s })));
            return buildOutcome(finalText, true);
          }
          if (seenSignatures.has(entry.normalizedSig)) {
            entry.rec.step.status = "done";
            entry.rec.step.durationMs = Date.now() - entry.rec.startedAt;
            entry.rec.step.resultSummary = "duplicate call skipped";
            toolMessages[entry.rec.idx] = makeErrorMessage(
              entry.rec.call,
              "DUPLICATE_CALL",
              "Duplicate write operation skipped.",
              entry.rec.metric,
            );
            continue;
          }
          seenSignatures.add(entry.sig);
          seenSignatures.add(entry.normalizedSig);
          const execStartedAt = Date.now();
          const toolResult = await toolbox.execute(
            entry.rec.call.name,
            entry.normalizedArgs,
            { approved: true },
          );
          toolMessages[entry.rec.idx] = finalizeToolResult(
            entry.rec,
            toolResult,
            execStartedAt,
          );
        }
      }
    }

    if (input.isStopped()) {
      return buildOutcome(finalText, true);
    }

    for (const tm of toolMessages) {
      if (tm) loopMessages.push(tm);
    }
  }

  return buildOutcome(finalText, false);
}
