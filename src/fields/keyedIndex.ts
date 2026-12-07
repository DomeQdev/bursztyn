import type { BuilderContext, Field, FieldSection, NamedSection, ReaderContext } from "../types.ts";
import type { StringInterner } from "../strings.ts";
import { namedSectionOf, type ColumnSpec, type ColumnView, type ColumnWriteValue, type ValueCheck } from "../columns.ts";
import { HashLookupBuilder, HashLookupReader } from "./hashLookup.ts";
import { BucketArrayBuilder, BucketArrayReader, checkOf } from "./bucketArray.ts";

export class KeyedIndexBuilder<S extends ColumnSpec> {
    private lookup = new HashLookupBuilder();
    private buckets: BucketArrayBuilder<S>;
    private readonly check: ValueCheck | undefined;
    private readonly label: string;

    constructor(spec: S, strings: StringInterner, label = "data") {
        // The lists are always a plain builder, checked here once per `add`:
        // `buckets.push` below then sees one kind of builder in every index,
        // enum or not — two kinds made every `add` 15–20% slower.
        this.check = checkOf(spec);
        this.label = label;
        const plain = this.check ? ({ ...spec, check: undefined } as S) : spec;
        this.buckets = new BucketArrayBuilder(plain, strings, label);
    }

    add(key: string, values: ArrayLike<ColumnWriteValue<S>>) {
        this.lookup.add(key, this.buckets.bucketCount);
        const check = this.check;
        if (check === undefined) {
            for (let i = 0; i < values.length; i++) this.buckets.push(values[i]);
        } else {
            for (let i = 0; i < values.length; i++) {
                const value = values[i] as number;
                // The index is read only to word the error: reading `values`
                // marks the buffer as handed out, which stops it growing in place.
                if (!check.accepts(value)) check.refuse(this.label, value, this.buckets.values.length);
                this.buckets.push((value >>> 0) as ColumnWriteValue<S>);
            }
        }
        this.buckets.endBucket();
    }

    finalize() {
        const lk = this.lookup.finalize();
        const bk = this.buckets.finalize();
        return { ...lk, ptr: bk.ptr, data: bk.data };
    }
}

export class KeyedIndexReader<S extends ColumnSpec> {
    constructor(
        private lookup: HashLookupReader,
        /** The lists themselves, indexed by what `findIndex` returns. */
        public readonly buckets: BucketArrayReader<S>,
    ) {}

    /**
     * The bucket `key` was added as, or `undefined`. `buckets.ptr` and
     * `buckets.data` then read the list in place, without the typed-array view
     * `find` creates per call — a quarter of what a hit costs.
     */
    findIndex(key: string): number | undefined {
        return this.lookup.find(key);
    }

    find(key: string): ColumnView<S> | undefined {
        const bucketIdx = this.lookup.find(key);
        if (bucketIdx === undefined) return undefined;
        return this.buckets.slice(bucketIdx);
    }
}

class KeyedIndexField<S extends ColumnSpec> implements Field<KeyedIndexBuilder<S>, KeyedIndexReader<S>> {
    sectionCount = 5;
    constructor(readonly spec: S) {}
    signature() {
        return `keyedIndex:${this.spec.tag}`;
    }
    namedSections(): NamedSection[] {
        return namedSectionOf(this.spec, 4);
    }
    createBuilder(ctx: BuilderContext) {
        return new KeyedIndexBuilder(this.spec, ctx.strings, ctx.name);
    }
    finalize(builder: KeyedIndexBuilder<S>): FieldSection[] {
        const finalised = builder.finalize();
        return [
            { data: finalised.keysLow },
            { data: finalised.keysHigh },
            { data: finalised.values },
            { data: finalised.ptr },
            { data: finalised.data },
        ];
    }
    createReader(ctx: ReaderContext): KeyedIndexReader<S> {
        const lookup = new HashLookupReader(
            ctx.view(0, Uint32Array),
            ctx.view(1, Uint32Array),
            ctx.view(2, Uint32Array),
        );
        const ptr = ctx.view(3, Uint32Array);
        const data =
            this.spec.kind === "num"
                ? (ctx.view(4, this.spec.ctor as any) as ColumnView<S>)
                : (ctx.view(4, Uint32Array) as ColumnView<S>);
        const buckets = new BucketArrayReader(ptr, data, this.spec);
        return new KeyedIndexReader(lookup, buckets);
    }
}

export const keyedIndex = <S extends ColumnSpec>(spec: S) => new KeyedIndexField(spec);
