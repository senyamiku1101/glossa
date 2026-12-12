/**
 * Verification for Glossa built-in Agent core utilities and execution loop:
 * - `src/utils/bodySearch.ts` (page + heading anchors, multi-query, regex, raw PDF fallback)
 * - `src/utils/referenceMatch.ts` (DOI, arXiv, ISBN, exact/fuzzy title, OCR typo, uncertain, raw)
 * - `src/utils/agentLoop.ts` (truncation, summaries, glossa:// links, Zotero Note conversion)
 * - `src/modules/agent/runner.ts` (multi-step tool loop, parallel execution, duplicate-call guard,
 *   maxSteps synthesis, multimodal fallback, unsupported-tools error)
 */
/* global URL, console, setTimeout */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

async function loadCjs(path, imports = {}, globals = {}) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const module = { exports: {} };
  runInNewContext(outputText, {
    module,
    exports: module.exports,
    require: (id) => {
      if (id in imports) return imports[id];
      throw new Error(`Unmocked import "${id}" in ${path}`);
    },
    URL,
    console,
    ...globals,
  });
  return module.exports;
}

const bodySearch = await loadCjs("src/utils/bodySearch.ts");
const referenceMatch = await loadCjs("src/utils/referenceMatch.ts");
const agentLoop = await loadCjs("src/utils/agentLoop.ts");
const agentApproval = await loadCjs("src/utils/agentApproval.ts", {
  "./agentLoop": agentLoop,
});
const workspaceScope = await loadCjs("src/utils/workspaceScope.ts");
const historyMod = await loadCjs("src/utils/history.ts");
const contextMetrics = await loadCjs("src/utils/contextMetrics.ts");
const configMod = await loadCjs("src/utils/config.ts");
const mcpProtocolMod = await loadCjs("src/utils/mcpProtocol.ts");

// =========================================================================
// 1. bodySearch.ts: intra-paper search with page & section heading anchors
// =========================================================================
{
  const md = [
    "<!-- page 1 -->",
    "# 1 Introduction",
    "This paper investigates the FW-H integral surface placement for aeroacoustic noise prediction.",
    "```python",
    "# Fake heading inside code block",
    "```",
    "",
    "<!-- page 2 -->",
    "## 2.1 Governing Equations",
    "A buffer zone surrounds the computational domain to damp spurious acoustic reflections.",
    "",
    "The FW-H formulation integrates pressure fluctuations over a permeable surface inside the buffer zone.",
    "",
    "<!-- page 4 -->",
    "## 3.2 Numerical Results",
    "Fig. 10 shows the buffer zone radius and FW-H surface sensitivity at Mach 0.4.",
  ].join("\n");

  const anyRes = bodySearch.searchPaperBody(md, {
    queries: ["FW-H", "buffer zone"],
    mode: "any",
  });
  assert.equal(anyRes.pageCount, 4);
  assert.deepEqual(
    JSON.parse(JSON.stringify(anyRes.pagesWithMatches)),
    [1, 2, 4],
  );
  assert.equal(anyRes.hits[0].page, 1);
  assert.equal(anyRes.hits[0].heading, "1 Introduction");
  assert.equal(anyRes.hits[1].page, 2);
  assert.equal(anyRes.hits[1].heading, "2.1 Governing Equations");
  assert.equal(anyRes.hits[anyRes.hits.length - 1].page, 4);
  assert.equal(
    anyRes.hits[anyRes.hits.length - 1].heading,
    "3.2 Numerical Results",
  );

  // `all` mode requires both terms in the same paragraph
  const allRes = bodySearch.searchPaperBody(md, {
    queries: ["FW-H", "buffer zone"],
    mode: "all",
  });
  assert.equal(allRes.totalMatches, 2); // page 2 para 2 + page 4 para 1
  assert.deepEqual(JSON.parse(JSON.stringify(allRes.pagesWithMatches)), [2, 4]);

  // Regex + page filter
  const reRes = bodySearch.searchPaperBody(md, {
    queries: ["Mach\\s+0\\.\\d"],
    regex: true,
    pageStart: 3,
    pageEnd: 4,
  });
  assert.equal(reRes.totalMatches, 1);
  assert.equal(reRes.hits[0].page, 4);

  // Raw PDF form-feed page slicing and tail extraction
  const rawPdf = [
    "Page 1 abstract text",
    "Page 2 methods text",
    "Page 3 results text",
    "References\n[1] Ffowcs Williams & Hawkings 1969",
  ].join("\f");
  const rawSearch = bodySearch.searchPaperBody(rawPdf, {
    queries: ["Ffowcs Williams"],
  });
  assert.equal(rawSearch.pageCount, 4);
  assert.equal(rawSearch.hits[0].page, 4);

  const tail = bodySearch.sliceRawPdfText(rawPdf, {
    tail: true,
    maxChars: 120,
  });
  assert.ok(tail.text.includes("References"));
  assert.equal(tail.pageCount, 4);
}

// =========================================================================
// 2. referenceMatch.ts: batch reference-to-library matching
// =========================================================================
{
  const library = [
    {
      itemKey: "LIB00001",
      libraryID: 1,
      title: "Sound generation by turbulence and surfaces in arbitrary motion",
      creators: ["Ffowcs Williams, J. E.", "Hawkings, D. L."],
      year: 1969,
      doi: "10.1098/rsta.1969.0031",
    },
    {
      itemKey: "LIB00002",
      libraryID: 1,
      title: "Attention Is All You Need",
      creators: ["Vaswani, Ashish", "Shazeer, Noam"],
      year: 2017,
      url: "https://arxiv.org/abs/1706.03762",
    },
    {
      itemKey: "LIB00003",
      libraryID: 1,
      title:
        "Aero-Acoustic Noise Prediction of High-Bypass Turbofan Inlets Using Permeable Surfaces",
      creators: ["Zhang, Wei", "Li, Ming"],
      year: 2023,
    },
    {
      itemKey: "LIB00004",
      libraryID: 1,
      title:
        "Large-Eddy Simulation of Trailing-Edge Serration Noise Reduction in Axial Fans",
      creators: ["Chen, Hao", "Wang, Lei"],
      year: 2021,
    },
  ];

  const refs = [
    // 1. Exact DOI with URL prefix and trailing dot
    {
      refId: "[1]",
      title: "Sound generation by turbulence",
      doi: "https://doi.org/10.1098/RSTA.1969.0031.",
      year: 1969,
    },
    // 2. Exact arXiv ID with version suffix inside raw
    {
      refId: "[2]",
      raw: "A. Vaswani et al., Attention is all you need, arXiv:1706.03762v7 (2017).",
    },
    // 3. Fuzzy title with hyphen drop + OCR typo + author/year match
    {
      refId: "[3]",
      title:
        "Aeroacoustic Noise Prediction of High Bypass Turbofan Inlets Using Permeable Surface",
      authors: "W. Zhang, M. Li",
      year: "2023",
    },
    // 4. Raw unparsed string without DOI
    {
      refId: "[4]",
      raw: "H. Chen and L. Wang (2021). Large-Eddy Simulation of Trailing-Edge Serration Noise Reduction in Axial Fans. J. Sound Vib.",
    },
    // 5. Clearly not in library
    {
      refId: "[5]",
      title: "Quantum Gravity in Five-Dimensional Anti-de Sitter Space",
      authors: "A. Unrelated",
      year: 2025,
      doi: "10.9999/not-in-library.1234",
    },
  ];

  const batch = referenceMatch.matchReferencesBatch(refs, library);
  assert.equal(batch.summary.total, 5);
  assert.equal(batch.summary.matchedCount, 4);
  assert.equal(batch.summary.unmatchedCount, 1);
  assert.equal(batch.results[0].confidence, "exact-doi");
  assert.equal(batch.results[0].match.itemKey, "LIB00001");
  assert.equal(batch.results[0].match.link, "glossa://item/1/LIB00001");
  assert.equal(batch.results[1].confidence, "exact-id");
  assert.equal(batch.results[1].match.itemKey, "LIB00002");
  assert.equal(batch.results[2].matched, true);
  assert.equal(batch.results[2].match.itemKey, "LIB00003");
  assert.equal(batch.results[3].matched, true);
  assert.equal(batch.results[3].match.itemKey, "LIB00004");
  assert.equal(batch.results[4].matched, false);
  assert.equal(batch.results[4].confidence, "none");
}

// =========================================================================
// 3. agentLoop.ts: links, Zotero Note conversion, summaries & guards
// =========================================================================
{
  assert.deepEqual(
    JSON.parse(JSON.stringify(agentLoop.parseGlossaLink("glossa://page/7"))),
    { kind: "page", page: 7 },
  );
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        agentLoop.parseGlossaLink("glossa://item/1/ABCD1234?page=4"),
      ),
    ),
    { kind: "item", libraryID: 1, itemKey: "ABCD1234", page: 4 },
  );
  assert.equal(agentLoop.parseGlossaLink("javascript:alert(1)"), undefined);
  assert.equal(agentLoop.parseGlossaLink("https://example.com"), undefined);

  const noteMd = agentLoop.convertGlossaLinksForZoteroNote(
    "See [p.7](glossa://page/7) and [Smith 2022](glossa://item/1/ABCD1234?page=2).",
  );
  assert.equal(
    noteMd,
    "See p.7 and [Smith 2022](zotero://select/library/items/ABCD1234).",
  );

  assert.equal(
    agentLoop.callSignature("body_search", { b: 2, a: 1 }),
    agentLoop.callSignature("body_search", { a: 1, b: 2 }),
  );
  assert.equal(
    agentLoop.isToolsUnsupportedError(
      "HTTP 400: Invalid parameter: tools are not supported by this model",
    ),
    true,
  );
  assert.equal(
    agentLoop.isToolsUnsupportedError("HTTP 500: Internal Error"),
    false,
  );

  const trunc = agentLoop.truncateToolOutput("x".repeat(500), 300);
  assert.equal(trunc.truncated, true);
  assert.ok(trunc.text.length <= 300);
}

