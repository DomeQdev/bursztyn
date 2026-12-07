// A column of enum values, stored as the enum's own numbers so a read is a
// plain typed-array index and a comparison against `Mode.Tram` costs nothing.
// The member names live in the signature, which is what lets a migration move
// a value whose number changed: it matches old and new members by name.
import { BursztynError } from "../errors.ts";
import { NumberBuffer } from "../growable.ts";
import type { BuilderContext, Field, FieldSection, ReaderContext } from "../types.ts";

/** A numeric TS `enum`, or a `{ Name: 0, … } as const` object. */
export type EnumSource = Readonly<Record<string, string | number>>;

/** The member values of an enum source: `Mode`, not `number`. */
export type EnumValue<E extends EnumSource> = Extract<E[keyof E], number>;

/** The member names of an enum source. A numeric `enum`'s reverse mappings are not in `keyof`. */
export type EnumName<E extends EnumSource> = Extract<
    { [K in keyof E]: E[K] extends number ? K : never }[keyof E],
    string
>;

type EnumArrayCtor = Uint8ArrayConstructor | Uint16ArrayConstructor | Uint32ArrayConstructor;

/**
 * The column as read: the snapshot's own bytes, with indexing typed as the enum.
 * It is read-only because the view points into the snapshot.
 */
export type EnumCodes<V extends number = number> = Omit<Uint8Array, number> & {
    readonly [index: number]: V;
};

export type EnumMembers = readonly (readonly [name: string, value: number])[];

const SIGNATURE_PREFIX = "enum:";

// The signature is `enum:Name=value,…`, so these three would make it ambiguous.
const RESERVED = /[,=:]/;

const isReverseMapping = (source: EnumSource, key: string, value: string): boolean =>
    source[value] === Number(key) && String(Number(key)) === key;

const membersOf = (source: EnumSource): [string, number][] => {
    const members: [string, number][] = [];

    for (const [name, value] of Object.entries(source)) {
        if (typeof value === "string") {
            // A numeric `enum` maps each value back to its name as well.
            if (isReverseMapping(source, name, value)) continue;
            throw new BursztynError(
                `enumArray: member "${name}" has the string value "${value}". Only numeric enums are ` +
                    `supported — the column stores numbers. Give it a number, or keep strings in a stringRefArray().`,
            );
        }
        members.push([name, value]);
    }

    return members;
};

const checkMembers = (members: [string, number][]): [string, number][] => {
    if (members.length === 0) {
        throw new BursztynError("enumArray needs at least one member.");
    }

    const byValue = new Map<number, string>();
    for (const [name, value] of members) {
        if (name.length === 0 || RESERVED.test(name)) {
            throw new BursztynError(
                `enumArray: member name "${name}" cannot be empty or contain ",", "=" or ":". Rename it.`,
            );
        }
        if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
            throw new BursztynError(
                `enumArray: member ${name} = ${value} is not an integer in [0, 4294967295]. ` +
                    `Give it a non-negative integer value.`,
            );
        }
        const clash = byValue.get(value);
        if (clash !== undefined) {
            throw new BursztynError(
                `enumArray: ${clash} and ${name} both have the value ${value}. Give each member its own value — ` +
                    `migrations match members by name, so one value has to mean one name.`,
            );
        }
        byValue.set(value, name);
    }

    // Declaration order does not reach the bytes; sorting keeps it out of the
    // signature too, so reordering explicitly valued members is not a change.
    return members.sort((a, b) => a[1] - b[1]);
};

const ctorFor = (max: number): EnumArrayCtor =>
    max <= 0xff ? Uint8Array : max <= 0xffff ? Uint16Array : Uint32Array;

// Value -> is it a member. A byte table while the values stay small, a set past that.
const memberTest = (members: EnumMembers): ((value: number) => boolean) => {
    const max = members[members.length - 1][1];
    if (max < 0x1_0000) {
        const table = new Uint8Array(max + 1);
        for (const [, value] of members) table[value] = 1;
        return (value) => table[value] === 1;
    }
    const set = new Set(members.map(([, value]) => value));
    return (value) => set.has(value);
};

export class EnumArrayBuilder<V extends number = number> {
    private readonly buffer: NumberBuffer;

