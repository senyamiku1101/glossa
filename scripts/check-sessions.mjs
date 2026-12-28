/* global console, URL, setTimeout */
// Run the shipped store and runner with in-memory Zotero services.
// No user profile, files, or API requests are touched.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

async function load(path, imports = {}, globals = {}) {
  const source = await readFile(new URL("../" + path, import.meta.url), "utf8");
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
    require(name) {
      assert.ok(name in imports, "Unexpected dependency: " + name);
      return imports[name];
    },
    ...globals,
  });
  return module.exports;
}
// Credential replacement must not first delete the only stored login.
{
  const saved = new Map();
  let fail = false;
  const logins = {
    findLogins: () => [...saved.values()],
    addLoginAsync: async (login) => saved.set(login.username, login),
    modifyLogin: (old, next) => {
      assert.equal(old, saved.get(next.username));
      if (fail) throw new Error("locked");
      saved.set(next.username, next);
    },
    removeLogin: (login) => saved.delete(login.username),
  };
  const legacy = new Map([["test.embed.key", "old-pref"]]);
  const secrets = await load(
    "src/utils/secrets.ts",
    {
      "../../package.json": {
        config: { addonRef: "test", addonName: "Test", prefsPrefix: "test" },
      },
    },
    {
      Services: { logins },
      Components: {
        Constructor: () =>
          class Login {
            constructor(_origin, _action, _realm, username, password) {
              Object.assign(this, { username, password });
            }
          },
      },
      Zotero: {
        Prefs: {
          get: (key) => legacy.get(key),
          clear: (key) => legacy.delete(key),
        },
      },
      ztoolkit: { log() {} },
    },
  );
  await secrets.setSecret("api.key", "original");
  fail = true;
  await assert.rejects(secrets.setSecret("api.key", "replacement"), /locked/);
  assert.equal(secrets.getSecret("api.key"), "original");
  fail = false;
  await secrets.setSecret("api.key", "replacement");
  assert.equal(secrets.getSecret("api.key"), "replacement");
  await secrets.setSecret("api.key", "");
  assert.equal(saved.size, 0);
  delete logins.addLoginAsync;
  await secrets.migrateLegacySecrets();
  assert.equal(legacy.get("test.embed.key"), "old-pref");
  logins.addLogin = (login) => saved.set(login.username, login);
  await secrets.migrateLegacySecrets();
  assert.equal(legacy.size, 0);
  assert.equal(secrets.getSecret("embed.key"), "old-pref");
}

const history = await load("src/utils/history.ts");
const agentLoop = await load("src/utils/agentLoop.ts");
const contextMetrics = await load("src/utils/contextMetrics.ts");
const { splitTranslationSource } = await load("src/utils/translation.ts");
const disk = new Map();
let serial = 0;
let deleteObserver;
let failWrites = false;
const io = {
  exists: async (path) => disk.has(path),
  readUTF8: async (path) => disk.get(path),
  writeUTF8: async (path, text) => {
    if (failWrites) throw new Error("disk full");
    disk.set(path, text);
  },
  makeDirectory: async () => {},
  remove: async (path) => disk.delete(path),
};
const globals = {
  Zotero: {
    Utilities: { randomString: () => "session" + ++serial },
    Libraries: { get: () => ({ libraryType: "user", editable: true }) },
    Notifier: {
      registerObserver: (observer) => {
        deleteObserver = observer;
        return "observer";
      },
      unregisterObserver() {},
    },
  },
  ztoolkit: { log() {} },
};
const workspaceScope = await load("src/utils/workspaceScope.ts");
const { ConversationStore } = await load(
  "src/modules/conversations.ts",
  {
    "../../package.json": { config: { addonRef: "glossa" } },
    "../utils/paths": {
      io: () => io,
      conversationsDir: () => "/sessions",
      paths: () => ({ join: (...parts) => parts.join("/") }),
    },
    "../utils/history": history,
    "../utils/workspaceScope": workspaceScope,
  },
  globals,
);
const flush = async (store) => {
  // Wait for the real serialized write queue, including its cleanup handlers.
  while (store.writes.size) await Promise.all([...store.writes.values()]);
};
const pair = [
  {
    role: "user",
    content: "First\n  question",
    source: { text: "source passage", truncated: false },
  },
  { role: "assistant", content: "Answer", reasoning: "private reasoning" },
];
const oldRaw = history.serializeConversation("Paper", pair);
disk.set("/sessions/u_PAPER.json", oldRaw);
const store = new ConversationStore();
store.init();
const convo = await store.ensureLoaded("1/PAPER", "Paper");
assert.equal(convo.sessions.length, 1);
assert.equal(store.active("1/PAPER").title, "First question");
assert.equal(store.active("1/PAPER").turns[0].source.text, "source passage");
assert.equal(disk.get("/sessions/u_PAPER.json.v1.bak"), oldRaw);
assert.equal(
  disk.get("/sessions/u_PAPER.json"),
  oldRaw,
  "read should not overwrite v1",
);

