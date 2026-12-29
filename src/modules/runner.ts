import type {
  AgentApprovalBatch,
  AgentApprovalDecision,
} from "../utils/agentApproval";
import {
  isMultimodalUnsupportedError,
  type AgentStepSummary,
} from "../utils/agentLoop";
import {
  estimateMessagesTokens,
  estimateTokens,
  type LiveContextDetail,
  type TurnContextSnapshot,
} from "../utils/contextMetrics";
import { getString } from "../utils/locale";
import { DEFAULT_SYSTEM_PROMPT, type ResolvedConfig } from "../utils/config";
import {
  buildHistory,
  formatTurnContextReplayHeader,
  type TranslationInfo,
  type Turn,
} from "../utils/history";
import { splitTranslationSource } from "../utils/translation";
import type { TurnContextAnchor } from "../utils/workspaceScope";
import { runAgentTurn } from "./agent/runner";
import type { RenderedPrompt, Target } from "./context";
import { conversations } from "./conversations";
import { glossary, type GlossarySnapshot } from "./glossary";
import { streamChat, type Delta, type StreamResult } from "./llm";
import {
  readActiveConfig,
  readAgentMaxSteps,
  resolveAgentConfig,
  waitForConfigIdle,
} from "./settings";
import {
  reviewBlock,
  reviewPrompt,
  translationProfiles,
  withGlossary,
} from "./translation";

export type AskRequest = {
  target: Target;
  /**
   * Optional separate research-context target (resolved from pinned scope +
   * live active Zotero view) when storing turns inside a unified global session.
   */
  contextTarget?: Target;
  sessionId?: string;
  /** What the transcript shows for the question. */
  display: string;
  /** Run inside Glossa's multi-step read-only Agent loop with tool calling. */
  agent?: boolean;
  build: (target: Target, config: ResolvedConfig) => Promise<RenderedPrompt>;
};

type Run = {
  id: number;
  key: string;
  sessionId?: string;
  stopped: boolean;
  cancel?: () => void;
  stopListeners: Set<() => void>;
  approvalBatchId?: string;
  resolveApproval?: (decision: AgentApprovalDecision) => void;
};

type DraftPiece = { source: string; text: string };
type VerifiedResult = StreamResult & {
  pieces: DraftPiece[];
  /** The exact user prompts sent for this piece, for the local trace. */
  prompts: string[];
};
type ReviewOutcome =
  | { ok: true; text: string; prompts: string[] }
  | { ok: false; reason: "stopped" | "failed" };

/**
 * One question at a time, across all views. The answer streams into the
 * conversation store; views only render what the store holds.
 */
class Runner {
  private run?: Run;
  private nextRunId = 1;

  get busy() {
    return Boolean(this.run);
  }

  /** Resolves to whether an answer was kept. */
  async ask(request: AskRequest): Promise<boolean> {
    if (this.run) return false;
    const { target, display } = request;
    const effectiveTarget = request.contextTarget ?? target;
    const key = target.key;
    const run: Run = {
      id: this.nextRunId++,
      key,
      stopped: false,
      stopListeners: new Set(),
    };
    this.run = run;
    conversations.setBusy(key);

    try {
      if (typeof waitForConfigIdle === "function") {
        await waitForConfigIdle();
      }
      // One snapshot per question, taken after any in-flight profile switch
      // completes so URL and credentials never cross-wire.
      const config = request.agent
        ? resolveAgentConfig().config
        : readActiveConfig();
      const convo = await conversations.ensureLoaded(key, target.label);
      if (convo.storageError)
        throw new Error(getString("session-storage-error"));
      const session = request.sessionId
        ? convo.sessions.find((entry) => entry.id === request.sessionId)
        : conversations.active(key);
      if (!session || run.stopped) return false;
      run.sessionId = session.id;
      conversations.setBusy(key, session.id);
      conversations.startPending(
        key,
        session.id,
        display,
        effectiveTarget.turnContext,
      );
      const rendered = await request.build(effectiveTarget, config);
      if (run.stopped) {
        conversations.failPending(key, run.sessionId, getString("stopped"));
        return false;
      }
      if (rendered.translationRequest?.mode === "collaborative") {
        return await this.collaborative(
          run,
          key,
          session.id,
          display,
          rendered,
        );
      }
      const previousTurnContext = [...session.turns]
        .reverse()
        .find((t) => t.role === "user" && t.turnContext)?.turnContext;
      if (request.agent) {
        return await this.agent(
          run,
          key,
          session.id,
          display,
          effectiveTarget,
          rendered,
          config,
          session.turns,
          previousTurnContext,
        );
      }
      return await this.quick(
        run,
        key,
        session.id,
        display,
        rendered,
        config,
        session.turns,
        effectiveTarget.turnContext,
        previousTurnContext,
      );
    } catch (error: any) {
      conversations.failPending(
        key,
        run.sessionId,
        error?.message || String(error),
      );
      return false;
    } finally {
      if (this.run === run) {
        this.run = undefined;
        conversations.setBusy(undefined);
      }
      run.stopListeners.clear();
    }
  }

