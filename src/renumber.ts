// Moving enum values and flag bits to their new numbers, by member name.
//
// A field reports the sections that hold named values (`namedSections`). When
// a step changes nothing about a field but the member lists in those sections,
// the field is still carried — every other section byte for byte — and only
// the named sections are rewritten, through a lookup built from the two member
// lists and whatever `remaps` says about members that are gone.
import { BursztynError } from "./errors.ts";
import type { Field, NamedSection } from "./types.ts";

/** Old member -> new member; `null` fails on any row that holds it; `false` clears a flag. */
export type MemberMap = Record<string, string | null | false>;

/** One field's `remaps` entry: a `MemberMap`, or one per column for a multi-column field. */
export type FieldRemap = MemberMap | Record<string, MemberMap>;

export const namedSectionsOf = (field: Field<any, any>): NamedSection[] => field.namedSections?.() ?? [];

// The signature with every member list taken out. A whole-field signature
// (`enum:A=0,B=1`) keeps its kind; a column tag (`…:enum:A=0:B=1` or
// `col=flags:…`) runs to the next "," — the column separator its members avoid.
const skeleton = (signature: string): string =>
    /^(enum|flags):/.test(signature)
        ? signature.slice(0, signature.indexOf(":"))
        : signature.replace(/(^|[:=])(enum|flags):[^,]*/g, "$1$2");

/**
 * The matching named sections of two versions of a field, when member lists are
 * all that differ between them. Null when anything else changed.
 */
export const renumberable = (
    before: Field<any, any>,
    after: Field<any, any>,
): [NamedSection, NamedSection][] | null => {
    if (before.sectionCount !== after.sectionCount) return null;
    if (skeleton(before.signature()) !== skeleton(after.signature())) return null;

    const old = namedSectionsOf(before);
    const now = namedSectionsOf(after);
    if (old.length === 0 || old.length !== now.length) return null;

    const pairs: [NamedSection, NamedSection][] = [];
    for (let i = 0; i < old.length; i++) {
        const [a, b] = [old[i], now[i]];
        if (a.section !== b.section || a.column !== b.column || a.kind !== b.kind) return null;
        pairs.push([a, b]);
    }
    return pairs;
};

export const sectionLabel = (field: string, column: string): string => (column ? `${field}.${column}` : field);

/** The member map `remaps` holds for one section of a field. */
export const remapFor = (remap: FieldRemap | undefined, column: string): MemberMap | undefined =>
    remap === undefined
        ? undefined
        : column === ""
          ? (remap as MemberMap)
          : ((remap as Record<string, MemberMap>)[column] as MemberMap | undefined);

/** `remaps: { f: { col: { Tram: "<member>" } } }`, the line an error tells you to write. */
export const remapSnippet = (field: string, column: string, member: string, kind: NamedSection["kind"]): string => {
    const inner = `{ ${member}: "<${kind === "enum" ? "member" : "flag"}>" }`;
    return column ? `remaps: { ${field}: { ${column}: ${inner} } }` : `remaps: { ${field}: ${inner} }`;
};

const nouns = (kind: NamedSection["kind"]) => (kind === "enum" ? "member" : "flag");

/**
 * What is wrong with a section's member map, one line each: keys the old list
 * never had, and targets that are no member of the new one. `old` is null when
 * only the target side is known — at import, before any snapshot is seen.
 */
export const remapProblems = (
    label: string,
    old: NamedSection | null,
    now: NamedSection,
    map: MemberMap,
): string[] => {
    const problems: string[] = [];
    const oldNames = old && new Set(old.members.map(([name]) => name));
    const newNames = new Set(now.members.map(([name]) => name));
    const noun = nouns(now.kind);

    for (const [from, to] of Object.entries(map)) {
        if (oldNames && !oldNames.has(from)) {
            problems.push(
                `  remaps.${label} names "${from}", which the previous ${now.kind === "enum" ? "enum" : "flags"} ` +
                    `did not have (${[...oldNames].join(", ")}) — fix or remove the key.`,
            );
        } else if (to === false && now.kind === "enum") {
            problems.push(
                `  remaps.${label}.${from} is false, which only a flag can be — an enum row needs a member. ` +
                    `Name one, or use null to fail on any snapshot that holds ${from}.`,
            );
        } else if (typeof to === "string" && !newNames.has(to)) {
            problems.push(
                `  remaps.${label}.${from} is ${JSON.stringify(to)}, which is not a ${noun} of the new ` +
                    `${now.kind === "enum" ? "enum" : "flags"} (${[...newNames].join(", ")}) — name one, or use null` +
                    `${now.kind === "flags" ? " (fail on any row that has it) or false (clear the bit)" : ""}.`,
            );
        }
    }

    return problems;
};