const legacyId = convo.activeId;
const second = store.createSession("1/PAPER");
assert.equal(convo.sessions.length, 2, "new keeps previous history");
assert.equal(convo.sessions[0].turns.length, 2);
assert.equal(store.createSession("1/PAPER").id, second.id, "reuse empty draft");
store.renameSession("1/PAPER", second.id, "  Methods\n  & limits  ");
assert.equal(second.title, "Methods & limits");
store.startPending("1/PAPER", second.id, "Second question");
store.setBusy("1/PAPER", second.id);
store.selectSession("1/PAPER", legacyId);
store.updatePending("1/PAPER", second.id, "streamed", "reasoning");
assert.equal(store.active("1/PAPER").pending, undefined);
assert.equal(second.pending.text, "streamed");
store.setPendingStage("1/PAPER", second.id, "translating");
assert.equal(second.pending.stage, "translating");
store.updatePending("1/PAPER", second.id, "draft text", "draft reasoning");
store.setPendingStage("1/PAPER", second.id, "reviewing");
assert.equal(
  second.pending.text,
  "",
  "a phase change clears the previous phase's output",
);
assert.equal(second.pending.reasoning, "");
store.updatePending("1/PAPER", second.id, "review text", "review reasoning");
store.setPendingStage("1/PAPER", second.id, "reviewing");
assert.equal(second.pending.text, "review text", "same stage keeps the stream");
assert.equal(
  store.deleteSession("1/PAPER", second.id),
  false,
  "running session cannot be deleted",
);
store.commitPending("1/PAPER", second.id, pair[0], pair[1]);
store.setBusy(undefined);
await flush(store);
const persisted = JSON.parse(disk.get("/sessions/u_PAPER.json"));
assert.equal(persisted.version, 2);
assert.equal(persisted.activeId, legacyId);
assert.equal(persisted.sessions[1].turns.length, 2);
assert.equal(persisted.sessions[1].title, "Methods & limits");
assert.ok(!disk.get("/sessions/u_PAPER.json").includes("private reasoning"));
assert.equal(disk.get("/sessions/u_PAPER.json.v1.bak"), oldRaw);

const restored = new ConversationStore();
await restored.ensureLoaded("1/PAPER");
assert.equal(restored.get("1/PAPER").sessions.length, 2);
assert.equal(restored.active("1/PAPER").id, legacyId);
restored.deleteSession("1/PAPER", legacyId);
assert.equal(restored.active("1/PAPER").id, second.id);
restored.deleteSession("1/PAPER", second.id);
assert.equal(restored.get("1/PAPER").sessions.length, 1);
assert.equal(restored.active("1/PAPER").turns.length, 0);
await flush(restored);

// Malformed or future-format files must not be overwritten with an empty chat.
for (const raw of [
  '{"version":99}',
  '{"version":2,"sessions":[]}',
  "{broken",
]) {
  disk.set("/sessions/u_BAD.json", raw);
  const damaged = new ConversationStore();
  const bad = await damaged.ensureLoaded("1/BAD");
  assert.equal(bad.storageError, true);
  assert.equal(bad.loaded, false);
  assert.equal(damaged.createSession("1/BAD"), undefined);
  damaged.renameSession("1/BAD", bad.activeId, "test");
  await damaged.retryStorage("1/BAD");
  await flush(damaged);
  assert.equal(
    disk.get("/sessions/u_BAD.json"),
    raw,
    "retry must not replace an unreadable file",
  );
  assert.equal(bad.storageError, true);
  disk.set("/sessions/u_BAD.json", oldRaw);
  await damaged.retryStorage("1/BAD");
  assert.equal(bad.loaded, true);
  assert.equal(bad.storageError, false);
  assert.equal(damaged.active("1/BAD").turns[1].content, "Answer");
  assert.equal(disk.get("/sessions/u_BAD.json"), oldRaw);
}
assert.equal(
  history.parseSessionFile(
    JSON.stringify({
      version: 2,
      sessions: [persisted.sessions[0], persisted.sessions[0]],
    }),
  ),
  undefined,
);
assert.equal(
  history.parseSessionFile(
    JSON.stringify({
      ...persisted,
      activeId: "missing",
    }),
  ).activeId,
  legacyId,
);