  /**
   * Review one committed assistant turn. The new answer is appended; the
   * original turn is left as it was. `turnIndex` indexes `session.turns`.
   */
  async reviewTranslation(request: {
    target: Target;
    sessionId: string;
    turnIndex: number;
  }): Promise<boolean> {
    if (this.run) return false;
    const { target, sessionId, turnIndex } = request;
    const key = target.key;
    const run: Run = {
      id: this.nextRunId++,
      key,
      sessionId,
      stopped: false,
      stopListeners: new Set(),
    };
    this.run = run;
    conversations.setBusy(key, sessionId);
    try {
      const convo = await conversations.ensureLoaded(key, target.label);
      if (convo.storageError)
        throw new Error(getString("session-storage-error"));
      const session = convo.sessions.find((entry) => entry.id === sessionId);
      if (!session || run.stopped) return false;
      const turn = session.turns[turnIndex];
      const info = turn?.translation;
      const block = reviewBlock(turn);
      const title = getString("translation-review-title");
      conversations.startPending(key, sessionId, title);
      conversations.setPendingStage(key, sessionId, "reviewing");
      if (block || !turn || !info) {
        conversations.failPending(
          key,
          sessionId,
          getString(block || "translation-source-unavailable"),
        );
        return false;
      }
      const { review } = translationProfiles("review");
      const gloss = await safeSnapshot();
      if (run.stopped) {
        conversations.failPending(
          key,
          sessionId,
          getString("translation-review-stopped"),
        );
        return false;
      }
      const reviewed = await streamReview(
        review,
        systemFor(review),
        [{ source: info.source, text: turn.content }],
        (delta) =>
          conversations.updatePending(
            key,
            sessionId,
            delta.text,
            delta.reasoning,
          ),
        bindCancel(run),
        () => run.stopped,
        gloss,
      );
      if (!reviewed.ok) {
        conversations.failPending(
          key,
          sessionId,
          getString(
            reviewed.reason === "stopped"
              ? "translation-review-stopped"
              : "translation-review-failed",
          ),
        );
        return false;
      }
      const sent = reviewed.prompts[0] ?? "";
      conversations.commitPending(
        key,
        sessionId,
        {
          role: "user",
          content: title,
          source: {
            text: sent.slice(0, 12000),
            truncated: sent.length > 12000,
          },
        },
        {
          role: "assistant",
          content: reviewed.text,
          translation: {
            mode: "review",
            source: info.source,
            ...(info.sourceTruncated ? { sourceTruncated: true } : {}),
            status: "reviewed",
            draft: turn.content,
            ...(info.translator ? { translator: info.translator } : {}),
            ...(review.model ? { reviewer: review.model } : {}),
          },
        },
      );
      return true;
    } catch (error: any) {
      conversations.failPending(
        key,
        sessionId,
        error?.message || String(error),
      );
      return false;
    } finally {
      if (this.run === run) {
        this.run = undefined;
        conversations.setBusy(undefined);
      }
      run.stopListeners.clear();
    }
  }

  stop() {
    if (!this.run) return;
    const run = this.run;
    run.stopped = true;
    const resolveApproval = run.resolveApproval;
    run.resolveApproval = undefined;
    run.approvalBatchId = undefined;
    resolveApproval?.({ cancelled: true });
    for (const listener of [...run.stopListeners]) {
      try {
        listener();
      } catch {
        // Ignore stop listener errors.
      }
    }
    run.stopListeners.clear();
    run.cancel?.();
  }

  /** Approve the selected write tool call IDs for the paused Agent batch. */
  submitApproval(approvedIds: string[], batchId: string) {
    const run = this.run;
    const resolve = run?.resolveApproval;
    if (!run || !resolve) return;
    if (!batchId || run.approvalBatchId !== batchId) return;
    run.resolveApproval = undefined;
    run.approvalBatchId = undefined;
    resolve({ cancelled: false, approvedIds });
  }

  /** Reject all write tool calls in the paused Agent batch (the turn continues). */
  rejectApproval(batchId: string) {
    this.submitApproval([], batchId);
  }

