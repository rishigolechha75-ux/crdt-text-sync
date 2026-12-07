/**
 * Run every benchmark and write reports/*.json and reports/*.svg.
 *
 *   npm run bench            default (all five traces, 3 repetitions)
 *   QUICK=1 npm run bench    smoke run (one small trace, 1 repetition)
 *
 * Run with node --expose-gc (the npm script does) so heap numbers are filled in.
 */
import os from "node:os";
import { runAblation } from "./ablation.js";
import { runFuzz } from "./fuzz.js";
import { runInterleave } from "./interleave.js";
import { COLORS, barChart, hasGc, loadTrace, saveJson, saveSvg } from "./lib.js";
import { runNetwork } from "./network.js";
import { runReplay } from "./replay.js";
import { TRACES } from "../scripts/fetch-trace.js";

const quick = process.env.QUICK === "1";
const traces = quick ? ["friendsforever_flat"] : TRACES;
const reps = quick ? 1 : 3;

const env = {
  node: process.version,
  platform: `${os.platform()} ${os.arch()}`,
  cpu: os.cpus()[0]?.model ?? "unknown",
  heapMeasured: hasGc,
  quick,
  date: new Date().toISOString().slice(0, 10),
};

console.log("== replay");
const replay = await runReplay(traces, reps);
saveJson("replay.json", { env, reps, traceSource: "github.com/josephg/editing-traces (CC BY 4.0), ascii_only", rows: replay });
const impls = ["fugue", "rga", "yjs", "plain-string"];
const colorOf: Record<string, string> = { fugue: COLORS.fugue, rga: COLORS.rga, yjs: COLORS.yjs, "plain-string": COLORS.naive };
const pick = (impl: string, f: (r: (typeof replay)[number]) => number | null) =>
  traces.map((t) => {
    const row = replay.find((r) => r.trace === t && r.impl === impl);
    return row ? f(row) : null;
  });
saveSvg(
  "replay-local.svg",
  barChart({
    title: "Local replay of real editing traces (ms, lower is better)",
    unit: "ms",
    groups: traces,
    series: impls.map((i) => ({ name: i, color: colorOf[i], values: pick(i, (r) => r.localMs) })),
  }),
);
saveSvg(
  "replay-remote.svg",
  barChart({
    title: "Merge full history into a fresh replica (ms, lower is better)",
    unit: "ms",
    groups: traces,
    series: ["fugue", "rga", "yjs"].map((i) => ({ name: i, color: colorOf[i], values: pick(i, (r) => r.remoteMs) })),
  }),
);
if (hasGc) {
  saveSvg(
    "replay-heap.svg",
    barChart({
      title: "Heap retained by the finished document (MB, log scale)",
      unit: "MB",
      log: true,
      groups: traces,
      series: ["fugue", "rga", "yjs"].map((i) => ({
        name: i,
        color: colorOf[i],
        values: pick(i, (r) => (r.heapBytes === null ? null : Math.round(r.heapBytes / 1e4) / 100)),
      })),
    }),
  );
}

console.log("== interleaving");
const inter = runInterleave(quick ? 30 : 300);
saveJson("interleaving.json", { env, wordLength: 8, rows: inter });
const groups = inter.filter((r) => r.impl === "fugue").map((r) => `${r.style}, ${r.users} users`);
saveSvg(
  "interleaving.svg",
  barChart({
    title: "Concurrent words split apart (% of trials, lower is better)",
    unit: "%",
    groups,
    series: ["fugue", "rga", "yjs"].map((impl) => ({
      name: impl,
      color: colorOf[impl],
      values: inter.filter((r) => r.impl === impl).map((r) => r.interleavedPct),
    })),
  }),
);
console.table(inter);

console.log("== fuzz");
const fuzz = runFuzz(quick ? 50 : 1000, 150);
saveJson("fuzz.json", { env, rows: fuzz });
console.table(fuzz);

console.log("== block-size ablation");
const ablation = runAblation(await loadTrace(quick ? "friendsforever_flat" : "sveltecomponent"), reps);
saveJson("ablation.json", { env, rows: ablation });
console.table(ablation);

console.log("== network");
const network = [];
for (const alg of ["fugue", "rga"] as const) {
  for (const n of [2, 4, 8]) {
    const row = await runNetwork(alg, n, quick ? 20 : 200, quick ? 20 : 200);
    console.log(JSON.stringify(row));
    network.push(row);
  }
}
saveJson("network.json", { env, rows: network });
console.log("done");