// A write failure must retain in-memory history and block destructive actions.
const failing = new ConversationStore();
await failing.ensureLoaded("1/FAIL");
const failedId = failing.active("1/FAIL").id;
failWrites = true;
failing.commitPending("1/FAIL", failedId, pair[0], pair[1]);
await flush(failing);
assert.equal(failing.get("1/FAIL").storageError, true);
assert.equal(failing.active("1/FAIL").turns.length, 2);
assert.equal(failing.deleteSession("1/FAIL", failedId), false);
failWrites = false;
await failing.retryStorage("1/FAIL");
assert.equal(failing.get("1/FAIL").storageError, false);
assert.equal(
  JSON.parse(disk.get("/sessions/u_FAIL.json")).sessions[0].turns[1].content,
  "Answer",
);

// The inspector's ephemeral details belong to the last answer only.
const recoveredSession = failing.active("1/FAIL");
const commitWithDetails = () => {
  failing.startPending("1/FAIL", failedId, "Question");
  failing.updatePendingContext("1/FAIL", failedId, {}, { rounds: [1] });
  failing.commitPending("1/FAIL", failedId, ...pair);
};
commitWithDetails();
assert.equal(failing.deleteExchange("1/FAIL", failedId, 1), true);
assert.ok(
  recoveredSession.lastContextDetail,
  "deleting an older exchange keeps the latest detail",
);
failing.commitPending("1/FAIL", failedId, ...pair);
assert.equal(recoveredSession.lastContextDetail, undefined);
commitWithDetails();
assert.equal(failing.deleteExchange("1/FAIL", failedId, 5), true);
assert.equal(recoveredSession.lastContextDetail, undefined);
await flush(failing);

// Deleting a translation result removes its question too and persists at once.
const deleteStore = new ConversationStore();
await deleteStore.ensureLoaded("1/DELETE");
const deleteSessionId = deleteStore.active("1/DELETE").id;
const translate = (source, text) => [
  { role: "user", content: source },
  {
    role: "assistant",
    content: text,
    translation: { mode: "quick", source, status: "draft" },
  },
];
deleteStore.commitPending(
  "1/DELETE",
  deleteSessionId,
  ...translate("First source", "First translation"),
);
deleteStore.commitPending(
  "1/DELETE",
  deleteSessionId,
  ...translate("Second source", "Second translation"),
);
assert.equal(
  deleteStore.deleteTranslation("1/DELETE", deleteSessionId, 0),
  false,
  "a user turn is not a translation",
);
assert.equal(
  deleteStore.deleteTranslation("1/DELETE", deleteSessionId, 9),
  false,
  "out-of-range turn index is refused",
);
deleteStore.setBusy("1/DELETE", deleteSessionId);
assert.equal(
  deleteStore.deleteTranslation("1/DELETE", deleteSessionId, 1),
  false,
  "running session cannot drop a turn",
);
deleteStore.setBusy(undefined);
assert.equal(
  deleteStore.deleteTranslation("1/DELETE", deleteSessionId, 1),
  true,
);
assert.equal(deleteStore.active("1/DELETE").turns.length, 2);
assert.equal(deleteStore.active("1/DELETE").turns[0].content, "Second source");
assert.equal(
  deleteStore.active("1/DELETE").title,
  "Second source",
  "automatic title follows the first remaining question",
);
assert.equal(
  deleteStore.deleteTranslation("1/DELETE", deleteSessionId, 1),
  true,
);
assert.equal(deleteStore.active("1/DELETE").turns.length, 0);
assert.equal(deleteStore.active("1/DELETE").title, "");
await flush(deleteStore);
const deletedSession = JSON.parse(disk.get("/sessions/u_DELETE.json"));
assert.equal(deletedSession.sessions[0].turns.length, 0);

