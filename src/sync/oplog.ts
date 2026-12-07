/**
 * OpLog: storage of operations plus a version vector.
 *
 * A version vector maps replica id -> highest contiguous seq stored. Because
 * every replica numbers its own ops 1, 2, 3, ... with no gaps, "I have
 * everything up to seq n from replica r" is a complete description of what has
 * been seen, and `since(vv)` is exactly the set of ops the other side lacks.
 *
 * The log does not interpret ops; it is used both by clients (wrapped by
 * Replica) and by the relay server, which never needs to understand text.
 */
import type { Op } from "../crdt/types.js";

/** A Map rather than an object: replica ids come from the network. */
export type VersionVector = Map<string, number>;

interface Entry {
  op: Op;
  /** Position in this log's append order, which is a causal order. */
  at: number;
}

export class OpLog {
  private readonly byReplica = new Map<string, Entry[]>();
  count = 0;

  /** Highest contiguous seq stored for `replica` (0 if none). */
  seqOf(replica: string): number {
    return this.byReplica.get(replica)?.length ?? 0;
  }

  /** True if `op` is the next one expected from its replica. */
  isNext(op: Op): boolean {
    return op.id[1] === this.seqOf(op.id[0]) + 1;
  }

  /** True if `op` is already stored. */
  hasOp(op: Op): boolean {
    return op.id[1] <= this.seqOf(op.id[0]);
  }

  /** Append an op that `isNext`. */
  append(op: Op): void {
    if (!this.isNext(op)) throw new Error(`out-of-order append for ${op.id[0]}:${op.id[1]}`);
    let arr = this.byReplica.get(op.id[0]);
    if (!arr) this.byReplica.set(op.id[0], (arr = []));
    arr.push({ op, at: this.count++ });
  }

  versionVector(): VersionVector {
    const vv: VersionVector = new Map();
    for (const [r, ops] of this.byReplica) vv.set(r, ops.length);
    return vv;
  }

  /** Every stored op the holder of `vv` has not seen, in append (causal) order. */
  since(vv: VersionVector): Op[] {
    const out: Entry[] = [];
    for (const [r, ops] of this.byReplica) {
      for (let i = vv.get(r) ?? 0; i < ops.length; i++) out.push(ops[i]);
    }
    return out.sort((a, b) => a.at - b.at).map((e) => e.op);
  }
}

/** True if a has seen everything b has seen. */
export function dominates(a: VersionVector, b: VersionVector): boolean {
  for (const [r, s] of b) if ((a.get(r) ?? 0) < s) return false;
  return true;
}
