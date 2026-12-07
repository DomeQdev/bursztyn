import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
    bucketArray,
    defineMigrations,
    defineSchema,
    diffManifest,
    emptyJournal,
    enumArray,
    enumColumn,
    fieldsNeedingData,
    flagsArray,
    flagsColumn,
    hashLookup,
    i32Pair,
    multiBucketArray,
    numArray,
    planGeneration,
    renameCandidates,
    codedArray,
    renderField,
    singleStringRef,
    snapshotManifest,
    stringRef,
    stringRefArray,
    stringTable,
    suggestName,
    describeChange,
    trigramIndex,
    u32,
    type Journal,
    type SchemaSnapshot,
} from "./index.ts";
import { fieldFromSignature } from "./registry.ts";
import { MissingMigrationsError, SchemaDriftError, UnfinishedMigrationError } from "./bundle.ts";

const baseFields = {
    strings: stringTable(),
    city: singleStringRef(),
    stopLookup: hashLookup({ verifyVia: "stopId" }),
    stopId: stringRefArray(),
    stopName: stringRefArray(),
    stopLat: numArray(Int32Array),
    stopRoutes: bucketArray(u32()),
};

const TIMESTAMP = "2026-08-16T00:00:00.000Z";

const initial = (fields: any): { snapshot: SchemaSnapshot; journal: Journal } => {
    const result = planGeneration({
        compiled: defineSchema({ fields }).compiled,
        journal: emptyJournal(),
        previous: null,
        out: "./amber",
        importFrom: "bursztyn-db",
        timestamp: TIMESTAMP,
    });

    const snapshot = JSON.parse(
        result.files.find((file) => file.path.includes("snapshot"))!.content,
    ) as SchemaSnapshot;
    const journal = JSON.parse(
        result.files.find((file) => file.path.includes("_journal"))!.content,
    ) as Journal;

    return { snapshot, journal };
};

const generate = (fields: any, renames?: Record<string, string>) => {
    const { snapshot, journal } = initial(baseFields);
    return planGeneration({
        compiled: defineSchema({ fields }).compiled,
        journal,
        previous: snapshot,
        out: "./amber",
        importFrom: "bursztyn-db",
        renames,
        timestamp: TIMESTAMP,
    });
};

const migrationSource = (result: ReturnType<typeof generate>): string =>
    result.files.find((file) => file.path.endsWith(".ts") && !file.path.endsWith("index.ts"))!.content;

