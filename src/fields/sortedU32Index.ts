import type { Field, FieldSection, ReaderContext } from "../types.ts";
import { U32Buffer } from "../growable.ts";

// Below this a comparator sort wins: three counting passes have to allocate
// their histogram and walk the data three times regardless of how little of it
// there is.
const RADIX_MIN_SIZE = 512;

/**
 * `keys` ascending with `values` alongside, ties in the order they were added —
 * what sorting the pairs by `(a, b) => a.key - b.key` with a stable sort
 * produces, without calling into JS once per comparison.
 *
 * LSD radix over 11 + 11 + 10 bits, moving the pairs themselves. This used to
 * sort a permutation and gather both columns through it afterwards: two more
 * arrays the size of the index, and a final pass of random reads over data that
 * no longer fits a cache. The first pass reads straight from the builder's own
 * buffers, so the only memory this takes is the two pairs of arrays it sorts
 * between — and one of those is what it returns. A pass whose digit is constant
 * (the top bits of a small key space, which is the usual case) is skipped.
 */
const sortPairsByKey = (
    keys: Uint32Array,
    values: Uint32Array,
    size: number,
): { keys: Uint32Array; values: Uint32Array } => {
    let fromKeys = keys;
    let fromValues = values;
    let toKeys: Uint32Array = new Uint32Array(size);
    let toValues: Uint32Array = new Uint32Array(size);
    let spareKeys: Uint32Array | null = null;
    let spareValues: Uint32Array | null = null;
    const counts = new Uint32Array(2048);

    for (let shift = 0; shift < 32; shift += 11) {
        const buckets = shift === 22 ? 1024 : 2048;
        const mask = buckets - 1;

        counts.fill(0, 0, buckets);
        for (let i = 0; i < size; i++) counts[(fromKeys[i] >>> shift) & mask]++;
        if (counts[(fromKeys[0] >>> shift) & mask] === size) continue;

        let running = 0;
        for (let b = 0; b < buckets; b++) {
            const count = counts[b];
            counts[b] = running;
            running += count;
        }

        for (let i = 0; i < size; i++) {
            const key = fromKeys[i];
            const slot = counts[(key >>> shift) & mask]++;
            toKeys[slot] = key;
            toValues[slot] = fromValues[i];
        }

        // The builder's buffers are only ever read: after the first pass the
        // sort ping-pongs between two pairs of its own.
        const doneKeys = toKeys;
        const doneValues = toValues;
        if (fromKeys === keys) {
            toKeys = spareKeys ?? (spareKeys = new Uint32Array(size));
            toValues = spareValues ?? (spareValues = new Uint32Array(size));
        } else {
            toKeys = fromKeys;
            toValues = fromValues;
        }
        fromKeys = doneKeys;
        fromValues = doneValues;
    }

    return { keys: fromKeys, values: fromValues };
};

export class SortedU32IndexBuilder {
    private readonly keys = new U32Buffer();
    private readonly values = new U32Buffer();
    /** Every key so far was no smaller than the one before it. */
    private ascending = true;
    private previous = 0;

    add(key: number, value: number) {
        // An index filled in key order — ids handed out as rows are written —
        // is already what `finalize` would produce. Knowing that costs one
        // comparison here and saves the whole sort there.
        const stored = key >>> 0;
        if (stored < this.previous) this.ascending = false;
        this.previous = stored;

        this.keys.push(stored);
        this.values.push(value);
    }

    finalize(): { keys: Uint32Array; values: Uint32Array } {
        const keys = this.keys.view;
        const values = this.values.view;
        const size = keys.length;

        if (this.ascending) return { keys, values };
        if (size >= RADIX_MIN_SIZE) return sortPairsByKey(keys, values, size);

        // Sorting a permutation keeps the pairs as two u32 columns throughout.
        // Sorting `{ key, value }` records meant one object per entry plus a
        // pointer array the same size again, all of it garbage afterwards.
        const order = new Uint32Array(size);
        for (let i = 0; i < size; i++) order[i] = i;
        order.sort((a, b) => keys[a] - keys[b] || a - b);

        const outKeys = new Uint32Array(size);
        const outValues = new Uint32Array(size);
        for (let i = 0; i < size; i++) {
            const from = order[i];
            outKeys[i] = keys[from];
            outValues[i] = values[from];
        }

        return { keys: outKeys, values: outValues };
    }
}

export class SortedU32IndexReader {
    constructor(
        private keys: Uint32Array,
        private values: Uint32Array,
    ) {}

    find(key: number): number | undefined {
        const keys = this.keys;
        let lo = 0;
        let hi = keys.length;

        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (keys[mid] < key) lo = mid + 1;
            else hi = mid;
        }

        if (lo < keys.length && keys[lo] === key) return this.values[lo];
        return undefined;
    }
}

class SortedU32IndexField implements Field<SortedU32IndexBuilder, SortedU32IndexReader> {
    sectionCount = 2;
    signature() {
        return "sortedU32Index";
    }
    createBuilder() {
        return new SortedU32IndexBuilder();
    }
    finalize(builder: SortedU32IndexBuilder): FieldSection[] {
        const { keys, values } = builder.finalize();
        return [{ data: keys }, { data: values }];
    }
    createReader(ctx: ReaderContext): SortedU32IndexReader {
        return new SortedU32IndexReader(ctx.view(0, Uint32Array), ctx.view(1, Uint32Array));
    }
}

export const sortedU32Index = () => new SortedU32IndexField();