// Answers that are not translations are outside this action's scope.
const plainStore = new ConversationStore();
await plainStore.ensureLoaded("1/PLAIN");
const plainId = plainStore.active("1/PLAIN").id;
plainStore.commitPending(
  "1/PLAIN",
  plainId,
  { role: "user", content: "Question" },
  { role: "assistant", content: "Answer" },
);
assert.equal(
  plainStore.deleteTranslation("1/PLAIN", plainId, 1),
  false,
  "deleteTranslation keeps translation-only scope",
);
assert.equal(
  plainStore.deleteExchange("1/PLAIN", plainId, 1),
  true,
  "deleteExchange removes any Q&A exchange cleanly",
);
assert.equal(plainStore.active("1/PLAIN").turns.length, 0);
await flush(plainStore);

// Exercise the real async runner: switching sessions during context building
// must neither mix the request history nor send the reply into the new session.
const runStore = new ConversationStore();
await runStore.ensureLoaded("1/RUN");
const runId = runStore.active("1/RUN").id;
runStore.commitPending("1/RUN", runId, ...pair);
let built;
const buildGate = new Promise((resolve) => {
  built = resolve;
});
let receivedMessages;
const { runner } = await load("src/modules/runner.ts", {
  "../utils/locale": { getString: (key) => key },
  "../utils/agentLoop": agentLoop,
  "../utils/config": { DEFAULT_SYSTEM_PROMPT: "System" },
  "../utils/contextMetrics": contextMetrics,
  "../utils/history": history,
  "../utils/translation": { splitTranslationSource },
  "./agent/runner": {
    runAgentTurn: async () => ({
      text: "",
      reasoning: "",
      steps: [],
      aborted: false,
      incomplete: "",
    }),
  },
  "./translation": { withGlossary: (prompt) => prompt },
  "./glossary": { glossary: { snapshot: async () => ({ match: () => [] }) } },
  "./conversations": { conversations: runStore },
  "./settings": {
    readActiveConfig: () => ({
      chatNumber: { enabled: false },
      systemPrompt: "",
    }),
    resolveAgentConfig: () => ({
      config: { chatNumber: { enabled: false }, systemPrompt: "" },
    }),
    readAgentMaxSteps: () => 10,
  },
  "./llm": {
    streamChat: async (_config, messages, delta) => {
      receivedMessages = messages;
      delta({ text: "Reply in original session", reasoning: "" });
      return { text: "Reply in original session" };
    },
  },
});
const answer = runner.ask({
  target: { key: "1/RUN", label: "Run paper" },
  sessionId: runId,
  display: "Follow-up",
  build: async () => {
    await buildGate;
    return { prompt: "New context with follow-up", compact: "Follow-up" };
  },
});
await Promise.resolve();
await Promise.resolve();
const other = runStore.createSession("1/RUN");
assert.notEqual(other.id, runId);
built();
assert.equal(await answer, true);
assert.equal(other.turns.length, 0);
assert.equal(runStore.active("1/RUN").id, other.id);
assert.equal(runStore.get("1/RUN").sessions[0].turns.length, 4);
assert.equal(receivedMessages[1].content, pair[0].content);
assert.equal(receivedMessages.at(-1).content, "New context with follow-up");
await flush(runStore);

// Moderate multi-paragraph text stays in one combined request instead of
// repeating the full translation prompt; very long inputs prefer paragraph
// breaks (`\n\n`) before sentence boundaries.
const threeParagraphs = [
  "First paragraph explains the intake duct geometry. ".repeat(12).trim(),
  "Second paragraph describes the distorted axial mean flow. "
    .repeat(11)
    .trim(),
  "Third paragraph summarizes the acoustic mode propagation. "
    .repeat(11)
    .trim(),
].join("\n\n");
assert.ok(threeParagraphs.length > 1800 && threeParagraphs.length < 3500);
assert.deepEqual(Array.from(splitTranslationSource(threeParagraphs)), [
  threeParagraphs,
]);

const bigParaA = "Paragraph A describes steady intake distortion. "
  .repeat(45)
  .trim();
const bigParaB = "Paragraph B analyzes fan tone propagation. "
  .repeat(45)
  .trim();
assert.deepEqual(
  Array.from(splitTranslationSource(`${bigParaA}\n\n${bigParaB}`)),
  [bigParaA, bigParaB],
);

