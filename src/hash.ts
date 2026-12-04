export const hashState = { lo: 0, hi: 0 };

/** Murmur3's finalising avalanche. Exported because index keys need it too. */
export const fmix32 = (h: number): number => {
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
};

/**
 * Hashes `s[start..end)` into `hashState`, byte-for-byte identical to hashing
 * the equivalent substring. Trigram indexing hashes three code units at a time;
 * going through `substring()` allocated one throwaway string per position.
 */
export const hashChars = (s: string, start: number, end: number): void => {
    let h1 = 0x9747b28c | 0;
    let h2 = 0x2f2fdd8b | 0;

    for (let i = start; i < end; i++) {
        const c = s.charCodeAt(i);

        let k1 = Math.imul(c, 0xcc9e2d51);
        k1 = (k1 << 15) | (k1 >>> 17);
        k1 = Math.imul(k1, 0x1b873593);
        h1 ^= k1;
        h1 = (h1 << 13) | (h1 >>> 19);
        h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0;

        let k2 = Math.imul(c ^ 0x5bd1e995, 0x85ebca6b);
        k2 = (k2 << 17) | (k2 >>> 15);
        k2 = Math.imul(k2, 0xc2b2ae35);
        h2 ^= k2;
        h2 = (h2 << 11) | (h2 >>> 21);
        h2 = (Math.imul(h2, 5) + 0x38495ab5) | 0;
    }

    const length = end - start;
    hashState.lo = fmix32(h1 ^ length);
    hashState.hi = fmix32(((h2 ^ length) + h1) | 0);
};

export const hashString = (s: string): void => hashChars(s, 0, s.length);

/**
 * Hashes `prefix + suffix` into `hashState` without building the string —
 * byte-for-byte what `hashString(prefix + suffix)` leaves there.
 *
 * A composite key (`routeSlug + departureTime`) is otherwise concatenated once
 * per row only to be hashed and dropped, and the concatenation is the larger
 * half of the cost: the engine builds a rope and then has to flatten it before
 * the first `charCodeAt`. The loop body is written out twice rather than shared
 * so each half stays a plain counted loop over one string.
 */
export const hashPair = (prefix: string, suffix: string): void => {
    let h1 = 0x9747b28c | 0;
    let h2 = 0x2f2fdd8b | 0;

    const prefixLength = prefix.length;
    for (let i = 0; i < prefixLength; i++) {
        const c = prefix.charCodeAt(i);

        let k1 = Math.imul(c, 0xcc9e2d51);
        k1 = (k1 << 15) | (k1 >>> 17);
        k1 = Math.imul(k1, 0x1b873593);
        h1 ^= k1;
        h1 = (h1 << 13) | (h1 >>> 19);
        h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0;

        let k2 = Math.imul(c ^ 0x5bd1e995, 0x85ebca6b);
        k2 = (k2 << 17) | (k2 >>> 15);
        k2 = Math.imul(k2, 0xc2b2ae35);
        h2 ^= k2;
        h2 = (h2 << 11) | (h2 >>> 21);
        h2 = (Math.imul(h2, 5) + 0x38495ab5) | 0;
    }

    const suffixLength = suffix.length;
    for (let i = 0; i < suffixLength; i++) {
        const c = suffix.charCodeAt(i);

        let k1 = Math.imul(c, 0xcc9e2d51);
        k1 = (k1 << 15) | (k1 >>> 17);
        k1 = Math.imul(k1, 0x1b873593);
        h1 ^= k1;
        h1 = (h1 << 13) | (h1 >>> 19);
        h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0;

        let k2 = Math.imul(c ^ 0x5bd1e995, 0x85ebca6b);
        k2 = (k2 << 17) | (k2 >>> 15);
        k2 = Math.imul(k2, 0xc2b2ae35);
        h2 ^= k2;
        h2 = (h2 << 11) | (h2 >>> 21);
        h2 = (Math.imul(h2, 5) + 0x38495ab5) | 0;
    }

    const length = prefixLength + suffixLength;
    hashState.lo = fmix32(h1 ^ length);
    hashState.hi = fmix32(((h2 ^ length) + h1) | 0);
};

/**
 * `hashChars` over up to three code units handed in directly — what the
 * trigram builder has once it has lowercased a name per character instead of
 * as a whole. Must stay byte-for-byte identical to `hashChars` on the
 * equivalent string: the reader hashes its query through `hashChars` and the
 * snapshot stores what the builder computed here.
 */
export const hashTrigram = (c0: number, c1: number, c2: number, length: number): void => {
    let h1 = 0x9747b28c | 0;
    let h2 = 0x2f2fdd8b | 0;

    for (let i = 0; i < length; i++) {
        const c = i === 0 ? c0 : i === 1 ? c1 : c2;

        let k1 = Math.imul(c, 0xcc9e2d51);
        k1 = (k1 << 15) | (k1 >>> 17);
        k1 = Math.imul(k1, 0x1b873593);
        h1 ^= k1;
        h1 = (h1 << 13) | (h1 >>> 19);
        h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0;

        let k2 = Math.imul(c ^ 0x5bd1e995, 0x85ebca6b);
        k2 = (k2 << 17) | (k2 >>> 15);
        k2 = Math.imul(k2, 0xc2b2ae35);
        h2 ^= k2;
        h2 = (h2 << 11) | (h2 >>> 21);
        h2 = (Math.imul(h2, 5) + 0x38495ab5) | 0;
    }

    hashState.lo = fmix32(h1 ^ length);
    hashState.hi = fmix32(((h2 ^ length) + h1) | 0);
};

/**
 * `hashString` as one 64-bit number. The schema hash is summed from these and
 * stored as a u64, which is the only reason a bigint exists in this library —
 * nothing on a read or write path goes through one.
 */
export const hashStringToBigint = (s: string): bigint => {
    hashString(s);
    return (BigInt(hashState.hi) << 32n) | BigInt(hashState.lo);
};