// =========================================================================
// 4. agent/runner.ts: multi-step tool loop, duplicate breaker, multimodal retry
// =========================================================================
{
  let llmTurn = 0;
  const seenToolCalls = [];
  const recordedSnapshots = [];
  let resetCount = 0;

  const mockLlm = {
    streamChat: async (_config, messages, onDelta, _onCancel, options) => {
      llmTurn++;
      if (llmTurn === 1) {
        assert.ok(Array.isArray(options?.tools) && options.tools.length === 2);
        onDelta({ text: "Searching paper…", reasoning: "Need evidence." });
        return {
          text: "Searching paper…",
          reasoning: "Need evidence.",
          toolCalls: [
            {
              callId: "c1",
              name: "body_search",
              arguments: '{"query":"FW-H"}',
            },
            {
              callId: "c2",
              name: "references_match",
              arguments:
                '{"references":[{"refId":"[1]","doi":"10.1098/rsta.1969.0031"}]}',
            },
          ],
          thinkingBlocks: [],
          aborted: false,
          incomplete: "",
        };
      }
      if (llmTurn === 2) {
        // Trigger duplicate call to verify loop breaker
        const toolMsgs = messages.filter((m) => m.role === "tool");
        assert.equal(toolMsgs.length, 2);
        return {
          text: "",
          reasoning: "",
          toolCalls: [
            {
              callId: "c3",
              name: "body_search",
              arguments: '{"query":"FW-H"}',
            },
          ],
          thinkingBlocks: [],
          aborted: false,
          incomplete: "",
        };
      }
      // Step 3: final synthesis
      const dupMsg = messages[messages.length - 1];
      assert.equal(dupMsg.role, "tool");
      assert.ok(dupMsg.content.includes("DUPLICATE_CALL"));
      const answer =
        "The FW-H surface is discussed on [p.2](glossa://page/2) and cites [Ffowcs Williams (1969)](glossa://item/1/LIB00001).";
      onDelta({ text: answer, reasoning: "" });
      return {
        text: answer,
        reasoning: "",
        toolCalls: [],
        thinkingBlocks: [],
        aborted: false,
        incomplete: "",
      };
    },
  };

  const mockTools = {
    createAgentToolbox: async () => ({
      declarations: [
        {
          name: "body_search",
          description: "search",
          parameters: { type: "object" },
        },
        {
          name: "references_match",
          description: "match",
          parameters: { type: "object" },
        },
      ],
      briefing: {
        hasPaper: true,
        libraryID: 1,
        itemKey: "ITEM0001",
        title: "Test Paper",
        glossaBodyReady: true,
        outline: [],
        semantic: { embeddingConfigured: false, indexedItems: 0 },
      },
      writePolicy: { enabled: false, allowDestructive: false },
      isWriteTool: () => false,
      previewWrite: async (name, args) => ({
        preview: agentApproval.buildWriteApprovalPreview(name, args),
        normalizedArgs: args,
      }),
      execute: async (name, args) => {
        seenToolCalls.push({ name, args });
        if (name === "body_search") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  data: { totalMatches: 3, pagesWithMatches: [2, 4] },
                }),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                data: {
                  summary: {
                    total: 1,
                    matchedCount: 1,
                    uncertainCount: 0,
                    unmatchedCount: 0,
                  },
                },
              }),
            },
          ],
        };
      },
    }),
    buildAgentSystemPrompt: (base) => base,
  };

  const agentRunnerMod = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/config": configMod,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": mockLlm,
      "./tools": mockTools,
    },
    { ztoolkit: { log: () => {} } },
  );

  const outcome = await agentRunnerMod.runAgentTurn({
    config: {
      ...configMod.DEFAULT_CONFIG,
      protocol: "openai-responses",
      keys: { api: "sk-test", embed: "" },
    },
    target: { key: "1/ITEM0001", label: "Test Paper" },
    turns: [],
    userPrompt: "Summarize FW-H and check refs",
    onDelta: () => {},
    onResetText: () => {
      resetCount++;
    },
    onStepsChange: (steps) => {
      recordedSnapshots.push(steps);
    },
    onCancelReady: () => {},
    isStopped: () => false,
  });

  assert.equal(outcome.aborted, false);
  assert.ok(outcome.text.includes("glossa://item/1/ITEM0001?page=2"));
  assert.equal(resetCount, 1);
  // Only 2 actual executions because c3 was blocked as duplicate!
  assert.equal(seenToolCalls.length, 2);
  assert.equal(outcome.steps.length, 3);
  assert.equal(outcome.steps[0].resultSummary, "3 hits / 2 pages");
  assert.equal(outcome.steps[1].resultSummary, "1/1 matched");
  assert.equal(outcome.steps[2].resultSummary, "duplicate call skipped");
  assert.ok(recordedSnapshots.some((snap) => snap[0].status === "running"));
}

// 5. agent/runner.ts: maxSteps synthesis forces no-tools final step
{
  const seenToolPresence = [];
  const mockLlm = {
    streamChat: async (_config, _messages, _onDelta, _onCancel, options) => {
      seenToolPresence.push(Boolean(options?.tools?.length));
      if (options?.tools?.length) {
        return {
          text: "",
          reasoning: "",
          toolCalls: [
            {
              callId: `c_${seenToolPresence.length}`,
              name: "body_search",
              arguments: JSON.stringify({
                query: `q${seenToolPresence.length}`,
              }),
            },
          ],
          thinkingBlocks: [],
          aborted: false,
          incomplete: "",
        };
      }
      return {
        text: "Final synthesized answer after step cap.",
        reasoning: "",
        toolCalls: [],
        thinkingBlocks: [],
        aborted: false,
        incomplete: "",
      };
    },
  };
  const agentRunnerMod = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/config": configMod,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": mockLlm,
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [
            {
              name: "body_search",
              description: "search",
              parameters: { type: "object" },
            },
          ],
          briefing: {
            hasPaper: false,
            glossaBodyReady: false,
            outline: [],
            semantic: { embeddingConfigured: false, indexedItems: 0 },
          },
          writePolicy: { enabled: false, allowDestructive: false },
          isWriteTool: () => false,
          previewWrite: async (name, args) => ({
            preview: agentApproval.buildWriteApprovalPreview(name, args),
            normalizedArgs: args,
          }),
          execute: async () => ({
            content: [
              { type: "text", text: '{"ok":true,"data":{"totalMatches":0}}' },
            ],
          }),
        }),
        buildAgentSystemPrompt: (base) => base,
      },
    },
    { ztoolkit: { log: () => {} } },
  );

  const out = await agentRunnerMod.runAgentTurn({
    config: {
      ...configMod.DEFAULT_CONFIG,
      keys: { api: "sk-test", embed: "" },
    },
    target: { key: "none", label: "" },
    turns: [],
    userPrompt: "Keep searching",
    maxSteps: 3,
    onDelta: () => {},
    onResetText: () => {},
    onStepsChange: () => {},
    onCancelReady: () => {},
    isStopped: () => false,
  });
  assert.deepEqual(seenToolPresence, [true, true, false]);
  assert.equal(out.text, "Final synthesized answer after step cap.");
}

// =========================================================================
// 6. workspaceScope.ts: multi-paper cohort deduplication & workspace filenames
// =========================================================================
{
  const merged = workspaceScope.mergeCohortItems(
    [
      { itemKey: "A1", libraryID: 1, title: "Paper A", year: 2023 },
      { itemKey: "B2", libraryID: 1, title: "Paper B", year: 2024 },
    ],
    [
      { itemKey: "B2", libraryID: 1, title: "Paper B dup" },
      { itemKey: "C3", libraryID: 2, title: "Group Paper C" },
    ],
  );
  assert.equal(merged.length, 3);
  assert.equal(merged[2].itemKey, "C3");

  const removed = workspaceScope.removeCohortItem(merged, 1, "B2");
  assert.equal(removed.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(removed.map((r) => r.itemKey))), [
    "A1",
    "C3",
  ]);

  assert.equal(
    workspaceScope.scopeConversationKey({
      kind: "selection",
      libraryID: 1,
      items: merged,
    }),
    "ws:multi:1",
  );
  assert.equal(
    workspaceScope.scopeConversationKey({
      kind: "collection",
      libraryID: 1,
      collectionKey: "COL001",
      name: "02_FanNoise",
    }),
    "ws:col:1/COL001",
  );
  assert.equal(
    workspaceScope.scopeConversationKey({
      kind: "library",
      libraryID: 1,
      name: "My Library",
    }),
    "ws:lib:1",
  );

  const resolver = (id) =>
    id === 1 ? { type: "user" } : { type: "group", groupID: 42 };
  assert.equal(
    workspaceScope.workspaceConversationFileName("ws:global", resolver),
    "ws_global.json",
  );
  assert.equal(
    workspaceScope.workspaceConversationFileName("ws:multi:1", resolver),
    "ws_multi_u.json",
  );
  assert.equal(
    workspaceScope.workspaceConversationFileName("ws:col:2/ABCD99", resolver),
    "ws_col_g42_ABCD99.json",
  );
  assert.equal(
    workspaceScope.workspaceConversationFileName("ws:lib:1", resolver),
    "ws_lib_u.json",
  );
  assert.equal(
    workspaceScope.workspaceConversationFileName("ws:col:1/../bad", resolver),
    undefined,
  );

  // resolveEffectiveScope: pinned + live active view combinations
  const livePaperA = {
    kind: "reader",
    libraryID: 1,
    itemKey: "A1",
    title: "Paper A",
    year: 2023,
    page: 14,
  };
  const livePaperB = {
    kind: "reader",
    libraryID: 1,
    itemKey: "B2",
    title: "Paper B",
    year: 2024,
    page: 7,
  };
  const effLiveOnly = workspaceScope.resolveEffectiveScope(
    undefined,
    livePaperA,
    true,
    1,
    "My Library",
  );
  assert.equal(effLiveOnly.kind, "item");
  assert.equal(effLiveOnly.itemKey, "A1");

  const effPinnedPlusLive = workspaceScope.resolveEffectiveScope(
    { pinnedItems: [{ itemKey: "A1", libraryID: 1, title: "Paper A" }] },
    livePaperB,
    true,
    1,
    "My Library",
  );
  assert.equal(effPinnedPlusLive.kind, "selection");
  assert.deepEqual(
    JSON.parse(JSON.stringify(effPinnedPlusLive.items.map((i) => i.itemKey))),
    ["A1", "B2"],
  );

  const effPinnedIgnoreLive = workspaceScope.resolveEffectiveScope(
    { pinnedItems: [{ itemKey: "A1", libraryID: 1, title: "Paper A" }] },
    livePaperB,
    false,
    1,
    "My Library",
  );
  assert.equal(effPinnedIgnoreLive.kind, "item");
  assert.equal(effPinnedIgnoreLive.itemKey, "A1");

  const effPinnedColPlusLivePaper = workspaceScope.resolveEffectiveScope(
    {
      pinnedCollection: {
        libraryID: 1,
        collectionKey: "COL001",
        name: "02_FanNoise",
        itemCount: 74,
      },
    },
    livePaperA,
    true,
    1,
    "My Library",
  );
  assert.equal(effPinnedColPlusLivePaper.kind, "selection");
  assert.equal(effPinnedColPlusLivePaper.collection?.collectionKey, "COL001");

  const effFallback = workspaceScope.resolveEffectiveScope(
    undefined,
    livePaperA,
    false,
    1,
    "My Library",
  );
  assert.equal(effFallback.kind, "library");

  assert.equal(
    workspaceScope.sessionMatchesItem(
      { relatedItems: [{ itemKey: "B2", libraryID: 1, title: "Paper B" }] },
      1,
      "B2",
    ),
    true,
  );
  assert.equal(
    workspaceScope.sessionMatchesItem(
      { relatedItems: [{ itemKey: "B2", libraryID: 1, title: "Paper B" }] },
      1,
      "A1",
    ),
    false,
  );
  assert.equal(
    workspaceScope.shortScopeTitle("A very long aeroacoustic paper title", 12),
    "A very long…",
  );

  // history.ts session context roundtrip & sanitization
  const historyMod = await loadCjs("src/utils/history.ts");
  const serialized = historyMod.serializeSessionFile("Glossa Agent", {
    activeId: "s1",
    sessions: [
      {
        id: "s1",
        title: "Liner comparison",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        turns: [],
        context: {
          pinnedItems: [{ itemKey: "A1", libraryID: 1, title: "Paper A" }],
          pinnedCollection: {
            libraryID: 1,
            collectionKey: "COL001",
            name: "02_FanNoise",
          },
          relatedItems: [{ itemKey: "B2", libraryID: 1, title: "Paper B" }],
        },
      },
    ],
  });
  const parsedFile = historyMod.parseSessionFile(serialized);
  assert.equal(parsedFile.sessions[0].context.pinnedItems[0].itemKey, "A1");
  assert.equal(
    parsedFile.sessions[0].context.pinnedCollections[0].collectionKey,
    "COL001",
    "legacy singular pinnedCollection migrates cleanly into pinnedCollections[]",
  );
  assert.equal(parsedFile.sessions[0].context.relatedItems[0].itemKey, "B2");

  // contextTray.ts cross-paper source attribution & deduplication
  const trayMod = await loadCjs("src/utils/contextTray.ts");
  let tray = [];
  tray = trayMod.addContextItem(tray, {
    kind: "figure",
    text: "Fig. 21 trend",
    page: 14,
    sourceKey: "1/A1",
    sourceTitle: "Mustafi 2012",
  }).items;
  tray = trayMod.addContextItem(tray, {
    kind: "figure",
    text: "Fig. 21 trend",
    page: 14,
    sourceKey: "1/B2",
    sourceTitle: "Smith 2010",
  }).items;
  assert.equal(
    tray.length,
    2,
    "same text from different papers must not dedupe",
  );
  const formattedTray = trayMod.formatContextItemsForPrompt(tray, false);
  assert.ok(formattedTray.includes("Mustafi 2012"));
  assert.ok(formattedTray.includes("Smith 2010"));
}

