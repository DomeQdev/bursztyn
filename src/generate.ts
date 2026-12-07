import { diffManifest, type ManifestEntry } from "./format.ts";
import {
    barrelPath,
    journalPath,
    migrationNumber,
    migrationPath,
    snapshotManifest,
    snapshotPath,
    type Journal,
    type JournalEntry,
    type SchemaSnapshot,
} from "./journal.ts";
import type { CompiledSchema } from "./layout.ts";
import type { FieldDiff } from "./errors.ts";
import { splitScale } from "./columns.ts";
import { parseMembers } from "./fields/enum.ts";
import { fieldFromSignature } from "./registry.ts";
import { namedSectionsOf, renumberable } from "./renumber.ts";
import type { Field } from "./types.ts";

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const objectKey = (name: string) => (IDENTIFIER.test(name) ? name : JSON.stringify(name));

const COLUMN_ALIASES: Record<string, string> = {
    "Uint8Array:1": "u8",
    "Uint16Array:1": "u16",
    "Uint32Array:1": "u32",
    "Int8Array:1": "i8",
    "Int16Array:1": "i16",
    "Int32Array:1": "i32",
    "Float32Array:1": "f32",
    "Float64Array:1": "f64",
    "Int32Array:2": "i32Pair",
    strRef: "stringRef",
};

const scaleOption = (scale: number | undefined): string => (scale === undefined ? "" : `{ scale: ${scale} }`);

// The members as they are at this version, written out: the project's own enum
// moves on, and a generated step must not move with it. Flags read as the
// `1 << n` they are declared as.
const renderMembers = (body: string, separator: "," | ":", kind: "enum" | "flags"): string | null => {
    const members = parseMembers(body, separator);
    if (!members) return null;
    return `{ ${members.map(([name, value]) => `${objectKey(name)}: ${kind === "flags" ? `1 << ${value}` : value}`).join(", ")} }`;
};

const NAMED: [prefix: string, kind: "enum" | "flags", field: string, column: string][] = [
    ["enum:", "enum", "enumArray", "enumColumn"],
    ["flags:", "flags", "flagsArray", "flagsColumn"],
];

const renderNamed = (
    text: string,
    separator: "," | ":",
    imports: Set<string>,
): string | null => {
    for (const [prefix, kind, field, column] of NAMED) {
        if (!text.startsWith(prefix)) continue;
        const members = renderMembers(text.slice(prefix.length), separator, kind);
        if (!members) return null;
        const ctor = separator === "," ? field : column;
        imports.add(ctor);
        return `${ctor}(${members})`;
    }
    return null;
};

const renderColumn = (tag: string, imports: Set<string>): string => {
    const named = renderNamed(tag, ":", imports);
    if (named) return named;

    const [body, scale] = splitScale(tag) ?? [tag, undefined];
    const alias = COLUMN_ALIASES[body];
    if (alias) {
        imports.add(alias);
        return `${alias}(${scaleOption(scale)})`;
    }

    const sep = body.lastIndexOf(":");
    imports.add("numColumn");
    const options = scale === undefined ? "" : `, ${scaleOption(scale)}`;
    return `numColumn(${body.slice(0, sep)}, ${body.slice(sep + 1)}${options})`;
};

const renderColumns = (spec: string, imports: Set<string>): string => {
    if (spec.length === 0) return "{}";

    const columns = spec.split(",").map((part) => {
        const eq = part.indexOf("=");
        return `${part.slice(0, eq)}: ${renderColumn(part.slice(eq + 1), imports)}`;
    });

    return `{ ${columns.join(", ")} }`;
};

