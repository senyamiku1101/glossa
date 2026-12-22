/** External agents supply files. Never follow a URL or accept a linked file. */
import { McpToolError } from "../../utils/mcpProtocol";
import { io } from "../../utils/paths";
import {
  optCreators,
  optString,
  optStringArray,
  optStringRecord,
  reqString,
  runInTransaction,
  safeField,
} from "./helpers";
import type { WriteToolDeps } from "./toolsWrite";

type Args = Record<string, unknown>;
type Lookup = (
  libraryID: number,
) => Promise<{ find(id: string): { key: string } | undefined }>;

async function verifyPdf(path: string, libraryID: number, deps: WriteToolDeps) {
  const library = Zotero.Libraries.get(libraryID);
  if (!library || library.filesEditable === false) {
    throw new McpToolError(
      "READ_ONLY_LIBRARY",
      "Attachments cannot be added to this library.",
    );
  }
  // Accept local drive paths and POSIX paths, not UNC paths, device paths,
  // drive-relative paths, NTFS streams, remote URLs or file:// URIs.
  if (!/^(?:[a-z]:[\\/]|\/(?![\\/]))[^:\0]+\.pdf$/i.test(path)) {
    throw new McpToolError(
      "INVALID_PARAMS",
      "pdfPath must be an absolute local .pdf path.",
    );
  }
  if (!(await deps.fileExists(path))) {
    throw new McpToolError(
      "NOT_FOUND",
      "PDF is not accessible on the Zotero host.",
    );
  }
  const info = await io().stat(path);
  if (info.type !== "regular")
    throw new McpToolError("INVALID_PARAMS", "Expected a regular PDF file.");
  const header = await io().read(path, { maxBytes: 8 });
  if (!/^%PDF-\d\.\d/.test(String.fromCharCode(...header))) {
    throw new McpToolError(
      "INVALID_PARAMS",
      "Missing PDF signature. Check the downloaded file.",
    );
  }
}

// Allow bibliographic fields only. In particular, metadata cannot supply an
// item key, library ID, collection membership, attachment URL list or path.
const FIELDS = new Set([
  "title",
  "DOI",
  "date",
  "publicationTitle",
  "abstractNote",
  "url",
  "volume",
  "issue",
  "pages",
  "ISSN",
  "ISBN",
  "publisher",
  "place",
  "language",
  "shortTitle",
  "journalAbbreviation",
  "extra",
  "proceedingsTitle",
  "conferenceName",
  "bookTitle",
  "archiveID",
  "repository",
  "university",
  "thesisType",
]);

function paperFromMetadata(raw: unknown, libraryID: number) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new McpToolError(
      "INVALID_PARAMS",
      "metadata must be a bibliographic object.",
    );
  }
  const meta = raw as Args;
  const title = reqString(meta, "title");
  const itemType = optString(meta, "itemType") ?? "journalArticle";
  const aliases: Record<string, string> = {
    doi: "DOI",
    year: "date",
    venue: "publicationTitle",
    abstract: "abstractNote",
  };
  const fields: Args = { title };
  for (const [name, value] of Object.entries(meta)) {
    if (["itemType", "creators", "authors", "title"].includes(name)) continue;
    const key = aliases[name] ?? name;
    if (!FIELDS.has(key))
      throw new McpToolError(
        "INVALID_PARAMS",
        `Unsupported metadata field: ${name}`,
      );
    fields[key] = value;
  }
  const data = optStringRecord({ fields }, "fields")!;
  const creators =
    optCreators(meta) ??
    optStringArray(meta, "authors")?.map((name) => ({
      creatorType: "author",
      name,
    }));
  try {
    const item = new Zotero.Item(itemType as any);
    if (!item.isRegularItem())
      throw new Error("Expected a regular bibliographic item.");
    item.libraryID = libraryID;
    for (const [name, value] of Object.entries(data))
      item.setField(name as any, value);
    if (creators?.length) item.setCreators(creators as any);
    return { item, title, identifier: data.DOI?.trim() || data.ISBN?.trim() };
  } catch (error) {
    throw new McpToolError(
      "INVALID_PARAMS",
      `Invalid Zotero metadata: ${String(error)}`,
    );
  }
}

