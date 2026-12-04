import { describe, expect, it } from "bun:test";
import {
    BursztynError,
    chunkedArray,
    ChunkedArrayReader,
    codedArray,
    defineSchema,
    FormatError,
    fieldFromSignature,
    numArray,
    stringTable,
    UnknownSignatureError,
} from "../index.ts";
import { decodeInt32, decodeIntegers, encodeIntegers } from "../coder.ts";

const roundTrip = (values: number[], delta: boolean) =>
    Array.from(decodeIntegers(encodeIntegers(values, delta), delta));

describe("integer coder", () => {
    it("round-trips any safe integer, with and without deltas", () => {
        const values = [
            0,
            1,
            -1,
            15,
            16,
            -17,
            2 ** 31,
            -(2 ** 31),
            2 ** 32 - 1,
            2 ** 51,
            -(2 ** 51),
            123_456_789,
        ];
        expect(roundTrip(values, false)).toEqual(values);
        expect(roundTrip(values, true)).toEqual(values);
        expect(roundTrip([], true)).toEqual([]);
        expect(roundTrip([7, 7, 7, 7], false)).toEqual([7, 7, 7, 7]);
    });

    it("round-trips random streams of mixed magnitudes", () => {
        let seed = 12345;
        const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
        for (const length of [1, 2, 100, 50_000]) {
            const values = Array.from({ length }, () => {
                const magnitude = Math.floor(random() * 48);
                return Math.round((random() - 0.5) * 2 ** magnitude) || 0;
            });
            expect(roundTrip(values, false)).toEqual(values);
            expect(roundTrip(values, true)).toEqual(values);
        }
    });

    it("refuses what is not an integer", () => {
        expect(() => encodeIntegers([1.5], false)).toThrow("Cannot code 1.5");
        expect(() => encodeIntegers([2 ** 53], false)).toThrow(RangeError);
    });

    it("says a truncated section is truncated instead of decoding garbage", () => {
        const bytes = encodeIntegers([1_000_000, 2, 3_000_000], false);
        expect(() => decodeIntegers(bytes.subarray(0, bytes.length - 2), false)).toThrow(FormatError);
        expect(() => decodeInt32(bytes.subarray(0, bytes.length - 2), false)).toThrow(FormatError);

        // Cut anywhere — inside the header, the frequency table or the rANS
        // stream — a section either says so or, at worst, decodes to the
        // right number of values. It never reads past what it was given.
        const long = encodeIntegers(Array.from({ length: 300 }, (_, i) => (i * 7919) % 5000), true);
        for (let cut = 0; cut < long.length; cut++) {
            try {
                expect(decodeIntegers(long.subarray(0, cut), true).length).toBe(300);
            } catch (error) {
                expect(error).toBeInstanceOf(FormatError);
            }
        }
    });

    it("codes a typed column to the same bytes as the plain numbers in it", () => {
        let seed = 99;
        const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
        const columns = [
            Int32Array.from({ length: 5000 }, () => random() | 0),
            Int32Array.from({ length: 5000 }, (_, i) => i * 37 - 90_000),
            Uint32Array.from({ length: 5000 }, () => random()),
            Uint32Array.from({ length: 5000 }, () => random() >>> 3),
            Uint16Array.from({ length: 5000 }, () => random() >>> 16),
            Int8Array.from({ length: 5000 }, () => (random() >>> 24) - 128),
            Uint8Array.from({ length: 5000 }, () => random() % 9),
            new Int32Array([-(2 ** 31), 2 ** 31 - 1, -(2 ** 31), 0, 2 ** 31 - 1]),
            new Uint32Array([2 ** 32 - 1, 0, 2 ** 32 - 1, 2 ** 31, 2 ** 31 - 1]),
            new Int32Array(1000),
        ];
        for (const column of columns) {
            for (const delta of [false, true]) {
                const bytes = encodeIntegers(column, delta);
                expect(Array.from(bytes)).toEqual(Array.from(encodeIntegers(Array.from(column), delta)));
                expect(Array.from(decodeIntegers(bytes, delta))).toEqual(Array.from(column));

                // The 32-bit decode wraps a value past 2^31 on the way in and
                // the unsigned view unwraps it on the way out.
                const narrow = decodeInt32(bytes, delta);
                const Ctor = column.constructor as Uint32ArrayConstructor;
                const back = Ctor.BYTES_PER_ELEMENT === 4 ? new Ctor(narrow.buffer) : new Ctor(narrow);
                expect(Array.from(back)).toEqual(Array.from(column));
            }
        }
    });
});

