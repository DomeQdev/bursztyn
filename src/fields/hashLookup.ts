import type { Field, FieldSection, ReaderContext } from "../types.ts";
import { hashPair, hashState, hashString } from "../hash.ts";
import { U32Buffer } from "../growable.ts";

// Slots per block of the cache-local build below, and the table size it starts
// to pay at. A block's three columns are 48 KB, so placing its entries never
// leaves L2; under about two million slots the whole table is cached anyway and
// the extra pass only costs.
const BLOCK_BITS = 12;
const BLOCK_SLOTS = 1 << BLOCK_BITS;
const BLOCKED_MIN_CAPACITY = 1 << 21;

export interface HashTable {
    keysLow: Uint32Array;
    keysHigh: Uint32Array;
    values: Uint32Array;
}

/**
 * Open-addressed table over three parallel u32 columns. Entries arrive as
 * struct-of-arrays rather than an array of `{hashLow, hashHigh, value}` records:
 * a million keys used to mean a million short-lived objects before a single byte
 * was written.
 */
export const buildHashTable = (keys: { lo: Uint32Array; hi: Uint32Array; values: Uint32Array }): HashTable => {
    const size = keys.lo.length;
    if (size === 0) {
        return {
            keysLow: new Uint32Array(0),
            keysHigh: new Uint32Array(0),
            values: new Uint32Array(0),
        };
    }

    const capacity = 1 << (32 - Math.clz32(Math.ceil(size * 1.5)));
    const table: HashTable = {
        keysLow: new Uint32Array(capacity),
        keysHigh: new Uint32Array(capacity),
        values: new Uint32Array(capacity),
    };

    if (capacity < BLOCKED_MIN_CAPACITY || !insertByBlock(keys, table)) insertInOrder(keys, table);
    return table;
};

const insertInOrder = (
    keys: { lo: Uint32Array; hi: Uint32Array; values: Uint32Array },
    { keysLow, keysHigh, values }: HashTable,
): void => {
    const size = keys.lo.length;
    const mask = keysLow.length - 1;

    for (let i = 0; i < size; i++) {
        let hashLow = keys.lo[i];
        const hashHigh = keys.hi[i];
        if (hashLow === 0 && hashHigh === 0) hashLow = 1;

        let slot = hashLow & mask;
        while (keysLow[slot] !== 0 || keysHigh[slot] !== 0) {
            slot = (slot + 1) & mask;
        }
        keysLow[slot] = hashLow;
        keysHigh[slot] = hashHigh;
        values[slot] = keys.values[i];
    }
};

/**
 * The same table, built without a cache miss per column per key.
 *
 * Inserting in arrival order sends every key to a random slot of three arrays
 * that do not fit in any cache — three misses a key, about 75 ns on a table of
 * a few million. Here the keys are first dealt into the 4096-slot block their
 * home slot falls in, parked at the front of that block *inside the output
 * arrays*, and each block is then laid out on its own: lifted into a scratch
 * the size of one block, cleared, and re-inserted by ordinary linear probing.
 * Everything a block touches is cache resident, the scratch is 48 KB however
 * large the table is, and the build takes a little over half the time.
 *
 * Blocks are placed last to first, so a probe that runs off the end of its
 * block lands in one that is already final rather than among parked keys. A
 * probe that runs off the end of the *table* would wrap into block 0, which is
 * not final yet, so those few keys wait and go in once everything else has.
 *
 * The slots come out arranged differently from an in-order build, and every
 * lookup answers the same: a table built by insertion alone is valid in any
 * order, and two entries under one key share a home slot — hence a block —
 * and keep their arrival order within it, so the first one added still wins.
 *
 * Returns false, having written nothing, when some block would be dealt more
 * keys than it has slots. That takes a hash clustered beyond anything this
 * library produces today, and the in-order build copes with it.
 */
