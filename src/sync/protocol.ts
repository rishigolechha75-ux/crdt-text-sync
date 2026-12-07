/**
 * Wire protocol between editor clients and the relay server.
 *
 * Every WebSocket frame is binary: one type byte, then a body.
 *
 *   HELLO   (client -> server)  doc name, algorithm, client version vector
 *   WELCOME (server -> client)  server version vector, ops the client lacks
 *   OPS     (both directions)   an op batch (see codec.ts)
 *   ERROR   (server -> client)  a reason string; the server then closes
 *
 * Sync after (re)connect is one round trip: the client says what it has, the
 * server answers with what it has plus the difference, and the client uploads
 * whatever the server's vector shows it is missing (edits made offline).
 */
import type { Op } from "../crdt/types.js";
import { Reader, Writer, decodeOps, encodeOps } from "./codec.js";
import type { VersionVector } from "./oplog.js";
import type { Algorithm } from "./replica.js";

export const MSG_HELLO = 1;
export const MSG_WELCOME = 2;
export const MSG_OPS = 3;
export const MSG_ERROR = 4;

export type Message =
  | { type: "hello"; doc: string; algorithm: Algorithm; vv: VersionVector }
  | { type: "welcome"; vv: VersionVector; ops: Op[] }
  | { type: "ops"; ops: Op[] }
  | { type: "error"; reason: string };

const MAX_VV_ENTRIES = 10_000;

export function checkDocName(name: string): void {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error("doc name must be 1-64 letters, digits, '_' or '-'");
}

function writeVV(w: Writer, vv: VersionVector): void {
  w.uint(vv.size);
  for (const [r, s] of vv) {
    w.str(r);
    w.uint(s);
  }
}

function readVV(r: Reader): VersionVector {
  const n = r.uint();
  if (n > MAX_VV_ENTRIES) throw new Error("version vector too large");
  const vv: VersionVector = new Map();
  for (let i = 0; i < n; i++) vv.set(r.str(), r.uint());
  return vv;
}

export function encodeMessage(m: Message): Uint8Array {
  const w = new Writer();
  switch (m.type) {
    case "hello":
      w.u8(MSG_HELLO);
      w.str(m.doc);
      w.str(m.algorithm);
      writeVV(w, m.vv);
      break;
    case "welcome":
      w.u8(MSG_WELCOME);
      writeVV(w, m.vv);
      w.bytes(encodeOps(m.ops));
      break;
    case "ops":
      w.u8(MSG_OPS);
      w.bytes(encodeOps(m.ops));
      break;
    case "error":
      w.u8(MSG_ERROR);
      w.str(m.reason);
      break;
  }
  return w.done();
}

export function decodeMessage(data: Uint8Array): Message {
  const r = new Reader(data);
  const type = r.u8();
  switch (type) {
    case MSG_HELLO: {
      const doc = r.str();
      checkDocName(doc);
      const algorithm = r.str();
      if (algorithm !== "fugue" && algorithm !== "rga") throw new Error("unknown algorithm");
      return { type: "hello", doc, algorithm, vv: readVV(r) };
    }
    case MSG_WELCOME: {
      const vv = readVV(r);
      return { type: "welcome", vv, ops: decodeOps(r.rest()) };
    }
    case MSG_OPS:
      return { type: "ops", ops: decodeOps(r.rest()) };
    case MSG_ERROR:
      return { type: "error", reason: r.str() };
    default:
      throw new Error("unknown message type");
  }
}
