// The buffer a realtime store lives in, and the double buffering around it.
//
// [0] magic "BRRT"   [1] layout hash, low   [2] layout hash, high
// [3] version        [4] row count          [5…] one capacity per section
// then the sections back to back, each `capacity × recordSize` bytes
//
// Readers hold the buffer that was published last. A writer fills the other
// one and publishes it by storing the count and the next version, so nothing
// a reader holds is written to until the update after next.
import { BursztynError } from "../errors.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

export const RT_MAGIC = 0x54525242;
export const RT_MAGIC_WORD = 0;
export const RT_HASH_WORD = 1;
export const RT_VERSION_WORD = 3;
export const RT_COUNT_WORD = 4;
export const RT_CAPACITY_WORD = 5;

const GROWTH = 1.2; // headroom so a steady count doesn't reallocate every poll
const SHRINK_RATIO = 0.4; // reclaim memory only when usage drops well below capacity

export class SpatialGrid {
    static readonly EMPTY = new SpatialGrid(0, 0, 1, 1, 1, new Uint32Array(2), new Uint32Array(0));

    private constructor(
        private readonly minX: number,
        private readonly minY: number,
        private readonly cellsX: number,
        private readonly cellsY: number,
        private readonly cellSize: number,
        private readonly cellStart: Uint32Array,
        private readonly indices: Uint32Array,
    ) {}

    static build(
        count: number,
        xOf: (i: number) => number,
        yOf: (i: number) => number,
        rows?: Uint32Array, // the rows to index, all of 0..count-1 when left out
    ): SpatialGrid {
        if (rows) count = rows.length;
        if (count === 0) return SpatialGrid.EMPTY;

        let minX = Infinity,
            maxX = -Infinity,
            minY = Infinity,
            maxY = -Infinity;

        for (let i = 0; i < count; i++) {
            const row = rows ? rows[i] : i;
            const x = xOf(row);
            const y = yOf(row);
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }

        const targetCells = Math.max(1, Math.ceil(count / 16));
        const span = Math.max(maxX - minX, maxY - minY, 1e-6);
        const cellSize = Math.max(span / Math.sqrt(targetCells), 1e-4);

        const cellsX = Math.max(1, Math.min(256, Math.ceil((maxX - minX) / cellSize) || 1));
        const cellsY = Math.max(1, Math.min(256, Math.ceil((maxY - minY) / cellSize) || 1));
        const totalCells = cellsX * cellsY;

        const counts = new Uint32Array(totalCells);
        const cellOf = new Uint32Array(count);

        for (let i = 0; i < count; i++) {
            const row = rows ? rows[i] : i;
            const cx = Math.min(cellsX - 1, Math.max(0, Math.floor((xOf(row) - minX) / cellSize)));
            const cy = Math.min(cellsY - 1, Math.max(0, Math.floor((yOf(row) - minY) / cellSize)));
            const cell = cy * cellsX + cx;
            cellOf[i] = cell;
            counts[cell]++;
        }

        const cellStart = new Uint32Array(totalCells + 1);
        for (let c = 0; c < totalCells; c++) cellStart[c + 1] = cellStart[c] + counts[c];

        const cursor = new Uint32Array(totalCells);
        const indices = new Uint32Array(count);
        for (let i = 0; i < count; i++) {
            const cell = cellOf[i];
            indices[cellStart[cell] + cursor[cell]++] = rows ? rows[i] : i;
        }

        return new SpatialGrid(minX, minY, cellsX, cellsY, cellSize, cellStart, indices);
    }

    query(
        minX: number,
        minY: number,
        maxX: number,
        maxY: number,
        xOf: (i: number) => number,
        yOf: (i: number) => number,
        out: number[],
    ): void {
        if (this.indices.length === 0) return;
        if (maxX < this.minX || maxY < this.minY) return;

        const cellSize = this.cellSize;
        const cx0 = Math.max(0, Math.floor((minX - this.minX) / cellSize));
        const cy0 = Math.max(0, Math.floor((minY - this.minY) / cellSize));
        const cx1 = Math.min(this.cellsX - 1, Math.floor((maxX - this.minX) / cellSize));
        const cy1 = Math.min(this.cellsY - 1, Math.floor((maxY - this.minY) / cellSize));
        if (cx1 < cx0 || cy1 < cy0) return;

        const cellStart = this.cellStart;
        const indices = this.indices;
        const cellsX = this.cellsX;

        for (let cy = cy0; cy <= cy1; cy++) {
            const rowBase = cy * cellsX;
            for (let cx = cx0; cx <= cx1; cx++) {
                const cell = rowBase + cx;
                for (let i = cellStart[cell], e = cellStart[cell + 1]; i < e; i++) {
                    const idx = indices[i];
                    const x = xOf(idx);
                    const y = yOf(idx);
                    if (x >= minX && x <= maxX && y >= minY && y <= maxY) out.push(idx);
                }
            }
        }
    }
}

/** `str` as UTF-8 into `maxLen` bytes at `offset`, cut on a character and zero padded. */
export const writeStringInto = (target: Uint8Array, offset: number, str: string, maxLen: number) => {
    const len = Math.min(str.length, maxLen);

    for (let i = 0; i < len; i++) {
        const code = str.charCodeAt(i);
        if (code > 127) {
            const encoded = ENCODER.encode(str);
            let byteLen = encoded.length;
            if (byteLen > maxLen) {
                byteLen = maxLen;
                while (byteLen > 0 && (encoded[byteLen] & 0xc0) === 0x80) byteLen--;
            }
            target.set(encoded.subarray(0, byteLen), offset);
            if (byteLen < maxLen) target.fill(0, offset + byteLen, offset + maxLen);
            return;
        }
        target[offset + i] = code;
    }

    if (len < maxLen) target.fill(0, offset + len, offset + maxLen);
};

