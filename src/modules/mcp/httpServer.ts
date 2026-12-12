/**
 * Embedded loopback-only HTTP/1.1 server running inside Zotero via Gecko's
 * `nsIServerSocket`. Uses byte-level request framing (`src/utils/mcpHttp.ts`)
 * so UTF-8 payloads are never split or corrupted across socket reads.
 */
import {
  drainAsyncWriter,
  encodeHttpResponse,
  readHttpRequest,
  validateLocalRequest,
  type ByteReader,
  type HttpResponse,
  type ParsedHttpRequest,
} from "../../utils/mcpHttp";

export type HttpRequestHandler = (
  request: ParsedHttpRequest,
) => Promise<HttpResponse> | HttpResponse;

type XPCOMServerSocket = {
  init: (port: number, loopbackOnly: boolean, backlog: number) => void;
  asyncListen: (listener: unknown) => void;
  close: () => void;
};

type XPCOMTransport = {
  openInputStream: (flags: number, segSize: number, segCount: number) => any;
  openOutputStream: (flags: number, segSize: number, segCount: number) => any;
  close: (reason: number) => void;
};

function scheduleTimeout(fn: () => void, ms: number): number | undefined {
  const set = ztoolkit.getGlobal("setTimeout") as unknown as
    ((cb: () => void, delay: number) => number) | undefined;
  return set ? set(fn, ms) : undefined;
}

function clearScheduledTimeout(id: number | undefined): void {
  if (id === undefined) return;
  const clear = ztoolkit.getGlobal("clearTimeout") as unknown as
    ((timerId: number) => void) | undefined;
  clear?.(id);
}

function waitOutputStreamReady(output: any, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearScheduledTimeout(timer);
      resolve();
    };
    const timer = scheduleTimeout(finish, timeoutMs);
    try {
      const threadMgr = Cc["@mozilla.org/thread-manager;1"].getService(
        Ci.nsIThreadManager,
      );
      const asyncOut = output.QueryInterface
        ? output.QueryInterface(Ci.nsIAsyncOutputStream)
        : output;
      asyncOut.asyncWait(
        { onOutputStreamReady: finish },
        0,
        0,
        threadMgr.currentThread,
      );
    } catch {
      // Fallback: let the short timer wake the loop if asyncWait is unavailable.
      clearScheduledTimeout(timer);
      scheduleTimeout(finish, Math.min(timeoutMs, 15));
    }
  });
}

