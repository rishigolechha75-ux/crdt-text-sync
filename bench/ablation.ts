/**
 * Block-size ablation for the BlockList storage (Fugue, local replay).
 * Block size 1e9 means one block: a plain array scanned linearly, i.e. the
 * naive storage a first CRDT implementation would use.
 */
import { FugueDoc } from "../src/crdt/fugue.js";
import { round, time, type Trace } from "./lib.js";

export interface AblationRow {
  trace: string;
  blockSize: number;
  localMs: number;
  correct: boolean;
}

export const BLOCK_SIZES = [16, 64, 256, 512, 1024, 4096, 1e9];

export function runAblation(t: Trace, reps: number): AblationRow[] {
  return BLOCK_SIZES.map((b) => {
    const r = time(() => {
      const d = new FugueDoc("a", b);
      for (const [pos, del, ins] of t.patches) {
        if (del > 0) d.localDelete(pos, del);
        if (ins.length > 0) d.localInsert(pos, ins);
      }
      return d;
    }, reps);
    return { trace: t.name, blockSize: b, localMs: round(r.ms), correct: r.result.text() === t.endContent };
  });
}
