// Enum and flags columns inside the bucket and index families, and the
// migrations that renumber them without touching the rest of the field.
import { describe, expect, it } from "bun:test";
import {
    bucketArray,
    BucketArrayBuilder,
    defineSchema,
    enumColumn,
    fieldFromSignature,
    flagsColumn,
    i32Pair,
    keyedIndex,
    migration,
    multiBucketArray,
    pairIndex,
    StringInterner,
    stringRef,
    stringTable,
    u32,
    type EnumCodes,
    type EnumSource,
} from "../index.ts";

enum Mode {
    Walk,
    Bus,
    Tram,
}

enum TransferType {
    Recommended,
    Timed,
    MinimumTime,
    Impossible,
}

const Access = { Step: 1 << 0, Ramp: 1 << 1 } as const;

const fieldsV1 = {
    strings: stringTable(),
    transfers: multiBucketArray({ to: u32(), mode: enumColumn(Mode), access: flagsColumn(Access) }),
    tripTransfers: bucketArray(enumColumn(TransferType)),
    modesByStop: keyedIndex(enumColumn(Mode)),
    legs: pairIndex({ seconds: u32(), mode: enumColumn(Mode) }),
};

const v1 = defineSchema({ version: 1, fields: fieldsV1 });

const buildV1 = () => {
    const builder = v1.builder();
    const b = builder.builders;
    b.transfers.addBucket([
        { to: 7, mode: Mode.Tram, access: Access.Ramp },
        { to: 8, mode: Mode.Walk, access: Access.Step | Access.Ramp },
    ]);
    b.transfers.addBucket([]);
    b.transfers.addBucket([{ to: 9, mode: Mode.Bus, access: 0 }]);
    b.tripTransfers.addBucket([TransferType.Timed, TransferType.Impossible]);
    b.tripTransfers.addBucket([]);
    b.modesByStop.add("stop-a", [Mode.Bus, Mode.Tram]);
    b.legs.add(1, 2, { seconds: 300, mode: Mode.Tram });
    return builder.build();
};

const values = (view: unknown) => Array.from(view as Uint8Array);

describe("enum and flags columns", () => {
    it("write and read like numeric columns, typed as the enum", () => {
        const readers = v1.read(buildV1());

        const mode: Mode = readers.transfers.mode[0];
        expect(mode).toBe(Mode.Tram);
        expect(readers.transfers.mode).toBeInstanceOf(Uint8Array);
        expect(values(readers.transfers.to)).toEqual([7, 8, 9]);
        expect(values(readers.transfers.access)).toEqual([2, 3, 0]);
        expect(values(readers.tripTransfers.slice(0))).toEqual([TransferType.Timed, TransferType.Impossible]);
        expect(values(readers.modesByStop.find("stop-a"))).toEqual([Mode.Bus, Mode.Tram]);
        const leg = readers.legs.find(1, 2)!;
        const legMode: Mode = leg.mode;
        expect(legMode).toBe(Mode.Tram);
    });

    it("refuses a value outside the enum or flags, naming field and column", () => {
        const b = v1.builder().builders;

        expect(() => b.transfers.push({ to: 1, mode: 9 as Mode, access: 0 })).toThrow(
            /transfers\.mode: value 9 at index 0 is not a member of the enum/,
        );
        expect(() => b.transfers.push({ to: 1, mode: Mode.Bus, access: 4 })).toThrow(
            /transfers\.access: value 4 at index 0 sets bits no flag names/,
        );
        expect(() => b.tripTransfers.push(7 as TransferType)).toThrow(/tripTransfers: value 7 at index 0/);
        expect(() => b.tripTransfers.addBucket([TransferType.Timed, 9 as TransferType])).toThrow(
            /tripTransfers: value 9 at index 1/,
        );
        expect(() => b.modesByStop.add("stop-b", [Mode.Bus, 5 as Mode])).toThrow(/modesByStop: value 5 at index 1/);
    });

    it("checks values in a bucket builder made directly", () => {
        const builder = new BucketArrayBuilder(enumColumn(Mode), new StringInterner(), "direct");
        builder.push(Mode.Bus);
        expect(() => builder.push(3 as Mode)).toThrow(/direct: value 3 at index 1 is not a member/);
        expect(Array.from(builder.values as Uint8Array)).toEqual([Mode.Bus]);
    });

    it("put their members in the signature, and round-trip through the registry", () => {
        expect(v1.fields.transfers.signature()).toBe(
            "multiBucketArray:to=Uint32Array:1,mode=enum:Walk=0:Bus=1:Tram=2,access=flags:Step=0:Ramp=1",
        );
        expect(v1.fields.tripTransfers.signature()).toBe(
            "bucketArray:enum:Recommended=0:Timed=1:MinimumTime=2:Impossible=3",
        );
        for (const entry of v1.compiled.layout) {
            expect(fieldFromSignature(entry.signature).signature()).toBe(entry.signature);
        }
    });
});

