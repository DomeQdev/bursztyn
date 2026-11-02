// Reading a snapshot without holding it: a callback fetches byte ranges (an HTTP
// Range request, a file handle, a slice of object storage), the header and
// manifest come in the first read, and every later call fetches only the
// sections it needs — adjacent ones in one read. chunks() goes one step further
// and fetches a run of a chunkedArray()'s chunks, which sit back to back.
import { BursztynError, FormatError, SchemaMismatchError } from "./errors.ts";
import { ChunkedArrayField } from "./fields/coded.ts";
import {
    diffManifest,
    FIXED_HEADER_BYTES,
    layoutFromManifest,
    materialiseReaders,
    readHeader,
    type ManifestEntry,
    type SnapshotHeader,
} from "./format.ts";
import type { CompiledSchema, FieldLayout } from "./layout.ts";
import { STRING_TABLE_SIGNATURE } from "./strings.ts";
import type { Readers, SchemaShape } from "./types.ts";

/** Returns `length` bytes of the snapshot from `offset` — fewer only at the end of the file. */
export type RangeRead = (offset: number, length: number) => Promise<Uint8Array>;

export interface RangedOptions {
    /** Bytes of the first read, which should cover the header and manifest. Default 64 KiB. */
    prefix?: number;
}

const DEFAULT_PREFIX = 64 * 1024;

// Sections are 8-byte aligned in the file, and a typed-array view needs the
// same in memory; a buffer the callback returns at an odd offset is copied.
const aligned = (bytes: Uint8Array): Uint8Array => {
    if (bytes.byteOffset % 8 === 0) return bytes;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy;
};

const readExactly = async (read: RangeRead, offset: number, length: number): Promise<Uint8Array> => {
    const bytes = await read(offset, length);
    if (bytes.byteLength < length) {
        throw new FormatError(
            `Snapshot ended after ${bytes.byteLength} of ${length} bytes read at ${offset}.`,
        );
    }
    return aligned(bytes.byteLength === length ? bytes : bytes.subarray(0, length));
};

const readRangedHeader = async (read: RangeRead, options: RangedOptions): Promise<SnapshotHeader> => {
    let prefix = aligned(await read(0, options.prefix ?? DEFAULT_PREFIX));
    if (prefix.byteLength < FIXED_HEADER_BYTES) {
        throw new FormatError(`Not a bursztyn snapshot: only ${prefix.byteLength} bytes.`);
    }

    const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
    const needed = Math.max(
        FIXED_HEADER_BYTES + view.getUint32(20, true) * 8,
        view.getUint32(24, true) + view.getUint32(28, true),
    );
    if (prefix.byteLength < needed) prefix = await readExactly(read, 0, needed);

    return readHeader(prefix);
};

export class RangedSnapshot<S extends SchemaShape = SchemaShape> {
    private readonly byName = new Map<string, FieldLayout>();

    constructor(
        private readonly read: RangeRead,
        private readonly header: SnapshotHeader,
        private readonly layout: FieldLayout[],
    ) {
        for (const entry of layout) this.byName.set(entry.name, entry);
    }

    get schemaHash(): bigint {
        return this.header.schemaHash;
    }

    get schemaVersion(): number {
        return this.header.schemaVersion;
    }

    get manifest(): ManifestEntry[] {
        return this.header.manifest;
    }

    private entry(name: string): FieldLayout {
        const entry = this.byName.get(name);
        if (!entry) throw new BursztynError(`Field "${name}" is not in this snapshot.`);
        return entry;
    }

    /** Where one section of a field lies in the file. */
    range(name: string, section = 0): { offset: number; length: number } {
        const id = this.entry(name).startSectionId + section;
        return { offset: this.header.sectionTable[id * 2], length: this.header.sectionTable[id * 2 + 1] };
    }

