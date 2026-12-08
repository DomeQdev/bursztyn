# bursztyn

Zero-copy, single-buffer columnar snapshots for TypeScript — with a migration system.

You describe your data once as a **schema of typed-array fields**. bursztyn compiles it into a single
flat buffer: one `ArrayBuffer` (or `SharedArrayBuffer`) you can hand to a worker, `mmap`, or write to
disk. Reading is not deserialization — the readers are typed-array views straight into that buffer, so
opening a 300 MB snapshot costs nothing but the read.

Data, frozen in amber. `bursztyn` is Polish for amber. The package is `bursztyn-db`; the CLI it
installs is `bursztyn`.

```
npm install bursztyn-db
```

## Why

Structured data that is written rarely and read constantly — a compiled timetable, a geocoding index,
a game's static content, an ML feature table — does not want JSON, and does not want SQLite either.
It wants to be *already in memory, in the right shape*, the moment the process starts.

That is what a bursztyn snapshot is:

- **No parse step.** `schema.read(buffer)` walks a section table and hands back typed arrays. Microseconds, not seconds.
- **Shareable.** Build into a `SharedArrayBuffer` and every worker reads the same bytes. No structured clone, no per-thread copy.
- **Compact.** Columnar layout, interned strings, `Uint8Array` where a byte will do.
- **Versioned.** The schema hashes itself, so a snapshot written by an older build is detected, not misread.
- **Migratable.** And when it *is* older, a generated migration chain upgrades it in place instead of forcing a full rebuild from source — with a CLI that writes the migration for you and an app that refuses to start until you have finished it.

No dependencies. Works on Bun, Node 18+, Deno and in browsers (file helpers aside).

## Quick start

```ts
import {
    bucketArray, defineSchema, hashLookup, numArray,
    singleStringRef, stringRefArray, stringTable, u32,
} from "bursztyn-db";

const schema = defineSchema({
    version: 1,
    fields: {
        strings: stringTable(),                       // every schema needs exactly one
        city: singleStringRef(),
        stopLookup: hashLookup({ verifyVia: "stopId" }),
        stopId: stringRefArray(),
        stopName: stringRefArray(),
        stopLat: numArray(Int32Array),
        stopRoutes: bucketArray(u32()),               // variable-length list per stop
    },
});
```

Write:

```ts
const builder = schema.builder();

builder.builders.city.set("warsaw");
builder.builders.stopId.pushString("R-ONZ");
builder.builders.stopName.pushString("Rondo ONZ");
builder.builders.stopLookup.add("R-ONZ", 0);
builder.builders.stopLat.push(52_232_600);
builder.builders.stopRoutes.addBucket([10, 17, 33]);

await writeSnapshotFile("stops.brsz", builder);        // or builder.build() for the bytes
```

Read:

```ts
const readers = schema.read(await readSnapshotFile("stops.brsz"));

const index = readers.stopLookup.find("R-ONZ")!;      // 0
readers.strings.get(readers.stopName[index]);         // "Rondo ONZ"
readers.stopLat[index];                               // 52232600  (Int32Array — a real view)
readers.stopRoutes.slice(index);                      // Uint32Array [10, 17, 33]
```

`readers` is fully typed from the schema. `stopLat` really is an `Int32Array` pointing into the
snapshot; there is no intermediate object anywhere.

## Fields

Every field is a column, or a small index over columns. Pick the narrowest type that fits — values
go straight into the target typed array as you push them, and a `RangeError` naming the field and
the offending value is thrown at the `push` that overflows, not later at `build()`.

| Field | Reader | For |
| --- | --- | --- |
| `stringTable()` | `StringReader` | Required once. Interns every string in the snapshot. |
| `singleStringRef()` | `string` | One string, resolved eagerly. |
| `stringRefArray()` | `Uint32Array` | A column of string ids — `strings.get(ids[i])`. |
| `numArray(Ctor, { scale? })` | that typed array | A plain numeric column. |
| `enumArray(Enum)` | `EnumCodes<Enum>` — a typed array | A column of a numeric `enum`'s values, renumbered by name in migrations. |
| `flagsArray(Enum)` | `FlagCodes` — a typed array | A bitmask per row over an enum of single-bit flags, moved bit by bit by name. |
| `rawBytes()` | `Uint8Array` | Opaque bytes (a serialized spatial index, a bitmap…). |
| `bucketArray(spec)` | `BucketArrayReader` | A variable-length list per entity, CSR-style. |
| `multiBucketArray({…})` | columns + `ptr` | Same, with several parallel columns per item. |
| `hashLookup({ verifyVia })` | `HashLookupReader` | `string → index`, open addressing. |
| `keyedIndex(spec)` | `KeyedIndexReader` | `string → list`. |
| `pairIndex({…})` | `PairIndexReader` | `(u32, u32) → row`. |
| `sortedU32Index()` | `SortedU32IndexReader` | `u32 → u32`, binary search. |
| `trigramIndex()` | `TrigramIndexReader` | Fuzzy name search, scored by trigram overlap. |
| `codedArray(Ctor, { delta? })` | that typed array, decoded | An integer column, entropy-coded. |
| `chunkedArray(Ctor, { delta? })` | `ChunkedArrayReader` | Same, in chunks that decode on their own. |

