import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { diff, shift, toUtf16 } from "../src/client/textdiff.js";

describe("textarea diff", () => {
  it("finds the single splice for typical edits", () => {
    expect(diff("hello", "hello!")).toEqual({ pos: 5, del: 0, ins: "!" });
    expect(diff("hello", "hllo")).toEqual({ pos: 1, del: 1, ins: "" });
    expect(diff("abc", "aXc")).toEqual({ pos: 1, del: 1, ins: "X" });
    expect(diff("a😀b", "ab")).toEqual({ pos: 1, del: 1, ins: "" });
  });

  it("applying the splice always reproduces the new text", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        const d = diff(a, b);
        const A = Array.from(a);
        A.splice(d.pos, d.del, ...Array.from(d.ins));
        expect(A.join("")).toBe(b);
      }),
    );
  });

  it("keeps a cursor in place across remote edits", () => {
    expect(shift(5, { pos: 0, del: 0, ins: "ab" })).toBe(7);
    expect(shift(5, { pos: 5, del: 0, ins: "ab" })).toBe(5);
    expect(shift(5, { pos: 3, del: 1, ins: "" })).toBe(4);
    expect(shift(5, { pos: 6, del: 1, ins: "" })).toBe(5);
    expect(toUtf16("😀a", 1)).toBe(2);
  });
});
