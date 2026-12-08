// A realtime store's records: fixed-size rows a writer rewrites whole on every
// update, described by a struct of columns. Unlike a snapshot's fields these
// are laid out row by row, since a row is read and written as one thing.
//
// The layout is plain data — sections, record sizes, each column's offset and
// tag — and its hash goes into the buffer's header, which is what lets code in
// another language (see `renderRealtimeHeader`) read the same bytes and refuse
// a buffer laid out differently.
import { BursztynError } from "../errors.ts";
import { hashStringToBigint } from "../hash.ts";
import type { Constants } from "../types.ts";
import { RealtimeStore, SpatialGrid, writeStringInto } from "./store.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

type NumMethod = "Uint8" | "Int8" | "Uint16" | "Int16" | "Uint32" | "Int32";

/**
 * `sentinel` is the stored value read back as `undefined`. `clamp` saturates a
 * write instead of wrapping it. `scale` is what a stored integer is multiplied
 * by on the way out, and divided by on the way in.
 */
export type NumOpts = { sentinel?: number; clamp?: boolean; scale?: number };

export type NumColumn = { kind: "num"; method: NumMethod; size: 1 | 2 | 4; min: number; max: number } & NumOpts;
export type EpochSecColumn = { kind: "epochSec"; sentinel?: number };
export type CoordPairColumn = { kind: "coordPair"; scale: number };
export type StrColumn = { kind: "str"; length: number };
export type BitsetColumn = { kind: "bitset"; bits: number };
export type TextColumn = { kind: "text" };
export type ScalarColumn = NumColumn | EpochSecColumn | CoordPairColumn | StrColumn | BitsetColumn;
export type SubColumns = Record<string, ScalarColumn>;
export type SubListColumn<C extends SubColumns = SubColumns> = {
    kind: "subList";
    columns: C;
    shrinkFloor: number;
};
export type Column = ScalarColumn | TextColumn | SubListColumn;
export type Columns = Record<string, Column>;

const num =
    (method: NumMethod, size: 1 | 2 | 4, min: number, max: number) =>
    <O extends NumOpts = {}>(opts?: O) =>
        ({ kind: "num", method, size, min, max, ...opts }) as {
            kind: "num";
            method: NumMethod;
            size: 1 | 2 | 4;
            min: number;
            max: number;
        } & O;

export const u8 = num("Uint8", 1, 0, 0xff);
export const i8 = num("Int8", 1, -0x80, 0x7f);
export const u16 = num("Uint16", 2, 0, 0xffff);
export const i16 = num("Int16", 2, -0x8000, 0x7fff);
export const u32 = num("Uint32", 4, 0, 0xffffffff);
export const i32 = num("Int32", 4, -0x80000000, 0x7fffffff);

/** A time written and read as epoch milliseconds, stored as seconds in a u32. */
export const epochSec = <O extends { sentinel?: number } = {}>(opts?: O) =>
    ({ kind: "epochSec", ...opts }) as { kind: "epochSec" } & O;

/** Two numbers stored as `Math.round(value * scale)` in an i32 each — a point in degrees at `{ scale: 1e6 }`. */
export const coordPair = ({ scale }: { scale: number }): CoordPairColumn => {
    if (!Number.isFinite(scale) || scale <= 0) {
        throw new BursztynError(
            `coordPair: scale ${scale} is not a positive finite number. Pass the factor the values are ` +
                `stored multiplied by, e.g. { scale: 1e6 } for degrees kept as integer microdegrees.`,
        );
    }
    return { kind: "coordPair", scale };
};

export const str = (length: number): StrColumn => ({ kind: "str", length });

export const bitset = (bits: number): BitsetColumn => {
    if (bits % 32 !== 0) throw new BursztynError(`bitset(${bits}): bits must be a multiple of 32`);
    return { kind: "bitset", bits };
};

export const text = (): TextColumn => ({ kind: "text" });

export const subList = <C extends SubColumns>(
    columns: C,
    opts: { shrinkFloor?: number } = {},
): SubListColumn<C> => ({ kind: "subList", columns, shrinkFloor: opts.shrinkFloor ?? 500 });

