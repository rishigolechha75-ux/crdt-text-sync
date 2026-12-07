/**
 * Binary codec for batches of ops.
 *
 * People type and delete in runs, so consecutive ops are nearly identical:
 * typing "hello" yields five inserts, each the right child of the previous one.
 * Such a run is stored once as (first id, first parent, "hello"). Deletes that
 * sweep forwards or backwards over consecutive ids are stored as a range.
 *
 *   batch  := version:u8  replicaCount  replica*  opCount  run*
 *   run    := flags:u8  replicaIdx  [seq]  body
 *   insert := [parentReplicaIdx parentSeq]  [ts]  byteLen  utf8
 *   delete := targetReplicaIdx  targetSeq  count
 *
 * Integers are LEB128 varints. `seq` is omitted when it continues from the
 * previous run by the same replica. Decoding validates everything: this is the
 * trust boundary for bytes that arrive from the network or from disk.
 */
import { checkReplicaId, sameId, toChars, type Id, type InsertOp, type Op } from "../crdt/types.js";

const VERSION = 1;
const F_DELETE = 1;
const F_SEQ_CONTINUES = 2;
const F_LEFT = 4; // insert: left child
const F_TS = 8; // insert: carries a Lamport timestamp (RGA)
const F_ROOT = 16; // insert: parent is null
const F_BACKWARD = 32; // delete: target seqs decrease

/** Upper bound on ops in one decoded batch, so a tiny frame cannot claim 2^50 deletes. */
export const MAX_BATCH_OPS = 100_000;

export class Writer {
  private buf = new Uint8Array(256);
  private n = 0;
  private reserve(k: number): void {
    if (this.n + k <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.n + k));
    next.set(this.buf);
    this.buf = next;
  }
  u8(v: number): void {
    this.reserve(1);
    this.buf[this.n++] = v;
  }
  uint(v: number): void {
    while (v >= 128) {
      this.u8((v % 128) | 128);
      v = Math.floor(v / 128);
    }
    this.u8(v);
  }
  bytes(b: Uint8Array): void {
    this.reserve(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
  }
  str(s: string): void {
    const b = new TextEncoder().encode(s);
    this.uint(b.length);
    this.bytes(b);
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.n);
  }
}

export class Reader {
  private n = 0;
  constructor(private readonly buf: Uint8Array) {}
  get end(): boolean {
    return this.n >= this.buf.length;
  }
  u8(): number {
    if (this.end) throw new Error("truncated message");
    return this.buf[this.n++];
  }
  uint(): number {
    let v = 0;
    let scale = 1;
    for (;;) {
      const b = this.u8();
      v += (b & 127) * scale;
      if (v > Number.MAX_SAFE_INTEGER) throw new Error("integer too large");
      if (b < 128) return v;
      scale *= 128;
    }
  }
  str(): string {
    const len = this.uint();
    if (this.n + len > this.buf.length) throw new Error("truncated message");
    const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(this.buf.subarray(this.n, this.n + len));
    this.n += len;
    return s;
  }
  /** The next `len` bytes. */
  take(len: number): Uint8Array {
    if (this.n + len > this.buf.length) throw new Error("truncated message");
    const b = this.buf.subarray(this.n, this.n + len);
    this.n += len;
    return b;
  }
  rest(): Uint8Array {
    const r = this.buf.subarray(this.n);
    this.n = this.buf.length;
    return r;
  }
}

/** Does `b` continue the typing run that ends in `a`? */
function continuesInsert(a: InsertOp, b: Op): b is InsertOp {
  return (
    b.type === "ins" &&
    b.id[0] === a.id[0] &&
    b.id[1] === a.id[1] + 1 &&
    sameId(b.parent, a.id) &&
    b.side !== "L" &&
    (b.ts === undefined) === (a.ts === undefined) &&
    (b.ts === undefined || b.ts === a.ts! + 1)
  );
}