// =========================================================================
// 7. settings.ts: dedicated Agent profile resolution & maxSteps clamping
// =========================================================================
{
  const savedProfiles = [
    {
      id: "prof-resp",
      name: "GPT-5 Responses",
      config: {
        ...configMod.DEFAULT_CONFIG,
        protocol: "openai-responses",
        model: "gpt-5",
      },
    },
  ];
  const prefs = {
    "api.protocol": "openai-chat",
    "api.url": "https://api.openai.com",
    "api.urlMode": "base",
    "api.model": "gpt-4o-mini",
    "api.temperature": "0.7",
    "api.temperature.enabled": true,
    "api.maxTokens": 8192,
    "api.maxTokens.enabled": false,
    "api.reasoningEffort": "medium",
    "api.reasoningEffort.enabled": false,
    "api.extraParams": "{}",
    "api.systemPrompt": "",
    "embed.enabled": true,
    "embed.url": "",
    "embed.model": "text-embedding-3-small",
    "embed.batchSize": 16,
    relatedNumber: 5,
    chatNumber: 6,
    "chatNumber.enabled": true,
    profiles: JSON.stringify(savedProfiles),
    "profiles.active": "",
    "agent.profile": "",
    "agent.maxSteps": 12,
  };
  const secrets = {
    "api.key": "sk-chat",
    "embed.key": "sk-embed",
    "profile:prof-resp:api": "sk-resp",
    "profile:prof-resp:embed": "sk-resp-embed",
  };
  const settingsMod = await loadCjs("src/modules/settings.ts", {
    "../utils/prefs": {
      getPref: (k) => prefs[k],
      setPref: (k, v) => {
        prefs[k] = v;
      },
    },
    "../utils/secrets": {
      getSecret: (k) => secrets[k] || "",
      setSecret: async (k, v) => {
        secrets[k] = v;
      },
    },
    "../utils/config": configMod,
    "../utils/agentApproval": agentApproval,
  });

  // Follow active profile when agent.profile is empty
  const follow = settingsMod.resolveAgentConfig();
  assert.equal(follow.config.model, "gpt-4o-mini");
  assert.equal(follow.config.protocol, "openai-chat");
  assert.equal(follow.profileName, undefined);

  // Dedicated Agent profile takes precedence with its own stored API key
  prefs["agent.profile"] = "prof-resp";
  const dedicated = settingsMod.resolveAgentConfig();
  assert.equal(dedicated.profileName, "GPT-5 Responses");
  assert.equal(dedicated.config.protocol, "openai-responses");
  assert.equal(dedicated.config.model, "gpt-5");
  assert.equal(dedicated.config.keys.api, "sk-resp");

  // Missing deleted profile falls back smoothly and reports missingProfileId
  prefs["agent.profile"] = "deleted-id";
  const fallback = settingsMod.resolveAgentConfig();
  assert.equal(fallback.missingProfileId, "deleted-id");
  assert.equal(fallback.config.model, "gpt-4o-mini");

  // maxSteps clamping
  assert.equal(settingsMod.readAgentMaxSteps(), 12);
  prefs["agent.maxSteps"] = 1;
  assert.equal(settingsMod.readAgentMaxSteps(), 4);
  prefs["agent.maxSteps"] = 99;
  assert.equal(settingsMod.readAgentMaxSteps(), 20);

  // readAgentWritePolicy defaults & toggles
  const defaultPolicy = settingsMod.readAgentWritePolicy();
  assert.equal(defaultPolicy.enabled, true);
  assert.equal(defaultPolicy.allowDestructive, false);
  prefs["agent.write.enabled"] = false;
  prefs["agent.write.allowDestructive"] = true;
  const disabledPolicy = settingsMod.readAgentWritePolicy();
  assert.equal(disabledPolicy.enabled, false);
  assert.equal(disabledPolicy.allowDestructive, false);
  prefs["agent.write.enabled"] = true;
  const fullPolicy = settingsMod.readAgentWritePolicy();
  assert.equal(fullPolicy.enabled, true);
  assert.equal(fullPolicy.allowDestructive, true);
}

// =========================================================================
// 8. agentApproval.ts: schema sanitization, classification & previews
// =========================================================================
{
  const rawSchema = {
    type: "object",
    properties: {
      collectionKey: { type: "string" },
      parentKey: { type: ["string", "null"], description: "Parent key" },
      nested: {
        type: "object",
        properties: { nullableNum: { type: ["null", "number"] } },
      },
    },
  };
  const sanitized = agentApproval.sanitizeSchemaForAgent(rawSchema);
  assert.equal(sanitized.properties.parentKey.type, "string");
  assert.equal(
    sanitized.properties.nested.properties.nullableNum.type,
    "number",
  );

  assert.equal(agentApproval.isAgentWriteTool("note_write"), true);
  assert.equal(agentApproval.isAgentWriteTool("item_trash"), true);
  assert.equal(agentApproval.isAgentWriteTool("body_search"), false);
  assert.equal(agentApproval.isAgentDestructiveTool("item_trash"), true);
  assert.equal(agentApproval.isAgentDestructiveTool("collection_delete"), true);
  assert.equal(agentApproval.isAgentDestructiveTool("note_write"), false);

  const labels = {
    itemsByKey: {
      K1: {
        title: "Acoustic Liner Study",
        fields: { date: "2011", publicationTitle: "AIAA" },
      },
    },
    collectionsByKey: { C1: "02_FanNoise" },
    duplicateIdentifiers: { "10.1098/rsta.1969.0031": "FW-H 1969" },
  };

  const notePrev = agentApproval.buildWriteApprovalPreview(
    "note_write",
    {
      action: "create",
      parentKey: "K1",
      content: "## Summary\nKey finding on p.4.",
      tags: ["liner", "review"],
    },
    labels,
  );
  assert.equal(notePrev.actionKind, "note-create");
  assert.equal(notePrev.risk, "normal");
  assert.equal(notePrev.summary, "Acoustic Liner Study");
  assert.ok(notePrev.markdownPreview.includes("## Summary"));

  const updatePrev = agentApproval.buildWriteApprovalPreview(
    "item_update",
    { itemKey: "K1", fields: { date: "2012" } },
    labels,
  );
  assert.equal(updatePrev.actionKind, "item-update");
  assert.ok(updatePrev.details[0].value.includes("2011 → 2012"));

  const importPrev = agentApproval.buildWriteApprovalPreview(
    "item_import_identifier",
    {
      identifiers: ["10.1098/rsta.1969.0031", "arXiv:2401.00001"],
      collectionKey: "C1",
    },
    labels,
  );
  assert.equal(importPrev.actionKind, "item-import");
  assert.ok(importPrev.warning && importPrev.warning.includes("1/2"));

  const trashPrev = agentApproval.buildWriteApprovalPreview(
    "item_trash",
    { itemKeys: ["K1"] },
    labels,
  );
  assert.equal(trashPrev.risk, "destructive");
  assert.equal(trashPrev.actionKind, "item-trash");
  assert.ok(trashPrev.warning.includes("Trash"));

  const colDelPrev = agentApproval.buildWriteApprovalPreview(
    "collection_delete",
    { collectionKey: "C1", trashItems: true },
    labels,
  );
  assert.equal(colDelPrev.risk, "destructive");
  assert.ok(colDelPrev.warning.includes("Trash"));
}