describe("renderField", () => {
    it("renders every field kind back to constructor source", () => {
        const cases: [string, string][] = [
            ["stringTable", "stringTable()"],
            ["stringRefArray", "stringRefArray()"],
            ["singleStringRef", "singleStringRef()"],
            ["trigramIndex", "trigramIndex()"],
            ["sortedU32Index", "sortedU32Index()"],
            ["rawBytes", "rawBytes()"],
            ["num:Uint16Array", "numArray(Uint16Array)"],
            ["hashLookup:stopId", 'hashLookup({ verifyVia: "stopId" })'],
            ["hashLookup:", "hashLookup()"],
            ["bucketArray:Uint32Array:1", "bucketArray(u32())"],
            ["keyedIndex:Int32Array:2", "keyedIndex(i32Pair())"],
            ["multiBucketArray:name=strRef,location=Int32Array:2", "multiBucketArray({ name: stringRef(), location: i32Pair() })"],
            ["pairIndex3:from=Uint32Array:1,to=Uint8Array:1", "pairIndex({ from: u32(), to: u8() })"],
            ["bucketArray:Uint32Array:3", "bucketArray(numColumn(Uint32Array, 3))"],
            ["num:Int32Array*1000000", "numArray(Int32Array, { scale: 1000000 })"],
            ["bucketArray:Int32Array:2*1000000", "bucketArray(i32Pair({ scale: 1000000 }))"],
            ["bucketArray:Uint16Array:3*0.5", "bucketArray(numColumn(Uint16Array, 3, { scale: 0.5 }))"],
            [
                "multiBucketArray:name=strRef,location=Int32Array:2*1000000",
                "multiBucketArray({ name: stringRef(), location: i32Pair({ scale: 1000000 }) })",
            ],
            ["coded:Int32Array", "codedArray(Int32Array)"],
            ["coded:Uint16Array:delta", "codedArray(Uint16Array, { delta: true })"],
            ["chunked:Int32Array:delta", "chunkedArray(Int32Array, { delta: true })"],
            ["enum:Bus=0,Tram=1", "enumArray({ Bus: 0, Tram: 1 })"],
            ["enum:Night-bus=0,Tram=300", 'enumArray({ "Night-bus": 0, Tram: 300 })'],
            ["flags:Step=0,Ramp=3", "flagsArray({ Step: 1 << 0, Ramp: 1 << 3 })"],
            ["bucketArray:enum:Bus=0:Tram=1", "bucketArray(enumColumn({ Bus: 0, Tram: 1 }))"],
            ["keyedIndex:flags:A=0:B=1", "keyedIndex(flagsColumn({ A: 1 << 0, B: 1 << 1 }))"],
            [
                "multiBucketArray:to=Uint32Array:1,mode=enum:Walk=0:Bus=1,access=flags:Step=0",
                "multiBucketArray({ to: u32(), mode: enumColumn({ Walk: 0, Bus: 1 }), access: flagsColumn({ Step: 1 << 0 }) })",
            ],
        ];

        for (const [signature, expected] of cases) {
            expect(renderField(signature, new Set())).toBe(expected);
        }
    });

    it("round-trips through fieldFromSignature for real schema fields", () => {
        const fields = {
            ...baseFields,
            entrances: multiBucketArray({ name: stringRef(), location: i32Pair() }),
            search: trigramIndex(),
            stopLon: numArray(Int32Array, { scale: 1e6 }),
            shape: bucketArray(i32Pair({ scale: 1e6 })),
            weights: bucketArray(u32({ scale: 1e-7 })),
        };

        for (const entry of defineSchema({ fields }).compiled.layout) {
            expect(fieldFromSignature(entry.signature).signature()).toBe(entry.signature);
        }
    });

    it("reads the scale back from a signature", () => {
        expect((fieldFromSignature("num:Int32Array*1000000") as ReturnType<typeof numArray>).scale).toBe(1e6);
        expect(fieldFromSignature("num:Int32Array") as ReturnType<typeof numArray>).toHaveProperty("scale", undefined);
        expect(() => fieldFromSignature("num:Int32Array*0")).toThrow(/Unknown field signature/);
        expect(() => fieldFromSignature("bucketArray:Int32Array:2*")).toThrow(/Unknown field signature/);
    });

    it("falls back to fieldFromSignature for anything unknown", () => {
        const imports = new Set<string>();
        expect(renderField("someFutureField:x", imports)).toBe('fieldFromSignature("someFutureField:x")');
        expect(imports.has("fieldFromSignature")).toBe(true);
    });
});