describe("codedArray", () => {
    const schema = defineSchema({
        fields: {
            strings: stringTable(),
            lat: codedArray(Int32Array, { delta: true }),
            raw: numArray(Int32Array),
            kind: codedArray(Uint8Array),
            depth: codedArray(Int16Array),
        },
    });

    const LAT = Array.from({ length: 10_000 }, (_, i) => 52_230_000 + Math.round(Math.sin(i / 50) * 4000));

    const build = () => {
        const builder = schema.builder();
        builder.builders.lat.pushMany(LAT);
        builder.builders.raw.pushMany(LAT);
        builder.builders.kind.pushMany([0, 3, 3, 255]);
        builder.builders.depth.setFrom([-32768, 0, 32767]);
        return builder.build();
    };

    it("reads back the typed array it was given", () => {
        const readers = schema.read(build());
        expect(readers.lat).toBeInstanceOf(Int32Array);
        expect(Array.from(readers.lat)).toEqual(LAT);
        expect(Array.from(readers.kind)).toEqual([0, 3, 3, 255]);
        expect(readers.depth).toBeInstanceOf(Int16Array);
        expect(Array.from(readers.depth)).toEqual([-32768, 0, 32767]);
    });

    it("takes a fraction of the raw column", () => {
        const fields = schema.inspect(build()).fields;
        const size = (name: string) => fields.find((field) => field.name === name)!.bytes;
        expect(size("raw")).toBe(40_000);
        expect(size("lat")).toBeLessThan(size("raw") / 4);
    });

    it("range-checks every push against its type, naming the field", () => {
        const builder = schema.builder();
        expect(() => builder.builders.kind.push(256)).toThrow(/kind/);
    });

    it("codes integer arrays only", () => {
        expect(() => codedArray(Float32Array as any)).toThrow(BursztynError);
        expect(() => chunkedArray(Float64Array as any)).toThrow("chunkedArray() codes integer arrays only");
    });

    it("signs its type and delta mode, and reads back from the signature", () => {
        expect(codedArray(Int32Array, { delta: true }).signature()).toBe("coded:Int32Array:delta");
        expect(codedArray(Uint16Array).signature()).toBe("coded:Uint16Array");
        expect(chunkedArray(Uint32Array, { delta: true }).signature()).toBe("chunked:Uint32Array:delta");
        for (const signature of [
            "coded:Int8Array",
            "coded:Int32Array:delta",
            "chunked:Uint8Array",
            "chunked:Int16Array:delta",
        ]) {
            expect(fieldFromSignature(signature).signature()).toBe(signature);
        }
        expect(() => fieldFromSignature("coded:Int32Array:zigzag")).toThrow(UnknownSignatureError);
        expect(() => fieldFromSignature("chunked:Int32Array:delta:x")).toThrow(UnknownSignatureError);
        expect(() => fieldFromSignature("coded:BigInt64Array")).toThrow(UnknownSignatureError);
    });
});

describe("chunkedArray", () => {
    const schema = defineSchema({
        fields: {
            strings: stringTable(),
            lon: chunkedArray(Int32Array, { delta: true }),
        },
    });

    const CHUNKS = [[21_000_000, 21_000_140, 20_999_990], [], [18_500_000], [-5, 5, -5, 5]];

    const build = () => {
        const builder = schema.builder();
        for (const chunk of CHUNKS.slice(0, 3)) builder.builders.lon.addChunk(chunk);
        for (const value of CHUNKS[3]) builder.builders.lon.push(value);
        builder.builders.lon.endChunk();
        return builder.build();
    };

    it("keeps chunks apart, each decoding on its own", () => {
        const builder = schema.builder();
        builder.builders.lon.addChunk([1, 2]);
        expect(builder.builders.lon.chunkCount).toBe(1);

        const lon = schema.read(build()).lon;
        expect(lon.chunkCount).toBe(4);
        expect(CHUNKS.map((_, i) => Array.from(lon.chunk(i)))).toEqual(CHUNKS);
        expect(lon.chunk(0)).toBeInstanceOf(Int32Array);
        expect(lon.byteRange(1)).toEqual({ offset: lon.offsets[1], length: 1 });
        expect(lon.byteRange(0, 4).length).toBe(lon.offsets[4]);
    });

    it("refuses a chunk left open and a chunk that is not there", () => {
        const builder = schema.builder();
        builder.builders.lon.push(1);
        expect(() => builder.build()).toThrow('"lon" has 1 values after its last endChunk()');

        const lon = schema.read(build()).lon;
        expect(() => lon.chunk(4)).toThrow(RangeError);
        expect(() => lon.chunk(-1)).toThrow("Chunk -1 does not exist; there are 4.");
    });

    it("decodes only the chunks a partial reader holds", () => {
        const full = schema.read(build()).lon;
        const { offset, length } = full.byteRange(2, 4);
        const bytes = schema.inspect(build());
        expect(bytes.fields.find((field) => field.name === "lon")!.sectionCount).toBe(2);

        const data = encodeAll(CHUNKS).subarray(offset, offset + length);
        const partial = new ChunkedArrayReader(full.offsets, data, Int32Array, true, offset);
        expect(Array.from(partial.chunk(3))).toEqual(CHUNKS[3]);
        expect(() => partial.chunk(0)).toThrow("Chunk 0 was not fetched");
    });
});

const encodeAll = (chunks: number[][]) => {
    const parts = chunks.map((chunk) => encodeIntegers(chunk, true));
    const data = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    for (let i = 0, offset = 0; i < parts.length; offset += parts[i].length, i++) data.set(parts[i], offset);
    return data;
};
