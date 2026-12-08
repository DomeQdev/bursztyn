// A schema as a C++ header: one struct whose members are spans over a
// snapshot's sections, typed from each field's signature, and an `open` that
// refuses bytes laid out by any other schema. Everything is read off the
// signatures — the same strings a snapshot's manifest holds — so the header
// says exactly what the bytes are, and nothing about a field has to be
// repeated by hand on the C++ side.
import { splitScale } from "../columns.ts";
import { BursztynError } from "../errors.ts";
import { parseMembers } from "../fields/enum.ts";
import type { FieldLayout } from "../layout.ts";
import type { Schema } from "../schema.ts";
import { identifier, Names, pascalCase, renderConstants, renderEnum, typeOfArray, unsignedFor } from "./names.ts";
import { GENERATED_BANNER, RUNTIME_HEADER_NAME } from "./runtime.ts";

export interface CppHeaderOptions {
    /** The namespace everything is declared in. */
    namespace: string;
}

interface CppColumn {
    type: string;
    stride: number;
    /** What to say after the member: what the numbers are. */
    note: string;
}

const flagType = (members: [string, number][]): string => unsignedFor(2 ** members[members.length - 1][1]);

/**
 * A column tag — or a `num:` field's tail, which reads the same with a stride
 * of 1 — as its C++ element type. An enum or flags column declares its members
 * under `typeName` on the way; a scale becomes a constant named after it.
 */
const columnOf = (
    tag: string,
    owner: string,
    typeName: string,
    separator: "," | ":",
    declarations: string[][],
    names: Names,
): CppColumn | null => {
    if (tag === "strRef") return { type: "uint32_t", stride: 1, note: "string ids" };

    if (tag.startsWith("enum:")) {
        const members = parseMembers(tag.slice(5), separator);
        if (!members) return null;
        const name = names.claim(typeName, owner);
        declarations.push(renderEnum(name, unsignedFor(members[members.length - 1][1]), members));
        return { type: name, stride: 1, note: "" };
    }

    if (tag.startsWith("flags:")) {
        const members = parseMembers(tag.slice(6), separator);
        if (!members) return null;
        const name = names.claim(typeName, owner);
        const type = flagType(members);
        declarations.push([
            `namespace ${name} {`,
            ...members.map(([member, bit]) => `inline constexpr ${type} ${identifier(`${owner}.${member}`, member)} = ${type}{1} << ${bit};`),
            "}",
        ]);
        return { type, stride: 1, note: `a mask of ${name}` };
    }

    const split = splitScale(tag);
    if (!split) return null;
    const [body, scale] = split;
    const sep = body.lastIndexOf(":");
    const type = typeOfArray(sep === -1 ? body : body.slice(0, sep));
    const stride = sep === -1 ? 1 : Number(body.slice(sep + 1));
    if (type === undefined || !Number.isInteger(stride) || stride < 1) return null;

    let note = stride === 1 ? "" : `${stride} values a row`;
    if (scale !== undefined) {
        const constant = names.claim(`k${typeName}Scale`, `the scale of ${owner}`);
        declarations.push([`inline constexpr double ${constant} = ${scale};`]);
        note += `${note ? ", " : ""}multiplied by ${constant}`;
    }
    return { type, stride, note };
};

const member = (type: string, name: string, note: string): string => `    ${type} ${name};${note ? ` // ${note}` : ""}`;

const RESERVED_COLUMNS = new Set(["ptr", "count", "lookup", "find"]);

const columnsOf = (
    spec: string,
    field: string,
    typeName: string,
    declarations: string[][],
    names: Names,
): { name: string; column: CppColumn }[] | null => {
    const columns: { name: string; column: CppColumn }[] = [];
    if (spec.length === 0) return columns;

    for (const part of spec.split(",")) {
        const eq = part.indexOf("=");
        if (eq === -1) return null;
        const key = part.slice(0, eq);
        if (RESERVED_COLUMNS.has(key)) {
            throw new BursztynError(
                `${field}.${key}: the C++ struct of a field has a member called ${key} of its own. Rename the column.`,
            );
        }
        const column = columnOf(part.slice(eq + 1), `${field}.${key}`, `${typeName}${pascalCase(key)}`, ":", declarations, names);
        if (!column) return null;
        columns.push({ name: identifier(`${field}.${key}`, key), column });
    }

    return columns;
};