  /** The existing one-request path. Metadata is local and adds no request. */
  private async quick(
    run: Run,
    key: string,
    sessionId: string,
    display: string,
    rendered: RenderedPrompt,
    config: ResolvedConfig,
    turns: Turn[],
    turnContext?: TurnContextAnchor,
    previousTurnContext?: TurnContextAnchor,
  ): Promise<boolean> {
    const limit = config.chatNumber.enabled ? config.chatNumber.value : null;
    const system = systemFor(config);
    const onDelta = (delta: Delta) =>
      conversations.updatePending(key, sessionId, delta.text, delta.reasoning);
    const onCancelReady = bindCancel(run);
    const halted = () => run.stopped;
    const gloss = usesGlossary(rendered) ? await safeSnapshot() : undefined;
    const baseAsked =
      gloss && !rendered.translation
        ? withGlossary(
            rendered.prompt,
            gloss.match(rendered.translationRequest?.source || ""),
          )
        : rendered.prompt;
    // In cross-paper chat mode (non-translation), prefix current turn anchor
    // when available so switching papers stays grounded even without Agent mode.
    let asked = baseAsked;
    if (turnContext && !rendered.translation && !rendered.translationRequest) {
      const header =
        typeof formatTurnContextReplayHeader === "function"
          ? formatTurnContextReplayHeader(
              turnContext,
              turns.filter((t) => t.role === "user").length + 1,
            )
          : "";
      const prevActive = previousTurnContext?.activeItem;
      const curActive = turnContext.activeItem;
      const switched =
        prevActive &&
        curActive &&
        (prevActive.libraryID !== curActive.libraryID ||
          prevActive.itemKey !== curActive.itemKey)
          ? `[Note: user switched active paper from "${prevActive.title}" (${prevActive.libraryID}/${prevActive.itemKey}) to "${curActive.title}" (${curActive.libraryID}/${curActive.itemKey}); earlier answers were about the previous paper.]\n`
          : "";
      if (header) {
        asked = `${switched}${header}\n${baseAsked}`;
      }
    }
    if (halted()) {
      conversations.failPending(key, sessionId, getString("stopped"));
      return false;
    }
    const verified = rendered.translation
      ? await streamVerifiedTranslation(
          config,
          system,
          rendered.translation,
          onDelta,
          onCancelReady,
          halted,
          gloss,
        )
      : undefined;
    const history = buildHistory(turns, asked, limit);
    if (rendered.images?.length && history.length) {
      const last = history[history.length - 1];
      if (last.role === "user") {
        history[history.length - 1] = { ...last, images: rendered.images };
      }
    }
    const systemTokens = estimateTokens(system);
    const priorHistory = history.slice(0, -1);
    const currentUserMsg = history[history.length - 1];
    const historyTokens = estimateMessagesTokens(priorHistory);
    const userTokens = currentUserMsg
      ? estimateMessagesTokens([currentUserMsg])
      : 0;
    const userImages = rendered.images?.length || 0;
    const baseSnapshot: TurnContextSnapshot = {
      mode: rendered.translationRequest ? "translation" : "chat",
      model: config.model,
      protocol: config.protocol,
      systemTokens,
      toolsTokens: 0,
      toolCount: 0,
      historyTokens,
      historyTurnsIncluded: priorHistory.length,
      historyTurnsTotal: turns.length,
      userTokens,
      userImages,
      toolLoopTokens: 0,
      assistantTokens: 0,
      reasoningTokens: 0,
      peakInputTokens: systemTokens + historyTokens + userTokens,
    };
    const baseDetail: LiveContextDetail = {
      systemPromptPreview: system.slice(0, 8000),
      toolBreakdown: [],
      rounds: [],
    };
    conversations.updatePendingContext(
      key,
      sessionId,
      baseSnapshot,
      baseDetail,
    );
    let result: StreamResult;
    if (verified) {
      result = verified;
    } else {
      try {
        result = await streamChat(
          config,
          [{ role: "system", content: system }, ...history],
          onDelta,
          onCancelReady,
        );
      } catch (error: any) {
        const msg = error?.message || String(error);
        if (
          !rendered.images?.length ||
          !rendered.imageFallbackPrompt ||
          halted() ||
          !isMultimodalUnsupportedError(msg)
        ) {
          throw error;
        }
        // Text-only models reject multimodal content parts; retry seamlessly
        // using the position map's clean LaTeX/caption text when available.
        ztoolkit.log(
          "[Glossa] multimodal request rejected, retrying with text fallback",
          error,
        );
        const fallbackHistory = buildHistory(
          turns,
          rendered.imageFallbackPrompt,
          limit,
        );
        result = await streamChat(
          config,
          [{ role: "system", content: system }, ...fallbackHistory],
          onDelta,
          onCancelReady,
        );
      }
    }
    if (!result.text) {
      conversations.failPending(
        key,
        sessionId,
        getString(result.aborted || halted() ? "stopped" : "empty-reply"),
      );
      return false;
    }
    const note =
      result.aborted || halted()
        ? getString("stopped")
        : result.incomplete
          ? getString("incomplete", { args: { reason: result.incomplete } })
          : "";
    const request = rendered.translationRequest;
    const translation: TranslationInfo | undefined =
      request?.mode === "quick"
        ? {
            mode: "quick",
            source: request.source,
            status:
              result.aborted || halted() || result.incomplete
                ? "incomplete"
                : "draft",
            ...(config.model ? { translator: config.model } : {}),
          }
        : undefined;
    const finalSnapshot: TurnContextSnapshot = {
      ...baseSnapshot,
      assistantTokens: estimateTokens(result.text),
      reasoningTokens: estimateTokens(result.reasoning),
      peakInputTokens: Math.max(
        baseSnapshot.peakInputTokens,
        result.usage?.inputTokens ?? 0,
      ),
      ...(result.usage
        ? { lastUsage: result.usage, totalUsage: result.usage }
        : {}),
    };
    this.commit(key, sessionId, display, rendered, {
      content: result.text,
      note,
      reasoning: result.reasoning,
      translation,
      contextSnapshot: finalSnapshot,
      ...(turnContext ? { turnContext } : {}),
      tracePrompt:
        verified && verified.prompts.length
          ? verified.prompts.join("\n\n")
          : asked,
    });
    return true;
  }

