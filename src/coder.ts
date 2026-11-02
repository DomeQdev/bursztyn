// The entropy coder behind codedArray() and chunkedArray(). Values are zigzagged
// (optionally as deltas), split into a symbol and raw extra bits — values below
// 16 are a symbol each, larger ones a symbol per half power of two — and the
// symbols go through a static rANS with one 12-bit frequency table per stream.
// On real telemetry this lands within a few tenths of a percent of each
// column's order-0 entropy, where a plain varint costs a whole byte minimum.
import { FormatError } from "./errors.ts";

const SCALE_BITS = 12;
const SCALE = 1 << SCALE_BITS;
const STATE_LOW = 1 << 23;
const DIRECT_SYMBOLS = 16;
// Two symbols per power of two up to 2^52, so any safe integer has a symbol.
const SYMBOLS = DIRECT_SYMBOLS + 2 * 49;
// Extra bits leave in pieces small enough that the bit buffer stays an exact
// float: a 52-bit value at once would overflow it.
const EXTRA_PIECE_BITS = 24;

const BASE = new Float64Array(SYMBOLS);
const EXTRA_BITS = new Uint8Array(SYMBOLS);
for (let symbol = 0; symbol < SYMBOLS; symbol++) {
    if (symbol < DIRECT_SYMBOLS) {
        BASE[symbol] = symbol;
        continue;
    }
    const magnitude = 4 + ((symbol - DIRECT_SYMBOLS) >> 1);
    BASE[symbol] = 2 ** magnitude + ((symbol - DIRECT_SYMBOLS) & 1) * 2 ** (magnitude - 1);
    EXTRA_BITS[symbol] = magnitude - 1;
}

const zigzag = (value: number): number => (value < 0 ? -value * 2 - 1 : value * 2);
const unzigzag = (value: number): number => (value % 2 === 1 ? -(value + 1) / 2 : value / 2);

class ByteSink {
    private data = new Uint8Array(256);
    length = 0;

    private reserve(extra: number) {
        if (this.length + extra <= this.data.length) return;
        let capacity = this.data.length * 2;
        while (capacity < this.length + extra) capacity *= 2;
        const next = new Uint8Array(capacity);
        next.set(this.data.subarray(0, this.length));
        this.data = next;
    }

    u8(value: number) {
        this.reserve(1);
        this.data[this.length++] = value;
    }

    varint(value: number) {
        this.reserve(8);
        while (value >= 128) {
            this.data[this.length++] = (value % 128) + 128;
            value = Math.floor(value / 128);
        }
        this.data[this.length++] = value;
    }

    finish(): Uint8Array {
        return this.data.slice(0, this.length);
    }
}

class ByteSource {
    position = 0;
    constructor(private readonly data: Uint8Array) {}

    u8(): number {
        if (this.position >= this.data.length) {
            throw new FormatError("Coded section ended early — the snapshot is truncated or not coded.");
        }
        return this.data[this.position++];
    }

    varint(): number {
        let value = 0;
        let scale = 1;
        let byte: number;
        do {
            byte = this.u8();
            value += (byte & 127) * scale;
            scale *= 128;
        } while (byte >= 128);
        return value;
    }
}

