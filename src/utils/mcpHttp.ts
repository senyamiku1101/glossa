/**
 * Pure HTTP/1.1 byte-level request reader, loopback security guard, and
 * response encoder for Glossa's local MCP server.
 *
 * No Zotero runtime globals so `scripts/check-mcp-transport.mjs` can verify
 * framing, UTF-8 byte lengths, chunked transfer, and DNS-rebinding guards
 * directly in Node.
 */

export type ByteReader = {
  available: () => number;
  readBytes: (count: number) => Uint8Array;
};

export type ReadHttpOptions = {
  maxHeaderBytes?: number;
  maxBodyBytes?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type ParsedHttpRequest = {
  method: string;
  target: string;
  path: string;
  query: Record<string, string>;
  httpVersion: string;
  headers: Record<string, string>;
  body: string;
  bodyBytes: Uint8Array;
  totalBytesRead: number;
};

export type ReadHttpResult =
  | { status: "ok"; request: ParsedHttpRequest }
  | { status: "empty" }
  | {
      status: "error";
      httpStatus: number;
      reason:
        | "header-too-large"
        | "body-too-large"
        | "bad-request"
        | "truncated"
        | "timeout"
        | "invalid-chunked";
      message: string;
    };

export type HttpResponse = {
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: string;
};

const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 3000;
const DEFAULT_TOTAL_TIMEOUT_MS = 15000;
const DEFAULT_POLL_INTERVAL_MS = 10;

const STATUS_TEXTS: Record<number, string> = {
  200: "OK",
  202: "Accepted",
  204: "No Content",
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  408: "Request Timeout",
  413: "Payload Too Large",
  431: "Request Header Fields Too Large",
  500: "Internal Server Error",
  503: "Service Unavailable",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

function concatBytes(chunks: Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0].byteLength === totalLength) {
    return chunks[0];
  }
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function indexOfSequence(
  haystack: Uint8Array,
  needle: number[],
  from = 0,
): number {
  const limit = haystack.byteLength - needle.length;
  outer: for (let i = Math.max(0, from); i <= limit; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

const CRLF_CRLF = [13, 10, 13, 10];
const CRLF = [13, 10];

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = (
      globalThis as unknown as {
        setTimeout?: (cb: () => void, delay: number) => void;
      }
    ).setTimeout;
    if (typeof timer === "function") timer(resolve, ms);
    else resolve();
  });
}

function parseHeaders(headerBlock: string): {
  method: string;
  target: string;
  path: string;
  query: Record<string, string>;
  httpVersion: string;
  headers: Record<string, string>;
} | null {
  const lines = headerBlock.split("\r\n");
  const requestLine = lines[0]?.trim() || "";
  const match = /^([A-Z]+)\s+(\S+)\s+(HTTP\/\d+\.\d+)$/i.exec(requestLine);
  if (!match) return null;
  const method = match[1].toUpperCase();
  const target = match[2];
  const httpVersion = match[3].toUpperCase();

  let path: string;
  const query: Record<string, string> = {};
  try {
    const parsed = new URL(target, "http://127.0.0.1");
    path = parsed.pathname;
    parsed.searchParams.forEach((value, key) => {
      query[key] = value;
    });
  } catch {
    return null;
  }

  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return null;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!name) return null;
    headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
  }

  return { method, target, path, query, httpVersion, headers };
}

type ChunkDecodeResult =
  | { state: "complete"; body: Uint8Array }
  | { state: "incomplete" }
  | { state: "invalid" }
  | { state: "too-large" };

/**
 * Decode an HTTP/1.1 `Transfer-Encoding: chunked` payload from raw bytes.
 * Returns `incomplete` while more socket bytes are needed.
 */
