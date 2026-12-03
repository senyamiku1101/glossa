/**
 * XSS-safe Markdown / plain-text to Zotero Note HTML serializer built on
 * Glossa's pure Markdown syntax tree (`src/utils/markdown.ts`).
 *
 * Raw HTML in Markdown is always escaped as text, and link URLs are restricted
 * to safe schemes (`http:`, `https:`, `mailto:`, `zotero:`).
 */
import { parseMarkdown, type Align, type Block, type Inline } from "./markdown";

const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:", "zotero:"]);

export function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeHref(raw: string): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!SAFE_SCHEMES.has(parsed.protocol.toLowerCase())) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function renderInline(nodes: readonly Inline[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return escapeHtml(node.text);
        case "code":
          return `<code>${escapeHtml(node.text)}</code>`;
        case "math":
          return `<span class="math">$${escapeHtml(node.text)}$</span>`;
        case "br":
          return "<br />";
        case "strong":
          return `<strong>${renderInline(node.children)}</strong>`;
        case "em":
          return `<em>${renderInline(node.children)}</em>`;
        case "del":
          return `<s>${renderInline(node.children)}</s>`;
        case "link": {
          const safe = sanitizeHref(node.href);
          const inner = renderInline(node.children);
          if (!safe) return inner;
          return `<a href="${escapeHtml(safe)}">${inner}</a>`;
        }
      }
    })
    .join("");
}

function alignAttr(align: Align | undefined): string {
  if (align === "left" || align === "center" || align === "right") {
    return ` style="text-align: ${align};"`;
  }
  return "";
}

function renderBlocks(blocks: readonly Block[]): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case "paragraph":
          return `<p>${renderInline(block.inline)}</p>`;
        case "heading": {
          const level = Math.max(1, Math.min(6, Math.trunc(block.level)));
          return `<h${level}>${renderInline(block.inline)}</h${level}>`;
        }
        case "code": {
          const cls = block.lang
            ? ` class="language-${escapeHtml(block.lang)}"`
            : "";
          return `<pre><code${cls}>${escapeHtml(block.text)}</code></pre>`;
        }
        case "math":
          return `<p class="math">$$${escapeHtml(block.text)}$$</p>`;
        case "quote":
          return `<blockquote>${renderBlocks(block.blocks)}</blockquote>`;
        case "list": {
          const tag = block.ordered ? "ol" : "ul";
          const startAttr =
            block.ordered && block.start !== 1 ? ` start="${block.start}"` : "";
          const items = block.items
            .map((itemBlocks) => {
              // Unwrap single tight paragraph inside <li> for clean Zotero notes.
              if (
                itemBlocks.length === 1 &&
                itemBlocks[0].type === "paragraph"
              ) {
                return `<li>${renderInline(itemBlocks[0].inline)}</li>`;
              }
              return `<li>${renderBlocks(itemBlocks)}</li>`;
            })
            .join("");
          return `<${tag}${startAttr}>${items}</${tag}>`;
        }
        case "table": {
          const head = block.header
            .map(
              (cell, i) =>
                `<th${alignAttr(block.align[i])}>${renderInline(cell)}</th>`,
            )
            .join("");
          const body = block.rows
            .map(
              (row) =>
                `<tr>${row
                  .map(
                    (cell, i) =>
                      `<td${alignAttr(block.align[i])}>${renderInline(cell)}</td>`,
                  )
                  .join("")}</tr>`,
            )
            .join("");
          return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
        }
        case "hr":
          return "<hr />";
      }
    })
    .join("\n");
}

/** Convert Markdown text to clean, XSS-safe Zotero Note HTML. */
export function markdownToNoteHtml(markdown: string): string {
  const normalized = String(markdown || "").trim();
  if (!normalized) return "";
  const blocks = parseMarkdown(normalized);
  if (blocks.length === 0) return "";
  return renderBlocks(blocks);
}

/** Convert plain text to escaped Zotero Note HTML paragraphs. */
export function plainTextToNoteHtml(text: string): string {
  const normalized = String(text || "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!normalized) return "";
  return normalized
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para).replace(/\n/g, "<br />")}</p>`)
    .join("\n");
}