// =========================================================================
// 9. agent/tools.ts: write-policy gating, defense-in-depth & live previewWrite
// =========================================================================
{
  const executedWrites = [];
  const makeWriteTool = (
    name,
    schema = { type: "object", properties: {} },
  ) => ({
    name,
    description: name,
    inputSchema: schema,
    annotations: { readOnlyHint: false },
    handler: async (args) => {
      executedWrites.push({ name, args });
      return {
        content: [
          { type: "text", text: JSON.stringify({ ok: true, data: { name } }) },
        ],
      };
    },
  });

  const fakeItem = {
    key: "K1",
    libraryID: 1,
    isRegularItem: () => true,
    isPDFAttachment: () => false,
    getAttachments: () => [],
    getDisplayTitle: () => "Acoustic Liner Study",
    getField: (f) =>
      f === "title"
        ? "Acoustic Liner Study"
        : f === "DOI"
          ? "10.1098/rsta.1969.0031"
          : f === "date"
            ? "2011"
            : "",
  };
  const fakeLibraries = {
    1: { name: "My Library", editable: true },
    2: { name: "Read-Only Group", editable: false },
  };
  const mockZotero = {
    Libraries: {
      userLibraryID: 1,
      get: (id) => fakeLibraries[id],
    },
    Items: {
      get: () => [],
      getByLibraryAndKey: (libID, key) =>
        libID === 1 && key === "K1" ? fakeItem : false,
      getByLibraryAndKeyAsync: async (libID, key) =>
        libID === 1 && key === "K1" ? fakeItem : false,
      getAll: async (libID) => (libID === 1 ? [fakeItem] : []),
    },
    Collections: {
      getByLibraryAndKey: (libID, key) =>
        libID === 1 && key === "C1" ? { name: "02_FanNoise" } : false,
    },
  };

  const agentToolsMod = await loadCjs(
    "src/modules/agent/tools.ts",
    {
      "../../utils/agentApproval": agentApproval,
      "../../utils/mcpProtocol": mcpProtocolMod,
      "../markdownPrep/store": {
        findPreparedBody: async () => undefined,
        readBodyForContext: async () => undefined,
      },
      "../mcp/helpers": {
        extractYear: (s) => (s ? Number(s.slice(0, 4)) : undefined),
        formatCreators: () => ["Mustafi, P."],
        safeField: (it, f) => it.getField?.(f) || "",
      },
      "../mcp/semanticStore": {
        semanticStore: {
          getStatus: async () => ({
            embeddingConfigured: false,
            indexedItems: 0,
          }),
        },
      },
      "../mcp/toolsRead": {
        createReadTools: () => [
          {
            name: "items_search",
            description: "search",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
            handler: async () => ({
              content: [
                { type: "text", text: '{"ok":true,"data":{"items":[]}}' },
              ],
            }),
          },
        ],
      },
      "../mcp/toolsGlossa": {
        createGlossaTools: () => [
          {
            name: "body_search",
            description: "body_search",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
            handler: async () => ({
              content: [
                { type: "text", text: '{"ok":true,"data":{"totalMatches":0}}' },
              ],
            }),
          },
          {
            name: "body_tasks",
            description: "body_tasks",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
            handler: async () => ({
              content: [
                { type: "text", text: '{"ok":true,"data":{"tasks":[]}}' },
              ],
            }),
          },
          makeWriteTool("body_convert"),
          makeWriteTool("glossary_write"),
          makeWriteTool("board_write"),
        ],
        extractMarkdownOutline: () => [],
      },
      "../mcp/toolsSemantic": {
        createSemanticTools: () => [
          {
            name: "semantic_status",
            description: "semantic_status",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
            handler: async () => ({
              content: [
                { type: "text", text: '{"ok":true,"data":{"indexedItems":0}}' },
              ],
            }),
          },
          makeWriteTool("semantic_index"),
        ],
      },
      "../mcp/toolsWrite": {
        createWriteTools: () => [
          makeWriteTool("note_write"),
          makeWriteTool("tags_update"),
          makeWriteTool("item_update"),
          makeWriteTool("collection_create"),
          makeWriteTool("collection_update", {
            type: "object",
            properties: {
              collectionKey: { type: "string" },
              parentKey: { type: ["string", "null"] },
            },
          }),
          makeWriteTool("collection_items_update"),
          makeWriteTool("item_import_identifier"),
          makeWriteTool("item_create"),
          makeWriteTool("item_trash"),
          makeWriteTool("collection_delete"),
        ],
      },
      "../settings": {
        readAgentWritePolicy: () => ({
          enabled: true,
          allowDestructive: false,
        }),
      },
    },
    { Zotero: mockZotero, ztoolkit: { log: () => {} } },
  );

  // Policy 1: writes disabled → 0 write tools exposed
  const roBox = await agentToolsMod.createAgentToolbox(
    { key: "1/K1", label: "Acoustic Liner Study", item: fakeItem },
    { writePolicy: { enabled: false, allowDestructive: false } },
  );
  assert.equal(
    roBox.declarations.some((d) => agentApproval.isAgentWriteTool(d.name)),
    false,
  );
  const blockedDisabled = await roBox.previewWrite("note_write", {
    action: "create",
    content: "hello",
  });
  assert.equal(blockedDisabled.blockedError?.code, "NOT_FOUND");

  // Policy 2: safe writes enabled, destructive disabled → 10 safe writes, no trash/delete
  const safeBox = await agentToolsMod.createAgentToolbox(
    { key: "1/K1", label: "Acoustic Liner Study", item: fakeItem },
    { writePolicy: { enabled: true, allowDestructive: false } },
  );
  const safeNames = new Set(safeBox.declarations.map((d) => d.name));
  assert.equal(safeNames.has("note_write"), true);
  assert.equal(safeNames.has("body_tasks"), true);
  assert.equal(safeNames.has("body_convert"), true);
  assert.equal(safeNames.has("semantic_status"), true);
  assert.equal(safeNames.has("semantic_index"), true);
  assert.equal(safeNames.has("glossary_write"), true);
  assert.equal(safeNames.has("board_write"), true);
  assert.equal(safeNames.has("item_trash"), false);
  assert.equal(safeNames.has("collection_delete"), false);
  // body_convert defaults omitted itemKeys to the active paper and marks delete_body destructive
  const convertPrev = await safeBox.previewWrite("body_convert", {
    action: "enqueue",
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(convertPrev.normalizedArgs.itemKeys)),
    ["K1"],
  );
  assert.equal(convertPrev.preview.actionKind, "body-convert-enqueue");
  assert.equal(convertPrev.preview.risk, "normal");
  assert.equal(convertPrev.preview.summary, "Acoustic Liner Study");
  const convertDelPrev = await safeBox.previewWrite("body_convert", {
    action: "delete_body",
  });
  assert.equal(convertDelPrev.preview.risk, "destructive");
  assert.equal(convertDelPrev.preview.actionKind, "body-convert-delete");
  // Schema sanitized for proxy compatibility
  const colUpdateDecl = safeBox.declarations.find(
    (d) => d.name === "collection_update",
  );
  assert.equal(colUpdateDecl.parameters.properties.parentKey.type, "string");

  // Defense-in-depth: unapproved execute MUST fail without invoking handler
  const unapprovedRes = await safeBox.execute("note_write", {
    action: "create",
    content: "should not run",
  });
  assert.equal(unapprovedRes.isError, true);
  assert.ok(unapprovedRes.content[0].text.includes("APPROVAL_REQUIRED"));
  assert.equal(executedWrites.length, 0);

  // Approved execute runs handler
  const approvedRes = await safeBox.execute(
    "note_write",
    { action: "create", content: "approved note" },
    { approved: true },
  );
  assert.equal(Boolean(approvedRes.isError), false);
  assert.equal(executedWrites.length, 1);

  // previewWrite enriches item diff, duplicate DOI, and blocks read-only library
  const diffPrev = await safeBox.previewWrite("item_update", {
    itemKey: "K1",
    fields: { date: "2012" },
  });
  assert.equal(diffPrev.blockedError, undefined);
  assert.ok(diffPrev.preview.details[0].value.includes("2011 → 2012"));

  const dupPrev = await safeBox.previewWrite("item_import_identifier", {
    identifiers: ["https://doi.org/10.1098/rsta.1969.0031"],
  });
  assert.ok(dupPrev.preview.warning?.includes("1/1"));

  const roLibPrev = await safeBox.previewWrite("tags_update", {
    libraryID: 2,
    itemKeys: ["K1"],
    action: "add",
    tags: ["test"],
  });
  assert.equal(roLibPrev.blockedError?.code, "READ_ONLY");

  // Policy 3: destructive enabled → all 12 write tools mounted
  const destrBox = await agentToolsMod.createAgentToolbox(
    { key: "1/K1", label: "Acoustic Liner Study", item: fakeItem },
    { writePolicy: { enabled: true, allowDestructive: true } },
  );
  const destrNames = new Set(destrBox.declarations.map((d) => d.name));
  assert.equal(destrNames.has("item_trash"), true);
  assert.equal(destrNames.has("collection_delete"), true);
}

// =========================================================================
// 10. agent/runner.ts: pause-approve-resume mixed batch, partial approval & cancel
// =========================================================================
{
  const events = [];
  const executed = [];
  let llmRound = 0;

  const mockLlm = {
    streamChat: async (_config, messages) => {
      llmRound++;
      if (llmRound === 1) {
        return {
          text: "",
          reasoning: "",
          toolCalls: [
            {
              callId: "c_read",
              name: "body_search",
              arguments: '{"query":"liner"}',
            },
            {
              callId: "c_tag",
              name: "tags_update",
              arguments: '{"itemKeys":["K1"],"action":"add","tags":["liner"]}',
            },
            {
              callId: "c_note",
              name: "note_write",
              arguments:
                '{"action":"create","parentKey":"K1","content":"Summary"}',
            },
          ],
          thinkingBlocks: [],
          aborted: false,
          incomplete: "",
        };
      }
      if (llmRound === 2) {
        const toolMsgs = messages.filter((m) => m.role === "tool");
        assert.deepEqual(
          JSON.parse(JSON.stringify(toolMsgs.map((m) => m.toolCallId))),
          ["c_read", "c_tag", "c_note"],
          "tool responses must keep original call order",
        );
        assert.ok(toolMsgs[2].content.includes("USER_REJECTED"));
        // LLM stubbornly retries the declined note_write: must be rejected without re-prompting
        return {
          text: "",
          reasoning: "",
          toolCalls: [
            {
              callId: "c_note_retry",
              name: "note_write",
              arguments:
                '{"action":"create","parentKey":"K1","content":"Summary"}',
            },
          ],
          thinkingBlocks: [],
          aborted: false,
          incomplete: "",
        };
      }
      const lastTool = messages[messages.length - 1];
      assert.ok(lastTool.content.includes("USER_REJECTED"));
      return {
        text: "Tagged the paper as requested and skipped creating the note.",
        reasoning: "",
        toolCalls: [],
        thinkingBlocks: [],
        aborted: false,
        incomplete: "",
      };
    },
  };

  let approvalPrompts = 0;
  const agentRunnerMod = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/config": configMod,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": mockLlm,
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [],
          briefing: {
            hasPaper: true,
            glossaBodyReady: true,
            outline: [],
            semantic: { embeddingConfigured: false, indexedItems: 0 },
          },
          writePolicy: { enabled: true, allowDestructive: false },
          isWriteTool: (n) => agentApproval.isAgentWriteTool(n),
          previewWrite: async (name, args) => ({
            preview: agentApproval.buildWriteApprovalPreview(name, args),
            normalizedArgs: args,
          }),
          execute: async (name, args, opts) => {
            events.push(`exec:${name}:${Boolean(opts?.approved)}`);
            executed.push({ name, args, approved: Boolean(opts?.approved) });
            if (name === "tags_update") {
              return {
                content: [
                  {
                    type: "text",
                    text: '{"ok":true,"data":{"updatedItems":1,"action":"add"}}',
                  },
                ],
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: '{"ok":true,"data":{"totalMatches":2,"pagesWithMatches":[3]}}',
                },
              ],
            };
          },
        }),
        buildAgentSystemPrompt: (base) => base,
      },
    },
    { ztoolkit: { log: () => {} } },
  );

  const out = await agentRunnerMod.runAgentTurn({
    config: {
      ...configMod.DEFAULT_CONFIG,
      keys: { api: "sk-test", embed: "" },
    },
    target: { key: "1/K1", label: "Test" },
    turns: [],
    userPrompt: "Search liner, tag it, and write a note",
    onDelta: () => {},
    onResetText: () => {},
    onStepsChange: () => {},
    requestApproval: async (batch) => {
      approvalPrompts++;
      events.push(`approve:${batch.items.map((i) => i.tool).join(",")}`);
      assert.equal(batch.items.length, 2);
      // Approve only tags_update, reject note_write
      return { cancelled: false, approvedIds: ["c_tag"] };
    },
    onCancelReady: () => {},
    isStopped: () => false,
  });

  assert.equal(out.aborted, false);
  assert.equal(approvalPrompts, 1, "declined write retry must not re-prompt");
  assert.deepEqual(events, [
    "exec:body_search:false",
    "approve:tags_update,note_write",
    "exec:tags_update:true",
  ]);
  assert.equal(
    executed.some((e) => e.name === "note_write"),
    false,
    "declined write must never execute",
  );
  assert.equal(out.steps[1].write, true);
  assert.equal(out.steps[1].approval, "approved");
  assert.equal(out.steps[2].write, true);
  assert.equal(out.steps[2].approval, "rejected");

  // Scenario B: cancel during approval aborts cleanly without executing writes
  const cancelExecuted = [];
  const cancelRunnerMod = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/config": configMod,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": {
        streamChat: async () => ({
          text: "",
          reasoning: "",
          toolCalls: [
            {
              callId: "c_trash",
              name: "item_trash",
              arguments: '{"itemKeys":["K1"]}',
            },
          ],
          thinkingBlocks: [],
          aborted: false,
          incomplete: "",
        }),
      },
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [],
          briefing: {
            hasPaper: false,
            glossaBodyReady: false,
            outline: [],
            semantic: { embeddingConfigured: false, indexedItems: 0 },
          },
          writePolicy: { enabled: true, allowDestructive: true },
          isWriteTool: (n) => agentApproval.isAgentWriteTool(n),
          previewWrite: async (name, args) => ({
            preview: agentApproval.buildWriteApprovalPreview(name, args),
            normalizedArgs: args,
          }),
          execute: async (name) => {
            cancelExecuted.push(name);
            return { content: [{ type: "text", text: '{"ok":true}' }] };
          },
        }),
        buildAgentSystemPrompt: (base) => base,
      },
    },
    { ztoolkit: { log: () => {} } },
  );

  const cancelledOut = await cancelRunnerMod.runAgentTurn({
    config: {
      ...configMod.DEFAULT_CONFIG,
      keys: { api: "sk-test", embed: "" },
    },
    target: { key: "1/K1", label: "Test" },
    turns: [],
    userPrompt: "Trash K1",
    onDelta: () => {},
    onResetText: () => {},
    onStepsChange: () => {},
    requestApproval: async () => ({ cancelled: true }),
    onCancelReady: () => {},
    isStopped: () => false,
  });
  assert.equal(cancelledOut.aborted, true);
  assert.equal(cancelExecuted.length, 0);
}