describe("planGeneration", () => {
    it("initialises at version 0 without a migration file", () => {
        const result = planGeneration({
            compiled: defineSchema({ fields: baseFields }).compiled,
            journal: emptyJournal(),
            previous: null,
            out: "./amber",
            importFrom: "bursztyn-db",
            timestamp: TIMESTAMP,
        });

        expect(result.status).toBe("initial");
        expect(result.version).toBe(0);
        expect(result.files.map((file) => file.path)).toEqual([
            "./amber/meta/0000_snapshot.json",
            "./amber/meta/_journal.json",
            "./amber/index.ts",
        ]);
    });

    it("reports up-to-date when nothing changed", () => {
        expect(generate(baseFields).status).toBe("up-to-date");
    });

    it("generates a placeholder for an added field", () => {
        const result = generate({ ...baseFields, stopBearing: numArray(Uint16Array) });

        expect(result.status).toBe("generated");
        expect(result.id).toBe("0001_add_stop_bearing");
        expect(result.change!.added).toEqual([{ name: "stopBearing", signature: "num:Uint16Array" }]);

        const source = migrationSource(result);
        expect(source).toContain("stopBearing: numArray(Uint16Array)");
        expect(source).toContain('pending: ["stopBearing"]');
        expect(source).toContain('todo("stopBearing")');
        expect(source).toContain("Carried over untouched: strings, city");
    });

    it("generates a finished migration for a rename", () => {
        const { stopName, ...rest } = baseFields;
        const result = generate({ ...rest, stopLabel: stringRefArray() }, { stopName: "stopLabel" });

        const source = migrationSource(result);
        expect(source).toContain('renames: { stopName: "stopLabel" }');
        expect(source).not.toContain("pending");
        expect(source).not.toContain("todo");
        expect(result.id).toBe("0001_rename_stop_name_to_stop_label");
    });

    it("generates drops for a removed field", () => {
        const { stopRoutes, ...rest } = baseFields;
        const source = migrationSource(generate(rest));

        expect(source).toContain('drops: ["stopRoutes"]');
        expect(source).not.toContain("pending");
    });

    it("asks for data when a field changes type, and hints at the old reader", () => {
        const source = migrationSource(generate({ ...baseFields, stopLat: numArray(Float64Array) }));

        expect(source).toContain("stopLat: numArray(Float64Array)");
        expect(source).toContain('pending: ["stopLat"]');
        expect(source).toContain("// stopLat: num:Int32Array -> num:Float64Array");
        expect(source).toContain('previous.get<Int32Array>("stopLat")');
    });

    it("hints at the decoded reader when a coded field changes type", () => {
        const { snapshot, journal } = initial({ ...baseFields, stopLat: codedArray(Int32Array, { delta: true }) });
        const result = planGeneration({
            compiled: defineSchema({ fields: baseFields }).compiled,
            journal,
            previous: snapshot,
            out: "./amber",
            importFrom: "bursztyn-db",
            timestamp: TIMESTAMP,
        });

        expect(migrationSource(result)).toContain('previous.get<Int32Array>("stopLat")');
    });

    it("still bumps the version for a pure reorder", () => {
        const { stopLat, stopRoutes, ...rest } = baseFields;
        const result = generate({ ...rest, stopRoutes, stopLat });

        expect(result.status).toBe("generated");
        expect(result.change!.reordered).toBe(true);
        expect(migrationSource(result)).not.toContain("pending");
    });

    it("writes the field manifest into the barrel so drift can be diffed offline", () => {
        const result = generate({ ...baseFields, stopBearing: numArray(Uint16Array) });
        const barrel = result.files.find((file) => file.path.endsWith("index.ts"))!.content;

        expect(barrel).toContain('["stopBearing", "num:Uint16Array", 1]');
        expect(barrel).toContain("import m0001 from \"./0001_add_stop_bearing\"");
        expect(barrel).toContain("entries: [m0001]");
    });

    it("names the schema in the barrel when a project has several", () => {
        const barrel = (schemaName?: string) => {
            const result = planGeneration({
                compiled: defineSchema({ fields: baseFields }).compiled,
                journal: emptyJournal(),
                previous: null,
                out: "./amber/stops",
                importFrom: "bursztyn-db",
                schemaName,
                timestamp: TIMESTAMP,
            });
            return result.files.find((file) => file.path.endsWith("index.ts"))!.content;
        };

        expect(barrel("stops")).toContain('name: "stops"');
        expect(barrel()).not.toContain("name:");
    });
});

