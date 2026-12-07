// Every field type, one file per family. A snapshot is read back through
// `registry.ts`, which maps a signature string to one of these constructors,
// so adding a field here means registering it there too.
export {
    numArray,
    rawBytes,
    singleStringRef,
    stringRefArray,
    NumArrayBuilder,
    RawBytesBuilder,
    SingleStringRefBuilder,
    StringRefArrayBuilder,
} from "./flat.ts";
export { hashLookup, HashLookupBuilder, HashLookupReader } from "./hashLookup.ts";
export { trigramIndex, TrigramIndexBuilder, TrigramIndexReader } from "./trigramIndex.ts";
export { sortedU32Index, SortedU32IndexBuilder, SortedU32IndexReader } from "./sortedU32Index.ts";
export {
    bucketArray,
    multiBucketArray,
    BucketArrayBuilder,
    BucketArrayReader,
    MultiBucketArrayBuilder,
    type MultiBucketArrayReader,
} from "./bucketArray.ts";
export { keyedIndex, KeyedIndexBuilder, KeyedIndexReader } from "./keyedIndex.ts";
export {
    chunkedArray,
    codedArray,
    ChunkedArrayBuilder,
    ChunkedArrayField,
    ChunkedArrayReader,
    type CodedOptions,
    type IntegerArrayConstructor,
} from "./coded.ts";
export { pairIndex, PairIndexBuilder, PairIndexReader } from "./pairIndex.ts";
export {
    enumArray,
    enumColumn,
    EnumArrayBuilder,
    EnumArrayField,
    type EnumCodes,
    type EnumColumnSpec,
    type EnumMembers,
    type EnumName,
    type EnumSource,
    type EnumValue,
} from "./enum.ts";
export {
    flagsArray,
    flagsColumn,
    FlagsArrayBuilder,
    FlagsArrayField,
    type FlagCodes,
    type FlagsColumnSpec,
} from "./flags.ts";
