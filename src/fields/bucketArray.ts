import type { AnyTypedArray, BuilderContext, Field, FieldSection, NamedSection, ReaderContext } from "../types.ts";
import { NumberBuffer, U32Buffer } from "../growable.ts";
import type { StringInterner } from "../strings.ts";
import {
    ColumnStore,
    columnsSignature,
    namedColumnSections,
    namedSectionOf,
    readColumns,
    type ValueCheck,
    type Columns,
    type ColumnSpec,
    type ColumnView,
    type ColumnWriteValue,
} from "../columns.ts";

export class BucketArrayBuilder<S extends ColumnSpec> {
    // The single column is held directly instead of through ColumnStore:
    // routing every value through `store.push({ data: value })` allocated a
    // wrapper object per item, on the path that runs once per element written.
    protected readonly store: NumberBuffer | U32Buffer;
    protected readonly stride: number;
    protected readonly ptrBuf = new U32Buffer();

    constructor(
        private readonly spec: S,
        private readonly strings: StringInterner,
        label = "data",
    ) {
        this.store = spec.kind === "num" ? new NumberBuffer(spec.ctor, label) : new U32Buffer();
        this.stride = spec.kind === "num" ? spec.stride : 1;
        this.ptrBuf.push(0);

        // An enum or flags column is written by a class of its own, so this
        // one's `push` and `addBucket` never see a second kind of builder.
        // Sharing them — a check branch here, or an own `push` on checked
        // instances — made plain bucket writes 20–60% slower on both engines
        // in any process that also wrote an enum column.
        if (new.target === BucketArrayBuilder && checkOf(spec)) {
            return new CheckedBucketArrayBuilder(spec, strings, label);
        }
    }

    get ptr(): Uint32Array {
        return this.ptrBuf.view;
    }

    get values(): AnyTypedArray {
        return this.store.view;
    }

    push(value: ColumnWriteValue<S>) {
        if (this.spec.kind !== "num") {
            (this.store as U32Buffer).push(this.strings.add((value as string) ?? ""));
            return;
        }

        const store = this.store as NumberBuffer;
        if (this.stride === 1) {
            store.push(value as number);
            return;
        }

        store.pushStride(value as ArrayLike<number>, this.stride);
    }

    endBucket() {
        this.ptrBuf.push(this.store.length / this.stride);
    }

    get bucketCount(): number {
        return this.ptrBuf.length - 1;
    }

    addBucket(values: ArrayLike<ColumnWriteValue<S>>) {
        for (let i = 0; i < values.length; i++) this.push(values[i]);
        this.endBucket();
    }

    finalize() {
        return { ptr: this.ptrBuf.view, data: this.store.view };
    }
}

/** The check an enum or flags column of stride 1 carries; undefined for any other column. */
export const checkOf = (spec: ColumnSpec): ValueCheck | undefined =>
    spec.kind === "num" && spec.stride === 1 ? spec.check : undefined;

/** A bucket column of enum values or flag masks: every value checked on the way in. */
class CheckedBucketArrayBuilder<S extends ColumnSpec> extends BucketArrayBuilder<S> {
    private readonly check: ValueCheck;

    constructor(
        spec: S,
        strings: StringInterner,
        private readonly label: string,
    ) {
        super(spec, strings, label);
        this.check = checkOf(spec)!;
    }

    override push(value: ColumnWriteValue<S>) {
        const store = this.store as NumberBuffer;
        if (!this.check.accepts(value as number)) this.check.refuse(this.label, value as number, store.length);
        store.pushUnchecked((value as number) >>> 0);
    }

    override addBucket(values: ArrayLike<ColumnWriteValue<S>>) {
        for (let i = 0; i < values.length; i++) this.push(values[i]);
        this.endBucket();
    }
}

/**
 * A bucket is read in place: `slice(i)` is a view of it, and `ptr` / `data` are
 * there for a loop that would rather not create one. There is deliberately no
 * per-item accessor — one that resolved strings and unpacked strides for the
 * caller was the slowest way to walk a bucket, and the views already say it all.
 */
export class BucketArrayReader<S extends ColumnSpec> {
    private readonly stride: number;

    constructor(
        public readonly ptr: Uint32Array,
        public readonly data: ColumnView<S>,
        spec: S,
    ) {
        this.stride = spec.kind === "num" ? spec.stride : 1;
    }

    get bucketCount(): number {
        return this.ptr.length - 1;
    }

    range(bucketIdx: number): { start: number; end: number } {
        return { start: this.ptr[bucketIdx], end: this.ptr[bucketIdx + 1] };
    }

    bucketLength(bucketIdx: number): number {
        return this.ptr[bucketIdx + 1] - this.ptr[bucketIdx];
    }

