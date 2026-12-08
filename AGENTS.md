# AGENTS.md

`bursztyn-db` — zero-copy columnar snapshots for TypeScript, with generated migrations. The package is
`bursztyn-db`; the CLI command is `bursztyn`.

Two halves. Read the one that matches what you are doing:

- **[Using bursztyn in a project](#using-bursztyn-in-a-project)** — you are changing a schema, filling
  in a migration, or debugging a snapshot that will not open. Start here; this is most of the file.
- **[Working on bursztyn itself](#working-on-bursztyn-itself)** — you are editing this library's source.

`README.md` explains *why* the library is shaped this way and documents every field type. This file
is the operating manual: what to run, what to edit, and what never to touch.

---

## Using bursztyn in a project

### Shape of a bursztyn project

```
bursztyn.config.json      { "schema": "./src/schema.ts", "out": "./amber" }
src/schema.ts             your `fields`, plus defineSchema({ fields, migrations })
amber/                    the migrations folder ("out")
  index.ts                GENERATED — the bundle your schema imports
  0001_add_stop_bearing.ts    one file per version — the only files you edit
  meta/
    _journal.json         GENERATED — the ordered list of versions
    0000_snapshot.json    GENERATED — the schema as it was at each version
    0001_snapshot.json
*.brsz                    snapshots — build artifacts, not source
```

Before changing anything, find out where the project stands:

```
bursztyn status           # per-schema check; exits non-zero if anything needs attention
```

The CLI has to import the schema module, so a `.ts` schema needs Bun, Deno, or Node >= 22.18. The
binary starts under Node and re-runs itself under `bun` from PATH if Node cannot load the module.

### The one rule

**Generated files are generated.** Inside `amber/` you edit exactly four things, all in a migration
file (`NNNN_*.ts`):

1. the body of `up()`,
2. the `pending` array — you *delete names from* it,
3. `rebuilds`, when you need to take over a field that would otherwise be carried,
4. the targets in `remaps` — the `""` placeholders the CLI writes for removed enum members and flags.

Everything else — `index.ts`, `meta/*.json`, and a migration's `id` / `defines` / `renames` /
`drops` — was written to match a recorded diff. The CLI diffs your schema against `meta/`, so
editing `meta/` makes the next `generate` describe a change that never happened, and editing
`index.ts` only desynchronises it from the journal that regenerates it.

### The loop

1. Edit `fields` in the schema module. **Do not touch `version`** — with a generated bundle
   `defineSchema` throws if `version` is present at all.
2. Run `bursztyn generate` (add `--only <name>` when the project has several schemas).
3. If the output says *"N fields need data"*, open the file it names. For each `todo("x")`:
   replace it with code that fills the field (or delete it — see
   [pending but nothing to do](#when-a-field-is-pending-but-nothing-needs-doing)), then delete `"x"`
   from `pending`. Delete the whole `pending: [...]` line once it is empty.
4. `bursztyn status` — must report every schema up to date and exit 0.
5. Run the project's tests. A test that opens an old fixture through
   `schema.open(bytes, { migrate: true })` is what actually exercises the migration; `status` only
   checks that the chain is complete.

`generate` exits non-zero while anything is still `pending`, and `defineSchema` throws at import
until `pending` is empty — a half-finished migration cannot start the app or pass CI.

### What kind of change is this?

| Change to `fields` | The CLI writes | You write |
| --- | --- | --- |
| Add a field | `defines: { x: … }` + `pending: ["x"]` | `up()` that fills `x`, then clear `pending` |
| Remove a field | `drops: ["x"]` | nothing — `generate` exits 0 |
| Rename a field | `renames: { old: "new" }` | nothing — the bytes are carried |
| Change a field's type | `defines: { x: <new ctor> }` + `pending: ["x"]` | `up()` that recomputes `x` from `previous` |
| Reorder fields | a migration with nothing in it | nothing — but it still costs a version |
| Add, insert or renumber an enum member or flag | `defines: { x: … }` with the members written out | nothing — values and bits are renumbered by name |
| Remove or rename an enum member or flag | the above + `remaps: { x: { Old: "" } }` + `pending: ["x"]` | each target in `remaps`, then clear `pending` — see [enums](#enums) |
| Same layout, new *meaning* | **nothing at all** | see below |

**The last row is the trap.** The schema hash covers each field's name, signature, section span and
position — not what its values mean. Switching `stopLat` from metres to centimetres, or changing how
a `trigramIndex` gets populated, produces no diff, no migration and no error: old snapshots keep
loading, with stale values. There is no "empty migration" escape hatch in the CLI. Either

- rebuild the snapshot from source (the normal answer — snapshots are build artifacts), or
- make the change visible in the layout so the tooling can see it: rename the field to its new
  meaning (`stopLatM` → `stopLatCm`) and treat it as **drop + add**, which gives you a `pending`
  slot to convert the old values in. See the next section for how to get drop + add without a TTY.

A column of codes that stand for names — a mode, a kind, a status — is exactly this trap as a
`numArray(Uint8Array)`: insert a member in the middle and every later code means something else.
Make it an `enumArray(TheEnum)` instead — or `enumColumn(TheEnum)` inside a bucket or index field, and
`flagsArray` / `flagsColumn` when a row holds several at once — and the member names become part of
the layout.

The same goes for a number kept as a scaled integer, such as degrees as microdegrees: declare the
factor, `numArray(Int32Array, { scale: 1e6 })` or `i32Pair({ scale: 1e6 })`, and it becomes part of
the signature (`num:Int32Array*1000000`). Changing it is then a type change: `pending`, and an `up()`
that rescales. Bursztyn neither multiplies nor divides: you write the scaled integers and read them
back as they are, and the spec keeps the factor as `.scale`.

### Enums

Four constructors, one mechanism. Each takes a numeric `enum` or a `{ Name: 0, … } as const` object:

| | One value per row | A bitmask per row |
| --- | --- | --- |
| A field of its own | `enumArray(Mode)` | `flagsArray(Access)` |
| A column in `bucketArray` / `multiBucketArray` / `keyedIndex` / `pairIndex` | `enumColumn(Mode)` | `flagsColumn(Access)` |

They store the enum's own numbers: `readers.x[i] === Mode.Tram` and `(mask & Access.Ramp) !== 0` are
plain number operations. The signature lists the members — `enum:Bus=0,Tram=1` for a field,
`enum:Bus=0:Tram=1` inside a column tag, `flags:Step=0,Ramp=1` with bit numbers for flags — sorted by
number, so reordering the declaration of explicitly valued members is not a change, but anything
that moves a number is. Flags must be single bits; `None = 0` and combinations are aliases and stay
out of the signature.

When a member list changes and nothing else about the field does, the generated step `defines` the
new lists written out as object literals — never `enumArray(Mode)`, because `Mode` keeps changing and
the step must not. At migrate time old values are matched to new ones **by name**, and only the enum
and flags sections are rewritten (flags bit by bit); everything else in the field is carried as
bytes. Nothing to write. A field that changed in more than its member lists — a column added beside
the enum — is an ordinary type change: `pending`, and `up()`.

A member that is gone needs a decision, so the CLI writes `remaps: { x: { Tram: "" } }` — or
`remaps: { x: { mode: { Tram: "" } } }`, one map per column, for a field with several — and puts `x`
in `pending`. Replace each `""` with the member its rows become, or `null` when no snapshot should
hold it (a row that does fails the migration). A flag can also be `false`, which clears the bit. If a
new member took the old one's number, the generated comment says so — that is usually a rename, and
the answer is the new name. Then delete `x` from `pending`. A `""` left after that is refused at
import. To compute the field yourself instead, add `x` to `rebuilds`, delete its `remaps` entry, and
fill it in `up()` — writing to it without `rebuilds` is a `CarryConflictError`.

### Renames, and how to avoid the interactive prompt

A field that disappears while another appears with the same signature is ambiguous — rename, or drop
plus add? The CLI asks:

```
? Is stopName renamed to stopLabel (both stringRefArray)? [y/N]
```

**Outside a TTY it refuses and exits 1.** An agent running non-interactively has two ways through:

- It *is* a rename → `bursztyn generate --rename stopName=stopLabel` (with `--only <name>` if the
  project has several schemas — `--rename` and `--name` both require it).
- It is *not* a rename, and you want the old values converted into the new field → **split it across
  two `generate` runs, add first**:

  1. Add `stopLatCm` while `stopLatM` is still in `fields`. Only an addition, so nothing is
     ambiguous. Fill `up()` by reading `previous.get<Int32Array>("stopLatM")` and converting.
  2. Now remove `stopLatM` and generate again. Only a removal, so nothing is ambiguous, and the CLI
     writes the whole `drops` migration itself.

  Doing it in the other order loses the data: once step 1 has dropped the field, step 2's `previous`
  no longer has it to read from.

### Writing `up()`

```ts
up({ previous, builders, strings, carried, log }) { … }
```

| Name | Is |
| --- | --- |
| `previous` | The **input** snapshot, read generically: `get<T>(name)` (throws if absent), `tryGet<T>`, `has`, `signature`, `names`, `strings`, `version`. Names are the **old** ones — a field renamed by this step is still under its old name here. |
| `builders` | The output builders, typed from your schema. Unknown names stay open, because a mid-chain step may touch fields the current schema no longer has. |
| `strings` | The interner, hydrated from the old string table. Existing ids stay valid, so every carried `stringRefArray` keeps resolving; `strings.add(s)` appends and returns an id. |
| `carried` | `Set` of the fields copied over untouched. |
| `log` | The `log` callback passed to `migrate()`, if any. |

Rules the library enforces, so follow them deliberately:

- **Only write fields listed in `defines` or `rebuilds`.** Everything a migration does not mention is
  memcpy'd from the old snapshot. Writing to a carried field throws `CarryConflictError` instead of
  silently discarding the write — if you really do need to recompute it, add it to `rebuilds`.
- **Never rebuild the string table by hand.** Use `strings` / `pushString`; ids must stay stable.
- **Push exactly one value per entity** into a new parallel column, in the same order as the column
  you are deriving it from. Nothing checks the count for you, and a short column silently misaligns
  every index built over it.
- **Read from `previous`, don't recompute from source data.** Migrating a large snapshot is supposed
  to cost about what copying it costs. Re-deriving a field from the original CSV inside `up()`
  throws that away — if that is genuinely what you want, rebuild the snapshot instead.
- `up` may be `async`.

A field that had bytes before and none after is a `MigrationDataLossError` unless you listed it in
`drops` — so an `up()` that forgets to fill something fails loudly rather than shipping a hole.

#### Builder cheat sheet

What to call inside `up()`, and in any snapshot builder:

| Field | Write with |
| --- | --- |
| `stringTable()` | `strings.add(s)` returns an id — never build it directly |
| `singleStringRef()` | `.set(s)` |
| `stringRefArray()` | `.pushString(s)` or `.pushId(id)` |
| `numArray(Ctor)` | `.push(n)`, `.pushMany(arr)`, `.setFrom(arr)` |
| `rawBytes()` | `.set(u8)` |
| `bucketArray(spec)` | `.addBucket([…])`, or `.push(v)` … `.endBucket()` |
| `multiBucketArray({…})` | `.addBucket([{col: v}, …])`, or `.push({col: v})` … `.endBucket()` |
| `hashLookup({ verifyVia })` | `.add(key, rowIndex)`, or `.addPair(prefix, suffix, rowIndex)` for a key in two parts |
| `keyedIndex(spec)` | `.add(key, values)` |
| `pairIndex({…})` | `.add(a, b, {col: v})` |
| `sortedU32Index()` | `.add(key, value)` |
| `trigramIndex()` | `.addEntry(rowIndex, name)` |
| `codedArray(Ctor, { delta? })` | `.push(n)`, `.pushMany(arr)`, `.setFrom(arr)` |
| `enumArray(Enum)` | `.push(Enum.X)`, `.pushMany(arr)`, `.setFrom(arr)` — a non-member is a `RangeError` |
| `flagsArray(Enum)` | `.push(Enum.A \| Enum.B)`, `.pushMany(arr)`, `.setFrom(arr)` — a bit no flag names is a `RangeError` |
| `chunkedArray(Ctor, { delta? })` | `.push(n)` … `.endChunk()`, or `.addChunk([…])` |

Every bucket-shaped builder needs one bucket per entity, in entity order — `addBucket([])` for an
empty one. Skipping a bucket shifts every later row. The same goes for chunks: `endChunk()` an empty
one rather than skipping it, and close the last one — values left after it fail the build.

```ts
// 0001_add_stop_bearing.ts — filled in
export default migration({
    id: "0001_add_stop_bearing",
    defines: { stopBearing: numArray(Uint16Array) },
    up({ previous, builders }) {
        const lat = previous.get<Int32Array>("stopLat");
        const lon = previous.get<Int32Array>("stopLon");
        for (let i = 0; i < lat.length; i++) {
            builders.stopBearing.push(bearingOf(lat[i], lon[i]));
        }
    },
});
```

#### When a field is `pending` but nothing needs doing

Sometimes the CLI marks a field as needing data when the migration will in fact carry it. The common
case is an index whose signature names another field: `hashLookup({ verifyVia: "stopId" })` has the
signature `hashLookup:stopId`, so renaming `stopId` changes the lookup's signature too, and the CLI
puts the lookup in `defines` and `pending` alongside the rename.

At migrate time the rename is applied to the signature before the carry check, so the lookup is
carried unchanged and needs no code at all. **Delete the `todo()` and the name from `pending`, and
write nothing.** Rebuilding it by hand instead gets you a `CarryConflictError`, which is the library
telling you the same thing.

### Reading snapshots at runtime

```ts
schema.read(bytes);                                   // strict — throws SchemaMismatchError on any drift
await schema.open(bytes, { migrate: true });          // { readers, bytes, report }
await schema.migrate(bytes, { log, shared });         // { bytes, report } — just the upgrade
await openSnapshotFile(schema, path, { migrate: true, writeBack: true });
schema.matches(bytes);                                // boolean, never throws
schema.diff(bytes);                                   // FieldDiff[] — what changed
```

`open()` migrates by default; pass `migrate: false` to make an old snapshot an error instead.
`writeBack: true` persists the migrated bytes back over the file. `report.migrated` is `false` when
the snapshot was already current, and each `report.steps[i]` lists `carried` / `rebuilt` /
`remapped` (enums renumbered by name) / `added` / `dropped` / `renamed` plus `bytesBefore` /
`bytesAfter`.

Migrations only run **forward**. A snapshot written by a newer build than the one reading it is a
`MigrationPathError`, never a bad read.

### Errors, and what each one means you should do

**At import (the app refuses to start):**

| Error | Fix |
| --- | --- |
| `SchemaDriftError` — "Your schema has changes that are not in a migration" | Run `bursztyn generate` (`--only <name>` if it names one). Do **not** delete `amber/` or edit `index.ts`. |
| `UnfinishedMigrationError` — "these fields are still placeholders" | Fill in `up()` in the named file, then delete those names from `pending`. |
| `MissingMigrationsError` — "no migrations have been generated yet" | Run `bursztyn generate` once; it initialises the folder at version 0. |
| "`version` is managed by the bursztyn CLI" | Remove `version:` from `defineSchema()`. The bundle owns it. |
| "A schema needs exactly one `stringTable()` field" | Add one, or remove the duplicate. |
| "The last migration lands on version N but the schema declares M" | Hand-written `migrations` array only — the chain does not reach the declared version. |

**While migrating:**

| Error | Fix |
| --- | --- |
| `MigrationDataLossError` | A field that had bytes has none now. Fill it in `up()`, or list it in `drops` to confirm the loss is intended. |
| `CarryConflictError` | You wrote to an auto-carried field. Either drop the code (it was already carried) or add the field to `rebuilds`. |
| `MigrationPathError` | A gap in the chain, or a snapshot newer than this build. Migrations never run backwards. |
| "does not land on the current schema" | The named field is in the schema but nothing creates it (add to `defines`), or survives but is not in the schema (add to `drops` or `renames`). |
| `Migration placeholder for "x" was never filled in` | A `todo()` is still in `up()` — you cleared `pending` without writing the code. |
| `RangeError` naming a field at a `push` | The value overflows that typed array. Widen the field — itself a schema change, and a migration — or clamp the value. For an enum, the value is not a member; for flags, it sets a bit no flag names. |
| `cannot renumber enum "x"` / `cannot renumber flags "x.col"` | A member is gone and `remaps` does not place it, names a key the old list never had, or targets a non-member. Do what the listed line says. |
| `row N holds M` / `row N has M, which remaps.x sends to null` | A snapshot still holds a member you declared extinct. Map it to a member (or, for a flag, `false`) instead, or rebuild the snapshot. |
| `has remaps.x, but "x" has no enum or flags whose members change` | Remove the entry — the field is carried, or in `rebuilds`. |
| `remaps.x.col, but "col" is not an enum or flags column` | Remove the entry, or fix the column name. |

**When reading:**

| Error | Fix |
| --- | --- |
| `SchemaMismatchError` | The snapshot predates this build. Use `open(bytes, { migrate: true })`, or rebuild it. The message prints the field-level diff. |
| `UnknownSignatureError` | Written by a newer bursztyn, or by a custom field type this build does not register. |
| `RetiredSignatureError` | The snapshot holds a field layout 2.0 dropped (`pairIndex:` / `pairIndex2:`). Open it once with bursztyn-db 1.x and write it back — the project's migrations move it to `pairIndex3` — or rebuild it. It also surfaces while migrating, since a migration reads the old snapshot first. |
| `FormatError: … ended after N of M bytes` | Truncated file. |
| `FormatError: Chunk N was not fetched` | A reader from `chunks(name, from, to)` holds only that run. Ask for a range that covers the chunk. |
| "A ranged read cannot migrate" | `openRanged` needs a snapshot at the schema's exact version. Rebuild it, or read it whole with `open(bytes, { migrate: true })`. |

**From the CLI:**

| Message | Fix |
| --- | --- |
| "Ambiguous change: X disappeared and Y appeared" | `--rename X=Y`, or use the two-step split above. Outside a TTY it will not guess. |
| "`--name` and `--rename` apply to one schema" | Add `--only <name>`. |
| "exports N schemas" | Add `--export <name>`, or give each one an entry in `schemas`. |
| "Could not import … Node cannot import TypeScript" | Run under Bun or Node >= 22.18, or point `schema` at a `.js` module. |
| "`./bursztyn-db` has the same name as the package or its CLI" | `out` shadows the package (`bursztyn-db`) for bare specifiers, or the CLI (`bursztyn`) for `bun bursztyn`. Rename it; `./amber` is the default. |

### Several schemas

```json
{ "schemas": ["./src/stops.ts", "./src/routes.ts"], "out": "./amber" }
```

Each schema gets its own subfolder, journal and version numbers — nothing is shared, and adding a
field to one leaves the other where it was. The name comes from the filename, falling back to the
folder for a generic one (`src/routes/schema.ts` → `routes`); `{ "schema": "…", "name": "…" }`
overrides it. `--only <name>` narrows a run and is required by `--name` and `--rename`. Runtime
refusals name the schema, so the command they suggest is always one you can paste.

### C++ headers

A project whose native code reads its snapshots or realtime stores lists them under `cpp` in
`bursztyn.config.json`:

```json
{ "cpp": { "out": "./native/gen", "headers": ["./src/schema.ts", { "schema": "./src/live.ts", "name": "live" }] } }
```

`bursztyn cpp` writes `<out>/bursztyn.hpp` and one `<name>.hpp` per entry; `bursztyn generate` does
the same after recording a schema change, and `bursztyn status` fails while a header on disk differs
from what its schema renders. The headers are generated files: never edit one, and never copy a
number out of a schema into C++ by hand. A value C++ needs that no field carries goes into the
schema's `constants` (`defineSchema({ …, constants })`, `defineRealtimeSchema(…, { constants })`)
and comes out in the header; a field's `scale` is there already as `k<Field>Scale`.

A header refuses bytes of another schema hash or version, so after a schema change the native code
has to be rebuilt against the new header before it can read a new snapshot.

### CI

`bursztyn status` exits non-zero on drift, on unfinished placeholders, on an empty folder, and on a
C++ header that is out of date — run it alongside the type check. It is also the fastest way to
confirm that a schema change is actually finished.

### Never do this

- **Never delete `amber/`, or a file in `meta/`, to make an error go away.** The journal is the only
  record of how existing snapshots reach the current schema; regenerating from scratch makes every
  snapshot in the wild unmigratable, and the error was telling you to run one command.
- **Never edit `meta/*.json` or `amber/index.ts`** to make a hash match.
- **Never set `enforcement.enabled = false`.** It is the CLI's own switch for loading a drifted
  schema; using it in an app disables all three import-time refusals.
- **Never delete a name from `pending` without replacing its `todo()`** — that moves a hard
  import-time error to a runtime one in the middle of a migration.
- **Never renumber, reorder, squash or rewrite migrations that have shipped.** Version numbers are
  positions in the journal, and a snapshot in the wild is sitting at one of them.
- **Never add `version:` back** to a `defineSchema()` that has a generated bundle.
- **Never "fix" a `SchemaMismatchError` by catching it and rebuilding silently.** If a fallback is
  the right call for the project, make it explicit where it happens.

---

## Working on bursztyn itself

```
bun test                  # 292 tests across 20 files
bun run typecheck         # tsc --noEmit
bun run build             # tsc -p tsconfig.build.json → dist/
```

Zero runtime dependencies, and it stays that way. The library targets Bun, Node 18+, Deno and
browsers; only `io.ts` and the CLI (`cli.ts`, `cli/`) touch `node:` modules — `io.ts` behind a
dynamic import, so the library entry never pulls them in.

### Where things live

| File | Holds |
| --- | --- |
| `types.ts` | The `Field` interface every field type implements, and the `Builders`/`Readers` mapped types. |
| `layout.ts` | `compileSchema` — assigns section ids and computes the schema hash. |
| `format.ts` | Binary header, section table, manifest, `assembleSnapshot` (and the `createPrefix` / `placeSection` it shares with the streamed write), `diffManifest`, reader construction. |
| `growable.ts` | `NumberBuffer` and `U32Buffer`, the append-only typed arrays every builder writes into. |
| `hash.ts` | The 64-bit string hash behind every lookup, as two u32 halves in `hashState`. Its output is on disk. |
| `builder.ts` | `SnapshotBuilder` — per-field builders, `carry()` for raw sections, `build()`/`buildShared()`. |
| `fields/` | One file per field family — `flat.ts` (`numArray`, `stringRefArray`, `singleStringRef`, `rawBytes`), `hashLookup.ts`, `trigramIndex.ts`, `sortedU32Index.ts`, `bucketArray.ts` (plus `multiBucketArray`), `keyedIndex.ts`, `pairIndex.ts`, `coded.ts` (`codedArray`, `chunkedArray`), `enum.ts` (`enumArray`, `enumColumn`, and the checked buffer both families write through), `flags.ts` (`flagsArray`, `flagsColumn`) — each holding its builder, reader and `Field`. `fields/index.ts` re-exports them. |
| `coder.ts` | The integer entropy coder behind `coded.ts`: zigzag (and delta), symbol plus extra bits, static rANS. |
| `ranged.ts` | `RangedSnapshot`, `openRangedSnapshot` and `Schema.openRanged` — reading through a byte-range callback. |
| `columns.ts` | Column specs (`u8()` … `stringRef()`) shared by the bucket and index families, and `ColumnStore` — whose `push` is generated per column layout with `new Function` (cached by layout, with the plain loop as the fallback where eval is forbidden). |
| `strings.ts` | `StringInterner` (write), `StringReader` (read), `stringTable()`. |
| `utf8.ts` | Byte-level helpers the string table dedupes and verifies with, without decoding anything. |
| `registry.ts` | `fieldFromSignature` — signature string to field instance. How a snapshot is read without its schema. |
| `schema.ts` | `defineSchema`, the three import-time refusals, `read` / `open` / `migrate`. |
| `migrate.ts` | Chain resolution, per-step auto-carry, and the guardrails (`CarryConflictError`, the data-loss check). |
| `renumber.ts` | Moving enum values and flag bits to new numbers by name: which fields qualify (`renumberable`), the per-section lookup (`planSection`), and the `remaps` checks shared with `bundle.ts`. |
| `bundle.ts` | `defineMigrations` — what `amber/index.ts` calls — and the drift / unfinished errors. |
| `generate.ts` | Pure planning: diff → `SchemaChange` → the text of every generated file. |
| `journal.ts` | Journal and per-version snapshot shapes, and the paths they live at. |
| `config.ts` | `bursztyn.config.json` → targets, including name derivation and collision checks. |
| `cli.ts` | The bin entry: usage text and command dispatch. |
| `cli/` | `terminal.ts` (argv, colours, output), `load.ts` (config, schema module, the Bun re-exec, journal), and one file per command: `generate.ts`, `status.ts`, `inspect.ts`, `cpp.ts`. |
| `cpp/` | The C++ side of a snapshot: `runtime.ts` is the text of `bursztyn.hpp` (the format's numbers are injected from `format.ts` and `realtime/store.ts`, never retyped), `snapshot.ts` renders a schema's header from its signatures, `names.ts` holds identifiers and `constants`. `cpp.test.ts` compiles both kinds of header and compares what C++ reads with the JS readers; it needs a C++20 compiler (`CXX`, `g++`, `clang++`, or `g++` under WSL on Windows) and is skipped without one. |
| `realtime/` | `bursztyn-db/realtime`, a separate entry point: `store.ts` (the buffer's header, double buffering, `SpatialGrid`), `schema.ts` (columns, the row layout and its hash, the generated getters and writer, `RealtimeRecordStore`), `cpp.ts` (its header). It shares the hash function, `constants` and the C++ runtime with the core and nothing else. |
| `io.ts` | File helpers, including the unzeroed-buffer read, the header-only read, and the field-by-field write of a builder. |

### Compatibility contract

Two things are load-bearing for every snapshot ever written:

1. **Signature strings** (`num:Int32Array`, `hashLookup:stopId`, `bucketArray:Uint32Array:1`, …).
   They go into the manifest and into `fieldFromSignature`. Changing one orphans existing snapshots.
   When a field type's meaning has to change, add a new signature and keep the old one readable for
   the rest of that major version, so projects can migrate off it — `pairIndex` → `pairIndex2` →
   `pairIndex3` is the worked example. Only a major version retires a signature, and then the
   registry throws `RetiredSignatureError` for it by name instead of forgetting it: the message has
   to say "open it with the previous major", not "written by a newer bursztyn".
2. **The hash inputs** in `compileSchema` (`name:signature:startSection:sectionCount`, summed).
   Changing the formula invalidates every recorded hash in every `meta/` folder in the world.

The binary layout itself is versioned by `FORMAT_VERSION` in `format.ts`.

A realtime store's buffer is never stored, so its layout is free to change between releases — but
its tags (`tagOf` in `realtime/schema.ts`) decide the layout hash that a store and a generated
header check, so a change in what a column's bytes mean has to change its tag.

The generated C++ must read what the JS readers read. A new field type, or a change to how one is
laid out, comes with its case in `cpp/snapshot.ts` (or an explicit fall through to the raw
sections) and in `cpp.test.ts`.

### Adding a field type

1. Implement builder, reader and `Field` in a file under `fields/`, next to its closest relative, and
   re-export it from `fields/index.ts`. `signature()` must encode everything that affects the layout.
   If it stores column specs, implement `namedSections()` (see `namedColumnSections` in
   `columns.ts`), so a migration can renumber its enum and flags columns in place.
2. Register the signature in `registry.ts` so snapshots can be read without a schema — migrations
   depend on this.
3. Teach `renderField` in `generate.ts` to emit a constructor call for it, or generated migrations
   fall back to `fieldFromSignature("…")` — which works, but reads badly in a file a human has to edit.
4. Export it from `index.ts`.
5. Test the round trip in a `fields/<name>.test.ts` beside it, and a carry through a migration in
   `migrate.test.ts`.

### Conventions

Four-space indent. Relative imports carry the `.ts` extension (`allowImportingTsExtensions` plus
`rewriteRelativeImportExtensions`). Helpers are `const` arrow functions; builders and readers are
classes. Errors subclass `BursztynError` and state the fix in the imperative — the error text *is*
the documentation for whoever hits it, and several tests assert on it. Comments explain why a thing
is the way it is, not what the line does; match the existing density.
