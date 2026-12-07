/** Text helpers for binding a textarea to the CRDT (all offsets in code points unless noted). */
import type { Patch } from "../crdt/types.js";

/** Code-point length of a JS string. */
export const cpLen = (s: string) => Array.from(s).length;
/** Code-point offset -> UTF-16 offset in `s`. */
export function toUtf16(s: string, cp: number): number {
  let i = 0;
  for (const ch of s) {
    if (cp-- <= 0) break;
    i += ch.length;
  }
  return i;
}

/** Smallest single splice turning `a` into `b`, in code points. */
export function diff(a: string, b: string): { pos: number; del: number; ins: string } {
  const A = Array.from(a);
  const B = Array.from(b);
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let s = 0;
  while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;
  return { pos: p, del: A.length - p - s, ins: B.slice(p, B.length - s).join("") };
}

/** Shift a cursor (code points) past a remote patch. */
export function shift(cursor: number, p: Patch): number {
  if (p.del > 0 && p.pos < cursor) cursor -= Math.min(p.del, cursor - p.pos);
  if (p.ins && p.pos < cursor) cursor += cpLen(p.ins);
  return cursor;
}
