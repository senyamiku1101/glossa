# Changelog

All notable changes to Glossa are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.4.4] - 2026-12-29

> [!IMPORTANT]
> **重要升级提示 / Important Upgrade Notice**
>
> 上一版本 **`v0.4.3`** 在 **Zotero 11** 上存在严重的凭证读写问题，会导致无法正常保存、读取或切换 API Key 与模型配置。请所有使用 `v0.4.3` 或 Zotero 11 的用户**尽快更新至 `v0.4.4`**，并在更新后重启一次 Zotero 以刷新脚本缓存。
>
> Release **`v0.4.3`** had a credential-storage bug on **Zotero 11** that prevented API keys and model profiles from being saved, read back, or switched reliably. All `v0.4.3` and Zotero 11 users should **upgrade to `v0.4.4` promptly** and restart Zotero once after updating.

### Fixed

- **Zotero 11 / Firefox 153 API key & profile saving**: migrated
  `src/utils/secrets.ts` and `src/modules/settings.ts` from deprecated
  synchronous `nsILoginManager` methods (`findLogins`, `modifyLogin`,
  `removeLogin`, `addLogin`) to async reads via `getAllLogins()` (with
  `searchLoginsAsync` and legacy sync fallbacks) and async writes
  (`addLoginAsync`, `modifyLoginAsync`, `removeLoginAsync`). Keeps the hydrated
  in-memory cache authoritative so hybrid `Services.logins` implementations
  where `findLogins` still exists cannot wipe or bypass saved keys, and stores
  new/updated credentials under a standard `https://glossa.openzotero.org`
  origin while seamlessly reading and upgrading legacy `chrome://glossa`
  entries.
- **Settings pane input reconciliation, error surfacing & hot-upgrade cache**:
  reconciles non-empty DOM API key fields before connection tests, profile
  save/overwrite/switch, model fetches, and Settings close; preserves dirty
  state for retry and reports credential errors both inline in the test output
  panel and via alert dialogs; uses XUL-safe attributes for `<vbox>` mount
  idempotency; and invalidates Gecko's `startupcache` on plugin startup and
  shutdown so hot XPI upgrades immediately load new scripts.

## [0.4.3] - 2026-12-28

### Added

- **Zotero 11 compatibility (`strict_max_version: 11.*`)**:
  - Updated `addon/bootstrap.js` to load the plugin bundle via Firefox 153's
    `Services.scriptloader.loadSubScriptWithOptions(..., { target, allowUnsafeURL: true })`
    (with automatic fallback to `loadSubScript` on Zotero 7–10) and wired Zotero
    11's `onLibraryViewLoad` / `onLibraryViewUnload` lifecycle hooks.
  - Added multi-window and multi-library-tab `<library-view>` support across
    the global Glossa dock, Background Tasks toolbar widget, library selection
    tracking, and `Zotero.MenuManager` item/collection context menus, including
    clean teardown when Zotero 11 unloads background library tabs.
  - Migrated Settings pane initialization off inline `onload` markup into a
    bundled external script (`glossa-preferences.js`) registered via
    `Zotero.PreferencePanes.register({ scripts })` to comply with Firefox 153's
    chrome baseline CSP.

### Fixed

- Scoped global dock right-edge geometry, `sidenav` measurement, reader
  in-place page jumps, and `Ctrl+/` keyboard shortcuts per main window and
  active `<library-view>`, preventing cross-window selection leakage when a
  Zotero 11 window has no library tab open.
- Handled Firefox 153 strict presence-based boolean XUL attributes (`collapsed`
  and `disabled`) via boolean properties, `hasAttribute`, and `toggleAttribute`.
- Hardened year extraction in chat context and MCP helpers for Zotero 11
  extended date formats (approximate and range CE dates parse cleanly while BCE
  and negative dates are not misread as positive CE years).

## [0.4.2] - 2026-12-22

**升级提示**：外部 MCP 默认改为研究模式（9–12 个工具）。如需原工具名和管理功能，请在「设置 → Glossa → MCP 服务」切换到完整模式，并检查已启用的权限。笔记、文献导入及本地 PDF 读取需分别授权，设置后请刷新客户端工具列表或重连。PDF 由外部 Agent 下载；启用自动转换后，新附件会提交给所配置的解析服务。