export type StructDef<C extends Columns> = { columns: C; shrinkFloor: number; textShrinkFloor: number };

export const struct = <C extends Columns>(
    columns: C,
    opts: { shrinkFloor?: number; textShrinkFloor?: number } = {},
): StructDef<C> => ({
    columns,
    shrinkFloor: opts.shrinkFloor ?? 500,
    textShrinkFloor: opts.textShrinkFloor ?? 16384,
});

export type MapIndexDef = { kind: "map"; keyOf: (db: any, index: number) => unknown };
export type SpatialIndexDef = { kind: "spatial"; column: string; includes?: (db: any, index: number) => boolean };
export type IndexDef = MapIndexDef | SpatialIndexDef;

export const mapIndex = (keyOf: (db: any, index: number) => unknown): MapIndexDef => ({ kind: "map", keyOf });
export const spatialIndex = (column: string, includes?: (db: any, index: number) => boolean): SpatialIndexDef => ({
    kind: "spatial",
    column,
    includes,
});

export interface PlacedColumn {
    name: string;
    offset: number;
    column: Column;
}

export interface SectionLayout {
    /** "" for the rows, a sub-list's column name, or "text". */
    key: string;
    recordSize: number;
    shrinkFloor: number;
    dataProp: string | null;
    bytesProp: string;
    columns: PlacedColumn[];
}

type SubWriterDef = {
    key: string;
    section: number;
    recordSize: number;
    bytesProp: string;
    SubWriter: new (db: RealtimeStore, section: number, recordSize: number, bytesProp: string) => SubListWriter;
};

type WriterLayout = { recordSize: number; subLists: SubWriterDef[] };

const alignOf = (column: Column): number => {
    switch (column.kind) {
        case "num":
            return column.size;
        case "str":
            return 1;
        default:
            return 4;
    }
};

const sizeOf = (column: Column): number => {
    switch (column.kind) {
        case "num":
            return column.size;
        case "epochSec":
            return 4;
        case "coordPair":
            return 8;
        case "str":
            return column.length;
        case "bitset":
            return column.bits >> 3;
        case "text":
            return 8; // ptr u32 + length u32
        case "subList":
            return 6; // ptr u32 + count u16
    }
};

// What a column says about the bytes and how they read, which is everything
// the layout hash covers. `clamp` is left out: it changes what a writer does
// with a value too large, not what is stored.
const tagOf = (column: Column): string => {
    switch (column.kind) {
        case "num":
            return (
                column.method +
                (column.scale === undefined ? "" : `*${column.scale}`) +
                (column.sentinel === undefined ? "" : `?${column.sentinel}`)
            );
        case "epochSec":
            return `epochSec${column.sentinel === undefined ? "" : `?${column.sentinel}`}`;
        case "coordPair":
            return `coordPair*${column.scale}`;
        case "str":
            return `str:${column.length}`;
        case "bitset":
            return `bitset:${column.bits}`;
        case "text":
            return "text";
        case "subList":
            return "subList";
    }
};

const layoutColumns = (columns: Record<string, Column>) => {
    let offset = 0;
    let maxAlign = 1;
    const offsets: Record<string, number> = {};

    for (const key of Object.keys(columns)) {
        const align = alignOf(columns[key]);
        offset = (offset + align - 1) & ~(align - 1);
        offsets[key] = offset;
        offset += sizeOf(columns[key]);
        if (align > maxAlign) maxAlign = align;
    }

    return { offsets, size: (offset + maxAlign - 1) & ~(maxAlign - 1) };
};

const getterNameOf = (key: string) => `get${key.charAt(0).toUpperCase()}${key.slice(1)}`;

const numRead = (column: NumColumn, dataProp: string, indexExpr: string) =>
    column.size === 1
        ? `this.${dataProp}.get${column.method}(${indexExpr})`
        : `this.${dataProp}.get${column.method}(${indexExpr}, true)`;

