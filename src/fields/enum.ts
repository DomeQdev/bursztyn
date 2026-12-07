// A column of enum values, stored as the enum's own numbers so a read is a
// plain typed-array index and a comparison against `Mode.Tram` costs nothing.
// The member names live in the signature, which is what lets a migration move
// a value whose number changed: it matches old and new members by name.
//
// The same holds inside the bucket and index families: `enumColumn(Mode)` is a
// numeric column spec carrying the members, and the field holding it reports
// the section through `namedSections()` so a migration renumbers only that.
import { BursztynError } from "../errors.ts";
import { NumberBuffer } from "../growable.ts";
import type { NumColumnSpec, ValueCheck } from "../columns.ts";
import type { BuilderContext, Field, FieldSection, NamedSection, ReaderContext } from "../types.ts";

/** A numeric TS `enum`, or a `{ Name: 0, … } as const` object. */
export type EnumSource = Readonly<Record<string, string | number>>;

/** The member values of an enum source: `Mode`, not `number`. */
export type EnumValue<E extends EnumSource> = Extract<E[keyof E], number>;

/** The member names of an enum source. A numeric `enum`'s reverse mappings are not in `keyof`. */
export type EnumName<E extends EnumSource> = Extract<
    { [K in keyof E]: E[K] extends number ? K : never }[keyof E],
    string
>;

export type NamedCtor = NamedSection["ctor"];

/**
 * The column as read: the snapshot's own bytes, with indexing typed as the enum.
 * It is read-only because the view points into the snapshot.
 */
export type EnumCodes<V extends number = number> = Omit<Uint8Array, number> & {
    readonly [index: number]: V;
};

export type EnumMembers = NamedSection["members"];

// Inside a signature the members are `Name=number`, joined by "," for a field
// and by ":" for a column (where "," already separates columns). Member names
// may contain none of the three.
const RESERVED = /[,=:]/;

export const formatMembers = (members: EnumMembers, separator: "," | ":"): string =>
    members.map(([name, value]) => `${name}=${value}`).join(separator);

export const parseMembers = (body: string, separator: "," | ":"): [string, number][] | null => {
    if (body.length === 0) return null;

    const members: [string, number][] = [];
    for (const part of body.split(separator)) {
        const eq = part.indexOf("=");
        if (eq <= 0) return null;
        const value = Number(part.slice(eq + 1));
        if (!Number.isInteger(value)) return null;
        members.push([part.slice(0, eq), value]);
    }
    return members;
};

export const checkMemberName = (what: string, name: string) => {
    if (name.length === 0 || RESERVED.test(name)) {
        throw new BursztynError(
            `${what}: member name "${name}" cannot be empty or contain ",", "=" or ":". Rename it.`,
        );
    }
};

const isReverseMapping = (source: EnumSource, key: string, value: string): boolean =>
    source[value] === Number(key) && String(Number(key)) === key;

/** The `[name, number]` pairs of an enum source, without a numeric `enum`'s reverse mappings. */
export const numericMembers = (what: string, source: EnumSource): [string, number][] => {
    const members: [string, number][] = [];

    for (const [name, value] of Object.entries(source)) {
        if (typeof value === "string") {
            if (isReverseMapping(source, name, value)) continue;
            throw new BursztynError(
                `${what}: member "${name}" has the string value "${value}". Only numeric enums are ` +
                    `supported — the column stores numbers. Give it a number, or keep strings in a stringRefArray().`,
            );
        }
        members.push([name, value]);
    }

    return members;
};

const checkEnumMembers = (what: string, members: [string, number][]): [string, number][] => {
    if (members.length === 0) {
        throw new BursztynError(`${what} needs at least one member.`);
    }

    const byValue = new Map<number, string>();
    for (const [name, value] of members) {
        checkMemberName(what, name);
        if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
            throw new BursztynError(
                `${what}: member ${name} = ${value} is not an integer in [0, 4294967295]. ` +
                    `Give it a non-negative integer value.`,
            );
        }
        const clash = byValue.get(value);
        if (clash !== undefined) {
            throw new BursztynError(
                `${what}: ${clash} and ${name} both have the value ${value}. Give each member its own value — ` +
                    `migrations match members by name, so one value has to mean one name.`,
            );
        }
        byValue.set(value, name);
    }

    // Declaration order does not reach the bytes; sorting keeps it out of the
    // signature too, so reordering explicitly valued members is not a change.
    return members.sort((a, b) => a[1] - b[1]);
};

export const ctorFor = (max: number): NamedCtor =>
    max <= 0xff ? Uint8Array : max <= 0xffff ? Uint16Array : Uint32Array;

// The check every value goes through: a byte table while the values stay
// small — a fraction, a negative or an out-of-range value reads `undefined`
// from it — and a set past that.
const enumCheck = (members: EnumMembers): ValueCheck => {
    const refuse = (label: string, value: number, index: number): never => {
        throw new RangeError(`${label}: value ${value} at index ${index} is not a member of the enum`);
    };
    const max = members[members.length - 1][1];
    if (max < 0x1_0000) {
        const table = new Uint8Array(max + 1);
        for (const [, value] of members) table[value] = 1;
        return { accepts: (value) => table[value] === 1, refuse };
    }
    const set = new Set(members.map(([, value]) => value));
    return { accepts: (value) => set.has(value), refuse };
};

