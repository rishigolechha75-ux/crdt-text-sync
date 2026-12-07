/**
 * Browser client: two editor panes, each an independent replica with its own
 * WebSocket to the relay. A textarea edit is turned into CRDT ops by diffing
 * the old and new value; remote patches are applied to the textarea while
 * keeping the local cursor in place.
 */
import type { Patch } from "../crdt/types.js";
import { SyncClient, type SocketLike, type Status } from "../sync/client.js";
import { Replica, type Algorithm } from "../sync/replica.js";

const $ = <T extends Element>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;

/** Code-point length of a JS string. */
const cpLen = (s: string) => Array.from(s).length;
/** Code-point offset -> UTF-16 offset in `s`. */
function toUtf16(s: string, cp: number): number {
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
function shift(cursor: number, p: Patch): number {
  if (p.del > 0 && p.pos < cursor) cursor -= Math.min(p.del, cursor - p.pos);
  if (p.ins && p.pos < cursor) cursor += cpLen(p.ins);
  return cursor;
}

class Pane {
  readonly el: HTMLElement;
  readonly area: HTMLTextAreaElement;
  client!: SyncClient;
  private shown = "";

  constructor(readonly who: string, host: HTMLElement) {
    const tpl = $<HTMLTemplateElement>("#pane-tpl").content.cloneNode(true) as DocumentFragment;
    this.el = $<HTMLElement>(".pane", tpl);
    this.el.dataset.who = who;
    $<HTMLElement>(".who", this.el).textContent = who;
    this.area = $<HTMLTextAreaElement>("textarea", this.el);
    host.appendChild(this.el);
    this.area.addEventListener("input", () => this.onLocalInput());
    $<HTMLInputElement>(".online", this.el).addEventListener("change", (e) => {
      if ((e.target as HTMLInputElement).checked) this.client.connect();
      else this.client.disconnect();
    });
  }

  attach(doc: string, algorithm: Algorithm): void {
    this.client?.disconnect();
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/sync`;
    this.client = new SyncClient(new Replica(this.who, algorithm), doc, () => new WebSocket(url) as unknown as SocketLike, {
      onRemote: (patches) => this.onRemote(patches),
      onStatus: (s) => this.onStatus(s),
      onError: (reason) => console.warn(this.who, reason),
    });
    this.shown = "";
    this.area.value = "";
    this.render();
    this.setOnline(true);
  }

  setOnline(on: boolean): void {
    $<HTMLInputElement>(".online", this.el).checked = on;
    if (on) this.client.connect();
    else this.client.disconnect();
  }

  /** Type `text` one character at a time at code-point `pos`; backward keeps the cursor still. */
  typeAt(pos: number, text: string, backward: boolean): void {
    const chars = Array.from(text);
    if (backward) chars.reverse();
    chars.forEach((ch, k) => this.client.insert(backward ? pos : pos + k, ch));
    this.shown = this.client.replica.text();
    this.area.value = this.shown;
    this.render();
  }

  private onLocalInput(): void {
    const next = this.area.value;
    const d = diff(this.shown, next);
    if (d.del > 0) this.client.delete(d.pos, d.del);
    if (d.ins) this.client.insert(d.pos, d.ins);
    this.shown = this.client.replica.text();
    if (this.shown !== next) this.area.value = this.shown; // lone surrogates were replaced
    this.render();
  }

  private onRemote(patches: Patch[]): void {
    const v = this.area.value;
    let start = cpLen(v.slice(0, this.area.selectionStart));
    let end = cpLen(v.slice(0, this.area.selectionEnd));
    for (const p of patches) {
      start = shift(start, p);
      end = shift(end, p);
    }
    this.shown = this.client.replica.text();
    this.area.value = this.shown;
    if (document.activeElement === this.area) this.area.setSelectionRange(toUtf16(this.shown, start), toUtf16(this.shown, end));
    this.render();
  }

  private onStatus(s: Status): void {
    const st = $<HTMLElement>(".status", this.el);
    st.textContent = s;
    st.dataset.s = s;
    this.render();
  }

  render(): void {
    const box = $<HTMLElement>(".authors", this.el);
    box.textContent = "";
    for (const run of this.client.replica.doc.authorRuns()) {
      const span = document.createElement("span");
      span.dataset.r = run.replica;
      span.title = `written by ${run.replica}`;
      span.textContent = run.text;
      box.appendChild(span);
    }
    const r = this.client.replica;
    const runs = r.doc.authorRuns().length;
    $<HTMLElement>(".stats", this.el).textContent =
      `${r.doc.length} chars · ${r.doc.size - r.doc.length} tombstones · ${runs} author runs · ${this.client.bytesOut} B sent / ${this.client.bytesIn} B received`;
  }
}

const params = new URLSearchParams(location.search);
const baseDoc = (params.get("doc") ?? "demo-" + Math.random().toString(36).slice(2, 8)).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "demo";
const algSelect = $<HTMLSelectElement>("#algorithm");
algSelect.value = params.get("alg") === "rga" ? "rga" : "fugue";
const host = $<HTMLElement>("#panes");
const panes = [new Pane("alice", host), new Pane("bob", host)];
let generation = 0;

function start(): void {
  const alg = algSelect.value as Algorithm;
  const doc = `${baseDoc}-${alg}-${generation}`;
  $<HTMLElement>("#docname").textContent = doc;
  for (const p of panes) p.attach(doc, alg);
}

algSelect.addEventListener("change", () => {
  generation++;
  start();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await wait(10);
}

$<HTMLButtonElement>("#demo").addEventListener("click", async (e) => {
  const btn = e.target as HTMLButtonElement;
  btn.disabled = true;
  generation++;
  start();
  const [alice, bob] = panes;
  await until(() => panes.every((p) => p.client.status === "online"));
  alice.typeAt(0, "shopping list: ", false);
  await until(() => bob.client.replica.doc.length === 15);
  for (const p of panes) p.setOnline(false);
  await wait(150);
  alice.typeAt(15, "milk ", true);
  bob.typeAt(15, "eggs ", true);
  await wait(500);
  for (const p of panes) p.setOnline(true);
  btn.disabled = false;
});

const themeBtn = $<HTMLButtonElement>("#theme");
function applyTheme(t: string): void {
  document.documentElement.dataset.theme = t;
  themeBtn.textContent = t === "dark" ? "Light" : "Dark";
}
let theme = params.get("theme") ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
try {
  theme = params.get("theme") ?? localStorage.getItem("theme") ?? theme;
} catch {
  /* storage unavailable */
}
applyTheme(theme);
themeBtn.addEventListener("click", () => {
  theme = theme === "dark" ? "light" : "dark";
  applyTheme(theme);
  try {
    localStorage.setItem("theme", theme);
  } catch {
    /* storage unavailable */
  }
});

start();