Column specs for the bucket/index families: `u8() u16() u32() i8() i16() i32() f32() f64()`,
`i32Pair()` (stride 2, e.g. a coordinate), `stringRef()`, `enumColumn(Enum)` and `flagsColumn(Enum)`
(see [Enum and flags columns](#enum-and-flags-columns)), or `numColumn(Ctor, stride)` for anything else.

A numeric field or column can declare the scale its integers were stored at: `{ scale: 1e6 }` for
degrees kept as microdegrees. The scale goes into the signature, so a snapshot written at another
scale is a schema mismatch instead of a silent misread, and a scale change is a migration. Values are
stored and read exactly as pushed; the factor is on the spec as `.scale`.

```ts
stopLat: numArray(Int32Array, { scale: 1e6 }),
stopEntrances: multiBucketArray({
    name: stringRef(),
    location: i32Pair({ scale: 1e6 }), // [lon, lat]
}),
```

`hashLookup({ verifyVia: "stopId" })` stores only 64-bit hashes — no keys. `verifyVia` names a
`stringRefArray` field to re-check the hit against, so a collision returns `undefined` rather than
the wrong row. Omit it if your keys are known-unique and you would rather not pay the check.

A key made of two parts does not have to be joined to be hashed. `addPair` and `findPair` hash the
two strings as if they were one, so a lookup filled once per row never builds the string it is
keyed on. Over three million rows that took an `add` from 180 ns to 60 on Node and from 110 to 70
on Bun:

```ts
builders.tripLookup.addPair(routeSlug, departureTime, row);   // same slot as add(routeSlug + departureTime, row)
readers.tripLookup.findPair(routeSlug, departureTime);         // same answer as find(routeSlug + departureTime)
```

### Coded columns

`codedArray` and `chunkedArray` trade the zero-copy read for size: values are zigzagged (as
differences from the previous one with `delta: true`, which suits sorted or slowly changing
columns), split into a symbol and raw extra bits, and the symbols go through a static rANS coder
with one frequency table per section. A column of coordinates or timestamps lands at a byte or two
per value instead of four, within a fraction of a percent of what an order-0 coder can do. Reading
one decodes it into a fresh typed array, so they suit snapshots that are archived or fetched over a
network, not the hot columns of one that is mapped into memory. Only integer arrays are coded.

```ts
lat: codedArray(Int32Array, { delta: true }),
lon: chunkedArray(Int32Array, { delta: true }),

builders.lon.push(21_000_000);           // into the open chunk
builders.lon.endChunk();                 // close it — an empty chunk too, numbers are positions
builders.lon.addChunk([21_000_140]);     // or a whole chunk at once

readers.lon.chunkCount;                  // 2
readers.lon.chunk(1);                    // Int32Array [21000140]
```

A chunk decodes without the ones before it, and the chunks of a field sit back to back, so a run
of chunks — fifteen-minute blocks of a day, say — is one contiguous byte range. See
[Reading over a network](#reading-over-a-network).

### Enum and flags columns

`enumArray` takes a numeric `enum` — or a `{ Name: 0, … } as const` object — and stores the enum's
own values, so reading one is an indexed load and comparing it is comparing two numbers:

```ts
enum Mode { Bus, Tram, Metro }

stopMode: enumArray(Mode),

builders.stopMode.push(Mode.Tram);        // a value that is not a member is a RangeError
readers.stopMode[i] === Mode.Tram;        // the reader is the snapshot's Uint8Array, typed as Mode
switch (readers.stopMode[i]) { … }        // exhaustive over Mode
```

The member names go into the signature (`enum:Bus=0,Tram=1,Metro=2`), so a change to the enum is a
change to the schema, and a migration moves the values by name — see
[Enum migrations](#enum-migrations). That is the difference from a `numArray(Uint8Array)` of the same
numbers: there, inserting `Trolleybus` before `Tram` shifts every later value without changing the
layout, and old snapshots keep loading with the wrong modes.

The column is a `Uint8Array` while every value fits a byte, then `Uint16Array`, then `Uint32Array`.
Values must be non-negative integers, one name per value. String enums are refused — the column
stores numbers. A `const enum` has no object at run time, so use a plain `enum`; Node's type stripping
does not accept `enum` either, which is what the `as const` form is for.

When a row holds several values at once, make them flags and store the mask. `flagsArray` takes an
enum whose members are single bits; `None = 0` and combinations like `All` are aliases, kept out of
the signature (`flags:Step=0,Ramp=1` — names and bit numbers):

```ts
enum Access { None = 0, Step = 1 << 0, Ramp = 1 << 1, Lift = 1 << 2 }

stopAccess: flagsArray(Access),

builders.stopAccess.push(Access.Step | Access.Lift);   // a bit no flag names is a RangeError
(readers.stopAccess[i] & Access.Lift) !== 0;           // the reader is the snapshot's masks
schema.fields.stopAccess.namesOf(mask);                // ["Step", "Lift"], for logs
```

Both work as columns inside the bucket and index families, with the same checks, types and
migrations — `enumColumn(Mode)` and `flagsColumn(Access)` are numeric columns of stride 1 to
everything that stores them:

```ts
transfers: multiBucketArray({ to: u32(), mode: enumColumn(Mode), access: flagsColumn(Access) }),
tripTransfers: bucketArray(enumColumn(TripTransferType)),

readers.transfers.mode[i] === Mode.Tram;                // typed as Mode
readers.tripTransfers.slice(trip);                      // EnumCodes<TripTransferType>
```

### Reading without allocating

A bucket is read where it lies: every column is a plain typed array, `ptr` says where each bucket
starts, and an item costs a single indexed load. There is no per-item accessor that builds a row
for you — 1.x had one (`get(bucket, item)`), it was about 15x slower than this, and 2.0 dropped it:

```ts
departures.time[departures.ptr[stop] + 1];           // ~15 ns — the second departure of `stop`
strings.get(entrances.name[entrances.ptr[stop]]);    // a stringRef column holds ids, as everywhere else

routeStopSeq.find(route, seq)?.arr;                  // ~100 ns — object per hit
const row = routeStopSeq.findIndex(route, seq);      // ~50 ns — the row index, or undefined
if (row !== undefined) routeStopSeq.columns.arr[row];

routeStops.find(routeId);                            // ~80 ns — a new typed-array view per hit
const bucket = routeStops.findIndex(routeId);        // ~55 ns — the bucket, or undefined
if (bucket !== undefined) {
    const { ptr, data } = routeStops.buckets;
    for (let i = ptr[bucket]; i < ptr[bucket + 1]; i++) data[i];
}
```

`multiBucketArray` readers expose each column by name plus `ptr`; `pairIndex` readers expose
`findIndex` and `columns`; `keyedIndex` readers expose `findIndex` and `buckets`. Prefer those
inside anything that runs per row.

One engine note for the builder side: V8 keeps `push` fast for up to four distinct typed-array
kinds in one schema and falls off a cliff at the fifth (about 10 ns to 65 ns per push);
JavaScriptCore degrades gently. If a schema mixes many numeric widths and the build is slow on
Node, that is why — widening a rarely used `Int8Array` column to one of the kinds already in use
costs bytes and buys the fast path back.

## Building large snapshots

A builder holds every column until the snapshot is written, so on a large one the question is what
else is in memory at that moment. Three things keep it down:

```ts
await writeSnapshotFile("germany.brsz", builder);      // not builder.build()
```

- **Write the builder, not the bytes.** `build()` returns the whole snapshot as one array, on top of
  everything the builders still hold. Handed the builder itself, `writeSnapshotFile` finalises one
  field, writes it and lets go of it before touching the next, and the snapshot is never assembled
  in memory at all. The file is byte-for-byte the one `build()` would give. On a 614 MB snapshot
  that took the peak from 1.9 GB to 1.1 GB on Node and from 2.3 GB to 1.5 GB on Bun, and the write
  itself finished in half the time or less.
- **`setFrom` / `pushMany` a column you already have.** A bulk append reserves exactly what it
  needs; a column grown one `push` at a time doubles, and can end up holding close to twice its
  size.
- **`addPair` instead of `add(a + b)`** for composite keys, above.

An index built in key order costs nothing extra to finalise: a `sortedU32Index` whose keys arrived
ascending is written as it stands, without a sort.

A row of `multiBucketArray` or `pairIndex` is written by a function generated once per column layout,
which reads each column by its name as a constant — about 20 ns a row for three columns on Node and
35 on Bun, against 50 for a loop over the column names. Generating it takes `new Function`; on a page
whose Content-Security-Policy forbids that, the same loop is used instead, with the same results.

## Reading over a network

A snapshot can be read without holding it. Give `openRanged` a function that returns a byte range —
an HTTP `Range` request, a file handle, object storage — and every call fetches only what it needs:

```ts
const snapshot = await schema.openRanged((offset, length) =>
    fetch(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } })
        .then((response) => response.arrayBuffer())
        .then((buffer) => new Uint8Array(buffer)),
);

const { vehicleId } = await snapshot.fields("vehicleId");   // its sections and the string table
const lon = await snapshot.chunks("lon", 60, 72);            // chunks 60..71, one read
lon.chunk(64);
```

The first read takes the header, section table and manifest (64 KiB unless `{ prefix }` says
otherwise, and a second read when that falls short); `fields()` fetches adjacent sections in one
read; `chunks()` reads a chunked field's offsets, then just the bytes of the chunks asked for. A
field that resolves another one — a `hashLookup` verifying through its `verifyVia` — needs that one
in the same `fields()` call. The snapshot must be at the schema's exact version: there is nothing
to migrate in bytes that were never fetched. `openRangedSnapshot(read)` does the same without a
schema, laid out from the snapshot's own manifest.

## Sharing across threads

```ts
const shared = schema.builder().buildShared();        // SharedArrayBuffer, assembled in place
worker.postMessage(shared);                           // no copy

// in the worker
const readers = createReaders(schema.compiled, shared);
```

Readers hold views, never copies, so N workers reading a 1 GB snapshot cost 1 GB total. The snapshot
is immutable by construction: builders exist only before `build()`.

## Reading from C++

A snapshot is plain typed sections, so native code can read the same bytes in place. The CLI writes
a header per schema that says what those bytes are:

```json
{ "schema": "./src/schema.ts", "cpp": { "out": "./native/gen", "headers": ["./src/schema.ts"] } }
```

```
bursztyn cpp            # writes native/gen/bursztyn.hpp and one <name>.hpp per entry
bursztyn cpp --check    # exits non-zero when a header no longer matches its schema
```

```cpp
#include "stops.hpp"

stops::Snapshot db;
if (db.open(bytes, size) != bursztyn::Status::Ok) return;   // another schema, version or format: refused

for (uint32_t i = 0; i < db.stopLat.size(); i++) {
    double lat = db.stopLat[i] / stops::kStopLatScale;      // the scale declared in the schema
    std::string_view name = db.strings.get(db.stopName[i]);
    for (uint32_t route : db.stopRoutes[i]) { … }            // a bucket, as a span
}
if (auto row = db.findStopLookup("A1")) { … }                // verified through verifyVia, as in JS
```

Every member is a `std::span` over the bytes (C++20), typed from the field's signature: `numArray`
is a column of its type, an enum column is an `enum class` with the members' names, a flags column
its mask type next to one constant per flag, `bucketArray` a `Buckets<T>`, `multiBucketArray` and
`pairIndex` a struct with a span per column. `open` checks the schema hash and version the header
was generated from and every section's bounds, so a header left behind by a schema change refuses
the snapshot instead of misreading it. `bursztyn status` reports such a header, and
`bursztyn generate` rewrites the headers along with the migration.

Numbers that C++ needs and the layout does not hold go in `constants`, the one place they are
written down:

```ts
defineSchema({ fields, migrations, constants: { timePrecision: 1000, NO_PLATFORM: 0xffffffff, Mode } });
```

They come out as `inline constexpr` values (`int32_t`, `int64_t` past its range, `double`, `bool`,
`std::string_view`), an object of numbers as an `enum class`. A `scale` is declared without being
asked: `kStopLatScale`, `kStopsLocationScale` for a column. Constants are not part of the hash.

A header entry is a module path, or `{ "schema": "…", "name": "stops", "export": "Schema" }`; the
name is the file and the namespace. It needs no migrations folder, so a schema rebuilt on every
start is described the same way. There is no C++ reader for `codedArray`, `chunkedArray` and
`trigramIndex`: those members are the field's raw sections.

## Realtime stores

`bursztyn-db/realtime` is the other half: data that changes every few seconds, written whole by one
thread and read in place by the rest. A store is rows of fixed size in a `SharedArrayBuffer`.

```ts
import { defineRealtimeSchema, installRecordAccessors, RealtimeRecordStore, struct, subList,
         bitset, i16, mapIndex, u16, u32, type RecordGetters } from "bursztyn-db/realtime";

const schema = defineRealtimeSchema(
    struct({
        trip: u32(),
        canceledStops: bitset(256),
        stops: subList({ sequence: u16(), delay: i16({ clamp: true, scale: 1000 }) }),
    }),
    { indexes: { trip: mapIndex((store, i) => store.getTrip(i)) } },
);

interface Updates extends RecordGetters<typeof schema> {}
class Updates extends RealtimeRecordStore<typeof schema> {
    find(trip: number) { return this.index<number>("trip").get(trip); }
}
installRecordAccessors(Updates, schema);

const store = new Updates(schema.allocate(0, 0), schema);   // one capacity per section
const w = store.beginUpdate(updates.length, stopCount);
for (const update of updates) {
    w.trip(update.trip);
    for (const stop of update.stops) { w.stops.push(); w.stops.sequence(stop.seq); w.stops.delay(stop.delayMs); }
    w.commit();
}
worker.postMessage(store.endUpdate());                      // the buffer readers move to
```

| Column | Stored as | Reads back as |
| --- | --- | --- |
| `u8()` … `i32()` | the integer; `{ scale }` divides on write, `{ sentinel }` is the stored "none", `{ clamp }` saturates | number, or `undefined` at the sentinel |
| `epochSec()` | seconds in a u32 | epoch milliseconds |
| `coordPair({ scale })` | two i32 | `[x, y]` |
| `str(n)` | n bytes of UTF-8, cut on a character | string |
| `bitset(bits)` | whole 32-bit words | `get(row, bit)` |
| `text()` | pointer and length into the store's text section | string |
| `subList({ … })` | pointer and count into a section of its own | `getXPtr(row)`, `getXLength(row)`, then each column by `ptr + k` |

An update never touches what readers hold: the writer fills the other of two buffers and publishes
it by storing the count and the next version, so the buffer handed out last stays intact until the
update after next. A store grows by allocating a larger buffer, which is why `endUpdate()` returns
the one to pass on. A reader that keeps a buffer through two updates may see a row mid-rewrite;
`getXLength` and `text` never read past their section whatever such a row says. Indexes (`mapIndex`,
`spatialIndex`) are built per reader on first use and again when the version moves.

The layout is data, as a snapshot's is: `schema.signature` lists every section's record size and
every column's offset and tag, and `schema.hash` of it sits in each buffer's header, so a store
refuses a buffer allocated for another layout. The same `cpp` config entry gives native code a
`Store` with one accessor per column, reading values as stored with their scale and sentinel
declared beside them:

```cpp
updates::Store store;
if (store.open(bytes, size) != bursztyn::Status::Ok) return;
for (uint32_t row = 0; row < store.count(); row++) {
    for (uint32_t k = 0, at = store.stopsPtr(row); k < store.stopsLength(row); k++) {
        double delayMs = store.delay(at + k) * updates::kDelayScale;
    }
}
```

## Migrations

A schema hash covers every field's name, type, section span and position. Change anything and old
snapshots stop matching — which is what you want, because misreading them silently would be worse.
But "stop matching" should not mean "rebuild everything from source".

Migrations are generated, not hand-written. You edit your schema; the CLI works out what changed and
writes the migration for you, leaving a placeholder wherever it needs data it cannot invent. **Until
you fill that placeholder in, your app refuses to start** — a schema change cannot reach production
without someone deciding what the new field contains.

```json
// bursztyn.config.json
{ "schema": "./src/schema.ts", "out": "./amber" }
```

```ts
// src/schema.ts
import { defineSchema, /* … */ } from "bursztyn-db";
import migrations from "../amber";

export const fields = { strings: stringTable(), stopId: stringRefArray(), /* … */ };
export const schema = defineSchema({ fields, migrations });
```

```
$ bursztyn generate
✓ Initialised ./amber at version 0
```

The CLI has to import your schema module, so a `.ts` schema needs a runtime that reads TypeScript —
Bun, Deno, or Node ≥ 22.18. The published binary starts under Node; if Node cannot load the module
it re-runs itself under `bun` from PATH, so a `.ts` schema works from an npm script either way.

Do not name `out` after the package or its CLI. A folder called `bursztyn-db/` shadows the package
for bare specifiers, so `import { defineSchema } from "bursztyn-db"` can resolve to your migrations
folder; a folder called `bursztyn/` makes `bun bursztyn generate` run the generated bundle instead of
the CLI — printing nothing and exiting
0, which reads as "the command did nothing". The default `./amber` stays out of the way; the CLI
warns if you point `out` at the colliding name anyway.

Now add a field to `fields` and run your app:

```
✗ Your schema has changes that are not in a migration:

  + stopBearing (num:Uint16Array)

  Run:  bursztyn generate
```

```
$ bursztyn generate
✓ 0001_add_stop_bearing

  + stopBearing num:Uint16Array

  ⚠ 1 field needs data.
  Open ./amber/0001_add_stop_bearing.ts, fill in up(), then delete the names from pending.
```

The generated file already knows the field's definition, what it can carry over, and where your data
has to come from:

```ts
import { migration, numArray, todo } from "bursztyn-db";

// Generated by bursztyn. Fill in up(), then delete the names from `pending`.
// Carried over untouched: strings, city, stopLookup, stopId, stopName, stopLat, stopRoutes
export default migration({
    id: "0001_add_stop_bearing",
    defines: {
        stopBearing: numArray(Uint16Array),
    },
    pending: ["stopBearing"],
    up({ previous, builders }) {
        // stopBearing — new field (num:Uint16Array)
        todo("stopBearing");
    },
});
```

Replace the `todo()` with real code, delete the `pending` line, and the app starts again. Renames and
removals need no editing at all — the CLI writes them complete and `bursztyn generate` exits 0.

### What lands in the folder

```
amber/
  index.ts                      generated bundle — imported by your schema
  0001_add_stop_bearing.ts      one file per version, yours to fill in
  meta/
    _journal.json               ordered list of versions
    0000_snapshot.json          the schema as it was at each version
    0001_snapshot.json
```

`meta/` is how the CLI knows what your schema looked like last time — that is what it diffs against.
`index.ts` carries the current hash and field manifest, which is how your app detects drift without
reading any of it.

### Several schemas

A timetable and a geocoding index do not share a shape, a release cadence, or a reason to change
together. List them, and each gets a folder of its own:

```json
// bursztyn.config.json
{ "schemas": ["./src/stops.ts", "./src/routes.ts"], "out": "./amber" }
```

```
amber/
  stops/     index.ts  0001_add_stop_bearing.ts  meta/…
  routes/    index.ts  meta/…
```

Nothing is shared. Each schema has its own journal, so its version numbers are its own — adding a
field to `stops` leaves `routes` at the version it was, and neither can renumber the other. The name
comes from the filename, falling back to the folder when the file is called `schema.ts`
(`src/routes/schema.ts` → `routes`), and `{ "schema": "…", "name": "…" }` overrides it.

`generate` and `status` walk every schema, report one block each, and exit non-zero if any of them
needs attention:

```
$ bursztyn status
stops  ./src/stops.ts
  ✗ Schema has uncommitted changes (version 2)

    + stopBearing num:Uint16Array

    Run:  bursztyn generate --only stops

routes  ./src/routes.ts
  ✓ Up to date — version 1, 4 fields

✗ 1 of 2 schemas need attention
```

`--only <name>` narrows a run to one schema, and is *required* by `--name` and `--rename`, which
describe one specific change to one specific schema. The import-time refusals name the schema too —
a drifted `stops` says `bursztyn generate --only stops`, so the error stays a command you can paste
even with six folders in play.

Two schemas in one module are fine, but the CLI will not pick between them: it prints both export
names and the config that tells them apart.

```json
{ "schemas": [
    { "schema": "./src/schemas.ts", "export": "stops" },
    { "schema": "./src/schemas.ts", "export": "routes" }
] }
```

The single-schema form still means exactly what it did — one flat folder, and messages that do not
bother naming the only schema there is.

### The three refusals

`defineSchema` throws at import time, before a single byte is read, when:

- **the schema drifted** — you changed `fields` and did not run `bursztyn generate`. The error lists
  the exact fields, so you usually do not even need to run the CLI to know what you did.
- **a migration is unfinished** — some `pending` names are still listed. The error names the file and
  the fields.
- **nothing has been generated** — the folder is empty and the schema is managed.

`bursztyn status` reports the same three states and exits non-zero, so CI catches a forgotten
`generate` before review does.

### Renames

A field that disappears while another appears with the same type is ambiguous: rename, or drop plus
add? Guessing wrong destroys data, so the CLI asks:

```
? Is stopName renamed to stopLabel (both stringRefArray)? [y/N]
```

Outside a terminal it refuses rather than guessing, and tells you to pass
`--rename stopName=stopLabel`.

### Auto-carry

**Everything a migration does not mention is carried over as raw bytes.** The migration above touches one
field; the other six are memcpy'd from the old snapshot without being decoded or rebuilt. That is the
whole point — migrating a large snapshot costs roughly what copying it costs.

String ids survive too. The old string table is rehydrated as the base of the new one, so ids stay
stable and every carried `stringRefArray` keeps resolving. Add new strings in `up()` and they append.

### Enum migrations

A field whose only change is the members of its enums or flags needs no code — an `enumArray`, a
`flagsArray`, or a bucket or index field with `enumColumn` / `flagsColumn` columns. The generated step
defines the new member lists, and at migrate time old values are matched to new ones by member name.
Only the enum and flags sections are rewritten; offsets, hash tables and every other column of the
field are carried as bytes.

| Change to the enum or flags | What happens |
| --- | --- |
| A member appended, every old number unchanged | The bytes are carried as they are. |
| A member inserted, or values renumbered | Each value is mapped by name in one pass over the column. |
| A flag moved to another bit | Every mask is rebuilt bit by bit, through a table per byte. |
| A value past 255 (or a flag past bit 7, …) | The column widens, and is mapped the same way. |
| A member removed or renamed | You say where its rows go, in `remaps`. |

```ts
// amber/0002_change_stop_mode.ts — as generated
remaps: {
    // Tram (2): Tramway took its value — a rename?
    stopMode: { Tram: "", Metro: "" },
},
pending: ["stopMode"],

// filled in
remaps: {
    stopMode: { Tram: "Tramway", Metro: null },
},
```

A target is a member of the new enum, and is type-checked against the one the step defines. `null`
says no snapshot should hold that member: a row that does fails the migration, naming the row. A flag
can also be `false`, which clears its bit — the one way to drop a flag's information on purpose. A
field with several enum or flags columns takes one map per column:

```ts
remaps: {
    transfers: { mode: { Tram: "Rail" }, access: { Ramp: false } },
    tripTransfers: { MinimumTime: "MinTime" },
},
```

A placeholder left at `""` once `pending` is cleared is refused at import. To compute the column
yourself instead, list the field in `rebuilds` and fill it in `up()`. A field that changed in more
than its member lists — a column added next to the enum, say — is not renumbered; it is yours to
fill in `up()`, like any other change.

### The migration spec

The CLI fills these in; you mostly only ever edit `up`.

| Key | Means |
| --- | --- |
| `id` | Filename-matching identifier, shown in logs and errors. |
| `defines` | Field definitions introduced or changed at this version. Generated as explicit constructors so a later change to the same field cannot retroactively rewrite this step. |
| `renames` | `{ oldName: "newName" }` — carried raw, no rebuild. |
| `drops` | Fields intentionally removed, or intentionally left empty. |
| `rebuilds` | Type unchanged but contents must be recomputed; opts the field out of auto-carry. |
| `remaps` | `{ field: { OldMember: "NewMember" \| null } }` — where a removed enum member's or flag's rows go; `false` clears a flag; one map per column for a multi-column field. |
| `pending` | Names still holding a `todo()` placeholder. Non-empty means the app will not start. |
| `up(ctx)` | Fills anything `defines` / `rebuilds` introduced. May be async. |

Inside `up`, `ctx.previous` reads the *input* snapshot generically (`get`, `tryGet`, `has`,
`signature`, `names`, `strings`), `ctx.builders` writes the output, `ctx.strings` is the interner,
and `ctx.carried` tells you which fields came across untouched.

Version numbers are positions in the journal — step *n* migrates version *n* to *n+1* — so nothing in
a generated file has to be kept in sync by hand.

### Without the CLI

`migrations` also accepts a plain array with explicit `from` / `to`, which skips generation and all
enforcement. Useful for a small schema or a test; you lose the drift check, so the CLI workflow is
the better default.

```ts
defineSchema({
    version: 2,
    fields,
    migrations: [{ from: 1, to: 2, defines: ["stopSearch"], up({ previous, builders }) { /* … */ } }],
});
```

Written that way, `ctx.builders` is typed from your schema, so `builders.stopSearch.addEntry(i, name)`
is checked like any other code — unknown names stay open, because a mid-chain step can touch fields
the current schema no longer has.

### It refuses to guess

Most migration systems fail by silently producing a valid-looking file with a hole in it. bursztyn
would rather not start:

- **Your chain is checked against your schema at import time.** That is the drift check above; with a
  hand-written array it also catches a chain that stops short of the declared version, or has a gap.
- **Your chain is checked against the actual snapshot when it runs.** If the final step does not land
  exactly on the current schema you get the field name and the fix:
  *"`stopBearing` is in the schema but no migration creates it — add it to `defines`"*,
  *"`stopRoutes` survives the migration but is not in the schema — add it to `drops` or `renames`"*.
- **Silent data loss throws.** A field that had bytes before and none after is a
  `MigrationDataLossError` unless you listed it in `drops`.
- **Writing to a carried field throws.** Your writes would have been discarded, so you get a
  `CarryConflictError` pointing at `rebuilds` instead.
- **A missing path throws.** No migration starting at the snapshot's version, or a snapshot newer
  than the build, is a `MigrationPathError` — never a bad read.

And when a snapshot simply does not match, `SchemaMismatchError` prints the diff:

```
Snapshot schema does not match this build (snapshot 8123…, expected 4471…).
  ~ stopLat: num:Int32Array -> num:Float64Array
  + stopBearing (num:Uint16Array)
  - stopClickhouseId (num:Uint32Array)
Snapshot is at version 2, this build is at 3. Use open(source, { migrate: true }) to run the migration chain.
```

### The report

```ts
const { report } = await schema.migrate(bytes);

report.migrated;                  // false if the snapshot was already current
report.steps[0].carried;          // ["stopId", "stopName", "stopRoutes", …]
report.steps[0].rebuilt;          // ["stopLat"]
report.steps[0].remapped;         // ["stopMode"] — enum values or flags renumbered by name
report.steps[0].added;            // ["stopBearing"]
report.steps[0].bytesBefore;      // and bytesAfter
```

## Snapshots describe themselves

Every snapshot embeds a manifest: each field's name, signature and section count. So you can open one
without the schema that wrote it — which is how migrations read old data, and how tooling works:

```ts
const header = readHeader(bytes);
const readers = createReadersFromLayout(layoutFromManifest(header.manifest), header);
readers.stopName;                 // works, untyped
```

Same trick from the shell, when you want to know what is eating your snapshot:

```
$ bursztyn inspect stops.brsz

stops.brsz
  format v1  schema v2  hash 2945778429464777919
  1.75 KiB across 8 fields

  stopSearch  1.04 KiB   59.2%  trigramIndex
  strings         97 B    5.4%  stringTable
  stopLookup      96 B    5.4%  hashLookup:stopId
  stopRoutes      40 B    2.2%  bucketArray:Uint32Array:1
  …
```

`--json` for machine output, `--sort=name|order|bytes`, `--top=N`.

## Format

```
[0..4)    magic "BRSZ"
[4..6)    format version      [6..8)   flags
[8..16)   schema hash (u64)
[16..20)  schema version      [20..24) section count
[24..32)  manifest offset + length
          section table: sectionCount × (offset u32, length u32)
          manifest (JSON)
          payload — every section 8-byte aligned
```

A field owns one or more consecutive sections (`bucketArray` owns two: `ptr` and `data`), which is
why the manifest stores section counts and why carrying a field is a plain byte copy.

Caveats worth knowing: the payload is little-endian and read through native typed arrays, so it is
not portable to a big-endian host; the section table is 32-bit, capping a snapshot at 4 GiB; and the
schema hash is stable across versions of this library but is not a checksum of your data.

## Upgrading from 1.x

2.0 reads every snapshot 1.x wrote with a current schema — the file format and the schema hash are
unchanged — and drops what only existed for the sake of older ones, or was the slow way to do
something the library also does fast:

| Gone | Instead |
| --- | --- |
| The `pairIndex` / `pairIndex2` key placements, `pairIndexLegacy`, `PairKeyLayout` | `pairIndex()` has written `pairIndex3` since 1.0. A snapshot still holding an older placement throws `RetiredSignatureError`: open it once with 1.x and write it back, or rebuild it. |
| `bucketArray` / `multiBucketArray` reader `.get(bucket, item)` | The column itself: `reader.time[reader.ptr[bucket] + item]`, or `reader.data[…]` on a `bucketArray`. |
| `HashLookupBuilder.addRaw`, `HashLookupReader.findRaw`, `TrigramIndexBuilder.addHash`, `splitHash`, `hashStringToBigint` | The hash as two u32 halves: `addSplit(lo, hi, row)` / `findByHashSplit(lo, hi)`, with `hashString` / `hashPair` filling `hashState`. Nothing on a read or write path takes a bigint any more. |
| `HashLookupReader.setVerifier` | `setKeyMatcher((row, key) => …)`, which compares in place instead of decoding the stored key per hit. |
| `assertNumericRange` | Every builder checks the range at the `push` that overflows, and names the field. |
| `BucketArrayReader`'s fourth constructor argument | It no longer resolves strings, so it no longer takes the string table. |

Nothing changes in a schema, a migrations folder or the CLI.

## API

```
bursztyn generate [--only x] [--name x] [--rename old=new] [--schema p] [--export x] [--out d]
bursztyn status [--only x]                       // exits non-zero on drift, placeholders or a stale header
bursztyn cpp [--check]                           // the C++ headers the config asks for
bursztyn inspect <file.brsz> [--json] [--sort=bytes|name|order] [--top=N]
```

```ts
defineSchema({ fields, version?, migrations?, constants? })  // → Schema
schema.builder()                                 // → SnapshotBuilder
schema.read(source)                              // → typed readers, throws on mismatch
schema.open(source, { migrate })                 // → { readers, bytes, report }
schema.migrate(source, { log, shared })          // → { bytes, report }
schema.matches(source) / schema.diff(source) / schema.inspect(source)
schema.hash / schema.version / schema.compiled

builder.builders / builder.strings
builder.build()                                  // → Uint8Array
builder.buildShared()                            // → SharedArrayBuffer

readSnapshotFile(path, { shared })
writeSnapshotFile(path, bytes | builder)         // → bytes written; a builder is streamed field by field
openSnapshotFile(schema, path, { migrate, writeBack, shared, log })

readHeader(source) / inspect(source) / isSnapshot(source)
layoutFromManifest(manifest) / createReadersFromLayout(layout, header)

hashLookup.find(key) / .findPair(prefix, suffix) // → index | undefined
keyedIndex.find(key)                             // → column view | undefined
keyedIndex.findIndex(key) / keyedIndex.buckets   // → bucket | undefined, and the lists it indexes
pairIndex.find(a, b) / pairIndex.findIndex(a, b) / pairIndex.columns
bucketArray.slice(i) / .range(i) / .bucketLength(i) / .ptr / .data
multiBucketArray.<column> / .ptr / .range(i) / .bucketLength(i)
sortedU32Index.find(key)
enumArray(Enum).nameOf(value)                    // → member name, for logs
flagsArray(Enum).namesOf(mask)                   // → flag names, for logs; also enumColumn / flagsColumn
trigramIndex.search(query, { limit, dynamicCutoffRatio })  // → [{ idx, score }]

renderSnapshotHeader(schema, { namespace }) / renderRuntimeHeader()   // what `bursztyn cpp` writes
```

```ts
// bursztyn-db/realtime
defineRealtimeSchema(struct({ … }), { indexes?, constants? })   // → RealtimeSchema
schema.allocate(...capacities)                   // → SharedArrayBuffer, one capacity per section
schema.signature / schema.hash / schema.sections / schema.offsets / schema.sectionOf
store.beginUpdate(...counts) / store.endUpdate() / store.abortUpdate()
store.count / store.version / store.buffer
renderRealtimeHeader(schema, { namespace })
```

## License

MIT
