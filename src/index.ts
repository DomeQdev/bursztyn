export { defineSchema, migration, Schema } from "./schema.ts";
export type { OpenOptions, OpenResult, SchemaDefinition } from "./schema.ts";

export {
    defineMigrations,
    generateCommand,
    isBundle,
    todo,
    MissingMigrationsError,
    SchemaDriftError,
    UnfinishedMigrationError,
    type MigrationBundle,
    type MigrationBundleInput,
} from "./bundle.ts";

export {
    ConfigError,
    DEFAULT_IMPORT_FROM,
    DEFAULT_OUT,
    deriveName,
    resolveHeaders,
    resolveTargets,
    type ConfigFile,
    type HeaderInput,
    type HeaderTarget,
    type Overrides,
    type Target,
    type TargetInput,
} from "./config.ts";

export {
    describeChange,
    enumChange,
    enumChanges,
    fieldsNeedingData,
    isEmptyChange,
    planGeneration,
    renameCandidates,
    renderField,
    suggestName,
    type EnumChange,
    type GeneratedFile,
    type GenerateOptions,
    type GenerateResult,
    type SchemaChange,
} from "./generate.ts";

export {
    emptyJournal,
    parseJournal,
    snapshotManifest,
    type Journal,
    type JournalEntry,
    type SchemaSnapshot,
} from "./journal.ts";

export { SnapshotBuilder } from "./builder.ts";

export {
    migrateSnapshot,
    resolveChain,
    type EnumRemaps,
    type FieldDefinitions,
    type MigrateOptions,
    type Migration,
    type MigrationContext,
    type MigrationReport,
    type MigrationStep,
    type MigrationStepReport,
    type MigrationTarget,
    type PreviousSnapshot,
} from "./migrate.ts";

export {
    assembleSnapshot,
    createReaders,
    createReadersFromHeader,
    createReadersFromLayout,
    diffManifest,
    inspect,
    isSnapshot,
    layoutFromManifest,
    readHeader,
    readSchemaHash,
    readSchemaVersion,
    FORMAT_VERSION,
    type FieldStat,
    type ManifestEntry,
    type SnapshotHeader,
    type SnapshotInfo,
} from "./format.ts";

export { compileSchema, type CompiledSchema, type FieldLayout } from "./layout.ts";

export { openRangedSnapshot, RangedSnapshot, type RangedOptions, type RangeRead } from "./ranged.ts";

export {
    openSnapshotFile,
    readSnapshotFile,
    readSnapshotHeaderFile,
    writeSnapshotFile,
    type OpenFileOptions,
    type ReadFileOptions,
} from "./io.ts";

export {
    BursztynError,
    CarryConflictError,
    FormatError,
    formatDiff,
    MigrationDataLossError,
    MigrationPathError,
    RetiredSignatureError,
    SchemaMismatchError,
    UnknownSignatureError,
    type FieldDiff,
} from "./errors.ts";

export { StringInterner, StringReader, stringTable } from "./strings.ts";

export {
    bucketArray,
    chunkedArray,
    codedArray,
    enumArray,
    enumColumn,
    flagsArray,
    flagsColumn,
    hashLookup,
    keyedIndex,
    multiBucketArray,
    numArray,
    pairIndex,
    rawBytes,
    singleStringRef,
    sortedU32Index,
    stringRefArray,
    trigramIndex,
    BucketArrayBuilder,
    BucketArrayReader,
    ChunkedArrayBuilder,
    ChunkedArrayField,
    ChunkedArrayReader,
    EnumArrayBuilder,
    EnumArrayField,
    FlagsArrayBuilder,
    FlagsArrayField,
    HashLookupBuilder,
    HashLookupReader,
    KeyedIndexBuilder,
    KeyedIndexReader,
    MultiBucketArrayBuilder,
    NumArrayBuilder,
    PairIndexBuilder,
    PairIndexReader,
    RawBytesBuilder,
    SingleStringRefBuilder,
    SortedU32IndexBuilder,
    SortedU32IndexReader,
    StringRefArrayBuilder,
    TrigramIndexBuilder,
    TrigramIndexReader,
    type CodedOptions,
    type EnumCodes,
    type EnumColumnSpec,
    type EnumMembers,
    type EnumName,
    type EnumSource,
    type EnumValue,
    type FlagCodes,
    type FlagsColumnSpec,
    type IntegerArrayConstructor,
    type MultiBucketArrayReader,
} from "./fields/index.ts";

export {
    f32,
    f64,
    i8,
    i16,
    i32,
    i32Pair,
    numColumn,
    stringRef,
    u8,
    u16,
    u32,
    type ColumnReadValue,
    type ColumnSpec,
    type Columns,
    type ColumnView,
    type ColumnWriteValue,
    type NumColumnSpec,
    type NumOptions,
    type StringRefColumnSpec,
} from "./columns.ts";

export { fieldFromSignature } from "./registry.ts";

export { renderRuntimeHeader, RUNTIME_HEADER_NAME } from "./cpp/runtime.ts";
export { renderSnapshotHeader, type CppHeaderOptions } from "./cpp/snapshot.ts";

export { fmix32, hashChars, hashPair, hashState, hashString } from "./hash.ts";

export type {
    AnyTypedArray,
    BuilderContext,
    Builders,
    BuilderOf,
    Constants,
    ConstantValue,
    Field,
    FieldSection,
    NamedSection,
    ReaderContext,
    ReaderOf,
    Readers,
    SchemaShape,
    SnapshotSource,
    TypedArrayConstructor,
} from "./types.ts";
