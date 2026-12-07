/**
 * Convergence fuzzing: many random sessions (2-5 replicas, reordered,
 * duplicated and partially delivered batches) per algorithm. Reports how many
 * converged; any failure keeps its seed so it can be replayed.
 */
import type { Algorithm } from "../src/sync/replica.js";
import { converged, randomSession } from "./session.js";

export interface FuzzRow {
  algorithm: Algorithm;
  sessions: number;
  stepsPerSession: number;
  totalOps: number;
  totalDeliveries: number;
  converged: number;
  failingSeeds: number[];
}

export function runFuzz(sessions: number, steps: number): FuzzRow[] {
  return (["fugue", "rga"] as Algorithm[]).map((algorithm) => {
    const row: FuzzRow = { algorithm, sessions, stepsPerSession: steps, totalOps: 0, totalDeliveries: 0, converged: 0, failingSeeds: [] };
    for (let i = 0; i < sessions; i++) {
      const seed = 7919 * (i + 1);
      const res = randomSession(algorithm, seed, 2 + (i % 4), steps);
      row.totalOps += res.ops;
      row.totalDeliveries += res.deliveries;
      if (converged(res.replicas)) row.converged++;
      else row.failingSeeds.push(seed);
    }
    return row;
  });
}
