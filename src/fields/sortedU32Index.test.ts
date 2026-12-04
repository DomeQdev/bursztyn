import { describe, expect, it } from "bun:test";
import { SortedU32IndexBuilder, SortedU32IndexReader } from "../index.ts";

describe("SortedU32IndexReader", () => {
    const build = (pairs: [number, number][]): SortedU32IndexReader => {
        const builder = new SortedU32IndexBuilder();
        for (const [key, value] of pairs) {
            builder.add(key, value);
        }
        const { keys, values } = builder.finalize();
        return new SortedU32IndexReader(keys, values);
    };

    it("finds values regardless of insertion order", () => {
        const reader = build([
            [30, 300],
            [10, 100],
            [20, 200],
        ]);
        expect(reader.find(10)).toBe(100);
        expect(reader.find(30)).toBe(300);
    });

    it("returns undefined for absent keys and empty indexes", () => {
        const reader = build([
            [10, 100],
            [20, 200],
        ]);
        expect(reader.find(15)).toBeUndefined();
        expect(reader.find(999)).toBeUndefined();
        expect(build([]).find(1)).toBeUndefined();
    });

    const finalize = (pairs: [number, number][]) => {
        const builder = new SortedU32IndexBuilder();
        for (const [key, value] of pairs) builder.add(key, value);
        const { keys, values } = builder.finalize();
        return { keys: Array.from(keys), values: Array.from(values) };
    };

    // What every path has to agree with: a stable sort of the pairs by key.
    const expected = (pairs: [number, number][]) => {
        const sorted = pairs.map(([key, value], index) => ({ key: key >>> 0, value, index }));
        sorted.sort((a, b) => a.key - b.key || a.index - b.index);
        return { keys: sorted.map((pair) => pair.key), values: sorted.map((pair) => pair.value) };
    };

    it("sorts large indexes, keeping equal keys in the order they were added", () => {
        let seed = 7;
        const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);

        const shapes: Record<string, (i: number) => number> = {
            "full range": () => random(),
            "many ties": () => random() % 50,
            "small keys": () => random() % 60_000,
            "high bits only": () => (random() % 300) << 22,
            descending: (i) => 1_000_000 - i,
        };
        for (const [shape, key] of Object.entries(shapes)) {
            const pairs = Array.from({ length: 20_000 }, (_, i): [number, number] => [key(i), i]);
            expect([shape, finalize(pairs)]).toEqual([shape, expected(pairs)]);
        }
    });

    it("leaves an index that was added in key order as it is", () => {
        for (const length of [3, 5000]) {
            const pairs = Array.from({ length }, (_, i): [number, number] => [Math.floor(i / 2) * 3, i]);
            expect(finalize(pairs)).toEqual(expected(pairs));
        }
        // One key out of place anywhere, including last, means a sort.
        const pairs = Array.from({ length: 5000 }, (_, i): [number, number] => [i, i]);
        pairs.push([7, 99_999]);
        expect(finalize(pairs)).toEqual(expected(pairs));
        expect(finalize([[2 ** 32 - 1, 1], [0, 2]])).toEqual({ keys: [0, 2 ** 32 - 1], values: [2, 1] });
    });
});
