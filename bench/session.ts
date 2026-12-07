/**
 * Random concurrent editing sessions over an adversarial network, used by the
 * convergence tests and the fuzz benchmark.
 *
 * Replicas edit at random; at random moments a replica receives a random
 * subset of another replica's ops, shuffled, partly duplicated, and passed
 * through the binary codec. At the end everyone exchanges deltas. A correct
 * CRDT + sync layer must leave every replica with identical text and no
 * parked ops.
 */
import { decodeOps, encodeOps } from "../src/sync/codec.js";
import { Replica, type Algorithm } from "../src/sync/replica.js";

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

export function shuffle<T>(xs: T[], r: () => number): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export interface SessionResult {
  replicas: Replica[];
  ops: number;
  deliveries: number;
}

export function randomSession(algorithm: Algorithm, seed: number, nReplicas: number, steps: number): SessionResult {
  const r = rng(seed);
  const reps = Array.from({ length: nReplicas }, (_, i) => new Replica("r" + i, algorithm));
  const chars = Array.from("abcdefgh😀");
  let deliveries = 0;
  for (let s = 0; s < steps; s++) {
    const rep = reps[Math.floor(r() * nReplicas)];
    const x = r();
    if (x < 0.45 || rep.doc.length === 0) {
      let text = "";
      for (let k = 1 + Math.floor(r() * 4); k > 0; k--) text += chars[Math.floor(r() * chars.length)];
      rep.insert(Math.floor(r() * (rep.doc.length + 1)), text);
    } else if (x < 0.65) {
      const pos = Math.floor(r() * rep.doc.length);
      rep.delete(pos, Math.min(1 + Math.floor(r() * 3), rep.doc.length - pos));
    } else {
      const from = reps[Math.floor(r() * nReplicas)];
      const all = from.deltaFor(new Map());
      const some = all.filter(() => r() < 0.5);
      const dup = some.filter(() => r() < 0.2);
      rep.receive(decodeOps(encodeOps(shuffle([...some, ...dup], r))));
      deliveries++;
    }
  }
  for (let round = 0; round < 2; round++) {
    for (const a of reps) for (const b of reps) if (a !== b) b.receive(shuffle(a.deltaFor(b.versionVector()), r));
  }
  let ops = 0;
  for (const rep of reps) ops += rep.log.seqOf(rep.replica);
  return { replicas: reps, ops, deliveries };
}

export function converged(reps: Replica[]): boolean {
  const t = reps[0].text();
  return reps.every((x) => x.text() === t && x.pendingCount === 0);
}
