# Walkthrough

A study guide for this project: what problem it solves, how the pieces fit, why each design choice was made, and what you should be able to explain in an interview.

## 1. The problem

Several people edit the same text at once, possibly offline, over a network that can delay, reorder or duplicate messages. Every replica must end up with the same text (convergence), each user's own edits must be preserved (intention), and nobody should have to wait for a central lock before typing (low latency).

Two families of solutions exist:

- **Operational Transformation (OT)**, used by Google Docs: a server orders operations and transforms each one against the concurrent ones before applying it. Correct transformation functions are notoriously hard, and offline editing needs a long transform chain.
- **CRDTs (Conflict-free Replicated Data Types)**: give every character a unique, permanent identity and define the order of characters from those identities alone. Any replica that has seen the same set of operations computes the same document, regardless of the order it saw them in. No transformation and no central ordering are needed; the server can be a dumb relay.

This project implements the CRDT approach end to end and measures it.

## 2. Architecture and data flow

```
Browser pane (one per user)                         Server
-------------------------------------------         ------------------------------
textarea --input--> diff(old,new) = splice           WebSocket /sync
  -> Replica.insert/delete                            Relay.onMessage
     -> FugueDoc.localInsert -> ops [id=r:seq]          HELLO   -> WELCOME(vv, delta)
     -> OpLog.append                                    OPS     -> validate each op
  -> SyncClient: encodeMessage(OPS) ----frame---->              -> OpLog.append
                                                                -> forward to other peers
<----frame---- OPS from relay                                   -> append to file (optional)
  -> decodeOps -> Replica.receive
     -> park ops whose dependency is missing
     -> doc.apply(op) -> Patch {pos, del, ins}
  -> textarea.value updated, cursor shifted
```

Reconnect after being offline is one round trip: the client sends its version vector in HELLO, the server replies with its own vector plus everything the client lacks, and the client uploads everything the server lacks (computed with `deltaFor(serverVV)`). There is no outbox to manage; the op log is the outbox.

## 3. File-by-file tour

| File | What it does |
|---|---|
| `src/crdt/types.ts` | `Id = [replica, seq]`, op types, the `TextCrdt` interface both CRDTs implement, `IdMap` (array per replica indexed by seq, avoids building string keys per character), code-point splitting. |
| `src/crdt/blocklist.ts` | Ordered list of all elements (including tombstones) in blocks with cached visible counts. Gives index <-> element lookups in O(n/B + B). |
| `src/crdt/fugue.ts` | The Fugue tree CRDT. `localInsert` picks parent and side; `integrate` places the node in the tree (sorted siblings) and in the BlockList; `apply` handles remote ops. |
| `src/crdt/rga.ts` | RGA baseline: left origin + Lamport timestamp, linear integration that skips newer siblings. |
| `src/sync/oplog.ts` | Stores ops per replica; version vector; `since(vv)` returns the missing ops in append (causal) order. |
| `src/sync/replica.ts` | Wraps a CRDT with exactly-once, causally ready delivery. Ops that arrive early are parked under the id of one op they wait for and woken when it arrives. |
| `src/sync/codec.ts` | Binary batch format with LEB128 varints, run-length typing runs and delete ranges, strict validation on decode. |
| `src/sync/protocol.ts` | HELLO / WELCOME / OPS / ERROR frames. |
| `src/sync/client.ts` | `SyncClient`: connection state machine on top of any WebSocket-like object; works in the browser and in Node tests. |
| `src/server/relay.ts` | Socket-independent server logic: per-document op logs, validation, fan-out, persistence. |
| `src/server/main.ts` | HTTP static files, `/healthz`, WebSocket upgrade with a 4 MB frame limit. |
| `src/client/main.ts`, `textdiff.ts` | The two-pane editor, textarea diffing, cursor preservation, interleaving demo. |
| `bench/*.ts` | Replay of real traces, interleaving, fuzzing, block-size ablation, network sync. `run-all.ts` writes `reports/`. |
| `tests/*.ts` | Unit, property-based (fast-check) and WebSocket integration tests. |

## 4. Key design decisions and trade-offs

1. **Fugue as the main algorithm, RGA as the baseline.** RGA (2011) is the classic and the easiest to explain, but interleaves concurrent backward typing. Fugue (2023) fixes that with a tree whose in-order traversal keeps each user's run contiguous. Alternatives: YATA (Yjs), Logoot/LSEQ (dense fractional positions, which can grow without bound), Treedoc, Peritext for rich text. Building both lets the benchmark show the anomaly rather than just describe it.
2. **Per-character elements.** Simplest correct model and easy to test. Cost: memory (about 580 bytes per element for Fugue on the longest trace). Production systems (Yjs, diamond-types, Automerge 2) store runs of characters typed together as one item and split them on demand.
3. **BlockList instead of a balanced tree.** A B-tree or order-statistic tree gives O(log n); blocks give O(sqrt n)-like cost with far less code and good cache behaviour. The ablation shows 46x over a plain array on a 94k-element document.
4. **Contiguous per-replica sequence numbers.** Makes version vectors exact and deltas trivial, and lets the relay validate ops with two integer comparisons. Cost: a replica id must never be reused by two concurrent sessions; the demo uses fixed names per document generation, a real deployment would use random ids.
5. **Relay that does not understand text.** The server only checks ordering and dependency existence, so it is cheap and algorithm-agnostic, and a malformed client cannot corrupt the stored history for others. Cost: it cannot compact history or serve a snapshot.
6. **Binary codec with validation at the trust boundary.** JSON would be 5-10x larger. Every decoded field is checked, batch size is capped, and random bytes are fuzzed to make sure decoding only ever returns ops or throws an `Error`.
7. **Code points, not UTF-16 units.** An emoji is one element, so a remote edit can never split a surrogate pair. The textarea uses UTF-16, so `textdiff.ts` converts at the edge.

