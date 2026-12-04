// The entropy coder behind codedArray() and chunkedArray(). Values are zigzagged
// (optionally as deltas), split into a symbol and raw extra bits — values below
// 16 are a symbol each, larger ones a symbol per half power of two — and the
// symbols go through a static rANS with one 12-bit frequency table per stream.
// On real telemetry this lands within a few tenths of a percent of each
// column's order-0 entropy, where a plain varint costs a whole byte minimum.
//
// The layout of a coded section, which nothing here is free to change:
//
//   varint  count
//   varint  symbols in use, then (u8 symbol, varint frequency) for each
//   varint  rANS length, 4 bytes of final state, the rANS bytes   (if > 1 symbol)
//   the extra bits of every value, packed from the low bit up
//
// Both directions run once per value of a column, so both keep to 32-bit
// integer arithmetic for as long as a value allows. A zigzagged value under
// 2^31 — every value of an 8- or 16-bit column, and all but pathological 32-bit
// ones — never touches a float; only what is left takes the general path, which
// is the arithmetic this file started with.
import { FormatError } from "./errors.ts";

const SCALE_BITS = 12;
const SCALE = 1 << SCALE_BITS;
const STATE_LOW = 1 << 23;
const DIRECT_SYMBOLS = 16;
// Two symbols per power of two up to 2^52, so any safe integer has a symbol.
const SYMBOLS = DIRECT_SYMBOLS + 2 * 49;
// Extra bits move in pieces small enough for a 32-bit accumulator that holds up
// to seven bits it has not flushed yet.
const EXTRA_PIECE_BITS = 24;
// The first zigzagged value the integer paths do not take.
const INT_LIMIT = 2 ** 31;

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

// BASE again for the symbols whose values fit the integer path, so the decoder
// adds two int32s instead of widening through a double. Zero past that point,
// where it is never read.
const BASE_INT = new Int32Array(SYMBOLS);
for (let symbol = 0; symbol < SYMBOLS; symbol++) {
    if (BASE[symbol] < INT_LIMIT) BASE_INT[symbol] = BASE[symbol];
}

const zigzag = (value: number): number => (value < 0 ? -value * 2 - 1 : value * 2);
const unzigzag = (value: number): number => (value % 2 === 1 ? -(value + 1) / 2 : value / 2);

const symbolOf = (value: number): number => {
    if (value < DIRECT_SYMBOLS) return value;
    if (value < INT_LIMIT) {
        const magnitude = 31 - Math.clz32(value);
        return DIRECT_SYMBOLS + ((magnitude - 4) << 1) + ((value >>> (magnitude - 1)) & 1);
    }
    const high = Math.floor(value / 2 ** 32);
    const magnitude = high > 0 ? 63 - Math.clz32(high) : 31 - Math.clz32(value);
    return DIRECT_SYMBOLS + (magnitude - 4) * 2 + (Math.floor(value / 2 ** (magnitude - 1)) % 2);
};

// A column out of a builder is always one of these, and every value in one is
// an integer of at most 32 bits — which is what lets `encodeIntegers` skip the
// per-value checks a plain array needs.
const holdsOnlyIntegers = (values: ArrayLike<number>): boolean =>
    values instanceof Int32Array ||
    values instanceof Uint32Array ||
    values instanceof Uint8Array ||
    values instanceof Uint16Array ||
    values instanceof Int16Array ||
    values instanceof Int8Array ||
    values instanceof Uint8ClampedArray;

const assertIntegers = (values: ArrayLike<number>, delta: boolean): void => {
    for (let i = 0, previous = 0; i < values.length; i++) {
        const value = zigzag(delta ? values[i] - previous : values[i]);
        previous = values[i];
        if (!Number.isSafeInteger(values[i]) || !Number.isSafeInteger(value)) {
            throw new RangeError(`Cannot code ${values[i]}: only integers are coded.`);
        }
    }
};

// Tables and the section header, reused across calls: a chunked column encodes
// and decodes thousands of small chunks, and five allocations apiece — one of
// them the 4 KB slot table — were most of what a small chunk cost. Nothing in
// this file yields while it holds them.
const COUNTS = new Uint32Array(SYMBOLS);
const FREQUENCIES = new Uint32Array(SYMBOLS);
const STARTS = new Uint32Array(SYMBOLS);
const SLOTS = new Uint8Array(SCALE);
// count, symbols in use, a (symbol, frequency) pair per symbol, rANS length.
const HEADER = new Uint8Array(8 + 2 + SYMBOLS * 3 + 8);

const putVarint = (into: Uint8Array, at: number, value: number): number => {
    while (value >= 128) {
        into[at++] = (value % 128) + 128;
        value = Math.floor(value / 128);
    }
    into[at++] = value;
    return at;
};

