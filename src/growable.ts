import type { AnyTypedArray, TypedArrayConstructor } from "./types.ts";

// Inclusive value ranges for the integer typed arrays. Float arrays are absent:
// they accept anything, so a lookup miss means "no range check".
const INTEGER_RANGES: Record<string, [min: number, max: number]> = {
    Int8Array: [-128, 127],
    Uint8Array: [0, 255],
    Uint8ClampedArray: [0, 255],
    Int16Array: [-32768, 32767],
    Uint16Array: [0, 65535],
    Int32Array: [-2147483648, 2147483647],
    Uint32Array: [0, 4294967295],
};

export const rangeOf = (ctor: TypedArrayConstructor): [min: number, max: number] =>
    INTEGER_RANGES[ctor.name] ?? [-Infinity, Infinity];

const INITIAL_CAPACITY = 8;

type Transfer = (this: ArrayBufferLike, newByteLength: number) => ArrayBuffer;

// Growing through `ArrayBuffer.prototype.transfer` detaches the old buffer, so
// its memory goes back the moment the new one exists instead of whenever the
// collector next looks. Which engine that helps was measured, not assumed, on
// four u32 columns of 40 million pushes each:
//
//   JavaScriptCore   copy 1370-1510 MB peak   transfer 1045 MB   same time
//   V8               copy  917 MB peak        transfer 1200 MB   15-30% slower
//
// JavaScriptCore lets the outgrown buffers pile up; V8 already reclaims them
// promptly, and its `transfer` commits the whole zeroed tail up front where a
// fresh allocation leaves untouched pages unmapped. So this is used on Bun
// only, and everything else keeps the copy.
const transfer: Transfer | undefined =
    typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
        ? (ArrayBuffer.prototype as { transfer?: Transfer }).transfer
        : undefined;

/**
 * `data` with room for `capacity` elements, keeping the first `used`.
 *
 * `detach` says nobody outside the buffer holds a view of it. A view handed out
 * through `view` has to stay readable after a later push — that is what it did
 * when growing always copied — so a buffer that has been looked at grows by
 * copy once, and is private again afterwards.
 */
const regrow = <T extends AnyTypedArray>(data: T, used: number, capacity: number, detach: boolean): T => {
    const ctor = data.constructor as unknown as { new (source: number | ArrayBufferLike): T };

    if (detach && transfer !== undefined) {
        return new ctor(transfer.call(data.buffer, capacity * data.BYTES_PER_ELEMENT));
    }

    const next = new ctor(capacity);
    (next as Uint8Array).set(data.subarray(0, used) as Uint8Array);
    return next;
};

// Doubling for a push; exactly what was asked for when a bulk append needs more
// than that. A column filled through one `setFrom` used to be rounded up to the
// next power of two above its size — up to twice the memory, for nothing.
const nextCapacity = (current: number, needed: number): number =>
    Math.max(needed, current === 0 ? INITIAL_CAPACITY : current * 2);

/**
 * An append-only typed array that grows geometrically.
 *
 * Builders used to accumulate into a plain `number[]` and convert once at
 * `finalize()`. That costs ~8 bytes per element plus array overhead while
 * building — and doubles at the conversion, since the source array is still
 * live. Writing straight into the destination type means a Uint8Array column
 * costs one byte per element the whole way through, with no final copy.
 *
 * Values are range-checked on the way in, so an overflow throws at the `push`
 * that caused it instead of at `build()`.
 *
 * One class serves every element type, so the store in `push` sees as many
 * typed-array shapes as the schema has numeric kinds. JavaScriptCore degrades
 * gently with that (about 3 ns → 7 ns per push from one kind to six); V8 stays
 * flat to four kinds and goes megamorphic at five, where a push costs roughly
 * ten times what it did. The alternatives were measured and rejected: a class
 * per kind does not help, because V8 keys type feedback on the closure's
 * creation site rather than the closure, and both a `DataView` switch and a
 * hand-written subclass per kind cost the common case on JavaScriptCore two
 * to three times over to make the rare case on V8 four times better.
 */
export class NumberBuffer {
    private data: AnyTypedArray;
    private len = 0;
    /** A view of the current buffer has been handed out; see `regrow`. */
    private exposed = false;
    private readonly min: number;
    private readonly max: number;

    constructor(
        private readonly ctor: TypedArrayConstructor,
        private readonly label: string,
        capacity = 0,
    ) {
        this.data = new ctor(capacity) as AnyTypedArray;
        const [min, max] = rangeOf(ctor);
        this.min = min;
        this.max = max;
    }

