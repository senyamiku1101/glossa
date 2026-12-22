/** Small external MCP surface. The internal Agent and full mode use the original
 * definitions directly; never mutate their schemas, defaults or handlers. */
import { McpToolError, type McpToolDef } from "../../utils/mcpProtocol";
import {
  extractArxivId,
  normalizeDoi,
  normalizeIsbn,
} from "../../utils/referenceMatch";
import { optBool, optString, reqString } from "./helpers";

type Fields = Record<string, Record<string, unknown>>;

function reference(entry: unknown) {
  // Keep order and duplicates: the result index points into the input batch.
  if (entry && typeof entry === "object" && !Array.isArray(entry)) return entry;
  if (typeof entry !== "string" || !entry.trim()) {
    throw new McpToolError(
      "INVALID_PARAMS",
      "Expected a non-empty reference or reference object.",
    );
  }
  const text = entry.trim();
  const doi = normalizeDoi(text);
  if (doi) return { doi };
  const arxivId = extractArxivId(text);
  if (arxivId) return { arxivId };
  const isbn = /^(?:isbn[: ]*)?[\d\sX-]+$/i.test(text) && normalizeIsbn(text);
  return isbn ? { isbn } : { title: text };
}

export function createResearchTools(full: readonly McpToolDef[]): McpToolDef[] {
  const byName = new Map(full.map((t) => [t.name, t]));
  function get(name: string) {
    const tool = byName.get(name);
    if (!tool) throw new Error(`Missing MCP tool: ${name}`);
    return tool;
  }

  // Reuse the source constraints and permission gates, but publish only the
  // selected fields. JSON-RPC callers need not have validated a schema first.
  function expose(
    source: string,
    description: string,
    keys: string[],
    options: {
      name?: string;
      required?: string[];
      fields?: Fields;
      defaults?: Record<string, unknown>;
      handler?: McpToolDef["handler"];
    } = {},
  ): McpToolDef {
    const tool = get(source);
    const original = tool.inputSchema.properties as Fields;
    const properties: Fields = {};
    for (const key of ["libraryID", ...keys]) {
      if (!original[key])
        throw new Error(`Missing MCP field: ${source}.${key}`);
      properties[key] = { ...original[key] };
      delete properties[key].description;
    }
    Object.assign(properties, options.fields);
    const required =
      options.required ?? (tool.inputSchema.required as string[] | undefined);
    const run = options.handler ?? tool.handler;
    return {
      ...tool,
      name: options.name ?? source,
      description,
      // Destructive/idempotent hints apply only to writes. A concept query
      // may call the configured embedding provider even with a local index.
      annotations: tool.annotations.readOnlyHint
        ? {
            readOnlyHint: true,
            openWorldHint:
              source === "semantic_search" || tool.annotations.openWorldHint,
          }
        : tool.annotations,
      inputSchema: {
        type: "object",
        properties,
        ...(required?.length ? { required } : {}),
        additionalProperties: false,
      },
      async handler(args, ctx) {
        for (const key of Object.keys(args)) {
          if (!Object.prototype.hasOwnProperty.call(properties, key)) {
            throw new McpToolError(
              "INVALID_PARAMS",
              `Unknown research parameter: ${key}`,
            );
          }
        }
        const input = { ...args };
        for (const [key, value] of Object.entries(options.defaults ?? {})) {
          input[key] ??= value;
        }
        return run(input, ctx);
      },
    };
  }

  const similar = get("semantic_similar");
  const cite = get("citation_format");
  return [
    expose(
      "items_search",
      "Local metadata (query) or text (fulltext). Years: YYYY or YYYY-YYYY.",
      [
        "query",
        "fulltext",
        "author",
        "yearRange",
        "tags",
        "collectionKey",
        "limit",
        "offset",
      ],
      { defaults: { limit: 8, detail: "compact" } },
    ),
    expose(
      "item_get",
      "Metadata, abstract and PDF keys. Full adds attachments and note previews.",
      ["itemKey", "detail"],
      { defaults: { detail: "standard" } },
    ),
    expose(
      "body_get",
      "Read paper or PDF by page (1-based). Resume with offset=nextOffset.",
      ["itemKey", "pageStart", "pageEnd", "tail", "maxChars"],
      {
        required: ["itemKey"],
        fields: {
          outlineOnly: { type: "boolean" },
          offset: { type: "integer", minimum: 0 },
        },
        defaults: { maxChars: 10_000 },
        handler(args, ctx) {
          const outline = optBool(args, "outlineOnly", false);
          return get("body_get").handler(
            { ...args, includeOutline: outline, includeMarkdown: !outline },
            ctx,
          );
        },
      },
    ),
    expose(
      "body_search",
      "Locate query or queries in one paper with pages and snippets.",
      [
        "itemKey",
        "query",
        "queries",
        "mode",
        "regex",
        "pageStart",
        "pageEnd",
        "maxMatches",
      ],
      { required: ["itemKey"], defaults: { maxMatches: 8, contextChars: 200 } },
    ),
    expose(
      "body_blocks",
      "Inspect figures, tables and equations in prepared papers.",
      [
        "itemKey",
        "types",
        "query",
        "pageStart",
        "pageEnd",
        "blockIndices",
        "includeImages",
        "limit",
        "offset",
      ],
      { required: ["itemKey"], defaults: { limit: 10, maxImages: 2 } },
    ),
    expose(
      "references_match",
      "Match DOI, arXiv, ISBN or title to local keys and PDF/Markdown availability.",
      ["allLibraries"],
      {
        name: "library_match",
        fields: {
          references: {
            type: "array",
            minItems: 1,
            maxItems: 120,
            items: {
              anyOf: [
                { type: "string" },
                {
                  type: "object",
                  description:
                    "doi, arxivId, isbn, title, authors, year, raw or refId",
                },
              ],
            },
          },
        },
        handler(args, ctx) {
          const refs = args.references;
          if (!Array.isArray(refs) || !refs.length || refs.length > 120) {
            throw new McpToolError(
              "INVALID_PARAMS",
              "Supply 1–120 references.",
            );
          }
          return get("references_match").handler(
            { ...args, references: refs.map(reference) },
            ctx,
          );
        },
      },
    ),
    expose(
      "annotations_query",
      "Search Zotero annotations and notes.",
      [
        "itemKeys",
        "annotationKeys",
        "query",
        "tags",
        "types",
        "detail",
        "limit",
        "offset",
      ],
      { defaults: { limit: 10, detail: "compact" } },
    ),
    expose(
      "collections_list",
      "Find existing collections by name or parent.",
      ["query", "parentKey", "limit", "offset"],
      { defaults: { limit: 15 } },
    ),
    expose(
      "semantic_search",
      "Search local index by query OR find papers similar to itemKey.",
      ["query", "collectionKey"],
      {
        required: [],
        fields: {
          itemKey: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
        handler(args, ctx) {
          const seed = optString(args, "itemKey");
          if (Boolean(seed) === Boolean(optString(args, "query"))) {
            throw new McpToolError(
              "INVALID_PARAMS",
              "Provide exactly one of query or itemKey.",
            );
          }
          const tool = seed ? similar : get("semantic_search");
          return tool.handler(
            { ...args, topK: args.limit ?? 5, maxChunksPerItem: 1 },
            ctx,
          );
        },
      },
    ),
    expose(
      "item_import_identifier",
      "Import metadata (title, DOI, date, creators) or identifiers. Add one local PDF by absolute pdfPath to metadata, one ID or parentKey. No PDF download.",
      [
        "identifiers",
        "metadata",
        "parentKey",
        "pdfPath",
        "collectionKey",
        "dryRun",
      ],
      { name: "item_import", defaults: { duplicates: "skip" } },
    ),
    expose(
      "note_write",
      "Create a Markdown child note on a Zotero item.",
      ["parentKey", "content"],
      {
        required: ["parentKey", "content"],
        handler(args, ctx) {
          const parentKey = reqString(args, "parentKey");
          return get("note_write").handler(
            { ...args, action: "create", parentKey },
            ctx,
          );
        },
      },
    ),
    expose(
      "bibliography_export",
      "Export BibTeX (default) or CSL data. Only text/html use CSL style and mode.",
      ["itemKeys"],
      {
        fields: {
          format: {
            type: "string",
            enum: ["bibtex", "biblatex", "csljson", "cslyaml", "text", "html"],
          },
          style: { type: "string" },
          mode: { type: "string", enum: ["bibliography", "citation"] },
        },
        handler(args, ctx) {
          // Clients may auto-fill mode even when requesting raw bibliography data.
          const format = optString(args, "format");
          if (
            format === "text" ||
            format === "html" ||
            (!format && (optString(args, "style") || optString(args, "mode")))
          ) {
            return cite.handler(args, ctx);
          }
          const { libraryID, itemKeys } = args;
          return get("bibliography_export").handler(
            { libraryID, itemKeys, format: format ?? "bibtex" },
            ctx,
          );
        },
      },
    ),
  ];
}
