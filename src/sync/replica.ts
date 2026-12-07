/**
 * Replica: a CRDT document plus everything needed to sync it over an
 * unreliable network.
 *
 * Guarantees provided to the CRDT:
 *   - each op is applied at most once (duplicates are dropped);
 *   - ops from one replica are applied in seq order;
 *   - an op is applied only after the elements it references exist
 *     (insert parent / delete target).
 * Ops that arrive early are parked in `waiting` until they become ready, so the
 * network may reorder, duplicate or batch messages freely.
 */
import { FugueDoc } from "../crdt/fugue.js";
import { RgaDoc } from "../crdt/rga.js";
import { idKey, type Op, type Patch, type TextCrdt } from "../crdt/types.js";
import { OpLog, type VersionVector } from "./oplog.js";

export type Algorithm = "fugue" | "rga";

export function createDoc(algorithm: Algorithm, replica: string): TextCrdt {
  return algorithm === "fugue" ? new FugueDoc(replica) : new RgaDoc(replica);
}

export class Replica {
  readonly doc: TextCrdt;
  readonly log = new OpLog();
  /** Early ops, filed under the id of one op each is waiting for. */
  private readonly waiting = new Map<string, Map<string, Op>>();

  constructor(
    readonly replica: string,
    readonly algorithm: Algorithm = "fugue",
  ) {
    this.doc = createDoc(algorithm, replica);
  }

  text(): string {
    return this.doc.text();
  }

  get pendingCount(): number {
    let n = 0;
    for (const m of this.waiting.values()) n += m.size;
    return n;
  }

  versionVector(): VersionVector {
    return this.log.versionVector();
  }

  /** Ops the holder of `vv` is missing. */
  deltaFor(vv: VersionVector): Op[] {
    return this.log.since(vv);
  }

  insert(index: number, text: string): Op[] {
    const ops = this.doc.localInsert(index, text);
    for (const op of ops) this.log.append(op);
    return ops;
  }

  delete(index: number, len: number): Op[] {
    const ops = this.doc.localDelete(index, len);
    for (const op of ops) this.log.append(op);
    return ops;
  }

  /**
   * Receive ops from anywhere, in any order, possibly duplicated.
   * Returns the visible patches in the order they were applied.
   */
  receive(ops: Iterable<Op>): Patch[] {
    const patches: Patch[] = [];
    for (const first of ops) {
      const stack: Op[] = [first];
      while (stack.length > 0) {
        const op = stack.pop()!;
        if (this.log.hasOp(op)) continue;
        const blocker = this.missingDependency(op);
        if (blocker !== null) {
          this.park(blocker, op);
          continue;
        }
        const patch = this.doc.apply(op);
        this.log.append(op);
        if (patch) patches.push(patch);
        // Wake only the ops that were waiting for this one.
        const key = idKey(op.id);
        const woken = this.waiting.get(key);
        if (woken) {
          this.waiting.delete(key);
          stack.push(...woken.values());
        }
      }
    }
    return patches;
  }

  /** Key of one op that must be applied before `op`, or null if it is ready. */
  private missingDependency(op: Op): string | null {
    if (!this.log.isNext(op)) return idKey([op.id[0], op.id[1] - 1]);
    if (this.doc.isReady(op)) return null;
    return idKey(op.type === "ins" ? op.parent! : op.target);
  }

  private park(blocker: string, op: Op): void {
    let m = this.waiting.get(blocker);
    if (!m) this.waiting.set(blocker, (m = new Map()));
    m.set(idKey(op.id), op);
  }
}
