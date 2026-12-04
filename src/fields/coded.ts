// Integer columns stored entropy-coded instead of raw. They give up the zero-copy
// read — a reader decodes its section into a fresh typed array — for a section a
// fraction of the size, which is the trade for snapshots that are archived or
// sent over the network rather than mapped into memory. chunkedArray() splits
// the column into chunks that decode on their own and sit back to back, so a
// run of chunks is one contiguous byte range (see openRangedSnapshot).
import type { BuilderContext, Field, FieldSection, ReaderContext } from "../types.ts";
import { decodeInt32, encodeIntegers } from "../coder.ts";
import { BursztynError, FormatError } from "../errors.ts";
import { NumberBuffer, U32Buffer } from "../growable.ts";
import { NumArrayBuilder } from "./flat.ts";

export type IntegerArrayConstructor =
    | Int8ArrayConstructor
    | Uint8ArrayConstructor
    | Int16ArrayConstructor
    | Uint16ArrayConstructor
    | Int32ArrayConstructor
    | Uint32ArrayConstructor;

export interface CodedOptions {
    /** Code each value as the difference from the one before — for sorted or slowly changing columns. */
    delta?: boolean;
}

const INTEGER_ARRAYS = new Set([
    "Int8Array",
    "Uint8Array",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
]);

const codedSignature = (kind: "coded" | "chunked", ctor: IntegerArrayConstructor, delta: boolean): string => {
    if (!INTEGER_ARRAYS.has(ctor.name)) {
        throw new BursztynError(
            `${kind}Array() codes integer arrays only, not ${ctor.name}. Use numArray() for it.`,
        );
    }
    return `${kind}:${ctor.name}${delta ? ":delta" : ""}`;
};

// A coded column is 32 bits wide at most, so it decodes into an Int32Array: a
// 32-bit column then *is* that buffer, and a narrower one is a native copy out
// of it. Decoding into a Float64Array and converting, as this did, held eight
// bytes a value for the length of a pass that existed only to throw them away.
const decodeAs = <T>(
    ctor: { new (source: ArrayLike<number> | ArrayBufferLike): T; BYTES_PER_ELEMENT?: number },
    data: Uint8Array,
    delta: boolean,
): T => {
    const values = decodeInt32(data, delta);
    return ctor.BYTES_PER_ELEMENT === 4 ? new ctor(values.buffer) : new ctor(values);
};

class CodedArrayField<TA extends IntegerArrayConstructor> implements Field<
    NumArrayBuilder,
    InstanceType<TA>
> {
    sectionCount = 1;
    private readonly delta: boolean;
    private readonly tag: string;

    constructor(
        public readonly ctor: TA,
        options: CodedOptions,
    ) {
        this.delta = options.delta ?? false;
        this.tag = codedSignature("coded", ctor, this.delta);
    }
    signature() {
        return this.tag;
    }
    createBuilder(ctx: BuilderContext) {
        return new NumArrayBuilder(this.ctor, ctx.name ?? this.ctor.name);
    }
    finalize(builder: NumArrayBuilder): FieldSection[] {
        return [{ data: encodeIntegers(builder.finalize() as ArrayLike<number>, this.delta) }];
    }
    createReader(ctx: ReaderContext): InstanceType<TA> {
        return decodeAs<InstanceType<TA>>(this.ctor as any, ctx.sections[0], this.delta);
    }
}

export const codedArray = <TA extends IntegerArrayConstructor>(ctor: TA, options: CodedOptions = {}) =>
    new CodedArrayField(ctor, options);

export class ChunkedArrayBuilder {
    private readonly current: NumberBuffer;
    private readonly offsets = new U32Buffer();
    private readonly chunks: Uint8Array[] = [];
    private byteLength = 0;

    constructor(
        ctor: IntegerArrayConstructor,
        private readonly delta: boolean,
        label: string,
    ) {
        this.current = new NumberBuffer(ctor, label);
        this.offsets.push(0);
    }

    push(value: number) {
        this.current.push(value);
    }

