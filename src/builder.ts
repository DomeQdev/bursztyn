import { BursztynError } from "./errors.ts";
import { assembleSnapshot, type EmittedField } from "./format.ts";
import type { CompiledSchema } from "./layout.ts";
import { StringInterner } from "./strings.ts";
import type { AnyTypedArray, Builders, BuilderContext, SchemaShape } from "./types.ts";

const asBytes = (data: AnyTypedArray): Uint8Array =>
    new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

export class SnapshotBuilder<S extends SchemaShape = SchemaShape> {
    public readonly builders: Builders<S>;
    public readonly strings: StringInterner;
    private readonly carried = new Map<string, Uint8Array[]>();

    constructor(
        public readonly compiled: CompiledSchema<S>,
        public readonly version: number = 0,
        strings?: StringInterner,
    ) {
        this.strings = strings ?? new StringInterner();

        const builders: Record<string, unknown> = {};
        for (const entry of this.compiled.layout) {
            // One context per field so a builder can name itself in an error —
            // a RangeError then points at the field, at the push that caused it.
            const ctx: BuilderContext = { strings: this.strings, name: entry.name };
            builders[entry.name] = entry.field.createBuilder(ctx);
        }

        this.builders = builders as Builders<S>;
    }

    carry(name: string, sections: Uint8Array[]) {
        const entry = this.compiled.layoutByName[name];
        if (!entry) throw new BursztynError(`Cannot carry unknown field "${name}".`);
        if (sections.length !== entry.sectionCount) {
            throw new BursztynError(
                `Cannot carry "${name}": got ${sections.length} sections, schema expects ${entry.sectionCount}.`,
            );
        }
        this.carried.set(name, sections);
    }

    isCarried(name: string): boolean {
        return this.carried.has(name);
    }

    emit(): EmittedField[] {
        return Array.from(this.emitEach());
    }

    /**
     * The fields one at a time, each finalised only when it is asked for.
     *
     * Finalising is where an index turns into its tables — a hash lookup into
     * three columns of up to three times as many slots as it has keys — so
     * doing every field before the first byte is written holds all of that at
     * once. A consumer
     * that writes a field and lets go of it before pulling the next (see
     * `writeSnapshotFile`) never holds more than one.
     */
    *emitEach(): Generator<EmittedField, void, undefined> {
        for (const entry of this.compiled.layout) {
            const carried = this.carried.get(entry.name);
            if (carried) {
                yield { name: entry.name, signature: entry.signature, sections: carried };
                continue;
            }

            const sections = entry.field.finalize((this.builders as any)[entry.name], entry.name);
            if (sections.length !== entry.sectionCount) {
                throw new BursztynError(
                    `Field "${entry.name}" emitted ${sections.length} sections, expected ${entry.sectionCount}.`,
                );
            }

            yield {
                name: entry.name,
                signature: entry.signature,
                sections: sections.map((section) => asBytes(section.data)),
            };
        }
    }

    build(): Uint8Array {
        return assembleSnapshot(this.emit(), this.compiled.hash, this.version);
    }

    buildShared(): SharedArrayBuffer {
        const bytes = assembleSnapshot(
            this.emit(),
            this.compiled.hash,
            this.version,
            (byteLength) => new SharedArrayBuffer(byteLength),
        );
        return bytes.buffer as SharedArrayBuffer;
    }
}