export const renderField = (signature: string, imports: Set<string>): string => {
    const sep = signature.indexOf(":");
    const kind = sep === -1 ? signature : signature.slice(0, sep);
    const rest = sep === -1 ? "" : signature.slice(sep + 1);

    switch (kind) {
        case "stringTable":
        case "stringRefArray":
        case "singleStringRef":
        case "trigramIndex":
        case "sortedU32Index":
        case "rawBytes":
            imports.add(kind);
            return `${kind}()`;
        case "num": {
            const [ctor, scale] = splitScale(rest) ?? [rest, undefined];
            imports.add("numArray");
            return scale === undefined ? `numArray(${ctor})` : `numArray(${ctor}, ${scaleOption(scale)})`;
        }
        case "coded":
        case "chunked": {
            const name = kind === "coded" ? "codedArray" : "chunkedArray";
            const [ctor, flag] = rest.split(":");
            imports.add(name);
            return flag === "delta" ? `${name}(${ctor}, { delta: true })` : `${name}(${ctor})`;
        }
        case "hashLookup":
            imports.add("hashLookup");
            return rest.length > 0 ? `hashLookup({ verifyVia: "${rest}" })` : "hashLookup()";
        case "bucketArray":
        case "keyedIndex":
            imports.add(kind);
            return `${kind}(${renderColumn(rest, imports)})`;
        case "multiBucketArray":
            imports.add(kind);
            return `${kind}(${renderColumns(rest, imports)})`;
        case "pairIndex3":
            imports.add("pairIndex");
            return `pairIndex(${renderColumns(rest, imports)})`;
        case "enum":
        case "flags": {
            const named = renderNamed(signature, ",", imports);
            if (named) return named;
            break;
        }
    }

    // Anything without a constructor of its own — a field type registered
    // after this was written — still round-trips through its signature.
    imports.add("fieldFromSignature");
    return `fieldFromSignature("${signature}")`;
};

const READER_TYPES: Record<string, string> = {
    stringRefArray: "Uint32Array",
};

const fieldOrNull = (signature: string): Field<any, any> | null => {
    try {
        return fieldFromSignature(signature);
    } catch {
        return null;
    }
};

const readerType = (signature: string): string | undefined => {
    if (signature.startsWith("num:")) return (splitScale(signature.slice(4)) ?? [signature.slice(4)])[0];
    if (signature.startsWith("coded:")) return signature.split(":")[1];
    if (/^(enum|flags):/.test(signature)) {
        const field = fieldOrNull(signature);
        if (field) return namedSectionsOf(field)[0]?.ctor.name;
    }
    return READER_TYPES[signature];
};

const snakeCase = (name: string): string =>
    name
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/[^A-Za-z0-9]+/g, "_")
        .toLowerCase();

export interface SchemaChange {
    added: { name: string; signature: string }[];
    removed: { name: string; signature: string }[];
    changed: { name: string; before: string; after: string }[];
    renamed: { from: string; to: string; signature: string }[];
    reordered: boolean;
}

export const describeChange = (
    diff: FieldDiff[],
    renames: Record<string, string>,
    previous: ManifestEntry[],
): SchemaChange => {
    const renamedFrom = new Set(Object.keys(renames));
    const renamedTo = new Set(Object.values(renames));
    const signatureOf = new Map(previous.map((entry) => [entry.name, entry.signature]));

    return {
        added: diff
            .filter((entry) => entry.kind === "added" && !renamedTo.has(entry.name))
            .map((entry) => ({ name: entry.name, signature: (entry as any).signature })),
        removed: diff
            .filter((entry) => entry.kind === "removed" && !renamedFrom.has(entry.name))
            .map((entry) => ({ name: entry.name, signature: (entry as any).signature })),
        changed: diff
            .filter((entry) => entry.kind === "changed")
            .map((entry) => entry as Extract<FieldDiff, { kind: "changed" }>),
        renamed: Object.entries(renames).map(([from, to]) => ({
            from,
            to,
            signature: signatureOf.get(from) ?? "",
        })),
        reordered: diff.some((entry) => entry.kind === "moved"),
    };
};

export const isEmptyChange = (change: SchemaChange): boolean =>
    change.added.length === 0 &&
    change.removed.length === 0 &&
    change.changed.length === 0 &&
    change.renamed.length === 0 &&
    !change.reordered;

