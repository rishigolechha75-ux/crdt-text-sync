/**
 * Relay: the server side of sync, independent of any socket library.
 *
 * The relay stores each document as an OpLog and forwards ops between the
 * clients editing it. It never builds the text: it only checks that every op
 * it accepts is the next one from its replica and that the element it refers
 * to (insert parent / delete target) is already stored. That keeps every
 * stored log causally closed, so any client can be brought up to date from it.
 *
 * Optional persistence appends each accepted batch, length-prefixed, to
 * `<dataDir>/<doc>.<algorithm>.log` and replays the files at start-up.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Op } from "../crdt/types.js";
import { Reader, Writer, decodeOps, encodeOps } from "../sync/codec.js";
import { OpLog } from "../sync/oplog.js";
import { decodeMessage, encodeMessage, type Message } from "../sync/protocol.js";
import type { Algorithm } from "../sync/replica.js";

export interface Peer {
  send(bytes: Uint8Array): void;
  close(): void;
}

interface DocState {
  name: string;
  algorithm: Algorithm;
  log: OpLog;
  peers: Set<Peer>;
}

export interface RelayStats {
  docs: number;
  peers: number;
  ops: number;
  rejected: number;
}

export class Relay {
  private readonly docs = new Map<string, DocState>();
  private readonly joined = new Map<Peer, DocState>();
  rejected = 0;

  constructor(private readonly dataDir: string | null = null) {
    if (dataDir) this.load(dataDir);
  }

  /** Handle one frame from `peer`. Protocol violations get an ERROR and a close. */
  onMessage(peer: Peer, bytes: Uint8Array): void {
    let msg: Message;
    try {
      msg = decodeMessage(bytes);
    } catch (e) {
      return this.fail(peer, `malformed message: ${(e as Error).message}`);
    }
    if (msg.type === "hello") {
      if (this.joined.has(peer)) return this.fail(peer, "already joined");
      let state = this.docs.get(msg.doc);
      if (!state) this.docs.set(msg.doc, (state = { name: msg.doc, algorithm: msg.algorithm, log: new OpLog(), peers: new Set() }));
      if (state.algorithm !== msg.algorithm) return this.fail(peer, `document uses ${state.algorithm}`);
      state.peers.add(peer);
      this.joined.set(peer, state);
      peer.send(encodeMessage({ type: "welcome", vv: state.log.versionVector(), ops: state.log.since(msg.vv) }));
    } else if (msg.type === "ops") {
      const state = this.joined.get(peer);
      if (!state) return this.fail(peer, "send HELLO first");
      const fresh: Op[] = [];
      for (const op of msg.ops) {
        if (state.log.hasOp(op)) continue;
        const why = this.invalid(state.log, op);
        if (why) {
          this.rejected++;
          return this.fail(peer, why);
        }
        state.log.append(op);
        fresh.push(op);
      }
      if (fresh.length === 0) return;
      const out = encodeMessage({ type: "ops", ops: fresh });
      for (const p of state.peers) if (p !== peer) p.send(out);
      this.persist(state, fresh);
    } else {
      this.fail(peer, "unexpected message type");
    }
  }

  onClose(peer: Peer): void {
    const state = this.joined.get(peer);
    state?.peers.delete(peer);
    this.joined.delete(peer);
  }

  /** Every op stored for `doc`, in causal order. */
  opsOf(doc: string): Op[] {
    return this.docs.get(doc)?.log.since(new Map()) ?? [];
  }

  stats(): RelayStats {
    let ops = 0;
    for (const d of this.docs.values()) ops += d.log.count;
    return { docs: this.docs.size, peers: this.joined.size, ops, rejected: this.rejected };
  }

  private invalid(log: OpLog, op: Op): string | null {
    if (!log.isNext(op)) return `op ${op.id[0]}:${op.id[1]} skips ahead of ${log.seqOf(op.id[0])}`;
    const dep = op.type === "ins" ? op.parent : op.target;
    if (dep && dep[1] > log.seqOf(dep[0])) return `op ${op.id[0]}:${op.id[1]} depends on an unknown op`;
    if (op.type === "ins" && dep && dep[0] === op.id[0] && dep[1] >= op.id[1]) return "op depends on itself";
    return null;
  }

  private fail(peer: Peer, reason: string): void {
    try {
      peer.send(encodeMessage({ type: "error", reason }));
    } finally {
      this.onClose(peer);
      peer.close();
    }
  }

  private fileFor(doc: string, algorithm: Algorithm): string {
    return join(this.dataDir!, `${doc}.${algorithm}.log`);
  }

  private persist(state: DocState, ops: Op[]): void {
    if (!this.dataDir) return;
    const w = new Writer();
    const body = encodeOps(ops);
    w.uint(body.length);
    w.bytes(body);
    appendFileSync(this.fileFor(state.name, state.algorithm), w.done());
  }

  private load(dir: string): void {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(dir)) {
      const m = /^([A-Za-z0-9_-]{1,64})\.(fugue|rga)\.log$/.exec(f);
      if (!m) continue;
      const log = new OpLog();
      const r = new Reader(new Uint8Array(readFileSync(join(dir, f))));
      try {
        while (!r.end) {
          const body = r.take(r.uint());
          for (const op of decodeOps(body)) if (!log.hasOp(op) && !this.invalid(log, op)) log.append(op);
        }
      } catch {
        // A torn final record (crash mid-write) is dropped; everything before it is kept.
      }
      this.docs.set(m[1], { name: m[1], algorithm: m[2] as Algorithm, log, peers: new Set() });
    }
  }
}
