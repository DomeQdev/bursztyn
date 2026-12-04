import { describe, expect, it } from "bun:test";
import {
    BucketArrayReader,
    HashLookupReader,
    KeyedIndexBuilder,
    KeyedIndexReader,
    StringInterner,
    u32,
} from "../index.ts";

describe("KeyedIndexReader", () => {
    it("returns the bucket for a known key and undefined otherwise", () => {
        const spec = u32();
        const builder = new KeyedIndexBuilder(spec, new StringInterner());
        builder.add("route-1", [10, 11, 12]);
        builder.add("route-2", [20]);
        const finalised = builder.finalize();

        const reader = new KeyedIndexReader(
            new HashLookupReader(finalised.keysLow, finalised.keysHigh, finalised.values),
            new BucketArrayReader(finalised.ptr, finalised.data as any, spec),
        );

        expect(Array.from(reader.find("route-1")!)).toEqual([10, 11, 12]);
        expect(reader.find("route-3")).toBeUndefined();

        const { ptr, data } = reader.buckets;
        const bucket = reader.findIndex("route-2")!;
        expect(Array.from(data.subarray(ptr[bucket], ptr[bucket + 1]))).toEqual([20]);
        expect(reader.buckets.bucketLength(reader.findIndex("route-1")!)).toBe(3);
        expect(reader.findIndex("route-3")).toBeUndefined();
    });
});