export const encodeIntegers = (values: ArrayLike<number>, delta: boolean): Uint8Array => {
    const count = values.length;
    if (count === 0) return new Uint8Array(1);
    if (!holdsOnlyIntegers(values)) assertIntegers(values, delta);

    const symbols = new Uint8Array(count);
    const counts = COUNTS.fill(0);
    for (let i = 0, previous = 0; i < count; i++) {
        const raw = values[i];
        const difference = delta ? raw - previous : raw;
        previous = raw;
        const symbol = symbolOf(difference < 0 ? -difference * 2 - 1 : difference * 2);
        symbols[i] = symbol;
        counts[symbol]++;
    }

    const frequencies = FREQUENCIES.fill(0);
    let total = 0;
    let used = 0;
    let extraBits = 0;
    for (let symbol = 0; symbol < SYMBOLS; symbol++) {
        if (counts[symbol] === 0) continue;
        frequencies[symbol] = Math.max(1, Math.round((counts[symbol] * SCALE) / count));
        total += frequencies[symbol];
        extraBits += counts[symbol] * EXTRA_BITS[symbol];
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

    const header = HEADER;
    let headerLength = putVarint(header, 0, count);
    headerLength = putVarint(header, headerLength, used);
    const starts = STARTS;
    for (let symbol = 0, start = 0; symbol < SYMBOLS; symbol++) {
        starts[symbol] = start;
        start += frequencies[symbol];
        if (frequencies[symbol] === 0) continue;
        header[headerLength++] = symbol;
        headerLength = putVarint(header, headerLength, frequencies[symbol]);
    }

    // A single symbol needs no state: the table alone says what every value is.
    //
    // rANS encodes backwards so that it decodes forwards, so its bytes are
    // written from the end of a buffer towards the start and come out already
    // in reading order. The rarest symbol a table can hold costs 12 bits, hence
    // at most two bytes a value.
    let rans: Uint8Array | null = null;
    let ransStart = 0;
    let state = STATE_LOW;
    if (used > 1) {
        rans = new Uint8Array(count * 2);
        ransStart = rans.length;
        for (let i = count - 1; i >= 0; i--) {
            const symbol = symbols[i];
            const frequency = frequencies[symbol];
            const limit = ((STATE_LOW >>> SCALE_BITS) << 8) * frequency;
            while (state >= limit) {
                rans[--ransStart] = state & 255;
                state >>>= 8;
            }
            state = ((state / frequency) | 0) * SCALE + (state % frequency) + starts[symbol];
        }
        headerLength = putVarint(header, headerLength, rans.length - ransStart + 4);
    }

    // Everything is sized now, so the section is allocated once at its exact
    // length instead of grown a byte at a time and trimmed at the end.
    const ransBytes = rans === null ? 0 : rans.length - ransStart + 4;
    const out = new Uint8Array(headerLength + ransBytes + Math.ceil(extraBits / 8));
    out.set(header.subarray(0, headerLength));
    let at = headerLength;
    if (rans !== null) {
        out[at++] = state & 255;
        out[at++] = (state >>> 8) & 255;
        out[at++] = (state >>> 16) & 255;
        out[at++] = (state >>> 24) & 255;
        out.set(rans.subarray(ransStart), at);
        at += rans.length - ransStart;
    }
    if (extraBits === 0) return out;

    let pending = 0;
    let bits = 0;
    for (let i = 0, previous = 0; i < count; i++) {
        const raw = values[i];
        const difference = delta ? raw - previous : raw;
        previous = raw;

        const symbol = symbols[i];
        let width = EXTRA_BITS[symbol];
        if (width === 0) continue;

        const value = difference < 0 ? -difference * 2 - 1 : difference * 2;
        if (value < INT_LIMIT) {
            // The symbol already says where the value's top bits are; what is
            // left is its low `width` bits, at most 30 of them.
            let extra = value & ((1 << width) - 1);
            if (width > EXTRA_PIECE_BITS) {
                pending |= (extra & 0xffff) << bits;
                bits += 16;
                while (bits >= 8) {
                    out[at++] = pending & 255;
                    pending >>>= 8;
                    bits -= 8;
                }
                extra >>>= 16;
                width -= 16;
            }
            pending |= extra << bits;
            bits += width;
        } else {
            let extra = value - BASE[symbol];
            while (width > EXTRA_PIECE_BITS) {
                pending |= (extra % 2 ** EXTRA_PIECE_BITS) << bits;
                extra = Math.floor(extra / 2 ** EXTRA_PIECE_BITS);
                bits += EXTRA_PIECE_BITS;
                width -= EXTRA_PIECE_BITS;
                while (bits >= 8) {
                    out[at++] = pending & 255;
                    pending >>>= 8;
                    bits -= 8;
                }
            }
            pending |= extra << bits;
            bits += width;
        }

        while (bits >= 8) {
            out[at++] = pending & 255;
            pending >>>= 8;
            bits -= 8;
        }
    }
    if (bits > 0) out[at++] = pending & 255;

    return out;
};

const truncated = (): never => {
    throw new FormatError("Coded section ended early — the snapshot is truncated or not coded.");
};

/**
 * Decodes a section into `out`, which the caller sized from the section's own
 * count (see `countOf`). Storing into an `Int32Array` wraps exactly as copying
 * a decoded value into any 32-bit-or-narrower integer array would.
 *
 * Symbols and extra bits are two independent streams read forwards, so one loop
 * walks both: there is no intermediate symbol array, and no second pass.
 */
const decodeInto = (data: Uint8Array, delta: boolean, out: Int32Array | Float64Array, at: number): void => {
    const count = out.length;
    const size = data.length;

    let used = 0;
    for (let scale = 1, byte = 128; byte >= 128; scale *= 128) {
        if (at >= size) truncated();
        byte = data[at++];
        used += (byte & 127) * scale;
    }

    const frequencies = FREQUENCIES.fill(0);
    const starts = STARTS.fill(0);
    const slots = SLOTS;
    let start = 0;
    for (let i = 0; i < used; i++) {
        if (at >= size) truncated();
        const symbol = data[at++];
        let frequency = 0;
        for (let scale = 1, byte = 128; byte >= 128; scale *= 128) {
            if (at >= size) truncated();
            byte = data[at++];
            frequency += (byte & 127) * scale;
        }
        frequencies[symbol] = frequency;
        starts[symbol] = start;
        slots.fill(symbol, start, start + frequency);
        start += frequency;
    }
    // A fresh table would read zero here; one reused from the last call must too.
    if (start < SCALE) slots.fill(0, start);

    // With one symbol there is no rANS stream at all. A state that maps to
    // itself under that symbol lets the loop below run unchanged regardless.
    let state = STATE_LOW;
    let ransAt = 0;
    let ransEnd = 0;
    if (used === 1) {
        frequencies[slots[0]] = SCALE;
        starts[slots[0]] = 0;
    } else {
        let length = 0;
        for (let scale = 1, byte = 128; byte >= 128; scale *= 128) {
            if (at >= size) truncated();
            byte = data[at++];
            length += (byte & 127) * scale;
        }
        ransEnd = at + length;
        if (ransEnd > size) truncated();
        state = (data[at] | (data[at + 1] << 8) | (data[at + 2] << 16) | (data[at + 3] << 24)) >>> 0;
        ransAt = at + 4;
        at = ransEnd;
    }

    let pending = 0;
    let bits = 0;
    let previous = 0;

    for (let i = 0; i < count; i++) {
        const slot = state & (SCALE - 1);
        const symbol = slots[slot];
        state = frequencies[symbol] * (state >>> SCALE_BITS) + slot - starts[symbol];
        while (state < STATE_LOW) state = (state << 8) | (ransAt < ransEnd ? data[ransAt++] : 0);

        let width = EXTRA_BITS[symbol];
        let value: number;

        if (width <= EXTRA_PIECE_BITS) {
            let coded = BASE_INT[symbol];
            if (width > 0) {
                // Reading past the end yields zero bits here and is caught once,
                // after the loop — a check per byte cost more than the decode.
                while (bits < width) {
                    pending |= data[at++] << bits;
                    bits += 8;
                }
                coded += pending & ((1 << width) - 1);
                pending >>>= width;
                bits -= width;
            }
            value = (coded >>> 1) ^ -(coded & 1);
        } else {
            let coded = BASE[symbol];
            let scale = 1;
            while (width > 0) {
                const piece = width < EXTRA_PIECE_BITS ? width : EXTRA_PIECE_BITS;
                while (bits < piece) {
                    pending |= data[at++] << bits;
                    bits += 8;
                }
                coded += (pending & ((1 << piece) - 1)) * scale;
                pending >>>= piece;
                bits -= piece;
                width -= piece;
                scale *= 2 ** piece;
            }
            value = unzigzag(coded);
        }

        if (delta) value = previous = previous + value;
        out[i] = value;
    }

    if (at > size) truncated();
};

/** Reads the value count a section opens with, and where the rest starts. */
const countOf = (data: Uint8Array): { count: number; at: number } => {
    let count = 0;
    let at = 0;
    for (let scale = 1, byte = 128; byte >= 128; scale *= 128) {
        if (at >= data.length) truncated();
        byte = data[at++];
        count += (byte & 127) * scale;
    }
    return { count, at };
};

export const decodeIntegers = (data: Uint8Array, delta: boolean): Float64Array => {
    const { count, at } = countOf(data);
    const values = new Float64Array(count);
    if (count > 0) decodeInto(data, delta, values, at);
    return values;
};

/**
 * `decodeIntegers` for a column of 32 bits or fewer, straight into an
 * `Int32Array` — half the memory of the float array, no conversion pass for a
 * 32-bit column, and a decode loop that only ever stores into one array type.
 * A `Uint32Array` column reads the same buffer; a value above 2^31 wraps on the
 * way in and unwraps on the way out.
 */
export const decodeInt32 = (data: Uint8Array, delta: boolean): Int32Array => {
    const { count, at } = countOf(data);
    const values = new Int32Array(count);
    if (count > 0) decodeInto(data, delta, values, at);
    return values;
};
