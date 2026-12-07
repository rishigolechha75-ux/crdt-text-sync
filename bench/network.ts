/**
 * End-to-end sync over the real relay server on localhost.
 *
 * N clients connect over WebSockets. In each round every client inserts one
 * character at a random position, then we wait until all N replicas hold the
 * same text. Round time = time for N concurrent edits to reach everyone.
 * Also reports wire bytes per op, and an offline phase: every client makes
 * `offlineEdits` edits while disconnected, then reconnects; we time catch-up.
 */
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { startServer } from "../src/server/main.js";
import { SyncClient, type SocketLike } from "../src/sync/client.js";
import { Replica, type Algorithm } from "../src/sync/replica.js";
import { rng } from "./session.js";
import { median, round } from "./lib.js";

export interface NetworkRow {
  algorithm: Algorithm;
  clients: number;
  rounds: number;
  roundP50Ms: number;
  roundP99Ms: number;
  wireBytesPerOp: number;
  offlineEditsPerClient: number;
  reconnectCatchUpMs: number;
  converged: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for convergence");
    await new Promise((r) => setImmediate(r));
  }
}

export async function runNetwork(algorithm: Algorithm, n: number, rounds: number, offlineEdits: number): Promise<NetworkRow> {
  const { server } = await startServer(0);
  const port = (server.address() as AddressInfo).port;
  const r = rng(42 + n);
  const clients = Array.from(
    { length: n },
    (_, i) => new SyncClient(new Replica("c" + i, algorithm), "bench", () => new WebSocket(`ws://127.0.0.1:${port}/sync`) as unknown as SocketLike),
  );
  const all = () => clients.every((c) => c.status === "online");
  const same = (len: number) => clients.every((c) => c.replica.doc.length === len && c.replica.text() === clients[0].replica.text());
  for (const c of clients) c.connect();
  await until(all);

  const times: number[] = [];
  let len = 0;
  for (let k = 0; k < rounds; k++) {
    const t0 = performance.now();
    for (const c of clients) c.insert(Math.floor(r() * (c.replica.doc.length + 1)), String.fromCharCode(97 + Math.floor(r() * 26)));
    len += n;
    await until(() => same(len));
    times.push(performance.now() - t0);
  }
  const bytes = clients.reduce((s, c) => s + c.bytesOut, 0);

  for (const c of clients) c.disconnect();
  await sleep(20);
  for (const c of clients) {
    for (let k = 0; k < offlineEdits; k++) c.insert(Math.floor(r() * (c.replica.doc.length + 1)), "x");
  }
  len += n * offlineEdits;
  const t0 = performance.now();
  for (const c of clients) c.connect();
  await until(() => all() && same(len));
  const catchUp = performance.now() - t0;
  for (const c of clients) c.disconnect();
  await new Promise((ok) => server.close(ok));

  const sorted = times.slice().sort((a, b) => a - b);
  return {
    algorithm,
    clients: n,
    rounds,
    roundP50Ms: round(median(times), 3),
    roundP99Ms: round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))], 3),
    wireBytesPerOp: round(bytes / (rounds * n), 1),
    offlineEditsPerClient: offlineEdits,
    reconnectCatchUpMs: round(catchUp, 2),
    converged: same(len),
  };
}
