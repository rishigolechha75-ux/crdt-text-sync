import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { decodeOps, encodeOps } from "../src/sync/codec.js";
import { OpLog, dominates } from "../src/sync/oplog.js";
import { Replica, type Algorithm } from "../src/sync/replica.js";
import type { Op } from "../src/crdt/types.js";

/** Deterministic PRNG so failures can be replayed from the seed fast-check prints. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

function shuffle<T>(xs: T[], r: () => number): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Random concurrent session over an adversarial network; returns the replicas after full sync. */
function session(algorithm: Algorithm, seed: number, nReplicas: number, steps: number): Replica[] {
  const r = rng(seed);
  const reps = Array.from({ length: nReplicas }, (_, i) => new Replica("r" + i, algorithm));
  const alphabet = "abcdefgh😀";
  for (let s = 0; s < steps; s++) {
    const rep = reps[Math.floor(r() * nReplicas)];
    const x = r();
    if (x < 0.45 || rep.doc.length === 0) {
      const chars = Array.from(alphabet);
      let text = "";
      for (let k = 1 + Math.floor(r() * 4); k > 0; k--) text += chars[Math.floor(r() * chars.length)];
      rep.insert(Math.floor(r() * (rep.doc.length + 1)), text);
    } else if (x < 0.65) {
      const pos = Math.floor(r() * rep.doc.length);
      rep.delete(pos, Math.min(1 + Math.floor(r() * 3), rep.doc.length - pos));
    } else {
      // Deliver a random, shuffled, partly duplicated slice of another replica's ops, through the codec.
      const from = reps[Math.floor(r() * nReplicas)];
      const all = from.deltaFor(new Map());
      const some = all.filter(() => r() < 0.5);
      const dup = some.filter(() => r() < 0.2);
      const wire = shuffle([...some, ...dup], r);
      rep.receive(decodeOps(encodeOps(wire)));
    }
  }
  for (let round = 0; round < 2; round++) {
    for (const a of reps) for (const b of reps) if (a !== b) b.receive(shuffle(a.deltaFor(b.versionVector()), r));
  }
  return reps;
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