export const suggestName = (change: SchemaChange): string => {
    const parts: string[] = [];
    if (change.added.length === 1) parts.push(`add_${snakeCase(change.added[0].name)}`);
    else if (change.added.length > 1) parts.push(`add_${change.added.length}_fields`);

    if (change.removed.length === 1) parts.push(`drop_${snakeCase(change.removed[0].name)}`);
    else if (change.removed.length > 1) parts.push(`drop_${change.removed.length}_fields`);

    if (change.changed.length === 1) parts.push(`change_${snakeCase(change.changed[0].name)}`);
    else if (change.changed.length > 1) parts.push(`change_${change.changed.length}_fields`);

    if (change.renamed.length === 1) {
        parts.push(`rename_${snakeCase(change.renamed[0].from)}_to_${snakeCase(change.renamed[0].to)}`);
    } else if (change.renamed.length > 1) parts.push(`rename_${change.renamed.length}_fields`);

    if (parts.length === 0) return change.reordered ? "reorder_fields" : "update_schema";
    return parts.slice(0, 2).join("_and_");
};

export const renameCandidates = (
    diff: FieldDiff[],
): { removed: string; added: string; signature: string }[] => {
    const candidates: { removed: string; added: string; signature: string }[] = [];

    for (const entry of diff) {
        if (entry.kind !== "removed") continue;
        for (const other of diff) {
            if (other.kind === "added" && other.signature === entry.signature) {
                candidates.push({ removed: entry.name, added: other.name, signature: entry.signature });
            }
        }
    }

    return candidates;
};

export interface EnumChange {
    name: string;
    /** The column, in a field with several; "" for a field with one. */
    column: string;
    kind: "enum" | "flags";
    /** Old members with no member of the same name in the new list — with their value, or bit. */
    vanished: { name: string; value: number }[];
    /** New members, by value or bit — a vanished member's number taken by one of these is likely a rename. */
    appeared: Map<number, string>;
}

/**
 * One entry per enum or flags section of a field whose only change is those
 * member lists. Null for any other change.
 */
export const enumChanges = (name: string, before: string, after: string): EnumChange[] | null => {
    const old = fieldOrNull(before);
    const now = fieldOrNull(after);
    const pairs = old && now && renumberable(old, now);
    if (!pairs) return null;

    return pairs.map(([a, b]) => {
        const newNames = new Set(b.members.map(([member]) => member));
        const oldNames = new Set(a.members.map(([member]) => member));
        return {
            name,
            column: b.column,
            kind: b.kind,
            vanished: a.members
                .filter(([member]) => !newNames.has(member))
                .map(([member, value]) => ({ name: member, value })),
            appeared: new Map(
                b.members.filter(([member]) => !oldNames.has(member)).map(([member, value]) => [value, member]),
            ),
        };
    });
};

/** `enumChanges` for a field with exactly one enum or flags section. */
export const enumChange = (name: string, before: string, after: string): EnumChange | null => {
    const changes = enumChanges(name, before, after);
    return changes && changes.length === 1 ? changes[0] : null;
};

/**
 * The fields a generated migration leaves for a person to fill — everything
 * added or changed, except enum and flags whose members all keep their names.
 */
export const fieldsNeedingData = (change: SchemaChange): string[] => [
    ...change.added.map((field) => field.name),
    ...change.changed
        .filter((field) => {
            const changes = enumChanges(field.name, field.before, field.after);
            return !changes || changes.some((entry) => entry.vanished.length > 0);
        })
        .map((field) => field.name),
];

