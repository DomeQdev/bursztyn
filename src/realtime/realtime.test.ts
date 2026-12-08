import { describe, expect, it } from "bun:test";
import {
    bitset,
    coordPair,
    defineRealtimeSchema,
    epochSec,
    i16,
    i32,
    i8,
    installRecordAccessors,
    mapIndex,
    RealtimeRecordStore,
    RealtimeStore,
    RT_CAPACITY_WORD,
    RT_COUNT_WORD,
    RT_MAGIC,
    RT_VERSION_WORD,
    SpatialGrid,
    spatialIndex,
    str,
    struct,
    subList,
    text,
    u16,
    u32,
    u8,
    writeStringInto,
    type RecordGetters,
} from "./index.ts";

const LOCATION_SCALE = 1e6;

const seededRandom = (seed: number): (() => number) => {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

const SCHEMA = defineRealtimeSchema(
    struct({
        uid: u32(),
        flags: u8(),
        legacy: u8(),
        score: i16({ sentinel: -0x8000 }),
        block: u32({ sentinel: 0xffffffff }),
        counter: u16({ clamp: true }),
        location: coordPair({ scale: LOCATION_SCALE }),
        seenAt: epochSec(),
        expiresAt: epochSec({ sentinel: 0 }),
        name: str(8),
        canceled: bitset(64),
        title: text(),
        items: subList({ itemValue: u16(), itemDelta: i16({ sentinel: -0x8000 }) }),
        lag: i16({ clamp: true, scale: 1000 }),
    }),
    {
        indexes: {
            uid: mapIndex((store: any, i) => store.getUid(i) || undefined),
            spatial: spatialIndex("location"),
        },
    },
);

interface TestStore extends RecordGetters<typeof SCHEMA> {}
class TestStore extends RealtimeRecordStore<typeof SCHEMA> {
    constructor(buffer: SharedArrayBuffer = SCHEMA.allocate(0, 0, 0)) {
        super(buffer, SCHEMA);
    }

    getLegacy(): number {
        return -42;
    }

    findByUid(uid: number) {
        return this.index<number>("uid").get(uid);
    }

    findInBBox(minLon: number, minLat: number, maxLon: number, maxLat: number) {
        return this.findInGrid("spatial", minLon, minLat, maxLon, maxLat);
    }
}
installRecordAccessors(TestStore, SCHEMA);

type Row = {
    uid?: number;
    flags?: number;
    score?: number;
    block?: number;
    counter?: number;
    location?: [number, number];
    seenAt?: number;
    expiresAt?: number;
    name?: string;
    canceledBits?: number[];
    title?: string;
    items?: { itemValue: number; itemDelta?: number }[];
    lag?: number;
};

const fill = (store: TestStore, rows: Row[]) => {
    let totalItems = 0;
    let totalText = 0;
    for (const row of rows) {
        totalItems += row.items?.length ?? 0;
        totalText += (row.title ?? "").length * 3;
    }

    const writer = store.beginUpdate(rows.length, totalItems, totalText);
    for (const row of rows) {
        writer.uid(row.uid ?? 0);
        writer.flags(row.flags ?? 0);
        writer.score(row.score);
        writer.block(row.block);
        writer.counter(row.counter ?? 0);
        writer.location(row.location ?? [21.0, 52.2]);
        writer.seenAt(row.seenAt ?? 1_700_000_000_000);
        writer.expiresAt(row.expiresAt);
        writer.name(row.name ?? "");
        for (const bit of row.canceledBits ?? []) {
            writer.canceled(bit);
        }
        writer.title(row.title ?? "");
        writer.lag(row.lag ?? 0);
        for (const item of row.items ?? []) {
            writer.items.push();
            writer.items.itemValue(item.itemValue);
            writer.items.itemDelta(item.itemDelta);
        }
        writer.commit();
    }
    return store.endUpdate();
};

const NUMBERS = defineRealtimeSchema(
    struct({
        clampedU8: u8({ clamp: true }),
        clampedI8: i8({ clamp: true }),
        clampedU16: u16({ clamp: true }),
        clampedI16: i16({ clamp: true }),
        clampedU32: u32({ clamp: true }),
        clampedI32: i32({ clamp: true }),
        wrappedU8: u8(),
        wrappedI16: i16(),
        optionalU8: u8({ sentinel: 0xff }),
        optionalI8: i8({ sentinel: -1 }),
        optionalI32: i32({ sentinel: -0x80000000 }),
        tenths: u16({ scale: 0.1 }),
        optionalKm: u32({ sentinel: 0, scale: 1000 }),
        stamp: epochSec(),
        optionalStamp: epochSec({ sentinel: 0xffffffff }),
    }),
);

interface NumberStore extends RecordGetters<typeof NUMBERS> {}
class NumberStore extends RealtimeRecordStore<typeof NUMBERS> {
    constructor() {
        super(NUMBERS.allocate(0), NUMBERS);
    }
}
installRecordAccessors(NumberStore, NUMBERS);

const NESTED = defineRealtimeSchema(
    struct({
        label: str(4),
        stops: subList({ stopCode: str(3), stopAt: coordPair({ scale: LOCATION_SCALE }), stopFlags: bitset(32) }, { shrinkFloor: 20 }),
    }),
);

interface NestedStore extends RecordGetters<typeof NESTED> {}
class NestedStore extends RealtimeRecordStore<typeof NESTED> {
    constructor() {
        super(NESTED.allocate(0, 0), NESTED);
    }
}
installRecordAccessors(NestedStore, NESTED);

describe("SpatialGrid", () => {
    const lonOf = (points: [number, number][]) => (i: number) => points[i][0];
    const latOf = (points: [number, number][]) => (i: number) => points[i][1];

    it("returns exactly the points inside a box, edges included, like a linear scan", () => {
        const random = seededRandom(42);
        const points: [number, number][] = Array.from({ length: 2000 }, () => [
            20.8 + random() * 0.4,
            52.1 + random() * 0.25,
        ]);
        points.push([21.0, 52.2], [21.1, 52.3]);
        const grid = SpatialGrid.build(points.length, lonOf(points), latOf(points));

        const boxes: [number, number, number, number][] = [[21.0, 52.2, 21.1, 52.3]];
        for (let i = 0; i < 200; i++) {
            const minLon = 20.7 + random() * 0.6;
            const minLat = 52.0 + random() * 0.4;
            boxes.push([minLon, minLat, minLon + random() * 0.3, minLat + random() * 0.2]);
        }

        for (const [minLon, minLat, maxLon, maxLat] of boxes) {
            const out: number[] = [];
            grid.query(minLon, minLat, maxLon, maxLat, lonOf(points), latOf(points), out);

            const expected: number[] = [];
            for (let i = 0; i < points.length; i++) {
                const [lon, lat] = points[i];
                if (lon >= minLon && lon <= maxLon && lat >= minLat && lat <= maxLat) expected.push(i);
            }
            expect(out.sort((a, b) => a - b)).toEqual(expected);
        }
    });

    it("indexes only the rows it is given, bounds included", () => {
        const points: [number, number][] = [
            [21.0, 52.2],
            [25.0, 55.0],
            [21.1, 52.3],
        ];
        const grid = SpatialGrid.build(points.length, lonOf(points), latOf(points), Uint32Array.of(0, 2));
        const out: number[] = [];

        grid.query(20, 50, 26, 56, lonOf(points), latOf(points), out);
        expect(out.sort()).toEqual([0, 2]);

        const none: number[] = [];
        SpatialGrid.build(points.length, lonOf(points), latOf(points), new Uint32Array(0)).query(
            -180,
            -90,
            180,
            90,
            lonOf(points),
            latOf(points),
            none,
        );
        expect(none).toEqual([]);
    });

    it("keeps points stacked on one spot in a single cell", () => {
        const points: [number, number][] = Array.from({ length: 5 }, () => [21.0, 52.2]);
        const grid = SpatialGrid.build(points.length, lonOf(points), latOf(points));
        const hit: number[] = [];
        const miss: number[] = [];

        grid.query(20.99, 52.19, 21.01, 52.21, lonOf(points), latOf(points), hit);
        grid.query(21.001, 52.19, 21.01, 52.21, lonOf(points), latOf(points), miss);
        expect(hit.sort()).toEqual([0, 1, 2, 3, 4]);
        expect(miss).toEqual([]);
    });

    it("answers nothing for a box wholly beside the indexed area", () => {
        const points: [number, number][] = [
            [21.0, 52.2],
            [21.2, 52.4],
        ];
        const grid = SpatialGrid.build(points.length, lonOf(points), latOf(points));

        for (const [minLon, minLat, maxLon, maxLat] of [
            [20.0, 52.0, 20.5, 53.0],
            [20.0, 51.0, 22.0, 51.5],
            [21.5, 52.0, 22.0, 53.0],
            [20.0, 52.6, 22.0, 53.0],
            [21.1, 52.3, 21.0, 52.2],
        ]) {
            const out: number[] = [];
            grid.query(minLon, minLat, maxLon, maxLat, lonOf(points), latOf(points), out);
            expect(out).toEqual([]);
        }
    });
});

describe("writeStringInto", () => {
    const slot = (size: number) => new Uint8Array(size + 1).fill(0xee);

    it("zero-fills the rest of the slot after a short ASCII string", () => {
        const target = slot(6);
        writeStringInto(target, 0, "L15", 6);
        expect(Array.from(target)).toEqual([0x4c, 0x31, 0x35, 0, 0, 0, 0xee]);
    });

    it("cuts an over-long ASCII string at the slot length", () => {
        const target = slot(4);
        writeStringInto(target, 0, "abcdefgh", 4);
        expect(Array.from(target)).toEqual([0x61, 0x62, 0x63, 0x64, 0xee]);
    });

    it("writes at the given offset", () => {
        const target = new Uint8Array(6).fill(0xee);
        writeStringInto(target, 2, "ab", 3);
        expect(Array.from(target)).toEqual([0xee, 0xee, 0x61, 0x62, 0, 0xee]);
    });

    it("encodes a non-ASCII string as UTF-8 and zero-fills after it", () => {
        const target = slot(6);
        writeStringInto(target, 0, "łą", 6);
        expect(Array.from(target)).toEqual([0xc5, 0x82, 0xc4, 0x85, 0, 0, 0xee]);
    });

    it("never cuts a multibyte character in half", () => {
        const exact = slot(4);
        writeStringInto(exact, 0, "zażółć", 4);
        expect(new TextDecoder().decode(exact.subarray(0, 4))).toBe("zaż");
        expect(exact[4]).toBe(0xee);

        const straddling = slot(3);
        writeStringInto(straddling, 0, "zażółć", 3);
        expect(Array.from(straddling)).toEqual([0x7a, 0x61, 0, 0xee]);

        const emoji = slot(4);
        writeStringInto(emoji, 0, "a🚌b", 4);
        expect(Array.from(emoji)).toEqual([0x61, 0, 0, 0, 0xee]);

        const leading = slot(1);
        writeStringInto(leading, 0, "ł", 1);
        expect(Array.from(leading)).toEqual([0, 0xee]);
    });
});

describe("RealtimeStore.allocate", () => {
    it("writes every section capacity into the header and pads to whole words", () => {
        const buffer = RealtimeStore.allocate([5, 3, 1], [2, 4, 7], 0x1234_5678_9abc_def0n);
        const header = new Uint32Array(buffer, 0, 8);

        expect(buffer.byteLength).toBe(64);
        expect(Array.from(header)).toEqual([RT_MAGIC, 0x9abc_def0, 0x1234_5678, 0, 0, 2, 4, 7]);
    });
});

describe("defineRealtimeSchema", () => {
    it("takes the shrink floors a struct asks for", () => {
        const schema = defineRealtimeSchema(
            struct({ note: text() }, { shrinkFloor: 7, textShrinkFloor: 9 }),
        );
        expect(schema.shrinkFloors).toEqual([7, 9]);
    });

    it("rejects duplicate column keys across sections", () => {
        expect(() =>
            defineRealtimeSchema(struct({ value: u32(), items: subList({ value: u16() }) })),
        ).toThrow(/duplicate column key value/);
        expect(() =>
            defineRealtimeSchema(struct({ itemsPtr: u32(), items: subList({ a: u16() }) })),
        ).toThrow(/duplicate column key itemsPtr/);
    });

    it("rejects two columns that would share a getter name", () => {
        expect(() => defineRealtimeSchema(struct({ stop: u32(), Stop: u16() }))).toThrow(
            /duplicate getter getStop/,
        );
    });

    it("rejects a spatial index that does not point at a coordPair", () => {
        expect(() =>
            defineRealtimeSchema(struct({ uid: u32() }), { indexes: { spatial: spatialIndex("uid") } }),
        ).toThrow(/coordPair/);
    });

    it("rejects column names that would shadow the writer API", () => {
        expect(() => defineRealtimeSchema(struct({ row: u32() }))).toThrow(/row collides/);
        expect(() => defineRealtimeSchema(struct({ items: subList({ cursor: u16() }) }))).toThrow(
            /cursor collides/,
        );
    });

    it("rejects a bitset that is not made of whole words", () => {
        expect(() => bitset(33)).toThrow(/multiple of 32/);
    });

    it("rejects an allocation with the wrong number of capacities", () => {
        expect(() => SCHEMA.allocate(1, 1)).toThrow(/expects 3 capacities, got 2/);
    });

    it("rejects a beginUpdate with the wrong number of section counts", () => {
        expect(() => (new TestStore() as any).beginUpdate(1)).toThrow(/expects 3 counts, got 1/);
    });

    it("never overrides a method the class defines itself", () => {
        const store = new TestStore();
        fill(store, [{ flags: 7 }]);
        expect(store.getLegacy()).toBe(-42);
        expect(store.getFlags(0)).toBe(7);
    });
});

describe("generated getters and cursor writer", () => {
    it("round-trips every scalar column type", () => {
        const store = new TestStore();
        fill(store, [
            {
                uid: 123456789,
                flags: 200,
                score: -1234,
                block: 42,
                counter: 5000,
                location: [21.012345, 52.231234],
                seenAt: 1_700_000_123_456,
                expiresAt: 1_700_100_000_000,
                name: "L15",
                title: "Zażółć 🚌",
            },
        ]);

        expect(store.count).toBe(1);
        expect(store.getUid(0)).toBe(123456789);
        expect(store.getFlags(0)).toBe(200);
        expect(store.getScore(0)).toBe(-1234);
        expect(store.getBlock(0)).toBe(42);
        expect(store.getCounter(0)).toBe(5000);
        expect(store.getLocation(0)).toEqual([21.012345, 52.231234]);
        expect(store.getSeenAt(0)).toBe(1_700_000_123_000);
        expect(store.getExpiresAt(0)).toBe(1_700_100_000_000);
        expect(store.getName(0)).toBe("L15");
        expect(store.getTitle(0)).toBe("Zażółć 🚌");
    });

    it("stores coordinates as fixed point, rounded to the location precision", () => {
        const store = new TestStore();
        fill(store, [{ location: [-0.0000004, 89.9999996] }, { location: [21.0000015, -52.0000015] }]);

        expect(store.getLocation(0)).toEqual([0, 90]);
        expect(store.getLocation(1)[0] * LOCATION_SCALE).toBe(21000002);
        expect(store.getLocation(1)[1] * LOCATION_SCALE).toBe(-52000001);
    });

    it("rounds epoch milliseconds to whole seconds", () => {
        const store = new TestStore();
        fill(store, [{ seenAt: 1_700_000_000_499 }, { seenAt: 1_700_000_000_500 }]);
        expect(store.getSeenAt(0)).toBe(1_700_000_000_000);
        expect(store.getSeenAt(1)).toBe(1_700_000_001_000);
    });

    it("maps sentinel raw values to undefined on read and undefined to sentinels on write", () => {
        const store = new TestStore();
        fill(store, [{ score: undefined, block: undefined, expiresAt: undefined }]);

        expect(store.getScore(0)).toBeUndefined();
        expect(store.getBlock(0)).toBeUndefined();
        expect(store.getExpiresAt(0)).toBeUndefined();

        fill(store, [{ block: 0xffffffff, score: -0x8000, expiresAt: 400 }]);
        expect(store.getBlock(0)).toBeUndefined();
        expect(store.getScore(0)).toBeUndefined();
        expect(store.getExpiresAt(0)).toBeUndefined();

        fill(store, [{ block: 0, score: 0, expiresAt: 1000 }]);
        expect(store.getBlock(0)).toBe(0);
        expect(store.getScore(0)).toBe(0);
        expect(store.getExpiresAt(0)).toBe(1000);
    });

    it("clamps every opted-in integer width to its own range", () => {
        const store = new NumberStore();
        const writer = store.beginUpdate(3);
        for (const value of [1e12, -1e12, 7]) {
            writer.clampedU8(value);
            writer.clampedI8(value);
            writer.clampedU16(value);
            writer.clampedI16(value);
            writer.clampedU32(value);
            writer.clampedI32(value);
            writer.commit();
        }
        store.endUpdate();

        expect([0, 1, 2].map((i) => store.getClampedU8(i))).toEqual([0xff, 0, 7]);
        expect([0, 1, 2].map((i) => store.getClampedI8(i))).toEqual([0x7f, -0x80, 7]);
        expect([0, 1, 2].map((i) => store.getClampedU16(i))).toEqual([0xffff, 0, 7]);
        expect([0, 1, 2].map((i) => store.getClampedI16(i))).toEqual([0x7fff, -0x8000, 7]);
        expect([0, 1, 2].map((i) => store.getClampedU32(i))).toEqual([0xffffffff, 0, 7]);
        expect([0, 1, 2].map((i) => store.getClampedI32(i))).toEqual([0x7fffffff, -0x80000000, 7]);
    });

    it("maps the sentinel of every integer width to undefined", () => {
        const store = new NumberStore();
        const writer = store.beginUpdate(2);
        writer.optionalU8(undefined);
        writer.optionalI8(undefined);
        writer.optionalI32(undefined);
        writer.optionalKm(undefined);
        writer.optionalStamp(undefined);
        writer.commit();
        writer.optionalU8(0);
        writer.optionalI8(0);
        writer.optionalI32(-1);
        writer.optionalKm(2500);
        writer.optionalStamp(1_700_000_000_000);
        writer.commit();
        store.endUpdate();

        expect(store.getOptionalU8(0)).toBeUndefined();
        expect(store.getOptionalI8(0)).toBeUndefined();
        expect(store.getOptionalI32(0)).toBeUndefined();
        expect(store.getOptionalKm(0)).toBeUndefined();
        expect(store.getOptionalStamp(0)).toBeUndefined();
        expect(store.getOptionalU8(1)).toBe(0);
        expect(store.getOptionalI8(1)).toBe(0);
        expect(store.getOptionalI32(1)).toBe(-1);
        expect(store.getOptionalKm(1)).toBe(3000);
        expect(store.getOptionalStamp(1)).toBe(1_700_000_000_000);
    });

    it("stores scaled columns in their raw unit, rounded", () => {
        const store = new NumberStore();
        const writer = store.beginUpdate(2);
        writer.tenths(12.34);
        writer.commit();
        writer.tenths(0.05);
        writer.commit();
        store.endUpdate();

        expect(store.getTenths(0)).toBeCloseTo(12.3, 10);
        expect(store.getTenths(1)).toBeCloseTo(0.1, 10);
    });

    it("clamps a scaled column in its raw unit", () => {
        const store = new TestStore();
        fill(store, [{ lag: 90_400 }, { lag: -1_234_567 }, { lag: 40_000_000 }, { lag: -40_000_000 }]);
        expect(store.getLag(0)).toBe(90_000);
        expect(store.getLag(1)).toBe(-1_235_000);
        expect(store.getLag(2)).toBe(0x7fff * 1000);
        expect(store.getLag(3)).toBe(-0x8000 * 1000);
    });

    it("truncates over-long strings without touching the following column", () => {
        const store = new TestStore();
        fill(store, [{ name: "za długa nazwa przystanku", canceledBits: [0] }]);
        expect(store.getName(0)).toBe("za dług");
        expect(store.getCanceled(0, 0)).toBe(true);
        expect(store.getCanceled(0, 1)).toBe(false);
    });

    it("stores bitset bits across word boundaries and ignores out-of-range bits", () => {
        const store = new TestStore();
        fill(store, [{ canceledBits: [0, 31, 32, 63, -1, 64, 1000] }]);

        for (const bit of [0, 31, 32, 63]) {
            expect(store.getCanceled(0, bit)).toBe(true);
        }
        for (const bit of [1, 30, 33, 62, -1, 64]) {
            expect(store.getCanceled(0, bit)).toBe(false);
        }
    });

    it("fills the whole bitset through the generated All setter", () => {
        const store = new TestStore();
        const writer = store.beginUpdate(1, 0, 0);
        writer.canceledAll();
        writer.commit();
        store.endUpdate();

        for (let bit = 0; bit < 64; bit++) {
            expect(store.getCanceled(0, bit)).toBe(true);
        }
        expect(store.getCanceled(0, 64)).toBe(false);
    });
});

describe("sub-lists", () => {
    it("keeps per-parent ptr/count and does not bleed items across parents", () => {
        const store = new TestStore();
        fill(store, [
            { uid: 1, items: [{ itemValue: 11 }, { itemValue: 12, itemDelta: -3 }] },
            { uid: 2, items: [] },
            { uid: 3, items: [{ itemValue: 31 }] },
        ]);

        expect([0, 1, 2].map((i) => [store.getItemsPtr(i), store.getItemsCount(i)])).toEqual([
            [0, 2],
            [2, 0],
            [2, 1],
        ]);
        expect(store.getItemValue(0)).toBe(11);
        expect(store.getItemValue(1)).toBe(12);
        expect(store.getItemDelta(1)).toBe(-3);
        expect(store.getItemDelta(0)).toBeUndefined();
        expect(store.getItemValue(2)).toBe(31);
    });

    it("drops items beyond the section capacity and reports the stored count", () => {
        const store = new TestStore();
        const writer = store.beginUpdate(1, 2, 0);
        writer.uid(1);
        for (let i = 0; i < 15; i++) {
            writer.items.push();
            writer.items.itemValue(i);
        }
        writer.commit();
        store.endUpdate();

        expect(store.getItemsCount(0)).toBe(10);
        expect(store.getItemValue(9)).toBe(9);
    });

    it("reads strings, coordinates and bitsets of sub-list items", () => {
        const store = new NestedStore();
        const writer = store.beginUpdate(2, 3);
        writer.label("A1");
        writer.stops.push();
        writer.stops.stopCode("Żoli");
        writer.stops.stopAt([21.5, 52.25]);
        writer.stops.stopFlags(3);
        writer.stops.push();
        writer.stops.stopCode("B");
        writer.stops.stopFlagsAll();
        writer.commit();
        writer.label("toolong");
        writer.stops.push();
        writer.stops.stopCode("CCCC");
        writer.commit();
        store.endUpdate();

        expect(store.getLabel(0)).toBe("A1");
        expect(store.getLabel(1)).toBe("tool");
        expect([0, 1, 2].map((j) => store.getStopCode(j))).toEqual(["Żo", "B", "CCC"]);
        expect(store.getStopAt(0)).toEqual([21.5, 52.25]);
        expect(store.getStopFlags(0, 3)).toBe(true);
        expect(store.getStopFlags(0, 2)).toBe(false);
        expect(store.getStopFlags(1, 31)).toBe(true);
        expect(store.getStopFlags(1, 32)).toBe(false);
        expect(store.getStopsPtr(1)).toBe(2);
        expect(store.getStopsCount(1)).toBe(1);
    });
});

describe("text section", () => {
    it("keeps texts of neighbouring rows isolated", () => {
        const store = new TestStore();
        fill(store, [{ title: "pierwszy" }, { title: "" }, { title: "trzeci — dłuższy 🚋" }]);

        expect(store.getTitle(0)).toBe("pierwszy");
        expect(store.getTitle(1)).toBe("");
        expect(store.getTitle(2)).toBe("trzeci — dłuższy 🚋");
    });

    it("takes pre-encoded bytes as they are", () => {
        const store = new TestStore();
        const writer = store.beginUpdate(1, 0, 8);
        writer.title(new TextEncoder().encode("żółw"));
        writer.commit();
        store.endUpdate();

        expect(store.getTitle(0)).toBe("żółw");
    });

    it("truncates text past the section capacity and stores nothing once it is full", () => {
        const store = new TestStore();
        const writer = store.beginUpdate(2, 0, 4);
        writer.title("abcdefghijklmnop");
        writer.commit();
        writer.title("qrs");
        writer.commit();
        store.endUpdate();

        expect(store.getTitle(0)).toBe("abcdefghij");
        expect(store.getTitle(1)).toBe("");
    });

    it("reads a text pointing past the section as empty", () => {
        const store = new TestStore();
        const published = fill(store, [{ title: "abc" }]);
        new DataView(published).setUint32((RT_CAPACITY_WORD + 3) * 4 + SCHEMA.offsets.title, 1_000_000, true);

        expect(new TestStore(published).getTitle(0)).toBe("");
    });
});

describe("cursor writer commit semantics", () => {
    it("counts only committed rows", () => {
        const store = new TestStore();
        const writer = store.beginUpdate(3, 0, 0);
        writer.uid(1);
        writer.commit();
        writer.uid(2);
        store.endUpdate();

        expect(store.count).toBe(1);
    });

    it("drops rows committed past the capacity", () => {
        const store = new TestStore();
        const writer = store.beginUpdate(1, 0, 0);
        for (let i = 1; i <= 12; i++) {
            writer.uid(i);
            writer.commit();
        }
        store.endUpdate();

        expect(store.count).toBe(10);
        expect(store.getUid(9)).toBe(10);
    });

    it("starts every row from a zeroed scratch", () => {
        const store = new TestStore();
        const writer = store.beginUpdate(2, 0, 0);
        writer.uid(7);
        writer.name("L15");
        writer.canceled(3);
        writer.commit();
        writer.commit();
        store.endUpdate();

        expect(store.getUid(1)).toBe(0);
        expect(store.getName(1)).toBe("");
        expect(store.getCanceled(1, 3)).toBe(false);
    });

    it("reuses the writer across updates and resets its cursors", () => {
        const store = new TestStore();
        const first = store.beginUpdate(1, 2, 8);
        first.uid(1);
        first.title("stale");
        first.items.push();
        first.items.itemValue(1);
        store.abortUpdate();

        fill(store, [{ uid: 2, title: "nowy", items: [{ itemValue: 9 }] }]);

        expect(store.count).toBe(1);
        expect(store.getUid(0)).toBe(2);
        expect(store.getTitle(0)).toBe("nowy");
        expect(store.getItemsPtr(0)).toBe(0);
        expect(store.getItemsCount(0)).toBe(1);
        expect(store.getItemValue(0)).toBe(9);
    });
});

describe("double buffering", () => {
    it("stores count and version on the buffer it hands back", () => {
        const store = new TestStore();
        const versions: number[] = [];

        for (let n = 1; n <= 4; n++) {
            const buffer = fill(
                store,
                Array.from({ length: n }, (_, i) => ({ uid: i + 1 })),
            );
            const header = new Uint32Array(buffer);
            expect(header[RT_COUNT_WORD]).toBe(n);
            expect(store.count).toBe(n);
            expect(header[RT_VERSION_WORD]).toBe(store.version);
            versions.push(header[RT_VERSION_WORD]);
        }

        expect(versions).toEqual([1, 2, 3, 4]);
    });

    it("never writes into the buffer it published last", () => {
        const store = new TestStore();
        const published = fill(store, [
            { uid: 5, name: "L15", title: "pierwszy", items: [{ itemValue: 1 }] },
        ]);
        const snapshot = new Uint8Array(published).slice();
        const reader = new TestStore(published);

        const writer = store.beginUpdate(1, 1, 8);
        writer.uid(9);
        writer.name("L16");
        writer.title("drugi");
        writer.items.push();
        writer.items.itemValue(2);
        writer.commit();
        expect(new Uint8Array(published).slice()).toEqual(snapshot);
        expect(reader.getUid(0)).toBe(5);

        const next = store.endUpdate();
        expect(next).not.toBe(published);
        expect(new Uint8Array(published).slice()).toEqual(snapshot);
        expect(reader.getTitle(0)).toBe("pierwszy");
        expect(reader.findByUid(5)).toBe(0);
        expect(new TestStore(next).getTitle(0)).toBe("drugi");
        expect(store.getUid(0)).toBe(9);
    });

    it("keeps the published buffer intact while a later update refills the spare", () => {
        const store = new TestStore();
        fill(store, [{ uid: 1 }]);
        const published = fill(store, [{ uid: 2 }]);
        const snapshot = new Uint8Array(published).slice();

        fill(store, [{ uid: 3 }]);
        expect(new Uint8Array(published).slice()).toEqual(snapshot);
        expect(new TestStore(published).getUid(0)).toBe(2);
    });

    it("keeps versions climbing past bumps of the spare it writes next", () => {
        const store = new TestStore();
        const spare = fill(store, [{ uid: 1 }]);
        fill(store, [{ uid: 2 }]);
        Atomics.add(new Uint32Array(spare), RT_VERSION_WORD, 10);

        expect(fill(store, [{ uid: 3 }])).toBe(spare);
        expect(new Uint32Array(spare)[RT_VERSION_WORD]).toBe(12);
    });

    it("serves the published buffer again after an aborted update and reuses the abandoned one", () => {
        const store = new TestStore();
        const published = fill(store, [{ uid: 5, title: "pierwszy" }]);

        const writer = store.beginUpdate(500, 0, 64);
        writer.uid(9);
        writer.title("drugi");
        writer.commit();
        const abandoned = (store as any).header.buffer as SharedArrayBuffer;
        store.abortUpdate();

        expect(store.buffer).toBe(published);
        expect(store.count).toBe(1);
        expect(store.version).toBe(1);
        expect(store.getTitle(0)).toBe("pierwszy");
        expect(store.findByUid(5)).toBe(0);
        expect(store.findByUid(9)).toBeUndefined();

        const next = fill(
            store,
            Array.from({ length: 450 }, (_, i) => ({ uid: i + 7 })),
        );
        expect(next).toBe(abandoned);
        expect(store.buffer).toBe(next);
        expect(new TestStore(published).getUid(0)).toBe(5);
    });

    it("ignores an abort with no update in progress", () => {
        const store = new TestStore();
        const published = fill(store, [{ uid: 5 }]);
        store.abortUpdate();
        store.abortUpdate();

        expect(store.buffer).toBe(published);
        expect(store.getUid(0)).toBe(5);
        expect(fill(store, [{ uid: 6 }])).not.toBe(published);
    });

    it("grows with 20 % headroom and a floor of ten records", () => {
        const store = new TestStore();
        const small = fill(store, [{ uid: 1 }]);
        expect(Array.from(new Uint32Array(small, RT_CAPACITY_WORD * 4, 3))).toEqual([10, 10, 10]);

        const big = fill(
            store,
            Array.from({ length: 50 }, (_, i) => ({ uid: i + 1, title: "ab" })),
        );
        expect(Array.from(new Uint32Array(big, RT_CAPACITY_WORD * 4, 3))).toEqual([60, 10, 360]);
        expect(store.count).toBe(50);
        expect(store.findByUid(50)).toBe(49);
    });

    it("reallocates the spare too after growing, then alternates again", () => {
        const store = new TestStore();
        fill(store, [{ uid: 1 }]);
        const small = fill(store, [{ uid: 2 }]);
        const grown = fill(
            store,
            Array.from({ length: 30 }, (_, i) => ({ uid: i + 1 })),
        );
        const regrown = fill(
            store,
            Array.from({ length: 30 }, (_, i) => ({ uid: i + 1 })),
        );

        expect(grown).not.toBe(small);
        expect(regrown).not.toBe(small);
        expect(regrown).not.toBe(grown);
        expect(fill(store, [{ uid: 3 }])).toBe(grown);
        expect(fill(store, [{ uid: 4 }])).toBe(regrown);
    });

    it("shrinks only a section above its floor that is used below 40 %", () => {
        const store = new TestStore();
        const big = fill(
            store,
            Array.from({ length: 600 }, (_, i) => ({ uid: i + 1 })),
        );
        const bigSpare = fill(
            store,
            Array.from({ length: 600 }, (_, i) => ({ uid: i + 1 })),
        );
        expect(
            fill(
                store,
                Array.from({ length: 300 }, (_, i) => ({ uid: i + 1 })),
            ),
        ).toBe(big);
        const small = fill(
            store,
            Array.from({ length: 20 }, (_, i) => ({ uid: i + 1 })),
        );

        expect(small).not.toBe(bigSpare);
        expect(small.byteLength).toBeLessThan(big.byteLength);
        expect(new Uint32Array(small, RT_CAPACITY_WORD * 4, 1)[0]).toBe(24);
        expect(store.count).toBe(20);

        const tiny = new TestStore();
        const first = fill(
            tiny,
            Array.from({ length: 9 }, (_, i) => ({ uid: i + 1 })),
        );
        fill(tiny, [{ uid: 1 }]);
        expect(fill(tiny, [])).toBe(first);
    });
});

describe("declarative indexes", () => {
    it("rebuilds an index whose build a publish overtook", () => {
        let builds = 0;
        class OvertakenStore extends TestStore {
            protected override buildIndex(name: string) {
                super.buildIndex(name);
                if (builds++ === 0) Atomics.add(this.header, RT_VERSION_WORD, 1);
            }
        }
        const store = new OvertakenStore();
        fill(store, [{ uid: 5 }]);

        expect(store.findByUid(5)).toBe(0);
        expect(store.findByUid(5)).toBe(0);
        expect(builds).toBe(2);
        expect(store.findByUid(5)).toBe(0);
        expect(builds).toBe(2);
    });

    it("mapIndex skips undefined keys and rebuilds lazily after updates", () => {
        const store = new TestStore();
        fill(store, [{ uid: 10 }, { uid: 0 }, { uid: 30 }, { uid: 10 }]);

        expect(store.findByUid(10)).toBe(3);
        expect(store.findByUid(30)).toBe(2);
        expect(store.findByUid(0)).toBeUndefined();

        fill(store, [{ uid: 40 }]);
        expect(store.findByUid(10)).toBeUndefined();
        expect(store.findByUid(40)).toBe(0);
    });

    it("rebuilds each index for the version it was last read at", () => {
        const store = new TestStore();
        fill(store, [{ uid: 1, location: [21.0, 52.0] }]);
        expect(store.findByUid(1)).toBe(0);

        fill(store, [
            { uid: 2, location: [25.0, 52.0] },
            { uid: 3, location: [21.0, 52.0] },
        ]);
        expect(store.findInBBox(20, 51, 22, 53)).toEqual([1]);
        expect(store.findByUid(1)).toBeUndefined();
        expect(store.findByUid(3)).toBe(1);
    });

    it("spatialIndex answers bbox queries through generated coord accessors", () => {
        const store = new TestStore();
        expect(store.findInBBox(-180, -90, 180, 90)).toEqual([]);

        fill(store, [
            { uid: 1, location: [21.0, 52.0] },
            { uid: 2, location: [25.0, 52.0] },
            { uid: 3, location: [20.5, 51.5] },
        ]);

        expect(store.findInBBox(20, 51, 22, 53).sort()).toEqual([0, 2]);
        expect(store.findInBBox(30, 30, 31, 31)).toEqual([]);

        fill(store, [{ uid: 4, location: [30.5, 30.5] }]);
        expect(store.findInBBox(30, 30, 31, 31)).toEqual([0]);
        expect(store.findInBBox(20, 51, 22, 53)).toEqual([]);
    });

    it("rebuilds indexes on a store re-attached by an abort", () => {
        const store = new TestStore();
        fill(store, [{ uid: 1 }]);
        expect(store.findByUid(1)).toBe(0);

        const writer = store.beginUpdate(1, 0, 0);
        writer.uid(2);
        writer.commit();
        expect(store.findByUid(2)).toBeUndefined();
        store.abortUpdate();
        expect(store.findByUid(1)).toBe(0);
    });
});