  /**
   * Draft with profile A, then review with profile B. A failed or stopped
   * review keeps the complete draft and never stores a partial review.
   */
  private async collaborative(
    run: Run,
    key: string,
    sessionId: string,
    display: string,
    rendered: RenderedPrompt,
  ): Promise<boolean> {
    const request = rendered.translationRequest;
    if (
      !request ||
      request.mode !== "collaborative" ||
      !request.source.trim()
    ) {
      conversations.failPending(
        key,
        sessionId,
        getString("translation-source-unavailable"),
      );
      return false;
    }
    const { draft, review } = translationProfiles("collaborative");
    const gloss = await safeSnapshot();
    const asked = rendered.translation
      ? rendered.prompt
      : gloss
        ? withGlossary(rendered.prompt, gloss.match(request.source))
        : rendered.prompt;
    if (run.stopped) {
      conversations.failPending(key, sessionId, getString("stopped"));
      return false;
    }
    const onDelta = (delta: Delta) =>
      conversations.updatePending(key, sessionId, delta.text, delta.reasoning);
    const onCancelReady = bindCancel(run);
    const stopped = () => run.stopped;
    conversations.setPendingStage(key, sessionId, "translating");

    // What was actually sent, for the local trace. The verified path may send
    // one prompt per piece, each with its own glossary hits.
    let tracePrompt = asked;
    let draftText: string;
    let pieces: DraftPiece[];
    if (rendered.translation) {
      const drafted = await streamVerifiedTranslation(
        draft,
        systemFor(draft),
        rendered.translation,
        onDelta,
        onCancelReady,
        stopped,
        gloss,
      );
      if (!drafted.text) {
        conversations.failPending(
          key,
          sessionId,
          getString(drafted.aborted ? "stopped" : "empty-reply"),
        );
        return false;
      }
      if (drafted.prompts.length) tracePrompt = drafted.prompts.join("\n\n");
      const complete =
        !drafted.aborted &&
        !drafted.incomplete &&
        coversSource(rendered.translation.source, drafted.pieces);
      if (!complete) {
        this.commit(key, sessionId, display, rendered, {
          content: drafted.text,
          translation: draftInfo(request.source, draft.model, "incomplete"),
          tracePrompt,
        });
        return true;
      }
      draftText = drafted.text;
      pieces = drafted.pieces;
    } else {
      const drafted = await streamChat(
        draft,
        [
          { role: "system", content: systemFor(draft) },
          { role: "user", content: asked },
        ],
        onDelta,
        onCancelReady,
      );
      if (!drafted.text) {
        conversations.failPending(
          key,
          sessionId,
          getString(drafted.aborted ? "stopped" : "empty-reply"),
        );
        return false;
      }
      if (drafted.aborted || drafted.incomplete) {
        this.commit(key, sessionId, display, rendered, {
          content: drafted.text,
          translation: draftInfo(request.source, draft.model, "incomplete"),
          tracePrompt,
        });
        return true;
      }
      draftText = drafted.text;
      pieces = [{ source: request.source, text: drafted.text }];
    }

    if (stopped()) {
      this.commit(key, sessionId, display, rendered, {
        content: draftText,
        translation: keptDraft(request.source, draft.model, "stopped"),
        tracePrompt,
      });
      return true;
    }

    conversations.setPendingStage(key, sessionId, "reviewing");
    const reviewed = await streamReview(
      review,
      systemFor(review),
      pieces,
      onDelta,
      onCancelReady,
      stopped,
      gloss,
    );
    if (!reviewed.ok) {
      this.commit(key, sessionId, display, rendered, {
        content: draftText,
        translation: keptDraft(
          request.source,
          draft.model,
          reviewed.reason === "stopped" ? "stopped" : "review-failed",
          review.model,
        ),
        tracePrompt,
      });
      return true;
    }
    if (reviewed.prompts.length) {
      tracePrompt = [tracePrompt, reviewed.prompts.join("\n\n")].join("\n\n");
    }
    this.commit(key, sessionId, display, rendered, {
      content: reviewed.text,
      translation: {
        mode: "collaborative",
        source: request.source,
        status: "reviewed",
        draft: draftText,
        ...(draft.model ? { translator: draft.model } : {}),
        ...(review.model ? { reviewer: review.model } : {}),
      },
      tracePrompt,
    });
    return true;
  }