const compileGetter = (
    name: string,
    column: ScalarColumn | TextColumn,
    dataProp: string,
    bytesProp: string,
    recordSize: number,
    offset: number,
    textBytesProp?: string,
): Function => {
    const base = `index * ${recordSize} + ${offset}`;

    switch (column.kind) {
        case "num": {
            const read = numRead(column, dataProp, base);
            const scale = column.scale !== undefined ? ` * ${column.scale}` : "";
            const body =
                column.sentinel !== undefined
                    ? `const value = ${read}; return value === ${column.sentinel} ? undefined : value${scale};`
                    : `return ${read}${scale};`;
            return new Function(`return function ${name}(index) { ${body} };`)();
        }
        case "epochSec": {
            const read = `this.${dataProp}.getUint32(${base}, true)`;
            const body =
                column.sentinel !== undefined
                    ? `const value = ${read}; return value === ${column.sentinel} ? undefined : value * 1000;`
                    : `return ${read} * 1000;`;
            return new Function(`return function ${name}(index) { ${body} };`)();
        }
        case "coordPair":
            return new Function(
                `return function ${name}(index) { return [this.${dataProp}.getInt32(${base}, true) / ${column.scale}, this.${dataProp}.getInt32(${base} + 4, true) / ${column.scale}]; };`,
            )();
        case "str": {
            const source = bytesProp === "bytes" ? "" : `, this.${bytesProp}`;
            return new Function(
                `return function ${name}(index) { return this.readString(${base}, ${column.length}${source}); };`,
            )();
        }
        case "bitset":
            return new Function(
                `return function ${name}(index, bit) { if (bit < 0 || bit >= ${column.bits}) return false; const word = this.${dataProp}.getUint32(${base} + ((bit >>> 5) << 2), true); return (word & (1 << (bit & 31))) !== 0; };`,
            )();
        case "text":
            return new Function(
                "decoder",
                `return function ${name}(index) { const ptr = this.${dataProp}.getUint32(${base}, true); const length = this.${dataProp}.getUint32(${base} + 4, true); if (ptr + length > this.${textBytesProp}.length) return ""; return decoder.decode(this.${textBytesProp}.subarray(ptr, ptr + length)); };`,
            )(DECODER);
    }
};

const compileSetter = (
    key: string,
    column: ScalarColumn | TextColumn,
    offset: number,
    textSection?: number,
    textBytesProp?: string,
): Function => {
    switch (column.kind) {
        case "num": {
            const guards: string[] = [];
            if (column.scale !== undefined)
                guards.push(`if (value !== undefined) value = Math.round(value / ${column.scale});`);
            if (column.sentinel !== undefined) guards.push(`if (value === undefined) value = ${column.sentinel};`);
            if (column.clamp)
                guards.push(`if (value < ${column.min}) value = ${column.min}; else if (value > ${column.max}) value = ${column.max};`);
            const write =
                column.size === 1
                    ? `this.scratchData.set${column.method}(${offset}, value);`
                    : `this.scratchData.set${column.method}(${offset}, value, true);`;
            return new Function(`return function ${key}(value) { ${guards.join(" ")} ${write} };`)();
        }
        case "epochSec": {
            const encoded =
                column.sentinel !== undefined
                    ? `value === undefined ? ${column.sentinel} : Math.round(value / 1000)`
                    : `Math.round(value / 1000)`;
            return new Function(
                `return function ${key}(value) { this.scratchData.setUint32(${offset}, ${encoded}, true); };`,
            )();
        }
        case "coordPair":
            return new Function(
                `return function ${key}(value) { this.scratchData.setInt32(${offset}, Math.round(value[0] * ${column.scale}), true); this.scratchData.setInt32(${offset} + 4, Math.round(value[1] * ${column.scale}), true); };`,
            )();
        case "str":
            return new Function(
                `return function ${key}(value) { this.writeString(${offset}, value, ${column.length}); };`,
            )();
        case "bitset":
            return new Function(
                `return function ${key}(bit) { if (bit < 0 || bit >= ${column.bits}) return; const offset = ${offset} + ((bit >>> 5) << 2); this.scratchData.setUint32(offset, this.scratchData.getUint32(offset, true) | (1 << (bit & 31)), true); };`,
            )();
        case "text":
            return new Function(
                "encoder",
                `return function ${key}(value) { const encoded = typeof value === "string" ? encoder.encode(value) : value; const length = Math.max(0, Math.min(encoded.length, this.db.capacity(${textSection}) - this.textCursor)); this.db.${textBytesProp}.set(length === encoded.length ? encoded : encoded.subarray(0, length), this.textCursor); this.scratchData.setUint32(${offset}, this.textCursor, true); this.scratchData.setUint32(${offset} + 4, length, true); this.textCursor += length; };`,
            )(ENCODER);
    }
};

