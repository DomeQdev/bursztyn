import { BursztynError } from "./errors.ts";
import { NumberBuffer, U32Buffer } from "./growable.ts";
import type { AnyTypedArray, NamedSection, ReaderContext, TypedArrayConstructor } from "./types.ts";
import type { StringInterner, StringReader } from "./strings.ts";
import type { EnumCodes, EnumColumnSpec } from "./fields/enum.ts";
import type { FlagCodes, FlagsColumnSpec } from "./fields/flags.ts";

export type ColumnSpec = NumColumnSpec<number, TypedArrayConstructor> | StringRefColumnSpec;

export interface NumColumnSpec<
    S extends number = number,
    C extends TypedArrayConstructor = TypedArrayConstructor,
> {
    readonly kind: "num";
    readonly ctor: C;
    readonly stride: S;
    readonly tag: string;
    /** Set by `enumColumn` / `flagsColumn`: which values the column accepts. */
    readonly named?: "enum" | "flags";
    /** The check an enum or flags column runs on every value. */
    readonly check?: ValueCheck;
    /** What the stored values were multiplied by. Part of the tag, so changing it is a type change. */
    readonly scale?: number;
}

export interface NumOptions {
    readonly scale?: number;
}

/** `*1000000`, the scale's suffix on a tag or a `numArray` signature; "" without one. */
export const formatScale = (what: string, scale: number | undefined): string => {
    if (scale === undefined) return "";
    if (!Number.isFinite(scale) || scale <= 0) {
        throw new BursztynError(
            `${what}: scale ${scale} is not a positive finite number. Pass the factor the stored values ` +
                `were multiplied by, e.g. { scale: 1e6 } for degrees kept as integer microdegrees.`,
        );
    }
    return `*${scale}`;
};

/** A tag or signature tail without its scale, and the scale; null when the scale does not parse. */
export const splitScale = (text: string): [body: string, scale: number | undefined] | null => {
    const star = text.indexOf("*");
    if (star === -1) return [text, undefined];
    const scale = Number(text.slice(star + 1));
    return Number.isFinite(scale) && scale > 0 ? [text.slice(0, star), scale] : null;
};

/**
 * What an enum or flags column runs on every value on its way in. It sits next
 * to the plain `NumberBuffer` rather than in a subclass of it: a second buffer
 * class turns every buffer's `push` polymorphic, and a process that used one
 * enum column then wrote its plain columns 10–40% slower.
 */
export interface ValueCheck {
    /**
     * Whether the value may go in. A pure predicate — no index, no throw, no
     * number-or-NaN result — so engines inline it into the push loop; each of
     * those made `pushMany` 1.5–2x slower. An accepted value is stored as
     * `value >>> 0`: unchanged for an enum, the unsigned bits of a flag mask.
     */
    readonly accepts: (value: number) => boolean;
    /** Throws the `RangeError` for a refused value. Only ever called cold. */
    refuse(label: string, value: number, index: number): never;
}

// What `ColumnStore.push` does with each column, decided once per store.
const PLAIN = 0;
const CHECKED = 1;
const STRIDED = 2;
const STRING = 3;

export interface StringRefColumnSpec {
    readonly kind: "stringRef";
    readonly tag: string;
}

export const numColumn = <C extends TypedArrayConstructor, S extends number>(
    ctor: C,
    stride: S,
    { scale }: NumOptions = {},
): NumColumnSpec<S, C> => ({
    kind: "num",
    ctor,
    stride,
    tag: `${ctor.name}:${stride}${formatScale("numColumn", scale)}`,
    ...(scale === undefined ? {} : { scale }),
});

export const u8 = (options?: NumOptions) => numColumn(Uint8Array, 1 as const, options);
export const u16 = (options?: NumOptions) => numColumn(Uint16Array, 1 as const, options);
export const u32 = (options?: NumOptions) => numColumn(Uint32Array, 1 as const, options);
export const i8 = (options?: NumOptions) => numColumn(Int8Array, 1 as const, options);
export const i16 = (options?: NumOptions) => numColumn(Int16Array, 1 as const, options);
export const i32 = (options?: NumOptions) => numColumn(Int32Array, 1 as const, options);
export const f32 = (options?: NumOptions) => numColumn(Float32Array, 1 as const, options);
export const f64 = (options?: NumOptions) => numColumn(Float64Array, 1 as const, options);
export const i32Pair = (options?: NumOptions) => numColumn(Int32Array, 2 as const, options);
export const stringRef = (): StringRefColumnSpec => ({ kind: "stringRef", tag: "strRef" });