  /** Built-in Agent path: multi-step tool calling with inline write approval. */
  private async agent(
    run: Run,
    key: string,
    sessionId: string,
    display: string,
    target: Target,
    rendered: RenderedPrompt,
    config: ResolvedConfig,
    turns: Turn[],
    previousTurnContext?: TurnContextAnchor,
  ): Promise<boolean> {
    const halted = () => run.stopped;
    const isActiveRun = () => this.run === run && !run.stopped;
    const onStop = (listener: () => void) => {
      if (run.stopped) {
        listener();
        return () => {};
      }
      run.stopListeners.add(listener);
      return () => {
        run.stopListeners.delete(listener);
      };
    };
    const outcome = await runAgentTurn({
      config,
      target,
      turns,
      userPrompt: rendered.prompt,
      userImages: rendered.images,
      previousTurnContext,
      maxSteps: readAgentMaxSteps(),
      onDelta: (delta) => {
        if (!isActiveRun()) return;
        conversations.updatePending(
          key,
          sessionId,
          delta.text,
          delta.reasoning,
        );
      },
      onResetText: () => {
        if (!isActiveRun()) return;
        conversations.resetPendingText(key, sessionId);
      },
      onStepsChange: (steps) => {
        if (!isActiveRun()) return;
        conversations.updatePendingSteps(key, sessionId, steps);
      },
      onContextChange: (snapshot, detail) => {
        if (!isActiveRun()) return;
        conversations.updatePendingContext(key, sessionId, snapshot, detail);
      },
      requestApproval: (batch: AgentApprovalBatch) => {
        if (run.stopped) return Promise.resolve({ cancelled: true });
        run.approvalBatchId = batch.batchId;
        conversations.setPendingApproval(key, sessionId, batch);
        return new Promise<AgentApprovalDecision>((resolve) => {
          run.resolveApproval = (decision) => {
            run.approvalBatchId = undefined;
            conversations.setPendingApproval(key, sessionId, undefined);
            resolve(decision);
          };
          if (run.stopped && run.resolveApproval) {
            const fn = run.resolveApproval;
            run.resolveApproval = undefined;
            run.approvalBatchId = undefined;
            fn({ cancelled: true });
          }
        });
      },
      onCancelReady: bindCancel(run),
      onStop,
      isStopped: halted,
    });
    const turnContext = outcome.resolvedTurnContext ?? target.turnContext;
    if (!outcome.text) {
      const hasExecutedWrite = outcome.steps.some(
        (s) => s.write && s.approval === "approved" && s.status === "done",
      );
      if (hasExecutedWrite) {
        this.commit(key, sessionId, display, rendered, {
          content: getString(
            outcome.aborted || halted() ? "stopped" : "empty-reply",
          ),
          reasoning: outcome.reasoning,
          agentSteps: outcome.steps,
          contextSnapshot: outcome.contextSnapshot,
          turnContext,
          tracePrompt: outcome.sentUserPrompt,
        });
        return true;
      }
      conversations.failPending(
        key,
        sessionId,
        getString(outcome.aborted || halted() ? "stopped" : "empty-reply"),
      );
      return false;
    }
    const note =
      outcome.aborted || halted()
        ? getString("stopped")
        : outcome.incomplete
          ? getString("incomplete", { args: { reason: outcome.incomplete } })
          : "";
    this.commit(key, sessionId, display, rendered, {
      content: outcome.text,
      note,
      reasoning: outcome.reasoning,
      agentSteps: outcome.steps,
      contextSnapshot: outcome.contextSnapshot,
      turnContext,
      tracePrompt: outcome.sentUserPrompt,
    });
    return true;
  }

