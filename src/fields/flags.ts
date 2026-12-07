// A column of bitmasks over named flags: one value per row, any number of
// flags set in it. Stored as the masks themselves, so `(mask & Feature.Bikes)`
// is all a read costs. The signature names each flag's bit, which is what lets
// a migration move a flag to another bit in every row by name.
import { BursztynError } from "../errors.ts";
import type { NumColumnSpec, ValueCheck } from "../columns.ts";
import { NumberBuffer } from "../growable.ts";
import type { BuilderContext, Field, FieldSection, NamedSection, ReaderContext } from "../types.ts";
import {
    checkMemberName,
    ctorFor,
    formatMembers,
    numericMembers,
    parseMembers,
    type EnumCodes,
    type EnumMembers,
    type EnumName,
    type EnumSource,
    type NamedCtor,
} from "./enum.ts";

/** The masks as read: the snapshot's own bytes. Test a flag with `&`. */
export type FlagCodes = EnumCodes<number>;

// The members as `[name, bit]` from an enum's values. `None = 0` and
// combinations such as `All = A | B` are aliases: they set no bit of their own,
// so they stay out of the signature — but a combination may only use bits the
// single flags name.
const bitsOf = (what: string, source: EnumSource): [string, number][] => {
    const single: [string, number][] = [];
    const combined: [string, number][] = [];

    for (const [name, raw] of numericMembers(what, source)) {
        if (!Number.isInteger(raw) || raw < -0x8000_0000 || raw > 0xffff_ffff) {
            throw new BursztynError(
                `${what}: member ${name} = ${raw} is not a 32-bit mask. Give each flag one bit, such as 1 << 3.`,
            );
        }
        const value = raw >>> 0;
        if (value === 0) continue;
        if ((value & (value - 1)) === 0) single.push([name, 31 - Math.clz32(value)]);
        else combined.push([name, value]);
    }

    const known = single.reduce((mask, [, bit]) => (mask | (1 << bit)) >>> 0, 0);
    for (const [name, value] of combined) {
        const stray = (value & ~known) >>> 0;
        if (stray !== 0) {
            throw new BursztynError(
                `${what}: ${name} combines bits no single flag has (0b${stray.toString(2)}). ` +
                    `Give each of those bits a flag of its own, or leave them out of ${name}.`,
            );
        }
    }

    return single;
};

const checkBits = (what: string, members: [string, number][]): [string, number][] => {
    if (members.length === 0) {
        throw new BursztynError(`${what} needs at least one flag — a member whose value is a single bit, such as 1 << 0.`);
    }

    const byBit = new Map<number, string>();
    for (const [name, bit] of members) {
        checkMemberName(what, name);
        if (!Number.isInteger(bit) || bit < 0 || bit > 31) {
            throw new BursztynError(`${what}: flag ${name} is on bit ${bit}, outside 0–31.`);
        }
        const clash = byBit.get(bit);
        if (clash !== undefined) {
            throw new BursztynError(
                `${what}: ${clash} and ${name} are both bit ${bit}. Give each flag its own bit — migrations ` +
                    `match flags by name, so one bit has to mean one name.`,
            );
        }
        byBit.set(bit, name);
    }

    return members.sort((a, b) => a[1] - b[1]);
};

interface FlagSet {
    members: EnumMembers;
    ctor: NamedCtor;
    known: number;
    check: ValueCheck;
    namesOf(mask: number): string[];
}

const flagSet = (members: [string, number][]): FlagSet => {
    const sorted = members;
    const ctor = ctorFor(2 ** sorted[sorted.length - 1][1]);
    const known = sorted.reduce((mask, [, bit]) => (mask | (1 << bit)) >>> 0, 0);
    const knownInt = known | 0;

    // An integer in int32 or uint32 range equals one of its two 32-bit readings;
    // a fraction or anything wider equals neither. Stored unsigned, so the
    // negative `1 << 31` lands as bit 31.
    const check: ValueCheck = {
        accepts: (value) => (value & ~knownInt) === 0 && (value === (value | 0) || value === value >>> 0),
        refuse(label, value, index) {
            const whole = value === (value | 0) || value === value >>> 0;
            throw new RangeError(
                `${label}: value ${value} at index ${index} ` +
                    (whole ? `sets bits no flag names (0b${((value & ~knownInt) >>> 0).toString(2)})` : "is not a 32-bit mask"),
            );
        },
    };

    return {
        members: sorted,
        ctor,
        known,
        check,
        namesOf: (mask) => sorted.filter(([, bit]) => ((mask >>> bit) & 1) === 1).map(([name]) => name),
    };
};