    constructor(
        ctor: EnumArrayCtor,
        private readonly label: string,
        private readonly isMember: (value: number) => boolean,
    ) {
        this.buffer = new NumberBuffer(ctor, label);
    }

    /** A live view of what has been pushed. */
    get values(): EnumCodes<V> {
        return this.buffer.view as unknown as EnumCodes<V>;
    }

    get length() {
        return this.buffer.length;
    }

    push(value: V) {
        if (!this.isMember(value)) this.reject(value, this.buffer.length);
        this.buffer.push(value);
    }

    pushMany(values: ArrayLike<V>) {
        for (let i = 0; i < values.length; i++) {
            if (!this.isMember(values[i])) this.reject(values[i], this.buffer.length + i);
        }
        this.buffer.pushMany(values);
    }

    setFrom(values: ArrayLike<V>) {
        this.buffer.clear();
        this.pushMany(values);
    }

    /** @internal Values a migration already mapped onto members; skips the member check. */
    adopt(values: ArrayLike<number>) {
        this.buffer.clear();
        this.buffer.pushMany(values);
    }

    finalize() {
        return this.buffer.view;
    }

    private reject(value: number, index: number): never {
        throw new RangeError(`${this.label}: value ${value} at index ${index} is not a member of the enum`);
    }
}

export class EnumArrayField<V extends number = number, N extends string = string>
    implements Field<EnumArrayBuilder<V>, EnumCodes<V>>
{
    readonly sectionCount = 1;
    /** `[name, value]`, sorted by value. */
    readonly members: EnumMembers;
    readonly ctor: EnumArrayCtor;
    private readonly isMember: (value: number) => boolean;
    private readonly names: Map<number, N>;

    constructor(members: [string, number][]) {
        this.members = checkMembers(members);
        this.ctor = ctorFor(this.members[this.members.length - 1][1]);
        this.isMember = memberTest(this.members);
        this.names = new Map(this.members.map(([name, value]) => [value, name as N]));
    }

    signature() {
        return `${SIGNATURE_PREFIX}${this.members.map(([name, value]) => `${name}=${value}`).join(",")}`;
    }

    /** The member name behind a value — for logs and display, not for hot loops. */
    nameOf(value: V): N {
        const name = this.names.get(value);
        if (name === undefined) throw new RangeError(`${value} is not a member of the enum`);
        return name;
    }

    createBuilder(ctx: BuilderContext) {
        return new EnumArrayBuilder<V>(this.ctor, ctx.name ?? "enumArray", this.isMember);
    }

    finalize(builder: EnumArrayBuilder<V>): FieldSection[] {
        return [{ data: builder.finalize() }];
    }

    createReader(ctx: ReaderContext): EnumCodes<V> {
        return ctx.view(0, this.ctor as any) as unknown as EnumCodes<V>;
    }
}

/**
 * A column of enum values. Pass the enum itself — a numeric `enum` or a
 * `{ Name: 0, … } as const` object. The bytes hold the enum's own numbers, and
 * a migration renumbers them by member name when the enum changes.
 */
export const enumArray = <const E extends EnumSource>(source: E): EnumArrayField<EnumValue<E>, EnumName<E>> =>
    new EnumArrayField(membersOf(source));

export const isEnumSignature = (signature: string): boolean => signature.startsWith(SIGNATURE_PREFIX);

/** Reads `enum:Bus=0,Tram=1` back into members; null when it is not well formed. */
export const parseEnumSignature = (signature: string): [string, number][] | null => {
    if (!isEnumSignature(signature)) return null;
    const body = signature.slice(SIGNATURE_PREFIX.length);
    if (body.length === 0) return null;

    const members: [string, number][] = [];
    for (const part of body.split(",")) {
        const eq = part.indexOf("=");
        if (eq <= 0) return null;
        const value = Number(part.slice(eq + 1));
        if (!Number.isInteger(value)) return null;
        members.push([part.slice(0, eq), value]);
    }
    return members;
};

export const enumFromSignature = (signature: string): EnumArrayField | null => {
    const members = parseEnumSignature(signature);
    return members ? new EnumArrayField(members) : null;
};