export function decodeChunkedBody(
  raw: Uint8Array,
  maxBodyBytes: number,
): ChunkDecodeResult {
  const parts: Uint8Array[] = [];
  let decodedLen = 0;
  let cursor = 0;

  while (true) {
    const lineEnd = indexOfSequence(raw, CRLF, cursor);
    if (lineEnd < 0) return { state: "incomplete" };
    const sizeLine = decoder.decode(raw.subarray(cursor, lineEnd)).trim();
    const semi = sizeLine.indexOf(";");
    const hexPart = (semi >= 0 ? sizeLine.slice(0, semi) : sizeLine).trim();
    if (!/^[0-9a-fA-F]+$/.test(hexPart)) return { state: "invalid" };
    const chunkSize = parseInt(hexPart, 16);
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 0) {
      return { state: "invalid" };
    }
    cursor = lineEnd + 2;

    if (chunkSize === 0) {
      // Optional trailer lines end with an empty CRLF line.
      if (
        cursor + 2 <= raw.byteLength &&
        raw[cursor] === 13 &&
        raw[cursor + 1] === 10
      ) {
        return { state: "complete", body: concatBytes(parts, decodedLen) };
      }
      const trailerEnd = indexOfSequence(raw, CRLF_CRLF, cursor);
      if (trailerEnd >= 0) {
        return { state: "complete", body: concatBytes(parts, decodedLen) };
      }
      return { state: "incomplete" };
    }

    if (decodedLen + chunkSize > maxBodyBytes) return { state: "too-large" };
    if (cursor + chunkSize + 2 > raw.byteLength) return { state: "incomplete" };
    if (raw[cursor + chunkSize] !== 13 || raw[cursor + chunkSize + 1] !== 10) {
      return { state: "invalid" };
    }
    parts.push(raw.subarray(cursor, cursor + chunkSize));
    decodedLen += chunkSize;
    cursor += chunkSize + 2;
  }
}

/**
 * Read one complete HTTP/1.1 request as raw bytes and decode UTF-8 once at the
 * end so multi-byte characters are never corrupted by incremental reads.
 */
