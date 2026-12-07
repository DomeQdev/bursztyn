import type { AnyTypedArray, BuilderContext, Field, FieldSection, NamedSection, ReaderContext } from "../types.ts";
import { fmix32, hashState } from "../hash.ts";
import type { StringInterner, StringReader } from "../strings.ts";
import {
    ColumnStore,
    columnsSignature,
    namedColumnSections,
    readColumns,
    readColumnValue,
    type Columns,
    type ColumnSpec,
    type ColumnView,
    type ColumnReadValue,
    type ColumnWriteValue,
} from "../columns.ts";
import { HashLookupBuilder, HashLookupReader } from "./hashLookup.ts";

/**
 * The (a, b) pair as the two halves of a table key.
 *
 * `fmix32` is murmur's avalanche and is a bijection, so distinct pairs stay
 * distinct — a hit on both halves is still an exact match, and `find` needs no
 * verification column. What it buys is the *placement*: the table probes from
 * `lo & mask`, so everything about a lookup's cost is in how `lo` is made.
 *
 * The high half is folded into the low one before mixing, so both components
 * spread the placement. Keying the slot on `b` alone — which is what the two
 * placements before this one did, raw and then mixed — turned a million
 * (route, stopSeq) pairs with fifty distinct `stopSeq` values into fifty probe
 * chains of twenty thousand entries each. It stays a bijection: `hi` fixes `a`,
 * and for a fixed `a` the low half is a bijection of `b`. `a + 1` keeps the
 * high half off zero so an ordinary pair never hits the empty-slot sentinel.
 *
 * The placement is part of the snapshot, which is why the signature carries a
 * generation (`pairIndex3`). The earlier two are retired — see `registry.ts`.
 */
const pairKey = (a: number, b: number): void => {
    const hi = fmix32((a + 1) >>> 0);
    hashState.hi = hi;
    hashState.lo = fmix32((b ^ hi) >>> 0);
};

export class PairIndexBuilder<C extends Columns> {
    private lookup = new HashLookupBuilder();
    private store: ColumnStore<C>;
    private count = 0;

    constructor(columns: C, strings: StringInterner, label?: string) {
        this.store = new ColumnStore(columns, strings, label);
    }

    add(a: number, b: number, item: { [K in keyof C]: ColumnWriteValue<C[K]> }) {
        pairKey(a, b);
        this.lookup.addSplit(hashState.lo, hashState.hi, this.count);
        this.store.push(item);
        this.count++;
    }

    finalize() {
        return {
            lookup: this.lookup.finalize(),
            columns: this.store.finalize(),
        };
    }
}

export class PairIndexReader<C extends Columns> {
    private readonly keys: string[];
    private readonly specs: ColumnSpec[];
    // `columns` again, in key order. `find` reads through this rather than
    // `columns[key]`: looking a view up by name on every column of every hit
    // was a fifth to a quarter of what building the row cost on V8.
    private readonly views: AnyTypedArray[];

    constructor(
        private lookup: HashLookupReader,
        spec: C,
        /** The column views, indexed by what `findIndex` returns. */
        public readonly columns: { [K in keyof C]: ColumnView<C[K]> },
        private strings: StringReader,
    ) {
        this.keys = Object.keys(spec);
        this.specs = this.keys.map((key) => spec[key]);
        this.views = this.keys.map((key) => columns[key] as AnyTypedArray);
    }

    /**
     * The row `(a, b)` was added as, or `undefined`. `columns.x[row]` then
     * reads a value without the object `find` builds per hit — which is about
     * half of what a hit costs on a large index.
     */
    findIndex(a: number, b: number): number | undefined {
        pairKey(a, b);
        return this.lookup.findByHashSplit(hashState.lo, hashState.hi);
    }

    find(a: number, b: number): { [K in keyof C]: ColumnReadValue<C[K]> } | undefined {
        const idx = this.findIndex(a, b);
        if (idx === undefined) return undefined;

        const { keys, specs, views, strings } = this;
        const result: Record<string, unknown> = {};
        for (let i = 0; i < keys.length; i++) {
            result[keys[i]] = readColumnValue(specs[i], views[i] as any, idx, strings);
        }
        return result as { [K in keyof C]: ColumnReadValue<C[K]> };
    }
}

class PairIndexField<C extends Columns> implements Field<PairIndexBuilder<C>, PairIndexReader<C>> {
    readonly sectionCount: number;
    constructor(readonly columns: C) {
        this.sectionCount = 3 + Object.keys(columns).length;
    }
    signature() {
        return `pairIndex3:${columnsSignature(this.columns)}`;
    }
    namedSections(): NamedSection[] {
        return namedColumnSections(this.columns, 3);
    }
    createBuilder(ctx: BuilderContext) {
        return new PairIndexBuilder(this.columns, ctx.strings, ctx.name);
    }
    finalize(builder: PairIndexBuilder<C>): FieldSection[] {
        const { lookup, columns } = builder.finalize();
        return [
            { data: lookup.keysLow },
            { data: lookup.keysHigh },
            { data: lookup.values },
            ...columns.map((data) => ({ data })),
        ];
    }
    createReader(ctx: ReaderContext): PairIndexReader<C> {
        const lookup = new HashLookupReader(
            ctx.view(0, Uint32Array),
            ctx.view(1, Uint32Array),
            ctx.view(2, Uint32Array),
        );
        const views = readColumns(this.columns, ctx, 3);
        return new PairIndexReader(lookup, this.columns, views, ctx.strings);
    }
}

export const pairIndex = <C extends Columns>(columns: C) => new PairIndexField(columns);