### Added

- **Research mode for external MCP clients**: nine read tools plus optional
  semantic search, literature import and child-note creation. With all 12 tools
  enabled, the serialized tool list is about 80% smaller than the 36-tool Full
  catalog. The built-in Research Agent keeps its own tools and approval policy.
- **Local PDF import**: `item_import` accepts metadata and an absolute `pdfPath`,
  or attaches a missing PDF to an existing `parentKey`. Preview with `dryRun`.
  New PDFs follow the existing automatic conversion settings, which may send the
  file to the configured parser. Check conversion status with `item_get`.

### Changed

- **Upgrade guide**: Research is now the default when MCP is enabled. For the
  original tool names and management operations, select **Full** under
  **Settings → Glossa → MCP server** and review existing permissions. Authorize
  notes, imports and local PDF access separately. Refresh the client's tool list
  or reconnect. Identifier imports fetch metadata only, not PDF attachments.
- Research mode supports batch checks with `library_match`, full-text queries
  with `items_search`, and similar papers via `semantic_search(itemKey)`.
  `body_get` returns up to 10,000 characters by default; resume by passing
  `nextOffset` as `offset` with the same page range.

### Fixed

- Explicit BibTeX, BibLaTeX and CSL data exports ignore client-supplied citation
  formatting options. Empty `body_blocks` filters no longer hide results or
  increase the preview size.

## [0.4.1] - 2026-12-12

### Added

- **User-edited Markdown overwrite & batch-trash confirmation**: manually
  re-converting PDFs now detects manually edited `[Glossa] Body` Markdown
  attachments and asks for confirmation first (converting any unedited PDFs in
  the selection even if overwrite is declined); moving multiple or manually
  edited Markdown bodies to Zotero Trash also confirms upfront.
- **Session storage error retry button**: when a local conversation file fails
  to read or save, the warning banner in the chat transcript now includes an
  inline **Retry** button that either re-reads the file or retries saving
  in-memory turns without overwriting unreadable files with blank placeholders.

### Changed

- **Trash-safe Markdown body & collection deletion**: deleting a Glossa
  Markdown body attachment now moves it to Zotero Trash (`trashTx`) instead of
  permanently erasing it (`eraseTx`), ignores trashed attachments during lookup,
  and preserves manually edited Markdown bodies when a source PDF is removed.
  Collection deletion fallback also uses soft-trash (`deleted = true`) instead
  of `eraseTx`, and `collection_delete(trashItems=true)` now additionally
  requires `itemsAndTrash` permission.
- **Action-level destructive write gating for Agent**: `body_convert`
  (`action: "delete_body"`), `semantic_index` (`action: "clear"`), and
  `board_write` (`action: "remove"`) are now gated by `allowDestructive`
  alongside `item_trash` and `collection_delete` (filtered from tool schemas and
  blocked on execution when destructive writes are disabled, and highlighted as
  high-risk when enabled).
- **Atomic credential & profile switching**: replacing saved keys uses
  `Services.logins.modifyLogin` in place; profile and settings switches commit
  chat and embedding credentials atomically (with rollback on failure) before
  updating URL/model preferences, preventing locked login stores or cancelled
  primary-password prompts from pairing a new endpoint with stale or empty keys.
- **Single-pass XPI source bundle parity**: `scripts/pack-source.mjs` now
  synchronizes `typings/i10n.d.ts` from `addon/locale/**/*.ftl` before packing
  `addon/source/` and running `tsc --noEmit`, ensuring the embedded AGPL source
  tree matches the working tree SHA-256 on the first `npm run build` (enforced
  by `scripts/check-locales.mjs`).

### Fixed

- **Markdown content, layout alignment & external edits**: preserved pre-heading
  lead-in text and headingless documents in `splitPreparedMarkdown`; unified
  `fresh !== false` checks across Agent briefings and MCP read/search tools;
  disabled stale layout offset maps when a hosted Markdown body was manually
  edited; checked hosted Markdown file `size:mtime` in `readerBridge` so
  external editor saves invalidate cached layout maps immediately; and refreshed
  stale unedited bodies during non-forced `enqueueItems`.