describe("rename detection", () => {
    it("spots a disappeared/appeared pair with the same signature", () => {
        const { snapshot } = initial(baseFields);
        const { stopName, ...rest } = baseFields;
        const compiled = defineSchema({ fields: { ...rest, stopLabel: stringRefArray() } }).compiled;

        const candidates = renameCandidates(diffManifest(snapshotManifest(snapshot), compiled.layout));
        expect(candidates).toContainEqual({
            removed: "stopName",
            added: "stopLabel",
            signature: "stringRefArray",
        });
    });

    it("does not treat differently typed fields as a rename", () => {
        const { snapshot } = initial(baseFields);
        const { stopLat, ...rest } = baseFields;
        const compiled = defineSchema({ fields: { ...rest, altitude: numArray(Uint8Array) } }).compiled;

        expect(renameCandidates(diffManifest(snapshotManifest(snapshot), compiled.layout))).toEqual([]);
    });

    it("drops the pair from added/removed once the rename is confirmed", () => {
        const { snapshot } = initial(baseFields);
        const { stopName, ...rest } = baseFields;
        const compiled = defineSchema({ fields: { ...rest, stopLabel: stringRefArray() } }).compiled;
        const diff = diffManifest(snapshotManifest(snapshot), compiled.layout);

        const change = describeChange(diff, { stopName: "stopLabel" }, snapshotManifest(snapshot));
        expect(change.added).toEqual([]);
        expect(change.removed).toEqual([]);
        expect(change.renamed).toEqual([
            { from: "stopName", to: "stopLabel", signature: "stringRefArray" },
        ]);
    });
});

describe("suggestName", () => {
    const change = (partial: Partial<ReturnType<typeof describeChange>>) => ({
        added: [],
        removed: [],
        changed: [],
        renamed: [],
        reordered: false,
        ...partial,
    });

    it("names the migration after what changed", () => {
        expect(suggestName(change({ added: [{ name: "stopBearing", signature: "x" }] }))).toBe(
            "add_stop_bearing",
        );
        expect(suggestName(change({ removed: [{ name: "oldThing", signature: "x" }] }))).toBe(
            "drop_old_thing",
        );
        expect(suggestName(change({ changed: [{ name: "stopLat", before: "a", after: "b" }] }))).toBe(
            "change_stop_lat",
        );
        expect(suggestName(change({ reordered: true }))).toBe("reorder_fields");
        expect(
            suggestName(
                change({
                    added: [
                        { name: "a", signature: "x" },
                        { name: "b", signature: "x" },
                    ],
                }),
            ),
        ).toBe("add_2_fields");
    });
});