## 5. How the evaluation works and how to read it

- **Replay** (`bench/replay.ts`): real keystroke traces from Joseph Gentle's editing-traces repository. Each patch `[pos, del, ins]` is applied in order; the final text must equal the recorded `endContent` (it did, for every implementation and trace). Local time measures the editing path; remote time measures decoding and integrating the full history in a fresh replica; heap is measured around forced GCs.
- **Interleaving** (`bench/interleave.ts`): users type distinct capital letters, so the number of runs in the merged text counts how many pieces the words were split into. k runs is perfect.
- **Fuzzing** (`bench/session.ts`, `bench/fuzz.ts`): random edits plus random partial, shuffled, duplicated delivery through the codec; a final exchange; then all replicas must have identical text and no parked ops.
- **Network** (`bench/network.ts`): real `ws` clients and the real server on localhost.

Reading the results: Fugue removes interleaving completely in all tested scenarios, matching Yjs, while RGA splits backward-typed words in 100% of trials. Local editing speed is competitive with Yjs. The weak spot is memory and late-join merge time, both caused by the per-character representation; that is the first thing to improve.

## 6. Likely interview questions

1. **What makes a CRDT converge?** The document is a deterministic function of the set of operations applied, and every operation can be applied in any causal order with the same result. Here the Fugue tree depends only on the set of inserts (parent, side, id), and siblings are sorted by id.
2. **Why do deleted characters stay as tombstones?** A concurrent insert may reference the deleted character as its parent or origin. Removing it would leave that insert without an anchor.
3. **What is interleaving and why does RGA suffer from it?** Characters from two concurrently typed words get mixed. In RGA, backward typing gives every character the same left origin, so ordering falls back to timestamps, which alternate between the two users.
4. **Why does Fugue avoid it?** Each user's run forms one chain in the tree (right children when typing forward, left children when typing backward), and concurrent chains are separate sibling subtrees traversed one after the other.
5. **What is causal delivery and how is it implemented here?** An op is applied only after every op it depends on. The replica checks the previous seq from the same replica and the referenced element; if missing, the op is parked under that id and retried when it arrives.
6. **What is a version vector?** A map from replica id to the highest contiguous seq seen. Comparing vectors tells two peers exactly what each is missing.
7. **CRDT vs OT?** OT transforms operations against concurrent ones and usually needs a central server to order them; CRDTs make operations commute by construction and need no ordering, at the cost of metadata per element.
8. **How does the server stay safe against a malicious client?** Size-limited frames, a validating decoder with a batch cap, and the relay accepts an op only if it is the next seq from its replica and its dependency exists. Anything else gets an ERROR and the connection is closed.
9. **Why is remote merge slower than Yjs?** Yjs integrates whole runs as single items and skips GC'd content; this implementation integrates one character at a time with an object allocation each.
10. **How would you reduce memory?** Run-length encode elements (store "hello" as one node with a length and split on insert-in-middle), store ids implicitly as (replica, start seq), and garbage-collect tombstones once all replicas have acknowledged them.
11. **What is the complexity of an insert?** Locating the index in the BlockList is O(n/B + B); Fugue additionally does a binary search among siblings and walks to the leftmost/rightmost node of a subtree.
12. **How does offline editing work?** Local ops go into the log regardless of connection. On reconnect, HELLO/WELCOME exchange vectors and each side sends what the other lacks.
13. **What happens if two users delete the same character?** Both deletes are applied; the second finds the target already a tombstone and produces no visible change.
14. **How do you test a CRDT?** Property-based tests: random concurrent sessions with adversarial delivery, then assert identical state. Plus a sequential oracle (a plain string) for single-user correctness.
15. **Why ASCII traces in the benchmark?** Yjs indexes in UTF-16 units and this project in code points; ASCII makes both see the same positions, so the comparison is fair.

## 7. Further study

- Weidner and Kleppmann, *The Art of the Fugue: Minimizing Interleaving in Collaborative Text Editing* (2023): https://arxiv.org/abs/2305.00583
- Roh et al., *Replicated abstract data types: Building blocks for collaborative applications* (JPDC 2011), the RGA paper.
- Shapiro et al., *Conflict-free Replicated Data Types* (2011): https://inria.hal.science/inria-00609399
- Nicolaescu et al., *Near Real-Time Peer-to-Peer Shared Editing on Extensible Data Types* (YATA, the algorithm behind Yjs): https://www.researchgate.net/publication/310212186
- Joseph Gentle, *5000x faster CRDTs: An Adventure in Optimization*: https://josephg.com/blog/crdts-go-brrr/
- Kleppmann et al., *Interleaving anomalies in collaborative text editors* (PaPoC 2019): https://martin.kleppmann.com/papers/interleaving-papoc19.pdf
- Editing traces used here: https://github.com/josephg/editing-traces