export async function readHttpRequest(
  reader: ByteReader,
  options: ReadHttpOptions = {},
): Promise<ReadHttpResult> {
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());

  const startedAt = now();
  let lastProgressAt = startedAt;
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  let headerEnd = -1;
  let parsedMeta: ReturnType<typeof parseHeaders> | null = null;
  let isChunked = false;
  let contentLength = 0;

  const pullAvailable = (cap: number): { read: number; eof: boolean } => {
    let avail: number;
    try {
      avail = reader.available();
    } catch {
      return { read: 0, eof: true };
    }
    if (avail <= 0) return { read: 0, eof: false };
    const toRead = Math.min(avail, cap);
    if (toRead <= 0) return { read: 0, eof: false };
    const bytes = reader.readBytes(toRead);
    if (!bytes || bytes.byteLength === 0) return { read: 0, eof: false };
    chunks.push(bytes);
    totalBytes += bytes.byteLength;
    lastProgressAt = now();
    return { read: bytes.byteLength, eof: false };
  };

  while (true) {
    const budget =
      headerEnd < 0
        ? maxHeaderBytes + 4 - totalBytes + 4096
        : isChunked
          ? maxHeaderBytes + maxBodyBytes * 2 + 4096 - totalBytes
          : headerEnd + 4 + contentLength - totalBytes;

    const { read, eof } = pullAvailable(
      Math.max(1024, Math.min(65536, budget)),
    );

    if (headerEnd < 0 && totalBytes > 0) {
      const buf = concatBytes(chunks, totalBytes);
      chunks.length = 0;
      chunks.push(buf);
      const idx = indexOfSequence(buf, CRLF_CRLF);
      if (idx >= 0) {
        if (idx > maxHeaderBytes) {
          return {
            status: "error",
            httpStatus: 431,
            reason: "header-too-large",
            message: "HTTP headers exceed limit",
          };
        }
        headerEnd = idx;
        const headerText = decoder.decode(buf.subarray(0, idx));
        parsedMeta = parseHeaders(headerText);
        if (!parsedMeta) {
          return {
            status: "error",
            httpStatus: 400,
            reason: "bad-request",
            message: "Malformed HTTP request headers",
          };
        }

        const te = (
          parsedMeta.headers["transfer-encoding"] || ""
        ).toLowerCase();
        isChunked = te.split(",").some((part) => part.trim() === "chunked");

        if (!isChunked) {
          const clHeader = parsedMeta.headers["content-length"];
          if (clHeader !== undefined) {
            if (!/^\d+$/.test(clHeader.trim())) {
              return {
                status: "error",
                httpStatus: 400,
                reason: "bad-request",
                message: "Invalid Content-Length header",
              };
            }
            contentLength = Number(clHeader.trim());
            if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
              return {
                status: "error",
                httpStatus: 400,
                reason: "bad-request",
                message: "Invalid Content-Length value",
              };
            }
            if (contentLength > maxBodyBytes) {
              return {
                status: "error",
                httpStatus: 413,
                reason: "body-too-large",
                message: `Request body exceeds ${maxBodyBytes} bytes`,
              };
            }
          }
        }
      } else if (totalBytes > maxHeaderBytes) {
        return {
          status: "error",
          httpStatus: 431,
          reason: "header-too-large",
          message: "HTTP headers exceed limit",
        };
      }
    }

    if (headerEnd >= 0 && parsedMeta) {
      const bodyStart = headerEnd + 4;
      const bodyBytesRead = totalBytes - bodyStart;

      if (isChunked) {
        if (bodyBytesRead > maxBodyBytes * 2 + 65536) {
          return {
            status: "error",
            httpStatus: 413,
            reason: "body-too-large",
            message: `Chunked request exceeds ${maxBodyBytes} bytes`,
          };
        }
        const buf = concatBytes(chunks, totalBytes);
        chunks.length = 0;
        chunks.push(buf);
        const decoded = decodeChunkedBody(
          buf.subarray(bodyStart),
          maxBodyBytes,
        );
        if (decoded.state === "complete") {
          return {
            status: "ok",
            request: {
              ...parsedMeta,
              bodyBytes: decoded.body,
              body: decoded.body.byteLength ? decoder.decode(decoded.body) : "",
              totalBytesRead: totalBytes,
            },
          };
        }
        if (decoded.state === "too-large") {
          return {
            status: "error",
            httpStatus: 413,
            reason: "body-too-large",
            message: `Request body exceeds ${maxBodyBytes} bytes`,
          };
        }
        if (decoded.state === "invalid") {
          return {
            status: "error",
            httpStatus: 400,
            reason: "invalid-chunked",
            message: "Invalid chunked transfer encoding",
          };
        }
      } else if (bodyBytesRead >= contentLength) {
        const buf = concatBytes(chunks, totalBytes);
        const exactBody = buf.subarray(bodyStart, bodyStart + contentLength);
        return {
          status: "ok",
          request: {
            ...parsedMeta,
            bodyBytes: exactBody,
            body: exactBody.byteLength ? decoder.decode(exactBody) : "",
            totalBytesRead: bodyStart + contentLength,
          },
        };
      }
    }

    if (eof) {
      if (totalBytes === 0) return { status: "empty" };
      return {
        status: "error",
        httpStatus: 400,
        reason: "truncated",
        message: "Connection closed before complete HTTP request was received",
      };
    }

    const current = now();
    if (current - startedAt >= totalTimeoutMs) {
      if (totalBytes === 0) return { status: "empty" };
      return {
        status: "error",
        httpStatus: 408,
        reason: "timeout",
        message: "HTTP request timed out",
      };
    }
    if (read === 0 && current - lastProgressAt >= idleTimeoutMs) {
      if (totalBytes === 0) return { status: "empty" };
      return {
        status: "error",
        httpStatus: 400,
        reason: "truncated",
        message: "Incomplete HTTP request body",
      };
    }

    if (read === 0) {
      await sleep(pollIntervalMs);
    }
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function extractHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    return close > 0 ? trimmed.slice(0, close + 1) : "";
  }
  const colon = trimmed.indexOf(":");
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

/**
 * Guard against browser DNS-rebinding and cross-origin webpage requests per
 * MCP Streamable HTTP local-server security requirements.
 */
export function validateLocalRequest(
  headers: Record<string, string>,
): { ok: true } | { ok: false; reason: string } {
  const host = headers["host"];
  if (host) {
    const hostname = extractHostname(host);
    if (!LOOPBACK_HOSTS.has(hostname)) {
      return {
        ok: false,
        reason: `Rejected non-loopback Host header: ${host}`,
      };
    }
  }

  const origin = headers["origin"];
  if (origin !== undefined) {
    const trimmed = origin.trim();
    if (!trimmed || trimmed.toLowerCase() === "null") {
      return { ok: false, reason: "Rejected empty or null Origin header" };
    }
    try {
      const parsed = new URL(trimmed);
      const isHttp =
        parsed.protocol === "http:" || parsed.protocol === "https:";
      const hostname = parsed.hostname.toLowerCase();
      if (!isHttp || !LOOPBACK_HOSTS.has(hostname)) {
        return {
          ok: false,
          reason: `Rejected non-loopback Origin header: ${trimmed}`,
        };
      }
    } catch {
      return {
        ok: false,
        reason: `Rejected invalid Origin header: ${trimmed}`,
      };
    }
  }

  return { ok: true };
}