// A very long paragraph is translated in verified pieces. An unmarked response
// is retried at a smaller size instead of being saved as a complete translation.
const longSource = Array.from(
  { length: 70 },
  (_, index) =>
    `Sentence ${index} explains a different part of the experiment.`,
).join(" ");
const initialPieces = splitTranslationSource(longSource);
assert.ok(initialPieces.length > 1);
assert.equal(initialPieces.join(" "), longSource);
assert.ok(initialPieces.every((piece) => piece.length <= 3500));
const translationStore = new ConversationStore();
await translationStore.ensureLoaded("1/TRANSLATION");
const successfulSources = [];
let attempts = 0;
const { runner: translationRunner } = await load("src/modules/runner.ts", {
  "../utils/locale": { getString: (key) => key },
  "../utils/agentLoop": agentLoop,
  "../utils/config": { DEFAULT_SYSTEM_PROMPT: "System" },
  "../utils/contextMetrics": contextMetrics,
  "../utils/history": history,
  "../utils/translation": { splitTranslationSource },
  "./agent/runner": {
    runAgentTurn: async () => ({
      text: "",
      reasoning: "",
      steps: [],
      aborted: false,
      incomplete: "",
    }),
  },
  "./translation": { withGlossary: (prompt) => prompt },
  "./glossary": { glossary: { snapshot: async () => ({ match: () => [] }) } },
  "./conversations": { conversations: translationStore },
  "./settings": {
    readActiveConfig: () => ({
      chatNumber: { enabled: false },
      systemPrompt: "",
    }),
    resolveAgentConfig: () => ({
      config: { chatNumber: { enabled: false }, systemPrompt: "" },
    }),
    readAgentMaxSteps: () => 10,
  },
  "./llm": {
    streamChat: async (_config, messages, delta) => {
      attempts++;
      const source = messages
        .at(-1)
        .content.split("SOURCE:")[1]
        .split("\n\n请在译文")[0];
      if (source.length > 2000) {
        delta({ text: "Unfinished", reasoning: "" });
        return {
          text: "Unfinished",
          reasoning: "",
          incomplete: "",
          aborted: false,
        };
      }
      successfulSources.push(source);
      const text = `Translated ${source.length} [[GLOSSA_TRANSLATION_END]]`;
      delta({ text, reasoning: "" });
      return { text, reasoning: "", incomplete: "", aborted: false };
    },
  },
});
assert.equal(
  await translationRunner.ask({
    target: { key: "1/TRANSLATION", label: "Paper" },
    display: "Translate paragraph",
    build: async () => ({
      prompt: `FULL:${longSource}`,
      compact: `FULL:${longSource}`,
      translation: {
        source: longSource,
        promptFor: async (piece) => `SOURCE:${piece}`,
      },
    }),
  }),
  true,
);
const translatedTurns = translationStore.active("1/TRANSLATION").turns;
assert.equal(translatedTurns[0].content, `FULL:${longSource}`);
assert.equal(successfulSources.join(" "), longSource);
assert.ok(attempts > initialPieces.length);
assert.ok(!translatedTurns[1].content.includes("Unfinished"));
assert.ok(!translatedTurns[1].content.includes("GLOSSA_TRANSLATION_END"));
await flush(translationStore);

