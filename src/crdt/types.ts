/**
 * Shared types for the sequence CRDTs.
 *
 * Every operation carries an `id = [replica, seq]` where `seq` counts the
 * operations made by that replica, starting at 1 and increasing by exactly 1.
 * That contiguity is what lets the sync layer summarise "everything I have
 * seen" as a version vector (replica -> highest seq).
 *
 * All positions and lengths are in Unicode code points, not UTF-16 units: one
 * element holds one code point, so an emoji can never be split in half.
 */

/** Operation / element identifier: [replica id, per-replica sequence number]. */
export type Id = readonly [string, number];

/** Which side of its parent a Fugue node hangs on. */
export type Side = "L" | "R";

/** Insert one character. Fields used depend on the algorithm. */
export interface InsertOp {
  type: "ins";
  id: Id;
  ch: string;
  /** Fugue: the tree parent (null = virtual root). RGA: the left origin. */
  parent: Id | null;
  /** Fugue only. */
  side?: Side;
  /** RGA only: Lamport timestamp used to order siblings. */
  ts?: number;
}

/** Delete (tombstone) one character, identified by its element id. */
export interface DeleteOp {
  type: "del";
  id: Id;
  target: Id;
}

export type Op = InsertOp | DeleteOp;

/**
 * A change to the visible text, in the same shape as Array.prototype.splice:
 * at `pos`, delete `del` characters and insert `ins`.
 * Returned by `apply` so an editor can update itself without re-rendering.
 */
export interface Patch {
  pos: number;
  del: number;
  ins: string;
}

/** Common interface implemented by FugueDoc and RgaDoc. */
export interface TextCrdt {
  readonly replica: string;
  /** Insert `text` so that it starts at visible index `index`. */
  localInsert(index: number, text: string): Op[];
  /** Delete `len` visible characters starting at `index`. */
  localDelete(index: number, len: number): Op[];
  /** True when every element this op refers to is already present. */
  isReady(op: Op): boolean;
  /** True when this op has already been applied (idempotence). */
  has(id: Id): boolean;
  /** Apply a causally-ready remote op; returns the visible change, if any. */
  apply(op: Op): Patch | null;
  text(): string;
  authorRuns(): { replica: string; text: string }[];
  readonly length: number;
  /** Total elements including tombstones. */
  readonly size: number;
}

export function idKey(id: Id): string {
  return id[0] + ":" + id[1];
}

/** Total order on ids: by replica id, then sequence number. */
export function compareId(a: Id, b: Id): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  return a[1] - b[1];
}

/**
 * Map from Id to T, stored as one array per replica indexed by seq. Sequence
 * numbers are dense, so this avoids building a string key per character.
 */
export class IdMap<T> {
  private readonly byReplica = new Map<string, T[]>();

  get(id: Id): T | undefined {
    return this.byReplica.get(id[0])?.[id[1]];
  }

  set(id: Id, value: T): void {
    let arr = this.byReplica.get(id[0]);
    if (!arr) this.byReplica.set(id[0], (arr = []));
    arr[id[1]] = value;
  }
}

/** Split into code points, replacing lone surrogates (not encodable as UTF-8). */
export function toChars(text: string): string[] {
  return Array.from(text.replace(/\p{Surrogate}/gu, "\uFFFD"));
}

export function checkReplicaId(replica: string): void {
  if (!/^[A-Za-z0-9-]{1,32}$/.test(replica)) throw new Error("replica id must be 1-32 letters, digits or '-'");
}

export function sameId(a: Id | null, b: Id | null): boolean {
  if (a === null || b === null) return a === b;
  return a[0] === b[0] && a[1] === b[1];
}
