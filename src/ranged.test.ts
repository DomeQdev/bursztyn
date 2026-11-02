import { describe, expect, it } from "bun:test";
import {
    BursztynError,
    chunkedArray,
    codedArray,
    defineSchema,
    FormatError,
    hashLookup,
    numArray,
    openRangedSnapshot,
    SchemaMismatchError,
    singleStringRef,
    stringRefArray,
    stringTable,
    type ChunkedArrayReader,
    type HashLookupReader,
    type RangeRead,
} from "./index.ts";

const schema = defineSchema({
    fields: {
        strings: stringTable(),
        city: singleStringRef(),
        vehicleLookup: hashLookup({ verifyVia: "vehicleId" }),
        vehicleId: stringRefArray(),
        depot: numArray(Uint16Array),
        lon: chunkedArray(Int32Array, { delta: true }),
        lat: chunkedArray(Int32Array, { delta: true }),
        cycles: codedArray(Uint32Array, { delta: true }),
    },
});

const VEHICLES = ["bus:101", "tram:7", "bus:2048"];
const BLOCKS = 96;
const lonOf = (block: number, i: number) => 21_000_000 + block * 100 + i * 37;
const latOf = (block: number, i: number) => 52_200_000 - block * 50 + i * 11;

const build = () => {
    const builder = schema.builder();
    const { builders } = builder;
    builders.city.set("warszawa");
    VEHICLES.forEach((id, row) => {
        builders.vehicleId.pushString(id);
        builders.vehicleLookup.add(id, row);
        builders.depot.push(row * 3);
    });
    for (let block = 0; block < BLOCKS; block++) {
        const rows = block % 7 === 0 ? 0 : 50 + block;
        for (let i = 0; i < rows; i++) {
            builders.lon.push(lonOf(block, i));
            builders.lat.push(latOf(block, i));
        }
        builders.lon.endChunk();
        builders.lat.endChunk();
    }
    builders.cycles.pushMany(Array.from({ length: 8640 }, (_, i) => 1_761_692_400 + i * 10));
    return builder.build();
};

const recording = (bytes: Uint8Array, at: (copy: Uint8Array) => Uint8Array = (copy) => copy) => {
    const reads: { offset: number; length: number }[] = [];
    const read: RangeRead = async (offset, length) => {
        reads.push({ offset, length });
        return at(bytes.slice(offset, offset + length));
    };
    return { read, reads };
};

