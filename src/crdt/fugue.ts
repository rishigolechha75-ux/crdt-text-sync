/**
 * Fugue: a tree-based sequence CRDT for collaborative text.
 *
 * Reference: Weidner & Kleppmann, "The Art of the Fugue: Minimizing
 * Interleaving in Collaborative Text Editing" (2023), arXiv:2305.00583.
 *
 * Model
 * -----
 * Every character ever inserted is a node in a tree. A node is either a
 * left child or a right child of its parent. The document is the in-order
 * traversal of the tree:
 *
 *     [left children's subtrees, sorted by id]  node  [right children's subtrees, sorted by id]
 *
 * Deleted characters stay in the tree as tombstones so concurrent edits that
 * reference them still have an anchor.
 *
 * Insert rule (local): to insert between neighbours `a` (left) and `b` (right,
 * the very next element in the full list, tombstones included):
 *   - if `a` has no right children, the new node becomes a right child of `a`;
 *   - otherwise it becomes a left child of `b` (which then has no left children).
 *
 * Because the tree is a deterministic function of the set of insert operations,
 * any two replicas that have applied the same set of ops (in any causal order)
 * hold the same tree, and therefore the same text. That is the convergence
 * argument; the tests check it by fuzzing delivery orders.
 *
 * Why this rule avoids interleaving: when a user types "abc" forwards, each
 * character is the right child of the previous one, so the word forms a single
 * chain that is traversed contiguously. When a user types backwards (cursor
 * stays put, each new char goes before the last), each character is the left
 * child of the previous one - again one chain. A concurrent user's chain hangs
 * off the same parent as a different sibling subtree, and subtrees are never
 * mixed, so the two words come out one after the other.
 *
 * Storage: nodes live both in the tree (for ordering decisions) and in a
 * BlockList (for fast index <-> node lookups). Integration converts a tree
 * position into a "insert before X" / "insert after Y" list operation.
 */
import { BlockList, authorRuns, type AuthorRun, type Block } from "./blocklist.js";
import {
  IdMap,
  checkReplicaId,
  compareId,
  idKey,
  toChars,
  type DeleteOp,
  type Id,
  type InsertOp,
  type Op,
  type Patch,
  type Side,
  type TextCrdt,
} from "./types.js";

interface FNode {
  id: Id | null; // null only for the virtual root
  ch: string;
  deleted: boolean;
  block: Block<FNode> | null;
  parent: FNode | null;
  side: Side;
  left: FNode[]; // left children sorted by id
  right: FNode[]; // right children sorted by id
}

function newNode(id: Id | null, ch: string, parent: FNode | null, side: Side): FNode {
  return { id, ch, deleted: false, block: null, parent, side, left: [], right: [] };
}

/** Index at which `id` should be inserted into an id-sorted sibling array. */
function sortedPos(siblings: FNode[], id: Id): number {
  let lo = 0;
  let hi = siblings.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareId(siblings[mid].id!, id) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class FugueDoc implements TextCrdt {
  readonly replica: string;
  private seq = 0;
  private readonly root: FNode = newNode(null, "", null, "R");
  /** Every op seen: its element for inserts, null for deletes. */
  private readonly seen = new IdMap<FNode | null>();
  private readonly list: BlockList<FNode>;

  constructor(replica: string, maxBlock?: number) {
    checkReplicaId(replica);
    this.replica = replica;
    this.list = new BlockList<FNode>(maxBlock);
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

  /** Raise the local sequence counter so new local ids never collide with ops already seen from this replica (e.g. after reloading from a log). */
  observeSeq(seq: number): void {
    if (seq > this.seq) this.seq = seq;
  }

  localInsert(index: number, text: string): Op[] {
    if (index < 0 || index > this.length) throw new RangeError(`insert index ${index} out of range`);
    const ops: Op[] = [];
    let left: FNode = index === 0 ? this.root : this.list.visibleAt(index - 1);
    for (const ch of toChars(text)) {
      const right = left === this.root ? this.list.first() : this.list.next(left);
      let op: InsertOp;
      const id: Id = [this.replica, ++this.seq];
      if (left.right.length === 0) {
        op = { type: "ins", id, ch, parent: left.id, side: "R" };
      } else {
        // `right` is the leftmost node of left's right subtree, so it has no left children.
        op = { type: "ins", id, ch, parent: right!.id, side: "L" };
      }
      this.integrate(op);
      ops.push(op);
      left = this.seen.get(id)!;
    }
    return ops;
  }

  localDelete(index: number, len: number): Op[] {
    if (index < 0 || len < 0 || index + len > this.length) throw new RangeError("delete range out of bounds");
    // Collect targets first: deleting shifts visible indices.
    const targets: FNode[] = [];
    for (let i = 0; i < len; i++) targets.push(this.list.visibleAt(index + i));
    const ops: Op[] = [];
    for (const t of targets) {
      const op: DeleteOp = { type: "del", id: [this.replica, ++this.seq], target: t.id! };
      this.list.markDeleted(t);
      this.seen.set(op.id, null);
      ops.push(op);
    }
    return ops;
  }

  apply(op: Op): Patch | null {
    if (this.has(op.id)) return null;
    if (!this.isReady(op)) throw new Error(`op ${idKey(op.id)} is not causally ready`);
    if (op.id[0] === this.replica) this.observeSeq(op.id[1]);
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

  /** Place a new node in the tree and in the list. */
  private integrate(op: InsertOp): FNode {
    if (op.side !== "L" && op.side !== "R") throw new Error("Fugue insert needs side L or R");
    if (op.parent === null && op.side === "L") throw new Error("the root has no left children");
    const parent = op.parent === null ? this.root : this.seen.get(op.parent)!;
    const node = newNode(op.id, op.ch, parent, op.side);
    const siblings = op.side === "L" ? parent.left : parent.right;
    const pos = sortedPos(siblings, op.id);
    const nextSibling = pos < siblings.length ? siblings[pos] : null;

    if (nextSibling) {
      // Goes right before the whole subtree of the next larger sibling.
      this.list.insertBefore(leftmost(nextSibling), node);
    } else if (op.side === "L") {
      // Largest left child: its subtree ends immediately before the parent.
      this.list.insertBefore(parent, node);
    } else {
      // Largest right child: goes after everything currently in parent's subtree.
      const anchor = rightmost(parent);
      if (anchor === this.root) this.list.insertFirst(node);
      else this.list.insertAfter(anchor, node);
    }
    siblings.splice(pos, 0, node);
    this.seen.set(op.id, node);
    return node;
  }

  /** Size diagnostics. */
  stats(): { nodes: number; tombstones: number; blocks: number } {
    return { nodes: this.list.size, tombstones: this.list.size - this.list.visibleSize, blocks: this.list.blocks.length };
  }
}

/** First node of `n`'s subtree in traversal order. */
function leftmost(n: FNode): FNode {
  while (n.left.length > 0) n = n.left[0];
  return n;
}

/** Last node of `n`'s subtree in traversal order. */
function rightmost(n: FNode): FNode {
  while (n.right.length > 0) n = n.right[n.right.length - 1];
  return n;
}