describe("managed schema enforcement", () => {
    const bundleFor = (fields: any, entries: any[] = []) => {
        const compiled = defineSchema({ fields }).compiled;
        return defineMigrations({
            hash: compiled.hash.toString(),
            fields: compiled.layout.map(
                (entry) => [entry.name, entry.signature, entry.sectionCount] as [string, string, number],
            ),
            entries,
        });
    };

    it("accepts a schema that matches the generated bundle", () => {
        const schema = defineSchema({ fields: baseFields, migrations: bundleFor(baseFields) });
        expect(schema.version).toBe(0);
    });

    it("refuses to start when the schema drifted, naming the fields", () => {
        const bundle = bundleFor(baseFields);

        try {
            defineSchema({ fields: { ...baseFields, stopBearing: numArray(Uint16Array) }, migrations: bundle });
            throw new Error("should have thrown");
        } catch (error) {
            expect(error).toBeInstanceOf(SchemaDriftError);
            expect((error as Error).message).toContain("+ stopBearing (num:Uint16Array)");
            expect((error as Error).message).toContain("bursztyn generate");
        }
    });

    it("refuses to start while a migration still has placeholders", () => {
        const fields = { ...baseFields, stopBearing: numArray(Uint16Array) };
        const bundle = bundleFor(fields, [
            { id: "0001_add_stop_bearing", defines: ["stopBearing"], pending: ["stopBearing"] },
        ]);

        try {
            defineSchema({ fields, migrations: bundle });
            throw new Error("should have thrown");
        } catch (error) {
            expect(error).toBeInstanceOf(UnfinishedMigrationError);
            expect((error as Error).message).toContain("0001_add_stop_bearing");
            expect((error as Error).message).toContain("- stopBearing");
        }
    });

    it("refuses to start when nothing has been generated yet", () => {
        expect(() =>
            defineSchema({
                fields: baseFields,
                migrations: defineMigrations({ hash: "0", entries: [] }),
            }),
        ).toThrow(MissingMigrationsError);
    });

    it("names the schema and the folder to regenerate when a project has several", () => {
        const named = (fields: any, entries: any[] = []) => {
            const compiled = defineSchema({ fields }).compiled;
            return defineMigrations({
                name: "stops",
                hash: compiled.hash.toString(),
                fields: compiled.layout.map(
                    (entry) => [entry.name, entry.signature, entry.sectionCount] as [string, string, number],
                ),
                entries,
            });
        };

        const drift = () =>
            defineSchema({
                fields: { ...baseFields, stopBearing: numArray(Uint16Array) },
                migrations: named(baseFields),
            });
        expect(drift).toThrow(SchemaDriftError);
        expect(drift).toThrow(/Schema "stops" has changes/);
        expect(drift).toThrow(/bursztyn generate --only stops/);

        const fields = { ...baseFields, stopBearing: numArray(Uint16Array) };
        const unfinished = () =>
            defineSchema({
                fields,
                migrations: named(fields, [
                    { id: "0001_add_stop_bearing", defines: ["stopBearing"], pending: ["stopBearing"] },
                ]),
            });
        expect(unfinished).toThrow(UnfinishedMigrationError);
        expect(unfinished).toThrow(/Unfinished migrations in "stops"/);

        const missing = () =>
            defineSchema({
                fields: baseFields,
                migrations: defineMigrations({ name: "stops", hash: "0", entries: [] }),
            });
        expect(missing).toThrow(MissingMigrationsError);
        expect(missing).toThrow(/bursztyn generate --only stops/);
    });

    it("derives version from the bundle and rejects a manual one", () => {
        const fields = { ...baseFields, stopBearing: numArray(Uint16Array) };
        const bundle = bundleFor(fields, [{ id: "0001_add_stop_bearing", defines: ["stopBearing"] }]);

        expect(defineSchema({ fields, migrations: bundle }).version).toBe(1);
        expect(() => defineSchema({ fields, migrations: bundle, version: 3 })).toThrow(
            /`version` is managed by the bursztyn CLI/,
        );
    });

    it("numbers bundle steps sequentially so the chain resolves", async () => {
        const fields = { ...baseFields, stopBearing: numArray(Uint16Array) };
        const schema = defineSchema({
            fields,
            migrations: bundleFor(fields, [
                {
                    id: "0001_add_stop_bearing",
                    defines: ["stopBearing"],
                    up({ previous, builders }: any) {
                        const ids = previous.get("stopId") as Uint32Array;
                        for (let i = 0; i < ids.length; i++) builders.stopBearing.push(180);
                    },
                },
            ]),
        });

        const legacy = defineSchema({ fields: baseFields }).builder();
        legacy.builders.stopId.pushString("a");
        legacy.builders.stopName.pushString("A");
        legacy.builders.stopLat.push(1);
        legacy.builders.stopRoutes.addBucket([1]);

        const { readers, report } = await schema.open(legacy.build(), { migrate: true });
        expect(report.steps[0].from).toBe(0);
        expect(report.steps[0].to).toBe(1);
        expect(Array.from(readers.stopBearing)).toEqual([180]);
    });
});