const failureStore = new ConversationStore();
await failureStore.ensureLoaded("1/NO_MARKER");
const { runner: failureRunner } = await load("src/modules/runner.ts", {
  "../utils/locale": { getString: (key) => key },
  "../utils/agentLoop": agentLoop,
  "../utils/config": { DEFAULT_SYSTEM_PROMPT: "System" },
  "../utils/contextMetrics": contextMetrics,
  "../utils/history": history,
  "../utils/translation": { splitTranslationSource },
  "./agent/runner": {
    runAgentTurn: async () => ({
      text: "",
      reasoning: "",
      steps: [],
      aborted: false,
      incomplete: "",
    }),
  },
  "./translation": { withGlossary: (prompt) => prompt },
  "./glossary": { glossary: { snapshot: async () => ({ match: () => [] }) } },
  "./conversations": { conversations: failureStore },
  "./settings": {
    readActiveConfig: () => ({
      chatNumber: { enabled: false },
      systemPrompt: "",
    }),
    resolveAgentConfig: () => ({
      config: { chatNumber: { enabled: false }, systemPrompt: "" },
    }),
    readAgentMaxSteps: () => 10,
  },
  "./llm": {
    streamChat: async () => ({
      text: "Partial answer",
      reasoning: "",
      incomplete: "",
      aborted: false,
    }),
  },
});
assert.equal(
  await failureRunner.ask({
    target: { key: "1/NO_MARKER", label: "Paper" },
    display: "Translate paragraph",
    build: async () => ({
      prompt: "Full source",
      compact: "Full source",
      translation: {
        source: "A paragraph with enough words to translate completely.",
        promptFor: async (piece) => piece,
      },
    }),
  }),
  false,
);
assert.equal(failureStore.active("1/NO_MARKER").turns.length, 0);
assert.equal(
  failureStore.active("1/NO_MARKER").failed.error,
  "translation-incomplete",
);
// Item deletion must remove sessions and their legacy backup.
await flush(store);
deleteObserver.notify("delete", "item", [42], {
  42: { libraryID: 1, key: "PAPER" },
});
await flush(store);
assert.equal(disk.has("/sessions/u_PAPER.json"), false);
assert.equal(disk.has("/sessions/u_PAPER.json.v1.bak"), false);

// Deleting an item during v1 migration must not leave a resurrected backup.
disk.set("/sessions/u_RACE.json", oldRaw);
const racing = new ConversationStore();
racing.init();
const originalRead = io.readUTF8;
let releaseRead;
let readStarted;
const started = new Promise((resolve) => {
  readStarted = resolve;
});
const gate = new Promise((resolve) => {
  releaseRead = resolve;
});
io.readUTF8 = async (path) => {
  const raw = await originalRead(path);
  readStarted();
  await gate;
  return raw;
};
const loading = racing.ensureLoaded("1/RACE");
await started;
deleteObserver.notify("delete", "item", [43], {
  43: { libraryID: 1, key: "RACE" },
});
releaseRead();
await loading;
await flush(racing);
io.readUTF8 = originalRead;
assert.equal(disk.has("/sessions/u_RACE.json"), false);
assert.equal(disk.has("/sessions/u_RACE.json.v1.bak"), false);
assert.equal(racing.convos.has("1/RACE"), false);
console.log(
  "Session persistence, migration, failure protection, and async routing passed",
);

// The global dock replaces the old item-pane section. Only Glossa's legacy
// entries should be removed from Zotero's side navigation preferences.
{
  let order = "info,glossa-chat,notes,legacy-glossa-chat,custom-chat";
  let writes = 0;
  const staged = [];
  const sidebar = await load(
    "src/modules/sidebar.ts",
    {
      "../../package.json": { config: { addonRef: "glossa" } },
      "../utils/reader": { getFocusedMainWindow: () => undefined },
      "./workspace": {
        workspace: {
          addContextFromReader(...args) {
            staged.push(args);
            return true;
          },
        },
      },
    },
    {
      Zotero: {
        Prefs: {
          get: () => order,
          set: (name, value) => {
            assert.equal(name, "sidenav.order");
            order = value;
            writes++;
          },
        },
      },
    },
  );
  sidebar.registerSidebar();
  sidebar.registerSidebar();
  assert.equal(order, "info,notes,custom-chat");
  assert.equal(writes, 1);
  const args = [
    { key: "1/PAPER" },
    { kind: "text", text: "passage" },
    { itemID: 42 },
  ];
  assert.equal(sidebar.addContextToChat(...args), true);
  assert.deepEqual(staged, [args]);
}