describe("ranged reads", () => {
    const bytes = build();

    it("opens on one read of the header and fetches only the fields asked for", async () => {
        const { read, reads } = recording(bytes);
        const snapshot = await schema.openRanged(read);
        expect(reads).toEqual([{ offset: 0, length: 64 * 1024 }]);
        expect(snapshot.schemaHash).toBe(schema.hash);
        expect(snapshot.schemaVersion).toBe(0);
        expect(snapshot.manifest.map((entry) => entry.name)).toContain("lon");

        const { city, depot, vehicleId } = await snapshot.fields("city", "depot", "vehicleId");
        expect(city).toBe("warszawa");
        expect(Array.from(depot)).toEqual([0, 3, 6]);
        expect(vehicleId.length).toBe(3);

        const fetched = reads.slice(1).reduce((sum, range) => sum + range.length, 0);
        const lonData = snapshot.range("lon", 1);
        expect(fetched).toBeLessThan(lonData.length);
    });

    it("fetches adjacent sections in one read", async () => {
        const { read, reads } = recording(bytes);
        const snapshot = await schema.openRanged(read, { prefix: 4096 });
        await snapshot.fields("lon", "lat");
        const lat = snapshot.range("lat", 1);
        expect(reads.slice(1)).toContainEqual({
            offset: snapshot.range("lon", 0).offset,
            length: lat.offset + lat.length - snapshot.range("lon", 0).offset,
        });
        expect(reads).toHaveLength(3); // the header, the string table, then lon and lat together
    });

    it("resolves a field another one reads through, when both are asked for", async () => {
        const { read } = recording(bytes);
        const snapshot = await schema.openRanged(read);
        const { vehicleLookup } = await snapshot.fields("vehicleLookup", "vehicleId");
        expect((vehicleLookup as HashLookupReader).find("tram:7")).toBe(1);
        const alone = (await snapshot.fields("vehicleLookup")).vehicleLookup as HashLookupReader;
        expect(() => alone.find("tram:7")).toThrow('Field "vehicleId" is not materialised yet.');
    });

    it("fetches a run of chunks in one read of their bytes", async () => {
        const { read, reads } = recording(bytes);
        const snapshot = await schema.openRanged(read);
        const lon = await snapshot.chunks("lon", 60, 72);

        const offsets = snapshot.range("lon", 0);
        const data = snapshot.range("lon", 1);
        expect(reads.slice(1)).toEqual([
            offsets,
            { offset: data.offset + lon.offsets[60], length: lon.offsets[72] - lon.offsets[60] },
        ]);
        for (let block = 60; block < 72; block++) {
            const values = Array.from(lon.chunk(block));
            expect(values).toEqual(values.map((_, i) => lonOf(block, i)));
        }
        expect(() => lon.chunk(59)).toThrow("Chunk 59 was not fetched");
        expect(() => lon.chunk(72)).toThrow(FormatError);

        const none = await snapshot.chunks("lat", 5, 5);
        expect(none.chunkCount).toBe(BLOCKS);
        expect(reads.at(-1)).toEqual(snapshot.range("lat", 0));
    });

    it("reads every field type whole, as before", () => {
        const readers = schema.read(bytes);
        expect((readers.lat as ChunkedArrayReader<Int32Array>).chunk(95)[0]).toBe(latOf(95, 0));
        expect(readers.cycles[8639]).toBe(1_761_692_400 + 8639 * 10);
    });

    it("reads the rest of the header when the first read is too short for it", async () => {
        const { read, reads } = recording(bytes);
        const snapshot = await schema.openRanged(read, { prefix: 40 });
        expect(reads).toHaveLength(2);
        expect(reads[1].offset).toBe(0);
        expect((await snapshot.fields("city")).city).toBe("warszawa");
    });

    it("copies a buffer handed back at an unaligned offset", async () => {
        const { read } = recording(bytes, (copy) => {
            const padded = new Uint8Array(copy.length + 3);
            padded.set(copy, 3);
            return padded.subarray(3);
        });
        const snapshot = await schema.openRanged(read);
        expect(Array.from((await snapshot.fields("depot")).depot)).toEqual([0, 3, 6]);
    });

    it("opens any snapshot from its own manifest", async () => {
        const { read } = recording(bytes);
        const snapshot = await openRangedSnapshot(read);
        const { depot } = (await snapshot.fields("depot")) as { depot: Uint16Array };
        expect(Array.from(depot)).toEqual([0, 3, 6]);
        const lon = (await snapshot.chunks("lon", 1, 2)) as ChunkedArrayReader<Int32Array>;
        expect(lon.chunk(1)[0]).toBe(lonOf(1, 0));
    });

    it("refuses what it cannot read", async () => {
        const { read } = recording(bytes);
        const other = defineSchema({ fields: { strings: stringTable(), depot: numArray(Uint16Array) } });
        await expect(other.openRanged(read)).rejects.toThrow(SchemaMismatchError);
        await expect(other.openRanged(read)).rejects.toThrow("A ranged read cannot migrate.");

        const snapshot = await schema.openRanged(read);
        await expect(snapshot.fields("nope" as any)).rejects.toThrow('Field "nope" is not in this snapshot.');
        await expect(snapshot.chunks("cycles", 0)).rejects.toThrow(BursztynError);
        await expect(snapshot.chunks("lon", 90, 97)).rejects.toThrow("Chunks 90..97 are out of range");
        await expect(snapshot.chunks("lon", 3, 2)).rejects.toThrow(RangeError);

        const cut = await schema.openRanged(async (offset, length) =>
            bytes.slice(offset, Math.min(offset + length, 2000)),
        );
        await expect(cut.fields("cycles")).rejects.toThrow(FormatError);
        await expect(openRangedSnapshot(async () => new Uint8Array(10))).rejects.toThrow("only 10 bytes");
    });
});
