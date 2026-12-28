# Glossa

Fully open-source AI assistant for [Zotero](https://www.zotero.org/) 7–11.

There is **no Pro edition**, no encrypted module, and no license server. If a feature exists, its TypeScript is in this repository.

[![Release](https://img.shields.io/github/v/release/senyamiku1101/glossa?style=flat-square&label=release)](https://github.com/senyamiku1101/glossa/releases/latest)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue.svg)](LICENSE)
[![Zotero 7–11](https://img.shields.io/badge/Zotero-7%E2%80%9311-blue?style=flat-square)](https://www.zotero.org/)
[![Using Zotero Plugin Template](https://img.shields.io/badge/Using-Zotero%20Plugin%20Template-blue?style=flat-square&logo=github)](https://github.com/windingwind/zotero-plugin-template)

- English: [Install](#install) · [Updates](#updates) · [Privacy](#privacy-and-data) · [Compatibility](#compatibility) · [Changelog](CHANGELOG.md) · [Development](#install-for-development)
- 中文：[安装与更新](#安装与更新) · [隐私与数据](#隐私与数据) · [更新日志](CHANGELOG.md)

中文说明见下文。

## Why this exists

Glossa is designed for inspectable research assistance: **each XPI contains the source and build recipe used to make it**.

The product centers on evidence checks, method maps, and a local record of the document context sent with each answer. Any reused code or asset must be identified and attributed before a public release.

## Install

1. Download the latest `glossa.xpi` from the [Releases page](https://github.com/senyamiku1101/glossa/releases/latest).
2. In Zotero 7–11 open **Tools → Plugins**, click the gear button, choose **Install Plugin From File…**, and select the downloaded XPI.
3. Open **Edit → Settings → Glossa**, choose a provider preset (or type any compatible base URL), enter the API key and model, then press **Test**.

Glossa has no account or service of its own: API keys are stored in Zotero's login manager, and requests go directly from your machine to the provider you configure.

## Updates

Every XPI embeds an update feed (`applications.zotero.update_url` → `update.json` in the rolling `release` tag of this repository). When a new version is published as a GitHub Release, Zotero discovers it during its regular add-on update check, or immediately via **Tools → Plugins → gear → Check for Updates**. No account, server, or subscription is involved.

Builds before 0.2.18 pointed at a placeholder repository address, so they cannot update themselves. Install 0.2.18 or later **once by hand**; automatic updates work from that version on.

## Privacy and data

- API keys: Zotero's login manager (`logins.json`, encrypted with the profile's `key4.db`), never in `prefs.js`.
- Conversations, glossary and translation board: plain local JSON under `<Zotero data directory>/glossa/`; they are not Zotero notes and do not sync.
- Local MCP server & semantic index (0.3.0): disabled by default; when enabled in **Settings → Glossa → MCP server**, binds strictly to `127.0.0.1` (default port `23121`) with `Host`/`Origin` DNS-rebinding checks and never exposes API keys. All write groups default to off, and permanent deletion is never allowed. Optional library-wide semantic indexes are stored locally under `<Zotero data directory>/glossa/semantic/` using your configured Embedding provider.
- Chat and embedding requests send prompts or document excerpts to the providers you configure. If you enable MCP, local clients can also read tool results. Their own settings determine whether they forward that data to third parties.
- PDF bodies: after you configure **PaddleOCR** or **MinerU** in **Settings → Glossa → Paper body**, manual conversion and automatic conversion upload PDFs to the selected service according to your settings; there is no separate upload-permission dialog. API keys are kept in Zotero's login manager as `markdown.cloud.token` and `markdown.mineru.token`. Prepared Markdown attachments and their images use Zotero's native attachment synchronization, including WebDAV; conversations, glossary and board remain local. Glossa adds no server or telemetry. Cancelling a request does not necessarily cancel a job the service already accepted.
- No telemetry, no license server, no encrypted payloads.

## Compatibility

Zotero 7, 8, 9, 10 and 11 (`strict_min_version` 7.0, `strict_max_version` 11.*). Any host that speaks OpenAI Chat Completions, OpenAI Responses or Anthropic Messages works, including compatible relays.

## Features (v0.4)

- **Built-in Zotero Research Agent (0.4.0)**: toggle **Agent** right in the composer to run a multi-step streaming tool-calling Agent across OpenAI Responses, Anthropic Messages, and OpenAI Chat Completions (with an optional dedicated Agent profile and configurable step cap). Ask Glossa to trace a concept across an entire paper (`body_search`, `body_get`, `body_blocks` with multimodal figures), match a paper's bibliography against your library (`references_match`), find semantically similar papers, or organize notes, tags, collections, and citations. Every Zotero write pauses for inline preview and per-item approval, and page citations bind to the originating paper (`glossa://item/...?...page=N`).
- **Persistent global dock & WYSIWYG cross-paper grounding (0.4.0)**: a unified, resizable Glossa dock sits cleanly beside Zotero's native right sidebar across both the main library and PDF reader tabs—switching tabs never interrupts an active conversation. Pin multiple papers, collections, or libraries via `+ Scope`; each turn records its exact `<turn_context>` anchor and clickable source badge so cross-paper follow-ups stay accurate without silent auto-linking.
- **Live Context Occupancy & Context Inspector (0.4.0)**: a compact token pill in the composer tracks live API `usage` (or local estimates) and expands into a full per-turn breakdown of system prompt, tool schema costs, history window trimming, staged drafts, and multi-round tool payloads.
- **Local MCP server**: connect external agents over Streamable HTTP (`http://127.0.0.1:23121/mcp`). **Settings → Glossa → MCP server** provides client snippets, a compact Research mode (9–12 tools) and the original Full mode (up to 36 tools).
- **Keyboard shortcut**: `Ctrl+/` toggles the same Glossa dock in the library and PDF reader. It replaces the former item-pane section and floating chat.
- **Session history**: a full-height history view with search and recent chats for the current paper; create, switch, rename, delete, or save a conversation as a Zotero note
- **Multi-context workbench**: stage PDF excerpts, full paragraphs, figures, tables and equations together in the dock. In direct chat, **+ Search full paper** can supplement staged excerpts with retrieved passages. With no staged excerpts, **Use current paper** switches between paper-grounded Q&A and plain chat. Agent mode may retrieve additional material via tools.
- **Sticky-note board & clean cards**: every answer card supports copy, **Add to board**, **Delete**, and compact header toggles for **Thinking** and **Context**; pinned notes live in a sticky-note tab pinned at the top of the workspace and can be added back into chat with one click.
- **Conversation storage**: the dock saves its global sessions in `<Zotero data directory>/glossa/conversations/ws_global.json`. Legacy paper-specific files remain separate. Deleting a paper removes its legacy file, not shared global conversations. If loading or saving fails, check the file and directory permissions, then use **Retry** before closing Zotero.
- **Integrated selection popup & hover overlay**: `Translate`, `Full` (complete paragraph), `Add to chat` and the glossary button dock beside Zotero's highlight colors. Translations stream inline inside the popup and can be saved directly as native Zotero highlight annotations. Hovering recognized figures, tables or display equations offers 1-click **Add to chat** and **Annotate**.
- **Three multimodal protocols**: OpenAI Chat Completions, OpenAI Responses and Anthropic Messages with vision image support and automatic text-only fallback.
- **Settings**: provider presets, Base/Full URL, live model list fetched from the provider (or direct model input), temperature / max tokens / reasoning effort toggles, system prompt, extra request params (JSON), and dedicated Agent settings.
- **Profiles**: save, switch, rename and delete complete settings (keys included); test one profile or all of them
- **Collaborative translation (two models)**: the default quick translation is unchanged and keeps using the current model. Collaborative translation drafts with one saved profile and then reviews with a second, so it runs as two stages and costs more time and money; long source text is chunked, which can produce additional requests. The source text and the draft are sent to both selected services. A finished translation can also be reviewed on demand, which calls only the review profile and requires a record that kept its complete source text. Both profiles must already exist in settings; the choice applies to that translation only and does not switch the current chat settings.
- **Personal glossary**: add a source term and its translation straight from the PDF selection popup; a **Glossary** entry in the chat header, and a **Manage glossary…** button in Glossa's settings, let you search, edit and delete terms. It is a plain local list saved in its own file (`<Zotero data directory>/glossa/glossary.json`), separate from settings and profiles. Matching runs locally; only the entries that match the text being translated are added to that request, never the whole glossary, and no extra API call is made. Terms are guidance rather than a guarantee: the model may not follow every entry, and a large glossary adds some local matching cost. It has no categories, import/export or subscriptions.
- **Translation board**: every translation card has an **Add to board** button. The collapsible board at the top of the Glossa pane collects up to 50 translations across all items (each with its source text), and can copy an entry, remove one, show the original text, or jump back to the source item or PDF; **Clear** empties it after a confirmation. It is a local scratch board saved in `<Zotero data directory>/glossa/board.json` and survives a restart. It is not a Zotero note and does not sync.
- **Delete a translation**: every committed translation card has a **Delete** action. After confirmation it removes that translation together with the question that produced it; a copy already added to the translation board is kept.
- **Markdown bodies (0.2.19 / 0.3.1)**: convert PDFs with **PaddleOCR** or **MinerU** and test the selected connection in settings. Results are real Zotero Markdown child attachments titled **[Glossa] Body · <PDF filename>**; a standalone PDF gets a related attachment in the same library and collections. The readable `.md` file, its images, and its layout position map (`glossa-blocks.json`) are stored flat in that Markdown attachment's own storage directory using relative links, so Zotero / WebDAV native synchronization restores the complete body, figure/table hover overlays, selection alignment, and MCP `body_blocks` across devices without re-converting (existing pre-0.3.1 caches are backfilled automatically at zero cost). Chat and retrieval prefer the prepared body for the matching source PDF, with raw PDF text as fallback. Early experimental `glossa-body.md`, `glossa-meta.json` and strictly named `glossa-asset-…` leftovers are automatically cleaned from PDF storage directories without touching the PDFs or other user files.
- **Body workflow**: use **Convert body to Markdown** or **Delete body Markdown** in the item or collection menu. Deleting the generated attachment moves it to Zotero Trash and keeps the PDF. Back up manual edits before reconverting: manual conversion can overwrite them. Open **Background tasks** in the library toolbar to check progress, cancel, retry, open an attachment or clear finished tasks. After a restart, Glossa only resumes a submitted job if the source PDF and parser settings can be verified. Older jobs without this information require a manual retry, which may incur another charge.
- **Research actions**: Evidence audit, Method map, Precise translation, Next questions — editable; templates only substitute `{{input}}` `{{selection}}` `{{abstract}}` `{{title}}` `{{authors}}` `{{year}}` `{{related}}` `{{fulltext}}`
- Retrieval via embeddings with keyword fallback; chunks and vectors cached per PDF
- API keys stored in Zotero's login manager, never in `prefs.js`

Existing single-conversation files migrate automatically. An untouched `.v1.bak` backup is kept alongside each migrated file before it is updated. New conversation starts a separate session without deleting history.

## External MCP tools

Research is the default when MCP is enabled. The nine read tools work without another MCP server:

- `items_search` searches local metadata or `fulltext`; `item_get` returns a summary and PDF keys (`detail: "full"` for full metadata and note previews). `collections_list` finds existing collection keys. `annotations_query` reads highlights and notes.
- `library_match` checks up to 120 DOI, arXiv, ISBN or title strings or structured references against Zotero in input order. For example, pass identifiers discovered with academic-lite to `library_match`, then read the matching local PDFs. Check uncertain candidates before importing.
- `body_search` locates passages. `body_get` reads a paper or PDF key by page, with `outlineOnly` or `tail` available. The default body budget is 10,000 characters. Continue with the same page range and `offset: nextOffset`. `body_blocks` treats empty `types` and `blockIndices` arrays as omitted; request images explicitly with `includeImages: true`.
- `bibliography_export` defaults to BibTeX. Set `style: "ieee"` for an installed CSL style, optionally `mode: "citation"` for in-text citations or `format: "html"` for HTML. Explicit `bibtex`, `biblatex`, `csljson` and `cslyaml` formats ignore `style` and `mode`, including client-supplied defaults.

Enable semantic search for `semantic_search` with either `query` or a seed `itemKey`. Build the index under **Research Agent**. Writes require the master switch and independent opt-ins: `item_import` skips duplicates and can file new items in an existing `collectionKey` (`dryRun: true` previews); `note_write` creates a Markdown child note from `parentKey` and `content`. Moving existing papers, updating metadata and trashing items are not available in Research mode.

**PDFs come from the external agent, not Zotero.** Enable both metadata import and local PDF access. Pass one absolute local `pdfPath` per call, accessible on the Zotero host, with exactly one of:

- `metadata`: Zotero fields (`title` required, `itemType` defaults to `journalArticle`, optional `DOI`, `date`, `publicationTitle`, `creators`, etc.). This path uses the supplied metadata directly, without online lookup.
- `parentKey`: attach a missing PDF to an existing item without changing its metadata or collections.
- `identifiers: ["…"]`: resolve metadata only for one identifier. Without a file, up to 20 identifiers can be resolved per call. Attachment downloads are disabled.

The file is copied, not linked. Existing PDFs are skipped. A title-only duplicate requires confirmation by `parentKey`. If copying fails after saving metadata, use the returned `itemKey` as `parentKey` to retry. New PDFs enter Glossa's existing Markdown queue when body preparation and automatic conversion are enabled; this can send the PDF to the configured parser. Check `item_get` for `pdfKeys`, `glossaBodyReady` and available `markdownTasks`.

**Upgrading:** Full mode restores the original tool names and management tools, subject to permissions. The same import rules apply to `item_import_identifier`; `saveAttachments: true` is no longer supported. Review previously enabled groups before switching. Notes and imports require separate authorization. Refresh the client's tools or reconnect after switching modes or permissions; calls are checked immediately. The built-in Agent retains its own approval policy.

## Install for development

1. Install [Node.js LTS](https://nodejs.org/) and Zotero 7+.
2. `cd glossa && npm install`
3. Copy `.env.example` to `.env` and set `ZOTERO_PLUGIN_ZOTERO_BIN_PATH`.
4. `npm start` for hot reload, or `npm run build` then install `.scaffold/build/*.xpi`.

Configure **Edit → Settings → Glossa**: pick a provider preset or type a URL, then set the key and model and press **Test**. Any host that speaks one of the three protocols works, including relays. There is no "API store": Glossa never installs other add-ons.

Keys go to the login manager (`logins.json`, encrypted with the profile's `key4.db`, plus the primary password if you set one). Keys saved by v0.1 in `prefs.js` are moved there on first start and removed from prefs.

Every production XPI includes the full AGPL license and a `source/` directory with the TypeScript, build script, configuration, dependency lockfile and documentation. To rebuild from an XPI, extract it, put its runtime files in an `addon/` directory, copy the contents of `source/` next to `addon/`, then run `npm ci && npm run build` from that parent directory. The generated `addon/source/` directory is ignored by Git and rebuilt on each run. Release tags should point to the same commit used to build the XPI.

`npm run check` runs the Node verification suite across pure helpers, session persistence, PDF layout and multi-paragraph detection, selection popup, glossary and collaborative translation, translation board, locale consistency, and PaddleOCR / MinerU Markdown pipelines, MCP tools, semantic indexing and Agent approvals with mocked Zotero services; `npm run lint:check` must pass before a release.

## Command tags

Tags are edited in the Glossa settings pane and stored as JSON in preferences. They are templates, not executable JavaScript. Only templates that contain `{{related}}` or `{{fulltext}}` read the PDF. Retrieved passages and full text are sent only with the question they were fetched for. Later model turns replay a compact question; the local sent-context trace keeps a capped copy of the original request for inspection.

```
Use this context:
{{related}}

Question:
{{input}}
```

## Name

**Glossa** is a scholarly gloss: notes in the margin of a text.

Glossa is an independent community project, not affiliated with or endorsed by the Zotero project.

## License

[AGPL-3.0-or-later](LICENSE). Charging for support is fine. Shipping a closed module next to this code is not.

See [PRINCIPLES.md](PRINCIPLES.md).

---

# Glossa（中文）

给 Zotero 用的**完整开源**文献助手：对话、命令标签、PDF 选区/段落检索。

- 没有付费墙、没有 `pro-entry.enc`、没有设备数限制。
- 仓库源码就是 xpi 源码。
- 命令标签只做 `{{变量}}` 替换，**不执行用户 JS**。
- 在文库和 PDF 阅读器中按 `Ctrl+/` 切换同一个全局停靠栏。新会话保存在 `glossa/conversations/ws_global.json`；旧的单篇会话仍单独保存。删除文献只会移除其旧单篇会话文件，不会删除全局会话。读写失败时，请检查目录权限和会话文件，在关闭 Zotero 前点击「重试」。
- 支持 OpenAI Chat、OpenAI Responses、Anthropic Messages 三种协议，可保存多个配置档并一键测试。
- 双模型协同翻译：默认快译保持不变，仍使用当前模型。协同翻译先用一个已保存的配置档初译，再用第二个配置档审校，因此分两阶段调用、耗时与费用更高；长文本分块时可能产生更多请求。原文及初稿会发送到所选的这两个服务。已完成的译文可单独点「审校此译文」，此时只调用审校配置，且要求该条记录保留了完整原文（旧记录与原文已截断的译文不可审校）。两个配置档需预先在设置中保存；所选配置只作用于这次翻译，不会切换当前聊天设置。
- 个人术语库：在 PDF 划词弹窗里直接加入原词与译法；点聊天头部的「术语库」入口，或在 Glossa 设置页点「管理术语库…」，都可以搜索、修改、删除。它是一份独立的本地记录，保存在自己的文件中（`<Zotero 数据目录>/glossa/glossary.json`），与设置和配置档分开。匹配在本地完成，只有命中本次翻译原文的词条会随该次翻译请求发送，不会发送整库，也不额外调用接口。词条是参考而非保证：模型可能不遵循个别条目，词库很大时本地匹配会有少量开销。没有分类，不支持导入导出或订阅。
- 翻译看板：每张译文卡片都有「加入看板」按钮。Glossa 面板顶部的可折叠看板会跨文献收集最多 50 条译文（连同原文），可复制、单条移除、展开查看原文、点击来源标题跳回文献或 PDF；「清空」需确认后才会清空。内容保存在本地 `<Zotero 数据目录>/glossa/board.json`，重启 Zotero 后仍在；它不是 Zotero 笔记，也不同步。
- 删除译文：每张已完成的译文卡片都有「删除」按钮。确认后会删除该条译文以及产生它的问题；已加入看板的副本会保留。
- Markdown 正文（0.2.19 / 0.3.1）：支持 **PaddleOCR** 和 **MinerU** 双服务商，可在设置中测试连接。结果保存为真实的 Zotero Markdown 子附件，标题为 **[Glossa] Body · <PDF文件名>**；独立 PDF 则创建同库、同分类的关联附件。可读的 `.md` 主文件、图片与版面位置地图（`glossa-blocks.json`）一并平铺在该 Markdown 附件自己的存储目录中，使用相对链接，随 Zotero / WebDAV 原生附件同步跨设备完整恢复正文、图表悬浮层、选区对齐与 MCP `body_blocks` 读图能力，无需在新设备重新转换（旧版本本地缓存会在启动时零成本自动回填）。对话和检索优先读取与源 PDF 精准匹配的正文，缺失时回退到 PDF 文本。早期实验版本遗留在 PDF 目录内的 `glossa-body.md`、`glossa-meta.json` 和严格匹配的 `glossa-asset-…` 文件会自动清理，不触碰 PDF 或其他用户文件。
- 正文工作流：在条目或分类的右键菜单选择「转换正文 Markdown」或「删除正文 Markdown」。删除时只将生成的正文附件移入 Zotero 回收站，保留 PDF。手动重新转换可能覆盖自行编辑的内容，请先备份。主文献库工具栏的「后台任务」可查看进度、取消、重试、打开附件和清除已完成记录。重启后只自动恢复能核实原 PDF 与解析设置的已提交任务；缺少校验信息的旧任务需手动重试，可能再次计费。
- **内置 Zotero 科研 Agent（0.4.0）**：在输入框一键切换 **Agent** 模式，支持 OpenAI Responses、Anthropic Messages 与 OpenAI Chat 三协议多步流式工具调用（可单独指定 Agent 配置档与最大步数）。可在 Zotero 内直接完成全文主题检索归纳（`body_search`/`body_get`/`body_blocks` 读图）、参考文献批量查库比对（`references_match`）、库内相似文献语义/全文发现，以及受控写库（所有写操作均先以结构化卡片内联预览并逐项确认）。回答中的页码引用自动绑定源文献，切换标签页后仍精准跳回原 PDF 对应页。
- **全局持久 Agent 停靠栏与跨文献「所见即所得」上下文（0.4.0）**：在 Zotero 主界面与各 PDF 阅读页间共享同一个可拖拽宽度的右侧停靠工作区，切换文献或返回主界面均不打断对话。支持通过「+ 范围」同时固定多篇文献、多个分类或多个文库；每轮对话记录不可变上下文锚点与来源标签，跨文献追问不串台、不越权自动关联。
- **实时上下文占用与明细面板（0.4.0）**：输入框实时显示当前上下文 token 占用（优先展示服务商返回 `usage`），点击可展开查看系统提示词、工具声明、历史窗口裁剪、当前草稿以及每一轮对话/每次工具调用的详细构成。
- **本地 MCP 服务**：在「设置 → Glossa → MCP 服务」开启，复制客户端配置，通过本机 Streamable HTTP（默认 `http://127.0.0.1:23121/mcp`）连接外部 AI。默认使用研究模式（9–12 个工具），也可切换为完整模式（最多 36 个工具）。
- 使用你自己的 API Key（支持 OpenAI Chat / Responses 与 Anthropic 协议，兼容视觉多模态并自动文本降级）。密钥存放在 Zotero 登录管理器里，不写入 `prefs.js`。
- 每篇文献可保留多个会话；每条回答卡片都支持复制、加入看板、删除，以及卡片右上角按需展开「思考」与「上下文」。看板以暖色便利贴样式贴在会话区顶部，支持 Markdown 渲染与一键重新加入会话。
- 划词弹窗将「翻译」「整段」「加入会话」和术语库按钮直接并排在 Zotero 高亮色块右侧：译文在弹框内直接流式显示，支持审校模型精译并一键保存为 Zotero 原生高亮批注；悬停在已识别的图、表、公式上可一键「加入会话」或「一键批注」。
- 多上下文会话工作台：支持连续添加多段文字、多张图表与公式统一提问。直接对话可用「+ 附带全文检索」补充摘录；Agent 模式还可以通过工具检索其他资料。
- 旧版记录自动迁移，原文件保留为同目录下的 `.v1.bak` 备份。

### 外部 MCP 工具

研究模式默认开放 9 个只读工具，可独立使用，无需安装其他 MCP：

- **查库**：`items_search` 搜索元数据或用 `fulltext` 搜正文；`item_get` 查看条目概况与 PDF 键，`detail: "full"` 展开完整元数据与笔记预览。`collections_list` 查已有分类，`annotations_query` 读高亮、批注和笔记。
- **查重**：将 academic-lite 等来源的 DOI、arXiv、ISBN、标题字符串或结构化参考文献交给 `library_match`，每批最多 120 条。按输入顺序返回匹配、PDF 与 Markdown 状态。疑似匹配请先核实。
- **阅读**：`body_search` 定位原文，`body_get` 用条目键或 PDF 键按页读取，可用 `outlineOnly` 只查目录或用 `tail` 读取末尾。正文默认最多 10,000 字符，需续读时保持页码范围不变，将 `nextOffset` 作为下次的 `offset`。`body_blocks` 查看图表和公式，`types`、`blockIndices` 为空数组时等同于省略该筛选条件，按需设 `includeImages: true` 读取原图。
- **引用**：`bibliography_export` 默认导出 BibTeX；用 `style: "ieee"` 等已安装的 CSL 样式生成参考文献，可加 `mode: "citation"` 生成文内引用，或 `format: "html"` 输出 HTML。明确指定 `bibtex`、`biblatex`、`csljson` 或 `cslyaml` 时，忽略客户端附带的 `style` 和 `mode`。

可另开 3 项能力：在「科研 Agent」页建好索引并开启 MCP 语义检索后，用 `semantic_search` 按 `query` 或种子论文 `itemKey` 检索。开启写入总开关后，可独立授权 `item_import` 跳过重复条目、将新文献导入已有 `collectionKey`（`dryRun: true` 只预览），以及 `note_write` 用 `parentKey` 和 `content` 新建 Markdown 子笔记。研究模式不能移动已有文献、修改元数据或移入回收站。

**PDF 由外部 Agent 下载，Zotero 不负责下载。** 在 MCP 写入权限中勾选「导入文献元数据」和「允许文献导入工具读取并附加外部 Agent 指定的本地 PDF」。每次传入一个 Zotero 所在电脑可访问的绝对路径 `pdfPath`，配合以下三种方式之一：

- `metadata`：直接使用外部提供的元数据，不联网查元数据。必填 `title`，可传 `itemType`（默认 `journalArticle`）、`DOI`、`date`、`publicationTitle`、`creators` 等；也支持 `doi`、`year`、`venue`、`abstract` 和 `authors` 字符串数组。
- `parentKey`：给已有条目补充 PDF，不改元数据、不移动分类。
- `identifiers: ["…"]`：按一个标识符在线解析元数据，不下载附件。不附带文件时仍可一次查最多 20 个标识符。

例如，外部 Agent 下载完 PDF 后调用 `item_import`：

```json
{
  "metadata": {
    "title": "Example paper",
    "DOI": "10.1234/example",
    "date": "2026",
    "creators": [{ "firstName": "Jane", "lastName": "Doe" }]
  },
  "pdfPath": "D:\\Papers\\example.pdf",
  "collectionKey": "ABCD1234"
}
```

PDF 复制入库，不移动源文件。已有 PDF 时跳过；只按标题命中时先核对，再用 `parentKey` 补附件。若已保存元数据但复制失败，使用 `partial` 结果里的 `itemKey` 作为 `parentKey` 重试。在「论文正文」启用正文准备和「新导入 PDF 自动转换」并配置好解析服务后，新增 PDF 会进入自动转换队列，可能上传到所选服务。`item_get` 可检查 `pdfKeys`、`glossaBodyReady` 及已有的 `markdownTasks` 状态。

**升级提示**：完整模式恢复原工具名和管理工具，仍受权限限制。`item_import_identifier` 也采用上述导入规则，不再支持 `saveAttachments: true`。切换前请核对旧的管理权限；两种模式均需单独授权笔记和导入。切换模式或权限后，服务端立即按新配置检查调用，客户端请刷新工具列表或重连。内置科研 Agent 的审批设置独立不变。

### 安装与更新

1. 从 [Releases](https://github.com/senyamiku1101/glossa/releases/latest) 下载最新 `glossa.xpi`。
2. Zotero 7–11 中打开 **工具 → 插件**，点齿轮按钮选择 **从文件安装插件…**，选中该 XPI。
3. 打开 **编辑 → 设置 → Glossa**，选择服务预设（或填写兼容的 Base URL），填入密钥与模型，点「测试」即可。

插件内置 GitHub Releases 更新源：发布新版本后，Zotero 会在常规插件更新检查（或 **工具 → 插件 → 齿轮 → 检查更新**）中发现并升级，不需要账号、服务器或订阅。0.2.18 之前的构建使用占位仓库地址，无法自动更新，需手动安装一次 0.2.18 或更高版本。

### 隐私与数据

- 密钥存放在 Zotero 登录管理器，不写入 `prefs.js`。
- 会话、术语库与翻译看板都是本地 JSON（`<Zotero 数据目录>/glossa/`），不是 Zotero 笔记，也不同步。
- 本地 MCP 服务与语义索引（0.3.0）：默认关闭；开启后仅绑定 `127.0.0.1` 回环地址并校验 `Host`/`Origin` 防 DNS Rebinding，永不暴露 API Key；写入分组默认全部关闭且禁止永久删除。可选的全库语义向量索引保存在本地 `<Zotero 数据目录>/glossa/semantic/`，按 Embedding 模型分桶隔离。
- 对话和向量检索按你的配置向模型服务商发送问题或文献片段。开启 MCP 后，本地客户端也可读取工具返回的资料；客户端是否转发给第三方取决于其自身设置。
- PDF 正文：在「设置 → Glossa → 论文正文」配置 **PaddleOCR** 或 **MinerU** 后，手动转换及自动转换按设置将 PDF 上传到所选服务，无需另行授权弹窗。API Key 存于 Zotero 登录管理器的 `markdown.cloud.token` 与 `markdown.mineru.token`。生成的 Markdown 附件及图片随 Zotero 原生附件同步（包括 WebDAV）；会话、术语库与看板仍保留在本地。Glossa 不增加服务器或遥测；取消请求不保证撤销服务端已接受的任务。
- 没有遥测、没有授权服务器、没有加密模块。

快捷键 `Ctrl+/`（在 PDF 阅读器里也能用）。设置在「编辑 → 设置 → Glossa」，命令标签也在设置页里编辑。