const insertByBlock = (
    keys: { lo: Uint32Array; hi: Uint32Array; values: Uint32Array },
    { keysLow, keysHigh, values }: HashTable,
): boolean => {
    const { lo, hi, values: source } = keys;
    const size = lo.length;
    const capacity = keysLow.length;
    const mask = capacity - 1;
    const blocks = capacity >>> BLOCK_BITS;

    const counts = new Uint32Array(blocks);
    for (let i = 0; i < size; i++) {
        let hashLow = lo[i];
        if (hashLow === 0 && hi[i] === 0) hashLow = 1;
        counts[(hashLow & mask) >>> BLOCK_BITS]++;
    }

    const fill = new Uint32Array(blocks);
    for (let b = 0; b < blocks; b++) {
        if (counts[b] > BLOCK_SLOTS) return false;
        fill[b] = b << BLOCK_BITS;
    }

    for (let i = 0; i < size; i++) {
        let hashLow = lo[i];
        const hashHigh = hi[i];
        if (hashLow === 0 && hashHigh === 0) hashLow = 1;

        const at = fill[(hashLow & mask) >>> BLOCK_BITS]++;
        keysLow[at] = hashLow;
        keysHigh[at] = hashHigh;
        values[at] = source[i];
    }

    const parkedLow = new Uint32Array(BLOCK_SLOTS);
    const parkedHigh = new Uint32Array(BLOCK_SLOTS);
    const parkedValues = new Uint32Array(BLOCK_SLOTS);
    const wrapped: number[] = [];

    for (let b = blocks - 1; b >= 0; b--) {
        const count = counts[b];
        const start = b << BLOCK_BITS;

        for (let j = 0; j < count; j++) {
            parkedLow[j] = keysLow[start + j];
            parkedHigh[j] = keysHigh[start + j];
            parkedValues[j] = values[start + j];
        }
        keysLow.fill(0, start, start + count);
        keysHigh.fill(0, start, start + count);
        values.fill(0, start, start + count);

        for (let j = 0; j < count; j++) {
            const hashLow = parkedLow[j];
            const hashHigh = parkedHigh[j];

            let slot = hashLow & mask;
            while (slot < capacity && (keysLow[slot] !== 0 || keysHigh[slot] !== 0)) slot++;

            if (slot === capacity) {
                wrapped.push(hashLow, hashHigh, parkedValues[j]);
                continue;
            }
            keysLow[slot] = hashLow;
            keysHigh[slot] = hashHigh;
            values[slot] = parkedValues[j];
        }
    }

    for (let w = 0; w < wrapped.length; w += 3) {
        const hashLow = wrapped[w];
        const hashHigh = wrapped[w + 1];

        let slot = hashLow & mask;
        while (keysLow[slot] !== 0 || keysHigh[slot] !== 0) slot = (slot + 1) & mask;
        keysLow[slot] = hashLow;
        keysHigh[slot] = hashHigh;
        values[slot] = wrapped[w + 2];
    }

    return true;
};

export class HashLookupBuilder {
    private readonly lo = new U32Buffer();
    private readonly hi = new U32Buffer();
    private readonly vals = new U32Buffer();

    add(key: string, value: number) {
        hashString(key);
        this.addSplit(hashState.lo, hashState.hi, value);
    }

    /**
     * `add(prefix + suffix, value)` without the concatenation — the string is
     * never built, so a composite key costs its hash and nothing else.
     */
    addPair(prefix: string, suffix: string, value: number) {
        hashPair(prefix, suffix);
        this.addSplit(hashState.lo, hashState.hi, value);
    }

    addSplit(hashLow: number, hashHigh: number, value: number) {
        this.lo.push(hashLow);
        this.hi.push(hashHigh);
        this.vals.push(value);
    }

    finalize() {
        return buildHashTable({ lo: this.lo.view, hi: this.hi.view, values: this.vals.view });
    }
}

export class HashLookupReader {
    private match?: (idx: number, key: string) => boolean;

    constructor(
        private keysLow: Uint32Array,
        private keysHigh: Uint32Array,
        private values: Uint32Array,
    ) {}

    /**
     * Verify a probe hit against the key the caller asked for. The matcher is
     * handed that key rather than asked for the stored one, so it can compare
     * in place (`StringReader.equals`) instead of decoding a string per hit.
     */
    setKeyMatcher(fn: (idx: number, key: string) => boolean) {
        this.match = fn;
    }

