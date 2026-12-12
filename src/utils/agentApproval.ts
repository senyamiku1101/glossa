/**
 * Pure write-tool classification, proxy-safe JSON Schema normalization, and
 * human-readable approval preview models for Glossa Agent Phase 2.
 *
 * Zero Zotero runtime globals so Node check scripts can verify every write
 * preview, risk flag, and schema sanitization rule directly.
 */
import { clipText } from "./agentLoop";

export const AGENT_SAFE_WRITE_TOOLS = new Set([
  "note_write",
  "tags_update",
  "item_update",
  "collection_create",
  "collection_update",
  "collection_items_update",
  "item_import_identifier",
  "item_create",
  "body_convert",
  "glossary_write",
  "board_write",
  "semantic_index",
]);

export const AGENT_DESTRUCTIVE_WRITE_TOOLS = new Set([
  "item_trash",
  "collection_delete",
]);

export type AgentWritePolicy = {
  /** Allow Agent to mount controlled write tools (every write still requires inline approval). */
  enabled: boolean;
  /** Allow destructive write tools (`item_trash`, `collection_delete`); always highlighted as high risk. */
  allowDestructive: boolean;
};

export const DEFAULT_AGENT_WRITE_POLICY: AgentWritePolicy = {
  enabled: true,
  allowDestructive: false,
};

export function isAgentDestructiveTool(name: string): boolean {
  return AGENT_DESTRUCTIVE_WRITE_TOOLS.has(name);
}

/**
 * Determine whether a specific write-tool invocation performs a destructive
 * removal or clearing action gated by `AgentWritePolicy.allowDestructive`.
 */
export function isAgentDestructiveCall(
  name: string,
  args?: Record<string, unknown>,
): boolean {
  if (AGENT_DESTRUCTIVE_WRITE_TOOLS.has(name)) return true;
  const action = typeof args?.action === "string" ? args.action.trim() : "";
  if (
    name === "body_convert" &&
    (action === "delete_body" || action === "delete")
  ) {
    return true;
  }
  if (name === "semantic_index" && action === "clear") return true;
  if (name === "board_write" && action === "remove") return true;
  return false;
}

const ACTION_DESTRUCTIVE_ENUMS: Record<string, ReadonlySet<string>> = {
  body_convert: new Set(["delete_body", "delete"]),
  semantic_index: new Set(["clear"]),
  board_write: new Set(["remove"]),
};

/**
 * Filter destructive `action` enum values out of multi-action tool schemas when
 * `allowDestructive` is disabled so the model never advertises or attempts them.
 */
export function filterDestructiveActionsFromSchema(
  toolName: string,
  schema: Record<string, unknown>,
  allowDestructive: boolean,
): Record<string, unknown> {
  if (allowDestructive) return schema;
  const blocked = ACTION_DESTRUCTIVE_ENUMS[toolName];
  if (!blocked) return schema;
  const props = schema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) {
    return schema;
  }
  const propsRec = props as Record<string, unknown>;
  const actionProp = propsRec.action;
  if (
    !actionProp ||
    typeof actionProp !== "object" ||
    Array.isArray(actionProp)
  ) {
    return schema;
  }
  const actionRec = actionProp as Record<string, unknown>;
  if (!Array.isArray(actionRec.enum)) return schema;
  return {
    ...schema,
    properties: {
      ...propsRec,
      action: {
        ...actionRec,
        enum: actionRec.enum.filter(
          (val) => typeof val !== "string" || !blocked.has(val),
        ),
      },
    },
  };
}

export function isAgentWriteTool(name: string): boolean {
  return (
    AGENT_SAFE_WRITE_TOOLS.has(name) || AGENT_DESTRUCTIVE_WRITE_TOOLS.has(name)
  );
}

export type ApprovalDetailRow = {
  label: string;
  value: string;
  kind?: "text" | "added" | "removed" | "diff" | "warn" | "code";
};

export type ApprovalPreview = {
  /** Localization action key suffix (e.g. `note-create`, `tags-add`, `import-ids`). */
  actionKind: string;
  risk: "normal" | "destructive";
  /** Concise human-readable title summarizing the target and operation. */
  summary: string;
  /** Structured key/value details shown inside the approval card. */
  details: ApprovalDetailRow[];
  /** Optional expandable Markdown body preview (e.g. for `note_write` or `board_write`). */
  markdownPreview?: string;
  /** Optional explicit warning note (e.g. destructive trash reminder or duplicate notice). */
  warning?: string;
};

