import type { StringInterner, StringReader } from "./strings.ts";

export type AnyTypedArray =
    | Int8Array
    | Uint8Array
    | Uint8ClampedArray
    | Int16Array
    | Uint16Array
    | Int32Array
    | Uint32Array
    | Float32Array
    | Float64Array
    | BigInt64Array
    | BigUint64Array;

export type TypedArrayConstructor =
    | Int8ArrayConstructor
    | Uint8ArrayConstructor
    | Uint8ClampedArrayConstructor
    | Int16ArrayConstructor
    | Uint16ArrayConstructor
    | Int32ArrayConstructor
    | Uint32ArrayConstructor
    | Float32ArrayConstructor
    | Float64ArrayConstructor;

export interface FieldSection {
    data: AnyTypedArray;
}

export interface Field<Builder = unknown, Reader = unknown> {
    readonly sectionCount: number;
    signature(): string;
    createBuilder(ctx: BuilderContext): Builder;
    finalize(builder: Builder, name?: string): FieldSection[];
    createReader(ctx: ReaderContext): Reader;
    /**
     * The sections that hold enum or flag values, whose numbers a migration
     * can move by member name without touching the rest of the field.
     */
    namedSections?(): NamedSection[];
}

/** One section of enum values (`enum`) or bitmasks over named flags (`flags`). */
export interface NamedSection {
    section: number;
    /** The column within a multi-column field; "" for a field with one. */
    column: string;
    kind: "enum" | "flags";
    /** `[name, value]` for an enum, `[name, bit]` for flags — sorted by the number. */
    members: readonly (readonly [name: string, value: number])[];
    ctor: Uint8ArrayConstructor | Uint16ArrayConstructor | Uint32ArrayConstructor;
}

export interface BuilderContext {
    strings: StringInterner;
    /** The field being built. Used to name the field in range errors. */
    name?: string;
}

export interface ReaderContext {
    sections: Uint8Array[];
    view<T extends AnyTypedArray>(
        sectionIndex: number,
        ctor: {
            new (buffer: ArrayBufferLike, byteOffset: number, length: number): T;
            BYTES_PER_ELEMENT: number;
        },
    ): T;
    strings: StringReader;
    resolve<T>(name: string): T;
}

export type ReaderOf<F> = F extends Field<any, infer R> ? R : never;
export type BuilderOf<F> = F extends Field<infer B, any> ? B : never;

export type SchemaShape = Record<string, Field<any, any>>;

export type Builders<S extends SchemaShape> = {
    [K in keyof S]: S[K] extends Field<infer B, any> ? B : never;
};

export type Readers<S extends SchemaShape> = {
    [K in keyof S]: S[K] extends Field<any, infer R> ? R : never;
};

export type SnapshotSource = Uint8Array | ArrayBuffer | SharedArrayBuffer;

/**
 * A value a schema hands to the code generated from it in another language,
 * next to the layout: a number, a flag, a string, or an enum as an object of
 * numbers. It is the one place such a value is written down.
 */
export type ConstantValue = number | boolean | string | Readonly<Record<string, string | number>>;
export type Constants = Readonly<Record<string, ConstantValue>>;

export type NoInference<T> = [T][T extends any ? 0 : never];