- **Cloud OCR queue & multi-reader lifecycle**: removed the idle 600 ms queue
  wake timer, verified provider/endpoint/model/config/PDF fingerprint before
  resuming cloud jobs, isolated per-document selection popups across multiple
  open PDF tabs with UTF-16 surrogate-pair-safe paragraph offsets, and fixed
  cross-library attachment key collisions.
- **Agent, MCP & semantic index integrity**: rejected empty or duplicate
  `toolCallId`s in a batch, required matching `batchId` on approval submission,
  validated embedding response indices/dimensions/`Number.isFinite` and only
  published new semantic snapshots after disk persistence succeeded, prioritized
  changed/stale items alongside unindexed items in batched `semantic_index`
  runs, deduplicated `item_import_identifier` in a single library pass
  (including intra-batch duplicates and arXiv IDs), atomically pre-validated
  `glossary_write` batches while rejecting unpersisted `note` fields, and
  removed unreachable legacy item-pane viewport code.

## [0.4.0] - 2026-12-11

### Added

- **Built-in Zotero Research Agent**: multi-step streaming tool-calling Agent
  inside Zotero across OpenAI Responses, Anthropic Messages, and OpenAI Chat
  Completions (with dedicated optional `agent.profile` override and configurable
  max step limit). Toggle **Agent** directly in the composer to let Glossa
  autonomously search within papers (`body_search`, `body_get`, `body_blocks`
  with multimodal figure inspection), batch-match bibliographies against your
  Zotero library (`references_match`), find related literature
  (`semantic_search`, `semantic_similar`, `items_search`, `fulltext_search`),
  and organize notes, tags, collections, glossary entries, and citations.
- **Inline write-approval workflow**: all Agent write actions pause cleanly
  inside the conversation with structured diff/preview cards, per-item
  checkboxes, destructive-action warnings, batch deduplication, and `batchId`
  verification before any Zotero write runs sequentially. Executed write audit
  steps are preserved even if a subsequent model call fails.
- **Persistent global Glossa dock across Zotero**: a unified, resizable dock
  mounted beside Zotero's native right sidebar that stays open and undisturbed
  when switching between the main library and PDF reader tabs, with clean
  relocation of Zotero's context-pane reopen button when the native sidebar is
  collapsed.
- **WYSIWYG cross-paper grounding & multi-scope pinning**: pin multiple papers,
  multiple collections, or multiple libraries simultaneously via `+ Scope`.
  Session system prompts stay static while each user turn records an immutable
  `<turn_context>` anchor and clickable `📄` source tag—so switching papers
  mid-conversation never confuses earlier answers, and Agent searches never
  silently mutate your session scope.