describe("migrating enum and flags columns", () => {
    // Trolleybus inserted before Tram: Tram moves from 2 to 3. Ramp moves to bit 2.
    enum ModeV2 {
        Walk,
        Bus,
        Trolleybus,
        Tram,
    }
    const AccessV2 = { Step: 1 << 0, Lift: 1 << 1, Ramp: 1 << 2 } as const;

    const v2Fields = (overrides: Record<string, unknown> = {}) => ({
        strings: stringTable(),
        transfers: multiBucketArray({ to: u32(), mode: enumColumn(ModeV2), access: flagsColumn(AccessV2) }),
        tripTransfers: bucketArray(enumColumn(TransferType)),
        modesByStop: keyedIndex(enumColumn(ModeV2)),
        legs: pairIndex({ seconds: u32(), mode: enumColumn(ModeV2) }),
        ...overrides,
    });

    it("renumbers only the named sections, and carries the rest", async () => {
        const fields = v2Fields();
        const { tripTransfers, strings, ...defines } = fields;
        const v2 = defineSchema({
            version: 2,
            fields,
            migrations: [migration({ from: 1, to: 2, defines })],
        });
        const { bytes, report } = await v2.migrate(buildV1());
        const r = v2.read(bytes);

        expect(report.steps[0].remapped.sort()).toEqual(["legs", "modesByStop", "transfers"]);
        expect(report.steps[0].carried).toContain("tripTransfers");
        expect(values(r.transfers.mode)).toEqual([ModeV2.Tram, ModeV2.Walk, ModeV2.Bus]);
        expect(values(r.transfers.access)).toEqual([AccessV2.Ramp, AccessV2.Step | AccessV2.Ramp, 0]);
        expect(values(r.transfers.to)).toEqual([7, 8, 9]);
        expect(Array.from(r.transfers.ptr)).toEqual([0, 2, 2, 3]);
        expect(values(r.modesByStop.find("stop-a"))).toEqual([ModeV2.Bus, ModeV2.Tram]);
        expect(r.legs.find(1, 2)).toEqual({ seconds: 300, mode: ModeV2.Tram });
    });

    it("takes remaps per column for a field with several", async () => {
        const TransferTypeV2 = { Recommended: 0, Timed: 1, MinimumTime: 2 } as const;
        const fields = { ...fieldsV1, tripTransfers: bucketArray(enumColumn(TransferTypeV2)) };
        const ModeV3 = { Walk: 0, Bus: 1 } as const;
        const transfers = multiBucketArray({ to: u32(), mode: enumColumn(ModeV3), access: flagsColumn({ Step: 1 }) });

        const v2 = defineSchema({
            version: 2,
            fields: { ...fields, transfers },
            migrations: [
                migration({
                    from: 1,
                    to: 2,
                    defines: { transfers, tripTransfers: fields.tripTransfers },
                    remaps: {
                        transfers: { mode: { Tram: "Bus" }, access: { Ramp: false } },
                        tripTransfers: { Impossible: "MinimumTime" },
                    },
                }),
            ],
        });
        const r = v2.read((await v2.migrate(buildV1())).bytes);

        expect(values(r.transfers.mode)).toEqual([1, 0, 1]);
        expect(values(r.transfers.access)).toEqual([0, 1, 0]);
        expect(values(r.tripTransfers.slice(0))).toEqual([1, 2]);
    });

    it("names the column when a vanished member is not placed", async () => {
        const transfers = multiBucketArray({ to: u32(), mode: enumColumn({ Walk: 0, Bus: 1 }), access: flagsColumn(Access) });
        const v2 = defineSchema({
            version: 2,
            fields: { ...fieldsV1, transfers },
            migrations: [migration({ from: 1, to: 2, defines: { transfers } })],
        });

        await expect(v2.migrate(buildV1())).rejects.toThrow(
            /"transfers\.mode" no longer has Tram \(2\)\. Say where its rows go: remaps: \{ transfers: \{ mode: \{ Tram: "<member>" \} \} \}/,
        );
    });

    it("refuses remaps for a column that holds no enum", async () => {
        const transfers = multiBucketArray({ to: u32(), mode: enumColumn(ModeV2), access: flagsColumn(Access) });
        const v2 = defineSchema({
            version: 2,
            fields: { ...fieldsV1, transfers },
            migrations: [
                migration({ from: 1, to: 2, defines: { transfers }, remaps: { transfers: { to: { A: "B" } } } as any }),
            ],
        });

        await expect(v2.migrate(buildV1())).rejects.toThrow(/remaps\.transfers\.to, but "to" is not an enum or flags column/);
    });

    it("leaves a field to up() when more than its members changed", async () => {
        const transfers = multiBucketArray({ to: u32(), mode: enumColumn(ModeV2), access: flagsColumn(Access), extra: u32() });
        const v2 = defineSchema({
            version: 2,
            fields: { ...fieldsV1, transfers },
            migrations: [
                migration({
                    from: 1,
                    to: 2,
                    defines: { transfers },
                    up({ previous, builders }) {
                        const old = previous.get<any>("transfers");
                        for (let bucket = 0; bucket < old.bucketCount; bucket++) {
                            const { start, end } = old.range(bucket);
                            for (let i = start; i < end; i++) {
                                const mode = (old.mode as EnumCodes<Mode>)[i];
                                builders.transfers.push({
                                    to: old.to[i],
                                    mode: mode === Mode.Tram ? ModeV2.Tram : (mode as number),
                                    access: old.access[i],
                                    extra: 0,
                                });
                            }
                            builders.transfers.endBucket();
                        }
                    },
                }),
            ],
        });
        const { bytes, report } = await v2.migrate(buildV1());

        expect(report.steps[0].rebuilt).toEqual(["transfers"]);
        expect(values(v2.read(bytes).transfers.mode)).toEqual([ModeV2.Tram, ModeV2.Walk, ModeV2.Bus]);
    });

    it("types remaps per column against the columns the step defines", () => {
        const transfers = multiBucketArray({ to: u32(), mode: enumColumn({ Walk: 0, Bus: 1 }), access: flagsColumn(Access) });
        migration({ id: "typed", defines: { transfers }, remaps: { transfers: { mode: { Tram: "Bus" }, access: { Lift: false } } } });
        migration({
            id: "typed",
            defines: { transfers },
            // @ts-expect-error "Tram" is not a member of the defined mode column
            remaps: { transfers: { mode: { Tram: "Tram" } } },
        });
        migration({
            id: "typed",
            defines: { transfers },
            // @ts-expect-error `to` is not an enum or flags column
            remaps: { transfers: { to: { A: "B" } } },
        });
        const only = <E extends EnumSource>(e: E) => bucketArray(enumColumn(e));
        migration({ id: "typed", defines: { trips: only({ A: 0 }) }, remaps: { trips: { Gone: "A" } } });
    });
});

