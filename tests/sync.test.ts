import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { decodeOps, encodeOps } from "../src/sync/codec.js";
import { OpLog, dominates } from "../src/sync/oplog.js";
import { Replica, type Algorithm } from "../src/sync/replica.js";
import type { Op } from "../src/crdt/types.js";
import { randomSession } from "../bench/session.js";

function session(algorithm: Algorithm, seed: number, n: number, steps: number): Replica[] {
  return randomSession(algorithm, seed, n, steps).replicas;
}

describe.each(["fugue", "rga"] as Algorithm[])("%s convergence under reordering, duplication and loss", (alg) => {
  it("all replicas end with identical text and nothing pending", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** 31 }), fc.integer({ min: 2, max: 4 }), (seed, n) => {
        const reps = session(alg, seed, n, 120);
        const t = reps[0].text();
        for (const rep of reps) {
          expect(rep.text()).toBe(t);
          expect(rep.pendingCount).toBe(0);
          expect(dominates(rep.versionVector(), reps[0].versionVector())).toBe(true);
        }
      }),
      { numRuns: 150 },
    );
  });
});

describe("Replica", () => {
  it("parks ops that arrive before their dependencies and applies them later", () => {
    const a = new Replica("a");
    const b = new Replica("b");
    const ops = a.insert(0, "abc");
    expect(b.receive([ops[2], ops[1]])).toEqual([]);
    expect(b.pendingCount).toBe(2);
    const patches = b.receive([ops[0]]);
    expect(patches.map((p) => p.ins).join("")).toBe("abc");
    expect(b.text()).toBe("abc");
    expect(b.pendingCount).toBe(0);
  });

  it("deltaFor returns exactly what the other side lacks", () => {
    const a = new Replica("a");
    const b = new Replica("b");
    b.receive(a.insert(0, "xy"));
    a.insert(2, "z");
    const d = a.deltaFor(b.versionVector());
    expect(d.length).toBe(1);
    b.receive(d);
    expect(b.text()).toBe("xyz");
  });
});

describe("OpLog", () => {
  it("rejects gaps", () => {
    const log = new OpLog();
    expect(() => log.append({ type: "del", id: ["a", 2], target: ["a", 1] })).toThrow(/out-of-order/);
  });
});

describe("codec", () => {
  it("round-trips Fugue and RGA sessions exactly", () => {
    for (const alg of ["fugue", "rga"] as Algorithm[]) {
      const reps = session(alg, 7, 3, 200);
      const ops = reps[0].deltaFor(new Map());
      expect(decodeOps(encodeOps(ops))).toEqual(ops);
    }
  });

  it("stores a typing run as its UTF-8 text plus a small header", () => {
    const a = new Replica("alice");
    const ops = a.insert(0, "the quick brown fox jumps over the lazy dog");
    ops.push(...a.delete(4, 6));
    const bytes = encodeOps(ops);
    expect(bytes.length).toBeLessThanOrEqual(43 + 25);
    expect(decodeOps(bytes)).toEqual(ops);
  });

  it("encodes an empty batch", () => {
    expect(decodeOps(encodeOps([]))).toEqual([]);
  });

  it("never crashes on arbitrary bytes: either decodes or throws an Error", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        try {
          const ops: Op[] = decodeOps(bytes);
          expect(Array.isArray(ops)).toBe(true);
        } catch (e) {
          expect(e).toBeInstanceOf(Error);
        }
      }),
      { numRuns: 2000 },
    );
  });

  it("refuses a frame that claims a huge batch", () => {
    const w = [1, 1, 1, 97, 0xff, 0xff, 0xff, 0x7f];
    expect(() => decodeOps(new Uint8Array(w))).toThrow(/too large/);
  });
});
