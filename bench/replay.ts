/**
 * Replay real editing traces through each implementation.
 *
 * For every trace and implementation we measure:
 *   - local replay: apply every keystroke through the editing API (ms, ops/s);
 *   - remote merge: a fresh replica receives the whole history as one encoded
 *     update and integrates it (ms) - what a client joining late pays;
 *   - encoded size of the full history (bytes);
 *   - heap retained by the finished document (bytes, needs --expose-gc);
 *   - correctness: final text equals the trace's recorded endContent.
 *
 * Implementations: Fugue and RGA (this repo), Yjs 13 (an established, heavily
 * optimised CRDT library, used as the reference point), and a plain JS string
 * (no CRDT at all: the floor for local replay, cannot merge).
 */
import * as Y from "yjs";
import { encodeOps, decodeOps } from "../src/sync/codec.js";
import { Replica, type Algorithm } from "../src/sync/replica.js";
import { loadTrace, retainedBytes, round, time, type Trace } from "./lib.js";

export interface ReplayRow {
  trace: string;
  impl: string;
  patches: number;
  localMs: number;
  localOpsPerSec: number;
  remoteMs: number | null;
  encodedBytes: number | null;
  heapBytes: number | null;
  elements: number | null;
  correct: boolean;
}

function replayCrdt(t: Trace, alg: Algorithm): Replica {
  const r = new Replica("author", alg);
  for (const [pos, del, ins] of t.patches) {
    if (del > 0) r.delete(pos, del);
    if (ins.length > 0) r.insert(pos, ins);
  }
  return r;
}

function replayYjs(t: Trace): Y.Doc {
  const doc = new Y.Doc();
  const text = doc.getText("t");
  for (const [pos, del, ins] of t.patches) {
    doc.transact(() => {
      if (del > 0) text.delete(pos, del);
      if (ins.length > 0) text.insert(pos, ins);
    });
  }
  return doc;
}

function replayString(t: Trace): string {
  let s = "";
  for (const [pos, del, ins] of t.patches) s = s.slice(0, pos) + ins + s.slice(pos + del);
  return s;
}

export function benchTrace(t: Trace, reps: number): ReplayRow[] {
  const rows: ReplayRow[] = [];
  const n = t.patches.length;
  for (const alg of ["fugue", "rga"] as Algorithm[]) {
    const local = time(() => replayCrdt(t, alg), reps);
    const doc = local.result;
    const bytes = encodeOps(doc.deltaFor(new Map()));
    const remote = time(() => {
      const fresh = new Replica("reader", alg);
      fresh.receive(decodeOps(bytes, Infinity));
      return fresh;
    }, reps);
    rows.push({
      trace: t.name,
      impl: alg,
      patches: n,
      localMs: round(local.ms),
      localOpsPerSec: Math.round(n / (local.ms / 1000)),
      remoteMs: round(remote.ms),
      encodedBytes: bytes.length,
      heapBytes: retainedBytes(() => replayCrdt(t, alg)),
      elements: doc.doc.size,
      correct: doc.text() === t.endContent && remote.result.text() === t.endContent,
    });
  }
  {
    const local = time(() => replayYjs(t), reps);
    const update = Y.encodeStateAsUpdate(local.result);
    const remote = time(() => {
      const fresh = new Y.Doc();
      Y.applyUpdate(fresh, update);
      return fresh;
    }, reps);
    rows.push({
      trace: t.name,
      impl: "yjs",
      patches: n,
      localMs: round(local.ms),
      localOpsPerSec: Math.round(n / (local.ms / 1000)),
      remoteMs: round(remote.ms),
      encodedBytes: update.length,
      heapBytes: retainedBytes(() => replayYjs(t)),
      elements: null,
      correct:
        local.result.getText("t").toString() === t.endContent && remote.result.getText("t").toString() === t.endContent,
    });
  }
  {
    const local = time(() => replayString(t), reps);
    rows.push({
      trace: t.name,
      impl: "plain-string",
      patches: n,
      localMs: round(local.ms),
      localOpsPerSec: Math.round(n / (local.ms / 1000)),
      remoteMs: null,
      encodedBytes: null,
      heapBytes: null,
      elements: null,
      correct: local.result === t.endContent,
    });
  }
  return rows;
}

export async function runReplay(traces: string[], reps: number): Promise<ReplayRow[]> {
  const rows: ReplayRow[] = [];
  for (const name of traces) {
    const t = await loadTrace(name);
    const r = benchTrace(t, reps);
    for (const row of r) console.log(JSON.stringify(row));
    rows.push(...r);
  }
  return rows;
}