// =========================================================================
// 11. history.ts: write & approval fields persistence roundtrip
// =========================================================================
{
  const serialized = historyMod.serializeSessionFile("Test", {
    activeId: "s1",
    sessions: [
      {
        id: "s1",
        title: "Write log",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        turns: [
          { role: "user", content: "Tag and write" },
          {
            role: "assistant",
            content: "Done.",
            agentSteps: [
              {
                id: "1",
                tool: "tags_update",
                argsSummary: "add 1 item",
                status: "done",
                write: true,
                approval: "approved",
              },
              {
                id: "2",
                tool: "note_write",
                argsSummary: "create",
                status: "done",
                write: true,
                approval: "rejected",
              },
              {
                id: "3",
                tool: "item_trash",
                argsSummary: "1 item",
                status: "error",
                write: true,
                approval: "pending",
              },
            ],
          },
        ],
      },
    ],
  });
  const parsed = historyMod.parseSessionFile(serialized);
  const steps = parsed.sessions[0].turns[1].agentSteps;
  assert.equal(steps[0].write, true);
  assert.equal(steps[0].approval, "approved");
  assert.equal(steps[1].write, true);
  assert.equal(steps[1].approval, "rejected");
  assert.equal(steps[2].write, true);
  assert.equal(
    steps[2].approval,
    undefined,
    "transient pending approval state must not persist in committed turns",
  );
}

// =========================================================================
// 12. llm.ts: streamChat instant cancel on hung XHR + SSE keep-alive auto-finish
// =========================================================================
{
  const protocolMod = await loadCjs("src/utils/protocol.ts");

  // Case A: hung XHR promise that never settles even after abort() — Stop must
  // resolve streamChat immediately with partial streamed text and aborted=true.
  let abortCalled = 0;
  let fakeReq;
  const llmModA = await loadCjs(
    "src/modules/llm.ts",
    {
      "../utils/locale": { getString: (k) => k },
      "../utils/protocol": protocolMod,
    },
    {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      ztoolkit: {
        log: () => {},
        getGlobal: (name) =>
          name === "setTimeout"
            ? globalThis.setTimeout
            : name === "clearTimeout"
              ? globalThis.clearTimeout
              : undefined,
      },
      Zotero: {
        HTTP: {
          request: (_method, _url, opts) => {
            fakeReq = {
              responseText: "",
              onprogress: null,
              abort: () => {
                abortCalled++;
              },
            };
            opts.requestObserver?.(fakeReq);
            // Deliberately never resolves or rejects to simulate a hung Gecko XHR!
            return new Promise(() => {});
          },
        },
      },
    },
  );

  let cancelFn;
  const pCancel = llmModA.streamChat(
    {
      ...configMod.DEFAULT_CONFIG,
      protocol: "openai-responses",
      keys: { api: "sk-test", embed: "" },
    },
    [{ role: "user", content: "hi" }],
    () => {},
    (c) => {
      cancelFn = c;
    },
  );
  // Stream one partial delta before hitting Stop
  fakeReq.responseText = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Partial" })}\n`;
  fakeReq.onprogress?.();
  cancelFn();
  const cancelledRes = await pCancel;
  assert.equal(cancelledRes.aborted, true);
  assert.equal(cancelledRes.text, "Partial");
  assert.ok(abortCalled >= 1, "raw XHR abort() must be invoked on Stop");

  // Case B: proxy sends `response.completed` then keeps HTTP socket open forever —
  // streamChat must settle cleanly after the short grace window with full text.
  let keepAliveAborted = 0;
  let fakeReqB;
  const llmModB = await loadCjs(
    "src/modules/llm.ts",
    {
      "../utils/locale": { getString: (k) => k },
      "../utils/protocol": protocolMod,
    },
    {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      ztoolkit: {
        log: () => {},
        getGlobal: (name) =>
          name === "setTimeout"
            ? globalThis.setTimeout
            : name === "clearTimeout"
              ? globalThis.clearTimeout
              : undefined,
      },
      Zotero: {
        HTTP: {
          request: (_method, _url, opts) => {
            fakeReqB = {
              responseText: "",
              onprogress: null,
              abort: () => {
                keepAliveAborted++;
              },
            };
            opts.requestObserver?.(fakeReqB);
            return new Promise(() => {});
          },
        },
      },
    },
  );

  const pKeepAlive = llmModB.streamChat(
    {
      ...configMod.DEFAULT_CONFIG,
      protocol: "openai-responses",
      keys: { api: "sk-test", embed: "" },
    },
    [{ role: "user", content: "hi" }],
    () => {},
  );
  fakeReqB.responseText = [
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Done!" })}`,
    `data: ${JSON.stringify({ type: "response.completed", response: { output: [] } })}`,
    "",
  ].join("\n");
  fakeReqB.onprogress?.();
  const doneRes = await pKeepAlive;
  assert.equal(doneRes.aborted, false);
  assert.equal(doneRes.text, "Done!");
  assert.ok(
    keepAliveAborted >= 1,
    "lingering keep-alive socket must be aborted",
  );
}

// =========================================================================
// 13. contextMetrics, Agent per-round context snapshots, history persistence,
//     and removal of hardcoded model preset tables
// =========================================================================
{
  // Preset model lists must no longer exist in config.ts
  assert.equal(configMod.MODEL_PRESETS, undefined);
  assert.equal(configMod.EMBED_MODEL_PRESETS, undefined);

  // Token estimation, tool breakdown sorting, usage sum & formatting
  assert.equal(contextMetrics.estimateTokens(""), 0);
  assert.ok(contextMetrics.estimateTokens("Hello world") > 0);
  assert.ok(
    contextMetrics.estimateTokens("声衬损伤对进气道噪声的影响") >
      contextMetrics.estimateTokens("abcdefghijkl"),
  );
  assert.equal(contextMetrics.formatTokenCount(842), "842");
  assert.equal(contextMetrics.formatTokenCount(3420), "3.4k");
  assert.equal(contextMetrics.formatTokenCount(12000), "12k");
  assert.equal(contextMetrics.formatTokenCount(128400), "128k");

  const toolEst = contextMetrics.estimateToolsTokens([
    {
      name: "small_tool",
      description: "short",
      parameters: { type: "object" },
    },
    {
      name: "large_tool",
      description: "A much longer description for a complex search tool.",
      parameters: {
        type: "object",
        properties: {
          queries: { type: "array", items: { type: "string" } },
          pageStart: { type: "integer" },
          pageEnd: { type: "integer" },
        },
      },
    },
  ]);
  assert.equal(toolEst.breakdown[0].name, "large_tool");
  assert.equal(
    toolEst.total,
    toolEst.breakdown[0].tokens + toolEst.breakdown[1].tokens,
  );

  const summed = contextMetrics.sumTokenUsage([
    { inputTokens: 1000, outputTokens: 100, cachedTokens: 400 },
    undefined,
    {
      inputTokens: 1800,
      outputTokens: 250,
      cachedTokens: 900,
      reasoningTokens: 80,
    },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(summed)), {
    inputTokens: 2800,
    outputTokens: 350,
    cachedTokens: 1300,
    reasoningTokens: 80,
  });

  // Live Agent runner emits per-round onContextChange + returns snapshot & detail
  let roundCall = 0;
  const liveSnapshots = [];
  const ctxRunnerMod = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/config": configMod,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": {
        streamChat: async () => {
          roundCall++;
          if (roundCall === 1) {
            return {
              text: "",
              reasoning: "Looking up figures.",
              toolCalls: [
                {
                  callId: "ctx_c1",
                  name: "body_blocks",
                  arguments: '{"types":["figure"],"includeImages":true}',
                },
              ],
              thinkingBlocks: [],
              usage: {
                inputTokens: 3200,
                outputTokens: 80,
                cachedTokens: 1200,
              },
              aborted: false,
              incomplete: "",
            };
          }
          return {
            text: "Figure 4 shows convergence over 20 cycles.",
            reasoning: "",
            toolCalls: [],
            thinkingBlocks: [],
            usage: { inputTokens: 4650, outputTokens: 140, cachedTokens: 2400 },
            aborted: false,
            incomplete: "",
          };
        },
      },
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [
            {
              name: "body_blocks",
              description: "Inspect figures and tables.",
              parameters: { type: "object", properties: {} },
            },
          ],
          briefing: {
            hasPaper: true,
            libraryID: 1,
            itemKey: "ITEM99",
            title: "Aeroengine Intake Study",
            glossaBodyReady: true,
            outline: [],
            semantic: { embeddingConfigured: false, indexedItems: 0 },
          },
          writePolicy: { enabled: false, allowDestructive: false },
          isWriteTool: () => false,
          previewWrite: async (name, args) => ({
            preview: agentApproval.buildWriteApprovalPreview(name, args),
            normalizedArgs: args,
          }),
          execute: async () => ({
            content: [
              {
                type: "text",
                text: '{"ok":true,"data":{"blocks":[{"index":4}]}}',
              },
              { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
            ],
          }),
        }),
        buildAgentSystemPrompt: (base) => `${base}\n[Active paper: ITEM99]`,
      },
    },
    { ztoolkit: { log: () => {} } },
  );

  const ctxOut = await ctxRunnerMod.runAgentTurn({
    config: {
      ...configMod.DEFAULT_CONFIG,
      protocol: "openai-responses",
      model: "gpt-5",
      keys: { api: "sk-test", embed: "" },
    },
    target: { key: "1/ITEM99", label: "Aeroengine Intake Study" },
    turns: [],
    userPrompt: "Analyze Figure 4",
    onDelta: () => {},
    onResetText: () => {},
    onStepsChange: () => {},
    onContextChange: (snap, detail) => {
      liveSnapshots.push({ snap, detail });
    },
    onCancelReady: () => {},
    isStopped: () => false,
  });

  assert.ok(
    liveSnapshots.length >= 3,
    "should emit live updates across rounds",
  );
  assert.ok(ctxOut.contextSnapshot);
  assert.equal(ctxOut.contextSnapshot.mode, "agent");
  assert.equal(ctxOut.contextSnapshot.rounds.length, 2);
  assert.equal(ctxOut.contextSnapshot.rounds[0].toolCalls.length, 1);
  assert.equal(ctxOut.contextSnapshot.rounds[0].toolCalls[0].imageCount, 1);
  assert.ok(ctxOut.contextSnapshot.rounds[0].toolCalls[0].resultTokens > 0);
  assert.ok(ctxOut.contextSnapshot.toolLoopTokens >= 1000);
  assert.equal(ctxOut.contextSnapshot.lastUsage.inputTokens, 4650);
  assert.equal(ctxOut.contextSnapshot.totalUsage.inputTokens, 7850);
  assert.equal(ctxOut.contextSnapshot.totalUsage.outputTokens, 220);
  assert.equal(ctxOut.contextDetail.toolBreakdown.length, 1);
  assert.ok(ctxOut.contextDetail.systemPromptPreview.includes("ITEM99"));
  assert.ok(
    ctxOut.contextDetail.rounds[0].toolCalls[0].argsPreview.includes("figure"),
  );

  // History roundtrip preserves numeric snapshot/rounds and strips ephemeral previews
  const histRaw = historyMod.serializeSessionFile("Aeroengine Intake Study", {
    activeId: "s_ctx",
    sessions: [
      {
        id: "s_ctx",
        title: "Figure 4",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        turns: [
          { role: "user", content: "Old question 1" },
          { role: "assistant", content: "Old answer 1" },
          { role: "user", content: "Analyze Figure 4" },
          {
            role: "assistant",
            content: ctxOut.text,
            contextSnapshot: {
              ...ctxOut.contextSnapshot,
              rounds: ctxOut.contextDetail.rounds,
            },
          },
        ],
      },
    ],
  });
  const histParsed = historyMod.parseSessionFile(histRaw);
  const persistedSnap = histParsed.sessions[0].turns[3].contextSnapshot;
  assert.equal(persistedSnap.mode, "agent");
  assert.equal(persistedSnap.rounds.length, 2);
  assert.equal(persistedSnap.rounds[0].toolCalls[0].tool, "body_blocks");
  assert.equal(persistedSnap.rounds[0].toolCalls[0].imageCount, 1);
  assert.equal(
    persistedSnap.rounds[0].toolCalls[0].argsPreview,
    undefined,
    "ephemeral argsPreview must not be persisted on disk",
  );
  assert.equal(
    persistedSnap.rounds[0].toolCalls[0].resultPreview,
    undefined,
    "ephemeral resultPreview must not be persisted on disk",
  );

  // buildSessionContextOverview: window trimming matches buildHistory identically
  // With 2 exchanges (4 turns), historyLimit=2 leaves 1 slot for the new user
  // prompt and 1 slot for the last assistant turn (which buildHistory drops),
  // so 0 prior exchanges are replayed; historyLimit=3 replays 1 exchange.
  const overviewLim2 = contextMetrics.buildSessionContextOverview({
    turns: histParsed.sessions[0].turns,
    lastContextDetail: ctxOut.contextDetail,
    agentMode: true,
    model: "gpt-5",
    protocol: "openai-responses",
    systemPrompt: "System prompt",
    historyLimit: 2,
    draftText: "Follow up about cycle 15",
    stagedItems: [{ id: "c1", kind: "text", text: "Excerpt text", words: 2 }],
  });
  assert.equal(
    historyMod.buildHistory(histParsed.sessions[0].turns, "Next", 2).length,
    1,
  );
  assert.equal(overviewLim2.includedExchanges, 0);
  assert.equal(overviewLim2.trimmedExchanges, 2);

  const overview = contextMetrics.buildSessionContextOverview({
    turns: histParsed.sessions[0].turns,
    lastContextDetail: ctxOut.contextDetail,
    agentMode: true,
    model: "gpt-5",
    protocol: "openai-responses",
    systemPrompt: "System prompt",
    historyLimit: 3,
    draftText: "Follow up about cycle 15",
    stagedItems: [{ id: "c1", kind: "text", text: "Excerpt text", words: 2 }],
  });
  assert.equal(
    historyMod.buildHistory(histParsed.sessions[0].turns, "Next", 3).length,
    3,
  );
  assert.equal(overview.totalExchanges, 2);
  assert.equal(overview.includedExchanges, 1);
  assert.equal(overview.trimmedExchanges, 1);
  assert.equal(overview.turns[0].inWindow, false);
  assert.equal(overview.turns[1].inWindow, true);
  assert.equal(overview.turns[1].rounds.length, 2);
  assert.ok(overview.draftTokens > 0);
  assert.equal(overview.draftExcerpts, 1);
  assert.ok(overview.segments.some((s) => s.kind === "system"));
  assert.ok(overview.segments.some((s) => s.kind === "tools"));
  assert.ok(overview.segments.some((s) => s.kind === "history"));
  assert.ok(overview.segments.some((s) => s.kind === "draft"));

  // Fast pill readout matches full overview displayTokens
  const quickPill = contextMetrics.computeQuickContextMeter({
    turns: histParsed.sessions[0].turns,
    agentMode: true,
    systemPrompt: "System prompt",
    historyLimit: 3,
    draftText: "Follow up about cycle 15",
    stagedItems: [{ id: "c1", kind: "text", text: "Excerpt text", words: 2 }],
  });
  assert.equal(quickPill.displayTokens, overview.displayTokens);
  assert.equal(quickPill.isLive, false);
}

