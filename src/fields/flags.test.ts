import { describe, expect, it } from "bun:test";
import {
    defineSchema,
    fieldFromSignature,
    flagsArray,
    migration,
    stringTable,
    UnknownSignatureError,
    type EnumSource,
} from "../index.ts";

enum Feature {
    None = 0,
    Wheelchair = 1 << 0,
    Bikes = 1 << 1,
    Toilet = 1 << 2,
    All = Wheelchair | Bikes | Toilet,
}

const masks = (codes: unknown) => Array.from(codes as Uint8Array);

describe("flagsArray", () => {
    it("stores the masks themselves, with aliases left out of the signature", () => {
        const schema = defineSchema({ version: 1, fields: { strings: stringTable(), features: flagsArray(Feature) } });
        const builder = schema.builder();
        builder.builders.features.push(Feature.Wheelchair | Feature.Toilet);
        builder.builders.features.pushMany([Feature.None, Feature.All]);

        const features = schema.read(builder.build()).features;
        expect(schema.fields.features.signature()).toBe("flags:Wheelchair=0,Bikes=1,Toilet=2");
        expect(features).toBeInstanceOf(Uint8Array);
        expect(masks(features)).toEqual([0b101, 0, 0b111]);
        expect((features[0] & Feature.Bikes) !== 0).toBe(false);
        expect(schema.fields.features.namesOf(features[0])).toEqual(["Wheelchair", "Toilet"]);
    });

    it("refuses a mask with a bit no flag names, naming the field", () => {
        const schema = defineSchema({ version: 1, fields: { strings: stringTable(), features: flagsArray(Feature) } });
        const builder = schema.builder();

        expect(() => builder.builders.features.push(0b1001)).toThrow(
            /features: value 9 at index 0 sets bits no flag names \(0b1000\)/,
        );
        expect(() => builder.builders.features.push(1.5)).toThrow(/is not a 32-bit mask/);
    });

    it("widens with the highest bit, and stores bit 31 unsigned", () => {
        expect(flagsArray({ A: 1 << 7 }).ctor).toBe(Uint8Array);
        expect(flagsArray({ A: 1 << 8 }).ctor).toBe(Uint16Array);

        const top = flagsArray({ Low: 1, High: 1 << 31 });
        expect(top.ctor).toBe(Uint32Array);
        const builder = top.createBuilder({} as any);
        builder.push(1 | (1 << 31)); // negative in JS
        expect(builder.values[0]).toBe(0x8000_0001);
        expect(top.namesOf(builder.values[0])).toEqual(["Low", "High"]);
    });

    it("refuses what is not a set of single-bit flags", () => {
        enum Strings {
            A = "a",
        }
        expect(() => flagsArray(Strings)).toThrow(/Only numeric enums/);
        expect(() => flagsArray({ None: 0 })).toThrow(/needs at least one flag/);
        expect(() => flagsArray({ A: 1, B: 1 })).toThrow(/A and B are both bit 0/);
        expect(() => flagsArray({ A: 1, AB: 3 })).toThrow(/AB combines bits no single flag has \(0b10\)/);
        expect(() => flagsArray({ A: 2 ** 33 })).toThrow(/not a 32-bit mask/);
    });

    it("round-trips through the registry", () => {
        const signature = flagsArray(Feature).signature();
        expect(fieldFromSignature(signature).signature()).toBe(signature);
        expect(() => fieldFromSignature("flags:A=32")).toThrow(UnknownSignatureError);
        expect(() => fieldFromSignature("flags:A=0,B=0")).toThrow(UnknownSignatureError);
    });
});