export type ColumnWriteValue<S extends ColumnSpec> =
    S extends EnumColumnSpec<infer V, any>
        ? V
        : S extends NumColumnSpec<infer ST>
          ? ST extends 1
              ? number
              : ArrayLike<number>
          : string;

export type ColumnReadValue<S extends ColumnSpec> =
    S extends EnumColumnSpec<infer V, any>
        ? V
        : S extends NumColumnSpec<infer ST>
          ? ST extends 1
              ? number
              : number[]
          : string;

export type ColumnView<S extends ColumnSpec> =
    S extends EnumColumnSpec<infer V, any>
        ? EnumCodes<V>
        : S extends FlagsColumnSpec<any>
          ? FlagCodes
          : S extends NumColumnSpec<number, infer C>
            ? InstanceType<C>
            : Uint32Array;

/** The enum and flag columns among `columns`, as sections counted from `start`. */
export const namedColumnSections = (columns: Columns, start: number): NamedSection[] =>
    Object.entries(columns).flatMap(([column, spec], i) => namedSectionOf(spec, start + i, column));

export const namedSectionOf = (spec: ColumnSpec, section: number, column = ""): NamedSection[] =>
    spec.kind === "num" && spec.named
        ? [
              {
                  section,
                  column,
                  kind: spec.named,
                  members: (spec as EnumColumnSpec | FlagsColumnSpec).members,
                  ctor: spec.ctor as NamedSection["ctor"],
              },
          ]
        : [];

export type Columns = Record<string, ColumnSpec>;

export const columnsSignature = (cols: Columns): string =>
    Object.keys(cols)
        .map((k) => `${k}=${cols[k].tag}`)
        .join(",");

type Writer = (item: Record<string, unknown>) => void;
type WriterFactory = (
    stores: (NumberBuffer | U32Buffer)[],
    checks: (ValueCheck | undefined)[],
    labels: string[],
    strings: StringInterner,
) => Writer;

// One factory per column layout — names, modes and strides — shared by every
// store with that layout, so they all run the same compiled code. null records
// a layout that could not be compiled, so it is not tried again.
const writers = new Map<string, WriterFactory | null>();

/**
 * A `push` written out for one layout: each column read by a constant name,
 * each store in a local, no dispatch on the column's kind. Reading
 * `item[keys[i]]` in a loop was most of what a row cost — this runs a
 * three-column row 1.8x faster on V8 and 1.5x on JSC. Null where generated code
 * is not allowed (a page whose CSP forbids eval); the loop in `push` covers it.
 */
const writerFor = (keys: string[], modes: number[], strides: number[]): WriterFactory | null => {
    const id = `${modes.join(",")}|${strides.join(",")}|${JSON.stringify(keys)}`;
    if (writers.has(id)) return writers.get(id)!;

    const locals: string[] = [];
    const checked: string[] = [];
    const lines: string[] = [];
    for (let i = 0; i < keys.length; i++) {
        // A JSON string is a valid JS string literal: any column name is safe here.
        const value = `item[${JSON.stringify(keys[i])}]`;
        locals.push(`const s${i} = stores[${i}];`);
        if (modes[i] === PLAIN) {
            lines.push(`s${i}.push(${value});`);
        } else if (modes[i] === CHECKED) {
            // Read and checked before anything is written, so a refused row
            // leaves every column as it was.
            locals.push(`const c${i} = checks[${i}], a${i} = c${i}.accepts, l${i} = labels[${i}];`);
            checked.push(`const v${i} = ${value}; if (!a${i}(v${i})) c${i}.refuse(l${i}, v${i}, s${i}.length);`);
            lines.push(`s${i}.pushUnchecked(v${i} >>> 0);`);
        } else if (modes[i] === STRIDED) {
            lines.push(`s${i}.pushStride(${value}, ${strides[i]});`);
        } else {
            lines.push(`s${i}.push(strings.add(${value} ?? ""));`);
        }
    }
    lines.unshift(...checked);

    let factory: WriterFactory | null = null;
    try {
        factory = new Function(
            "stores",
            "checks",
            "labels",
            "strings",
            `${locals.join("\n")}\nreturn function write(item) {\n${lines.join("\n")}\n};`,
        ) as WriterFactory;
    } catch {
        // No eval here: the generic loop stays.
    }
    writers.set(id, factory);
    return factory;
};

export class ColumnStore<C extends Columns> {
    // Parallel arrays, resolved once in the constructor. `push` used to call
    // Object.keys(this.columns) on every item, allocating a fresh string array
    // per row written.
    private readonly keys: string[];
    private readonly specs: ColumnSpec[];
    private readonly stores: (NumberBuffer | U32Buffer)[];
    private readonly checks: (ValueCheck | undefined)[];
    private readonly labels: string[];
    private readonly modes: number[];
    private readonly strides: number[];
    private readonly firstStride: number;
    private readonly write: Writer | null;