/** The header for `schema`, to sit next to bursztyn.hpp. */
export const renderSnapshotHeader = (schema: Schema<any>, options: CppHeaderOptions): string => {
    const namespace = identifier("namespace", options.namespace);
    const names = new Names();
    names.claim("Snapshot", "the snapshot itself");
    for (const reserved of ["kSchemaHash", "kSchemaVersion", "kSectionCount"]) names.claim(reserved, "the header");

    const constants = renderConstants(schema.constants, names);
    const declarations: string[][] = [];
    const members: string[] = [];
    const methods: string[] = [];
    const reads: string[] = [];
    const late: string[] = [];
    let stringTable = "";

    for (const entry of schema.layout as FieldLayout[]) {
        const field = identifier("field", entry.name);
        const typeName = pascalCase(field);
        const first = entry.startSectionId;
        const sep = entry.signature.indexOf(":");
        const kind = sep === -1 ? entry.signature : entry.signature.slice(0, sep);
        const rest = sep === -1 ? "" : entry.signature.slice(sep + 1);
        const read = (offset: number, target: string) => reads.push(`        read(${first + offset}, ${target});`);
        const lookup = (target: string) => {
            read(0, `${target}.keysLow`);
            read(1, `${target}.keysHigh`);
            read(2, `${target}.values`);
        };
        let done = true;

        switch (kind) {
            case "stringTable":
                stringTable = field;
                members.push(member("bursztyn::Strings", field, ""));
                read(0, `${field}.offsets`);
                read(1, `${field}.data`);
                break;
            case "stringRefArray":
                members.push(member("bursztyn::Column<uint32_t>", field, "string ids"));
                read(0, field);
                break;
            case "singleStringRef":
                members.push(member("std::string_view", field, ""));
                late.push(
                    `        bursztyn::Column<uint32_t> ${field}Id;`,
                    `        read(${first}, ${field}Id);`,
                    `        if (status == bursztyn::Status::Ok && !${field}Id.empty()) ${field} = STRINGS.get(${field}Id[0]);`,
                );
                break;
            case "rawBytes":
                members.push(member("bursztyn::Column<uint8_t>", field, ""));
                read(0, field);
                break;
            case "sortedU32Index":
                members.push(member("bursztyn::SortedU32Index", field, ""));
                read(0, `${field}.keys`);
                read(1, `${field}.values`);
                break;
            case "num":
            case "enum":
            case "flags": {
                const column = columnOf(kind === "num" ? rest : entry.signature, entry.name, typeName, ",", declarations, names);
                if (!column) {
                    done = false;
                    break;
                }
                members.push(member(`bursztyn::Column<${column.type}>`, field, column.note));
                read(0, field);
                break;
            }
            case "hashLookup": {
                members.push(member("bursztyn::HashLookup", field, ""));
                lookup(field);
                const verify =
                    rest.length === 0
                        ? ""
                        : `, [&](uint32_t row) { return row < ${identifier("verifyVia", rest)}.size() && STRINGS.get(${identifier("verifyVia", rest)}[row]) == key; }`;
                methods.push(
                    `    std::optional<uint32_t> find${typeName}(std::string_view key) const {`,
                    `        return ${field}.find(bursztyn::hashUtf8(key)${verify});`,
                    "    }",
                    "",
                );
                break;
            }
            case "bucketArray":
            case "keyedIndex": {
                const column = columnOf(rest, entry.name, typeName, ":", declarations, names);
                if (!column) {
                    done = false;
                    break;
                }
                const args = column.stride === 1 ? column.type : `${column.type}, ${column.stride}`;
                if (kind === "bucketArray") {
                    members.push(member(`bursztyn::Buckets<${args}>`, field, column.note));
                    read(0, `${field}.ptr`);
                    read(1, `${field}.data`);
                } else {
                    members.push(member(`bursztyn::KeyedIndex<${args}>`, field, column.note));
                    lookup(`${field}.lookup`);
                    read(3, `${field}.buckets.ptr`);
                    read(4, `${field}.buckets.data`);
                }
                break;
            }
            case "multiBucketArray":
            case "pairIndex3": {
                const columns = columnsOf(rest, entry.name, typeName, declarations, names);
                if (!columns) {
                    done = false;
                    break;
                }
                const struct = names.claim(typeName, entry.name);
                const indexed = kind === "pairIndex3";
                declarations.push([
                    `struct ${struct} {`,
                    indexed ? member("bursztyn::HashLookup", "lookup", "") : member("bursztyn::Column<uint32_t>", "ptr", ""),
                    ...columns.map(({ name, column }) => member(`bursztyn::Column<${column.type}>`, name, column.note)),
                    "",
                    ...(indexed
                        ? [
                              "    // The row (a, b) was added as: every column is read at it.",
                              "    std::optional<uint32_t> find(uint32_t a, uint32_t b) const { return lookup.find(bursztyn::hashPair(a, b)); }",
                          ]
                        : [
                              "    // Bucket i is the rows [ptr[i], ptr[i + 1]) of every column.",
                              "    uint32_t count() const { return ptr.empty() ? 0 : static_cast<uint32_t>(ptr.size() - 1); }",
                          ]),
                    "};",
                ]);
                members.push(member(struct, field, ""));
                if (indexed) lookup(`${field}.lookup`);
                else read(0, `${field}.ptr`);
                columns.forEach(({ name }, i) => read((indexed ? 3 : 1) + i, `${field}.${name}`));
                break;
            }
            default:
                done = false;
        }

        if (done) continue;

        // A field this generator has no reader for — coded and chunked columns,
        // the trigram index, a type added since — is still there to be read.
        members.push(
            member(`std::array<bursztyn::Column<uint8_t>, ${entry.sectionCount}>`, field, `${entry.signature}: its raw sections`),
        );
        for (let i = 0; i < entry.sectionCount; i++) read(i, `${field}[${i}]`);
    }

    const resolve = (line: string) => line.replaceAll("STRINGS", stringTable);

    return [
        GENERATED_BANNER,
        "#pragma once",
        "",
        "#include <array>",
        "#include <cstddef>",
        "#include <cstdint>",
        "#include <optional>",
        "#include <string_view>",
        "",
        `#include "${RUNTIME_HEADER_NAME}"`,
        "",
        `namespace ${namespace} {`,
        "",
        `inline constexpr uint64_t kSchemaHash = 0x${schema.hash.toString(16).padStart(16, "0")}ull;`,
        `inline constexpr uint32_t kSchemaVersion = ${schema.version};`,
        `inline constexpr uint32_t kSectionCount = ${schema.compiled.totalSections};`,
        "",
        ...(constants.length > 0 ? [...constants, ""] : []),
        // one-line constants sit together, anything longer stands apart
        ...declarations.flatMap((block, i) => {
            const next = declarations[i + 1];
            return block.length === 1 && next?.length === 1 ? block : [...block, ""];
        }),
        "struct Snapshot {",
        ...members,
        "",
        ...methods.map(resolve),
        "    // Points every member into `bytes`, which must stay alive and unchanged while this is read.",
        "    bursztyn::Status open(const uint8_t* bytes, size_t size) {",
        "        bursztyn::Sections sections;",
        "        bursztyn::Status status = sections.open(bytes, size, kSchemaHash, kSchemaVersion, kSectionCount);",
        "        const auto read = [&](uint32_t id, auto& column) {",
        "            if (status == bursztyn::Status::Ok) status = sections.read(id, column);",
        "        };",
        ...reads,
        ...late.map(resolve),
        "        return status;",
        "    }",
        "};",
        "",
        `} // namespace ${namespace}`,
        "",
    ].join("\n");
};