    private async fetch(sectionIds: number[]): Promise<Map<number, Uint8Array>> {
        const table = this.header.sectionTable;
        const ids = [...new Set(sectionIds)].sort((a, b) => a - b);
        const runs: number[][] = [];
        for (const id of ids) {
            const run = runs[runs.length - 1];
            if (run && run[run.length - 1] === id - 1) run.push(id);
            else runs.push([id]);
        }

        const sections = new Map<number, Uint8Array>();
        await Promise.all(
            runs.map(async (run) => {
                const start = table[run[0] * 2];
                const last = run[run.length - 1];
                const bytes = await readExactly(
                    this.read,
                    start,
                    table[last * 2] + table[last * 2 + 1] - start,
                );
                for (const id of run) {
                    sections.set(
                        id,
                        bytes.subarray(table[id * 2] - start, table[id * 2] - start + table[id * 2 + 1]),
                    );
                }
            }),
        );
        return sections;
    }

    /** Readers for the named fields, fetching their sections and the string table and nothing else. */
    async fields<K extends keyof S & string>(...names: K[]): Promise<Pick<Readers<S>, K>> {
        const wanted = new Set<string>(names);
        const ids: number[] = [];
        for (const name of names) this.entry(name);
        for (const entry of this.layout) {
            if (entry.signature === STRING_TABLE_SIGNATURE) wanted.add(entry.name);
            if (!wanted.has(entry.name)) continue;
            for (let i = 0; i < entry.sectionCount; i++) ids.push(entry.startSectionId + i);
        }

        const sections = await this.fetch(ids);
        return materialiseReaders(this.layout, (id) => sections.get(id)!, wanted) as Pick<Readers<S>, K>;
    }

    /** A chunkedArray() reader holding chunks `from` to `to` (exclusive), fetched in one read. */
    async chunks<K extends keyof S & string>(name: K, from: number, to = from + 1): Promise<Readers<S>[K]> {
        const entry = this.entry(name);
        if (!(entry.field instanceof ChunkedArrayField)) {
            throw new BursztynError(
                `Field "${name}" is not a chunkedArray(); read it with fields("${name}").`,
            );
        }

        const offsetsBytes = (await this.fetch([entry.startSectionId])).get(entry.startSectionId)!;
        const offsets = new Uint32Array(
            offsetsBytes.buffer,
            offsetsBytes.byteOffset,
            offsetsBytes.byteLength / 4,
        );
        if (!(from >= 0 && from <= to && to < offsets.length)) {
            throw new RangeError(
                `Chunks ${from}..${to} are out of range; "${name}" has ${offsets.length - 1}.`,
            );
        }

        const dataOffset = this.header.sectionTable[(entry.startSectionId + 1) * 2];
        const data =
            from === to
                ? new Uint8Array(0)
                : await readExactly(this.read, dataOffset + offsets[from], offsets[to] - offsets[from]);
        return entry.field.readerOf(offsets, data, offsets[from]) as Readers<S>[K];
    }
}

/** Opens any snapshot through `read`, laid out from its own manifest. */
export const openRangedSnapshot = async (
    read: RangeRead,
    options: RangedOptions = {},
): Promise<RangedSnapshot> => {
    const header = await readRangedHeader(read, options);
    return new RangedSnapshot(read, header, layoutFromManifest(header.manifest));
};

export const openRangedWithSchema = async <S extends SchemaShape>(
    compiled: CompiledSchema<S>,
    read: RangeRead,
    options: RangedOptions,
): Promise<RangedSnapshot<S>> => {
    const header = await readRangedHeader(read, options);
    if (header.schemaHash !== compiled.hash) {
        throw new SchemaMismatchError(
            compiled.hash,
            header.schemaHash,
            diffManifest(header.manifest, compiled.layout),
            "A ranged read cannot migrate. Rebuild the snapshot, or read it whole with open(bytes, { migrate: true }).",
        );
    }
    return new RangedSnapshot(read, header, compiled.layout);
};