export class FlagsArrayBuilder {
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
    get values(): FlagCodes {
        return this.buffer.view as unknown as FlagCodes;
    }

    get length() {
        return this.buffer.length;
    }

    /** One row's mask — `Feature.Wheelchair | Feature.Bikes`, or 0 for none. */
    push(mask: number) {
        if (!this.accepts(mask)) this.check.refuse(this.label, mask, this.buffer.length);
        this.buffer.pushUnchecked(mask >>> 0);
    }

    pushMany(masks: ArrayLike<number>) {
        const { accepts } = this;
        for (let i = 0; i < masks.length; i++) {
            if (!accepts(masks[i])) this.check.refuse(this.label, masks[i], this.buffer.length + i);
        }
        // A typed-array copy wraps a negative mask to its unsigned bits, which
        // is the `>>> 0` a single push applies — no second pass needed.
        this.buffer.pushManyUnchecked(masks);
    }

    setFrom(masks: ArrayLike<number>) {
        this.buffer.clear();
        this.pushMany(masks);
    }

    finalize() {
        return this.buffer.view;
    }
}

const FLAGS_PREFIX = "flags:";

export class FlagsArrayField<N extends string = string> implements Field<FlagsArrayBuilder, FlagCodes> {
    readonly sectionCount = 1;
    /** `[name, bit]`, sorted by bit. */
    readonly members: EnumMembers;
    readonly ctor: NamedCtor;
    private readonly flags: FlagSet;

    constructor(members: [string, number][]) {
        this.flags = flagSet(checkBits("flagsArray", members));
        this.members = this.flags.members;
        this.ctor = this.flags.ctor;
    }

    signature() {
        return `${FLAGS_PREFIX}${formatMembers(this.members, ",")}`;
    }

    /** The flags set in a mask, by name — for logs and display, not for hot loops. */
    namesOf(mask: number): N[] {
        return this.flags.namesOf(mask) as N[];
    }

    createBuilder(ctx: BuilderContext) {
        return new FlagsArrayBuilder(this.ctor, ctx.name ?? "flagsArray", this.flags.check);
    }

    finalize(builder: FlagsArrayBuilder): FieldSection[] {
        return [{ data: builder.finalize() }];
    }

    createReader(ctx: ReaderContext): FlagCodes {
        return ctx.view(0, this.ctor as any) as unknown as FlagCodes;
    }

    namedSections(): NamedSection[] {
        return [{ section: 0, column: "", kind: "flags", members: this.members, ctor: this.ctor }];
    }
}

/**
 * A column of bitmasks. Pass a numeric `enum` (or `as const` object) whose
 * flags are single bits; `None = 0` and combinations are fine as aliases. A
 * migration moves each flag to its new bit by name when the enum changes.
 */
export const flagsArray = <const E extends EnumSource>(source: E): FlagsArrayField<EnumName<E>> =>
    new FlagsArrayField(bitsOf("flagsArray", source));

export const flagsFromSignature = (signature: string): FlagsArrayField | null => {
    if (!signature.startsWith(FLAGS_PREFIX)) return null;
    const members = parseMembers(signature.slice(FLAGS_PREFIX.length), ",");
    return members ? new FlagsArrayField(members) : null;
};

/** `flagsColumn(Feature)` — a column of bitmasks for the bucket and index families. */
export interface FlagsColumnSpec<N extends string = string> extends NumColumnSpec<1, NamedCtor> {
    readonly named: "flags";
    /** `[name, bit]`, sorted by bit. */
    readonly members: readonly (readonly [N, number])[];
    namesOf(mask: number): N[];
    readonly check: ValueCheck;
}

const flagsColumnFromBits = (members: [string, number][]): FlagsColumnSpec<any> => {
    const flags = flagSet(checkBits("flagsColumn", members));
    return {
        kind: "num",
        named: "flags",
        ctor: flags.ctor,
        stride: 1,
        tag: `${FLAGS_PREFIX}${formatMembers(flags.members, ":")}`,
        members: flags.members as FlagsColumnSpec["members"],
        namesOf: flags.namesOf,
        check: flags.check,
    };
};

export const flagsColumn = <const E extends EnumSource>(source: E): FlagsColumnSpec<EnumName<E>> =>
    flagsColumnFromBits(bitsOf("flagsColumn", source));

/** `flags:Wheelchair=0:Bikes=1`, a column tag, back into a spec; null when it is not one. */
export const flagsColumnFromTag = (tag: string): FlagsColumnSpec | null => {
    if (!tag.startsWith(FLAGS_PREFIX)) return null;
    const members = parseMembers(tag.slice(FLAGS_PREFIX.length), ":");
    return members ? flagsColumnFromBits(members) : null;
};