const compileBitsetFill = (key: string, column: BitsetColumn, offset: number): Function =>
    new Function(
        `return function ${key}All() { for (let w = 0; w < ${column.bits >> 5}; w++) { this.scratchData.setUint32(${offset} + w * 4, 0xffffffff, true); } };`,
    )();

export class SubListWriter {
    cursor = 0;
    start = 0;
    pending = false;
    readonly scratchData: DataView;
    readonly scratchBytes: Uint8Array;

    constructor(
        readonly db: RealtimeStore,
        private readonly section: number,
        private readonly recordSize: number,
        private readonly bytesProp: string,
    ) {
        const scratch = new ArrayBuffer(recordSize);
        this.scratchData = new DataView(scratch);
        this.scratchBytes = new Uint8Array(scratch);
    }

    push() {
        this.flush();
        this.pending = true;
        this.scratchBytes.fill(0);
    }

    flush() {
        if (!this.pending) return;
        this.pending = false;
        if (this.cursor >= (this.db as any).capacity(this.section)) return;
        ((this.db as any)[this.bytesProp] as Uint8Array).set(this.scratchBytes, this.cursor * this.recordSize);
        this.cursor++;
    }

    protected writeString(offset: number, value: string, maxLength: number) {
        writeStringInto(this.scratchBytes, offset, value, maxLength);
    }
}

export class RecordWriter {
    row = 0;
    textCursor = 0;
    readonly scratchData: DataView;
    readonly scratchBytes: Uint8Array;
    protected readonly subs: SubListWriter[] = [];

    constructor(
        readonly db: RealtimeStore,
        layout: WriterLayout,
    ) {
        const scratch = new ArrayBuffer(layout.recordSize);
        this.scratchData = new DataView(scratch);
        this.scratchBytes = new Uint8Array(scratch);

        for (const def of layout.subLists) {
            const sub = new def.SubWriter(db, def.section, def.recordSize, def.bytesProp);
            (this as any)[def.key] = sub;
            this.subs.push(sub);
        }
    }

    reset() {
        this.row = 0;
        this.textCursor = 0;
        this.scratchBytes.fill(0);

        for (const sub of this.subs) {
            sub.cursor = 0;
            sub.start = 0;
            sub.pending = false;
            sub.scratchBytes.fill(0);
        }
    }

    commit(): void {
        throw new BursztynError("commit is generated by defineRealtimeSchema");
    }

    protected writeString(offset: number, value: string, maxLength: number) {
        writeStringInto(this.scratchBytes, offset, value, maxLength);
    }
}

const WRITER_RESERVED = new Set([
    "row",
    "textCursor",
    "scratchData",
    "scratchBytes",
    "subs",
    "db",
    "reset",
    "commit",
    "writeString",
    "push",
    "flush",
    "cursor",
    "start",
    "pending",
]);

export class RealtimeSchema<C extends Columns = Columns> {
    readonly columns: C;
    readonly recordSizes: number[];
    readonly shrinkFloors: number[];
    readonly sections: SectionLayout[];
    readonly sectionOf: Record<string, number> = {};
    readonly offsets: Record<string, number> = {};
    readonly indexes: Record<string, IndexDef>;
    readonly constants: Constants;
    readonly getters: Record<string, Function> = {};
    readonly coordFactories: Record<string, (db: RealtimeStore) => [(i: number) => number, (i: number) => number]> =
        {};
    readonly Writer: new (db: RealtimeStore) => RecordWriter;
    /** Every section's key, record size and columns with their offsets and tags, as one string. */
    readonly signature: string;
    /** The hash of `signature`, kept in every buffer's header. */
    readonly hash: bigint;