export interface SectionPlan {
    /** Every value keeps its number at the same width: the bytes can stay as they are. */
    identity: boolean;
    /** The section rewritten onto the new numbers. */
    apply(bytes: Uint8Array): Uint8Array;
}

const viewOf = (section: NamedSection, bytes: Uint8Array): Uint8Array | Uint16Array | Uint32Array =>
    new (section.ctor as Uint8ArrayConstructor)(
        bytes.buffer as ArrayBuffer,
        bytes.byteOffset,
        bytes.byteLength / section.ctor.BYTES_PER_ELEMENT,
    );

const asBytes = (data: Uint8Array | Uint16Array | Uint32Array) =>
    new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

/**
 * How one section's values move from the old member list to the new one. Throws,
 * listing every problem, when `remaps` does not account for a member that is gone.
 */
export const planSection = (
    step: string,
    field: string,
    old: NamedSection,
    now: NamedSection,
    map: MemberMap | undefined,
): SectionPlan => {
    const label = sectionLabel(field, now.column);
    const problems = map ? remapProblems(label, old, now, map) : [];
    const newNumber = new Map(now.members.map(([name, value]) => [name, value]));

    // Old number -> new number, null (fail on the row) or false (clear the flag).
    const mapping = new Map<number, number | null | false>();
    let identity = old.ctor === now.ctor;

    for (const [member, value] of old.members) {
        const target = map && member in map ? map[member] : member;
        if (target === null || target === false) {
            mapping.set(value, target);
            identity = false;
            continue;
        }
        const mapped = newNumber.get(target);
        if (mapped === undefined) {
            // A key with a bad target was reported by remapProblems already.
            if (!(map && member in map)) {
                problems.push(
                    `  "${label}" no longer has ${member} (${old.kind === "enum" ? value : `bit ${value}`}). ` +
                        `Say where its rows go: ${remapSnippet(field, now.column, member, now.kind)} — or null to fail ` +
                        `on any snapshot that holds one${now.kind === "flags" ? ", or false to clear the bit" : ""}.`,
                );
            }
            continue;
        }
        mapping.set(value, mapped);
        if (mapped !== value) identity = false;
    }

    if (problems.length > 0) {
        throw new BursztynError(
            `Migration ${step} cannot renumber ${old.kind === "enum" ? "enum" : "flags"} "${label}":\n${problems.join("\n")}`,
        );
    }

    const nameOf = new Map(old.members.map(([member, value]) => [value, member]));
    const fail = (row: number, why: string): never => {
        throw new BursztynError(`Migration ${step}: "${label}" row ${row} ${why}`);
    };

    // For flags: which bits the old list names, which of them must not be set,
    // and per byte of an old mask the new bits it turns into. A mask is the OR
    // of its bits, each moved on its own, so the four byte lookups OR together.
    let known = 0;
    let forbidden = 0;
    const byteTables = [0, 1, 2, 3].map(() => new Uint32Array(256));
    if (old.kind === "flags") {
        for (const [bit, to] of mapping) {
            known = (known | (1 << bit)) >>> 0;
            if (to === null) forbidden = (forbidden | (1 << bit)) >>> 0;
            if (typeof to !== "number") continue;
            const table = byteTables[bit >>> 3];
            const own = 1 << (bit & 7);
            for (let b = 0; b < 256; b++) if (b & own) table[b] = (table[b] | (1 << to)) >>> 0;
        }
    }
    const bad = (~known | forbidden) >>> 0;
    const [t0, t1, t2, t3] = byteTables;

    /** The new number for an old one, or -1 where no row may hold it. */
    const mapOne =
        old.kind === "enum"
            ? (value: number): number => {
                  const to = mapping.get(value);
                  return typeof to === "number" ? to : -1;
              }
            : (mask: number): number =>
                  (mask & bad) !== 0
                      ? -1
                      : (t0[mask & 0xff] | t1[(mask >>> 8) & 0xff] | t2[(mask >>> 16) & 0xff] | t3[mask >>> 24]) >>> 0;

    const refuse = (row: number, value: number): never => {
        if (old.kind === "enum") {
            const member = nameOf.get(value);
            return fail(
                row,
                member === undefined
                    ? `holds ${value}, which is not a member of its enum. The snapshot is damaged — rebuild it.`
                    : `holds ${member}, which remaps.${label} sends to null. Map ${member} to a member instead, or rebuild the snapshot.`,
            );
        }
        const stray = (value & ~known) >>> 0;
        if (stray !== 0) {
            return fail(row, `sets bits no flag names (0b${stray.toString(2)}). The snapshot is damaged — rebuild it.`);
        }
        const names = old.members.filter(([, bit]) => (value & forbidden & (1 << bit)) !== 0).map(([name]) => name);
        return fail(
            row,
            `has ${names.join(", ")}, which remaps.${label} sends to null. Map it to a flag, use false to clear it, or rebuild the snapshot.`,
        );
    };

    // Old values of one or two bytes index a table over every value they can
    // take — no bounds test in the loop. -1 marks a value no row may hold, so
    // the table must hold negatives: Int32 unless a new value needs all 32 bits.
    const domain = old.ctor.BYTES_PER_ELEMENT < 4 ? 1 << (8 * old.ctor.BYTES_PER_ELEMENT) : 0;
    const maxNew = now.kind === "enum" ? now.members[now.members.length - 1][1] : 2 ** (now.members[now.members.length - 1][1] + 1) - 1;
    let table: Int32Array | Float64Array | null = null;
    if (domain > 0) {
        table = maxNew < 0x8000_0000 ? new Int32Array(domain) : new Float64Array(domain);
        for (let value = 0; value < domain; value++) table[value] = mapOne(value);
    }

    let pairs: PairTable | null | undefined;

    return {
        identity,
        apply(bytes) {
            const values = viewOf(old, bytes);
            const out = new now.ctor(values.length);
            let row: number;
            if (table && values.length >= PAIR_MIN && values instanceof Uint8Array && out instanceof Uint8Array) {
                pairs ??= pairTable(table);
                row = remapPairs(values, out, pairs) ? firstUnmapped(values, table) : -1;
            } else if (table) {
                row = remapTable(values, out, table);
            } else {
                row = remapEach(values, out, mapOne);
            }
            if (row >= 0) refuse(row, values[row]);
            return asBytes(out);
        },
    };
};

