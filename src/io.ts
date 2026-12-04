import type { SnapshotBuilder } from "./builder.ts";
import { FormatError } from "./errors.ts";
import { createPrefix, FIXED_HEADER_BYTES, MAX_SNAPSHOT_BYTES, placeSection } from "./format.ts";
import type { OpenOptions, OpenResult, Schema } from "./schema.ts";
import type { SchemaShape } from "./types.ts";

export interface ReadFileOptions {
    shared?: boolean;
}

const HAS_BUFFER = typeof Buffer !== "undefined";

/**
 * `size` bytes about to be overwritten in full.
 *
 * `new ArrayBuffer` is specified to hand back zeroed memory, so a plain
 * allocation touches every page once before the read touches it again — on a
 * 300 MB snapshot that is 300 MB of pointless writes. `allocUnsafeSlow` skips
 * the zeroing and, unlike `allocUnsafe`, never carves out of the shared pool —
 * which matters here because a pooled Buffer starts at an arbitrary byteOffset
 * and `readHeader` requires an 8-byte aligned one.
 */
const allocate = (size: number, shared: boolean): Uint8Array => {
    if (shared) return new Uint8Array(new SharedArrayBuffer(size));
    if (!HAS_BUFFER) return new Uint8Array(size);

    const buffer = Buffer.allocUnsafeSlow(size);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, size);
};

// The most one read call is asked for. Node refuses a length of 2 GiB or more
// outright, so a snapshot past that size could not be read at all — and a
// snapshot is allowed to be twice that. Below the limit bigger is better: one
// call for a 300 MB file beat every smaller chunk on both Node and Bun.
const READ_CHUNK_BYTES = 1 << 30;

// Writes are the other way round. Handing the kernel 64 MB or more in one call
// took 2.5x as long as the same bytes in pieces of 4 to 16 MB (300 MB: 225-290
// ms against 85), on both runtimes — and the pieces also beat `writeFile`,
// narrowly on Node and three times over on Bun.
const WRITE_CHUNK_BYTES = 8 << 20;

const readInto = async (
    handle: { read: (b: Uint8Array, o: number, l: number, p: number) => Promise<{ bytesRead: number }> },
    bytes: Uint8Array,
    size: number,
    path: string,
): Promise<void> => {
    let offset = 0;
    while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, Math.min(size - offset, READ_CHUNK_BYTES), offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
    }

    // Previously a short read left the tail zeroed and the snapshot was parsed
    // anyway. It has to be caught now that the buffer starts as whatever was in
    // memory — and a truncated snapshot was never something to read past.
    if (offset < size) {
        throw new FormatError(`${path} ended after ${offset} of ${size} bytes.`);
    }
};

export const readSnapshotFile = async (
    path: string,
    options: ReadFileOptions = {},
): Promise<Uint8Array> => {
    const { open } = await import("node:fs/promises");
    const handle = await open(path, "r");

    try {
        const { size } = await handle.stat();
        const bytes = allocate(size, options.shared === true);
        await readInto(handle, bytes, size, path);
        return bytes;
    } finally {
        await handle.close();
    }
};

/**
 * Just the self-describing prefix: fixed header, section table and manifest.
 *
 * Everything `inspect` reports lives in there, so a tool that only wants to
 * know what is in a snapshot does not have to pull the payload into memory
 * behind it. `size` is the real file size, for the total the prefix cannot say.
 */
export const readSnapshotHeaderFile = async (
    path: string,
): Promise<{ bytes: Uint8Array; size: number }> => {
    const { open } = await import("node:fs/promises");
    const handle = await open(path, "r");

    try {
        const { size } = await handle.stat();
        if (size < FIXED_HEADER_BYTES) {
            const bytes = new Uint8Array(size);
            await readInto(handle, bytes, size, path);
            return { bytes, size };
        }

        const fixed = new Uint8Array(FIXED_HEADER_BYTES);
        await readInto(handle, fixed, FIXED_HEADER_BYTES, path);

        const view = new DataView(fixed.buffer);
        const prefix = Math.min(size, view.getUint32(24, true) + view.getUint32(28, true));

        const bytes = new Uint8Array(Math.max(prefix, FIXED_HEADER_BYTES));
        await readInto(handle, bytes, bytes.byteLength, path);
        return { bytes, size };
    } finally {
        await handle.close();
    }
};

interface WriteHandle {
    write: (b: Uint8Array, o: number, l: number, p: number) => Promise<{ bytesWritten: number }>;
}

const writeAt = async (handle: WriteHandle, bytes: Uint8Array, position: number): Promise<void> => {
    const size = bytes.byteLength;
    let offset = 0;
    while (offset < size) {
        const { bytesWritten } = await handle.write(
            bytes,
            offset,
            Math.min(size - offset, WRITE_CHUNK_BYTES),
            position + offset,
        );
        offset += bytesWritten;
    }
};

const PADDING = new Uint8Array(8);

/**
 * A builder straight to disk, one field at a time: finalise it, write its
 * sections, let go of it, move on. The header goes in last, once the section
 * table is known — until then the file starts with zeroes and reads as "not a
 * snapshot", so an interrupted write cannot be mistaken for a finished one.
 */
const writeBuilder = async (handle: WriteHandle, builder: SnapshotBuilder<any>): Promise<number> => {
    const { compiled } = builder;
    const prefix = createPrefix(compiled.layout, compiled.hash, builder.version);

    let end = prefix.bytes.byteLength;
    let sectionId = 0;

    for (const field of builder.emitEach()) {
        for (const section of field.sections) {
            const offset = placeSection(prefix.sectionTable, sectionId++, end, section.byteLength);
            if (offset + section.byteLength > MAX_SNAPSHOT_BYTES) {
                throw new FormatError(
                    `Snapshot passes ${offset + section.byteLength} bytes at field "${field.name}"; ` +
                        `the section table addresses at most 4 GiB.`,
                );
            }

            if (offset > end) await writeAt(handle, PADDING.subarray(0, offset - end), end);
            await writeAt(handle, section, offset);
            end = offset + section.byteLength;
        }
    }

    await writeAt(handle, prefix.bytes, 0);
    return end;
};

/**
 * Write a snapshot, and resolve to its size in bytes.
 *
 * Hand it the builder rather than `builder.build()` when the file is all you
 * want: the bytes are identical, but the snapshot is never assembled in memory
 * — `build()` needs one contiguous copy of everything on top of what the
 * builders already hold, and on a snapshot of a gigabyte that copy is the peak.
 */
export const writeSnapshotFile = async (
    path: string,
    source: Uint8Array | SnapshotBuilder<any>,
): Promise<number> => {
    const { open } = await import("node:fs/promises");
    const handle = await open(path, "w");

    try {
        if (source instanceof Uint8Array) {
            await writeAt(handle, source, 0);
            return source.byteLength;
        }
        return await writeBuilder(handle, source);
    } finally {
        await handle.close();
    }
};

export interface OpenFileOptions extends OpenOptions, ReadFileOptions {
    writeBack?: boolean;
}

export const openSnapshotFile = async <S extends SchemaShape>(
    schema: Schema<S>,
    path: string,
    options: OpenFileOptions = {},
): Promise<OpenResult<S>> => {
    const result = await schema.open(await readSnapshotFile(path, options), options);
    if (result.report.migrated && options.writeBack) await writeSnapshotFile(path, result.bytes);

    return result;
};
