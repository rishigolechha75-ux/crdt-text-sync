import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { FugueDoc } from "../src/crdt/fugue.js";
import { RgaDoc } from "../src/crdt/rga.js";
import { BlockList } from "../src/crdt/blocklist.js";
import type { Op, TextCrdt } from "../src/crdt/types.js";

const makers: [string, (r: string, b?: number) => TextCrdt][] = [
  ["fugue", (r, b) => new FugueDoc(r, b)],
  ["rga", (r, b) => new RgaDoc(r, b)],
];

describe.each(makers)("%s local editing", (_name, make) => {
  it("inserts and deletes like a string", () => {
    const d = make("a");
    d.localInsert(0, "hello");
    d.localInsert(5, " world");
    d.localInsert(0, ">");
    d.localDelete(1, 5);
    expect(d.text()).toBe("> world");
    expect(d.length).toBe(7);
    expect(d.size).toBe(12);
  });

  it("matches a plain string under random edits with tiny blocks", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.boolean(), fc.nat(), fc.nat(5), fc.string({ minLength: 1, maxLength: 4 })), { maxLength: 60 }),
        (edits) => {
          const d = make("a", 4);
          let ref: string[] = [];
          for (const [isIns, p, n, s] of edits) {
            if (isIns || ref.length === 0) {
              const pos = p % (ref.length + 1);
              d.localInsert(pos, s);
              ref.splice(pos, 0, ...Array.from(s.replace(/\p{Surrogate}/gu, "�")));
            } else {
              const pos = p % ref.length;
              const len = Math.min(n, ref.length - pos);
              d.localDelete(pos, len);
              ref.splice(pos, len);
            }
          }
          expect(d.text()).toBe(ref.join(""));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("treats an emoji as one character", () => {
    const d = make("a");
    d.localInsert(0, "a😀b");
    expect(d.length).toBe(3);
    d.localDelete(1, 1);
    expect(d.text()).toBe("ab");
  });

  it("rejects out-of-range edits and bad replica ids", () => {
    const d = make("a");
    expect(() => d.localInsert(1, "x")).toThrow(RangeError);
    expect(() => d.localDelete(0, 1)).toThrow(RangeError);
    expect(() => make("bad id!")).toThrow();
  });

  it("is idempotent and reports patches for remote ops", () => {
    const a = make("a");
    const b = make("b");
    const ops = a.localInsert(0, "hi");
    expect(b.apply(ops[0])).toEqual({ pos: 0, del: 0, ins: "h" });
    expect(b.apply(ops[0])).toBeNull();
    expect(b.apply(ops[1])).toEqual({ pos: 1, del: 0, ins: "i" });
    const del = a.localDelete(0, 1);
    expect(b.apply(del[0])).toEqual({ pos: 0, del: 1, ins: "" });
    expect(b.text()).toBe("i");
  });

  it("refuses ops whose dependencies are missing", () => {
    const a = make("a");
    const b = make("b");
    const ops = a.localInsert(0, "xy");
    expect(b.isReady(ops[1])).toBe(false);
    expect(() => b.apply(ops[1])).toThrow(/causally ready/);
  });

  it("deleting the same character concurrently is harmless", () => {
    const a = make("a");
    const b = make("b");
    for (const op of a.localInsert(0, "abc")) b.apply(op);
    const da = a.localDelete(1, 1);
    const db = b.localDelete(1, 1);
    expect(a.apply(db[0])).toBeNull();
    expect(b.apply(da[0])).toBeNull();
    expect(a.text()).toBe("ac");
    expect(b.text()).toBe("ac");
  });
});

/** Two users type a word concurrently at the same spot, backwards (cursor fixed). */
function typeBackwards(d: TextCrdt, pos: number, word: string): Op[] {
  const ops: Op[] = [];
  for (const ch of Array.from(word).reverse()) ops.push(...d.localInsert(pos, ch));
  return ops;
}

describe("interleaving", () => {
  it("Fugue keeps concurrent backward-typed words apart; RGA interleaves them", () => {
    const run = (make: (r: string) => TextCrdt) => {
      const a = make("alice");
      const b = make("bob");
      const base = a.localInsert(0, "[]");
      for (const op of base) b.apply(op);
      const oa = typeBackwards(a, 1, "milk");
      const ob = typeBackwards(b, 1, "eggs");
      for (const op of ob) a.apply(op);
      for (const op of oa) b.apply(op);
      expect(a.text()).toBe(b.text());
      return a.text();
    };
    const fugue = run((r) => new FugueDoc(r));
    expect(["[milkeggs]", "[eggsmilk]"]).toContain(fugue);
    const rga = run((r) => new RgaDoc(r));
    expect(["[milkeggs]", "[eggsmilk]"]).not.toContain(rga);
  });
});

describe("BlockList", () => {
  it("keeps visible counts consistent across splits", () => {
    type It = { deleted: boolean; block: any; v: number };
    const l = new BlockList<It>(3);
    const items: It[] = [];
    let prev: It | null = null;
    for (let v = 0; v < 20; v++) {
      const it: It = { deleted: false, block: null, v };
      if (prev) l.insertAfter(prev, it);
      else l.insertFirst(it);
      items.push(it);
      prev = it;
    }
    expect(l.blocks.length).toBeGreaterThan(5);
    l.markDeleted(items[4]);
    expect(l.markDeleted(items[4])).toBe(false);
    expect(l.visibleSize).toBe(19);
    expect(l.visibleAt(4).v).toBe(5);
    expect(l.visibleIndexOf(items[10])).toBe(9);
    expect(l.next(items[19])).toBeNull();
    expect(() => l.visibleAt(19)).toThrow(RangeError);
  });
});
