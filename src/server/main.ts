/**
 * HTTP + WebSocket entry point.
 *
 *   GET /            the editor (public/index.html)
 *   GET /healthz     relay statistics as JSON
 *   WS  /sync        the sync protocol (see src/sync/protocol.ts)
 *
 * Environment: PORT (default 8787), DATA_DIR (unset = in-memory only).
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { Relay, type Peer } from "./relay.js";

const PUBLIC = resolve(fileURLToPath(new URL("../../public", import.meta.url)));
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
};

/** Largest accepted frame: comfortably above a long offline session, far below memory trouble. */
export const MAX_FRAME = 4 * 1024 * 1024;

export function startServer(port: number, dataDir: string | null = null): Promise<{ server: Server; relay: Relay }> {
  const relay = new Relay(dataDir);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(relay.stats()));
      return;
    }
    const rel = url.pathname === "/" ? "index.html" : normalize(decodeURIComponent(url.pathname)).replace(/^[/\\]+/, "");
    const file = join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  });
  const wss = new WebSocketServer({ server, path: "/sync", maxPayload: MAX_FRAME });
  wss.on("connection", (ws) => {
    const peer: Peer = {
      send: (b) => {
        if (ws.readyState === ws.OPEN) ws.send(b);
      },
      close: () => ws.close(),
    };
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return relay.onMessage(peer, new Uint8Array([255]));
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      relay.onMessage(peer, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    });
    ws.on("close", () => relay.onClose(peer));
    ws.on("error", () => relay.onClose(peer));
  });
  return new Promise((ok) => server.listen(port, () => ok({ server, relay })));
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT ?? 8787);
  startServer(port, process.env.DATA_DIR ?? null).then(() => {
    console.log(`crdt-text-sync listening on http://localhost:${port}`);
  });
}