export type AgentApprovalItem = {
  callId: string;
  tool: string;
  args: Record<string, unknown>;
  preview: ApprovalPreview;
  selected: boolean;
};

export type AgentApprovalBatch = {
  batchId: string;
  items: AgentApprovalItem[];
};

export type AgentApprovalDecision =
  { cancelled: true } | { cancelled: false; approvedIds: string[] };

export type ResolvedPreviewLabels = {
  itemsByKey?: Record<
    string,
    { title: string; fields?: Record<string, string> }
  >;
  collectionsByKey?: Record<string, string>;
  duplicateIdentifiers?: Record<string, string>;
};

/**
 * Normalize JSON Schemas for broad compatibility across OpenAI Responses,
 * Anthropic Messages, and third-party OpenAI-compatible proxies (which often
 * reject union `type: ["string", "null"]` arrays).
 */
export function sanitizeSchemaForAgent(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const src = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(src)) {
      if (key === "type" && Array.isArray(val)) {
        const nonNull = val.find((entry) => entry !== "null");
        out[key] = typeof nonNull === "string" ? nonNull : "string";
      } else {
        out[key] = walk(val);
      }
    }
    return out;
  };
  return walk(schema) as Record<string, unknown>;
}

function itemLabel(key: string, labels?: ResolvedPreviewLabels): string {
  const found = labels?.itemsByKey?.[key]?.title;
  return found ? clipText(found, 68) : key;
}

function collectionLabel(key: string, labels?: ResolvedPreviewLabels): string {
  const found = labels?.collectionsByKey?.[key];
  return found ? clipText(found, 56) : key;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
    .map((v) => v.trim());
}

function formatKeyList(
  keys: string[],
  resolver: (k: string) => string,
  maxShow = 5,
): string {
  if (!keys.length) return "—";
  const shown = keys.slice(0, maxShow).map(resolver);
  const rest = keys.length - shown.length;
  return rest > 0 ? `${shown.join("; ")} (+${rest})` : shown.join("; ");
}

/**
 * Build a human-readable structured preview for any controlled write tool call.
 */