// ---- B01, B03, B04, A03 regressions on ConversationStore & Runner ----
{
  const events = [];
  const coalStore = new ConversationStore();
  coalStore.subscribe((ev) => events.push(ev));
  await coalStore.ensureLoaded("1/COAL");

  // B01: createSession does NOT reuse an empty session that has pinned context or custom title
  const firstId = coalStore.active("1/COAL").id;
  coalStore.updateSessionContext("1/COAL", firstId, () => ({
    pinnedItems: [{ libraryID: 1, itemKey: "P1", title: "Pinned" }],
  }));
  const second = coalStore.createSession("1/COAL");
  assert.notEqual(
    second.id,
    firstId,
    "createSession must not reuse an empty session that already has pinned scope",
  );

  // B04: pending step/context/approval updates emit `kind: "pending"` with `sessionId`
  events.length = 0;
  coalStore.startPending("1/COAL", second.id, "Q");
  coalStore.updatePendingSteps("1/COAL", second.id, [
    { id: "s1", tool: "body_get", argsSummary: "p.1", status: "running" },
  ]);
  coalStore.setPendingApproval("1/COAL", second.id, {
    batchId: "b-1",
    items: [],
  });
  const pendingEvs = events.filter((e) => e.kind === "pending");
  assert.equal(pendingEvs.length, 2);
  assert.equal(pendingEvs[0].sessionId, second.id);
  coalStore.failPending("1/COAL", second.id, "done");

  // B03: coalesced save collapses bursts of mutations while one write is in flight
  await flush(coalStore);
  let writeCount = 0;
  let releaseFirstWrite;
  let markFirstWriteStarted;
  const firstWriteStarted = new Promise((r) => {
    markFirstWriteStarted = r;
  });
  const origWrite = io.writeUTF8;
  io.writeUTF8 = async (path, text) => {
    writeCount++;
    if (writeCount === 1) {
      markFirstWriteStarted?.();
      await new Promise((r) => {
        releaseFirstWrite = r;
      });
    }
    return origWrite(path, text);
  };
  coalStore.renameSession("1/COAL", second.id, "Name 1");
  await firstWriteStarted;
  coalStore.renameSession("1/COAL", second.id, "Name 2");
  coalStore.renameSession("1/COAL", second.id, "Name 3");
  coalStore.renameSession("1/COAL", second.id, "Final Name");
  releaseFirstWrite?.();
  await flush(coalStore);
  io.writeUTF8 = origWrite;
  assert.equal(
    writeCount,
    2,
    "Rapid burst during an in-flight write must coalesce into 1 follow-up write",
  );
  assert.equal(coalStore.active("1/COAL").title, "Final Name");

  // B03: retryStorage recovers cleanly from a transient write failure
  failWrites = true;
  coalStore.renameSession("1/COAL", second.id, "Will Fail Once");
  await flush(coalStore);
  assert.equal(coalStore.get("1/COAL").storageError, true);
  failWrites = false;
  coalStore.retryStorage("1/COAL");
  await flush(coalStore);
  assert.equal(coalStore.get("1/COAL").storageError, false);

  // A03: Runner.submitApproval rejects mismatched batchId and resolves matching batchId
  let approvalDecision;
  const batchRunnerStore = new ConversationStore();
  await batchRunnerStore.ensureLoaded("1/BATCH");
  const { runner: batchRunner } = await load("src/modules/runner.ts", {
    "../utils/locale": { getString: (key) => key },
    "../utils/agentLoop": agentLoop,
    "../utils/config": { DEFAULT_SYSTEM_PROMPT: "System" },
    "../utils/contextMetrics": contextMetrics,
    "../utils/history": history,
    "../utils/translation": { splitTranslationSource },
    "./agent/runner": {
      runAgentTurn: async (opts) => {
        approvalDecision = await opts.requestApproval({
          batchId: "batch-live-42",
          items: [],
        });
        return {
          text: "OK",
          reasoning: "",
          steps: [],
          aborted: false,
          incomplete: "",
        };
      },
    },
    "./translation": { withGlossary: (prompt) => prompt },
    "./glossary": { glossary: { snapshot: async () => ({ match: () => [] }) } },
    "./conversations": { conversations: batchRunnerStore },
    "./settings": {
      readActiveConfig: () => ({
        chatNumber: { enabled: false },
        systemPrompt: "",
      }),
      resolveAgentConfig: () => ({
        config: { chatNumber: { enabled: false }, systemPrompt: "" },
      }),
      readAgentMaxSteps: () => 10,
    },
    "./llm": {
      streamChat: async () => ({ text: "OK", reasoning: "" }),
    },
  });
  const askP = batchRunner.ask({
    target: { key: "1/BATCH", label: "Batch" },
    display: "Write",
    agent: true,
    build: async () => ({ prompt: "Write", compact: "Write" }),
  });
  await new Promise((r) => setTimeout(r, 15));
  // Missing or stale batch IDs must never affect the current approval.
  batchRunner.submitApproval(["wrong"]);
  batchRunner.rejectApproval("");
  batchRunner.submitApproval(["wrong"], "batch-stale-01");
  assert.equal(approvalDecision, undefined);
  // Matching batchId resolves
  batchRunner.submitApproval(["ok-1"], "batch-live-42");
  await askP;
  assert.deepEqual(JSON.parse(JSON.stringify(approvalDecision)), {
    cancelled: false,
    approvedIds: ["ok-1"],
  });
}