describe("renumbering large columns", () => {
    // Past PAIR_MIN rows a one-byte column is mapped two values per lookup;
    // these check that path against the plain one, tail and errors included.
    const ROWS = (1 << 17) + 3;
    const codes = Uint8Array.from({ length: ROWS }, (_, i) => (i * 7 + (i >>> 5)) % 3);

    it("maps every row of a large enum column, tail included", async () => {
        const v1 = defineSchema({ version: 1, fields: { strings: stringTable(), m: bucketArray(enumColumn({ A: 1, B: 2, C: 3 })) } });
        const b = v1.builder();
        b.builders.m.addBucket(Array.from(codes, (c) => c + 1) as (1 | 2 | 3)[]);
        const v2 = defineSchema({
            version: 2,
            fields: { strings: stringTable(), m: bucketArray(enumColumn({ C: 1, X: 2, A: 3, B: 4 })) },
            migrations: [migration({ from: 1, to: 2, defines: { m: bucketArray(enumColumn({ C: 1, X: 2, A: 3, B: 4 })) } })],
        });
        const out = v2.read((await v2.migrate(b.build())).bytes).m.data as unknown as Uint8Array;
        const expected = Uint8Array.from(codes, (c) => [3, 4, 1][c]);
        expect(out.length).toBe(ROWS);
        expect(Buffer.compare(Buffer.from(out), Buffer.from(expected))).toBe(0);
    });

    it("finds the exact row a large column fails on", async () => {
        const Old = { A: 0, B: 1, C: 2 };
        const v1 = defineSchema({ version: 1, fields: { strings: stringTable(), m: bucketArray(enumColumn(Old)) } });
        const b = v1.builder();
        const rows = Array.from(codes, (c) => (c === 2 ? 0 : c));
        rows[ROWS - 2] = 2; // in the tail past the last whole word
        b.builders.m.addBucket(rows);
        const New = { A: 0, B: 1 };
        const v2 = defineSchema({
            version: 2,
            fields: { strings: stringTable(), m: bucketArray(enumColumn(New)) },
            migrations: [
                migration({ from: 1, to: 2, defines: { m: bucketArray(enumColumn(New)) }, remaps: { m: { C: null } } }),
            ],
        });
        await expect(v2.migrate(b.build())).rejects.toThrow(`"m" row ${ROWS - 2} holds C`);
    });

    it("moves flag bits in a large column", async () => {
        const v1 = defineSchema({ version: 1, fields: { strings: stringTable(), f: flagsColumnField({ A: 1, B: 2, C: 4 }) } });
        const b = v1.builder();
        b.builders.f.addBucket(Array.from(codes, (c) => c + 4));
        const moved = { C: 1, A: 2, B: 4 };
        const v2 = defineSchema({
            version: 2,
            fields: { strings: stringTable(), f: flagsColumnField(moved) },
            migrations: [migration({ from: 1, to: 2, defines: { f: flagsColumnField(moved) } })],
        });
        const out = v2.read((await v2.migrate(b.build())).bytes).f.data as unknown as Uint8Array;
        // 4 -> C -> 1; 5 = C|A -> 1|2 = 3; 6 = C|B -> 1|4 = 5
        const expected = Uint8Array.from(codes, (c) => [1, 3, 5][c]);
        expect(Buffer.compare(Buffer.from(out), Buffer.from(expected))).toBe(0);
    });
});

