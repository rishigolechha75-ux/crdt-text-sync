/**
 * Interleaving benchmark.
 *
 * k users are offline at the same time and each types an 8-character word at
 * the same position of a shared document. After they sync, a good result keeps
 * every word contiguous (k runs); an interleaving result mixes characters from
 * different words ("mielgkgs"), which no user intended.
 *
 * Two typing styles:
 *   forward  - normal typing, the cursor advances after each character;
 *   backward - the cursor stays put and each character goes before the last
 *              one (e.g. typing in front of a word, or some IMEs);
 *   random   - each character goes at a random offset inside the user's own
 *              word so far (editing within the word while writing it).
 *
 * Each user types a distinct letter, so runs can be counted from the merged
 * text alone, identically for every implementation. Replica ids are random per
 * trial because tie-breaking depends on them.
 */
import * as Y from "yjs";
import { FugueDoc } from "../src/crdt/fugue.js";
import { RgaDoc } from "../src/crdt/rga.js";
import type { Op, TextCrdt } from "../src/crdt/types.js";
import { rng } from "./session.js";
import { round } from "./lib.js";

const WORD = 8;
const BASE = "the quick brown fox jumps over the lazy dog.";
// Base text is lower-case so that every upper-case letter belongs to a user.

type Style = "forward" | "backward" | "random";

function letters(i: number): string {
  return String.fromCharCode(65 + i);
}

/** Count maximal runs of user letters in the merged text. */
function runs(text: string): number {
  let n = 0;
  let prev = "";
  for (const ch of text) {
    const isUser = ch >= "A" && ch <= "Z";
    if (isUser && ch !== prev) n++;
    prev = isUser ? ch : "";
  }
  return n;
}

function typeInto(insert: (pos: number, ch: string) => void, pos: number, ch: string, style: Style, r: () => number): void {
  for (let k = 0; k < WORD; k++) {
    const off = style === "forward" ? k : style === "backward" ? 0 : Math.floor(r() * (k + 1));
    insert(pos + off, ch);
  }
}

function mergeOurs(make: (r: string) => TextCrdt, ids: string[], pos: number, style: Style, seed: number): string {
  const r = rng(seed);
  const base = make("base");
  const baseOps = base.localInsert(0, BASE);
  const docs = ids.map((id) => {
    const d = make(id);
    for (const op of baseOps) d.apply(op);
    return d;
  });
  const ops: Op[][] = docs.map((d, i) => {
    const out: Op[] = [];
    typeInto((p, ch) => out.push(...d.localInsert(p, ch)), pos, letters(i), style, r);
    return out;
  });
  const target = docs[0];
  for (let i = 1; i < docs.length; i++) for (const op of ops[i]) target.apply(op);
  return target.text();
}

function mergeYjs(clientIds: number[], pos: number, style: Style, seed: number): string {
  const r = rng(seed);
  const base = new Y.Doc();
  base.clientID = 1;
  base.getText("t").insert(0, BASE);
  const baseUpdate = Y.encodeStateAsUpdate(base);
  const docs = clientIds.map((id, i) => {
    const d = new Y.Doc();
    d.clientID = id;
    Y.applyUpdate(d, baseUpdate);
    typeInto((p, ch) => d.getText("t").insert(p, ch), pos, letters(i), style, r);
    return d;
  });
  for (let i = 1; i < docs.length; i++) Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(docs[i]));
  return docs[0].getText("t").toString();
}

export interface InterleaveRow {
  impl: string;
  style: Style;
  users: number;
  trials: number;
  /** Mean number of runs; k is perfect. */
  meanRuns: number;
  /** Share of trials in which at least one word was split. */
  interleavedPct: number;
}

export function runInterleave(trials: number): InterleaveRow[] {
  const rows: InterleaveRow[] = [];
  for (const style of ["forward", "backward", "random"] as Style[]) {
    for (const k of [2, 3, 4]) {
      const totals: Record<string, { runs: number; bad: number }> = {
        fugue: { runs: 0, bad: 0 },
        rga: { runs: 0, bad: 0 },
        yjs: { runs: 0, bad: 0 },
      };
      const r = rng(1000 * k + style.length);
      for (let t = 0; t < trials; t++) {
        const pos = Math.floor(r() * (BASE.length + 1));
        const ids = Array.from({ length: k }, (_, i) => "u" + Math.floor(r() * 1e9).toString(36) + i);
        const yids = Array.from({ length: k }, (_, i) => 2 + i + Math.floor(r() * 1e8) * 8);
        const seed = 1 + Math.floor(r() * 1e9);
        const results: Record<string, string> = {
          fugue: mergeOurs((id) => new FugueDoc(id), ids, pos, style, seed),
          rga: mergeOurs((id) => new RgaDoc(id), ids, pos, style, seed),
          yjs: mergeYjs(yids, pos, style, seed),
        };
        for (const [impl, text] of Object.entries(results)) {
          const n = runs(text);
          totals[impl].runs += n;
          if (n > k) totals[impl].bad++;
        }
      }
      for (const [impl, v] of Object.entries(totals)) {
        rows.push({ impl, style, users: k, trials, meanRuns: round(v.runs / trials, 2), interleavedPct: round((100 * v.bad) / trials, 1) });
      }
    }
  }
  return rows;
}