const renderMigrationFile = (
    id: string,
    change: SchemaChange,
    previous: ManifestEntry[],
    importFrom: string,
): string => {
    const imports = new Set<string>(["migration"]);
    const lines: string[] = [];

    const definitions = [
        ...change.added.map((field) => ({ name: field.name, signature: field.signature })),
        ...change.changed.map((field) => ({ name: field.name, signature: field.after })),
    ];

    lines.push(`    id: "${id}",`);

    if (definitions.length > 0) {
        lines.push("    defines: {");
        for (const field of definitions) {
            lines.push(`        ${field.name}: ${renderField(field.signature, imports)},`);
        }
        lines.push("    },");
    }

    if (change.renamed.length > 0) {
        const pairs = change.renamed.map((entry) => `${entry.from}: "${entry.to}"`);
        lines.push(`    renames: { ${pairs.join(", ")} },`);
    }

    if (change.removed.length > 0) {
        lines.push(`    drops: [${change.removed.map((field) => `"${field.name}"`).join(", ")}],`);
    }

    const enums = change.changed
        .map((field) => ({ name: field.name, changes: enumChanges(field.name, field.before, field.after) }))
        .filter((entry): entry is { name: string; changes: EnumChange[] } => entry.changes !== null);
    const remapped = enums.filter((entry) => entry.changes.some((c) => c.vanished.length > 0));
    const needed = new Set(fieldsNeedingData(change));
    const filledInUp = definitions.filter(
        (field) => needed.has(field.name) && !remapped.some((entry) => entry.name === field.name),
    );

    if (remapped.length > 0) {
        const flags = remapped.some((entry) => entry.changes.some((c) => c.kind === "flags" && c.vanished.length > 0));
        lines.push("    // Members that are gone: name the member each one's rows become, or null to fail");
        lines.push(`    // on any snapshot that still holds one${flags ? " — or, for a flag, false to clear the bit" : ""}.`);
        lines.push("    remaps: {");
        for (const entry of remapped) {
            const gone = entry.changes.filter((c) => c.vanished.length > 0);
            for (const c of gone) {
                for (const member of c.vanished) {
                    const successor = c.appeared.get(member.value);
                    if (!successor) continue;
                    const where = c.kind === "enum" ? `${member.value}` : `bit ${member.value}`;
                    lines.push(
                        `        // ${c.column ? `${c.column}.` : ""}${member.name} (${where}): ${successor} took its ` +
                            `${c.kind === "enum" ? "value" : "bit"} — a rename?`,
                    );
                }
            }
            const mapOf = (c: EnumChange) => `{ ${c.vanished.map((member) => `${objectKey(member.name)}: ""`).join(", ")} }`;
            lines.push(
                gone.length === 1 && gone[0].column === ""
                    ? `        ${entry.name}: ${mapOf(gone[0])},`
                    : `        ${entry.name}: { ${gone.map((c) => `${objectKey(c.column)}: ${mapOf(c)}`).join(", ")} },`,
            );
        }
        lines.push("    },");
    }

    if (needed.size > 0) {
        lines.push(`    pending: [${[...needed].map((name) => `"${name}"`).join(", ")}],`);
    }

    if (filledInUp.length > 0) {
        imports.add("todo");
        lines.push("    up({ previous, builders }) {");

        for (const field of filledInUp) {
            const changed = change.changed.find((entry) => entry.name === field.name);
            lines.push(
                changed
                    ? `        // ${field.name}: ${changed.before} -> ${changed.after}`
                    : `        // ${field.name} — new field (${field.signature})`,
            );

            if (changed) {
                const type = readerType(changed.before);
                if (type) {
                    lines.push(
                        `        // const old = previous.get<${type}>("${field.name}");`,
                    );
                }
            }

            lines.push(`        todo("${field.name}");`);
        }

        lines.push("    },");
    }

    const renumbered = enums.filter((entry) => !remapped.includes(entry)).map((entry) => entry.name);
    const carried = previous
        .map((entry) => entry.name)
        .filter((name) => !definitions.some((field) => field.name === name));
    const todo =
        filledInUp.length > 0 && remapped.length > 0
            ? "Fill in up() and `remaps`"
            : remapped.length > 0
              ? "Fill in `remaps`"
              : "Fill in up()";

    const header =
        (needed.size > 0
            ? `// Generated by bursztyn. ${todo}, then delete the names from \`pending\`.\n` +
              `// Carried over untouched: ${carried.join(", ")}\n`
            : definitions.length > 0
              ? `// Generated by bursztyn. Nothing to fill in.\n` +
                `// Carried over untouched: ${carried.join(", ")}\n`
              : "// Generated by bursztyn. Nothing to fill in — every field is carried over.\n") +
        (renumbered.length > 0
            ? `// Enum values and flags renumbered by member name: ${renumbered.join(", ")}\n`
            : "");

    return (
        `import { ${[...imports].sort().join(", ")} } from "${importFrom}";\n\n` +
        header +
        `export default migration({\n${lines.join("\n")}\n});\n`
    );
};