    constructor(root: StructDef<C>, opts: { indexes?: Record<string, IndexDef>; constants?: Constants } = {}) {
        const rootLayout = layoutColumns(root.columns);
        const sections: SectionLayout[] = [
            {
                key: "",
                recordSize: rootLayout.size,
                shrinkFloor: root.shrinkFloor,
                dataProp: "data",
                bytesProp: "bytes",
                columns: [],
            },
        ];
        const { sectionOf, offsets, getters, coordFactories } = this;
        const subLists: { key: string; column: SubListColumn; layout: ReturnType<typeof layoutColumns> }[] = [];
        let hasText = false;

        const claimGetter = (name: string, fn: Function) => {
            if (getters[name]) throw new BursztynError(`duplicate getter ${name} in realtime schema`);
            getters[name] = fn;
        };

        const claimOffset = (key: string, offset: number) => {
            if (key in offsets) throw new BursztynError(`duplicate column key ${key} in realtime schema`);
            offsets[key] = offset;
        };

        const compileCoordFactory = (dataProp: string, recordSize: number, offset: number, scale: number) =>
            new Function(
                "db",
                `return [function lonOf(i) { return db.${dataProp}.getInt32(i * ${recordSize} + ${offset}, true) / ${scale}; }, function latOf(i) { return db.${dataProp}.getInt32(i * ${recordSize} + ${offset} + 4, true) / ${scale}; }];`,
            ) as unknown as (db: RealtimeStore) => [(i: number) => number, (i: number) => number];

        for (const key of Object.keys(root.columns)) {
            const column = root.columns[key];
            const offset = rootLayout.offsets[key];
            sections[0].columns.push({ name: key, offset, column });

            if (column.kind === "subList") {
                const layout = layoutColumns(column.columns);
                const section = sections.length;
                sectionOf[key] = section;
                sections.push({
                    key,
                    recordSize: layout.size,
                    shrinkFloor: column.shrinkFloor,
                    dataProp: `${key}Data`,
                    bytesProp: `${key}Bytes`,
                    columns: Object.keys(column.columns).map((name) => ({
                        name,
                        offset: layout.offsets[name],
                        column: column.columns[name],
                    })),
                });
                subLists.push({ key, column, layout });

                claimOffset(`${key}Ptr`, offset);
                claimOffset(`${key}Count`, offset + 4);
                claimGetter(
                    getterNameOf(`${key}Ptr`),
                    compileGetter(getterNameOf(`${key}Ptr`), u32(), "data", "bytes", rootLayout.size, offset),
                );
                claimGetter(
                    getterNameOf(`${key}Count`),
                    compileGetter(getterNameOf(`${key}Count`), u16(), "data", "bytes", rootLayout.size, offset + 4),
                );
                // The rows of the list that lie inside its section: a reader may
                // hold a buffer whose row is being rewritten, and what the row
                // says must never take it past the section.
                claimGetter(
                    getterNameOf(`${key}Length`),
                    new Function(
                        `return function ${getterNameOf(`${key}Length`)}(index) { const base = index * ${rootLayout.size} + ${offset}; return Math.max(0, Math.min(this.data.getUint16(base + 4, true), this.capacity(${section}) - this.data.getUint32(base, true))); };`,
                    )(),
                );

                for (const subKey of Object.keys(column.columns)) {
                    const subColumn = column.columns[subKey];
                    claimOffset(subKey, layout.offsets[subKey]);
                    claimGetter(
                        getterNameOf(subKey),
                        compileGetter(
                            getterNameOf(subKey),
                            subColumn,
                            `${key}Data`,
                            `${key}Bytes`,
                            layout.size,
                            layout.offsets[subKey],
                        ),
                    );
                    if (subColumn.kind === "coordPair") {
                        coordFactories[subKey] = compileCoordFactory(
                            `${key}Data`,
                            layout.size,
                            layout.offsets[subKey],
                            subColumn.scale,
                        );
                    }
                }
                continue;
            }

            if (column.kind === "text") hasText = true;
            claimOffset(key, offset);
            claimGetter(
                getterNameOf(key),
                compileGetter(getterNameOf(key), column, "data", "bytes", rootLayout.size, offset, "textBytes"),
            );
            if (column.kind === "coordPair") {
                coordFactories[key] = compileCoordFactory("data", rootLayout.size, offset, column.scale);
            }
        }

        const textSection = hasText ? sections.length : -1;
        if (hasText) {
            sectionOf.text = textSection;
            sections.push({
                key: "text",
                recordSize: 1,
                shrinkFloor: root.textShrinkFloor,
                dataProp: null,
                bytesProp: "textBytes",
                columns: [],
            });
        }

        for (const name of Object.keys(opts.indexes ?? {})) {
            const def = opts.indexes![name];
            if (def.kind === "spatial" && !coordFactories[def.column]) {
                throw new BursztynError(`spatialIndex(${def.column}) does not reference a coordPair column`);
            }
        }

        const subWriterDefs: SubWriterDef[] = [];
        for (const { key, column, layout } of subLists) {
            const SubWriter = class extends SubListWriter {
                constructor(db: RealtimeStore, section: number, recordSize: number, bytesProp: string) {
                    super(db, section, recordSize, bytesProp);
                }
            };
            for (const subKey of Object.keys(column.columns)) {
                if (WRITER_RESERVED.has(subKey)) {
                    throw new BursztynError(`column key ${subKey} collides with writer API`);
                }
                (SubWriter.prototype as any)[subKey] = compileSetter(subKey, column.columns[subKey], layout.offsets[subKey]);
                const subColumn = column.columns[subKey];
                if (subColumn.kind === "bitset") {
                    (SubWriter.prototype as any)[`${subKey}All`] = compileBitsetFill(subKey, subColumn, layout.offsets[subKey]);
                }
            }
            subWriterDefs.push({
                key,
                section: sectionOf[key],
                recordSize: layout.size,
                bytesProp: `${key}Bytes`,
                SubWriter,
            });
        }

        const writerLayout: WriterLayout = { recordSize: rootLayout.size, subLists: subWriterDefs };
        const Writer = class extends RecordWriter {
            constructor(db: RealtimeStore) {
                super(db, writerLayout);
            }
        };

        const commitParts: string[] = [];
        for (const { key } of subLists) {
            const ptrOffset = offsets[`${key}Ptr`];
            commitParts.push(
                `this.${key}.flush(); this.scratchData.setUint32(${ptrOffset}, this.${key}.start, true); this.scratchData.setUint16(${ptrOffset + 4}, this.${key}.cursor - this.${key}.start, true); this.${key}.start = this.${key}.cursor;`,
            );
        }
        commitParts.push(
            `if (this.row < this.db.capacity(0)) { this.db.bytes.set(this.scratchBytes, this.row * ${rootLayout.size}); this.row++; } this.scratchBytes.fill(0);`,
        );
        (Writer.prototype as any).commit = new Function(`return function commit() { ${commitParts.join(" ")} };`)();

        for (const key of Object.keys(root.columns)) {
            const column = root.columns[key];
            if (column.kind === "subList") continue;
            if (WRITER_RESERVED.has(key)) throw new BursztynError(`column key ${key} collides with writer API`);
            (Writer.prototype as any)[key] = compileSetter(key, column, rootLayout.offsets[key], textSection, "textBytes");
            if (column.kind === "bitset") {
                (Writer.prototype as any)[`${key}All`] = compileBitsetFill(key, column, rootLayout.offsets[key]);
            }
        }

        this.columns = root.columns;
        this.sections = sections;
        this.recordSizes = sections.map((s) => s.recordSize);
        this.shrinkFloors = sections.map((s) => s.shrinkFloor);
        this.indexes = opts.indexes ?? {};
        this.constants = opts.constants ?? {};
        this.Writer = Writer;
        this.signature = sections
            .map(
                (section) =>
                    `${section.key}#${section.recordSize}{` +
                    section.columns.map((c) => `${c.name}@${c.offset}=${tagOf(c.column)}`).join(",") +
                    "}",
            )
            .join(";");
        this.hash = hashStringToBigint(this.signature);
    }

