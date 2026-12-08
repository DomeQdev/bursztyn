// Naming and the small pieces both header generators share: a schema's names
// become C++ identifiers as they are, so a name C++ cannot spell is refused
// with the field it came from rather than mangled into something else.
import { BursztynError } from "../errors.ts";
import { numericMembers } from "../fields/enum.ts";
import type { Constants } from "../types.ts";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const KEYWORDS = new Set(
    (
        "alignas alignof and and_eq asm auto bitand bitor bool break case catch char char8_t char16_t char32_t " +
        "class compl concept const consteval constexpr constinit const_cast continue co_await co_return co_yield " +
        "decltype default delete do double dynamic_cast else enum explicit export extern false float for friend " +
        "goto if inline int long mutable namespace new noexcept not not_eq nullptr operator or or_eq private " +
        "protected public register reinterpret_cast requires return short signed sizeof static static_assert " +
        "static_cast struct switch template this thread_local throw true try typedef typeid typename union " +
        "unsigned using virtual void volatile wchar_t while xor xor_eq"
    ).split(" "),
);

/** `name` as a C++ identifier: itself, or with a trailing underscore where it is a keyword. */
export const identifier = (what: string, name: string): string => {
    if (!IDENTIFIER.test(name)) {
        throw new BursztynError(
            `${what}: "${name}" cannot be a C++ identifier. Rename it to letters, digits and underscores, ` +
                `not starting with a digit, or leave it out of the generated header.`,
        );
    }
    return KEYWORDS.has(name) ? `${name}_` : name;
};

export const pascalCase = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

/** The names a namespace has handed out, so two that would collide are refused instead of redefined. */
export class Names {
    private readonly taken = new Map<string, string>();

    claim(name: string, source: string): string {
        const clash = this.taken.get(name);
        if (clash !== undefined) {
            throw new BursztynError(
                `The C++ header would define ${name} twice, for ${clash} and for ${source}. Rename one of them.`,
            );
        }
        this.taken.set(name, source);
        return name;
    }
}

const TYPED_ARRAYS: Record<string, string> = {
    Int8Array: "int8_t",
    Uint8Array: "uint8_t",
    Uint8ClampedArray: "uint8_t",
    Int16Array: "int16_t",
    Uint16Array: "uint16_t",
    Int32Array: "int32_t",
    Uint32Array: "uint32_t",
    Float32Array: "float",
    Float64Array: "double",
};

export const typeOfArray = (ctorName: string): string | undefined => TYPED_ARRAYS[ctorName];

/** The unsigned type an enum or flags column of this largest value is stored in. */
export const unsignedFor = (max: number): string => (max <= 0xff ? "uint8_t" : max <= 0xffff ? "uint16_t" : "uint32_t");

export const renderEnum = (name: string, type: string, members: readonly (readonly [string, number])[]): string[] => [
    `enum class ${name} : ${type} {`,
    ...members.map(([member, value]) => `    ${identifier(`${name}.${member}`, member)} = ${value},`),
    "};",
];

/**
 * The values a schema hands over as `constants`, as declarations. An integer
 * is an `int32_t`, or an `int64_t` past its range, so it compares with a column
 * of any width without wrapping; an object of numbers is an `enum class`.
 */
export const renderConstants = (constants: Constants, names: Names): string[] => {
    const lines: string[] = [];

    for (const [key, value] of Object.entries(constants)) {
        const name = names.claim(identifier("constants", key), `the constant ${key}`);

        if (typeof value === "boolean") {
            lines.push(`inline constexpr bool ${name} = ${value};`);
        } else if (typeof value === "string") {
            lines.push(`inline constexpr std::string_view ${name} = ${JSON.stringify(value)};`);
        } else if (typeof value === "number") {
            if (!Number.isFinite(value)) {
                throw new BursztynError(`constants.${key} is ${value}, which a C++ constant cannot hold. Leave it out.`);
            }
            if (!Number.isInteger(value)) lines.push(`inline constexpr double ${name} = ${value};`);
            else if (value >= -0x8000_0000 && value <= 0x7fff_ffff) lines.push(`inline constexpr int32_t ${name} = ${value};`);
            else if (Number.isSafeInteger(value)) lines.push(`inline constexpr int64_t ${name} = ${value}LL;`);
            else lines.push(`inline constexpr double ${name} = ${value};`);
        } else {
            const members = numericMembers(`constants.${key}`, value);
            const low = Math.min(...members.map(([, member]) => member));
            const high = Math.max(...members.map(([, member]) => member));
            const whole = members.length > 0 && members.every(([, member]) => Number.isInteger(member));
            if (!whole || low < -0x8000_0000 || high > (low < 0 ? 0x7fff_ffff : 0xffff_ffff)) {
                throw new BursztynError(
                    `constants.${key} is not an enum of 32-bit integers. Pass a numeric enum, or its members as numbers of their own.`,
                );
            }
            lines.push(...renderEnum(name, low < 0 ? "int32_t" : unsignedFor(high), members));
        }
    }

    return lines;
};