async function getParent(libraryID: number, key: string) {
  const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
  if (!item || item.deleted || !item.isRegularItem()) {
    throw new McpToolError(
      "NOT_FOUND",
      `Regular parent item not found: ${key}`,
    );
  }
  return item;
}

/** One paper per file. Batch identifier-only imports use the metadata resolver
 * directly. A duplicate may receive a missing PDF but is never edited or moved. */
export async function importLocalPaper(
  args: Args,
  deps: WriteToolDeps,
  libraryID: number,
  collection: Zotero.Collection | undefined,
  dryRun: boolean,
  lookup: Lookup,
) {
  const pdfPath = args.pdfPath != null ? reqString(args, "pdfPath") : undefined;
  const parentKey =
    args.parentKey != null ? reqString(args, "parentKey") : undefined;
  const ids = optStringArray(args, "identifiers") ?? [];
  const supplied = args.metadata != null;
  if (
    ids.length + Number(supplied) + Number(Boolean(parentKey)) !== 1 ||
    (parentKey && (!pdfPath || collection))
  ) {
    throw new McpToolError(
      "INVALID_PARAMS",
      "Supply metadata, one identifier, or parentKey. parentKey requires pdfPath and cannot change collections.",
    );
  }
  if (pdfPath) await verifyPdf(pdfPath, libraryID, deps);
  const draft = supplied
    ? paperFromMetadata(args.metadata, libraryID)
    : undefined;
  const identifier = draft?.identifier ?? ids[0];
  const match = parentKey
    ? undefined
    : (await lookup(libraryID)).find(identifier || draft!.title);
  const key = parentKey ?? match?.key;
  let parent = key ? await getParent(libraryID, key) : undefined;
  if (parent) {
    const attachments = parent.getAttachments() ?? [];
    const existing = attachments.length
      ? Zotero.Items.get(attachments).find(
          (att) => !att.deleted && att.isPDFAttachment(),
        )
      : undefined;
    // Never silently associate a local file based on a title alone.
    if (!pdfPath || existing || (!parentKey && !identifier)) {
      return {
        status: "duplicate",
        existingItemKey: parent.key,
        pdfKey: existing?.key,
        ...(pdfPath && !existing
          ? { hint: "Check the title match and retry with parentKey." }
          : {}),
      };
    }
  }
  const existingParent = Boolean(parent);
  if (dryRun && (parent || draft)) {
    return {
      status: "preview",
      parentKey: parent?.key,
      title: draft?.title ?? safeField(parent!, "title"),
      attachPdf: Boolean(pdfPath),
    };
  }
  if (!parent && draft) {
    parent = draft.item;
    if (collection) parent.setCollections([collection.id]);
    await parent.saveTx();
  } else if (!parent) {
    const result = await deps.resolveIdentifier(identifier, {
      libraryID,
      save: !dryRun,
      saveAttachments: false,
    });
    if (dryRun)
      return { status: "preview", items: result.preview, attachPdf: true };
    if (result.items.length !== 1 || !result.items[0].isRegularItem()) {
      throw new McpToolError(
        "UNAVAILABLE",
        "Identifier did not resolve to one paper. Check the library before retrying with parentKey.",
      );
    }
    parent = result.items[0];
  }
  const itemKey = parent.key;
  const itemID = parent.id;
  try {
    if (!existingParent && !draft && collection)
      await runInTransaction(() => collection.addItems([itemID]));
    const pdf = pdfPath
      ? await deps.importFileAttachment({
          filePath: pdfPath,
          parentItemID: itemID,
          libraryID,
          linkMode: "imported_file",
          contentType: "application/pdf",
        })
      : undefined;
    // The Zotero add notification is the sole owner of automatic conversion.
    return {
      status: existingParent ? "attached" : "imported",
      itemKey,
      pdfKey: pdf?.key,
    };
  } catch (error) {
    // Attachment import is not part of the parent's save transaction. Return
    // its key so a retry can finish the import without creating another item.
    return { status: "partial", itemKey, error: String(error) };
  }
}