describe("flags migrations", () => {
    const v1 = defineSchema({ version: 1, fields: { strings: stringTable(), features: flagsArray(Feature) } });
    const ROWS = [0, Feature.Wheelchair, Feature.Bikes | Feature.Toilet, Feature.All];
    const buildV1 = () => {
        const builder = v1.builder();
        builder.builders.features.pushMany(ROWS);
        return builder.build();
    };

    const to = <E extends EnumSource>(flags: E, step: Record<string, unknown> = {}) =>
        defineSchema({
            version: 2,
            fields: { strings: stringTable(), features: flagsArray(flags) },
            migrations: [migration({ from: 1, to: 2, defines: { features: flagsArray(flags) }, ...step })],
        });

    it("carries the bytes when a flag takes a new bit", async () => {
        const v2 = to({ Wheelchair: 1, Bikes: 2, Toilet: 4, Lift: 8 });
        const { bytes, report } = await v2.migrate(buildV1());

        expect(report.steps[0].carried).toContain("features");
        expect(masks(v2.read(bytes).features)).toEqual(ROWS);
    });

    it("moves every flag to its new bit by name", async () => {
        const v2 = to({ Lift: 1 << 0, Wheelchair: 1 << 1, Toilet: 1 << 2, Bikes: 1 << 3 });
        const { bytes, report } = await v2.migrate(buildV1());

        expect(report.steps[0].remapped).toEqual(["features"]);
        expect(masks(v2.read(bytes).features)).toEqual([0, 0b0010, 0b1100, 0b1110]);
    });

    it("widens when a flag moves past bit 7", async () => {
        const v2 = to({ Wheelchair: 1, Bikes: 2, Toilet: 1 << 12 });
        const { bytes } = await v2.migrate(buildV1());

        const features = v2.read(bytes).features;
        expect(features).toBeInstanceOf(Uint16Array);
        expect(Array.from(features as unknown as Uint16Array)).toEqual([0, 1, 2 | 4096, 1 | 2 | 4096]);
    });

    it("moves bits in 16- and 32-bit masks, bit 31 included", async () => {
        const wide = { A: 1 << 0, B: 1 << 9, C: 1 << 31 };
        const w1 = defineSchema({ version: 1, fields: { strings: stringTable(), f: flagsArray(wide) } });
        const b = w1.builder();
        b.builders.f.pushMany([wide.A | wide.C, wide.B, wide.A | wide.B | wide.C, 0]);
        const moved = { C: 1 << 0, A: 1 << 12, B: 1 << 30 };
        const w2 = defineSchema({
            version: 2,
            fields: { strings: stringTable(), f: flagsArray(moved) },
            migrations: [migration({ from: 1, to: 2, defines: { f: flagsArray(moved) } })],
        });
        const f = w2.read((await w2.migrate(b.build())).bytes).f;
        expect(Array.from(f as unknown as Uint32Array)).toEqual([4097, 1 << 30, 4097 + (1 << 30), 0]);

        const mid = { A: 1 << 0, B: 1 << 9 };
        const m1 = defineSchema({ version: 1, fields: { strings: stringTable(), f: flagsArray(mid) } });
        const mb = m1.builder();
        mb.builders.f.pushMany([1, 512, 513]);
        const swapped = { B: 1 << 0, A: 1 << 9 };
        const m2 = defineSchema({
            version: 2,
            fields: { strings: stringTable(), f: flagsArray(swapped) },
            migrations: [migration({ from: 1, to: 2, defines: { f: flagsArray(swapped) } })],
        });
        const g = m2.read((await m2.migrate(mb.build())).bytes).f;
        expect(Array.from(g as unknown as Uint16Array)).toEqual([512, 1, 513]);
    });

    it("refuses a vanished flag that remaps does not place", async () => {
        const v2 = to({ Wheelchair: 1, Toilet: 4 });
        await expect(v2.migrate(buildV1())).rejects.toThrow(
            /"features" no longer has Bikes \(bit 1\)\. Say where its rows go: remaps: \{ features: \{ Bikes: "<flag>" \} \} — or null to fail on any snapshot that holds one, or false to clear the bit/,
        );
    });

    it("merges a vanished flag into another, or clears it with false", async () => {
        const merged = to({ Wheelchair: 1, Toilet: 4 }, { remaps: { features: { Bikes: "Wheelchair" } } });
        expect(masks(merged.read((await merged.migrate(buildV1())).bytes).features)).toEqual([0, 1, 5, 5]);

        const cleared = to({ Wheelchair: 1, Toilet: 4 }, { remaps: { features: { Bikes: false } } });
        expect(masks(cleared.read((await cleared.migrate(buildV1())).bytes).features)).toEqual([0, 1, 4, 5]);
    });

    it("fails on a row that has a flag mapped to null, and only then", async () => {
        const v2 = to({ Wheelchair: 1, Bikes: 2 }, { remaps: { features: { Toilet: null } } });
        await expect(v2.migrate(buildV1())).rejects.toThrow(/row 2 has Toilet, which remaps\.features sends to null/);

        const clean = v1.builder();
        clean.builders.features.pushMany([Feature.Bikes]);
        expect(masks(v2.read((await v2.migrate(clean.build())).bytes).features)).toEqual([2]);
    });

    it("refuses false for an enum, which needs a member", async () => {
        const { enumArray } = await import("../index.ts");
        const e1 = defineSchema({ version: 1, fields: { strings: stringTable(), mode: enumArray({ A: 0, B: 1 }) } });
        const e2 = defineSchema({
            version: 2,
            fields: { strings: stringTable(), mode: enumArray({ A: 0 }) },
            migrations: [
                migration({ from: 1, to: 2, defines: { mode: enumArray({ A: 0 }) }, remaps: { mode: { B: false } } as any }),
            ],
        });
        await expect(e2.migrate(e1.builder().build())).rejects.toThrow(/remaps\.mode\.B is false, which only a flag can be/);
    });

    it("types remap targets for flags, false included", () => {
        migration({
            id: "typed",
            defines: { features: flagsArray({ Wheelchair: 1, Toilet: 4 }) },
            remaps: { features: { Bikes: false, Lift: "Toilet", Old: null } },
        });
        migration({
            id: "typed",
            defines: { features: flagsArray({ Wheelchair: 1, Toilet: 4 }) },
            // @ts-expect-error "Bikes" is not a flag of the defined set
            remaps: { features: { Lift: "Bikes" } },
        });
    });
});