function sanitizeHeaderValue(value: string): string {
  return String(value)
    .replace(/[\r\n]+/g, " ")
    .trim();
}

export function encodeHttpResponse(response: HttpResponse): {
  headerText: string;
  bodyBytes: Uint8Array;
  bytes: Uint8Array;
} {
  const status = response.status;
  const statusText = sanitizeHeaderValue(
    response.statusText || STATUS_TEXTS[status] || "OK",
  );
  const bodyBytes =
    response.body !== undefined && response.body.length > 0
      ? encoder.encode(response.body)
      : new Uint8Array(0);

  const headerLines = [`HTTP/1.1 ${status} ${statusText}`];
  const mergedHeaders: Record<string, string> = {
    "Cache-Control": "no-store",
    Connection: "close",
    ...(response.headers || {}),
  };

  if (bodyBytes.byteLength > 0 && !hasHeader(mergedHeaders, "content-type")) {
    mergedHeaders["Content-Type"] = "application/json; charset=utf-8";
  }
  mergedHeaders["Content-Length"] = String(bodyBytes.byteLength);

  for (const [key, value] of Object.entries(mergedHeaders)) {
    const cleanKey = sanitizeHeaderValue(key);
    if (!cleanKey) continue;
    headerLines.push(`${cleanKey}: ${sanitizeHeaderValue(value)}`);
  }

  const headerText = `${headerLines.join("\r\n")}\r\n\r\n`;
  const headerBytes = encoder.encode(headerText);
  const bytes = new Uint8Array(headerBytes.byteLength + bodyBytes.byteLength);
  bytes.set(headerBytes, 0);
  bytes.set(bodyBytes, headerBytes.byteLength);

  return { headerText, bodyBytes, bytes };
}

function hasHeader(
  headers: Record<string, string>,
  lowerName: string,
): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === lowerName);
}

/** Gecko XPCOM `NS_BASE_STREAM_WOULD_BLOCK` status code. */
export const NS_BASE_STREAM_WOULD_BLOCK = 0x80470007;

export type AsyncByteWriter = {
  /** Attempt to write up to `maxBytes`; returns bytes written or throws WOULD_BLOCK. */
  writeChunk: (maxBytes: number) => number;
  /** Wait until the underlying socket output buffer becomes writable again. */
  waitWritable: (timeoutMs: number) => Promise<void>;
  flush?: () => void;
};

export function isWouldBlockError(error: unknown): boolean {
  if (error === NS_BASE_STREAM_WOULD_BLOCK) return true;
  if (!error || typeof error !== "object") {
    return String(error || "").includes("NS_BASE_STREAM_WOULD_BLOCK");
  }
  const code = (error as { result?: unknown }).result;
  if (code === NS_BASE_STREAM_WOULD_BLOCK) return true;
  const msg = String((error as { message?: unknown }).message || error);
  return msg.includes("NS_BASE_STREAM_WOULD_BLOCK");
}

/**
 * Drain `totalBytes` to a non-blocking output stream, waiting asynchronously
 * whenever kernel/pipe buffers report `NS_BASE_STREAM_WOULD_BLOCK` (critical
 * on Linux for large multi-image MCP responses).
 */
export async function drainAsyncWriter(
  writer: AsyncByteWriter,
  totalBytes: number,
  options: { timeoutMs?: number; now?: () => number } = {},
): Promise<void> {
  if (totalBytes <= 0) return;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const now = options.now ?? (() => Date.now());
  const deadline = now() + timeoutMs;
  let remaining = totalBytes;

  while (remaining > 0) {
    let written: number;
    try {
      written = writer.writeChunk(remaining);
    } catch (error) {
      if (!isWouldBlockError(error)) throw error;
      written = 0;
    }

    if (written > 0) {
      remaining -= written;
      continue;
    }

    const leftMs = deadline - now();
    if (leftMs <= 0) {
      throw new Error("Timed out writing HTTP response to socket");
    }
    await writer.waitWritable(Math.min(leftMs, 5000));
  }

  try {
    writer.flush?.();
  } catch {
    // Some socket pipes do not require explicit flush.
  }
}