describe("enum changes", () => {
    const withMode = (members: Record<string, number>) => ({ ...baseFields, stopMode: enumArray(members) });

    const generateFrom = (before: any, after: any, importFrom = "bursztyn-db") => {
        const { snapshot, journal } = initial(before);
        return planGeneration({
            compiled: defineSchema({ fields: after }).compiled,
            journal,
            previous: snapshot,
            out: "./amber",
            importFrom,
            timestamp: TIMESTAMP,
        });
    };

    const V1 = { Bus: 0, Tram: 1, Metro: 2 };

    it("needs nothing filled in when every member keeps its name", () => {
        const result = generateFrom(withMode(V1), withMode({ Bus: 0, Trolleybus: 1, Tram: 2, Metro: 3 }));
        const source = migrationSource(result);

        expect(fieldsNeedingData(result.change!)).toEqual([]);
        expect(source).toContain("stopMode: enumArray({ Bus: 0, Trolleybus: 1, Tram: 2, Metro: 3 })");
        expect(source).toContain("Enum values and flags renumbered by member name: stopMode");
        expect(source).not.toContain("pending");
        expect(source).not.toContain("todo");
        expect(source).not.toContain("remaps");
    });

    it("asks where a vanished member goes, and spots a likely rename", () => {
        const result = generateFrom(withMode(V1), withMode({ Bus: 0, Tramway: 1 }));
        const source = migrationSource(result);

        expect(fieldsNeedingData(result.change!)).toEqual(["stopMode"]);
        expect(source).toContain('stopMode: { Tram: "", Metro: "" },');
        expect(source).toContain("// Tram (1): Tramway took its value — a rename?");
        expect(source).toContain('pending: ["stopMode"]');
        expect(source).toContain("Fill in `remaps`, then delete the names from `pending`.");
        expect(source).not.toContain("up(");
    });

    it("still asks for up() when an enum replaces a plain number column", () => {
        const before = { ...baseFields, stopMode: numArray(Uint8Array) };
        const source = migrationSource(generateFrom(before, withMode(V1)));

        expect(source).toContain('pending: ["stopMode"]');
        expect(source).toContain('previous.get<Uint8Array>("stopMode")');
        expect(source).toContain('todo("stopMode")');
    });

    it("writes a migration that actually renumbers old snapshots", async () => {
        const dir = await mkdtemp(join(tmpdir(), "bursztyn-enum-"));
        try {
            const index = pathToFileURL(join(import.meta.dir, "index.ts")).href;
            const before = withMode(V1);
            const after = withMode({ Bus: 0, Trolleybus: 1, LightRail: 2, Metro: 3 });
            const result = generateFrom(before, after, index);

            // What a person does with the generated file: place the vanished member, clear pending.
            const filled = migrationSource(result)
                .replace('Tram: ""', 'Tram: "LightRail"')
                .replace(/\s*pending: \[[^\]]*\],/, "");
            const file = join(dir, "0001_step.ts");
            await writeFile(file, filled);
            const step = (await import(pathToFileURL(file).href)).default;

            const compiled = defineSchema({ fields: after }).compiled;
            const schema = defineSchema({
                fields: after,
                migrations: defineMigrations({
                    hash: compiled.hash.toString(),
                    fields: compiled.layout.map((e) => [e.name, e.signature, e.sectionCount] as [string, string, number]),
                    entries: [step],
                }),
            });

            const legacy = defineSchema({ fields: before }).builder();
            legacy.builders.stopId.pushString("a");
            legacy.builders.stopName.pushString("A");
            legacy.builders.stopLat.push(1);
            legacy.builders.stopRoutes.addBucket([]);
            legacy.builders.stopMode.pushMany([2, 1, 0] as any);

            const { readers, report } = await schema.open(legacy.build(), { migrate: true });
            expect(report.steps[0].remapped).toEqual(["stopMode"]);
            expect(Array.from(readers.stopMode as unknown as Uint8Array)).toEqual([3, 2, 0]);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("refuses at import a remap left as a placeholder once pending is cleared", () => {
        const entry = { id: "0001_change_stop_mode", defines: { stopMode: enumArray({ Bus: 0 }) }, remaps: { stopMode: { Tram: "" } } };

        expect(() => defineMigrations({ hash: "0", entries: [{ ...entry, pending: ["stopMode"] }] })).not.toThrow();
        expect(() => defineMigrations({ hash: "0", entries: [entry as any] })).toThrow(
            /remaps\.stopMode\.Tram is "", which is not a member of the new enum \(Bus\)/,
        );
    });
});

describe("enum and flags columns in generated migrations", () => {
    const Mode = { Walk: 0, Bus: 1, Tram: 2 } as const;
    const Access = { Step: 1 << 0, Ramp: 1 << 1 } as const;
    const withTransfers = (mode: Record<string, number>, access: Record<string, number>) => ({
        ...baseFields,
        transfers: multiBucketArray({ to: u32(), mode: enumColumn(mode), access: flagsColumn(access) }),
    });

    const generateFrom = (before: any, after: any, importFrom = "bursztyn-db") => {
        const { snapshot, journal } = initial(before);
        return planGeneration({
            compiled: defineSchema({ fields: after }).compiled,
            journal,
            previous: snapshot,
            out: "./amber",
            importFrom,
            timestamp: TIMESTAMP,
        });
    };

    it("needs nothing filled in when columns keep every name", () => {
        const result = generateFrom(
            withTransfers(Mode, Access),
            withTransfers({ Walk: 0, Bus: 1, Trolleybus: 2, Tram: 3 }, { Step: 1, Lift: 2, Ramp: 4 }),
        );

        expect(fieldsNeedingData(result.change!)).toEqual([]);
        expect(migrationSource(result)).toContain(
            "transfers: multiBucketArray({ to: u32(), mode: enumColumn({ Walk: 0, Bus: 1, Trolleybus: 2, Tram: 3 }), " +
                "access: flagsColumn({ Step: 1 << 0, Lift: 1 << 1, Ramp: 1 << 2 }) }),",
        );
        expect(migrationSource(result)).not.toContain("pending");
    });

    it("asks per column, and points out a likely rename of a flag", () => {
        const result = generateFrom(withTransfers(Mode, Access), withTransfers({ Walk: 0, Bus: 1 }, { Step: 1, Wheelchair: 2 }));
        const source = migrationSource(result);

        expect(source).toContain('transfers: { mode: { Tram: "" }, access: { Ramp: "" } },');
        expect(source).toContain("// access.Ramp (bit 1): Wheelchair took its bit — a rename?");
        expect(source).toContain("or, for a flag, false to clear the bit");
        expect(source).toContain('pending: ["transfers"]');
    });

    it("writes a migration that renumbers the columns of old snapshots", async () => {
        const dir = await mkdtemp(join(tmpdir(), "bursztyn-columns-"));
        try {
            const index = pathToFileURL(join(import.meta.dir, "index.ts")).href;
            const before = withTransfers(Mode, Access);
            const after = withTransfers({ Walk: 0, Rail: 1, Bus: 2 }, { Ramp: 1, Step: 2 });
            const filled = migrationSource(generateFrom(before, after, index))
                .replace('Tram: ""', 'Tram: "Rail"')
                .replace(/\s*pending: \[[^\]]*\],/, "");
            const file = join(dir, "0001_step.ts");
            await writeFile(file, filled);
            const step = (await import(pathToFileURL(file).href)).default;

            const compiled = defineSchema({ fields: after }).compiled;
            const schema = defineSchema({
                fields: after,
                migrations: defineMigrations({
                    hash: compiled.hash.toString(),
                    fields: compiled.layout.map((e) => [e.name, e.signature, e.sectionCount] as [string, string, number]),
                    entries: [step],
                }),
            });

            const legacy = defineSchema({ fields: before }).builder();
            legacy.builders.stopId.pushString("a");
            legacy.builders.stopName.pushString("A");
            legacy.builders.stopLat.push(1);
            legacy.builders.stopRoutes.addBucket([]);
            legacy.builders.transfers.addBucket([
                { to: 1, mode: Mode.Tram, access: Access.Ramp },
                { to: 2, mode: Mode.Bus, access: Access.Step | Access.Ramp },
            ]);

            const { readers, report } = await schema.open(legacy.build(), { migrate: true });
            expect(report.steps[0].remapped).toEqual(["transfers"]);
            expect(Array.from(readers.transfers.mode as unknown as Uint8Array)).toEqual([1, 2]);
            expect(Array.from(readers.transfers.access as unknown as Uint8Array)).toEqual([1, 3]);
            expect(Array.from(readers.transfers.to)).toEqual([1, 2]);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("refuses at import a column remap that targets no member", () => {
        const transfers = multiBucketArray({ to: u32(), mode: enumColumn({ Walk: 0 }), access: flagsColumn({ Step: 1 }) });
        const entry = { id: "0001_change_transfers", defines: { transfers }, remaps: { transfers: { mode: { Tram: "" }, access: { Ramp: false } } } };

        expect(() => defineMigrations({ hash: "0", entries: [entry as any] })).toThrow(
            /remaps\.transfers\.mode\.Tram is "", which is not a member of the new enum \(Walk\)/,
        );
    });
});