  private commit(
    key: string,
    sessionId: string,
    display: string,
    rendered: RenderedPrompt,
    answer: {
      content: string;
      note?: string;
      reasoning?: string;
      translation?: TranslationInfo;
      agentSteps?: AgentStepSummary[];
      contextSnapshot?: TurnContextSnapshot;
      turnContext?: TurnContextAnchor;
      /** The user prompt actually sent, when glossary or turn context was added. */
      tracePrompt?: string;
    },
  ) {
    const prompt = answer.tracePrompt || rendered.prompt;
    conversations.commitPending(
      key,
      sessionId,
      {
        role: "user",
        content: rendered.compact,
        ...(display === rendered.compact ? {} : { display }),
        ...(answer.turnContext ? { turnContext: answer.turnContext } : {}),
        ...(prompt === display
          ? {}
          : {
              source: {
                text: prompt.slice(0, 12000),
                truncated: prompt.length > 12000,
              },
            }),
      },
      {
        role: "assistant",
        content: answer.content,
        ...(answer.note
          ? { display: `${answer.content}\n\n*${answer.note}*` }
          : {}),
        ...(answer.reasoning ? { reasoning: answer.reasoning } : {}),
        ...(answer.translation ? { translation: answer.translation } : {}),
        ...(answer.agentSteps?.length ? { agentSteps: answer.agentSteps } : {}),
        ...(answer.contextSnapshot
          ? { contextSnapshot: answer.contextSnapshot }
          : {}),
      },
    );
  }
}

function systemFor(config: ResolvedConfig) {
  return config.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT;
}

function usesGlossary(rendered: RenderedPrompt) {
  return Boolean(rendered.translationRequest || rendered.translation);
}

/**
 * The glossary is optional context. A damaged or locked file is logged, the
 * manager still reports it, and this answer runs without terms instead of
 * failing the translation.
 */
async function safeSnapshot(): Promise<GlossarySnapshot | undefined> {
  try {
    return await glossary.snapshot();
  } catch (error) {
    ztoolkit.log("[Glossa] glossary unavailable for this answer", error);
    return undefined;
  }
}

function draftInfo(
  source: string,
  model: string,
  status: "incomplete",
): TranslationInfo {
  return {
    mode: "collaborative",
    source,
    status,
    ...(model ? { translator: model } : {}),
  };
}

function bindCancel(run: Run) {
  return (cancel: () => void) => {
    run.cancel = cancel;
    if (run.stopped) cancel();
  };
}

function keptDraft(
  source: string,
  model: string,
  status: "stopped" | "review-failed",
  reviewer = "",
): TranslationInfo {
  return {
    mode: "collaborative",
    source,
    status,
    ...(model ? { translator: model } : {}),
    ...(reviewer ? { reviewer } : {}),
    warning: getString(
      status === "stopped"
        ? "translation-review-stopped"
        : "translation-review-failed",
    ),
  };
}

function coversSource(source: string, pieces: DraftPiece[]) {
  const letters = (value: string) => value.replace(/\s+/g, "");
  return (
    letters(pieces.map((piece) => piece.source).join("")) === letters(source)
  );
}

const TRANSLATION_END = "[[GLOSSA_TRANSLATION_END]]";

function joinText(a: string, b: string) {
  return a && b ? `${a}\n\n${b}` : a || b;
}

function withoutMarker(text: string) {
  return text.split(TRANSLATION_END, 1)[0].trimEnd();
}

function markerPrompt(prompt: string) {
  return (
    prompt +
    `\n\n请在译文末尾单独输出结束标记 ${TRANSLATION_END}，用于核对译文完整；标记不会展示给读者。`
  );
}

/** A provider may stop mid-sentence without reporting a token limit. A marker
 * verifies each piece; an unfinished piece is retried at a smaller size. */