export abstract class RealtimeStore {
    protected header!: Uint32Array;
    protected bytes!: Uint8Array;
    private published!: SharedArrayBuffer; // what readers hold; never written until the update after next
    private spare: SharedArrayBuffer | undefined;
    private sectionStarts: number[] = [];
    private _indexVersions: Record<string, number> = {};

    constructor(
        protected readonly recordSizes: number[],
        private readonly shrinkFloors: number[],
        private readonly layoutHash: bigint,
    ) {}

    private get headerWords() {
        return RT_CAPACITY_WORD + this.recordSizes.length;
    }

    protected get headerSize() {
        return this.headerWords * 4;
    }

    protected sectionStart(s: number) {
        return this.sectionStarts[s];
    }

    protected capacity(s: number) {
        return this.header[RT_CAPACITY_WORD + s];
    }

    protected attach(buffer: SharedArrayBuffer) {
        const header = new Uint32Array(buffer, 0, Math.min(this.headerWords, buffer.byteLength >>> 2));
        const hash = (BigInt(header[RT_HASH_WORD + 1] ?? 0) << 32n) | BigInt(header[RT_HASH_WORD] ?? 0);
        if (header[RT_MAGIC_WORD] !== RT_MAGIC || header.length < this.headerWords) {
            throw new BursztynError(
                "Not a realtime store buffer. Create it with the schema's allocate(), which writes the header.",
            );
        }
        if (hash !== this.layoutHash) {
            throw new BursztynError(
                `The buffer was allocated for another realtime schema (layout ${hash.toString(16)}, ` +
                    `this store reads ${this.layoutHash.toString(16)}). Allocate it with this store's schema.`,
            );
        }

        this.published = buffer;
        this.spare = undefined;
        this.mount(buffer);
    }

    private mount(buffer: SharedArrayBuffer) {
        this.header = new Uint32Array(buffer, 0, this.headerWords);
        let off = this.headerSize;
        this.sectionStarts = [];

        for (let s = 0; s < this.recordSizes.length; s++) {
            this.sectionStarts[s] = off;
            off += this.capacity(s) * this.recordSizes[s];
        }

        this.onAttach(buffer);
        this._indexVersions = {};
    }

    protected abstract onAttach(buffer: SharedArrayBuffer): void;

    get version() {
        return Atomics.load(this.header, RT_VERSION_WORD);
    }

    get count() {
        return Atomics.load(this.header, RT_COUNT_WORD);
    }

    get buffer(): SharedArrayBuffer {
        return this.published;
    }

    protected beginWrite(required: number[]) {
        const caps = Array.from(
            new Uint32Array(this.spare ?? this.published, RT_CAPACITY_WORD * 4, required.length),
        );
        let fits = true;

        for (let s = 0; s < required.length; s++) {
            if (
                required[s] > caps[s] ||
                (caps[s] > this.shrinkFloors[s] && required[s] < caps[s] * SHRINK_RATIO)
            ) {
                fits = false;
                break;
            }
        }

        let target = fits ? this.spare : undefined;
        if (!target) {
            target = RealtimeStore.allocate(
                this.recordSizes,
                fits ? caps : required.map((r) => Math.max(10, Math.ceil(r * GROWTH))),
                this.layoutHash,
            );
        }

        this.spare = undefined;
        this.mount(target);
    }

    protected publish(count: number): SharedArrayBuffer {
        const buffer = this.header.buffer as SharedArrayBuffer;
        const publishedHeader = new Uint32Array(this.published, 0, this.headerWords);
        const version = Math.max(
            Atomics.load(this.header, RT_VERSION_WORD),
            Atomics.load(publishedHeader, RT_VERSION_WORD),
        );

        Atomics.store(this.header, RT_COUNT_WORD, count);
        Atomics.store(this.header, RT_VERSION_WORD, version + 1);

        this.spare = this.published;
        this.published = buffer;
        return buffer;
    }

    protected abandonWrite() {
        if (this.header.buffer === this.published) return;
        this.spare = this.header.buffer as SharedArrayBuffer;
        this.mount(this.published);
    }

    protected readString(offset: number, maxLen: number, source: Uint8Array = this.bytes) {
        let end = offset;
        const maxEnd = offset + maxLen;
        while (end < maxEnd && source[end] !== 0) end++;
        return DECODER.decode(source.subarray(offset, end));
    }

    protected ensureIndex(name: string) {
        const version = this.version;
        if (this._indexVersions[name] !== version) {
            this.buildIndex(name);
            this._indexVersions[name] = version;
        }
    }

    protected abstract buildIndex(name: string): void;

    static allocate(recordSizes: number[], caps: number[], layoutHash: bigint): SharedArrayBuffer {
        const headerWords = RT_CAPACITY_WORD + recordSizes.length;
        let size = headerWords * 4;
        for (let s = 0; s < recordSizes.length; s++) size += caps[s] * recordSizes[s];

        const buffer = new SharedArrayBuffer((size + 3) & ~3); // whole words, so `new Uint32Array(buffer)` never throws
        const header = new Uint32Array(buffer, 0, headerWords);
        header[RT_MAGIC_WORD] = RT_MAGIC;
        header[RT_HASH_WORD] = Number(layoutHash & 0xffff_ffffn);
        header[RT_HASH_WORD + 1] = Number(layoutHash >> 32n);
        for (let s = 0; s < caps.length; s++) header[RT_CAPACITY_WORD + s] = caps[s];
        return buffer;
    }
}