- **Item-bound page citations (`glossa://item/<lib>/<key>?page=N`)**: Agent page
  citations bind deterministically to the paper they came from (with legacy
  bare `glossa://page/N` fallback tied to the originating turn's paper),
  jumping straight to the right PDF and page even after switching tabs.
- **Live Context Occupancy pill & Context Inspector**: real-time token readout
  in the composer (showing provider API `usage` when available, or multilingual
  estimates) expanding into a detailed breakdown of system prompt, tool schema
  weights, history window inclusion/trimming, staged drafts, and per-round tool
  calls.
- **Expanded MCP capability (36 tools)**: added `body_search` (intra-paper
  fulltext/Markdown search with page and heading anchors) and `references_match`
  (batch DOI/arXiv/ISBN/title fuzzy matching against Zotero libraries), plus
  `body_get(tail=true)` for fast References inspection.
- **Verification suite**: added `scripts/check-agent-protocol.mjs` and
  `scripts/check-agent-tools.mjs` (22 self-check suites total in
  `npm run check`).

### Changed

- **Redesigned Settings UI**: unified Chat & Embedding tabs, cleaned up URL and
  protocol selection logic, added dedicated Agent settings (enable toggle,
  dedicated profile, max steps, write & destructive-write gates), and replaced
  hardcoded model preset lists with live provider model fetching and direct
  model input.
- **Long-chat rendering & persistence optimization**: routed live step, context,
  and approval updates through targeted `"pending"` events instead of full
  transcript rebuilds; added a lightweight context-pill fast path when the
  Inspector drawer is closed; coalesced rapid conversation writes per bucket
  with `retryStorage()` recovery; and batched local semantic vector writes to
  avoid per-item array copies.

### Fixed

- **Streaming & tool-calling safety**: detected truncated SSE streams and
  unclosed tool blocks across all three protocols (suppressing partial tool
  execution), propagated non-streaming `incomplete` status, added a 10-minute
  wall-clock cap and `xhr.onprogress` cleanup, and restricted automatic
  image-stripping fallback strictly to multimodal-unsupported errors (never
  retrying 401/429/5xx/timeout errors).
- **Responsive cancellation & bounded concurrency**: capped Agent read-tool
  concurrency at 3 and raced read batches against `Stop` so clicking Stop
  unblocks the UI immediately without leaking late callbacks.
- **Context & session isolation**: fixed `contextMetrics` history-window
  off-by-one mismatch against `buildHistory`, evicted older tool-round images
  from multi-step replay under a conservative input budget, isolated per-session
  drafts and staged context items cleanly across session switches, and prevented
  `createSession` from silently reusing empty sessions with custom titles or
  pinned scopes.
- **Local storage, reader memory, and cache correctness**: fixed PDF reader
  overlay/toolbar teardown on tab close (`unload`/`pagehide`), serialized
  Markdown conversion commits with `deleteBodyForPDF`, guarded cold concurrent
  semantic `indexItems`/`clear` calls with atomic revision snapshots, checked
  asset size before reading image bytes in `readPreparedAsset`, included
  `readContext` in `getDocIndex` cache keys, and enforced Markdown freshness
  checks and FNV-1a fulltext hashing in semantic indexing and `body_search`.

## [0.3.1] - 2026-12-03

### Added

- **Cross-device sync for the Markdown layout position map
  (`glossa-blocks.json`)**: `commitHosted()` now remaps block UTF-16 offsets
  (`mdStart`/`mdEnd`), figure/table `assetPath` references (including
  PaddleOCR multi-figure page ordering), and inline links to the flat hosted
  bundle filenames, writing `glossa-blocks.json` right beside `<paper>.md` and
  `glossa-asset-*.{png,jpg}` inside the Markdown attachment's Zotero storage
  folder (`storage/<HOSTED_KEY>/`). Native Zotero Storage and WebDAV ZIP sync
  now restore PDF figure/table hover overlays, selection alignment, and MCP
  `body_blocks` multimodal figures on a second machine (e.g., Windows → Linux)
  with zero local cache and no re-conversion.
- **Zero-cost automatic backfill for pre-v0.3.1 conversions**: on startup,
  Glossa scans only existing local `glossa/body/cache/` entries on the source
  machine, matches each writable hosted attachment by exact `bodySha1`, writes
  its remapped `glossa-blocks.json`, records `"blocksFile":"glossa-blocks.json"`
  in the first-line metadata comment (leaving the Markdown body untouched so
  Zotero/WebDAV detects the updated attachment hash/mtime), and queues
  `to_upload` without re-calling PaddleOCR or MinerU.
- **Verification**: added `scripts/check-markdown-blocks-sync.mjs` to
  `scripts/check-markdown-pipeline.mjs`, covering offset/asset remapping,
  empty-cache cross-device reads with `mtime` drift, stale `bodySha1` guards,
  and idempotent pre-v0.3.1 backfill.

### Fixed

- **Cross-device PDF freshness check (`mtime` drift)**: when a PDF synced
  between Windows and Linux has identical byte size but a shifted filesystem
  `mtime` (due to ZIP 2-second timestamp rounding or WebDAV extraction),
  `bodyStillMatches()` now falls back to verifying `pdf.attachmentHash` (and a
  cached `md5Async` check for linked PDFs) against `meta.md5` instead of
  falsely marking the synced Markdown and position map as stale.

## [0.3.0] - 2026-12-03

### Added

- **Built-in local MCP (Model Context Protocol) Streamable HTTP server**
  (`http://127.0.0.1:23121/mcp`, opt-in in **Settings → Glossa → MCP server**):
  connect external AI agents (Antigravity, Claude Desktop / Code, Cursor,
  Gemini CLI, Cherry Studio, or any Streamable HTTP MCP client) directly to
  Zotero and Glossa with zero external server processes and zero native
  binaries.
- **34 clean, orthogonal Glossa MCP tools across 4 capability layers**:
  - **Read-only library, search, annotations, collections & citations (11
    tools)**: `libraries_list`, `items_search`, `item_get` (including each
    PDF's Glossa Markdown conversion status and block counts), `item_content`
    (automatically prefers Glossa's prepared clean Markdown with 1-based page
    slicing and falls back to Zotero PDF text), `fulltext_search` (`search`,
    `list`, `stats`), `collections_list` (flat, filtered, or recursive tree),
    `collection_get`, `annotations_query`, `citation_styles_list`,
    `citation_format` (Zotero native CSL citeproc), and `bibliography_export`
    (Better BibTeX when installed, Zotero native exporters as fallback).
  - **Permission-gated Zotero write operations (10 tools, OFF by default)**:
    `note_write` (XSS-safe Markdown-to-Zotero-Note HTML), `tags_update`,
    `item_update`, `collection_create`, `collection_update` (with circular
    hierarchy guard), `collection_delete`, `collection_items_update`,
    `item_create` (`create`, `reparent`, `import_file`),
    `item_import_identifier` (DOI / arXiv / ISBN / PMID / ADS bibcode via
    Zotero's native resolver with duplicate skip & `dryRun`), and `item_trash`
    (trash-only; permanent deletion is strictly disallowed).
  - **Glossa-exclusive multimodal & research-memory tools (9 tools)**:
    `body_get` (paginated clean Markdown + heading outline with page numbers),
    `body_blocks` (structured figures/tables/equations from `blocks.json`,
    returning native MCP multimodal `image` blocks with multi-figure page
    pairing and size/count caps), `body_tasks`, `body_convert` (quota-capped
    PaddleOCR / MinerU enqueue, cancel, retry, delete), `sessions_query`
    (per-paper and cross-library Glossa chat histories), `glossary_query` /
    `glossary_write`, and `board_list` / `board_write`.
  - **Local library-wide semantic search (4 tools, opt-in)**:
    `semantic_search`, `semantic_similar`, `semantic_status`, and
    `semantic_index` — reuses Glossa's existing Embedding tab settings and
    login-manager key with a pure TypeScript Int8-quantized `GLSV` binary
    vector store (`<Zotero data dir>/glossa/semantic/<model-hash>/`),
    prioritizing prepared Markdown chunks with hybrid lexical boosting.
- **Security & Settings UI**: loopback-only `127.0.0.1` socket binding,
  `Host`/`Origin` DNS-rebinding guards, async backpressure-safe socket writes
  (`nsIArrayBufferInputStream` + `nsIAsyncOutputStream.asyncWait`) for large
  multimodal payloads on Linux/macOS/Windows, master + 4 granular write-group
  toggles (disabled tools are hidden from `tools/list` and blocked on call),
  one-click client configuration generator, live loopback handshake test, and
  semantic index management card.
- **Verification suite**: added `check-mcp-transport.mjs`,
  `check-mcp-tools-read.mjs`, `check-mcp-tools-write.mjs`,
  `check-mcp-tools-glossa.mjs`, and `check-mcp-semantic.mjs` to `npm run check`
  (20 self-check suites total).

## [0.2.20] - 2026-11-23

### Added

- **Unified Markdown layout position map & multimodal PDF alignment**:
  PaddleOCR and MinerU conversions now save normalized page-fraction bounding
  boxes (`blocks.json`), aligning PDF selections, complete paragraphs, figures,
  tables and display equations cleanly to prepared Markdown with LaTeX formulas
  intact.
- **Multimodal vision support across all three API protocols** (OpenAI Chat
  Completions, OpenAI Responses and Anthropic Messages), with automatic
  text-only fallback when a text-only model rejects image payloads.
- **Non-blocking figure, table & display-equation hover overlay** in the PDF
  reader with 1-click **Add to chat** and **Annotate**, plus a clear ON/OFF
  reader toolbar toggle button.
- **Inline translation inside Zotero's native text-selection popup**:
  `Translate`, `Full` (complete paragraph), `Add to chat` and the glossary
  shortcut dock right beside Zotero's 8 highlight color squares; translations
  stream inline inside the expanded popup with 1-click **Save highlight**
  (saving/updating the translation as a native Zotero highlight annotation),
  review-model polish, copy and **Add to Glossa chat**.
- **Multi-context sidebar workbench**: stage multiple text excerpts, full
  paragraphs, figures (with image thumbnails), tables and equations together in
  the composer tray, click any card to preview full content or images, remove
  items individually or clear all, and auto-clear after sending (restoring on
  failure).
- **Sticky-note floating board & universal card actions**: every conversation
  answer card (not just translations) supports **Add to board** and **Delete**;
  the board now floats like a compact warm sticky-note tab pinned at the top of
  the workspace, expands over the transcript with Markdown rendering, and lets
  you send pinned notes straight back into chat context.

### Changed

- **WYSIWYG context control**: removed the redundant bottom colored tag bar and
  4-mode dropdown. When items are staged in the context tray, Glossa sends only
  your selected context by default unless you explicitly toggle **+ Search full
  paper**; with no staged items, a single **Use current paper** toggle switches
  between paper-grounded Q&A and plain chat.
- **Cleaner conversation transcript**: collapsed **Reasoning** and **Context**
  into subtle inline toggle buttons on each answer card header instead of
  full-width rows between questions and answers.
- **Main library toolbar background tasks**: moved the Background tasks widget
  from the crowded Glossa sidebar header into Zotero's main items toolbar beside
  Quick Search, with a fixed floating popover panel.
- **Streamlined entry points**: removed redundant Explain / AI Explain actions
  across the selection popup, hover overlay, sidebar annotation header and
  annotation context menu, unifying them around **Add to chat**.

### Fixed

- Single-paragraph selection alignment no longer pulls in neighboring
  paragraphs; spaced inline math (`$ \epsilon $`) and LaTeX accents
  (`\bar{M}`, `\hat{p}`) render cleanly in Markdown.
- Moderate multi-paragraph translations (up to 3,500 chars) stay in one
  combined request instead of repeating the full prompt.
- Switching directly to Glossa's right-hand reader pane when clicking **Add to
  chat** from the PDF reader.

## [0.2.19] - 2026-11-17

### Added

- Delete a translation and its corresponding question from a conversation after
  confirmation. Copies already added to the translation board are kept.
- Cloud PDF-to-Markdown preparation with **PaddleOCR** and **MinerU**, including
  provider selection and connection testing. API keys are stored in Zotero's
  login manager as `markdown.cloud.token` and `markdown.mineru.token`, never in
  preferences, logs or generated Markdown.
- Real Zotero Markdown attachments titled **[Glossa] Body · <PDF filename>**.
  PDFs with a parent item get a Markdown child attachment; standalone PDFs get
  a related attachment in the same library and collections. The readable main
  Markdown file and its images are stored flat in the Markdown attachment's own
  storage directory, with relative image links, so Zotero's native attachment
  sync carries the complete body across devices, including through WebDAV.
- Chat and retrieval prefer the prepared Markdown body, matched to its source
  PDF, and fall back to PDF text when needed.
- A compact **Background tasks** icon and popover in the Glossa chat header:
  live progress, cancel, retry, open the Markdown attachment and clear finished
  tasks. Item and collection menus now contain only **Convert body to Markdown**
  and **Delete body Markdown**; converting again refreshes the body.
- A two-card **Paper body** settings panel: parser service configuration, plus
  automation and reading. Once configured, manual conversion and automatic
  conversion follow these settings without a separate upload-permission dialog.

### Fixed

- Automatically remove early experimental bundle-sync data and only the known
  legacy `glossa-body.md`, `glossa-meta.json` and strictly named
  `glossa-asset-…` files from locally stored PDF directories, leaving PDFs and
  other user files untouched.
- MinerU presigned uploads no longer receive an unwanted form Content-Type;
  safe CDN downloads and images whose actual format differs from the filename
  extension are supported.
- PaddleOCR disables heavyweight chart/orientation/unwarping pipelines while
  retaining Markdown images. Repeated image references, readable image names,
  HTML image sources and titled relative links retain their resources.

### Validation

- PaddleOCR, MinerU and cross-device WebDAV synchronization have been tested
  successfully with real documents by the user. TypeScript, regression checks,
  bilingual locale validation, formatting, lint and production build pass.

## [0.2.18] - 2026-10-22

First public GitHub release. This is the first build whose embedded update feed
points at the real repository (`senyamiku1101/glossa`), so Zotero can pick up
future versions automatically.

### Added

- User-facing install and update documentation, including the one-time manual
  install needed for builds from before 0.2.18.
- `CHANGELOG.md`, used as the source of GitHub release notes.
- A GitHub Actions check workflow: typecheck, the full self-check suite and
  lint on every push and pull request.
- `engines.node` (`>=22.8.0`) matching the build toolchain requirement.

### Changed

- Repository, homepage and issue URLs now resolve to `senyamiku1101/glossa`.
- Package version bumped to 0.2.18. No application code changed since 0.2.17.

## [0.2.17] - 2026-10-20

### Fixed

- Paragraph scope ("选段") on figure-heavy multi-column pages: paragraphs that
  flow across columns and pages are stitched through a fragment chain instead of
  being rejected with `start-outside-visible-column`.
- Body passages such as "Fig. 12 shows ..." are no longer mistaken for figure
  captions, which used to truncate the body text.
- Figure axis labels are excluded from body lines by tightening the font-size
  tolerance from 25% to 20%.

### Added

- Two regression cases in `scripts/check-pdf-layout-edges.mjs` (52 cases total)
  covering citation sentences and three-fragment paragraphs.

## [0.2.16] - 2026-10-20

### Fixed

- Option toggles such as Max Tokens now disable their row controls when off,
  and the checkbox is no longer squeezed invisible by a long label.
- The glossary manager is reachable from the settings pane, not only from an
  icon in the chat header.
- Runtime `getString()` keys are now validated against `addon.ftl` by a new
  locale check script.

### Added

- `scripts/check-locales.mjs` in the `npm run check` chain.

## [0.2.15] - 2026-10-20

### Fixed

- Translation board cards now match the plugin's visual language instead of
  default browser controls.
- Stylesheets are injected with a versioned URL so a hot-updated plugin cannot
  keep serving a stale cached stylesheet.

### Added

- `src/utils/stylesheet.ts`: shared, versioned stylesheet injection for the
  item pane, sidebar and main window.

## [0.2.14] - 2026-10-19

### Added

- Translation board in the sidebar: collect up to 50 translations across items,
  copy an entry, show the source text, jump back to the item or PDF, remove an
  entry, or clear the board after confirmation.
- Local persistence in `<Zotero data directory>/glossa/board.json`.

## [0.2.13] - 2026-10-19

### Added

- Personal glossary: add a term and its translation from the PDF selection
  popup, then search, edit and delete terms from the glossary manager. Matching
  runs locally and only matching entries are attached to a translation request.
- Two-model collaborative translation: draft with one saved profile and review
  with a second, plus on-demand review of a finished translation. Long source
  text is chunked, which can produce additional requests.
- `scripts/check-glossary-translation.mjs` in the `npm run check` chain.

## [0.2.12] - 2026-10-12

### Added

- Session history with search, create/switch/rename/delete, and save to a
  Zotero note.
- PDF selection popup with selection/paragraph scope, quick translation,
  collaborative translation and detailed explanation.
- PDF layout paragraph detection, cross-column and cross-page paragraph
  continuation.
- Full-height focused sidebar workspace.
- Source packaging inside the XPI (`source/` with TypeScript, build scripts,
  configuration, lockfile and documentation).

## [0.1.0] - 2026-09-23

### Added

- First MVP: item pane chat, floating chat, three API protocols (OpenAI Chat
  Completions, OpenAI Responses, Anthropic Messages), settings and provider
  profiles, command tags, PDF retrieval via embeddings with keyword fallback,
  and API keys stored in Zotero's login manager.
