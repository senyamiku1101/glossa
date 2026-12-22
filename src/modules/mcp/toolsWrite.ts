/**
 * Permission-gated Zotero writes. Note taking and identifier imports do not
 * require permission to edit metadata, move existing items or trash anything.
 * - notes: note_write; imports: item_import_identifier
 * - notesAndTags (legacy preference name): tags_update, item_update
 * - collections: collection_create, collection_update, collection_delete,
 *                collection_items_update
 * - itemsAndTrash: item_create, item_trash
 *
 * Every tool enforces writable library checks, safe HTML note conversion,
 * circular collection guards, and trash-only deletion (never permanent erase).
 */
import {
  McpToolError,
  jsonToolResult,
  type McpToolDef,
} from "../../utils/mcpProtocol";
import { markdownToNoteHtml, plainTextToNoteHtml } from "../../utils/noteHtml";
import { io } from "../../utils/paths";
import { importLocalPaper } from "./localImport";
import {
  assertLibraryWritable,
  formatCreatorObjects,
  itemTags,
  optBool,
  optCreators,
  optString,
  optStringArray,
  optStringRecord,
  reqString,
  reqStringArray,
  resolveLibraryID,
  runInTransaction,
  safeField,
} from "./helpers";

export type ResolvedIdentifierResult = {
  identifier: string;
  items: Zotero.Item[];
  preview?: Array<Record<string, unknown>>;
};

export type WriteToolDeps = {
  fileExists: (filePath: string) => Promise<boolean>;
  importFileAttachment: (options: {
    filePath: string;
    libraryID: number;
    parentItemID?: number;
    title?: string;
    contentType?: string;
    collections?: number[];
    linkMode: "imported_file" | "linked_file";
  }) => Promise<Zotero.Item>;
  trashItems: (items: Zotero.Item[]) => Promise<void>;
  deleteCollection: (col: Zotero.Collection) => Promise<void>;
  resolveIdentifier: (
    rawIdentifier: string,
    options: {
      libraryID: number;
      saveAttachments: false;
      save: boolean;
    },
  ) => Promise<ResolvedIdentifierResult>;
};

async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    return await io().exists(filePath);
  } catch {
    return false;
  }
}

async function defaultImportFileAttachment(options: {
  filePath: string;
  libraryID: number;
  parentItemID?: number;
  title?: string;
  contentType?: string;
  collections?: number[];
  linkMode: "imported_file" | "linked_file";
}): Promise<Zotero.Item> {
  if (options.linkMode === "linked_file") {
    return await Zotero.Attachments.linkFromFile({
      file: options.filePath,
      ...(options.parentItemID !== undefined
        ? { parentItemID: options.parentItemID }
        : {}),
      ...(options.title ? { title: options.title } : {}),
      ...(options.collections?.length
        ? { collections: options.collections }
        : {}),
    });
  }
  return await Zotero.Attachments.importFromFile({
    file: options.filePath,
    libraryID: options.libraryID,
    ...(options.contentType ? { contentType: options.contentType } : {}),
    ...(options.parentItemID !== undefined
      ? { parentItemID: options.parentItemID }
      : {}),
    ...(options.title ? { title: options.title } : {}),
    ...(options.collections?.length
      ? { collections: options.collections }
      : {}),
  });
}

async function defaultTrashItems(items: Zotero.Item[]): Promise<void> {
  const ids = items.map((it) => it.id);
  const itemsApi = Zotero.Items as any;
  if (typeof itemsApi?.trashTx === "function") {
    await itemsApi.trashTx(ids);
    return;
  }
  for (const item of items) {
    (item as any).deleted = true;
    await item.saveTx();
  }
}

async function defaultDeleteCollection(col: Zotero.Collection): Promise<void> {
  const colsApi = Zotero.Collections as any;
  if (typeof colsApi?.trashTx === "function") {
    await colsApi.trashTx([col.id]);
    return;
  }
  // Zotero versions without a collection-level trash helper still support
  // DataObject.deleted. eraseTx would permanently remove the collection.
  col.deleted = true;
  await col.saveTx();
}

async function defaultResolveIdentifier(
  rawIdentifier: string,
  options: {
    libraryID: number;
    saveAttachments: false;
    save: boolean;
  },
): Promise<ResolvedIdentifierResult> {
  const utils = Zotero.Utilities as any;
  const extracted =
    typeof utils?.extractIdentifiers === "function"
      ? utils.extractIdentifiers(rawIdentifier)
      : [];
  if (!Array.isArray(extracted) || extracted.length === 0) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `Unrecognized identifier: "${rawIdentifier}"`,
      "Supported formats include DOI, arXiv ID, ISBN, PMID, and ADS bibcode.",
    );
  }
  const identifierObj = extracted[0];
  const TranslateSearch = (Zotero.Translate as any)?.Search;
  if (typeof TranslateSearch !== "function") {
    throw new McpToolError(
      "UNAVAILABLE",
      "Zotero identifier translator is unavailable in this runtime.",
    );
  }

  const search = new TranslateSearch();
  search.setIdentifier(identifierObj);
  const translators = await search.getTranslators();
  if (!Array.isArray(translators) || translators.length === 0) {
    throw new McpToolError(
      "NOT_FOUND",
      `No Zotero translator matched identifier: "${rawIdentifier}"`,
    );
  }
  search.setTranslator(translators);

  if (!options.save) {
    const preview: Array<Record<string, unknown>> = [];
    search.setHandler("itemDone", (_obj: unknown, item: any) => {
      preview.push({
        itemType: String(item?.itemType || "journalArticle"),
        title: String(item?.title || ""),
        date: String(item?.date || ""),
        DOI: String(item?.DOI || ""),
        ISBN: String(item?.ISBN || ""),
        creators: Array.isArray(item?.creators) ? item.creators : [],
      });
    });
    await search.translate({ libraryID: false, saveAttachments: false });
    return { identifier: rawIdentifier, items: [], preview };
  }

  const saved: Zotero.Item[] = await search.translate({
    libraryID: options.libraryID,
    saveAttachments: false,
  });
  return {
    identifier: rawIdentifier,
    items: Array.isArray(saved) ? saved : [],
  };
}

