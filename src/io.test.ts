import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    bucketArray,
    defineSchema,
    hashLookup,
    migration,
    multiBucketArray,
    numArray,
    openSnapshotFile,
    rawBytes,
    readSnapshotFile,
    singleStringRef,
    sortedU32Index,
    stringRef,
    stringRefArray,
    stringTable,
    trigramIndex,
    u16,
    u8,
    writeSnapshotFile,
} from "./index.ts";

const dir = await mkdtemp(join(tmpdir(), "bursztyn-io-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

const v1 = defineSchema({
    version: 1,
    fields: {
        strings: stringTable(),
        city: singleStringRef(),
        stopId: stringRefArray(),
        stopLat: numArray(Int32Array),
    },
});

const write = async (name: string): Promise<string> => {
    const builder = v1.builder();
    builder.builders.city.set("warsaw");
    builder.builders.stopId.pushString("R-ONZ");
    builder.builders.stopLat.pushMany([52_232_600, 52_228_400]);

    const path = join(dir, name);
    await writeSnapshotFile(path, builder.build());
    return path;
};

describe("snapshot files", () => {
    it("round-trips through the filesystem", async () => {
        const readers = v1.read(await readSnapshotFile(await write("plain.brsz")));

        expect(readers.city).toBe("warsaw");
        expect(readers.strings.get(readers.stopId[0])).toBe("R-ONZ");
        expect(Array.from(readers.stopLat)).toEqual([52_232_600, 52_228_400]);
    });

    it("reads straight into a SharedArrayBuffer with views over it", async () => {
        const bytes = await readSnapshotFile(await write("shared.brsz"), { shared: true });
        expect(bytes.buffer).toBeInstanceOf(SharedArrayBuffer);

        const readers = v1.read(bytes);
        expect((readers.stopLat.buffer as ArrayBufferLike) === bytes.buffer).toBe(true);
        expect(readers.city).toBe("warsaw");
        expect(Array.from(readers.stopLat)).toEqual([52_232_600, 52_228_400]);
    });

    it("preserves byte-for-byte content across a write/read cycle", async () => {
        const builder = v1.builder();
        builder.builders.city.set("gdansk");
        const original = builder.build();

        const path = join(dir, "exact.brsz");
        await writeSnapshotFile(path, original);
        const loaded = await readSnapshotFile(path);

        expect(loaded.byteLength).toBe(original.byteLength);
        expect(Array.from(loaded)).toEqual(Array.from(original));
    });
});

describe("writing a builder straight to disk", () => {
    // Sections of every awkward size: odd lengths that need padding after
    // them, empty ones in the middle, and an empty field at the very end.
    const wide = defineSchema({
        version: 3,
        fields: {
            strings: stringTable(),
            city: singleStringRef(),
            flags: numArray(Uint8Array),
            blob: rawBytes(),
            unused: numArray(Float64Array),
            stopId: stringRefArray(),
            byId: hashLookup({ verifyVia: "stopId" }),
            lines: bucketArray(u16()),
            entrances: multiBucketArray({ name: stringRef(), level: u8() }),
            order: sortedU32Index(),
            names: trigramIndex(),
            tail: rawBytes(),
        },
    });

    const fill = (stops: number) => {
        const builder = wide.builder();
        const b = builder.builders;
        b.city.set("wrocław");
        b.flags.pushMany([1, 2, 3, 4, 5]);
        b.blob.set(new Uint8Array([9, 8, 7]));
        for (let i = 0; i < stops; i++) {
            b.stopId.pushString(`stop-${i}`);
            b.byId.add(`stop-${i}`, i);
            b.lines.addBucket(i % 3 === 0 ? [] : [i, i + 1, i + 2].slice(0, i % 3));
            b.entrances.addBucket(i % 2 === 0 ? [{ name: `wejście ${i}`, level: i % 4 }] : []);
            b.order.add((stops - i) * 7, i);
            b.names.addEntry(i, `Przystanek ${i}`);
        }
        return builder;
    };

    it("writes the same bytes build() returns, and resolves to their count", async () => {
        for (const stops of [0, 1, 37]) {
            const path = join(dir, `stream-${stops}.brsz`);
            const written = await writeSnapshotFile(path, fill(stops));
            const expected = fill(stops).build();

            const loaded = await readSnapshotFile(path);
            expect(written).toBe(expected.byteLength);
            expect(loaded.byteLength).toBe(expected.byteLength);
            expect(Array.from(loaded)).toEqual(Array.from(expected));
        }
    });

    it("leaves a file that reads back through the schema", async () => {
        const path = join(dir, "stream-read.brsz");
        await writeSnapshotFile(path, fill(37));
        const readers = wide.read(await readSnapshotFile(path));

        expect(readers.city).toBe("wrocław");
        expect(Array.from(readers.blob)).toEqual([9, 8, 7]);
        expect(readers.byId.find("stop-21")).toBe(21);
        expect(Array.from(readers.lines.slice(5))).toEqual([5, 6]);
        const entrance = readers.entrances.ptr[4];
        expect(readers.strings.get(readers.entrances.name[entrance])).toBe("wejście 4");
        expect(readers.entrances.level[entrance]).toBe(0);
        expect(readers.order.find(7)).toBe(36);
        expect(readers.tail.byteLength).toBe(0);
    });

    it("replaces a longer file that was there before", async () => {
        const path = join(dir, "stream-shrink.brsz");
        await writeSnapshotFile(path, fill(37));
        const written = await writeSnapshotFile(path, fill(1));

        const loaded = await readSnapshotFile(path);
        expect(loaded.byteLength).toBe(written);
        expect(Array.from(loaded)).toEqual(Array.from(fill(1).build()));
    });

    it("writes bytes of any size it is handed", async () => {
        const path = join(dir, "big.brsz");
        const bytes = new Uint8Array(20 * 1024 * 1024 + 13);
        for (let i = 0; i < bytes.length; i += 4099) bytes[i] = i;
        bytes[bytes.length - 1] = 77;

        expect(await writeSnapshotFile(path, bytes)).toBe(bytes.length);
        const loaded = await readSnapshotFile(path);
        expect(loaded.byteLength).toBe(bytes.length);
        let different = 0;
        for (let i = 0; i < bytes.length; i++) if (loaded[i] !== bytes[i]) different++;
        expect(different).toBe(0);
    });
});

describe("openSnapshotFile", () => {
    const v2 = defineSchema({
        version: 2,
        fields: { ...v1.fields, stopBearing: numArray(Uint16Array) },
        migrations: [
            migration({
                from: 1,
                to: 2,
                defines: ["stopBearing"],
                up({ previous, builders }) {
                    const ids = previous.get<Uint32Array>("stopId");
                    for (let i = 0; i < ids.length; i++) {
                        builders.stopBearing.push(90);
                    }
                },
            }),
        ],
    });

    it("migrates on open without touching the file", async () => {
        const path = await write("keep.brsz");
        const { readers, report } = await openSnapshotFile(v2, path, { migrate: true });

        expect(report.migrated).toBe(true);
        expect(Array.from(readers.stopBearing)).toEqual([90]);
        expect(v1.matches(await readSnapshotFile(path))).toBe(true);
    });

    it("persists the upgrade when asked to write back", async () => {
        const path = await write("upgrade.brsz");
        await openSnapshotFile(v2, path, { migrate: true, writeBack: true });

        expect(v2.matches(await readSnapshotFile(path))).toBe(true);

        const second = await openSnapshotFile(v2, path, { migrate: true });
        expect(second.report.migrated).toBe(false);
        expect(Array.from(second.readers.stopBearing)).toEqual([90]);
    });

    it("leaves a current snapshot alone", async () => {
        const path = await write("current.brsz");
        const { report } = await openSnapshotFile(v1, path, { migrate: true });
        expect(report.migrated).toBe(false);
    });
});