    /** A buffer with room for `caps` records, one count per section, with nothing in it. */
    allocate(...caps: number[]): SharedArrayBuffer {
        if (caps.length !== this.recordSizes.length) {
            throw new BursztynError(`allocate expects ${this.recordSizes.length} capacities, got ${caps.length}`);
        }
        return RealtimeStore.allocate(this.recordSizes, caps, this.hash);
    }
}

export const defineRealtimeSchema = <C extends Columns>(
    root: StructDef<C>,
    opts: { indexes?: Record<string, IndexDef>; constants?: Constants } = {},
): RealtimeSchema<C> => new RealtimeSchema(root, opts);

/** Puts the schema's generated getters on a store class, leaving the ones it defines itself. */
export const installRecordAccessors = (target: { prototype: object }, schema: RealtimeSchema<any>) => {
    for (const name of Object.keys(schema.getters)) {
        if (name in target.prototype) continue;
        (target.prototype as any)[name] = schema.getters[name];
    }
};

export abstract class RealtimeRecordStore<S extends RealtimeSchema<any> = RealtimeSchema> extends RealtimeStore {
    declare protected data: DataView;
    protected readonly schema: S;
    private _maps: Record<string, Map<unknown, number>> = {};
    private _grids: Record<string, SpatialGrid> = {};
    private _coordFns: Record<string, [(i: number) => number, (i: number) => number]> = {};
    private _writer?: RecordWriter;