function defaultDeps(): WriteToolDeps {
  return {
    fileExists: defaultFileExists,
    importFileAttachment: defaultImportFileAttachment,
    trashItems: defaultTrashItems,
    deleteCollection: defaultDeleteCollection,
    resolveIdentifier: defaultResolveIdentifier,
  };
}

function normalizeIdentifierValue(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/, "");
}

function extractArxivId(value: string): string {
  const m =
    /(?:arxiv(?:\.org\/(?:abs|pdf)\/|:)|10\.48550\/arxiv\.)(\d{4}\.\d{4,5}|[a-z-]+\/\d{7})(?:v\d+)?/i.exec(
      value,
    ) || /^(\d{4}\.\d{4,5})(?:v\d+)?$/i.exec(value.trim());
  return m ? m[1].toLowerCase() : "";
}

type DuplicateLookupHit = { key: string; title: string };

type LibraryDuplicateLookup = {
  find(raw: string): DuplicateLookupHit | undefined;
  registerRaw(raw: string, hit: DuplicateLookupHit): void;
  registerItem(item: Zotero.Item): void;
};

async function buildLibraryDuplicateLookup(
  libraryID: number,
): Promise<LibraryDuplicateLookup> {
  const byDoi = new Map<string, DuplicateLookupHit>();
  const byArxiv = new Map<string, DuplicateLookupHit>();
  const byIsbn = new Map<string, DuplicateLookupHit>();
  const byTitle = new Map<string, DuplicateLookupHit>();
  const byRaw = new Map<string, DuplicateLookupHit>();

  const registerItem = (item: Zotero.Item) => {
    if (!item || (item as any).deleted || !item.isRegularItem?.()) return;
    const hit: DuplicateLookupHit = {
      key: item.key,
      title: safeField(item, "title"),
    };
    const doi = normalizeIdentifierValue(safeField(item, "DOI"));
    if (doi) {
      byDoi.set(doi, hit);
      const doiArxiv = extractArxivId(doi);
      if (doiArxiv) byArxiv.set(doiArxiv, hit);
    }
    const extraArxiv = extractArxivId(safeField(item, "extra"));
    if (extraArxiv) byArxiv.set(extraArxiv, hit);
    const urlArxiv = extractArxivId(safeField(item, "url"));
    if (urlArxiv) byArxiv.set(urlArxiv, hit);
    const isbn = safeField(item, "ISBN").replace(/[-\s]/g, "").toLowerCase();
    if (isbn) byIsbn.set(isbn, hit);
    const title = hit.title.trim().toLowerCase();
    if (title) byTitle.set(title, hit);
  };

  const all = await Zotero.Items.getAll(libraryID, true, false);
  for (const item of all) registerItem(item);

  return {
    find(raw: string): DuplicateLookupHit | undefined {
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      const directRaw = byRaw.get(trimmed.toLowerCase());
      if (directRaw) return directRaw;
      if (/10\.\d{4,9}\/\S+/i.test(trimmed)) {
        const doiHit = byDoi.get(normalizeIdentifierValue(trimmed));
        if (doiHit) return doiHit;
      }
      const arxiv = extractArxivId(trimmed);
      if (arxiv) {
        const arxivHit = byArxiv.get(arxiv);
        if (arxivHit) return arxivHit;
      }
      const compactIsbn = trimmed.replace(/[-\s]/g, "").toLowerCase();
      if (/^(?:97[89])?\d{9}[\dx]$/.test(compactIsbn)) {
        const isbnHit = byIsbn.get(compactIsbn);
        if (isbnHit) return isbnHit;
      }
      return byTitle.get(trimmed.toLowerCase());
    },
    registerRaw(raw: string, hit: DuplicateLookupHit) {
      const norm = raw.trim().toLowerCase();
      if (norm) byRaw.set(norm, hit);
      if (/10\.\d{4,9}\/\S+/i.test(raw)) {
        byDoi.set(normalizeIdentifierValue(raw), hit);
      }
      const arxiv = extractArxivId(raw);
      if (arxiv) byArxiv.set(arxiv, hit);
    },
    registerItem,
  };
}

function assertNoCircularParent(
  libraryID: number,
  collectionKey: string,
  targetParentKey: string,
): void {
  if (collectionKey === targetParentKey) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `Collection "${collectionKey}" cannot be moved inside itself.`,
    );
  }
  let cursor: string | undefined = targetParentKey;
  const visited = new Set<string>();
  while (cursor) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    if (cursor === collectionKey) {
      throw new McpToolError(
        "INVALID_PARAMS",
        `Cannot move collection "${collectionKey}" under descendant "${targetParentKey}" (circular hierarchy).`,
      );
    }
    const col = Zotero.Collections.getByLibraryAndKey(libraryID, cursor);
    if (!col) break;
    if (col.parentKey) cursor = col.parentKey;
    else if (col.parentID) {
      const p = Zotero.Collections.get(col.parentID);
      cursor = p ? p.key : undefined;
    } else {
      cursor = undefined;
    }
  }
}

