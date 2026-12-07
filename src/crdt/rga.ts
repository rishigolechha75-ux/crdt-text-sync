/**
 * RGA (Replicated Growable Array), the classic baseline sequence CRDT.
 *
 * Reference: Roh, Jeon, Kim & Lee, "Replicated abstract data types: Building
 * blocks for collaborative applications", JPDC 2011.
 *
 * Model: each inserted character records its left origin (the element right
 * before the cursor) and a Lamport timestamp. The document is a pre-order
 * traversal of the origin tree in which siblings are visited newest-first.
 * The standard linear integration is: start right after the origin and skip
 * every element whose (timestamp, replica) is greater than the new one;
 * this works because every descendant of a node has a larger timestamp than
 * the node itself.
 *
 * RGA converges, but it can interleave concurrent insertions made at the same
 * position when users type "backwards" (each new character placed before the
 * previous one): all those characters share one origin and are ordered purely
 * by timestamp. The interleaving benchmark measures exactly that.
 */
import { BlockList, authorRuns, type AuthorRun, type Block } from "./blocklist.js";
import {
  IdMap,
  checkReplicaId,
  idKey,
  toChars, type DeleteOp, type Id, type InsertOp, type Op, type Patch, type TextCrdt } from "./types.js";

interface RNode {
  id: Id;
  ts: number;
  ch: string;
  deleted: boolean;
  block: Block<RNode> | null;
}

/** True when a sorts after b in RGA's sibling order (newer first). */
function newer(a: RNode, ts: number, replica: string): boolean {
  if (a.ts !== ts) return a.ts > ts;
  return a.id[0] > replica;
}

export class RgaDoc implements TextCrdt {
  readonly replica: string;
  private seq = 0;
  private clock = 0;
  /** Every op seen: its element for inserts, null for deletes. */
  private readonly seen = new IdMap<RNode | null>();
  private readonly list: BlockList<RNode>;

  constructor(replica: string, maxBlock?: number) {
    checkReplicaId(replica);
    this.replica = replica;
    this.list = new BlockList<RNode>(maxBlock);
  }

  get length(): number {
    return this.list.visibleSize;
  }

  get size(): number {
    return this.list.size;
  }

  /** Visible text as runs of consecutive characters by the same author. */
  authorRuns(): AuthorRun[] {
    return authorRuns(this.list);
  }

  text(): string {
    let out = "";
    for (const b of this.list.blocks) for (const n of b.items) if (!n.deleted) out += n.ch;
    return out;
  }

  has(id: Id): boolean {
    return this.seen.get(id) !== undefined;
  }

  isReady(op: Op): boolean {
    if (op.type === "ins") return op.parent === null || !!this.seen.get(op.parent);
    return !!this.seen.get(op.target);
  }

  localInsert(index: number, text: string): Op[] {
    if (index < 0 || index > this.length) throw new RangeError(`insert index ${index} out of range`);
    const ops: Op[] = [];
    let origin: Id | null = index === 0 ? null : this.list.visibleAt(index - 1).id;
    for (const ch of toChars(text)) {
      const op: InsertOp = { type: "ins", id: [this.replica, ++this.seq], ch, parent: origin, ts: ++this.clock };
      this.integrate(op);
      ops.push(op);
      origin = op.id;
    }
    return ops;
  }

  localDelete(index: number, len: number): Op[] {
    if (index < 0 || len < 0 || index + len > this.length) throw new RangeError("delete range out of bounds");
    const targets: RNode[] = [];
    for (let i = 0; i < len; i++) targets.push(this.list.visibleAt(index + i));
    return targets.map((t) => {
      const op: DeleteOp = { type: "del", id: [this.replica, ++this.seq], target: t.id };
      this.list.markDeleted(t);
      this.seen.set(op.id, null);
      return op;
    });
  }

  apply(op: Op): Patch | null {
    if (this.has(op.id)) return null;
    if (!this.isReady(op)) throw new Error(`op ${idKey(op.id)} is not causally ready`);
    if (op.id[0] === this.replica && op.id[1] > this.seq) this.seq = op.id[1];
    if (op.type === "ins") {
      const node = this.integrate(op);
      return { pos: this.list.visibleIndexOf(node), del: 0, ins: op.ch };
    }
    this.seen.set(op.id, null);
    const target = this.seen.get(op.target)!;
    if (target.deleted) return null;
    const pos = this.list.visibleIndexOf(target);
    this.list.markDeleted(target);
    return { pos, del: 1, ins: "" };
  }

  private integrate(op: InsertOp): RNode {
    if (typeof op.ts !== "number") throw new Error("RGA insert needs a Lamport timestamp");
    if (op.ts > this.clock) this.clock = op.ts;
    const node: RNode = { id: op.id, ts: op.ts, ch: op.ch, deleted: false, block: null };
    const origin = op.parent === null ? null : this.seen.get(op.parent)!;
    // Skip over newer siblings (and their descendants).
    let prev: RNode | null = origin;
    let cur = origin === null ? this.list.first() : this.list.next(origin);
    while (cur !== null && newer(cur, op.ts, op.id[0])) {
      prev = cur;
      cur = this.list.next(cur);
    }
    if (prev === null) this.list.insertFirst(node);
    else this.list.insertAfter(prev, node);
    this.seen.set(op.id, node);
    return node;
  }
}