async function writeAllBytesAsync(
  output: any,
  bytes: Uint8Array,
): Promise<void> {
  if (bytes.byteLength === 0) return;
  const inStream = Cc[
    "@mozilla.org/io/arraybuffer-input-stream;1"
  ].createInstance(Ci.nsIArrayBufferInputStream);
  inStream.setData(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    await drainAsyncWriter(
      {
        writeChunk: (maxBytes) => output.writeFrom(inStream, maxBytes),
        waitWritable: (ms) => waitOutputStreamReady(output, ms),
        flush: () => output.flush(),
      },
      bytes.byteLength,
    );
  } finally {
    try {
      inStream.close();
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export class McpHttpServer {
  private socket?: XPCOMServerSocket;
  private activeTransports = new Set<XPCOMTransport>();
  private running = false;
  private listeningPort = 0;

  constructor(private readonly handler: HttpRequestHandler) {}

  get isRunning(): boolean {
    return this.running;
  }

  get port(): number {
    return this.listeningPort;
  }

  start(port: number): void {
    if (this.running) this.stop();
    const serverSocket = Cc[
      "@mozilla.org/network/server-socket;1"
    ].createInstance(Ci.nsIServerSocket) as unknown as XPCOMServerSocket;

    try {
      // loopbackOnly=true: strictly bind 127.0.0.1.
      serverSocket.init(port, true, -1);
      serverSocket.asyncListen(this.listener);
      this.socket = serverSocket;
      this.running = true;
      this.listeningPort = port;
      ztoolkit.log(`[Glossa MCP] Listening on http://127.0.0.1:${port}/mcp`);
    } catch (error) {
      try {
        serverSocket.close();
      } catch {
        // Ignore close errors on failed bind.
      }
      this.running = false;
      this.listeningPort = 0;
      throw error;
    }
  }

  stop(): void {
    if (!this.running && !this.socket) return;
    this.running = false;
    this.listeningPort = 0;

    for (const transport of [...this.activeTransports]) {
      try {
        transport.close(0);
      } catch {
        // Ignore transport close errors.
      }
    }
    this.activeTransports.clear();

    if (this.socket) {
      try {
        this.socket.close();
      } catch (error) {
        ztoolkit.log("[Glossa MCP] Failed to close server socket", error);
      }
      this.socket = undefined;
    }
    ztoolkit.log("[Glossa MCP] Server stopped");
  }

  private readonly listener = {
    onSocketAccepted: async (
      socket: unknown,
      transport: XPCOMTransport,
    ): Promise<void> => {
      if (!this.running || socket !== this.socket) {
        transport.close(0);
        return;
      }
      let input: any = null;
      let output: any = null;
      this.activeTransports.add(transport);

      try {
        input = transport.openInputStream(0, 0, 0);
        output = transport.openOutputStream(0, 0, 0);
        const binaryIn = Cc["@mozilla.org/binaryinputstream;1"].createInstance(
          Ci.nsIBinaryInputStream,
        );
        binaryIn.setInputStream(input);

        const reader: ByteReader = {
          available: () => input.available(),
          readBytes: (count: number) =>
            Uint8Array.from(binaryIn.readByteArray(count)),
        };

        const read = await readHttpRequest(reader, {
          maxHeaderBytes: 64 * 1024,
          maxBodyBytes: 4 * 1024 * 1024,
          sleep: (ms) =>
            new Promise((resolve) => {
              const set = ztoolkit.getGlobal("setTimeout") as unknown as
                ((fn: () => void, delay: number) => void) | undefined;
              if (set) set(resolve, ms);
              else resolve();
            }),
        });

        if (read.status === "empty") return;

        let reply: HttpResponse;
        if (read.status === "error") {
          reply = {
            status: read.httpStatus,
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ error: read.message, reason: read.reason }),
          };
        } else {
          const guard = validateLocalRequest(read.request.headers);
          if (!guard.ok) {
            reply = {
              status: 403,
              headers: { "Content-Type": "application/json; charset=utf-8" },
              body: JSON.stringify({ error: guard.reason }),
            };
          } else {
            try {
              reply = await this.handler(read.request);
            } catch (error) {
              ztoolkit.log("[Glossa MCP] Request handler failed", error);
              reply = {
                status: 500,
                headers: { "Content-Type": "application/json; charset=utf-8" },
                body: JSON.stringify({
                  error:
                    error instanceof Error ? error.message : "Internal error",
                }),
              };
            }
          }
        }

        const encoded = encodeHttpResponse(reply);
        await writeAllBytesAsync(output, encoded.bytes);
      } catch (error) {
        ztoolkit.log("[Glossa MCP] Socket handling error", error);
        if (output) {
          try {
            const encoded = encodeHttpResponse({
              status: 500,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
              body: "Internal Server Error",
            });
            await writeAllBytesAsync(output, encoded.bytes);
          } catch {
            // Connection already closed.
          }
        }
      } finally {
        this.activeTransports.delete(transport);
        try {
          output?.close();
        } catch {
          // Ignore stream cleanup errors.
        }
        try {
          input?.close();
        } catch {
          // Ignore stream cleanup errors.
        }
      }
    },

    onStopListening: (socket: unknown, status: number): void => {
      // close() can notify us after another listener has already started.
      if (this.running && socket === this.socket) {
        this.running = false;
        this.listeningPort = 0;
        ztoolkit.log(
          `[Glossa MCP] Socket stopped listening (status=${status})`,
        );
      }
    },
  };
}
