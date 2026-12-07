import { describe, expect, it } from "bun:test";
import {
    CarryConflictError,
    defineSchema,
    enumArray,
    fieldFromSignature,
    migration,
    stringTable,
    UnknownSignatureError,
    type EnumCodes,
    type EnumSource,
} from "../index.ts";

enum Mode {
    Bus,
    Tram,
    Metro,
}

const Kind = { Stop: 0, Station: 1 } as const;
type Kind = (typeof Kind)[keyof typeof Kind];

describe("enumArray", () => {
    it("stores the enum's own values and reads them back as the enum", () => {
        const schema = defineSchema({
            version: 1,
            fields: { strings: stringTable(), mode: enumArray(Mode), kind: enumArray(Kind) },
        });
        const builder = schema.builder();
        builder.builders.mode.push(Mode.Tram);
        builder.builders.mode.pushMany([Mode.Bus, Mode.Metro]);
        builder.builders.kind.push(Kind.Station);

        const readers = schema.read(builder.build());
        const mode: Mode = readers.mode[0];
        const kind: Kind = readers.kind[0];

        expect(mode).toBe(Mode.Tram);
        expect(kind).toBe(Kind.Station);
        expect([...(readers.mode as unknown as Uint8Array)]).toEqual([1, 0, 2]);
        expect(readers.mode).toBeInstanceOf(Uint8Array);
    });

    it("leaves a numeric enum's reverse mappings out of the signature, sorted by value", () => {
        enum Shuffled {
            C = 7,
            A = 0,
            B = 3,
        }
        expect(enumArray(Mode).signature()).toBe("enum:Bus=0,Tram=1,Metro=2");
        expect(enumArray(Shuffled).signature()).toBe("enum:A=0,B=3,C=7");
        expect(enumArray({ B: 3, A: 0, C: 7 } as const).signature()).toBe(enumArray(Shuffled).signature());
    });

    it("widens the column only when a value needs it", () => {
        expect(enumArray({ A: 0, B: 255 }).ctor).toBe(Uint8Array);
        expect(enumArray({ A: 0, B: 256 }).ctor).toBe(Uint16Array);
        expect(enumArray({ A: 0, B: 70_000 }).ctor).toBe(Uint32Array);
    });

    it("refuses what a column of numbers cannot hold", () => {
        enum Strings {
            A = "a",
        }
        expect(() => enumArray(Strings)).toThrow(/Only numeric enums/);
        expect(() => enumArray({})).toThrow(/at least one member/);
        expect(() => enumArray({ A: 0, B: 0 })).toThrow(/A and B both have the value 0/);
        expect(() => enumArray({ A: -1 })).toThrow(/not an integer/);
        expect(() => enumArray({ A: 1.5 })).toThrow(/not an integer/);
        expect(() => enumArray({ "a,b": 0 })).toThrow(/cannot be empty or contain/);
    });

    it("refuses a value that is not a member, naming the field", () => {
        const schema = defineSchema({ version: 1, fields: { strings: stringTable(), mode: enumArray(Mode) } });
        const builder = schema.builder();

        expect(() => builder.builders.mode.push(5 as Mode)).toThrow(/mode: value 5 at index 0 is not a member/);
        expect(() => builder.builders.mode.pushMany([Mode.Bus, 9 as Mode])).toThrow(/value 9 at index 1/);
        expect(builder.builders.mode.length).toBe(0);
    });

    it("types builders and readers from the enum", () => {
        const field = enumArray(Kind);
        const builder = field.createBuilder({} as any);
        builder.push(Kind.Stop);
        // @ts-expect-error 7 is not a Kind
        expect(() => builder.push(7)).toThrow(RangeError);

        const codes: EnumCodes<Kind> = builder.values;
        const first: Kind = codes[0];
        expect(first).toBe(Kind.Stop);
        expect(field.nameOf(Kind.Station)).toBe("Station");
    });

    it("round-trips through the registry", () => {
        const signature = enumArray({ Bus: 0, Tram: 4, "Night-bus": 300 }).signature();
        expect(fieldFromSignature(signature).signature()).toBe(signature);
        expect(() => fieldFromSignature("enum:")).toThrow(UnknownSignatureError);
        expect(() => fieldFromSignature("enum:A=x")).toThrow(UnknownSignatureError);
        expect(() => fieldFromSignature("enum:A=0,B=0")).toThrow(UnknownSignatureError);
    });
});