    constructor(
        public readonly columns: C,
        private readonly strings: StringInterner,
        label?: string,
    ) {
        this.keys = Object.keys(columns);
        this.specs = this.keys.map((key) => columns[key]);
        this.labels = this.keys.map((key) => (label === undefined ? key : `${label}.${key}`));
        this.stores = this.specs.map((spec, i) =>
            spec.kind === "num" ? new NumberBuffer(spec.ctor, this.labels[i]) : new U32Buffer(),
        );
        this.checks = this.specs.map((spec) => (spec.kind === "num" && spec.stride === 1 ? spec.check : undefined));
        this.modes = this.specs.map((spec, i) =>
            spec.kind === "stringRef" ? STRING : spec.stride !== 1 ? STRIDED : this.checks[i] ? CHECKED : PLAIN,
        );
        this.strides = this.specs.map((spec) => (spec.kind === "num" ? spec.stride : 1));

        const first = this.specs[0];
        this.firstStride = first !== undefined && first.kind === "num" ? first.stride : 1;

        const factory = writerFor(this.keys, this.modes, this.strides);
        this.write = factory && factory(this.stores, this.checks, this.labels, strings);
    }

    /** Live views of what has been written so far, keyed by column name. */
    get buffers(): { readonly [K in keyof C]: AnyTypedArray } {
        const result: Record<string, AnyTypedArray> = {};
        for (let i = 0; i < this.keys.length; i++) result[this.keys[i]] = this.stores[i].view;
        return result as { readonly [K in keyof C]: AnyTypedArray };
    }

    push(item: { [K in keyof C]: ColumnWriteValue<C[K]> }) {
        if (this.write !== null) {
            this.write(item as Record<string, unknown>);
            return;
        }

        const { keys, modes, stores } = this;

        // As the generated writer does: refuse the row before writing any of it.
        for (let i = 0; i < keys.length; i++) {
            if (modes[i] !== CHECKED) continue;
            const value = (item as Record<string, unknown>)[keys[i]] as number;
            if (!this.checks[i]!.accepts(value)) this.checks[i]!.refuse(this.labels[i], value, stores[i].length);
        }

        for (let i = 0; i < keys.length; i++) {
            const value = (item as Record<string, unknown>)[keys[i]];
            const mode = modes[i];

            if (mode === PLAIN) {
                (stores[i] as NumberBuffer).push(value as number);
            } else if (mode === CHECKED) {
                (stores[i] as NumberBuffer).pushUnchecked((value as number) >>> 0);
            } else if (mode === STRIDED) {
                (stores[i] as NumberBuffer).pushStride(value as ArrayLike<number>, this.strides[i]);
            } else {
                (stores[i] as U32Buffer).push(this.strings.add((value as string) ?? ""));
            }
        }
    }

    itemCount(): number {
        if (this.stores.length === 0) return 0;
        return this.stores[0].length / this.firstStride;
    }

    finalize(): AnyTypedArray[] {
        const result: AnyTypedArray[] = new Array(this.stores.length);
        for (let i = 0; i < this.stores.length; i++) result[i] = this.stores[i].view;
        return result;
    }
}

export const readColumns = <C extends Columns>(
    columns: C,
    ctx: ReaderContext,
    startSectionIdx: number,
): { [K in keyof C]: ColumnView<C[K]> } => {
    const result: Record<string, AnyTypedArray> = {};
    let i = startSectionIdx;

    for (const key of Object.keys(columns)) {
        const spec = columns[key];
        result[key] = spec.kind === "num" ? ctx.view(i, spec.ctor as any) : ctx.view(i, Uint32Array);
        i++;
    }

    return result as { [K in keyof C]: ColumnView<C[K]> };
};

export const readColumnValue = <S extends ColumnSpec>(
    spec: S,
    view: ColumnView<S>,
    offset: number,
    strings: StringReader,
): ColumnReadValue<S> => {
    if (spec.kind === "num") {
        if (spec.stride === 1) return view[offset] as ColumnReadValue<S>;

        const stride = spec.stride;
        const out: number[] = new Array(stride);
        const base = offset * stride;
        for (let s = 0; s < stride; s++) out[s] = (view as AnyTypedArray)[base + s] as number;
        return out as ColumnReadValue<S>;
    }

    return strings.get((view as Uint32Array)[offset]) as ColumnReadValue<S>;
};