export const encodeIntegers = (values: ArrayLike<number>, delta: boolean): Uint8Array => {
    const sink = new ByteSink();
    const count = values.length;
    sink.varint(count);
    if (count === 0) return sink.finish();

    const coded = new Float64Array(count);
    const symbols = new Uint8Array(count);
    const counts = new Float64Array(SYMBOLS);
    for (let i = 0, previous = 0; i < count; i++) {
        const value = zigzag(delta ? values[i] - previous : values[i]);
        previous = values[i];
        if (!Number.isSafeInteger(values[i]) || !Number.isSafeInteger(value)) {
            throw new RangeError(`Cannot code ${values[i]}: only integers are coded.`);
        }
        coded[i] = value;
        if (value < DIRECT_SYMBOLS) {
            symbols[i] = value;
        } else {
            const high = Math.floor(value / 2 ** 32);
            const magnitude = high > 0 ? 63 - Math.clz32(high) : 31 - Math.clz32(value);
            symbols[i] =
                DIRECT_SYMBOLS + (magnitude - 4) * 2 + (Math.floor(value / 2 ** (magnitude - 1)) % 2);
        }
        counts[symbols[i]]++;
    }

    const frequencies = new Uint32Array(SYMBOLS);
    let total = 0;
    let used = 0;
    for (let symbol = 0; symbol < SYMBOLS; symbol++) {
        if (counts[symbol] === 0) continue;
        frequencies[symbol] = Math.max(1, Math.round((counts[symbol] * SCALE) / count));
        total += frequencies[symbol];
        used++;
    }
    // Rounding leaves the table a little off SCALE; the most frequent symbol
    // absorbs the difference, where it costs the least.
    while (total !== SCALE) {
        let largest = 0;
        for (let symbol = 1; symbol < SYMBOLS; symbol++) {
            if (frequencies[symbol] > frequencies[largest]) largest = symbol;
        }
        const step = total > SCALE ? Math.max(SCALE - total, 1 - frequencies[largest]) : SCALE - total;
        frequencies[largest] += step;
        total += step;
    }

    sink.varint(used);
    const starts = new Uint32Array(SYMBOLS);
    for (let symbol = 0, start = 0; symbol < SYMBOLS; symbol++) {
        starts[symbol] = start;
        start += frequencies[symbol];
        if (frequencies[symbol] === 0) continue;
        sink.u8(symbol);
        sink.varint(frequencies[symbol]);
    }

    // A single symbol needs no state: the table alone says what every value is.
    if (used > 1) {
        // rANS encodes backwards so that it decodes forwards.
        const reversed: number[] = [];
        let state = STATE_LOW;
        for (let i = count - 1; i >= 0; i--) {
            const frequency = frequencies[symbols[i]];
            const limit = ((STATE_LOW >>> SCALE_BITS) << 8) * frequency;
            while (state >= limit) {
                reversed.push(state & 255);
                state >>>= 8;
            }
            state = Math.floor(state / frequency) * SCALE + (state % frequency) + starts[symbols[i]];
        }
        sink.varint(reversed.length + 4);
        for (let i = 0; i < 4; i++) sink.u8((state >>> (i * 8)) & 255);
        for (let i = reversed.length - 1; i >= 0; i--) sink.u8(reversed[i]);
    }

    let pending = 0;
    let bits = 0;
    for (let i = 0; i < count; i++) {
        let extra = coded[i] - BASE[symbols[i]];
        for (let width = EXTRA_BITS[symbols[i]]; width > 0; ) {
            const piece = Math.min(width, EXTRA_PIECE_BITS);
            pending += (extra % 2 ** piece) * 2 ** bits;
            extra = Math.floor(extra / 2 ** piece);
            bits += piece;
            width -= piece;
            while (bits >= 8) {
                sink.u8(pending % 256);
                pending = Math.floor(pending / 256);
                bits -= 8;
            }
        }
    }
    if (bits > 0) sink.u8(pending);

    return sink.finish();
};

export const decodeIntegers = (data: Uint8Array, delta: boolean): Float64Array => {
    const source = new ByteSource(data);
    const count = source.varint();
    const values = new Float64Array(count);
    if (count === 0) return values;

    const used = source.varint();
    const frequencies = new Uint32Array(SYMBOLS);
    const starts = new Uint32Array(SYMBOLS);
    const slots = new Uint8Array(SCALE);
    for (let i = 0, start = 0; i < used; i++) {
        const symbol = source.u8();
        frequencies[symbol] = source.varint();
        starts[symbol] = start;
        slots.fill(symbol, start, start + frequencies[symbol]);
        start += frequencies[symbol];
    }

    const symbols = new Uint8Array(count);
    if (used === 1) {
        symbols.fill(slots[0]);
    } else {
        const length = source.varint();
        const stream = data.subarray(source.position, source.position + length);
        source.position += length;
        let state = (stream[0] | (stream[1] << 8) | (stream[2] << 16) | (stream[3] << 24)) >>> 0;
        let position = 4;
        for (let i = 0; i < count; i++) {
            const slot = state & (SCALE - 1);
            const symbol = slots[slot];
            symbols[i] = symbol;
            state = frequencies[symbol] * (state >>> SCALE_BITS) + slot - starts[symbol];
            while (state < STATE_LOW) state = (state << 8) | stream[position++];
        }
    }

    let pending = 0;
    let bits = 0;
    for (let i = 0, previous = 0; i < count; i++) {
        let value = BASE[symbols[i]];
        for (let width = EXTRA_BITS[symbols[i]], scale = 1; width > 0; ) {
            const piece = Math.min(width, EXTRA_PIECE_BITS);
            while (bits < piece) {
                pending += source.u8() * 2 ** bits;
                bits += 8;
            }
            const extra = pending % 2 ** piece;
            pending = (pending - extra) / 2 ** piece;
            bits -= piece;
            width -= piece;
            value += extra * scale;
            scale *= 2 ** piece;
        }
        values[i] = delta ? previous + unzigzag(value) : unzigzag(value);
        previous = values[i];
    }

    return values;
};