    constructor(buffer: SharedArrayBuffer, schema: S) {
        super(schema.recordSizes, schema.shrinkFloors, schema.hash);
        this.schema = schema;
        this.attach(buffer);
    }

    protected onAttach(buffer: SharedArrayBuffer) {
        const sections = this.schema.sections;

        for (let s = 0; s < sections.length; s++) {
            const layout = sections[s];
            const start = this.sectionStart(s);
            const length = this.capacity(s) * layout.recordSize;
            if (layout.dataProp) (this as any)[layout.dataProp] = new DataView(buffer, start, length);
            (this as any)[layout.bytesProp] = new Uint8Array(buffer, start, length);
        }
    }

    private coordFns(column: string) {
        let fns = this._coordFns[column];
        if (!fns) fns = this._coordFns[column] = this.schema.coordFactories[column](this);
        return fns;
    }

    protected buildIndex(name: string) {
        const count = this.count;
        const def = this.schema.indexes[name];

        if (def.kind === "map") {
            const map = new Map<unknown, number>();
            for (let i = 0; i < count; i++) {
                const key = def.keyOf(this, i);
                if (key !== undefined) map.set(key, i);
            }
            this._maps[name] = map;
        } else {
            const [xOf, yOf] = this.coordFns(def.column);

            let rows: Uint32Array | undefined;
            if (def.includes) {
                rows = new Uint32Array(count);
                let kept = 0;
                for (let i = 0; i < count; i++) {
                    if (def.includes(this, i)) rows[kept++] = i;
                }
                rows = rows.subarray(0, kept);
            }

            this._grids[name] = SpatialGrid.build(count, xOf, yOf, rows);
        }
    }

    protected index<K>(name: string): Map<K, number> {
        this.ensureIndex(name);
        return this._maps[name] as Map<K, number>;
    }

    protected findInGrid(name: string, minX: number, minY: number, maxX: number, maxY: number) {
        this.ensureIndex(name);

        const results: number[] = [];
        const def = this.schema.indexes[name] as SpatialIndexDef;
        const [xOf, yOf] = this.coordFns(def.column);
        this._grids[name].query(minX, minY, maxX, maxY, xOf, yOf, results);
        return results;
    }

