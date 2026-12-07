/**
 * BlockList: an ordered list of elements (including tombstones) split into
 * fixed-capacity blocks, each of which caches how many of its elements are
 * still visible.
 *
 * Why: a CRDT document needs two lookups on every edit:
 *   1. visible index -> element   (local edits come from the editor as indices)
 *   2. element -> visible index   (remote edits must be reported to the editor)
 * A plain array makes (1) O(n) because tombstones have to be skipped one by
 * one. With blocks of size ~B, both lookups cost O(n/B + B), The effect of B is measured in
 * the block-size ablation (reports/). A balanced order-statistic tree would give O(log n); blocks are
 * simpler to explain and have good cache behaviour in practice.
 */

export interface Item<T> {
  deleted: boolean;
  block: Block<T> | null;
}

export class Block<T> {
  items: T[] = [];
  visible = 0;
}

export const DEFAULT_BLOCK = 512;

export class BlockList<T extends Item<T>> {
  blocks: Block<T>[] = [new Block<T>()];
  size = 0;
  visibleSize = 0;

  constructor(private readonly maxBlock = DEFAULT_BLOCK) {}

  /** Insert `item` as the first element of the whole list. */
  insertFirst(item: T): void {
    this.insertInto(this.blocks[0], 0, item);
  }

  /** Insert `item` immediately before `ref`. */
  insertBefore(ref: T, item: T): void {
    const block = ref.block!;
    this.insertInto(block, block.items.indexOf(ref), item);
  }

  /** Insert `item` immediately after `ref`. */
  insertAfter(ref: T, item: T): void {
    const block = ref.block!;
    this.insertInto(block, block.items.indexOf(ref) + 1, item);
  }

  private insertInto(block: Block<T>, pos: number, item: T): void {
    block.items.splice(pos, 0, item);
    item.block = block;
    this.size++;
    if (!item.deleted) {
      block.visible++;
      this.visibleSize++;
    }
    if (block.items.length > this.maxBlock) this.split(block);
  }

  private split(block: Block<T>): void {
    const half = block.items.length >> 1;
    const fresh = new Block<T>();
    fresh.items = block.items.splice(half);
    for (const it of fresh.items) {
      it.block = fresh;
      if (!it.deleted) fresh.visible++;
    }
    block.visible -= fresh.visible;
    this.blocks.splice(this.blocks.indexOf(block) + 1, 0, fresh);
  }

  /** Mark an element deleted. Returns false if it already was. */
  markDeleted(item: T): boolean {
    if (item.deleted) return false;
    item.deleted = true;
    item.block!.visible--;
    this.visibleSize--;
    return true;
  }

  /** The element that is the `index`-th visible one (0-based). */
  visibleAt(index: number): T {
    if (index < 0 || index >= this.visibleSize) {
      throw new RangeError(`visible index ${index} out of range 0..${this.visibleSize - 1}`);
    }
    let remaining = index;
    for (const b of this.blocks) {
      if (remaining < b.visible) {
        for (const it of b.items) {
          if (!it.deleted) {
            if (remaining === 0) return it;
            remaining--;
          }
        }
      }
      remaining -= b.visible;
    }
    throw new Error("unreachable: visible counts are inconsistent");
  }

  /** Number of visible elements strictly before `item`. */
  visibleIndexOf(item: T): number {
    const block = item.block!;
    let idx = 0;
    for (const b of this.blocks) {
      if (b === block) break;
      idx += b.visible;
    }
    for (const it of block.items) {
      if (it === item) return idx;
      if (!it.deleted) idx++;
    }
    throw new Error("item not found in its block");
  }

  /** The element after `item` in list order (tombstones included), or null. */
  next(item: T): T | null {
    const block = item.block!;
    const pos = block.items.indexOf(item);
    if (pos + 1 < block.items.length) return block.items[pos + 1];
    let bi = this.blocks.indexOf(block) + 1;
    while (bi < this.blocks.length) {
      if (this.blocks[bi].items.length > 0) return this.blocks[bi].items[0];
      bi++;
    }
    return null;
  }

  /** First element of the list (tombstones included), or null. */
  first(): T | null {
    for (const b of this.blocks) if (b.items.length > 0) return b.items[0];
    return null;
  }

  *[Symbol.iterator](): IterableIterator<T> {
    for (const b of this.blocks) yield* b.items;
  }
}

export interface AuthorRun {
  replica: string;
  text: string;
}

/** Group visible characters into maximal runs written by one replica. */
export function authorRuns<T extends Item<T> & { id: readonly [string, number] | null; ch: string }>(
  list: BlockList<T>,
): AuthorRun[] {
  const runs: AuthorRun[] = [];
  for (const it of list) {
    if (it.deleted) continue;
    const last = runs[runs.length - 1];
    if (last && last.replica === it.id![0]) last.text += it.ch;
    else runs.push({ replica: it.id![0], text: it.ch });
  }
  return runs;
}