    slice(bucketIdx: number): ColumnView<S> {
        const stride = this.stride;
        const data = this.data as AnyTypedArray;
        const start = this.ptr[bucketIdx] * stride;
        const end = this.ptr[bucketIdx + 1] * stride;
        return data.subarray(start, end) as ColumnView<S>;
    }
}

class BucketArrayField<S extends ColumnSpec> implements Field<BucketArrayBuilder<S>, BucketArrayReader<S>> {
    sectionCount = 2;
    constructor(readonly spec: S) {}
    signature() {
        return `bucketArray:${this.spec.tag}`;
    }
    namedSections(): NamedSection[] {
        return namedSectionOf(this.spec, 1);
    }
    createBuilder(ctx: BuilderContext) {
        return new BucketArrayBuilder(this.spec, ctx.strings, ctx.name ?? "data");
    }
    finalize(builder: BucketArrayBuilder<S>): FieldSection[] {
        const { ptr, data } = builder.finalize();
        return [{ data: ptr }, { data }];
    }
    createReader(ctx: ReaderContext): BucketArrayReader<S> {
        const ptr = ctx.view(0, Uint32Array);
        const data =
            this.spec.kind === "num"
                ? (ctx.view(1, this.spec.ctor as any) as ColumnView<S>)
                : (ctx.view(1, Uint32Array) as ColumnView<S>);
        return new BucketArrayReader(ptr, data, this.spec);
    }
}

export const bucketArray = <S extends ColumnSpec>(spec: S) => new BucketArrayField(spec);

export class MultiBucketArrayBuilder<C extends Columns> {
    private store: ColumnStore<C>;
    private readonly ptrBuf = new U32Buffer();

    constructor(columns: C, strings: StringInterner, label?: string) {
        this.store = new ColumnStore(columns, strings, label);
        this.ptrBuf.push(0);
    }

    get ptr(): Uint32Array {
        return this.ptrBuf.view;
    }

    push(item: { [K in keyof C]: ColumnWriteValue<C[K]> }) {
        this.store.push(item);
    }

    endBucket() {
        this.ptrBuf.push(this.store.itemCount());
    }

    get bucketCount(): number {
        return this.ptrBuf.length - 1;
    }

    get buffers(): { readonly [K in keyof C]: AnyTypedArray } {
        return this.store.buffers;
    }

    addBucket(items: { [K in keyof C]: ColumnWriteValue<C[K]> }[]) {
        for (const item of items) this.push(item);
        this.endBucket();
    }

    finalize() {
        return {
            ptr: this.ptrBuf.view,
            columns: this.store.finalize(),
        };
    }
}

export type MultiBucketArrayReader<C extends Columns> = MultiBucketBase<C> & {
    readonly [K in keyof C]: ColumnView<C[K]>;
};

interface MultiBucketBase<C extends Columns> {
    readonly ptr: Uint32Array;
    readonly bucketCount: number;
    range(bucketIdx: number): { start: number; end: number };
    bucketLength(bucketIdx: number): number;
}

class MultiBucketArrayField<C extends Columns> implements Field<
    MultiBucketArrayBuilder<C>,
    MultiBucketArrayReader<C>
> {
    readonly sectionCount: number;

    constructor(readonly columns: C) {
        this.sectionCount = 1 + Object.keys(columns).length;
    }
    signature() {
        return `multiBucketArray:${columnsSignature(this.columns)}`;
    }
    namedSections(): NamedSection[] {
        return namedColumnSections(this.columns, 1);
    }
    createBuilder(ctx: BuilderContext) {
        return new MultiBucketArrayBuilder(this.columns, ctx.strings, ctx.name);
    }
    finalize(builder: MultiBucketArrayBuilder<C>): FieldSection[] {
        const { ptr, columns } = builder.finalize();
        return [{ data: ptr }, ...columns.map((data) => ({ data }))];
    }
    createReader(ctx: ReaderContext): MultiBucketArrayReader<C> {
        const ptr = ctx.view(0, Uint32Array);
        const cols = readColumns(this.columns, ctx, 1) as Record<string, AnyTypedArray>;

        const base: MultiBucketBase<C> = {
            ptr,
            get bucketCount() {
                return ptr.length - 1;
            },
            range(bucketIdx) {
                return { start: ptr[bucketIdx], end: ptr[bucketIdx + 1] };
            },
            bucketLength(bucketIdx) {
                return ptr[bucketIdx + 1] - ptr[bucketIdx];
            },
        };
        return Object.assign(base, cols) as MultiBucketArrayReader<C>;
    }
}

export const multiBucketArray = <C extends Columns>(columns: C) => new MultiBucketArrayField(columns);