export function buildWriteApprovalPreview(
  tool: string,
  args: Record<string, unknown>,
  labels?: ResolvedPreviewLabels,
): ApprovalPreview {
  const risk: "normal" | "destructive" = isAgentDestructiveTool(tool)
    ? "destructive"
    : "normal";

  if (tool === "note_write") {
    const action = String(args.action || "create");
    const parentKey =
      typeof args.parentKey === "string" ? args.parentKey.trim() : "";
    const noteKey = typeof args.noteKey === "string" ? args.noteKey.trim() : "";
    const content = typeof args.content === "string" ? args.content : "";
    const tags = stringList(args.tags);
    const details: ApprovalDetailRow[] = [];
    let summary: string;

    if (action === "create") {
      summary = parentKey
        ? itemLabel(parentKey, labels)
        : "Standalone library note";
      if (parentKey) {
        details.push({
          label: "Target",
          value: itemLabel(parentKey, labels),
        });
      }
    } else {
      summary = noteKey ? `Note ${noteKey}` : "Existing Zotero note";
      if (noteKey) {
        details.push({ label: "Note", value: noteKey, kind: "code" });
      }
    }
    if (tags.length) {
      details.push({
        label: "Tags",
        value: tags.map((t) => `#${t}`).join(" "),
        kind: "added",
      });
    }
    details.push({
      label: "Length",
      value: `${content.length} chars`,
    });
    return {
      actionKind:
        action === "append"
          ? "note-append"
          : action === "update"
            ? "note-update"
            : "note-create",
      risk,
      summary,
      details,
      markdownPreview: clipText(content, 2400),
    };
  }

  if (tool === "tags_update") {
    const action = String(args.action || "add");
    const itemKeys = stringList(args.itemKeys);
    const tags = stringList(args.tags);
    const details: ApprovalDetailRow[] = [
      {
        label: "Items",
        value: formatKeyList(itemKeys, (k) => itemLabel(k, labels), 4),
      },
      {
        label:
          action === "remove"
            ? "Remove tags"
            : action === "set"
              ? "Replace with"
              : "Add tags",
        value: tags.length ? tags.map((t) => `#${t}`).join(" ") : "(clear all)",
        kind:
          action === "remove" ? "removed" : action === "set" ? "warn" : "added",
      },
    ];
    return {
      actionKind:
        action === "remove"
          ? "tags-remove"
          : action === "set"
            ? "tags-set"
            : "tags-add",
      risk,
      summary: `${itemKeys.length} item${itemKeys.length === 1 ? "" : "s"}`,
      details,
    };
  }

  if (tool === "item_update") {
    const itemKey = typeof args.itemKey === "string" ? args.itemKey.trim() : "";
    const fields =
      args.fields &&
      typeof args.fields === "object" &&
      !Array.isArray(args.fields)
        ? (args.fields as Record<string, unknown>)
        : {};
    const existingFields = labels?.itemsByKey?.[itemKey]?.fields || {};
    const details: ApprovalDetailRow[] = [];
    for (const [field, val] of Object.entries(fields).slice(0, 8)) {
      const before = existingFields[field] || "";
      const after = String(val ?? "");
      details.push({
        label: field,
        value: before
          ? `${clipText(before, 42)} → ${clipText(after, 42)}`
          : clipText(after, 80),
        kind: "diff",
      });
    }
    if (Array.isArray(args.creators)) {
      details.push({
        label: "Creators",
        value: `${args.creators.length} creator(s)`,
        kind: "diff",
      });
    }
    return {
      actionKind: "item-update",
      risk,
      summary: itemLabel(itemKey, labels),
      details,
    };
  }

  if (tool === "collection_create") {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    const parentKey =
      typeof args.parentKey === "string" ? args.parentKey.trim() : "";
    const details: ApprovalDetailRow[] = [
      { label: "Name", value: name || "—", kind: "added" },
    ];
    if (parentKey) {
      details.push({
        label: "Parent",
        value: collectionLabel(parentKey, labels),
      });
    }
    return {
      actionKind: "collection-create",
      risk,
      summary: name || "New collection",
      details,
    };
  }

  if (tool === "collection_update") {
    const colKey =
      typeof args.collectionKey === "string" ? args.collectionKey.trim() : "";
    const nextName = typeof args.name === "string" ? args.name.trim() : "";
    const details: ApprovalDetailRow[] = [];
    if (nextName) {
      details.push({
        label: "Rename",
        value: `${collectionLabel(colKey, labels)} → ${nextName}`,
        kind: "diff",
      });
    }
    if (Object.prototype.hasOwnProperty.call(args, "parentKey")) {
      const pk = args.parentKey;
      details.push({
        label: "Move to",
        value:
          typeof pk === "string" && pk.trim()
            ? collectionLabel(pk.trim(), labels)
            : "(top level)",
        kind: "diff",
      });
    }
    return {
      actionKind: "collection-update",
      risk,
      summary: collectionLabel(colKey, labels),
      details,
    };
  }

  if (tool === "collection_items_update") {
    const action = String(args.action || "add");
    const colKey =
      typeof args.collectionKey === "string" ? args.collectionKey.trim() : "";
    const itemKeys = stringList(args.itemKeys);
    const colName = collectionLabel(colKey, labels);
    const details: ApprovalDetailRow[] = [
      { label: "Collection", value: colName },
      {
        label: action === "remove" ? "Remove items" : "Add items",
        value: formatKeyList(itemKeys, (k) => itemLabel(k, labels), 4),
        kind: action === "remove" ? "removed" : "added",
      },
    ];
    return {
      actionKind:
        action === "remove"
          ? "collection-items-remove"
          : "collection-items-add",
      risk,
      summary: `${colName} (${itemKeys.length})`,
      details,
    };
  }

  if (tool === "item_import_identifier") {
    const identifiers = stringList(args.identifiers);
    const colKey =
      typeof args.collectionKey === "string" ? args.collectionKey.trim() : "";
    const saveAttachments = args.saveAttachments !== false;
    const dupMap = labels?.duplicateIdentifiers || {};
    const dupCount = identifiers.filter((id) => Boolean(dupMap[id])).length;
    const details: ApprovalDetailRow[] = [
      {
        label: "Identifiers",
        value: identifiers
          .slice(0, 6)
          .map((id) => (dupMap[id] ? `${id} (in library)` : id))
          .join("\n"),
        kind: "code",
      },
    ];
    if (identifiers.length > 6) {
      details.push({
        label: "More",
        value: `+${identifiers.length - 6} more identifier(s)`,
      });
    }
    if (colKey) {
      details.push({
        label: "Collection",
        value: collectionLabel(colKey, labels),
      });
    }
    details.push({
      label: "Attachments",
      value: saveAttachments ? "Auto-download if available" : "Metadata only",
    });
    return {
      actionKind: "item-import",
      risk,
      summary: `${identifiers.length} identifier${identifiers.length === 1 ? "" : "s"}`,
      details,
      ...(dupCount > 0
        ? {
            warning: `${dupCount}/${identifiers.length} already in library (will be skipped when duplicates="skip").`,
          }
        : {}),
    };
  }

  if (tool === "item_create") {
    const action = String(args.action || "create");
    const fields =
      args.fields &&
      typeof args.fields === "object" &&
      !Array.isArray(args.fields)
        ? (args.fields as Record<string, unknown>)
        : {};
    const title =
      typeof fields.title === "string" && fields.title.trim()
        ? fields.title.trim()
        : typeof args.title === "string"
          ? args.title.trim()
          : "";
    const itemType =
      typeof args.itemType === "string" ? args.itemType.trim() : "";
    const details: ApprovalDetailRow[] = [];
    if (itemType) details.push({ label: "Type", value: itemType });
    if (title) details.push({ label: "Title", value: clipText(title, 80) });
    if (typeof args.filePath === "string" && args.filePath.trim()) {
      details.push({
        label: "File",
        value: clipText(args.filePath.trim(), 80),
        kind: "code",
      });
    }
    const colKeys = stringList(args.collectionKeys);
    if (colKeys.length) {
      details.push({
        label: "Collections",
        value: formatKeyList(colKeys, (k) => collectionLabel(k, labels), 3),
      });
    }
    return {
      actionKind: "item-create",
      risk,
      summary: title ? clipText(title, 64) : `${action} item`,
      details,
    };
  }

  if (tool === "glossary_write") {
    const action = String(args.action || "upsert");
    if (action === "remove") {
      const sources = stringList(args.sources);
      return {
        actionKind: "glossary-remove",
        risk,
        summary: `${sources.length} term(s)`,
        details: [
          {
            label: "Remove",
            value: sources.slice(0, 6).join(", "),
            kind: "removed",
          },
        ],
      };
    }
    const rawTerms = Array.isArray(args.terms) ? args.terms : [];
    const lines = rawTerms.slice(0, 6).map((entry) => {
      const rec = (entry || {}) as Record<string, unknown>;
      return `${String(rec.source || "")} → ${String(rec.target || "")}`;
    });
    if (rawTerms.length > 6) lines.push(`(+${rawTerms.length - 6} more)`);
    return {
      actionKind: "glossary-upsert",
      risk,
      summary: `${rawTerms.length} term(s)`,
      details: [
        { label: "Terms", value: lines.join("\n") || "—", kind: "added" },
      ],
    };
  }

  if (tool === "board_write") {
    const action = String(args.action || "add");
    if (action === "remove") {
      const ids = stringList(args.ids);
      return {
        actionKind: "board-remove",
        risk: "destructive",
        summary: `${ids.length} card(s)`,
        details: [
          { label: "Card IDs", value: ids.join(", "), kind: "removed" },
        ],
        warning:
          "Removes the selected card(s) from Glossa's local sticky-note board.",
      };
    }
    const rawKey = typeof args.itemKey === "string" ? args.itemKey.trim() : "";
    const text = typeof args.text === "string" ? args.text : "";
    const title =
      typeof args.itemTitle === "string" && args.itemTitle.trim()
        ? args.itemTitle.trim()
        : itemLabel(rawKey, labels);
    return {
      actionKind: "board-add",
      risk,
      summary: clipText(title, 64),
      details: [{ label: "Paper", value: clipText(title, 68) }],
      markdownPreview: clipText(text, 1600),
    };
  }

  if (tool === "body_convert") {
    const action = String(args.action || "enqueue");
    const itemKeys = stringList(args.itemKeys);
    const taskKeys = stringList(args.taskKeys);
    const colKey =
      typeof args.collectionKey === "string" ? args.collectionKey.trim() : "";
    const force = args.force === true;
    const details: ApprovalDetailRow[] = [];
    if (itemKeys.length) {
      details.push({
        label: "Papers",
        value: formatKeyList(itemKeys, (k) => itemLabel(k, labels), 4),
      });
    }
    if (colKey) {
      details.push({
        label: "Collection",
        value: collectionLabel(colKey, labels),
      });
    }
    if (taskKeys.length) {
      details.push({
        label: "Tasks",
        value: taskKeys.slice(0, 4).join(", "),
        kind: "code",
      });
    }
    if (action === "enqueue" && force) {
      details.push({
        label: "Mode",
        value: "Force re-parse existing Markdown",
        kind: "warn",
      });
    }
    const summary =
      itemKeys.length === 1
        ? itemLabel(itemKeys[0], labels)
        : itemKeys.length > 1
          ? `${itemKeys.length} papers`
          : colKey
            ? collectionLabel(colKey, labels)
            : taskKeys.length
              ? `${taskKeys.length} task(s)`
              : action;
    if (action === "delete_body") {
      return {
        actionKind: "body-convert-delete",
        risk: "destructive",
        summary,
        details,
        warning:
          "Moves Glossa Markdown body attachment(s) to Zotero Trash; original PDFs remain intact.",
      };
    }
    return {
      actionKind:
        action === "cancel"
          ? "body-convert-cancel"
          : action === "retry"
            ? "body-convert-retry"
            : "body-convert-enqueue",
      risk: "normal",
      summary,
      details,
      ...(action === "enqueue" || action === "retry"
        ? {
            warning:
              "Runs PaddleOCR / MinerU parsing in the background (uses configured parser quota).",
          }
        : {}),
    };
  }

  if (tool === "semantic_index") {
    const action = String(args.action || "index");
    const itemKeys = stringList(args.itemKeys);
    const colKey =
      typeof args.collectionKey === "string" ? args.collectionKey.trim() : "";
    const rebuild = args.rebuild === true;
    const details: ApprovalDetailRow[] = [];
    if (itemKeys.length) {
      details.push({
        label: "Items",
        value: formatKeyList(itemKeys, (k) => itemLabel(k, labels), 4),
      });
    } else if (colKey) {
      details.push({
        label: "Collection",
        value: collectionLabel(colKey, labels),
      });
    } else if (action === "index") {
      details.push({ label: "Scope", value: "Library (up to 100 items)" });
    }
    if (action === "index" && rebuild) {
      details.push({ label: "Mode", value: "Full rebuild", kind: "warn" });
    }
    if (action === "clear") {
      return {
        actionKind: "semantic-index-clear",
        risk: "destructive",
        summary: "Clear semantic index",
        details,
        warning: "Clears cached local vectors for the current embedding model.",
      };
    }
    return {
      actionKind:
        action === "cancel" ? "semantic-index-cancel" : "semantic-index-build",
      risk: "normal",
      summary:
        action === "cancel"
          ? "Cancel indexing"
          : itemKeys.length
            ? `${itemKeys.length} item(s)`
            : colKey
              ? collectionLabel(colKey, labels)
              : "Library semantic index",
      details,
    };
  }

  if (tool === "item_trash") {
    const itemKeys = stringList(args.itemKeys);
    return {
      actionKind: "item-trash",
      risk: "destructive",
      summary: `${itemKeys.length} item${itemKeys.length === 1 ? "" : "s"}`,
      details: [
        {
          label: "Move to Trash",
          value: formatKeyList(itemKeys, (k) => itemLabel(k, labels), 5),
          kind: "warn",
        },
      ],
      warning: "Items will be moved to Zotero Trash (recoverable).",
    };
  }

  if (tool === "collection_delete") {
    const colKey =
      typeof args.collectionKey === "string" ? args.collectionKey.trim() : "";
    const trashItems = args.trashItems === true;
    const colName = collectionLabel(colKey, labels);
    return {
      actionKind: "collection-delete",
      risk: "destructive",
      summary: colName,
      details: [
        { label: "Collection", value: colName, kind: "warn" },
        {
          label: "Items inside",
          value: trashItems
            ? "Also move items to Trash"
            : "Keep items in library",
          kind: trashItems ? "warn" : "text",
        },
      ],
      warning: trashItems
        ? "This will delete the collection AND move its items to Zotero Trash."
        : "This will delete the collection (items remain in your library).",
    };
  }

  return {
    actionKind: "generic-write",
    risk,
    summary: tool,
    details: [
      {
        label: "Args",
        value: clipText(JSON.stringify(args), 240),
        kind: "code",
      },
    ],
  };
}