type Numbers = Uint8Array | Uint16Array | Uint32Array;

// The loops live at module level, apart from any plan, so each one sees the
// same few array types from every migration and compiles to tight code.

/** Maps every row through `table`; the first row that maps to -1, or -1. */
const remapTable = (src: Numbers, out: Numbers, table: Int32Array | Float64Array): number => {
    for (let i = 0, n = src.length; i < n; i++) {
        const mapped = table[src[i]];
        if (mapped < 0) return i;
        out[i] = mapped;
    }
    return -1;
};

/** For old values too wide for a table: one call per row. */
const remapEach = (src: Numbers, out: Numbers, mapOne: (value: number) => number): number => {
    for (let i = 0, n = src.length; i < n; i++) {
        const mapped = mapOne(src[i]);
        if (mapped < 0) return i;
        out[i] = mapped;
    }
    return -1;
};

const firstUnmapped = (src: Numbers, table: Int32Array | Float64Array): number => {
    for (let i = 0, n = src.length; i < n; i++) if (table[src[i]] < 0) return i;
    return -1;
};

/**
 * A one-byte column maps two values per lookup: the table is indexed by a pair
 * of bytes as one u16 and holds the pair mapped. Each byte maps on its own and
 * keeps its place, so this holds on either endianness. Four bytes are read and
 * written as one u32 — 4.6x faster than a lookup per byte on V8, 2.2x on JSC.
 * Building it costs about 0.2 ms, so it waits for a column worth that.
 */
interface PairTable {
    pair: Uint16Array;
    unmapped: Uint8Array;
}

const PAIR_MIN = 1 << 17;

const pairTable = (table: Int32Array | Float64Array): PairTable => {
    const pair = new Uint16Array(0x1_0000);
    const unmapped = new Uint8Array(0x1_0000);
    for (let k = 0; k < 0x1_0000; k++) {
        const lo = table[k & 0xff];
        const hi = table[k >>> 8];
        pair[k] = (lo & 0xff) | ((hi & 0xff) << 8);
        unmapped[k] = lo < 0 || hi < 0 ? 1 : 0;
    }
    return { pair, unmapped };
};

/** True when some row does not map; `firstUnmapped` then finds which. */
const remapPairs = (src: Uint8Array, out: Uint8Array, { pair, unmapped }: PairTable): boolean => {
    const n = src.length;
    const words = n >>> 2;
    // Sections are 8-byte aligned in a snapshot, and `out` is fresh.
    const from = new Uint32Array(src.buffer, src.byteOffset, words);
    const to = new Uint32Array(out.buffer, out.byteOffset, words);
    let miss = 0;
    for (let i = 0; i < words; i++) {
        const word = from[i];
        const lo = word & 0xffff;
        const hi = word >>> 16;
        miss |= unmapped[lo] | unmapped[hi];
        to[i] = pair[lo] | (pair[hi] << 16);
    }
    // The tail, one value at a time: the pair (v, v), never (v, 0), whose 0
    // may be no member at all.
    for (let i = words << 2; i < n; i++) {
        const twice = src[i] * 0x101;
        miss |= unmapped[twice];
        out[i] = pair[twice] & 0xff;
    }
    return miss !== 0;
};