    find(key: string): number | undefined {
        hashString(key);
        return this.findByHashSplit(hashState.lo, hashState.hi, key);
    }

    /**
     * `find(prefix + suffix)`. The key is only ever built to verify a hit, so
     * a lookup without `verifyVia` — and every miss — allocates nothing.
     */
    findPair(prefix: string, suffix: string): number | undefined {
        hashPair(prefix, suffix);
        if (this.match === undefined) return this.findByHashSplit(hashState.lo, hashState.hi);
        return this.findVerifiedPair(hashState.lo, hashState.hi, prefix, suffix);
    }

    // The probe loop is written out here rather than shared through a callback:
    // a lookup is the hottest thing a snapshot does, and passing an `onMatch`
    // closure allocated one function per call and blocked inlining.
    findByHashSplit(hashLow: number, hashHigh: number, verifyKey?: string): number | undefined {
        const keysLow = this.keysLow;
        const capacity = keysLow.length;
        if (capacity === 0) return undefined;

        const keysHigh = this.keysHigh;
        const mask = capacity - 1;

        let lo = hashLow;
        const hi = hashHigh;
        if (lo === 0 && hi === 0) lo = 1;

        let slot = lo & mask;
        while (true) {
            const kl = keysLow[slot];
            const kh = keysHigh[slot];
            if (kl === 0 && kh === 0) return undefined;

            if (kl === lo && kh === hi) {
                const value = this.values[slot];
                if (verifyKey === undefined || this.match === undefined || this.match(value, verifyKey)) {
                    return value;
                }
            }

            slot = (slot + 1) & mask;
        }
    }

    // `findByHashSplit` with the key built on the first hash hit instead of
    // before the probe. Kept apart so the plain probe loop stays as it was.
    private findVerifiedPair(hashLow: number, hashHigh: number, prefix: string, suffix: string): number | undefined {
        const keysLow = this.keysLow;
        const capacity = keysLow.length;
        if (capacity === 0) return undefined;

        const keysHigh = this.keysHigh;
        const mask = capacity - 1;

        let lo = hashLow;
        const hi = hashHigh;
        if (lo === 0 && hi === 0) lo = 1;

        let key: string | undefined;
        let slot = lo & mask;
        while (true) {
            const kl = keysLow[slot];
            const kh = keysHigh[slot];
            if (kl === 0 && kh === 0) return undefined;

            if (kl === lo && kh === hi) {
                const value = this.values[slot];
                if (key === undefined) key = prefix + suffix;
                if (this.match!(value, key)) return value;
            }

            slot = (slot + 1) & mask;
        }
    }
}

class HashLookupField implements Field<HashLookupBuilder, HashLookupReader> {
    sectionCount = 3;
    constructor(private opts: { verifyVia?: string } = {}) {}
    signature() {
        return `hashLookup:${this.opts.verifyVia ?? ""}`;
    }
    createBuilder() {
        return new HashLookupBuilder();
    }
    finalize(builder: HashLookupBuilder): FieldSection[] {
        const { keysLow, keysHigh, values } = builder.finalize();
        return [{ data: keysLow }, { data: keysHigh }, { data: values }];
    }
    createReader(ctx: ReaderContext): HashLookupReader {
        const reader = new HashLookupReader(
            ctx.view(0, Uint32Array),
            ctx.view(1, Uint32Array),
            ctx.view(2, Uint32Array),
        );

        if (this.opts.verifyVia) {
            const verifyVia = this.opts.verifyVia;
            const strings = ctx.strings;
            let verifyField: Uint32Array | null = null;

            reader.setKeyMatcher((idx, key) => {
                const ids = verifyField ?? (verifyField = ctx.resolve<Uint32Array>(verifyVia));
                return strings.equals(ids[idx], key);
            });
        }

        return reader;
    }
}

export const hashLookup = (opts?: { verifyVia?: string }) => new HashLookupField(opts);