// =========================================================================
// 14. Page-link item binding, multi-collection / multi-library scopes, and
//     cross-paper static-prompt + immutable per-turn context grounding
// =========================================================================
{
  // A. bindBarePageLinks: binds bare glossa://page/N while sparing code spans & item links
  const rawMd = [
    "See [p.2](glossa://page/2) and [Fig. 5](glossa://page/5).",
    "Already bound: [Myers p.1](glossa://item/1/MYERS01?page=1).",
    "Inline example: `[p.9](glossa://page/9)`",
    "```md",
    "[p.8](glossa://page/8)",
    "```",
  ].join("\n");
  const boundMd = agentLoop.bindBarePageLinks(rawMd, 1, "RIEN02");
  assert.ok(boundMd.includes("[p.2](glossa://item/1/RIEN02?page=2)"));
  assert.ok(boundMd.includes("[Fig. 5](glossa://item/1/RIEN02?page=5)"));
  assert.ok(boundMd.includes("[Myers p.1](glossa://item/1/MYERS01?page=1)"));
  assert.ok(boundMd.includes("`[p.9](glossa://page/9)`"));
  assert.ok(boundMd.includes("[p.8](glossa://page/8)"));

  // B. Multi-collection & multi-library scopes must never collapse to whole library
  const colA = { libraryID: 1, collectionKey: "COL01", name: "02_FanNoise" };
  const colB = { libraryID: 1, collectionKey: "COL02", name: "03_Intake" };
  const libA = { libraryID: 1, name: "My Library" };
  const libB = { libraryID: 2, name: "Aero Group" };

  // Two pinned collections + passive live library root stays `collections`, NOT full library!
  const multiColScope = workspaceScope.resolveEffectiveScope(
    { pinnedCollections: [colA, colB] },
    { kind: "library", libraryID: 1, name: "My Library" },
    true,
    1,
    "My Library",
  );
  assert.equal(multiColScope.kind, "collections");
  assert.equal(multiColScope.collections.length, 2);
  assert.equal(multiColScope.libraries, undefined);

  // Live multi-selected collections in Zotero tree stay `collections`
  const liveMultiCol = workspaceScope.resolveEffectiveScope(
    undefined,
    { kind: "collections", libraryID: 1, collections: [colA, colB] },
    true,
    1,
    "My Library",
  );
  assert.equal(liveMultiCol.kind, "collections");
  assert.equal(liveMultiCol.collections.length, 2);

  // Two pinned libraries resolve cleanly to `libraries`
  const multiLibScope = workspaceScope.resolveEffectiveScope(
    { pinnedLibraries: [libA, libB] },
    { kind: "library", libraryID: 1, name: "My Library" },
    true,
    1,
    "My Library",
  );
  assert.equal(multiLibScope.kind, "libraries");
  assert.equal(multiLibScope.libraries.length, 2);

  // Mixed papers + collections + libraries preserve every pinned dimension
  const mixedScope = workspaceScope.resolveEffectiveScope(
    {
      pinnedItems: [{ itemKey: "P1", libraryID: 1, title: "Paper 1" }],
      pinnedCollections: [colA, colB],
      pinnedLibraries: [libB],
    },
    { kind: "none" },
    true,
    1,
    "My Library",
  );
  assert.equal(mixedScope.kind, "selection");
  assert.equal(mixedScope.items.length, 1);
  assert.equal(mixedScope.collections.length, 2);
  assert.equal(mixedScope.libraries.length, 1);

  // C. TurnContextAnchor persistence + immutable replay header in buildHistory
  const turn1Anchor = {
    scopeKind: "item",
    activeItem: {
      libraryID: 1,
      itemKey: "MYERS01",
      title: "On the acoustic boundary condition in the presence of flow",
      authors: "Myers, M. K.",
      year: 1980,
      page: 1,
    },
  };
  const turn2Anchor = {
    scopeKind: "item",
    activeItem: {
      libraryID: 1,
      itemKey: "RIEN02",
      title:
        "Numerical and Asymptotic Solutions of the Pridmore-Brown Equation",
      authors: "Rienstra, Sjoerd W.",
      year: 1988,
      page: 1,
    },
  };
  assert.notEqual(
    workspaceScope.turnContextSignature(turn1Anchor),
    workspaceScope.turnContextSignature(turn2Anchor),
  );
  // Same paper on a different page keeps the same signature (avoids bubble tag spam)
  assert.equal(
    workspaceScope.turnContextSignature(turn1Anchor),
    workspaceScope.turnContextSignature({
      scopeKind: "item",
      activeItem: { ...turn1Anchor.activeItem, page: 7 },
    }),
  );

  const sessionWithAnchors = historyMod.serializeSessionFile("Glossa Agent", {
    activeId: "s_ground",
    sessions: [
      {
        id: "s_ground",
        title: "Cross-paper grounding",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        context: {
          pinnedCollections: [colA, colB],
          pinnedLibraries: [libA, libB],
          relatedItems: [turn1Anchor.activeItem],
        },
        turns: [
          {
            role: "user",
            content: "这文献是谁写的",
            turnContext: turn1Anchor,
          },
          {
            role: "assistant",
            content: "这篇文献的作者是 M. K. Myers。",
          },
        ],
      },
    ],
  });
  const parsedGround = historyMod.parseSessionFile(sessionWithAnchors);
  assert.equal(parsedGround.sessions[0].context.pinnedCollections.length, 2);
  assert.equal(parsedGround.sessions[0].context.pinnedLibraries.length, 2);
  assert.equal(
    parsedGround.sessions[0].turns[0].turnContext.activeItem.itemKey,
    "MYERS01",
  );
  assert.equal(
    parsedGround.sessions[0].turns[0].turnContext.activeItem.authors,
    "Myers, M. K.",
  );

  const replayMsgs = historyMod.buildHistory(
    parsedGround.sessions[0].turns,
    "这篇文献是谁写的?",
    null,
  );
  assert.ok(
    replayMsgs[0].content.includes("Turn 1 context") &&
      replayMsgs[0].content.includes("1/MYERS01") &&
      replayMsgs[0].content.includes("Myers, M. K."),
    "historical turn replay must anchor Turn 1 to Paper A",
  );

  // D. Static System Prompt + dynamic <turn_context> switch notice + auto page-link binding
  const toolsMod = await loadCjs(
    "src/modules/agent/tools.ts",
    {
      "../../utils/agentApproval": agentApproval,
      "../../utils/mcpProtocol": mcpProtocolMod,
      "../markdownPrep/store": {
        findPreparedBody: async () => undefined,
        readBodyForContext: async () => undefined,
      },
      "../mcp/helpers": {
        extractYear: (s) => (s ? Number(s.slice(0, 4)) : undefined),
        formatCreators: () => [],
        safeField: () => "",
      },
      "../mcp/semanticStore": {
        semanticStore: {
          getStatus: async () => ({
            embeddingConfigured: false,
            indexedItems: 0,
          }),
        },
      },
      "../mcp/toolsRead": { createReadTools: () => [] },
      "../mcp/toolsGlossa": {
        createGlossaTools: () => [],
        extractMarkdownOutline: () => [],
      },
      "../mcp/toolsSemantic": { createSemanticTools: () => [] },
      "../mcp/toolsWrite": { createWriteTools: () => [] },
      "../settings": {
        readAgentWritePolicy: () => ({
          enabled: false,
          allowDestructive: false,
        }),
      },
    },
    { Zotero: { Libraries: { userLibraryID: 1, get: () => undefined } } },
  );

  const staticSys = toolsMod.buildAgentStaticSystemPrompt("Base persona", {
    enabled: false,
    allowDestructive: false,
  });
  assert.ok(
    staticSys.includes(
      "NEVER treat an earlier answer about a different paper as a mistake",
    ),
  );
  assert.ok(staticSys.includes("glossa://item/<libraryID>/<itemKey>?page=7"));

  const turn2CtxBlock = toolsMod.buildAgentTurnContextBlock(
    {
      scopeKind: "item",
      hasPaper: true,
      libraryID: 1,
      itemKey: "RIEN02",
      title: turn2Anchor.activeItem.title,
      authors: turn2Anchor.activeItem.authors,
      year: 1988,
      livePage: 1,
      glossaBodyReady: true,
      outline: [],
      semantic: { embeddingConfigured: false, indexedItems: 0 },
    },
    {
      previousTurnContext: turn1Anchor,
      exchangeNumber: 2,
    },
  );
  assert.ok(
    turn2CtxBlock.includes("Active Paper Switched Since Previous Turn"),
  );
  assert.ok(turn2CtxBlock.includes("1/MYERS01"));
  assert.ok(turn2CtxBlock.includes("1/RIEN02"));
  assert.ok(
    !turn2CtxBlock.includes("Session Linked Papers"),
    "WYSIWYG <turn_context> must not inject implicit session linked paper lists",
  );

  // E. Live Agent runner sends static system prompt, attaches WYSIWYG <turn_context>,
  //    auto-binds bare glossa://page/N, and NEVER auto-links retrieved search papers!
  const seenMsgs = [];
  const streamedDeltas = [];
  let switchRound = 0;
  const switchRunnerMod = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/config": configMod,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": {
        streamChat: async (_cfg, msgs, onDelta) => {
          seenMsgs.push(msgs);
          switchRound++;
          if (switchRound === 1) {
            // Simulate Agent inspecting another library item during search
            return {
              text: "",
              reasoning: "",
              toolCalls: [
                {
                  callId: "s_ref",
                  name: "item_get",
                  arguments: '{"itemKey":"SEARCH99"}',
                },
              ],
              thinkingBlocks: [],
              aborted: false,
              incomplete: "",
            };
          }
          const reply =
            "当前作者是 Sjoerd W. Rienstra（见 [p.1](glossa://page/1)）。";
          onDelta({ text: reply, reasoning: "" });
          return {
            text: reply,
            reasoning: "",
            toolCalls: [],
            thinkingBlocks: [],
            aborted: false,
            incomplete: "",
          };
        },
      },
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [
            {
              name: "item_get",
              description: "get item",
              parameters: { type: "object" },
            },
          ],
          briefing: {
            scopeKind: "item",
            hasPaper: true,
            libraryID: 1,
            itemKey: "RIEN02",
            title: turn2Anchor.activeItem.title,
            authors: "Rienstra, Sjoerd W.",
            year: 1988,
            livePage: 1,
            glossaBodyReady: true,
            outline: [],
            semantic: { embeddingConfigured: false, indexedItems: 0 },
          },
          writePolicy: { enabled: false, allowDestructive: false },
          isWriteTool: () => false,
          previewWrite: async (name, args) => ({
            preview: agentApproval.buildWriteApprovalPreview(name, args),
            normalizedArgs: args,
          }),
          execute: async () => ({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  data: {
                    key: "SEARCH99",
                    libraryID: 1,
                    title: "Unrequested Candidate Paper",
                  },
                }),
              },
            ],
          }),
        }),
        buildAgentStaticSystemPrompt: toolsMod.buildAgentStaticSystemPrompt,
        buildAgentTurnContextBlock: toolsMod.buildAgentTurnContextBlock,
        buildAgentSystemPrompt: toolsMod.buildAgentSystemPrompt,
      },
    },
    { ztoolkit: { log: () => {} } },
  );

  const switchOut = await switchRunnerMod.runAgentTurn({
    config: {
      ...configMod.DEFAULT_CONFIG,
      protocol: "openai-responses",
      keys: { api: "sk-test", embed: "" },
    },
    target: { key: "1/RIEN02", label: turn2Anchor.activeItem.title },
    turns: parsedGround.sessions[0].turns,
    userPrompt: "这篇文献是谁写的?",
    previousTurnContext: turn1Anchor,
    onDelta: (d) => streamedDeltas.push(d.text),
    onResetText: () => {},
    onStepsChange: () => {},
    onCancelReady: () => {},
    isStopped: () => false,
  });

  // System message stays free of dynamic active-paper details!
  assert.ok(!seenMsgs[0][0].content.includes("RIEN02"));
  // Turn 1 historical user message carries Myers anchor; Turn 2 carries WYSIWYG switch notice!
  assert.ok(seenMsgs[0][1].content.includes("1/MYERS01"));
  assert.ok(
    seenMsgs[0][3].content.includes('<turn_context turn="2">') &&
      seenMsgs[0][3].content.includes(
        "Active Paper Switched Since Previous Turn",
      ),
  );
  // Bare [p.1](glossa://page/1) auto-bound to [p.1](glossa://item/1/RIEN02?page=1) in BOTH stream & final!
  assert.ok(streamedDeltas[0].includes("glossa://item/1/RIEN02?page=1"));
  assert.ok(switchOut.text.includes("glossa://item/1/RIEN02?page=1"));
  assert.equal(switchOut.resolvedTurnContext.activeItem.itemKey, "RIEN02");
  assert.equal(
    switchOut.resolvedTurnContext.activeItem.authors,
    "Rienstra, Sjoerd W.",
  );
  assert.equal(
    switchOut.touchedItems,
    undefined,
    "Agent search tool calls must never auto-link papers into session state",
  );
}

