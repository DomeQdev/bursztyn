import { describe, expect, it } from "bun:test";
import { fmix32, hashPair, hashState, hashString, HashLookupBuilder, HashLookupReader } from "../index.ts";
import { buildHashTable } from "./hashLookup.ts";

const buildHashLookup = (entries: [key: string, value: number][]): HashLookupReader => {
    const builder = new HashLookupBuilder();
    for (const [key, value] of entries) {
        builder.add(key, value);
    }
    const { keysLow, keysHigh, values } = builder.finalize();
    return new HashLookupReader(keysLow, keysHigh, values);
};

describe("HashLookupReader", () => {
    it("finds every inserted key", () => {
        const entries: [string, number][] = [];
        for (let i = 0; i < 500; i++) {
            entries.push([`stop-${i}`, i * 7]);
        }
        const reader = buildHashLookup(entries);
        for (const [key, value] of entries) {
            expect(reader.find(key)).toBe(value);
        }
    });

    it("returns undefined for a missing key and for an empty table", () => {
        expect(buildHashLookup([["a", 1]]).find("nope")).toBeUndefined();
        expect(buildHashLookup([]).find("anything")).toBeUndefined();
    });

    it("stores a value of 0 without treating the slot as empty", () => {
        const reader = buildHashLookup([
            ["zero", 0],
            ["one", 1],
        ]);
        expect(reader.find("zero")).toBe(0);
        expect(reader.find("one")).toBe(1);
    });

    it("handles the all-zero hash, which doubles as the empty-slot sentinel", () => {
        const builder = new HashLookupBuilder();
        builder.addSplit(0, 0, 42);
        builder.addSplit(123, 0, 7);
        const { keysLow, keysHigh, values } = builder.finalize();
        const reader = new HashLookupReader(keysLow, keysHigh, values);
        expect(reader.findByHashSplit(0, 0)).toBe(42);
        expect(reader.findByHashSplit(123, 0)).toBe(7);
        expect(reader.findByHashSplit(124, 0)).toBeUndefined();
    });

    it("respects the key matcher", () => {
        const reject = buildHashLookup([["alpha", 10]]);
        reject.setKeyMatcher(() => false);
        expect(reject.find("alpha")).toBeUndefined();

        const seen: [number, string][] = [];
        const accept = buildHashLookup([["alpha", 10]]);
        accept.setKeyMatcher((idx, key) => (seen.push([idx, key]), true));
        expect(accept.find("alpha")).toBe(10);
        expect(seen).toEqual([[10, "alpha"]]);
    });
});

describe("pair keys", () => {
    it("hashes a pair exactly as the concatenated string", () => {
        const parts = ["", "a", "route-17-", "08:15:30", "Köln ", "Straße", "😀", "\ud83d", "x".repeat(300)];
        for (const prefix of parts) {
            for (const suffix of parts) {
                hashPair(prefix, suffix);
                const { lo, hi } = hashState;
                hashString(prefix + suffix);
                expect([prefix, suffix, lo, hi]).toEqual([prefix, suffix, hashState.lo, hashState.hi]);
            }
        }
    });

    it("adds and finds by pair interchangeably with the joined key", () => {
        const builder = new HashLookupBuilder();
        for (let i = 0; i < 300; i++) {
            if (i % 2 === 0) builder.addPair(`route-${i}-`, `0${i % 10}:15`, i);
            else builder.add(`route-${i}-0${i % 10}:15`, i);
        }
        const { keysLow, keysHigh, values } = builder.finalize();
        const reader = new HashLookupReader(keysLow, keysHigh, values);

        for (let i = 0; i < 300; i++) {
            expect(reader.findPair(`route-${i}-`, `0${i % 10}:15`)).toBe(i);
            expect(reader.find(`route-${i}-0${i % 10}:15`)).toBe(i);
        }
        expect(reader.findPair("route-1-", "nope")).toBeUndefined();
    });

    it("verifies a pair hit against the joined key", () => {
        const builder = new HashLookupBuilder();
        builder.addPair("al", "pha", 10);
        const { keysLow, keysHigh, values } = builder.finalize();

        const seen: string[] = [];
        const accept = new HashLookupReader(keysLow, keysHigh, values);
        accept.setKeyMatcher((_, key) => (seen.push(key), key === "alpha"));
        expect(accept.findPair("al", "pha")).toBe(10);
        expect(accept.findPair("alp", "ha")).toBe(10);
        expect(seen).toEqual(["alpha", "alpha"]);

        const reject = new HashLookupReader(keysLow, keysHigh, values);
        reject.setKeyMatcher(() => false);
        expect(reject.findPair("al", "pha")).toBeUndefined();
        expect(new HashLookupReader(new Uint32Array(0), new Uint32Array(0), new Uint32Array(0)).findPair("a", "b")).toBeUndefined();
    });
});