    beginUpdate(...required: number[]): RecordWriterOf<S> {
        if (required.length !== this.recordSizes.length) {
            throw new BursztynError(`beginUpdate expects ${this.recordSizes.length} counts, got ${required.length}`);
        }

        this.beginWrite(required);
        if (!this._writer) this._writer = new this.schema.Writer(this);
        this._writer.reset();
        return this._writer as RecordWriterOf<S>;
    }

    endUpdate(): SharedArrayBuffer {
        return this.publish(this._writer!.row);
    }

    abortUpdate() {
        this.abandonWrite();
    }
}

type GetterKey<K extends string> = `get${Capitalize<K>}`;

type ColumnReadValue<Col> = Col extends { kind: "num" }
    ? Col extends { sentinel: number }
        ? number | undefined
        : number
    : Col extends { kind: "epochSec" }
      ? Col extends { sentinel: number }
          ? number | undefined
          : number
      : Col extends { kind: "coordPair" }
        ? [number, number]
        : Col extends { kind: "str" }
          ? string
          : Col extends { kind: "text" }
            ? string
            : never;

type ColumnGetterFn<Col> = Col extends { kind: "bitset" }
    ? (index: number, bit: number) => boolean
    : (index: number) => ColumnReadValue<Col>;

type ScalarKeys<C> = { [K in keyof C]: C[K] extends { kind: "subList" } ? never : K }[keyof C] & string;
type SubListKeys<C> = { [K in keyof C]: C[K] extends { kind: "subList" } ? K : never }[keyof C] & string;
type BitsetKeys<C> = { [K in keyof C]: C[K] extends { kind: "bitset" } ? K : never }[keyof C] & string;

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void
    ? I
    : never;

type SubGettersOf<C> = [SubListKeys<C>] extends [never]
    ? unknown
    : UnionToIntersection<
          {
              [K in SubListKeys<C>]: C[K] extends { columns: infer SC }
                  ? { [K2 in keyof SC & string as GetterKey<K2>]: ColumnGetterFn<SC[K2]> }
                  : never;
          }[SubListKeys<C>]
      >;

type StructGetters<C> = {
    [K in ScalarKeys<C> as GetterKey<K>]: ColumnGetterFn<C[K]>;
} & {
    [K in SubListKeys<C> as `get${Capitalize<K>}Ptr`]: (index: number) => number;
} & {
    [K in SubListKeys<C> as `get${Capitalize<K>}Count`]: (index: number) => number;
} & {
    [K in SubListKeys<C> as `get${Capitalize<K>}Length`]: (index: number) => number;
} & SubGettersOf<C>;

/** The getters `installRecordAccessors` puts on a store: declare them with `interface Store extends RecordGetters<typeof schema> {}`. */
export type RecordGetters<S> = S extends RealtimeSchema<infer C> ? StructGetters<C> : never;

type ColumnWriteValue<Col> = Col extends { kind: "num" }
    ? Col extends { sentinel: number }
        ? number | undefined
        : number
    : Col extends { kind: "epochSec" }
      ? Col extends { sentinel: number }
          ? number | undefined
          : number
      : Col extends { kind: "coordPair" }
        ? readonly [number, number]
        : Col extends { kind: "str" }
          ? string
          : Col extends { kind: "text" }
            ? string | Uint8Array
            : never;

type ColumnSetterFn<Col> = Col extends { kind: "bitset" }
    ? (bit: number) => void
    : (value: ColumnWriteValue<Col>) => void;

type StructSetters<C> = {
    [K in ScalarKeys<C>]: ColumnSetterFn<C[K]>;
} & {
    [K in BitsetKeys<C> as `${K}All`]: () => void;
};

type SubWritersOf<C> = {
    [K in SubListKeys<C>]: C[K] extends { columns: infer SC } ? SubListWriter & StructSetters<SC> : never;
};

export type RecordWriterOf<S> = S extends RealtimeSchema<infer C>
    ? RecordWriter & StructSetters<C> & SubWritersOf<C>
    : never;
