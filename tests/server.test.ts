import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import WebSocket from "ws";
import { startServer } from "../src/server/main.js";
import { Relay, type Peer } from "../src/server/relay.js";
import { SyncClient, type SocketLike } from "../src/sync/client.js";
import { Replica, type Algorithm } from "../src/sync/replica.js";
import { decodeMessage, encodeMessage } from "../src/sync/protocol.js";

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
  servers = [];
});

async function boot(dataDir: string | null = null) {
  const { server, relay } = await startServer(0, dataDir);
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { port, relay };
}

function client(port: number, name: string, doc = "doc", alg: Algorithm = "fugue") {
  const c = new SyncClient(new Replica(name, alg), doc, () => new WebSocket(`ws://127.0.0.1:${port}/sync`) as unknown as SocketLike);
  return c;
}

const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("relay over real WebSockets", () => {
  it("syncs live edits between clients", async () => {
    const { port } = await boot();
    const a = client(port, "alice");
    const b = client(port, "bob");
    a.connect();
    b.connect();
    await until(() => a.status === "online" && b.status === "online");
    a.insert(0, "hello");
    await until(() => b.replica.text() === "hello");
    b.insert(5, " world");
    b.delete(0, 1);
    await until(() => a.replica.text() === "ello world");
    a.disconnect();
    b.disconnect();
  });

  it("merges edits made offline on reconnect", async () => {
    const { port, relay } = await boot();
    const a = client(port, "alice");
    const b = client(port, "bob");
    a.connect();
    b.connect();
    await until(() => a.status === "online" && b.status === "online");
    a.insert(0, "shared ");
    await until(() => b.replica.text() === "shared ");
    a.disconnect();
    b.disconnect();
    a.insert(7, "from-alice");
    b.insert(7, "from-bob");
    a.connect();
    b.connect();
    await until(() => a.replica.text().length === 25 && a.replica.text() === b.replica.text());
    expect(["shared from-alicefrom-bob", "shared from-bobfrom-alice"]).toContain(a.replica.text());
    expect(relay.stats().rejected).toBe(0);
    a.disconnect();
    b.disconnect();
  });

  it("a late joiner gets the whole history", async () => {
    const { port } = await boot();
    const a = client(port, "alice", "doc", "rga");
    a.connect();
    await until(() => a.status === "online");
    a.insert(0, "abc");
    a.delete(1, 1);
    const c = client(port, "carol", "doc", "rga");
    c.connect();
    await until(() => c.replica.text() === "ac");
    a.disconnect();
    c.disconnect();
  });

  it("serves the health endpoint", async () => {
    const { port } = await boot();
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(await res.json()).toMatchObject({ docs: 0, peers: 0 });
    expect((await fetch(`http://127.0.0.1:${port}/../package.json`)).status).toBe(404);
  });
});

/** In-process peer capturing what the relay sends. */
function fakePeer() {
  const sent: Uint8Array[] = [];
  let closed = false;
  const peer: Peer = { send: (b) => sent.push(b), close: () => (closed = true) };
  return { peer, sent, isClosed: () => closed };
}

describe("relay validation", () => {
  const hello = (doc = "d", algorithm: Algorithm = "fugue") => encodeMessage({ type: "hello", doc, algorithm, vv: new Map() });

  it("rejects garbage, ops before hello, gaps and dangling references", () => {
    const relay = new Relay();
    const g = fakePeer();
    relay.onMessage(g.peer, new Uint8Array([9, 9, 9]));
    expect(g.isClosed()).toBe(true);
    expect(decodeMessage(g.sent[0]).type).toBe("error");

    const early = fakePeer();
    relay.onMessage(early.peer, encodeMessage({ type: "ops", ops: [] }));
    expect(early.isClosed()).toBe(true);

    const gap = fakePeer();
    relay.onMessage(gap.peer, hello());
    relay.onMessage(gap.peer, encodeMessage({ type: "ops", ops: [{ type: "ins", id: ["x", 2], ch: "a", parent: null, side: "R" }] }));
    expect(gap.isClosed()).toBe(true);

    const dangling = fakePeer();
    relay.onMessage(dangling.peer, hello());
    relay.onMessage(dangling.peer, encodeMessage({ type: "ops", ops: [{ type: "del", id: ["y", 1], target: ["z", 5] }] }));
    expect(dangling.isClosed()).toBe(true);
    expect(relay.stats().rejected).toBe(2);
  });

  it("refuses to mix algorithms in one document", () => {
    const relay = new Relay();
    const a = fakePeer();
    const b = fakePeer();
    relay.onMessage(a.peer, hello("d", "fugue"));
    relay.onMessage(b.peer, hello("d", "rga"));
    expect(b.isClosed()).toBe(true);
    expect(a.isClosed()).toBe(false);
  });

  it("persists accepted ops and survives a torn final record", () => {
    const dir = mkdtempSync(join(tmpdir(), "crdt-relay-"));
    try {
      const r1 = new Relay(dir);
      const p = fakePeer();
      relay1Edit(r1, p.peer);
      const file = join(dir, readdirSync(dir)[0]);
      appendFileSync(file, new Uint8Array([200, 1, 3]));
      const r2 = new Relay(dir);
      const rep = new Replica("check");
      rep.receive(r2.opsOf("notes"));
      expect(rep.text()).toBe("persisted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    function relay1Edit(relay: Relay, peer: Peer) {
      relay.onMessage(peer, hello("notes"));
      const author = new Replica("w");
      relay.onMessage(peer, encodeMessage({ type: "ops", ops: author.insert(0, "persisted") }));
    }
  });
});

