# crdt-text-sync

Collaborative plain-text editing built from scratch in TypeScript: two sequence CRDTs (Fugue and RGA), a causal-delivery sync layer with a compact binary codec, a WebSocket relay server, and a two-pane browser editor that works offline and merges on reconnect.

The evaluation replays five real keystroke-level editing traces (up to 259,778 edits), compares against [Yjs](https://github.com/yjs/yjs) and a plain JavaScript string, measures interleaving of concurrent edits, fuzzes convergence under reordered, duplicated and partially delivered messages, and times end-to-end sync over real WebSockets.

![Fugue keeps concurrent words intact (dark mode)](docs/demo-fugue-dark.jpg)

## Key results

All numbers come from `reports/*.json` (one full run of `npm run bench`, Node v22.18.0, Apple M5, median of 3 repetitions). Traces: [josephg/editing-traces](https://github.com/josephg/editing-traces), `ascii_only` variants, CC BY 4.0.

**Interleaving** (`reports/interleaving.json`): k users are offline and each types an 8-character word at the same position, then sync. Share of 300 trials per row in which at least one word ended up split:

| Typing style | Users | Fugue | RGA | Yjs |
|---|---|---|---|---|
| forward | 2 / 3 / 4 | 0% / 0% / 0% | 0% / 0% / 0% | 0% / 0% / 0% |
| backward (cursor held still) | 2 / 3 / 4 | 0% / 0% / 0% | 100% / 100% / 100% | 0% / 0% / 0% |
| random offsets inside own word | 2 / 3 / 4 | 0% / 0% / 0% | 87.7% / 98.3% / 99.7% | 0% / 0% / 0% |

With backward typing RGA produces 16, 24 and 32 runs for 2, 3 and 4 users (every character alternates); Fugue and Yjs produce the ideal 2, 3 and 4.

**Convergence fuzzing** (`reports/fuzz.json`): 1,000 random sessions per algorithm (2 to 5 replicas, 150 steps each, batches shuffled, 20% duplicated, about half dropped until the final exchange, all through the binary codec). Fugue: 1000/1000 converged over 229,293 ops. RGA: 1000/1000 over 228,709 ops.

**Replaying real traces** (`reports/replay.json`). Local = applying every keystroke through the editing API. Remote = a fresh replica decodes and integrates the whole history (what a late joiner pays). Heap = bytes retained by the finished document. Every implementation reproduced every trace's final text exactly.

| Trace (edits) | Impl | Local ms | Remote ms | Encoded bytes | Heap MB |
|---|---|---|---|---|---|
| automerge-paper (259,778) | Fugue | 172.19 | 158.72 | 276,584 | 105.89 |
| | RGA | 150.68 | 151.23 | 294,911 | 62.11 |
| | Yjs | 843.61 | 12.14 | 311,035 | 3.50 |
| | plain string | 916.29 | - | - | - |
| seph-blog1 (137,993) | Fugue | 331.04 | 340.8 | 388,977 | 133.29 |
| | RGA | 223.26 | 229.73 | 420,454 | 82.29 |
| | Yjs | 230.94 | 10.44 | 338,286 | 4.23 |
| | plain string | 170.51 | - | - | - |
| sveltecomponent (19,749) | Fugue | 55.55 | 82.8 | 163,701 | 60.13 |
| | RGA | 46.21 | 84.05 | 173,968 | 37.54 |
| | Yjs | 46.52 | 5.5 | 98,060 | 1.26 |
| | plain string | 6.03 | - | - | - |
| clownschool_flat (23,182) | Fugue | 17.24 | 22.32 | 54,278 | 11.91 |
| | RGA | 14.59 | 21.99 | 63,849 | 6.45 |
| | Yjs | 36.5 | 3.82 | 93,319 | 1.31 |
| | plain string | 8.45 | - | - | - |
| friendsforever_flat (26,078) | Fugue | 20.66 | 17.15 | 50,588 | 12.47 |
| | RGA | 14.38 | 16.94 | 58,220 | 6.75 |
| | Yjs | 47.86 | 5.91 | 81,477 | 0.20 |
| | plain string | 9.71 | - | - | - |

How to read it honestly:

- Local replay: Fugue is faster than Yjs on 3 of 5 traces (4.9x on automerge-paper) and slower on seph-blog1 and sveltecomponent, which delete large ranges. The plain string is a floor, not a competitor: it cannot merge.
- Remote merge and memory are where Yjs is far ahead: 13x faster to merge automerge-paper and about 30x less heap. Yjs stores runs of characters typed together as one item and garbage-collects deleted content; this project stores one object per character ever typed, tombstones included. That is the main limitation, see below.
- Encoded size is close to Yjs on the long traces (276,584 vs 311,035 bytes on automerge-paper) because the codec stores typing runs as plain UTF-8 and delete sweeps as ranges. It keeps deleted text, which Yjs drops, so it is larger on the delete-heavy traces (seph-blog1 and sveltecomponent).

**Storage ablation** (`reports/ablation.json`, Fugue local replay of sveltecomponent, 93,984 elements):

| Block size | 16 | 64 | 256 | 512 (default) | 1024 | 4096 | one block (plain array) |
|---|---|---|---|---|---|---|---|
| ms | 249.12 | 67 | 43.43 | 66.43 | 76.58 | 274.64 | 3073.01 |

Blocked storage is 46x faster than a single array scanned linearly on this trace. 256 was the best size here; the default stays 512 because it was chosen before this run and the difference is within the trace-to-trace variation.

**Sync over real WebSockets** (`reports/network.json`, localhost, 200 rounds; in each round every client inserts one character concurrently and the round ends when all replicas hold identical text; then each client makes 200 edits offline and reconnects):

| Algorithm | Clients | Round p50 ms | Round p99 ms | Wire bytes per op | Offline catch-up ms |
|---|---|---|---|---|---|
| Fugue | 2 | 0.097 | 0.582 | 16.1 | 2.46 |
| Fugue | 4 | 0.223 | 1.061 | 16.8 | 9.52 |
| Fugue | 8 | 0.52 | 2.509 | 17.2 | 24.78 |
| RGA | 2 | 0.055 | 0.224 | 17.2 | 2.25 |
| RGA | 4 | 0.151 | 0.724 | 18 | 5.33 |
| RGA | 8 | 0.535 | 2.33 | 18.5 | 22.31 |

All 12 network runs converged. Localhost removes network latency, so these numbers measure protocol and processing overhead only.

Charts: `reports/replay-local.svg`, `reports/replay-remote.svg`, `reports/replay-heap.svg`, `reports/interleaving.svg`.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    TA[textarea] -- diff to splice --> SC[SyncClient]
    SC -- patches --> TA
    SC --> R[Replica]
    R --> D[FugueDoc / RgaDoc]
    D --> BL[BlockList]
    R --> L[OpLog + version vector]
  end
  SC <-- "binary frames: HELLO / WELCOME / OPS" --> WS
  subgraph Server
    WS[WebSocket /sync] --> RL[Relay]
    RL --> SL[OpLog per doc]
    RL -. optional .-> F[(append-only file)]
  end
```

```
keystroke -> diff(old, new) -> localInsert/localDelete -> ops (id = replica:seq)
          -> OpLog.append -> encodeOps -> WebSocket -> Relay validates
          -> other clients: decodeOps -> Replica.receive (park until ready)
          -> doc.apply -> Patch {pos, del, ins} -> textarea + cursor shift
```

## How it works

- **Ids and version vectors.** Every op gets `id = [replica, seq]` with `seq` counting 1, 2, 3 per replica. Because there are no gaps, "everything I have seen" is a map replica -> highest seq, and the delta for a peer is exactly the ops above its vector.
- **Fugue** (`src/crdt/fugue.ts`). Each character is a node in a tree, a left or right child of an existing node, and the text is the in-order traversal. Insert between `a` and `b`: become a right child of `a` if it has none, otherwise a left child of `b`. Concurrent words become separate sibling subtrees that are never mixed, which is why they do not interleave in either typing direction.
- **RGA** (`src/crdt/rga.ts`). Each character records its left neighbour and a Lamport timestamp; siblings are ordered newest first. Backward typing gives every character the same left neighbour, so concurrent words are ordered purely by timestamp and alternate.
- **BlockList** (`src/crdt/blocklist.ts`). Elements, tombstones included, live in blocks of at most 512 with a cached visible count, so index -> element and element -> index both cost O(n/B + B).
- **Replica** (`src/sync/replica.ts`). Gives the CRDT exactly-once, causally ready delivery: duplicates are dropped, early ops are parked under the id they wait for and woken when it arrives.
- **Codec** (`src/sync/codec.ts`). LEB128 varints, a replica table per batch, typing runs stored as one string, delete sweeps as ranges. Decoding validates everything and caps batch size; it is fuzzed with random bytes.
- **Relay** (`src/server/relay.ts`). Stores an OpLog per document without ever building text. It accepts an op only if it is the next one from its replica and its parent or target is already stored, so every stored log is causally closed. Optional append-only persistence survives a torn final record.

## Tech stack

TypeScript 5.6, Node 22, `ws` 8 for WebSockets, esbuild for the browser bundle, Vitest and fast-check for tests, Yjs 13 as the reference library in the benchmarks. No runtime dependencies besides `ws`.

## Setup, run, test

```bash
npm ci
npm test                 # 36 tests: unit, property-based, WebSocket integration
npm run typecheck
npm start                # builds the client, serves http://localhost:8787
npm run data             # downloads the five traces into data/traces/ (about 2 MB gzipped)
npm run bench            # full evaluation, writes reports/ (a few minutes)
QUICK=1 npm run bench    # smoke run on one small trace
```

`DATA_DIR=./data/docs npm start` persists documents across restarts. `GET /healthz` returns relay statistics.

In the editor, untick "online" on one pane, type in both, tick it again. "Run interleaving demo" reproduces the backward-typing case; switch the algorithm to RGA to see the words mix:

![RGA interleaves concurrent backward typing (light mode)](docs/demo-rga-light.jpg)

## Project structure

```
src/crdt/       types.ts, blocklist.ts, fugue.ts, rga.ts     the CRDTs
src/sync/       oplog.ts, replica.ts, codec.ts, protocol.ts, client.ts
src/server/     relay.ts (protocol logic), main.ts (HTTP + WebSocket)
src/client/     main.ts (two-pane editor), textdiff.ts
public/         index.html, style.css (app.js is built)
bench/          replay, interleave, fuzz, ablation, network, run-all
scripts/        fetch-trace.ts
tests/          crdt, sync, server, textdiff
reports/        benchmark output (JSON + SVG)
```

## Limitations

- **Memory.** One JavaScript object per character ever typed (plus its op in the log): about 580 bytes per element for Fugue on automerge-paper versus a few bytes for Yjs. A production version would store runs of consecutive characters as one node, as Yjs and diamond-types do.
- **No garbage collection** of tombstones or deleted text, and the relay keeps full history in memory.
- **No authentication or access control** on the relay; anyone who can reach it can edit any document.
- **Plain text only**: no rich text, no cursors or presence of other users.
- The benchmarks use the ASCII variants of the traces so that Yjs (UTF-16 offsets) and this project (code-point offsets) see identical positions. Network numbers are localhost only.
- Heap numbers come from `process.memoryUsage()` around forced GCs and are approximate, especially for small documents.

## License

MIT for the code. The editing traces are by Joseph Gentle and contributors, CC BY 4.0, and are downloaded at runtime rather than stored here.
