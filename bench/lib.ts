/** Shared helpers for the benchmarks: trace loading, timing, heap size, SVG charts. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchTrace } from "../scripts/fetch-trace.js";

export type Patch = [number, number, string];
export interface Trace {
  name: string;
  patches: Patch[];
  endContent: string;
}

export async function loadTrace(name: string): Promise<Trace> {
  const t = JSON.parse(readFileSync(await fetchTrace(name), "utf8"));
  const patches: Patch[] = [];
  for (const txn of t.txns) for (const p of txn.patches) patches.push(p);
  return { name, patches, endContent: t.endContent };
}

export const REPORTS = process.env.REPORTS_DIR ?? join(process.cwd(), "reports");

export function saveJson(name: string, data: unknown): void {
  mkdirSync(REPORTS, { recursive: true });
  writeFileSync(join(REPORTS, name), JSON.stringify(data, null, 2) + "\n");
}

export function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

export function round(x: number, d = 2): number {
  const k = 10 ** d;
  return Math.round(x * k) / k;
}

/** Run `fn` `reps` times, return median wall time in ms and the last result. */
export function time<T>(fn: () => T, reps: number): { ms: number; result: T } {
  const ts: number[] = [];
  let result!: T;
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    result = fn();
    ts.push(performance.now() - t0);
  }
  return { ms: median(ts), result };
}

const gc = (globalThis as { gc?: () => void }).gc;
export const hasGc = typeof gc === "function";

/** Heap bytes retained by whatever `build` returns (needs node --expose-gc). */
export function retainedBytes(build: () => unknown): number | null {
  if (!gc) return null;
  gc();
  gc();
  const before = process.memoryUsage().heapUsed;
  const keep = build();
  gc();
  gc();
  const after = process.memoryUsage().heapUsed;
  void keep;
  if ((keep as { __never?: boolean })?.__never) console.log(keep);
  return Math.max(0, after - before);
}

/** Minimal grouped horizontal bar chart as standalone SVG (light and dark readable). */
export function barChart(opts: {
  title: string;
  unit: string;
  groups: string[];
  series: { name: string; color: string; values: (number | null)[] }[];
  log?: boolean;
}): string {
  const { title, unit, groups, series } = opts;
  const barH = 14;
  const gap = 4;
  const groupH = series.length * (barH + gap) + 14;
  const left = 150;
  const width = 760;
  const plotW = width - left - 90;
  const top = 50;
  const height = top + groups.length * groupH + 20;
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== null && v > 0));
  const max = Math.max(...all);
  const min = Math.min(...all);
  const scale = (v: number) =>
    opts.log ? (Math.log10(v / (min / 2)) / Math.log10(max / (min / 2))) * plotW : (v / max) * plotW;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="ui-sans-serif, system-ui, sans-serif" font-size="12">\n`;
  svg += `<rect width="100%" height="100%" fill="#fbfaf6"/>\n`;
  svg += `<text x="16" y="24" font-size="15" font-weight="600" fill="#1d2a28">${esc(title)}</text>\n`;
  let lx = 16;
  for (const s of series) {
    svg += `<rect x="${lx}" y="33" width="10" height="10" fill="${s.color}"/><text x="${lx + 14}" y="42" fill="#3b4a47">${esc(s.name)}</text>\n`;
    lx += 24 + s.name.length * 7;
  }
  groups.forEach((g, gi) => {
    const y0 = top + gi * groupH;
    svg += `<text x="${left - 8}" y="${y0 + (series.length * (barH + gap)) / 2 + 4}" text-anchor="end" fill="#1d2a28">${esc(g)}</text>\n`;
    series.forEach((s, si) => {
      const v = s.values[gi];
      const y = y0 + si * (barH + gap);
      if (v === null) {
        svg += `<text x="${left + 4}" y="${y + barH - 3}" fill="#8a948f">n/a</text>\n`;
        return;
      }
      const w = Math.max(1, scale(v));
      svg += `<rect x="${left}" y="${y}" width="${w.toFixed(1)}" height="${barH}" rx="2" fill="${s.color}"/>`;
      svg += `<text x="${left + w + 5}" y="${y + barH - 3}" fill="#3b4a47">${v.toLocaleString("en-US")} ${esc(unit)}</text>\n`;
    });
  });
  return svg + "</svg>\n";
}

export function saveSvg(name: string, svg: string): void {
  mkdirSync(REPORTS, { recursive: true });
  writeFileSync(join(REPORTS, name), svg);
}

/** Palette shared by charts and the UI. */
export const COLORS = { fugue: "#0f766e", rga: "#c2410c", yjs: "#6b7280", naive: "#a16207" };