// =========================================================================
// 15. Review Hardening Regressions (A01, A02, A03, B02)
// =========================================================================
{
  // A01: Strict multimodal-error classification (never retry 401/429/500/timeout)
  assert.equal(
    agentLoop.isMultimodalUnsupportedError("HTTP 401: invalid api key"),
    false,
  );
  assert.equal(
    agentLoop.isMultimodalUnsupportedError("HTTP 429: rate limit exceeded"),
    false,
  );
  assert.equal(
    agentLoop.isMultimodalUnsupportedError("HTTP 503: upstream unavailable"),
    false,
  );
  assert.equal(
    agentLoop.isMultimodalUnsupportedError("Request timed out"),
    false,
  );
  assert.equal(
    agentLoop.isMultimodalUnsupportedError(
      "HTTP 400: image_url is not supported by this model",
    ),
    true,
  );
  assert.equal(
    agentLoop.isMultimodalUnsupportedError(
      "HTTP 400: This model does not support vision inputs",
    ),
    true,
  );

  // B02: Structured JSON-safe truncation preserves valid JSON syntax
  const bigJson = JSON.stringify({
    ok: true,
    data: { text: "A".repeat(4000) },
  });
  const trunc = agentLoop.truncateToolOutput(bigJson, 500);
  assert.equal(trunc.truncated, true);
  assert.ok(trunc.text.length <= 500);
  const parsedTrunc = JSON.parse(trunc.text);
  assert.equal(parsedTrunc.truncated, true);
  assert.equal(parsedTrunc.originalLength, bigJson.length);

  // A01 + A02 + A03 + B02 end-to-end Agent runner regressions
  // 1) HTTP 429 with images does NOT strip images & retry
  let calls429 = 0;
  const r429 = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/config": configMod,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": {
        streamChat: async () => {
          calls429++;
          throw new Error("HTTP 429: rate limit exceeded");
        },
      },
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [],
          briefing: { scopeKind: "none", hasPaper: false, libraryID: 1 },
          writePolicy: { enabled: false, allowDestructive: false },
          isWriteTool: () => false,
          previewWrite: async (_n, a) => ({
            preview: {
              actionKind: "x",
              risk: "normal",
              summary: "x",
              details: [],
            },
            normalizedArgs: a,
          }),
          execute: async () => ({ content: [{ type: "text", text: "{}" }] }),
        }),
        buildAgentStaticSystemPrompt: (s) => s,
        buildAgentTurnContextBlock: () => "",
        buildAgentSystemPrompt: (s) => s,
      },
    },
    { ztoolkit: { log: () => {} } },
  );
  await assert.rejects(
    () =>
      r429.runAgentTurn({
        config: {
          ...configMod.DEFAULT_CONFIG,
          protocol: "openai-responses",
          keys: { api: "sk-test", embed: "" },
        },
        target: { key: "ws:global", label: "Global" },
        turns: [],
        userPrompt: "Inspect image",
        userImages: [{ mimeType: "image/png", data: "AAAA" }],
        onDelta: () => {},
        onResetText: () => {},
        onStepsChange: () => {},
        onCancelReady: () => {},
        isStopped: () => false,
      }),
    /429/,
  );
  assert.equal(calls429, 1, "429 error must never trigger image-strip retry");

  // 2) A01: Incomplete model stream NEVER executes tool calls
  let executedIncompleteTool = 0;
  const rInc = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/config": configMod,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": {
        streamChat: async () => ({
          text: "Partial answer",
          reasoning: "",
          toolCalls: [
            { callId: "c1", name: "body_search", arguments: '{"query":"x"}' },
          ],
          thinkingBlocks: [],
          aborted: false,
          incomplete: "stream_truncated",
        }),
      },
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [],
          briefing: { scopeKind: "none", hasPaper: false, libraryID: 1 },
          writePolicy: { enabled: false, allowDestructive: false },
          isWriteTool: () => false,
          previewWrite: async (_n, a) => ({
            preview: {
              actionKind: "x",
              risk: "normal",
              summary: "x",
              details: [],
            },
            normalizedArgs: a,
          }),
          execute: async () => {
            executedIncompleteTool++;
            return { content: [{ type: "text", text: "{}" }] };
          },
        }),
        buildAgentStaticSystemPrompt: (s) => s,
        buildAgentTurnContextBlock: () => "",
        buildAgentSystemPrompt: (s) => s,
      },
    },
    { ztoolkit: { log: () => {} } },
  );
  const incOut = await rInc.runAgentTurn({
    config: {
      ...configMod.DEFAULT_CONFIG,
      protocol: "openai-responses",
      keys: { api: "sk-test", embed: "" },
    },
    target: { key: "ws:global", label: "Global" },
    turns: [],
    userPrompt: "Search",
    onDelta: () => {},
    onResetText: () => {},
    onStepsChange: () => {},
    onCancelReady: () => {},
    isStopped: () => false,
  });
  assert.equal(executedIncompleteTool, 0);
  assert.equal(incOut.incomplete, "stream_truncated");

  // 3) A02: Stop resolves immediately during a hanging read tool & bounds concurrency <= 3
  let activeReads = 0;
  let peakReads = 0;
  let releaseHangingRead;
  const rConc = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/config": configMod,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": {
        streamChat: async (_cfg, msgs) => {
          if (msgs.some((m) => m.role === "tool")) {
            return {
              text: "Done",
              reasoning: "",
              toolCalls: [],
              thinkingBlocks: [],
              aborted: false,
              incomplete: "",
            };
          }
          return {
            text: "",
            reasoning: "",
            toolCalls: Array.from({ length: 6 }, (_, i) => ({
              callId: `r_${i}`,
              name: "body_search",
              arguments: JSON.stringify({ query: `q${i}` }),
            })),
            thinkingBlocks: [],
            aborted: false,
            incomplete: "",
          };
        },
      },
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [],
          briefing: { scopeKind: "none", hasPaper: false, libraryID: 1 },
          writePolicy: { enabled: false, allowDestructive: false },
          isWriteTool: () => false,
          previewWrite: async (_n, a) => ({
            preview: {
              actionKind: "x",
              risk: "normal",
              summary: "x",
              details: [],
            },
            normalizedArgs: a,
          }),
          execute: async (_name, args) => {
            activeReads++;
            peakReads = Math.max(peakReads, activeReads);
            if (args.query === "q0") {
              await new Promise((resolve) => {
                releaseHangingRead = resolve;
              });
            } else {
              await Promise.resolve();
            }
            activeReads--;
            return {
              content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
            };
          },
        }),
        buildAgentStaticSystemPrompt: (s) => s,
        buildAgentTurnContextBlock: () => "",
        buildAgentSystemPrompt: (s) => s,
      },
    },
    { ztoolkit: { log: () => {} } },
  );
  let stopped = false;
  const stopSubs = new Set();
  const lateStepUpdates = [];
  const runPromise = rConc.runAgentTurn({
    config: {
      ...configMod.DEFAULT_CONFIG,
      protocol: "openai-responses",
      keys: { api: "sk-test", embed: "" },
    },
    target: { key: "ws:global", label: "Global" },
    turns: [],
    userPrompt: "Many reads",
    onDelta: () => {},
    onResetText: () => {},
    onStepsChange: (st) => {
      if (stopped) lateStepUpdates.push(st);
    },
    onCancelReady: () => {},
    onStop: (fn) => {
      stopSubs.add(fn);
      return () => stopSubs.delete(fn);
    },
    isStopped: () => stopped,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(peakReads <= 3, `Read concurrency must be <= 3, got ${peakReads}`);
  stopped = true;
  for (const fn of stopSubs) fn();
  const stoppedOut = await runPromise;
  assert.equal(stoppedOut.aborted, true);
  // Release hanging read after stop; it must not emit late callbacks
  releaseHangingRead?.();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lateStepUpdates.length, 0);

  // 4) A03: Same-batch duplicate writes deduped + executed with normalizedArgs +
  //    post-write LLM failure preserves write audit trail instead of throwing
  let writeExecCalls = [];
  let approvalBatches = [];
  let llmStep = 0;
  let secondWriteId = "w2";
  const rWrite = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/config": configMod,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": {
        streamChat: async () => {
          llmStep++;
          if (llmStep === 1) {
            return {
              text: "",
              reasoning: "",
              toolCalls: [
                {
                  callId: "w1",
                  name: "tags_update",
                  arguments: JSON.stringify({
                    action: "add",
                    itemKeys: ["A1"],
                    tags: ["Aero"],
                  }),
                },
                {
                  callId: secondWriteId,
                  name: "tags_update",
                  arguments: JSON.stringify({
                    action: "add",
                    itemKeys: ["A1"],
                    tags: [secondWriteId === "w2" ? "Aero" : "Other"],
                    libraryID: 1,
                  }),
                },
              ],
              thinkingBlocks: [],
              aborted: false,
              incomplete: "",
            };
          }
          throw new Error("HTTP 503: upstream crashed after write");
        },
      },
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [],
          briefing: { scopeKind: "none", hasPaper: false, libraryID: 1 },
          writePolicy: { enabled: true, allowDestructive: false },
          isWriteTool: (n) => n === "tags_update",
          previewWrite: async (_name, args) => ({
            preview: {
              actionKind: "tags-add",
              risk: "normal",
              summary: "Add tag Aero",
              details: [],
            },
            normalizedArgs: {
              libraryID: 1,
              action: args.action,
              itemKeys: args.itemKeys,
              tags: args.tags,
            },
          }),
          execute: async (_name, args) => {
            writeExecCalls.push(args);
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ ok: true, data: { updated: ["A1"] } }),
                },
              ],
            };
          },
        }),
        buildAgentStaticSystemPrompt: (s) => s,
        buildAgentTurnContextBlock: () => "",
        buildAgentSystemPrompt: (s) => s,
      },
    },
    { ztoolkit: { log: () => {} } },
  );
  const runWrites = () =>
    rWrite.runAgentTurn({
      config: {
        ...configMod.DEFAULT_CONFIG,
        protocol: "openai-responses",
        keys: { api: "sk-test", embed: "" },
      },
      target: { key: "ws:global", label: "Global" },
      turns: [],
      userPrompt: "Tag A1",
      requestApproval: async (batch) => {
        approvalBatches.push(batch);
        return {
          cancelled: false,
          approvedIds: batch.items.map((it) => it.callId),
        };
      },
      onDelta: () => {},
      onResetText: () => {},
      onStepsChange: () => {},
      onCancelReady: () => {},
      isStopped: () => false,
    });
  for (const invalidId of ["w1", ""]) {
    secondWriteId = invalidId;
    llmStep = 0;
    await assert.rejects(runWrites(), /agent-invalid-tool-ids/);
    assert.equal(approvalBatches.length, 0);
    assert.equal(writeExecCalls.length, 0);
  }
  secondWriteId = "w2";
  llmStep = 0;
  const writeOut = await runWrites();
  assert.equal(approvalBatches.length, 1);
  assert.equal(
    approvalBatches[0].items.length,
    1,
    "Equivalent writes in same batch must deduplicate into one approval item",
  );
  assert.equal(
    writeExecCalls.length,
    1,
    "Equivalent write must execute strictly once",
  );
  assert.equal(
    writeExecCalls[0].libraryID,
    1,
    "Execution must use exact previewed normalizedArgs",
  );
  assert.ok(
    writeOut.text.includes("503"),
    "Post-write LLM error must return committed error note instead of throwing",
  );
  assert.equal(
    writeOut.steps.filter(
      (s) => s.write && s.approval === "approved" && s.status === "done",
    ).length,
    1,
  );

  // 5) B02: Older round tool images are evicted before later rounds while latest round stays
  const observedRoundImages = [];
  let imgStep = 0;
  const rImgEvict = await loadCjs(
    "src/modules/agent/runner.ts",
    {
      "../../utils/agentLoop": agentLoop,
      "../../utils/contextMetrics": contextMetrics,
      "../../utils/config": configMod,
      "../../utils/history": historyMod,
      "../../utils/locale": { getString: (k) => k },
      "../llm": {
        streamChat: async (_cfg, msgs) => {
          imgStep++;
          observedRoundImages.push(
            msgs
              .filter((m) => m.role === "tool")
              .map((m) => (m.images ? m.images.length : 0)),
          );
          if (imgStep === 1) {
            return {
              text: "",
              reasoning: "",
              toolCalls: [
                {
                  callId: "img1",
                  name: "body_blocks",
                  arguments: '{"pageStart":1}',
                },
              ],
              thinkingBlocks: [],
              aborted: false,
              incomplete: "",
            };
          }
          if (imgStep === 2) {
            return {
              text: "",
              reasoning: "",
              toolCalls: [
                {
                  callId: "img2",
                  name: "body_blocks",
                  arguments: '{"pageStart":2}',
                },
              ],
              thinkingBlocks: [],
              aborted: false,
              incomplete: "",
            };
          }
          return {
            text: "Analyzed both figures.",
            reasoning: "",
            toolCalls: [],
            thinkingBlocks: [],
            aborted: false,
            incomplete: "",
          };
        },
      },
      "./tools": {
        createAgentToolbox: async () => ({
          declarations: [],
          briefing: { scopeKind: "none", hasPaper: false, libraryID: 1 },
          writePolicy: { enabled: false, allowDestructive: false },
          isWriteTool: () => false,
          previewWrite: async (_n, a) => ({
            preview: {
              actionKind: "x",
              risk: "normal",
              summary: "x",
              details: [],
            },
            normalizedArgs: a,
          }),
          execute: async () => ({
            content: [
              { type: "text", text: JSON.stringify({ ok: true, data: {} }) },
              { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
            ],
          }),
        }),
        buildAgentStaticSystemPrompt: (s) => s,
        buildAgentTurnContextBlock: () => "",
        buildAgentSystemPrompt: (s) => s,
      },
    },
    { ztoolkit: { log: () => {} } },
  );
  await rImgEvict.runAgentTurn({
    config: {
      ...configMod.DEFAULT_CONFIG,
      protocol: "openai-responses",
      keys: { api: "sk-test", embed: "" },
    },
    target: { key: "ws:global", label: "Global" },
    turns: [],
    userPrompt: "Compare figures",
    onDelta: () => {},
    onResetText: () => {},
    onStepsChange: () => {},
    onCancelReady: () => {},
    isStopped: () => false,
  });
  assert.deepEqual(Array.from(observedRoundImages[1]), [1]);
  assert.deepEqual(
    Array.from(observedRoundImages[2]),
    [0, 1],
    "Round 1 tool image must be evicted before Round 3 while Round 2 image remains",
  );

  // 6) v0.4.1 Action-level destructive write gating (`body_convert:delete_body`,
  //    `semantic_index:clear`, `board_write:remove`)
  assert.equal(
    agentApproval.isAgentDestructiveCall("body_convert", {
      action: "enqueue",
    }),
    false,
  );
  assert.equal(
    agentApproval.isAgentDestructiveCall("body_convert", {
      action: "delete_body",
    }),
    true,
  );
  assert.equal(
    agentApproval.isAgentDestructiveCall("semantic_index", {
      action: "index",
    }),
    false,
  );
  assert.equal(
    agentApproval.isAgentDestructiveCall("semantic_index", {
      action: "clear",
    }),
    true,
  );
  assert.equal(
    agentApproval.isAgentDestructiveCall("board_write", { action: "add" }),
    false,
  );
  assert.equal(
    agentApproval.isAgentDestructiveCall("board_write", { action: "remove" }),
    true,
  );
  const filteredBodySchema = agentApproval.filterDestructiveActionsFromSchema(
    "body_convert",
    {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["enqueue", "cancel", "retry", "delete_body"],
        },
      },
    },
    false,
  );
  assert.deepEqual(Array.from(filteredBodySchema.properties.action.enum), [
    "enqueue",
    "cancel",
    "retry",
  ]);
  const boardRmPreview = agentApproval.buildWriteApprovalPreview(
    "board_write",
    { action: "remove", ids: ["c1"] },
  );
  assert.equal(boardRmPreview.risk, "destructive");
}

console.log("check-agent-tools: all assertions passed");