async function streamVerifiedTranslation(
  config: ResolvedConfig,
  system: string,
  translation: NonNullable<RenderedPrompt["translation"]>,
  onDelta: (delta: Delta) => void,
  onCancelReady: (cancel: () => void) => void,
  stopped: () => boolean,
  gloss?: GlossarySnapshot,
): Promise<VerifiedResult> {
  const sendPiece = async (
    source: string,
    depth: number,
    before: string,
    beforeReasoning: string,
  ): Promise<VerifiedResult> => {
    if (stopped()) {
      return {
        text: "",
        reasoning: "",
        toolCalls: [],
        thinkingBlocks: [],
        aborted: true,
        incomplete: "",
        pieces: [],
        prompts: [],
      };
    }
    const prompt = await translation.promptFor(source);
    if (stopped()) {
      return {
        text: "",
        reasoning: "",
        toolCalls: [],
        thinkingBlocks: [],
        aborted: true,
        incomplete: "",
        pieces: [],
        prompts: [],
      };
    }
    const asked = gloss ? withGlossary(prompt, gloss.match(source)) : prompt;
    const sent = markerPrompt(asked);
    const result = await streamChat(
      config,
      [
        { role: "system", content: system },
        { role: "user", content: sent },
      ],
      (delta) =>
        onDelta({
          text: joinText(before, withoutMarker(delta.text)),
          reasoning: joinText(beforeReasoning, delta.reasoning),
        }),
      onCancelReady,
    );
    if (result.aborted || stopped()) {
      return {
        ...result,
        text: withoutMarker(result.text),
        aborted: true,
        pieces: [],
        prompts: [sent],
      };
    }
    if (!result.incomplete && result.text.includes(TRANSLATION_END)) {
      const text = withoutMarker(result.text);
      return {
        ...result,
        text,
        pieces: text ? [{ source, text }] : [],
        prompts: [sent],
      };
    }
    if (depth >= 3 || source.length < 250) {
      throw new Error(getString("translation-incomplete"));
    }
    const halves = splitTranslationSource(source, Math.ceil(source.length / 2));
    if (halves.length < 2) throw new Error(getString("translation-incomplete"));
    // Remove the unfinished attempt before showing the smaller retries.
    onDelta({ text: before, reasoning: beforeReasoning });
    let text = "";
    let reasoning = "";
    let pieces: DraftPiece[] = [];
    const prompts = [sent];
    for (const half of halves) {
      const part = await sendPiece(
        half,
        depth + 1,
        joinText(before, text),
        joinText(beforeReasoning, reasoning),
      );
      text = joinText(text, part.text);
      reasoning = joinText(reasoning, part.reasoning);
      pieces = pieces.concat(part.pieces);
      prompts.push(...part.prompts);
      if (part.aborted) return { ...part, text, reasoning, pieces, prompts };
    }
    return {
      text,
      reasoning,
      toolCalls: [],
      thinkingBlocks: [],
      aborted: false,
      incomplete: "",
      pieces,
      prompts,
    };
  };

  let text = "";
  let reasoning = "";
  let pieces: DraftPiece[] = [];
  let prompts: string[] = [];
  for (const source of splitTranslationSource(translation.source)) {
    const part = await sendPiece(source, 0, text, reasoning);
    text = joinText(text, part.text);
    reasoning = joinText(reasoning, part.reasoning);
    pieces = pieces.concat(part.pieces);
    prompts = prompts.concat(part.prompts);
    if (part.aborted) return { ...part, text, reasoning, pieces, prompts };
  }
  return {
    text,
    reasoning,
    toolCalls: [],
    thinkingBlocks: [],
    aborted: false,
    incomplete: "",
    pieces,
    prompts,
  };
}

/** One review of each drafted piece. A missing end marker is retried once
 * at the same size; the piece is never split apart from its draft. */
async function streamReview(
  config: ResolvedConfig,
  system: string,
  pairs: DraftPiece[],
  onDelta: (delta: Delta) => void,
  onCancelReady: (cancel: () => void) => void,
  stopped: () => boolean,
  gloss?: GlossarySnapshot,
): Promise<ReviewOutcome> {
  let done = "";
  const prompts: string[] = [];
  let previous: { source: string; translation: string } | undefined;
  for (const pair of pairs) {
    if (stopped()) return { ok: false, reason: "stopped" };
    const body = reviewPrompt(pair.source, pair.text, previous);
    const prompt = markerPrompt(
      gloss ? withGlossary(body, gloss.match(pair.source)) : body,
    );
    let accepted = "";
    for (let attempt = 0; attempt < 2 && !accepted; attempt++) {
      if (stopped()) return { ok: false, reason: "stopped" };
      let result: StreamResult;
      try {
        prompts.push(prompt);
        result = await streamChat(
          config,
          [
            { role: "system", content: system },
            { role: "user", content: prompt },
          ],
          (delta) =>
            onDelta({
              text: joinText(done, withoutMarker(delta.text)),
              reasoning: delta.reasoning,
            }),
          onCancelReady,
        );
      } catch (error) {
        ztoolkit.log("[Glossa] review request failed", error);
        if (stopped()) return { ok: false, reason: "stopped" };
        return { ok: false, reason: "failed" };
      }
      if (result.aborted || stopped()) return { ok: false, reason: "stopped" };
      const cleaned = withoutMarker(result.text);
      if (
        !result.incomplete &&
        result.text.includes(TRANSLATION_END) &&
        cleaned
      ) {
        accepted = cleaned;
      }
    }
    if (!accepted) return { ok: false, reason: "failed" };
    done = joinText(done, accepted);
    previous = { source: pair.source, translation: accepted };
    onDelta({ text: done, reasoning: "" });
  }
  return done
    ? { ok: true, text: done, prompts }
    : { ok: false, reason: "failed" };
}

export type PopupTranslationPiece = { source: string; text: string };