const renderBarrel = (
    journal: Journal,
    snapshot: SchemaSnapshot,
    importFrom: string,
    schemaName?: string,
): string => {
    const steps = journal.entries.filter((entry) => entry.version > 0);
    const imports = steps
        .map((entry) => `import m${migrationNumber(entry.version)} from "./${entry.id}";`)
        .join("\n");

    const fields = snapshot.fields
        .map(([name, signature, sectionCount]) => `        ["${name}", "${signature}", ${sectionCount}],`)
        .join("\n");

    return (
        `// Generated by bursztyn — do not edit.\n` +
        `import { defineMigrations } from "${importFrom}";\n` +
        (imports ? `${imports}\n` : "") +
        `\nexport default defineMigrations({\n` +
        (schemaName ? `    name: "${schemaName}",\n` : "") +
        `    hash: "${snapshot.hash}",\n` +
        `    fields: [\n${fields}\n    ],\n` +
        `    entries: [${steps.map((entry) => `m${migrationNumber(entry.version)}`).join(", ")}],\n` +
        `});\n`
    );
};

export interface GenerateOptions {
    compiled: CompiledSchema<any>;
    journal: Journal;
    previous: SchemaSnapshot | null;
    out: string;
    importFrom: string;
    /** Migration name, appended to the version number in the filename. */
    name?: string;
    /**
     * Which schema this folder tracks. Written into the bundle so runtime
     * refusals can name it; left out when the project has only one.
     */
    schemaName?: string;
    renames?: Record<string, string>;
    timestamp: string;
}

export interface GeneratedFile {
    path: string;
    content: string;
}

export interface GenerateResult {
    status: "up-to-date" | "initial" | "generated";
    id?: string;
    version?: number;
    change?: SchemaChange;
    files: GeneratedFile[];
}

export const planGeneration = (options: GenerateOptions): GenerateResult => {
    const { compiled, journal, previous, out, importFrom, schemaName, timestamp } = options;
    const fields = compiled.layout.map(
        (entry) => [entry.name, entry.signature, entry.sectionCount] as [string, string, number],
    );

    if (!previous) {
        const snapshot: SchemaSnapshot = {
            version: 0,
            id: "0000_initial",
            hash: compiled.hash.toString(),
            fields,
        };
        const nextJournal: Journal = {
            ...journal,
            entries: [{ version: 0, id: snapshot.id, hash: snapshot.hash, createdAt: timestamp }],
        };

        return {
            status: "initial",
            id: snapshot.id,
            version: 0,
            files: [
                { path: snapshotPath(out, 0), content: `${JSON.stringify(snapshot, null, 2)}\n` },
                { path: journalPath(out), content: `${JSON.stringify(nextJournal, null, 2)}\n` },
                {
                    path: barrelPath(out),
                    content: renderBarrel(nextJournal, snapshot, importFrom, schemaName),
                },
            ],
        };
    }

    const previousManifest = snapshotManifest(previous);
    const diff = diffManifest(previousManifest, compiled.layout);
    const change = describeChange(diff, options.renames ?? {}, previousManifest);

    if (isEmptyChange(change)) return { status: "up-to-date", files: [] };

    const version = previous.version + 1;
    const id = `${migrationNumber(version)}_${options.name ?? suggestName(change)}`;

    const snapshot: SchemaSnapshot = { version, id, hash: compiled.hash.toString(), fields };
    const nextJournal: Journal = {
        ...journal,
        entries: [...journal.entries, { version, id, hash: snapshot.hash, createdAt: timestamp }],
    };

    return {
        status: "generated",
        id,
        version,
        change,
        files: [
            {
                path: migrationPath(out, version, id.slice(5)),
                content: renderMigrationFile(id, change, previousManifest, importFrom),
            },
            { path: snapshotPath(out, version), content: `${JSON.stringify(snapshot, null, 2)}\n` },
            { path: journalPath(out), content: `${JSON.stringify(nextJournal, null, 2)}\n` },
            {
                path: barrelPath(out),
                content: renderBarrel(nextJournal, snapshot, importFrom, schemaName),
            },
        ],
    };
};
