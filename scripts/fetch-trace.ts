/**
 * Download the real editing traces used by the benchmarks into data/traces/.
 *
 * Source: https://github.com/josephg/editing-traces (CC BY 4.0), the
 * `sequential_traces/ascii_only` variants, in which non-ASCII inserts are
 * replaced by '_' so that code-point offsets equal UTF-16 offsets (Yjs uses
 * UTF-16, this project uses code points; ASCII makes them agree).
 *
 * Usage: npm run data [-- name ...]
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const BASE = "https://raw.githubusercontent.com/josephg/editing-traces/master/sequential_traces/ascii_only/";
export const TRACES = ["automerge-paper", "seph-blog1", "sveltecomponent", "clownschool_flat", "friendsforever_flat"];
export const TRACE_DIR = join(process.cwd(), "data", "traces");

export async function fetchTrace(name: string): Promise<string> {
  const out = join(TRACE_DIR, `${name}.json`);
  if (existsSync(out)) return out;
  mkdirSync(TRACE_DIR, { recursive: true });
  const res = await fetch(`${BASE}${name}.json.gz`);
  if (!res.ok) throw new Error(`download of ${name} failed: HTTP ${res.status}`);
  const json = gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8");
  JSON.parse(json); // fail loudly on a truncated download
  writeFileSync(out, json);
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : TRACES;
  for (const n of names) console.log("ok", await fetchTrace(n));
}