function resolveCollectionParentKey(col: Zotero.Collection): string | null {
  if (col.parentID) {
    const parent = Zotero.Collections.get(col.parentID);
    if (parent && parent.key) return parent.key;
  }
  if (col.parentKey) return col.parentKey;
  return null;
}

function collectCollectionItemIds(
  col: Zotero.Collection,
  visited = new Set<string>(),
): number[] {
  if (visited.has(col.key)) return [];
  visited.add(col.key);
  const ids = new Set<number>();
  const direct = (col.getChildItems?.(true) as number[]) || [];
  for (const id of direct) ids.add(id);
  const subs = (col.getChildCollections?.() as Zotero.Collection[]) || [];
  for (const sub of subs) {
    for (const id of collectCollectionItemIds(sub, visited)) ids.add(id);
  }
  return [...ids];
}

export function createWriteTools(
  overrides: Partial<WriteToolDeps> = {},
  audience: "mcp" | "agent" = "mcp",
): McpToolDef[] {
  const deps: WriteToolDeps = { ...defaultDeps(), ...overrides };
  // Concurrent Agent calls for the same paper must not both see a missing PDF
  // and trigger two attachment imports (and two automatic conversions).
  let localImportTail = Promise.resolve();

  // =========================================================================
  // Notes and metadata
  // =========================================================================

  const noteWrite: McpToolDef = {
    name: "note_write",
    description:
      "Create, replace, or append a Zotero note. Markdown input is safely converted to Zotero Note HTML with raw HTML escaped.",
    writeGroup: "notes",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update", "append"] },
        content: {
          type: "string",
          description: "Note content in Markdown (default) or plain text.",
        },
        format: {
          type: "string",
          enum: ["markdown", "plain"],
          description: 'Input format (default: "markdown").',
        },
        parentKey: {
          type: "string",
          description:
            'Optional parent regular item key when action is "create".',
        },
        noteKey: {
          type: "string",
          description: 'Target note key (required for "update" and "append").',
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional tags to add to the note.",
        },
        libraryID: { type: "integer", minimum: 1 },
      },
      required: ["action", "content"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      const action = reqString(args, "action");
      const content = reqString(args, "content");
      const format = optString(args, "format") || "markdown";
      if (format !== "markdown" && format !== "plain") {
        throw new McpToolError(
          "INVALID_PARAMS",
          'format must be "markdown" or "plain".',
        );
      }
      const tags = optStringArray(args, "tags") || [];
      const html =
        format === "plain"
          ? plainTextToNoteHtml(content)
          : markdownToNoteHtml(content);

      if (action === "create") {
        const parentKey = optString(args, "parentKey");
        if (parentKey) {
          const parent = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID,
            parentKey,
          );
          if (!parent || (parent as any).deleted) {
            throw new McpToolError(
              "NOT_FOUND",
              `Parent item not found: ${parentKey}`,
            );
          }
          if (!parent.isRegularItem?.()) {
            throw new McpToolError(
              "INVALID_PARAMS",
              `Cannot attach a note to a ${parent.itemType} item (${parentKey}); parent must be a regular item.`,
            );
          }
        }
        const note = new Zotero.Item("note");
        note.libraryID = libraryID;
        if (parentKey) note.parentKey = parentKey;
        note.setNote(html);
        for (const tag of tags) note.addTag(tag, 0);
        await note.saveTx();
        return jsonToolResult({
          action: "create",
          noteKey: note.key,
          libraryID,
          parentKey: parentKey || null,
          tags: itemTags(note),
          htmlLength: html.length,
        });
      }

      if (action === "update" || action === "append") {
        const noteKey = reqString(args, "noteKey");
        const existing = await Zotero.Items.getByLibraryAndKeyAsync(
          libraryID,
          noteKey,
        );
        if (!existing || (existing as any).deleted) {
          throw new McpToolError("NOT_FOUND", `Note not found: ${noteKey}`);
        }
        if (!existing.isNote?.()) {
          throw new McpToolError(
            "INVALID_PARAMS",
            `Item "${noteKey}" is a ${existing.itemType}, not a note.`,
          );
        }
        const nextHtml =
          action === "append"
            ? `${existing.getNote?.() || ""}\n${html}`.trim()
            : html;
        existing.setNote(nextHtml);
        for (const tag of tags) existing.addTag(tag, 0);
        await existing.saveTx();
        return jsonToolResult({
          action,
          noteKey: existing.key,
          libraryID,
          tags: itemTags(existing),
          htmlLength: nextHtml.length,
        });
      }

      throw new McpToolError(
        "INVALID_PARAMS",
        `Unknown note_write action: ${action}`,
      );
    },
  };

  const tagsUpdate: McpToolDef = {
    name: "tags_update",
    description:
      "Add, remove, or replace tags on one or more Zotero items and return per-item before/after tag diffs.",
    writeGroup: "notesAndTags",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "remove", "set"] },
        itemKeys: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description:
            'Tags to apply. May be empty only when action is "set" (clears all tags).',
        },
        libraryID: { type: "integer", minimum: 1 },
      },
      required: ["action", "itemKeys", "tags"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      const action = reqString(args, "action");
      if (action !== "add" && action !== "remove" && action !== "set") {
        throw new McpToolError(
          "INVALID_PARAMS",
          'action must be "add", "remove", or "set".',
        );
      }
      const itemKeys = reqStringArray(args, "itemKeys");
      const tags = optStringArray(args, "tags");
      if (!tags || (action !== "set" && tags.length === 0)) {
        throw new McpToolError(
          "INVALID_PARAMS",
          '"tags" must be a non-empty array (empty array is only allowed for action="set").',
        );
      }

      const updated: Array<{
        itemKey: string;
        beforeTags: string[];
        afterTags: string[];
      }> = [];
      const missingKeys: string[] = [];

      for (const key of itemKeys) {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
        if (!item || (item as any).deleted) {
          missingKeys.push(key);
          continue;
        }
        const beforeTags = itemTags(item);
        if (action === "add") {
          for (const tag of tags) item.addTag(tag, 0);
        } else if (action === "remove") {
          for (const tag of tags) item.removeTag(tag);
        } else {
          for (const existing of beforeTags) item.removeTag(existing);
          for (const tag of tags) item.addTag(tag, 0);
        }
        await item.saveTx();
        updated.push({
          itemKey: item.key,
          beforeTags,
          afterTags: itemTags(item),
        });
      }

      if (updated.length === 0) {
        throw new McpToolError(
          "NOT_FOUND",
          `No items found for keys: ${itemKeys.join(", ")}`,
        );
      }

      return jsonToolResult({
        action,
        libraryID,
        updated,
        ...(missingKeys.length ? { missingKeys } : {}),
      });
    },
  };

  const itemUpdate: McpToolDef = {
    name: "item_update",
    description:
      "Update bibliographic metadata fields and/or creators on an existing regular Zotero item.",
    writeGroup: "notesAndTags",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        itemKey: { type: "string", description: "Regular Zotero item key." },
        fields: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            'Map of Zotero field names to values (e.g. {"title":"...", "DOI":"...", "date":"2025"}).',
        },
        creators: {
          type: "array",
          items: {
            type: "object",
            properties: {
              creatorType: { type: "string" },
              firstName: { type: "string" },
              lastName: { type: "string" },
              name: { type: "string" },
            },
          },
          description: "Replacement creator list.",
        },
        libraryID: { type: "integer", minimum: 1 },
      },
      required: ["itemKey"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      const itemKey = reqString(args, "itemKey");
      const fields = optStringRecord(args, "fields");
      const creators = optCreators(args, "creators");
      if (
        (!fields || Object.keys(fields).length === 0) &&
        creators === undefined
      ) {
        throw new McpToolError(
          "INVALID_PARAMS",
          'Provide at least one of "fields" or "creators" to update.',
        );
      }

      const item = await Zotero.Items.getByLibraryAndKeyAsync(
        libraryID,
        itemKey,
      );
      if (!item || (item as any).deleted) {
        throw new McpToolError("NOT_FOUND", `Item not found: ${itemKey}`);
      }
      if (!item.isRegularItem?.()) {
        throw new McpToolError(
          "INVALID_PARAMS",
          `Item "${itemKey}" is a ${item.itemType}, not a regular item.`,
          "Use note_write for notes.",
        );
      }

      const updatedFields: Record<string, { before: string; after: string }> =
        {};
      if (fields) {
        for (const [fieldName, nextValue] of Object.entries(fields)) {
          const before = safeField(item, fieldName);
          try {
            item.setField(fieldName as any, nextValue);
          } catch (error) {
            throw new McpToolError(
              "INVALID_PARAMS",
              `Invalid field "${fieldName}" for itemType "${item.itemType}": ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          updatedFields[fieldName] = { before, after: nextValue };
        }
      }

      let beforeCreators: unknown[] | undefined;
      let afterCreators: unknown[] | undefined;
      if (creators !== undefined) {
        beforeCreators = formatCreatorObjects(item);
        item.setCreators(creators as any);
        afterCreators = creators;
      }

      await item.saveTx();
      return jsonToolResult({
        itemKey: item.key,
        libraryID,
        updatedFields,
        ...(creators !== undefined
          ? { creatorsUpdated: true, beforeCreators, afterCreators }
          : { creatorsUpdated: false }),
      });
    },
  };

  // =========================================================================
  // Group 2: collections (create, update, delete, items_update)
  // =========================================================================

  const collectionCreate: McpToolDef = {
    name: "collection_create",
    description:
      "Create a new Zotero collection at the top level or nested under a parent collection.",
    writeGroup: "collections",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Collection name." },
        parentKey: {
          type: "string",
          description: "Optional parent collection key.",
        },
        libraryID: { type: "integer", minimum: 1 },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      const name = reqString(args, "name");
      const parentKey = optString(args, "parentKey");

      let parentID: number | undefined;
      if (parentKey) {
        const parent = Zotero.Collections.getByLibraryAndKey(
          libraryID,
          parentKey,
        );
        if (!parent) {
          throw new McpToolError(
            "NOT_FOUND",
            `Parent collection not found: ${parentKey}`,
          );
        }
        parentID = parent.id;
      }

      const col = new Zotero.Collection({
        name,
        libraryID,
        ...(parentID !== undefined ? { parentID } : {}),
      });
      await col.saveTx();

      return jsonToolResult({
        key: col.key,
        libraryID: col.libraryID,
        name: col.name,
        parentKey: parentKey || null,
      });
    },
  };

  const collectionUpdate: McpToolDef = {
    name: "collection_update",
    description:
      "Rename an existing collection and/or move it under another parent collection (pass parentKey=null to move to top level).",
    writeGroup: "collections",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        collectionKey: { type: "string" },
        name: { type: "string", description: "Optional new collection name." },
        parentKey: {
          type: ["string", "null"],
          description:
            "New parent collection key, or null / empty string to move to top level.",
        },
        libraryID: { type: "integer", minimum: 1 },
      },
      required: ["collectionKey"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      const collectionKey = reqString(args, "collectionKey");
      const hasName = args["name"] !== undefined;
      const hasParent = Object.prototype.hasOwnProperty.call(args, "parentKey");
      if (!hasName && !hasParent) {
        throw new McpToolError(
          "INVALID_PARAMS",
          'Provide at least "name" or "parentKey" to update.',
        );
      }

      const col = Zotero.Collections.getByLibraryAndKey(
        libraryID,
        collectionKey,
      );
      if (!col) {
        throw new McpToolError(
          "NOT_FOUND",
          `Collection not found: ${collectionKey}`,
        );
      }

      const before = {
        name: col.name,
        parentKey: resolveCollectionParentKey(col),
      };

      // Validate both requested fields before changing Zotero's cached object.
      const nextName = hasName ? reqString(args, "name") : undefined;
      if (hasParent) {
        const rawParent = args["parentKey"];
        if (rawParent === null || rawParent === "") {
          (col as any).parentID = false;
        } else if (typeof rawParent === "string") {
          const targetKey = rawParent.trim();
          if (!targetKey) {
            (col as any).parentID = false;
          } else {
            const targetParent = Zotero.Collections.getByLibraryAndKey(
              libraryID,
              targetKey,
            );
            if (!targetParent) {
              throw new McpToolError(
                "NOT_FOUND",
                `Target parent collection not found: ${targetKey}`,
              );
            }
            assertNoCircularParent(libraryID, collectionKey, targetKey);
            col.parentID = targetParent.id;
          }
        } else {
          throw new McpToolError(
            "INVALID_PARAMS",
            '"parentKey" must be a string or null.',
          );
        }
      }

      if (nextName !== undefined) col.name = nextName;
      await col.saveTx();
      return jsonToolResult({
        key: col.key,
        libraryID,
        before,
        after: {
          name: col.name,
          parentKey: resolveCollectionParentKey(col),
        },
      });
    },
  };

  const collectionDelete: McpToolDef = {
    name: "collection_delete",
    description:
      "Delete a collection. By default items inside are kept in the library; set trashItems=true to also move items in the collection to Zotero Trash (recoverable, never permanent).",
    writeGroup: "collections",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        collectionKey: { type: "string" },
        trashItems: {
          type: "boolean",
          description:
            "Also move items inside this collection (and subcollections) to Trash (default: false).",
        },
        libraryID: { type: "integer", minimum: 1 },
      },
      required: ["collectionKey"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      if (args["permanent"] === true) {
        throw new McpToolError(
          "PERMISSION_DENIED",
          "Permanent deletion is never permitted by Glossa MCP.",
        );
      }
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      const collectionKey = reqString(args, "collectionKey");
      const trashItemsFlag = optBool(args, "trashItems", false);
      if (trashItemsFlag && !ctx.permissions.itemsAndTrash) {
        throw new McpToolError(
          "PERMISSION_DENIED",
          "Trashing collection items also requires the itemsAndTrash permission.",
        );
      }

      const col = Zotero.Collections.getByLibraryAndKey(
        libraryID,
        collectionKey,
      );
      if (!col) {
        throw new McpToolError(
          "NOT_FOUND",
          `Collection not found: ${collectionKey}`,
        );
      }

      const name = col.name;
      const trashedKeys: string[] = [];
      if (trashItemsFlag) {
        const ids = collectCollectionItemIds(col);
        const loaded = ids.length ? Zotero.Items.get(ids) : [];
        const targets = (Array.isArray(loaded) ? loaded : []).filter(
          (it) => it && !(it as any).deleted,
        );
        if (targets.length > 0) {
          await deps.trashItems(targets);
          for (const it of targets) trashedKeys.push(it.key);
        }
      }

      await deps.deleteCollection(col);
      return jsonToolResult({
        collectionKey,
        name,
        libraryID,
        trashItems: trashItemsFlag,
        trashedItemCount: trashedKeys.length,
        ...(trashedKeys.length ? { trashedKeys } : {}),
      });
    },
  };

  const collectionItemsUpdate: McpToolDef = {
    name: "collection_items_update",
    description:
      "Add or remove one or more items from a collection (removing from a collection never deletes items from the library).",
    writeGroup: "collections",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "remove"] },
        collectionKey: { type: "string" },
        itemKeys: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
        },
        libraryID: { type: "integer", minimum: 1 },
      },
      required: ["action", "collectionKey", "itemKeys"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      const action = reqString(args, "action");
      if (action !== "add" && action !== "remove") {
        throw new McpToolError(
          "INVALID_PARAMS",
          'action must be "add" or "remove".',
        );
      }
      const collectionKey = reqString(args, "collectionKey");
      const itemKeys = reqStringArray(args, "itemKeys");

      const col = Zotero.Collections.getByLibraryAndKey(
        libraryID,
        collectionKey,
      );
      if (!col) {
        throw new McpToolError(
          "NOT_FOUND",
          `Collection not found: ${collectionKey}`,
        );
      }

      const validItems: Zotero.Item[] = [];
      const missingKeys: string[] = [];
      const skippedKeys: Array<{ key: string; reason: string }> = [];

      for (const key of itemKeys) {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
        if (!item || (item as any).deleted) {
          missingKeys.push(key);
          continue;
        }
        if (item.isAnnotation?.()) {
          skippedKeys.push({
            key,
            reason: "Annotations cannot belong directly to a collection.",
          });
          continue;
        }
        if ((item.isAttachment?.() || item.isNote?.()) && item.parentKey) {
          skippedKeys.push({
            key,
            reason: "Child attachments/notes follow their parent item.",
          });
          continue;
        }
        validItems.push(item);
      }

      if (validItems.length === 0) {
        throw new McpToolError(
          "NOT_FOUND",
          `No eligible items found for keys: ${itemKeys.join(", ")}`,
        );
      }

      const ids = validItems.map((it) => it.id);
      await runInTransaction(async () => {
        if (action === "add") await col.addItems(ids);
        else await col.removeItems(ids);
      });

      return jsonToolResult({
        action,
        collectionKey: col.key,
        libraryID,
        appliedKeys: validItems.map((it) => it.key),
        ...(missingKeys.length ? { missingKeys } : {}),
        ...(skippedKeys.length ? { skippedKeys } : {}),
      });
    },
  };

  // =========================================================================
  // Items, identifier imports and trash
  // =========================================================================

  const itemCreate: McpToolDef = {
    name: "item_create",
    description:
      'Create a new Zotero item ("create"), attach existing standalone attachments under a parent ("reparent"), or import a local file as an attachment ("import_file").',
    writeGroup: "itemsAndTrash",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "reparent", "import_file"],
        },
        libraryID: { type: "integer", minimum: 1 },
        itemType: {
          type: "string",
          description:
            'Zotero itemType for action="create" (e.g. "journalArticle", "conferencePaper", "book", "preprint").',
        },
        fields: {
          type: "object",
          additionalProperties: { type: "string" },
        },
        creators: {
          type: "array",
          items: {
            type: "object",
            properties: {
              creatorType: { type: "string" },
              firstName: { type: "string" },
              lastName: { type: "string" },
              name: { type: "string" },
            },
          },
        },
        tags: { type: "array", items: { type: "string" } },
        collectionKeys: { type: "array", items: { type: "string" } },
        attachmentKeys: {
          type: "array",
          items: { type: "string" },
          description:
            'Attachments to reparent under the created item or "parentKey".',
        },
        parentKey: {
          type: "string",
          description:
            'Target regular parent item key for "reparent" or optional parent for "import_file".',
        },
        filePath: {
          type: "string",
          description: 'Absolute local file path for action="import_file".',
        },
        title: {
          type: "string",
          description: 'Optional attachment title for action="import_file".',
        },
        linkMode: {
          type: "string",
          enum: ["imported_file", "linked_file"],
          description:
            'Storage mode for action="import_file" (default: "imported_file"; "linked_file" is personal library only).',
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async handler(args) {
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      const action = reqString(args, "action");

      if (action === "create") {
        const itemType = reqString(args, "itemType");
        if (
          itemType === "note" ||
          itemType === "attachment" ||
          itemType === "annotation"
        ) {
          throw new McpToolError(
            "INVALID_PARAMS",
            `itemType "${itemType}" cannot be created via action="create".`,
            'Use note_write for notes or item_create(action="import_file") for attachments.',
          );
        }
        const fields = optStringRecord(args, "fields") || {};
        const creators = optCreators(args, "creators");
        const tags = optStringArray(args, "tags") || [];
        const collectionKeys = optStringArray(args, "collectionKeys") || [];
        const attachmentKeys = optStringArray(args, "attachmentKeys") || [];

        const collections: Zotero.Collection[] = [];
        for (const colKey of collectionKeys) {
          const col = Zotero.Collections.getByLibraryAndKey(libraryID, colKey);
          if (!col) {
            throw new McpToolError(
              "NOT_FOUND",
              `Collection not found: ${colKey}`,
            );
          }
          collections.push(col);
        }

        const item = new Zotero.Item(itemType as any);
        item.libraryID = libraryID;
        for (const [k, v] of Object.entries(fields)) {
          try {
            item.setField(k as any, v);
          } catch (error) {
            throw new McpToolError(
              "INVALID_PARAMS",
              `Invalid field "${k}" for itemType "${itemType}": ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        if (creators) item.setCreators(creators as any);
        for (const tag of tags) item.addTag(tag, 0);
        await item.saveTx();

        if (collections.length > 0) {
          await runInTransaction(async () => {
            for (const col of collections) {
              await col.addItems([item.id]);
            }
          });
        }

        const reparented: string[] = [];
        for (const attKey of attachmentKeys) {
          const att = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID,
            attKey,
          );
          if (!att || (att as any).deleted || !att.isAttachment?.()) continue;
          att.parentKey = item.key;
          await att.saveTx();
          reparented.push(att.key);
        }

        return jsonToolResult({
          action: "create",
          itemKey: item.key,
          libraryID,
          itemType,
          title: safeField(item, "title"),
          collections: collections.map((c) => c.key),
          reparentedAttachments: reparented,
        });
      }

      if (action === "reparent") {
        const parentKey = reqString(args, "parentKey");
        const attachmentKeys = reqStringArray(args, "attachmentKeys");
        const parent = await Zotero.Items.getByLibraryAndKeyAsync(
          libraryID,
          parentKey,
        );
        if (!parent || (parent as any).deleted) {
          throw new McpToolError(
            "NOT_FOUND",
            `Parent item not found: ${parentKey}`,
          );
        }
        if (!parent.isRegularItem?.()) {
          throw new McpToolError(
            "INVALID_PARAMS",
            `Parent "${parentKey}" is a ${parent.itemType}, not a regular item.`,
          );
        }

        const reparented: string[] = [];
        const skipped: Array<{ key: string; reason: string }> = [];
        for (const attKey of attachmentKeys) {
          const att = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID,
            attKey,
          );
          if (!att || (att as any).deleted) {
            skipped.push({ key: attKey, reason: "Not found" });
            continue;
          }
          if (!att.isAttachment?.()) {
            skipped.push({
              key: attKey,
              reason: `Item is ${att.itemType}, not an attachment`,
            });
            continue;
          }
          att.parentKey = parent.key;
          await att.saveTx();
          reparented.push(att.key);
        }

        if (reparented.length === 0) {
          throw new McpToolError(
            "NOT_FOUND",
            "No valid attachment items were reparented.",
          );
        }

        return jsonToolResult({
          action: "reparent",
          libraryID,
          parentKey: parent.key,
          reparentedAttachments: reparented,
          ...(skipped.length ? { skipped } : {}),
        });
      }

      if (action === "import_file") {
        const filePath = reqString(args, "filePath");
        const parentKey = optString(args, "parentKey");
        const title = optString(args, "title");
        const linkMode = (optString(args, "linkMode") || "imported_file") as
          "imported_file" | "linked_file";
        if (linkMode !== "imported_file" && linkMode !== "linked_file") {
          throw new McpToolError(
            "INVALID_PARAMS",
            'linkMode must be "imported_file" or "linked_file".',
          );
        }
        if (
          linkMode === "linked_file" &&
          libraryID !== Zotero.Libraries.userLibraryID
        ) {
          throw new McpToolError(
            "INVALID_PARAMS",
            'linkMode="linked_file" is only supported in the personal user library.',
          );
        }
        if (!(await deps.fileExists(filePath))) {
          throw new McpToolError(
            "NOT_FOUND",
            `Local file does not exist: ${filePath}`,
          );
        }

        let parentItemID: number | undefined;
        if (parentKey) {
          const parent = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID,
            parentKey,
          );
          if (!parent || (parent as any).deleted) {
            throw new McpToolError(
              "NOT_FOUND",
              `Parent item not found: ${parentKey}`,
            );
          }
          if (!parent.isRegularItem?.()) {
            throw new McpToolError(
              "INVALID_PARAMS",
              `Parent "${parentKey}" must be a regular item.`,
            );
          }
          parentItemID = parent.id;
        }

        const collectionKeys = optStringArray(args, "collectionKeys") || [];
        const collectionIDs: number[] = [];
        for (const colKey of collectionKeys) {
          const col = Zotero.Collections.getByLibraryAndKey(libraryID, colKey);
          if (!col) {
            throw new McpToolError(
              "NOT_FOUND",
              `Collection not found: ${colKey}`,
            );
          }
          collectionIDs.push(col.id);
        }

        const attachment = await deps.importFileAttachment({
          filePath,
          libraryID,
          parentItemID,
          title,
          collections: collectionIDs,
          linkMode,
        });

        return jsonToolResult({
          action: "import_file",
          attachmentKey: attachment.key,
          libraryID,
          parentKey: parentKey || null,
          linkMode,
          title: safeField(attachment, "title"),
        });
      }

      throw new McpToolError(
        "INVALID_PARAMS",
        `Unknown item_create action: ${action}`,
      );
    },
  };

  const itemImportIdentifier: McpToolDef = {
    name: "item_import_identifier",
    description:
      audience === "agent"
        ? "Import metadata by identifier. Never downloads attachments."
        : "Import metadata by identifier or supplied fields. Attach one agent-downloaded PDF to metadata, one identifier or an existing parentKey. No PDF downloads.",
    writeGroup: "imports",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        identifiers: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
          description:
            "List of DOIs, arXiv IDs, ISBNs, PMIDs, or ADS bibcodes.",
        },
        libraryID: { type: "integer", minimum: 1 },
        collectionKey: {
          type: "string",
          description: "Optional collection key to file imported items into.",
        },
        ...(audience === "mcp"
          ? {
              pdfPath: {
                type: "string",
                description: "Absolute path to a local PDF.",
              },
              parentKey: { type: "string" },
              metadata: {
                type: "object",
                description:
                  "Zotero fields including title, optional itemType and creators.",
              },
            }
          : {}),
        duplicates: {
          type: "string",
          enum: ["skip", "allow"],
          description: 'How to handle existing duplicates (default: "skip").',
        },
        dryRun: {
          type: "boolean",
          description:
            "Resolve metadata and check duplicates without writing to Zotero (default: false).",
        },
      },
      ...(audience === "agent" ? { required: ["identifiers"] } : {}),
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      if (optBool(args, "saveAttachments", false)) {
        throw new McpToolError(
          "INVALID_PARAMS",
          "Download PDFs externally; Zotero only resolves metadata.",
        );
      }
      const collectionKey = optString(args, "collectionKey");
      const duplicates = optString(args, "duplicates") || "skip";
      if (duplicates !== "skip" && duplicates !== "allow") {
        throw new McpToolError(
          "INVALID_PARAMS",
          'duplicates must be "skip" or "allow".',
        );
      }
      const dryRun = optBool(args, "dryRun", false);

      let targetCol: Zotero.Collection | undefined;
      if (collectionKey) {
        const found = Zotero.Collections.getByLibraryAndKey(
          libraryID,
          collectionKey,
        );
        if (!found || found.deleted) {
          throw new McpToolError(
            "NOT_FOUND",
            `Collection not found: ${collectionKey}`,
          );
        }
        targetCol = found;
      }

      if (
        args.pdfPath != null ||
        args.parentKey != null ||
        args.metadata != null
      ) {
        if (
          audience !== "mcp" ||
          (args.pdfPath != null && !ctx?.permissions.localPdf)
        ) {
          throw new McpToolError(
            "PERMISSION_DENIED",
            "Local PDF import requires separate permission in Glossa → MCP.",
          );
        }
        if (duplicates !== "skip") {
          throw new McpToolError(
            "INVALID_PARAMS",
            "Local imports always check for duplicates.",
          );
        }
        const pending = localImportTail.then(() =>
          importLocalPaper(
            args,
            deps,
            libraryID,
            targetCol,
            dryRun,
            buildLibraryDuplicateLookup,
          ),
        );
        localImportTail = pending.then(
          () => undefined,
          () => undefined,
        );
        const result = await pending;
        return jsonToolResult({ libraryID, dryRun, results: [result] });
      }
      const identifiers = reqStringArray(args, "identifiers");
      if (identifiers.length > 20) {
        throw new McpToolError(
          "INVALID_PARAMS",
          "At most 20 identifiers may be imported per call.",
        );
      }
      const duplicateLookup =
        duplicates === "skip"
          ? await buildLibraryDuplicateLookup(libraryID)
          : undefined;

      const results: Array<Record<string, unknown>> = [];
      for (const rawId of identifiers) {
        try {
          if (duplicateLookup) {
            const existing = duplicateLookup.find(rawId);
            if (existing) {
              results.push({
                identifier: rawId,
                status: "duplicate",
                existingItemKey: existing.key,
                existingTitle: existing.title,
              });
              continue;
            }
          }

          if (dryRun) {
            const resolved = await deps.resolveIdentifier(rawId, {
              libraryID,
              saveAttachments: false,
              save: false,
            });
            results.push({
              identifier: rawId,
              status: "preview",
              items: resolved.preview || [],
            });
            continue;
          }

          const resolved = await deps.resolveIdentifier(rawId, {
            libraryID,
            saveAttachments: false,
            save: true,
          });
          if (duplicateLookup && resolved.items.length > 0) {
            for (const it of resolved.items) {
              duplicateLookup.registerItem(it);
            }
            duplicateLookup.registerRaw(rawId, {
              key: resolved.items[0].key,
              title: safeField(resolved.items[0], "title"),
            });
          }
          if (targetCol && resolved.items.length > 0) {
            const ids = resolved.items.map((it) => it.id);
            await runInTransaction(async () => {
              await targetCol!.addItems(ids);
            });
          }
          results.push({
            identifier: rawId,
            status: "imported",
            items: resolved.items.map((it) => ({
              itemKey: it.key,
              itemType: it.itemType,
              title: safeField(it, "title"),
              DOI: safeField(it, "DOI"),
            })),
          });
        } catch (error) {
          results.push({
            identifier: rawId,
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return jsonToolResult({
        libraryID,
        dryRun,
        ...(collectionKey ? { collectionKey } : {}),
        results,
      });
    },
  };

  const itemTrash: McpToolDef = {
    name: "item_trash",
    description:
      "Move one or more items to Zotero Trash (recoverable until the user empties Trash; permanent deletion is strictly disallowed).",
    writeGroup: "itemsAndTrash",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        itemKeys: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
        },
        libraryID: { type: "integer", minimum: 1 },
      },
      required: ["itemKeys"],
      additionalProperties: false,
    },
    async handler(args) {
      if (args["permanent"] === true) {
        throw new McpToolError(
          "PERMISSION_DENIED",
          "Permanent deletion is strictly forbidden; items may only be moved to Trash.",
        );
      }
      const libraryID = resolveLibraryID(args);
      assertLibraryWritable(libraryID);
      const itemKeys = reqStringArray(args, "itemKeys");

      const toTrash: Zotero.Item[] = [];
      const alreadyTrashedKeys: string[] = [];
      const missingKeys: string[] = [];

      for (const key of itemKeys) {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
        if (!item) {
          missingKeys.push(key);
          continue;
        }
        if ((item as any).deleted) {
          alreadyTrashedKeys.push(key);
          continue;
        }
        toTrash.push(item);
      }

      if (toTrash.length > 0) {
        await deps.trashItems(toTrash);
      }

      if (toTrash.length === 0 && alreadyTrashedKeys.length === 0) {
        throw new McpToolError(
          "NOT_FOUND",
          `No items found for keys: ${itemKeys.join(", ")}`,
        );
      }

      return jsonToolResult({
        libraryID,
        trashedKeys: toTrash.map((it) => it.key),
        ...(alreadyTrashedKeys.length ? { alreadyTrashedKeys } : {}),
        ...(missingKeys.length ? { missingKeys } : {}),
      });
    },
  };

  return [
    noteWrite,
    tagsUpdate,
    itemUpdate,
    collectionCreate,
    collectionUpdate,
    collectionDelete,
    collectionItemsUpdate,
    itemCreate,
    itemImportIdentifier,
    itemTrash,
  ];
}