// ---- v0.4.1 Atomic config & profile secret switching (rollback on failure) ----
{
  const prefMap = new Map([
    ["api.url", "https://old.example.com"],
    ["api.model", "old-model"],
    ["profiles.active", "prof-old"],
  ]);
  const loginMap = new Map([
    ["api.key", "sk-old-api"],
    ["embed.key", "sk-old-embed"],
    ["profile:prof-new:api", "sk-new-api"],
    ["profile:prof-new:embed", "sk-new-embed"],
  ]);
  let lockReads = false;
  let failEmbedWrite = false;
  const secretsMod = await load(
    "src/utils/secrets.ts",
    {
      "../../package.json": {
        config: {
          addonRef: "glossa",
          addonName: "Glossa",
          prefsPrefix: "extensions.zotero.glossa",
        },
      },
    },
    {
      Components: {
        Constructor: () =>
          function (_o, _f, _r, username, password) {
            return { username, password };
          },
      },
      Services: {
        logins: {
          initializationPromise: Promise.resolve(),
          findLogins: () => {
            if (lockReads) throw new Error("Primary password prompt cancelled");
            return [...loginMap.entries()].map(([username, password]) => ({
              username,
              password,
            }));
          },
          removeLogin: (l) => loginMap.delete(l.username),
          modifyLogin: (_old, next) => {
            if (failEmbedWrite && next.username === "embed.key") {
              throw new Error("Login store write failed");
            }
            loginMap.set(next.username, next.password);
          },
          addLoginAsync: async (next) => {
            if (failEmbedWrite && next.username === "embed.key") {
              throw new Error("Login store write failed");
            }
            loginMap.set(next.username, next.password);
          },
        },
      },
      Zotero: { Prefs: { get: () => undefined, clear: () => {} } },
      ztoolkit: { log: () => {} },
    },
  );
  const configMod = await load("src/utils/config.ts");
  prefMap.set(
    "profiles",
    JSON.stringify([
      {
        id: "prof-new",
        name: "New",
        config: {
          ...configMod.DEFAULT_CONFIG,
          url: "https://new.example.com",
          model: "new-model",
        },
      },
    ]),
  );
  const settingsMod = await load("src/modules/settings.ts", {
    "../utils/prefs": {
      getPref: (k) => prefMap.get(k),
      setPref: (k, v) => prefMap.set(k, v),
    },
    "../utils/secrets": secretsMod,
    "../utils/config": configMod,
  });

  // 1. Cancelled primary password prompt aborts applyProfile without touching URL or active keys
  lockReads = true;
  await assert.rejects(() => settingsMod.applyProfile("prof-new"), /cancelled/);
  assert.equal(prefMap.get("api.url"), "https://old.example.com");
  assert.equal(prefMap.get("profiles.active"), "prof-old");
  assert.equal(loginMap.get("api.key"), "sk-old-api");
  lockReads = false;

  // 2. Second secret write failure rolls back first secret and leaves URL/active profile untouched
  failEmbedWrite = true;
  await assert.rejects(
    () => settingsMod.applyProfile("prof-new"),
    /write failed/,
  );
  assert.equal(
    loginMap.get("api.key"),
    "sk-old-api",
    "api.key must roll back to old value when embed.key fails",
  );
  assert.equal(loginMap.get("embed.key"), "sk-old-embed");
  assert.equal(
    prefMap.get("api.url"),
    "https://old.example.com",
    "api.url must not advance when credential update fails",
  );
  assert.equal(prefMap.get("profiles.active"), "prof-old");
  failEmbedWrite = false;

  // 3. Clean switch commits both keys, URL, and active profile together
  await settingsMod.applyProfile("prof-new");
  assert.equal(loginMap.get("api.key"), "sk-new-api");
  assert.equal(loginMap.get("embed.key"), "sk-new-embed");
  assert.equal(prefMap.get("api.url"), "https://new.example.com");
  assert.equal(prefMap.get("profiles.active"), "prof-new");
}
console.log(
  "Global dock handoff, legacy cleanup, save coalescing and approval routing passed",
);