export function encodeOps(ops: readonly Op[]): Uint8Array {
  const w = new Writer();
  const index = new Map<string, number>();
  const ref = (r: string) => {
    if (!index.has(r)) index.set(r, index.size);
  };
  for (const op of ops) {
    ref(op.id[0]);
    if (op.type === "del") ref(op.target[0]);
    else if (op.parent) ref(op.parent[0]);
  }
  w.u8(VERSION);
  w.uint(index.size);
  for (const r of index.keys()) w.str(r);
  w.uint(ops.length);

  const lastSeq = new Map<string, number>();
  let i = 0;
  while (i < ops.length) {
    const op = ops[i];
    let j = i + 1;
    let flags = lastSeq.get(op.id[0]) === op.id[1] - 1 ? F_SEQ_CONTINUES : 0;
    const head = () => {
      w.u8(flags);
      w.uint(index.get(op.id[0])!);
      if (!(flags & F_SEQ_CONTINUES)) w.uint(op.id[1]);
    };
    if (op.type === "ins") {
      let text = op.ch;
      let prev = op;
      for (let next = ops[j]; j < ops.length && continuesInsert(prev, next); next = ops[++j]) {
        text += next.ch;
        prev = next;
      }
      if (op.side === "L") flags |= F_LEFT;
      if (op.ts !== undefined) flags |= F_TS;
      if (op.parent === null) flags |= F_ROOT;
      head();
      if (op.parent) {
        w.uint(index.get(op.parent[0])!);
        w.uint(op.parent[1]);
      }
      if (op.ts !== undefined) w.uint(op.ts);
      w.str(text);
    } else {
      const [r, seq] = op.target;
      let step = 0;
      for (; j < ops.length; j++) {
        const next = ops[j];
        const k = j - i;
        if (next.type !== "del" || next.id[0] !== op.id[0] || next.id[1] !== op.id[1] + k || next.target[0] !== r) break;
        if (k === 1) step = next.target[1] - seq;
        if (Math.abs(step) !== 1 || next.target[1] !== seq + k * step) break;
      }
      flags |= F_DELETE;
      if (step === -1 && j - i > 1) flags |= F_BACKWARD;
      head();
      w.uint(index.get(r)!);
      w.uint(seq);
      w.uint(j - i);
    }
    lastSeq.set(op.id[0], ops[j - 1].id[1]);
    i = j;
  }
  return w.done();
}

export function decodeOps(data: Uint8Array, maxOps = MAX_BATCH_OPS): Op[] {
  const r = new Reader(data);
  if (r.u8() !== VERSION) throw new Error("unsupported codec version");
  const replicas: string[] = [];
  const nReplicas = r.uint();
  for (let i = 0; i < nReplicas; i++) {
    const name = r.str();
    checkReplicaId(name);
    replicas.push(name);
  }
  const replica = () => {
    const name = replicas[r.uint()];
    if (name === undefined) throw new Error("bad replica index");
    return name;
  };
  const total = r.uint();
  if (total > maxOps) throw new Error("batch too large");
  const ops: Op[] = [];
  const lastSeq = new Map<string, number>();
  while (!r.end) {
    const flags = r.u8();
    const who = replica();
    let seq = flags & F_SEQ_CONTINUES ? (lastSeq.get(who) ?? 0) + 1 : r.uint();
    if (seq < 1) throw new Error("bad seq");
    if (flags & F_DELETE) {
      const target = replica();
      const first = r.uint();
      const count = r.uint();
      const step = flags & F_BACKWARD ? -1 : 1;
      if (count < 1 || ops.length + count > total) throw new Error("bad delete count");
      if (first < 1 || first + step * (count - 1) < 1) throw new Error("bad delete range");
      for (let k = 0; k < count; k++) ops.push({ type: "del", id: [who, seq++], target: [target, first + step * k] });
    } else {
      let parent: Id | null = flags & F_ROOT ? null : [replica(), r.uint()];
      let ts = flags & F_TS ? r.uint() : undefined;
      let left = (flags & F_LEFT) !== 0;
      if (left && parent === null) throw new Error("the root has no left children");
      const chars = toChars(r.str());
      if (chars.length < 1 || ops.length + chars.length > total) throw new Error("bad insert length");
      for (const ch of chars) {
        const id: Id = [who, seq++];
        if (ts !== undefined) ops.push({ type: "ins", id, ch, parent, ts: ts++ });
        else ops.push({ type: "ins", id, ch, parent, side: left ? "L" : "R" });
        parent = id;
        left = false;
      }
    }
    lastSeq.set(who, seq - 1);
  }
  if (ops.length !== total) throw new Error("op count mismatch");
  return ops;
}
