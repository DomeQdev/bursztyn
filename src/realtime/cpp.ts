// A realtime schema as a C++ header: a struct opened over a store's buffer,
// with one accessor per column reading the row in place. Values come back as
// stored — seconds, scaled integers, the sentinel itself — with the scale and
// the sentinel declared beside them, the way a snapshot's header does it.
import { identifier, Names, pascalCase, renderConstants } from "../cpp/names.ts";
import { GENERATED_BANNER, RUNTIME_HEADER_NAME } from "../cpp/runtime.ts";
import type { CppHeaderOptions } from "../cpp/snapshot.ts";
import type { NumColumn, PlacedColumn, RealtimeSchema, SectionLayout } from "./schema.ts";

const NUM_TYPES: Record<NumColumn["method"], string> = {
    Uint8: "uint8_t",
    Int8: "int8_t",
    Uint16: "uint16_t",
    Int16: "int16_t",
    Uint32: "uint32_t",
    Int32: "int32_t",
};

/** The header for `schema`, to sit next to bursztyn.hpp. */
export const renderRealtimeHeader = (schema: RealtimeSchema<any>, options: CppHeaderOptions): string => {
    const namespace = identifier("namespace", options.namespace);
    const names = new Names();
    for (const reserved of ["Store", "kLayoutHash"]) names.claim(reserved, "the header");
    const constants = renderConstants(schema.constants, names);

    const members = new Names();
    for (const reserved of ["open", "count", "version", "capacity"]) members.claim(reserved, "the store itself");

    const sections = schema.sections as SectionLayout[];
    const declarations: string[] = [];
    const accessors: string[] = [];

    const accessorsOf = (section: number, placed: PlacedColumn, index: string) => {
        const { name, offset, column } = placed;
        const { key, recordSize } = sections[section];
        const source = key === "" ? name : `${key}.${name}`;
        const method = identifier(source, name);
        const at = `base_[${section}] + size_t{${index}} * ${recordSize} + ${offset}`;
        const claim = (accessor: string) => members.claim(accessor, `the column ${source}`);
        const constant = (suffix: string, type: string, value: number) => {
            const constantName = names.claim(`k${pascalCase(method)}${suffix}`, `the column ${source}`);
            declarations.push(`inline constexpr ${type} ${constantName} = ${value};`);
            return constantName;
        };

        switch (column.kind) {
            case "num": {
                const type = NUM_TYPES[column.method];
                const notes: string[] = [];
                if (column.scale !== undefined) notes.push(`times ${constant("Scale", "double", column.scale)}`);
                if (column.sentinel !== undefined) notes.push(`${constant("None", type, column.sentinel)} for none`);
                accessors.push(
                    `    ${type} ${claim(method)}(uint32_t ${index}) const { return bursztyn::load<${type}>(${at}); }` +
                        (notes.length > 0 ? ` // ${notes.join(", ")}` : ""),
                );
                break;
            }
            case "epochSec": {
                const none = column.sentinel === undefined ? "" : `, ${constant("None", "uint32_t", column.sentinel)} for none`;
                accessors.push(
                    `    uint32_t ${claim(method)}(uint32_t ${index}) const { return bursztyn::load<uint32_t>(${at}); } // epoch seconds${none}`,
                );
                break;
            }
            case "coordPair":
                accessors.push(
                    `    std::array<int32_t, 2> ${claim(method)}(uint32_t ${index}) const { // times ${constant("Scale", "double", column.scale)}`,
                    `        const uint8_t* cell = ${at};`,
                    "        return {bursztyn::load<int32_t>(cell), bursztyn::load<int32_t>(cell + 4)};",
                    "    }",
                );
                break;
            case "str":
                accessors.push(
                    `    std::string_view ${claim(method)}(uint32_t ${index}) const {`,
                    `        const char* cell = reinterpret_cast<const char*>(${at});`,
                    `        const void* end = std::memchr(cell, 0, ${column.length});`,
                    `        return {cell, end ? static_cast<size_t>(static_cast<const char*>(end) - cell) : ${column.length}};`,
                    "    }",
                );
                break;
            case "bitset":
                accessors.push(
                    `    bool ${claim(method)}(uint32_t ${index}, uint32_t bit) const {`,
                    `        if (bit >= ${column.bits}) return false;`,
                    `        return (bursztyn::load<uint32_t>(${at} + size_t{bit >> 5} * 4) >> (bit & 31)) & 1;`,
                    "    }",
                );
                break;
            case "text": {
                const textSection = schema.sectionOf.text;
                accessors.push(
                    `    std::string_view ${claim(method)}(uint32_t ${index}) const {`,
                    `        const uint8_t* cell = ${at};`,
                    "        const uint32_t ptr = bursztyn::load<uint32_t>(cell);",
                    "        const uint32_t length = bursztyn::load<uint32_t>(cell + 4);",
                    `        if (uint64_t{ptr} + length > capacity_[${textSection}]) return {};`,
                    `        return {reinterpret_cast<const char*>(base_[${textSection}]) + ptr, length};`,
                    "    }",
                );
                break;
            }
            case "subList": {
                const sub = schema.sectionOf[name];
                accessors.push(
                    `    uint32_t ${claim(`${method}Ptr`)}(uint32_t ${index}) const { return bursztyn::load<uint32_t>(${at}); }`,
                    `    uint16_t ${claim(`${method}Count`)}(uint32_t ${index}) const { return bursztyn::load<uint16_t>(${at} + 4); }`,
                    `    // The rows of the list inside its section, whatever a row being rewritten says.`,
                    `    uint32_t ${claim(`${method}Length`)}(uint32_t ${index}) const {`,
                    `        const uint32_t ptr = ${method}Ptr(${index});`,
                    `        return ptr >= capacity_[${sub}] ? 0 : std::min<uint32_t>(${method}Count(${index}), capacity_[${sub}] - ptr);`,
                    "    }",
                );
                break;
            }
        }
    };

    sections.forEach((section, s) => {
        if (section.columns.length === 0) return;
        accessors.push(
            "",
            section.key === ""
                ? "    // A row of the store, 0 to count()."
                : `    // A row of ${section.key}, from ${section.key}Ptr(row) for ${section.key}Length(row).`,
        );
        for (const placed of section.columns) accessorsOf(s, placed, section.key === "" ? "row" : "at");
    });

    return [
        GENERATED_BANNER,
        "#pragma once",
        "",
        "#include <algorithm>",
        "#include <array>",
        "#include <cstddef>",
        "#include <cstdint>",
        "#include <cstring>",
        "#include <string_view>",
        "",
        `#include "${RUNTIME_HEADER_NAME}"`,
        "",
        `namespace ${namespace} {`,
        "",
        `inline constexpr uint64_t kLayoutHash = 0x${schema.hash.toString(16).padStart(16, "0")}ull;`,
        "",
        ...(constants.length > 0 ? [...constants, ""] : []),
        ...(declarations.length > 0 ? [...declarations, ""] : []),
        "struct Store {",
        "    // Reads the buffer as it is published now. `bytes` must stay alive while this is read; open the",
        "    // next buffer the writer hands over anew.",
        "    bursztyn::Status open(const uint8_t* bytes, size_t size) {",
        `        static constexpr size_t recordSizes[${sections.length}] = {${schema.recordSizes.join(", ")}};`,
        `        const bursztyn::Status status = header_.open(bytes, size, kLayoutHash, ${sections.length});`,
        "        if (status != bursztyn::Status::Ok) return status;",
        "",
        `        size_t offset = (bursztyn::kRealtimeCapacityWord + ${sections.length}) * 4;`,
        `        for (size_t s = 0; s < ${sections.length}; s++) {`,
        "            capacity_[s] = header_.capacity(s);",
        "            base_[s] = bytes + offset;",
        "            offset += size_t{capacity_[s]} * recordSizes[s];",
        "        }",
        "        if (offset > size) return bursztyn::Status::Truncated;",
        "",
        "        count_ = std::min(header_.count(), capacity_[0]);",
        "        return bursztyn::Status::Ok;",
        "    }",
        "",
        "    uint32_t count() const { return count_; }",
        "    uint32_t version() const { return header_.version(); }",
        "    uint32_t capacity(size_t section) const { return capacity_[section]; }",
        ...accessors,
        "",
        "private:",
        "    bursztyn::RealtimeHeader header_;",
        `    const uint8_t* base_[${sections.length}] = {};`,
        `    uint32_t capacity_[${sections.length}] = {};`,
        "    uint32_t count_ = 0;",
        "};",
        "",
        `} // namespace ${namespace}`,
        "",
    ].join("\n");
};