const flagsColumnField = <E extends EnumSource>(e: E) => bucketArray(flagsColumn(e));

describe("the generated column writer", () => {
    // Quotes, a backslash and a line separator: a name has to reach the
    // generated code as a string literal, whatever it holds.
    const ODD = 'odd "name" \   end';

    const columns = () => ({
        [ODD]: u32(),
        mode: enumColumn(Mode),
        at: i32Pair(),
        label: stringRef(),
        constructor: flagsColumn(Access),
    });

    it("writes every kind of column, whatever its name", () => {
        const schema = defineSchema({ version: 1, fields: { strings: stringTable(), rows: multiBucketArray(columns()) } });
        const builder = schema.builder();
        const row = (odd: number, mode: Mode, at: number[], label: string, access: number) =>
            ({ [ODD]: odd, mode, at, label, constructor: access }) as any;
        builder.builders.rows.addBucket([row(7, Mode.Tram, [1, -2], "x", Access.Ramp), row(8, Mode.Walk, [3, 4], "y", 0)]);
        expect(() => builder.builders.rows.push(row(1, 9 as Mode, [0, 0], "", 0))).toThrow(
            /rows\.mode: value 9 at index 2 is not a member/,
        );

        const rows = schema.read(builder.build()).rows as any;
        expect(Array.from(rows[ODD])).toEqual([7, 8]); // the refused row wrote nothing
        expect(Array.from(rows.mode)).toEqual([Mode.Tram, Mode.Walk]);
        expect(Array.from(rows.at)).toEqual([1, -2, 3, 4]);
        expect(Array.from(rows.constructor)).toEqual([Access.Ramp, 0]);
        expect(Array.from(rows.label as Uint32Array).length).toBe(2);
    });

    it("falls back to the plain loop where generated code is not allowed", () => {
        const real = globalThis.Function;
        // What a page whose Content-Security-Policy forbids eval does to `new Function`.
        globalThis.Function = function () {
            throw new EvalError("Refused to evaluate a string as JavaScript");
        } as unknown as FunctionConstructor;
        try {
            // A layout no other test uses, so nothing compiled is cached for it.
            const schema = defineSchema({
                version: 1,
                fields: { strings: stringTable(), csp: multiBucketArray({ a: u32(), m: enumColumn(Mode), s: stringRef() }) },
            });
            const builder = schema.builder();
            builder.builders.csp.addBucket([{ a: 1, m: Mode.Bus, s: "q" }]);
            expect(() => builder.builders.csp.push({ a: 1, m: 7 as Mode, s: "" })).toThrow(/csp\.m: value 7 at index 1/);
            const csp = schema.read(builder.build()).csp;
            expect([csp.a[0], csp.m[0]]).toEqual([1, Mode.Bus]);
            expect(csp.a.length).toBe(1); // the refused row wrote nothing
        } finally {
            globalThis.Function = real;
        }
    });
});