export class EnumArrayBuilder<V extends number = number> {
    private readonly buffer: NumberBuffer;
    private readonly accepts: (value: number) => boolean;

    constructor(
        ctor: NamedCtor,
        private readonly label: string,
        private readonly check: ValueCheck,
    ) {
        this.buffer = new NumberBuffer(ctor, label);
        this.accepts = check.accepts;
    }

    /** A live view of what has been pushed. */
    get values(): EnumCodes<V> {
        return this.buffer.view as unknown as EnumCodes<V>;
    }

    get length() {
        return this.buffer.length;
    }

    push(value: V) {
        if (!this.accepts(value)) this.check.refuse(this.label, value, this.buffer.length);
        this.buffer.pushUnchecked(value);
    }

    pushMany(values: ArrayLike<V>) {
        const { accepts } = this;
        for (let i = 0; i < values.length; i++) {
            if (!accepts(values[i])) this.check.refuse(this.label, values[i], this.buffer.length + i);
        }
        this.buffer.pushManyUnchecked(values);
    }

    setFrom(values: ArrayLike<V>) {
        this.buffer.clear();
        this.pushMany(values);
    }

    finalize() {
        return this.buffer.view;
    }
}

const ENUM_PREFIX = "enum:";

export class EnumArrayField<V extends number = number, N extends string = string>
    implements Field<EnumArrayBuilder<V>, EnumCodes<V>>
{
    readonly sectionCount = 1;
    /** `[name, value]`, sorted by value. */
    readonly members: EnumMembers;
    readonly ctor: NamedCtor;
    private readonly check: ValueCheck;
    private readonly names: Map<number, N>;

    constructor(members: [string, number][]) {
        this.members = checkEnumMembers("enumArray", members);
        this.ctor = ctorFor(this.members[this.members.length - 1][1]);
        this.check = enumCheck(this.members);
        this.names = new Map(this.members.map(([name, value]) => [value, name as N]));
    }

    signature() {
        return `${ENUM_PREFIX}${formatMembers(this.members, ",")}`;
    }

    /** The member name behind a value — for logs and display, not for hot loops. */
    nameOf(value: V): N {
        const name = this.names.get(value);
        if (name === undefined) throw new RangeError(`${value} is not a member of the enum`);
        return name;
    }

    createBuilder(ctx: BuilderContext) {
        return new EnumArrayBuilder<V>(this.ctor, ctx.name ?? "enumArray", this.check);
    }

    finalize(builder: EnumArrayBuilder<V>): FieldSection[] {
        return [{ data: builder.finalize() }];
    }

    createReader(ctx: ReaderContext): EnumCodes<V> {
        return ctx.view(0, this.ctor as any) as unknown as EnumCodes<V>;
    }

    namedSections(): NamedSection[] {
        return [{ section: 0, column: "", kind: "enum", members: this.members, ctor: this.ctor }];
    }
}

/**
 * A column of enum values. Pass the enum itself — a numeric `enum` or a
 * `{ Name: 0, … } as const` object. The bytes hold the enum's own numbers, and
 * a migration renumbers them by member name when the enum changes.
 */
export const enumArray = <const E extends EnumSource>(source: E): EnumArrayField<EnumValue<E>, EnumName<E>> =>
    new EnumArrayField(numericMembers("enumArray", source));

export const enumFromSignature = (signature: string): EnumArrayField | null => {
    if (!signature.startsWith(ENUM_PREFIX)) return null;
    const members = parseMembers(signature.slice(ENUM_PREFIX.length), ",");
    return members ? new EnumArrayField(members) : null;
};

/**
 * `enumColumn(Mode)` — a column spec for the bucket and index families. It is a
 * numeric column of stride 1 to everything that stores it; what it adds is the
 * member check on write, the enum type on read, and its members in the tag.
 */
export interface EnumColumnSpec<V extends number = number, N extends string = string>
    extends NumColumnSpec<1, NamedCtor> {
    readonly named: "enum";
    readonly members: readonly (readonly [N, V])[];
    nameOf(value: V): N;
    readonly check: ValueCheck;
}

const enumColumnFromMembers = (members: [string, number][]): EnumColumnSpec<any, any> => {
    const sorted = checkEnumMembers("enumColumn", members);
    const ctor = ctorFor(sorted[sorted.length - 1][1]);
    const check = enumCheck(sorted);
    const names = new Map(sorted.map(([name, value]) => [value, name]));

    return {
        kind: "num",
        named: "enum",
        ctor,
        stride: 1,
        tag: `${ENUM_PREFIX}${formatMembers(sorted, ":")}`,
        members: sorted,
        nameOf(value) {
            const name = names.get(value);
            if (name === undefined) throw new RangeError(`${value} is not a member of the enum`);
            return name;
        },
        check,
    };
};

export const enumColumn = <const E extends EnumSource>(source: E): EnumColumnSpec<EnumValue<E>, EnumName<E>> =>
    enumColumnFromMembers(numericMembers("enumColumn", source));

/** `enum:Bus=0:Tram=1`, a column tag, back into a spec; null when it is not one. */
export const enumColumnFromTag = (tag: string): EnumColumnSpec | null => {
    if (!tag.startsWith(ENUM_PREFIX)) return null;
    const members = parseMembers(tag.slice(ENUM_PREFIX.length), ":");
    return members ? enumColumnFromMembers(members) : null;
};
