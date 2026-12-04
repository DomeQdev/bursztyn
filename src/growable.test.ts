import { describe, expect, it } from "bun:test";
import { NumberBuffer, U32Buffer } from "./growable.ts";
import { BucketArrayBuilder, NumArrayBuilder, StringInterner, u32 } from "./index.ts";

describe("growable buffers", () => {
    it("keeps every value across growth, for each element type", () => {
        for (const ctor of [Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array, Float64Array]) {
            const buffer = new NumberBuffer(ctor, "column");
            for (let i = 0; i < 5000; i++) buffer.push(i % 100);
            expect(buffer.length).toBe(5000);
            expect(buffer.view).toBeInstanceOf(ctor);
            expect(Array.from(buffer.view as ArrayLike<number>)).toEqual(Array.from({ length: 5000 }, (_, i) => i % 100));
        }

        const offsets = new U32Buffer();
        for (let i = 0; i < 5000; i++) offsets.push(i * 3);
        expect(Array.from(offsets.view)).toEqual(Array.from({ length: 5000 }, (_, i) => i * 3));
        expect(offsets.last()).toBe(4999 * 3);
    });

    // A view handed out stays readable when the buffer later outgrows it — on
    // every runtime, including the one that grows by detaching the old buffer.
    it("leaves a view it handed out readable after the buffer grows", () => {
        const numbers = new NumArrayBuilder(Int32Array);
        numbers.pushMany([1, 2, 3]);
        const early = numbers.values;
        for (let i = 0; i < 10_000; i++) numbers.push(i);
        expect(Array.from(early as ArrayLike<number>)).toEqual([1, 2, 3]);
        expect(numbers.values.length).toBe(10_003);

        const buckets = new BucketArrayBuilder(u32(), new StringInterner());
        buckets.addBucket([7, 8]);
        const ptr = buckets.ptr;
        const values = buckets.values;
        for (let i = 0; i < 10_000; i++) buckets.addBucket([i]);
        expect(Array.from(ptr)).toEqual([0, 2]);
        expect(Array.from(values as ArrayLike<number>)).toEqual([7, 8]);
        expect(buckets.finalize().ptr.length).toBe(10_002);

        // And it keeps working after the view has been taken more than once.
        const buffer = new U32Buffer();
        for (let round = 0; round < 6; round++) {
            const before = buffer.view;
            const length = before.length;
            for (let i = 0; i < 300; i++) buffer.push(round);
            expect(before.length).toBe(length);
            expect(buffer.length).toBe(length + 300);
        }
    });

    it("sizes a bulk append to what it holds instead of the next power of two", () => {
        const numbers = new NumArrayBuilder(Uint16Array);
        numbers.setFrom(new Uint16Array(100_000));
        expect(numbers.values.buffer.byteLength).toBe(200_000);

        numbers.push(1);
        expect(numbers.values.buffer.byteLength).toBe(400_000);
        expect(numbers.length).toBe(100_001);
    });

    it("range-checks at the push that overflows, naming the column", () => {
        const buffer = new NumberBuffer(Uint8Array, "stopKind");
        buffer.push(255);
        expect(() => buffer.push(256)).toThrow("stopKind: value 256 at index 1 does not fit Uint8Array");
        expect(() => buffer.pushMany([1, -1])).toThrow(RangeError);
        expect(buffer.length).toBe(2);
    });
});