    get length(): number {
        return this.len;
    }

    /** A live view of the elements written so far. Not a copy. */
    get view(): AnyTypedArray {
        this.exposed = true;
        return this.data.subarray(0, this.len) as AnyTypedArray;
    }

    private grow(needed: number) {
        this.data = regrow(this.data, this.len, nextCapacity(this.data.length, needed), !this.exposed);
        this.exposed = false;
    }

    reserve(extra: number) {
        const needed = this.len + extra;
        if (needed > this.data.length) this.grow(needed);
    }

    push(value: number) {
        if (value < this.min || value > this.max) this.reject(value);
        if (this.len === this.data.length) this.grow(this.len + 1);
        (this.data as Uint8Array)[this.len++] = value;
    }

    /** Bulk append. One capacity check for the whole run instead of one per value. */
    pushMany(values: ArrayLike<number>) {
        const count = values.length;
        if (count === 0) return;
        this.reserve(count);

        // Two cases make the per-value range check provably redundant: a float
        // target accepts everything, and a source already of the target type has
        // been through this exact range once. Both hand the copy to the engine's
        // native `set` instead of walking the values in JS.
        if (this.min === -Infinity || values instanceof this.ctor) {
            (this.data as Uint8Array).set(values as ArrayLike<number> & Uint8Array, this.len);
            this.len += count;
            return;
        }

        const data = this.data as Uint8Array;
        const { min, max } = this;
        let at = this.len;

        for (let i = 0; i < count; i++) {
            const value = values[i];
            if (value < min || value > max) {
                this.len = at;
                this.reject(value);
            }
            data[at++] = value;
        }

        this.len = at;
    }

    /**
     * Append a value the caller has already checked — an enum member or a
     * flag mask, which is in range by construction. Skips the range test
     * `push` repeats. A separate method rather than a flag on the buffer, so
     * `push` itself stays exactly what every plain column runs.
     */
    pushUnchecked(value: number) {
        if (this.len === this.data.length) this.grow(this.len + 1);
        (this.data as Uint8Array)[this.len++] = value;
    }

    /** `pushMany` for values the caller has already checked: one native copy. */
    pushManyUnchecked(values: ArrayLike<number>) {
        const count = values.length;
        if (count === 0) return;
        this.reserve(count);
        (this.data as Uint8Array).set(values as ArrayLike<number> & Uint8Array, this.len);
        this.len += count;
    }

    /**
     * Append exactly `count` values, padding a short source with zeroes — one
     * stride of a multi-column entry. `reserve` covers the whole stride, so the
     * per-value capacity test `push` would repeat is gone.
     */
    pushStride(values: ArrayLike<number>, count: number) {
        this.reserve(count);

        const data = this.data as Uint8Array;
        const { min, max } = this;
        let at = this.len;

        for (let s = 0; s < count; s++) {
            const value = values[s] ?? 0;
            if (value < min || value > max) {
                this.len = at;
                this.reject(value);
            }
            data[at++] = value;
        }

        this.len = at;
    }

    clear() {
        this.len = 0;
    }

    private reject(value: number): never {
        throw new RangeError(
            `${this.label}: value ${value} at index ${this.len} does not fit ${this.ctor.name} ` +
                `[${this.min}, ${this.max}]`,
        );
    }
}

/**
 * The same growth strategy for u32 lists that never need a range check —
 * offsets, section pointers, hash table columns. Skipping the bounds test is
 * worth it on the paths that push once per entry of an index.
 */
export class U32Buffer {
    private data: Uint32Array;
    private len = 0;
    private exposed = false;

    constructor(capacity = 0) {
        this.data = new Uint32Array(capacity);
    }

    get length(): number {
        return this.len;
    }

    get view(): Uint32Array {
        this.exposed = true;
        return this.data.subarray(0, this.len);
    }

    at(index: number): number {
        return this.data[index];
    }

    /** Overwrite an element already pushed. */
    set(index: number, value: number) {
        this.data[index] = value;
    }

    last(): number {
        return this.len === 0 ? -1 : this.data[this.len - 1];
    }

    push(value: number) {
        if (this.len === this.data.length) this.grow();
        this.data[this.len++] = value;
    }

    private grow() {
        this.data = regrow(this.data, this.len, nextCapacity(this.data.length, this.len + 1), !this.exposed);
        this.exposed = false;
    }
}