export type PopupTranslationResult = {
  ok: boolean;
  text: string;
  pieces: PopupTranslationPiece[];
  model?: string;
  aborted?: boolean;
  error?: string;
};

/**
 * Standalone streaming translation for the floating reader popup card.
 * Reuses the active model, local glossary, paragraph splitting, and end-marker
 * verification without writing to sidebar conversation history or blocking
 * `runner.busy`.
 */
export async function streamPopupTranslation(options: {
  source: string;
  promptFor: (piece: string, config: ResolvedConfig) => Promise<string>;
  verifyComplete?: boolean;
  onDelta: (text: string) => void;
  onCancelReady: (cancel: () => void) => void;
  stopped: () => boolean;
}): Promise<PopupTranslationResult> {
  if (typeof waitForConfigIdle === "function") {
    await waitForConfigIdle();
  }
  const config = readActiveConfig();
  const system = systemFor(config);
  const gloss = await safeSnapshot();
  if (options.stopped()) {
    return { ok: false, text: "", pieces: [], aborted: true };
  }
  const useVerified =
    Boolean(options.verifyComplete) || options.source.length > 800;
  try {
    if (useVerified) {
      const result = await streamVerifiedTranslation(
        config,
        system,
        {
          source: options.source,
          promptFor: (piece) => options.promptFor(piece, config),
        },
        (delta) => options.onDelta(delta.text),
        options.onCancelReady,
        options.stopped,
        gloss,
      );
      if (result.aborted || options.stopped()) {
        return {
          ok: false,
          text: result.text,
          pieces: result.pieces,
          model: config.model || undefined,
          aborted: true,
        };
      }
      if (!result.text.trim()) {
        return {
          ok: false,
          text: "",
          pieces: [],
          model: config.model || undefined,
          error: getString("translate-popup-empty"),
        };
      }
      return {
        ok: true,
        text: result.text,
        pieces: result.pieces.length
          ? result.pieces
          : [{ source: options.source, text: result.text }],
        model: config.model || undefined,
      };
    }

    const basePrompt = await options.promptFor(options.source, config);
    if (options.stopped()) {
      return { ok: false, text: "", pieces: [], aborted: true };
    }
    const asked = gloss
      ? withGlossary(basePrompt, gloss.match(options.source))
      : basePrompt;
    const result = await streamChat(
      config,
      [
        { role: "system", content: system },
        { role: "user", content: asked },
      ],
      (delta) => options.onDelta(delta.text),
      options.onCancelReady,
    );
    if (result.aborted || options.stopped()) {
      return {
        ok: false,
        text: result.text,
        pieces: [],
        model: config.model || undefined,
        aborted: true,
      };
    }
    if (!result.text.trim()) {
      return {
        ok: false,
        text: "",
        pieces: [],
        model: config.model || undefined,
        error: getString("translate-popup-empty"),
      };
    }
    return {
      ok: true,
      text: result.text,
      pieces: [{ source: options.source, text: result.text }],
      model: config.model || undefined,
    };
  } catch (error: any) {
    if (options.stopped()) {
      return { ok: false, text: "", pieces: [], aborted: true };
    }
    return {
      ok: false,
      text: "",
      pieces: [],
      model: config.model || undefined,
      error: error?.message || String(error),
    };
  }
}

/**
 * Optional second-pass review inside the floating translation popup using the
 * user's configured review profile + glossary.
 */
export async function streamPopupReview(options: {
  pieces: PopupTranslationPiece[];
  onDelta: (text: string) => void;
  onCancelReady: (cancel: () => void) => void;
  stopped: () => boolean;
}): Promise<{
  ok: boolean;
  text: string;
  model?: string;
  aborted?: boolean;
  error?: string;
}> {
  try {
    if (typeof waitForConfigIdle === "function") {
      await waitForConfigIdle();
    }
    const { review } = translationProfiles("review");
    const gloss = await safeSnapshot();
    if (options.stopped()) return { ok: false, text: "", aborted: true };
    const outcome = await streamReview(
      review,
      systemFor(review),
      options.pieces,
      (delta) => options.onDelta(delta.text),
      options.onCancelReady,
      options.stopped,
      gloss,
    );
    if (!outcome.ok) {
      return {
        ok: false,
        text: "",
        model: review.model || undefined,
        aborted: outcome.reason === "stopped",
        error: getString(
          outcome.reason === "stopped"
            ? "translation-review-stopped"
            : "translation-review-failed",
        ),
      };
    }
    return {
      ok: true,
      text: outcome.text,
      model: review.model || undefined,
    };
  } catch (error: any) {
    if (options.stopped()) return { ok: false, text: "", aborted: true };
    return {
      ok: false,
      text: "",
      error: error?.message || String(error),
    };
  }
}

export const runner = new Runner();