describe("enum migrations", () => {
    const ROWS = [Mode.Bus, Mode.Tram, Mode.Metro, Mode.Tram];

    const v1 = defineSchema({ version: 1, fields: { strings: stringTable(), mode: enumArray(Mode) } });
    const buildV1 = () => {
        const builder = v1.builder();
        builder.builders.mode.pushMany(ROWS);
        return builder.build();
    };

    const to = <E extends EnumSource>(members: E, step: Record<string, unknown> = {}) =>
        defineSchema({
            version: 2,
            fields: { strings: stringTable(), mode: enumArray(members) },
            migrations: [migration({ from: 1, to: 2, defines: { mode: enumArray(members) }, ...step })],
        });

    it("carries the bytes when members are only appended", async () => {
        const v2 = to({ Bus: 0, Tram: 1, Metro: 2, Ferry: 3 });
        const { bytes, report } = await v2.migrate(buildV1());

        expect(report.steps[0].carried).toContain("mode");
        expect(report.steps[0].remapped).toEqual([]);
        expect([...(v2.read(bytes).mode as unknown as Uint8Array)]).toEqual([0, 1, 2, 1]);
    });

    it("renumbers by name when a member is inserted", async () => {
        enum ModeV2 {
            Bus,
            Trolleybus,
            Tram,
            Metro,
        }
        const v2 = to(ModeV2);
        const { bytes, report } = await v2.migrate(buildV1());

        expect(report.steps[0].remapped).toEqual(["mode"]);
        const mode = v2.read(bytes).mode;
        expect([mode[0], mode[1], mode[2], mode[3]]).toEqual([ModeV2.Bus, ModeV2.Tram, ModeV2.Metro, ModeV2.Tram]);
    });

    it("widens the column when a value outgrows a byte", async () => {
        const v2 = to({ Bus: 0, Tram: 1, Metro: 2, Rare: 1000 });
        const { bytes, report } = await v2.migrate(buildV1());

        expect(report.steps[0].remapped).toEqual(["mode"]);
        expect(v2.read(bytes).mode).toBeInstanceOf(Uint16Array);
        expect([...(v2.read(bytes).mode as unknown as Uint16Array)]).toEqual([0, 1, 2, 1]);
    });

    it("refuses a vanished member that remaps does not place", async () => {
        const v2 = to({ Bus: 0, Metro: 1 });
        await expect(v2.migrate(buildV1())).rejects.toThrow(
            /"mode" no longer has Tram \(1\)\. Say where its rows go: remaps: \{ mode: \{ Tram: "<member>" \} \}/,
        );
    });

    it("sends a vanished member's rows where remaps says", async () => {
        const v2 = to({ Bus: 0, Metro: 1, LightRail: 2 }, { remaps: { mode: { Tram: "LightRail" } } });
        const { bytes } = await v2.migrate(buildV1());
        expect([...(v2.read(bytes).mode as unknown as Uint8Array)]).toEqual([0, 2, 1, 2]);
    });

    it("fails on a row mapped to null, and only when one exists", async () => {
        const v2 = to({ Bus: 0, Tram: 1 }, { remaps: { mode: { Metro: null } } });
        await expect(v2.migrate(buildV1())).rejects.toThrow(/row 2 holds Metro, which remaps\.mode sends to null/);

        const clean = v1.builder();
        clean.builders.mode.pushMany([Mode.Bus, Mode.Tram]);
        const { bytes } = await v2.migrate(clean.build());
        expect(v2.read(bytes).mode.length).toBe(2);
    });

    it("names a remap target that is not a member", async () => {
        const v2 = to({ Bus: 0, Metro: 1 }, { remaps: { mode: { Tram: "Tramway" } } });
        await expect(v2.migrate(buildV1())).rejects.toThrow(/remaps\.mode\.Tram is "Tramway", which is not a member/);
    });

    it("names a remap key the old enum never had", async () => {
        const v2 = to({ Bus: 0, Tram: 1, Metro: 2, Ferry: 3 }, { remaps: { mode: { Tarm: "Bus" } } });
        await expect(v2.migrate(buildV1())).rejects.toThrow(/remaps\.mode names "Tarm"/);
    });

    it("refuses remaps for a field up() rebuilds", async () => {
        const v2 = to({ Bus: 0, Metro: 1 }, { rebuilds: ["mode"], remaps: { mode: { Tram: "Bus" } } });
        await expect(v2.migrate(buildV1())).rejects.toThrow(/is in `rebuilds`, so up\(\) fills it/);
    });

    it("catches writes to a renumbered field", async () => {
        const v2 = to({ Bus: 2, Tram: 1, Metro: 0 }, {
            up({ builders }: any) {
                builders.mode.push(0);
            },
        });
        await expect(v2.migrate(buildV1())).rejects.toThrow(CarryConflictError);
        await expect(v2.migrate(buildV1())).rejects.toThrow(/renumbered by enum member name/);
    });

    it("lets up() take the field over through rebuilds", async () => {
        const v2 = to({ Bus: 0, Metro: 1 }, {
            rebuilds: ["mode"],
            up({ previous, builders }: any) {
                const old = previous.get("mode") as EnumCodes<Mode>;
                for (let i = 0; i < old.length; i++) builders.mode.push(old[i] === Mode.Metro ? 1 : 0);
            },
        });
        const { bytes, report } = await v2.migrate(buildV1());

        expect(report.steps[0].rebuilt).toEqual(["mode"]);
        expect([...(v2.read(bytes).mode as unknown as Uint8Array)]).toEqual([0, 0, 1, 0]);
    });

    it("renumbers through every step of a chain", async () => {
        const v2Members = { Trolleybus: 0, Bus: 1, Tram: 2, Metro: 3 };
        const v3Members = { Metro: 0, Bus: 1, Tram: 2 };
        const v3 = defineSchema({
            version: 3,
            fields: { strings: stringTable(), mode: enumArray(v3Members) },
            migrations: [
                migration({ from: 1, to: 2, defines: { mode: enumArray(v2Members) } }),
                migration({
                    from: 2,
                    to: 3,
                    defines: { mode: enumArray(v3Members) },
                    remaps: { mode: { Trolleybus: "Bus" } },
                }),
            ],
        });
        const { bytes, report } = await v3.migrate(buildV1());

        expect(report.steps.map((step) => step.remapped)).toEqual([["mode"], ["mode"]]);
        expect([...(v3.read(bytes).mode as unknown as Uint8Array)]).toEqual([1, 2, 0, 2]);
    });

    it("types remap targets against the enum the step defines", () => {
        migration({
            id: "typed",
            defines: { mode: enumArray({ Bus: 0, Metro: 1 }) },
            remaps: { mode: { Tram: "Bus", Ferry: null } },
        });
        migration({
            id: "typed",
            defines: { mode: enumArray({ Bus: 0, Metro: 1 }) },
            // @ts-expect-error "Tramway" is not a member of the defined enum
            remaps: { mode: { Tram: "Tramway" } },
        });
    });
});