    pushMany(values: ArrayLike<number>) {
        this.current.pushMany(values);
    }

    /** Closes the chunk being written — an empty one too, so chunk numbers stay positions. */
    endChunk() {
        const encoded = encodeIntegers(this.current.view as ArrayLike<number>, this.delta);
        this.chunks.push(encoded);
        this.byteLength += encoded.byteLength;
        this.offsets.push(this.byteLength);
        this.current.clear();
    }

    addChunk(values: ArrayLike<number>) {
        this.pushMany(values);
        this.endChunk();
    }

    get chunkCount(): number {
        return this.chunks.length;
    }

    finalize(name = "chunkedArray"): { offsets: Uint32Array; data: Uint8Array } {
        if (this.current.length > 0) {
            throw new BursztynError(
                `"${name}" has ${this.current.length} values after its last endChunk() — close the chunk.`,
            );
        }
        const data = new Uint8Array(this.byteLength);
        for (let i = 0, offset = 0; i < this.chunks.length; offset += this.chunks[i].byteLength, i++) {
            data.set(this.chunks[i], offset);
        }
        return { offsets: this.offsets.view, data };
    }
}

export class ChunkedArrayReader<T> {
    constructor(
        /** Byte offset of every chunk in the data section, plus its end. */
        public readonly offsets: Uint32Array,
        private readonly data: Uint8Array,
        private readonly ctor: new (values: ArrayLike<number>) => T,
        private readonly delta: boolean,
        /** Where `data` starts in the data section — non-zero when only some chunks were fetched. */
        private readonly dataStart = 0,
    ) {}

    get chunkCount(): number {
        return this.offsets.length - 1;
    }

    /** The bytes chunks `from` to `to` (exclusive) take in the data section. */
    byteRange(from: number, to = from + 1): { offset: number; length: number } {
        return { offset: this.offsets[from], length: this.offsets[to] - this.offsets[from] };
    }

    chunk(index: number): T {
        if (index < 0 || index >= this.chunkCount) {
            throw new RangeError(`Chunk ${index} does not exist; there are ${this.chunkCount}.`);
        }
        const start = this.offsets[index] - this.dataStart;
        const end = this.offsets[index + 1] - this.dataStart;
        if (start < 0 || end > this.data.byteLength) {
            throw new FormatError(
                `Chunk ${index} was not fetched — ask chunks() for a range that covers it.`,
            );
        }
        return decodeAs<T>(this.ctor as any, this.data.subarray(start, end), this.delta);
    }
}

export class ChunkedArrayField<TA extends IntegerArrayConstructor> implements Field<
    ChunkedArrayBuilder,
    ChunkedArrayReader<InstanceType<TA>>
> {
    sectionCount = 2;
    readonly delta: boolean;
    private readonly tag: string;

    constructor(
        public readonly ctor: TA,
        options: CodedOptions,
    ) {
        this.delta = options.delta ?? false;
        this.tag = codedSignature("chunked", ctor, this.delta);
    }
    signature() {
        return this.tag;
    }
    createBuilder(ctx: BuilderContext) {
        return new ChunkedArrayBuilder(this.ctor, this.delta, ctx.name ?? this.ctor.name);
    }
    finalize(builder: ChunkedArrayBuilder, name?: string): FieldSection[] {
        const { offsets, data } = builder.finalize(name);
        return [{ data: offsets }, { data }];
    }
    createReader(ctx: ReaderContext): ChunkedArrayReader<InstanceType<TA>> {
        return this.readerOf(ctx.view(0, Uint32Array), ctx.sections[1]);
    }
    readerOf(offsets: Uint32Array, data: Uint8Array, dataStart = 0): ChunkedArrayReader<InstanceType<TA>> {
        return new ChunkedArrayReader(offsets, data, this.ctor as any, this.delta, dataStart);
    }
}

export const chunkedArray = <TA extends IntegerArrayConstructor>(ctor: TA, options: CodedOptions = {}) =>
    new ChunkedArrayField(ctor, options);