// Tables this size are built block by block rather than in arrival order; the
// result has to answer every lookup the same way.
describe("buildHashTable on a large table", () => {
    const find = (table: ReturnType<typeof buildHashTable>, lo: number, hi: number) =>
        new HashLookupReader(table.keysLow, table.keysHigh, table.values).findByHashSplit(lo, hi);

    const SIZE = 800_000;

    it("finds every key, and the first of two entries under one key", () => {
        const keys = { lo: new Uint32Array(SIZE), hi: new Uint32Array(SIZE), values: new Uint32Array(SIZE) };
        for (let i = 0; i < SIZE; i++) {
            keys.lo[i] = fmix32(i + 1);
            keys.hi[i] = fmix32(i ^ 0x5bd1e995);
            keys.values[i] = i;
        }
        // Later duplicates of early keys: the early one must still win.
        for (let i = 0; i < 500; i++) {
            keys.lo[SIZE - 1 - i] = keys.lo[i * 3];
            keys.hi[SIZE - 1 - i] = keys.hi[i * 3];
        }
        // And the all-zero key, which is stored under the sentinel's stand-in.
        keys.lo[1000] = 0;
        keys.hi[1000] = 0;

        const table = buildHashTable(keys);
        expect(table.keysLow.length).toBe(1 << 21);

        let wrong = 0;
        for (let i = 0; i < SIZE - 500; i++) {
            if (find(table, keys.lo[i], keys.hi[i]) !== i) wrong++;
        }
        for (let i = 0; i < 500; i++) {
            if (find(table, keys.lo[SIZE - 1 - i], keys.hi[SIZE - 1 - i]) !== i * 3) wrong++;
        }
        expect(wrong).toBe(0);
        expect(find(table, 0, 0)).toBe(1000);
        expect(find(table, 12345, 6789)).toBeUndefined();

        let occupied = 0;
        for (let slot = 0; slot < table.keysLow.length; slot++) {
            if (table.keysLow[slot] !== 0 || table.keysHigh[slot] !== 0) occupied++;
        }
        expect(occupied).toBe(SIZE);
    });

    it("wraps keys that run off the end of the table", () => {
        const keys = { lo: new Uint32Array(SIZE), hi: new Uint32Array(SIZE), values: new Uint32Array(SIZE) };
        const mask = (1 << 21) - 1;
        for (let i = 0; i < SIZE; i++) {
            keys.lo[i] = fmix32(i + 1);
            keys.hi[i] = fmix32(i ^ 0x5bd1e995);
            keys.values[i] = i;
        }
        // Three thousand keys homed on the last few slots: nearly all of them
        // have to wrap round to the start of the table.
        for (let i = 0; i < 3000; i++) keys.lo[i] = ((i + 1) << 21) | (mask - (i % 4));

        const table = buildHashTable(keys);
        let wrong = 0;
        for (let i = 0; i < SIZE; i++) {
            if (find(table, keys.lo[i], keys.hi[i]) !== i) wrong++;
        }
        expect(wrong).toBe(0);
    });

    it("still builds when the hashes pile into one block", () => {
        const keys = { lo: new Uint32Array(SIZE), hi: new Uint32Array(SIZE), values: new Uint32Array(SIZE) };
        for (let i = 0; i < SIZE; i++) {
            keys.lo[i] = fmix32(i + 1);
            keys.hi[i] = fmix32(i ^ 0x5bd1e995);
            keys.values[i] = i;
        }
        // Five thousand keys homed in a block of 4096 slots.
        for (let i = 0; i < 5000; i++) keys.lo[i] = ((i + 1) << 21) | (0x40000 + (i % 4096));

        const table = buildHashTable(keys);
        let wrong = 0;
        for (let i = 0; i < SIZE; i++) {
            if (find(table, keys.lo[i], keys.hi[i]) !== i) wrong++;
        }
        expect(wrong).toBe(0);
    });
});
