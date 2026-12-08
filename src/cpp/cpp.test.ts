import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    bucketArray,
    codedArray,
    defineSchema,
    enumArray,
    enumColumn,
    flagsArray,
    flagsColumn,
    hashLookup,
    i32Pair,
    keyedIndex,
    multiBucketArray,
    numArray,
    pairIndex,
    rawBytes,
    renderRuntimeHeader,
    renderSnapshotHeader,
    singleStringRef,
    sortedU32Index,
    stringRef,
    stringRefArray,
    stringTable,
    trigramIndex,
    u16,
    u32,
} from "../index.ts";
import {
    bitset,
    coordPair,
    defineRealtimeSchema,
    epochSec,
    i16,
    installRecordAccessors,
    RealtimeRecordStore,
    renderRealtimeHeader,
    RT_CAPACITY_WORD,
    str,
    struct,
    subList,
    text,
    u16 as rtU16,
    u32 as rtU32,
    u8 as rtU8,
    type RecordGetters,
} from "../realtime/index.ts";

enum Mode {
    Bus = 0,
    Tram = 1,
    Rail = 5,
}

enum Access {
    None = 0,
    Step = 1 << 0,
    Ramp = 1 << 3,
    Any = Step | Ramp,
}

const SCALE = 1e6;

const fields = {
    strings: stringTable(),
    city: singleStringRef(),
    stopLookup: hashLookup({ verifyVia: "stopId" }),
    stopId: stringRefArray(),
    stopLat: numArray(Int32Array, { scale: SCALE }),
    stopMode: enumArray(Mode),
    stopAccess: flagsArray(Access),
    tripLookup: hashLookup(),
    stopRoutes: bucketArray(u32()),
    shape: bucketArray(i32Pair({ scale: SCALE })),
    names: bucketArray(stringRef()),
    modes: bucketArray(enumColumn(Mode)),
    calls: multiBucketArray({
        stop: u32(),
        at: i32Pair({ scale: SCALE }),
        access: flagsColumn(Access),
        mode: enumColumn(Mode),
        platform: stringRef(),
        ride: u16(),
    }),
    realtime: keyedIndex(u32()),
    segments: pairIndex({ start: u32(), end: u16() }),
    byUid: sortedU32Index(),
    blob: rawBytes(),
    search: trigramIndex(),
    packed: codedArray(Int32Array, { delta: true }),
    ratio: numArray(Float64Array),
} as const;

const schema = defineSchema({
    fields,
    version: 3,
    constants: {
        precision: 1000,
        NO_SLOT: 0xffffffff,
        half: 0.5,
        live: true,
        label: "zażółć",
        Kind: { Walk: 0, Bike: 1 },
    },
});

const STOPS = ["A1", "Żółć 7", "🚌 stop", "b", ""];
const KEYS = [...STOPS, "missing", "a1", "Żółć 8"];

const buildSnapshot = (): Uint8Array => {
    const builder = schema.builder();
    const b = builder.builders;

    b.city.set("Łódź");
    STOPS.forEach((id, i) => {
        if (id !== "") b.stopLookup.add(id, i);
        b.stopId.pushString(id);
        b.stopLat.push(52_000_000 + i * 1234 - (i === 3 ? 60_000_000 : 0));
        b.stopMode.push([Mode.Bus, Mode.Tram, Mode.Rail][i % 3]);
        b.stopAccess.push([Access.None, Access.Step, Access.Ramp, Access.Any][i % 4]);
        b.tripLookup.add(`trip:${id}`, 100 + i);
        b.stopRoutes.addBucket(Array.from({ length: i }, (_, k) => i * 10 + k));
        b.shape.addBucket(Array.from({ length: i % 3 }, (_, k) => [21_000_000 + k, -52_000_000 - i]));
        b.names.addBucket(i % 2 === 0 ? [id, "x"] : []);
        b.modes.addBucket([Mode.Rail, Mode.Bus].slice(0, i % 3));
        b.calls.addBucket(
            Array.from({ length: (i * 2) % 5 }, (_, k) => ({
                stop: i + k,
                at: [k, -i],
                access: k % 2 === 0 ? Access.Ramp : Access.Any,
                mode: k % 2 === 0 ? Mode.Tram : Mode.Rail,
                platform: k === 0 ? "" : `peron ${k}`,
                ride: 60 * k,
            })),
        );
        b.realtime.add(`rt:${id}`, [i, i + 1, i + 2].slice(0, i % 4));
        b.segments.add(i, i + 1, { start: i * 100, end: i * 100 + 7 });
        b.byUid.add(1000 - i * 3, i);
        b.search.addEntry(i, id);
        b.packed.push(i * i - 3);
        b.ratio.push(i / 4);
    });
    b.blob.set(Uint8Array.of(1, 2, 3, 250));

    return builder.build();
};

// What the C++ program below prints, from the JS readers.
const dumpSnapshot = (bytes: Uint8Array): string => {
    const r = schema.read(bytes);
    const lines: string[] = [`city=${r.city}`, `strings=${r.strings.count}`];
    const or = (value: number | undefined) => (value === undefined ? "none" : String(value));

    for (let i = 0; i < r.stopId.length; i++) {
        lines.push(
            `stop ${i} id=${r.strings.get(r.stopId[i])} lat=${r.stopLat[i]} mode=${r.stopMode[i]} access=${r.stopAccess[i]} ratio=${r.ratio[i].toFixed(3)}`,
        );
        lines.push(`routes ${i}=${Array.from(r.stopRoutes.slice(i)).join(",")}`);
        lines.push(`shape ${i}=${Array.from(r.shape.slice(i)).join(",")}`);
        lines.push(`names ${i}=${Array.from(r.names.slice(i), (id) => r.strings.get(id)).join("|")}`);
        lines.push(`modes ${i}=${Array.from(r.modes.slice(i)).join(",")}`);
        for (let row = r.calls.ptr[i]; row < r.calls.ptr[i + 1]; row++) {
            lines.push(
                `call ${i} ${row}: ${r.calls.stop[row]} ${r.calls.at[row * 2]} ${r.calls.at[row * 2 + 1]} ` +
                    `${r.calls.access[row]} ${r.calls.mode[row]} [${r.strings.get(r.calls.platform[row])}] ${r.calls.ride[row]}`,
            );
        }
        const segment = r.segments.findIndex(i, i + 1);
        lines.push(
            `segment ${i}=${segment === undefined ? "none" : `${r.segments.columns.start[segment]} ${r.segments.columns.end[segment]}`}` +
                ` back=${or(r.segments.findIndex(i + 1, i))}`,
        );
        lines.push(`uid ${1000 - i * 3}=${or(r.byUid.find(1000 - i * 3))} ${1001 - i * 3}=${or(r.byUid.find(1001 - i * 3))}`);
    }
    for (const key of KEYS) {
        const keyed = r.realtime.find(`rt:${key}`);
        lines.push(
            `key [${key}] stop=${or(r.stopLookup.find(key))} trip=${or(r.tripLookup.find(`trip:${key}`))} ` +
                `keyed=${keyed === undefined ? "none" : Array.from(keyed).join(",")}`,
        );
    }
    lines.push(`blob=${Array.from(r.blob).join(",")}`);
    lines.push(`constants=1000 4294967295 0.500 1 zażółć 1 ${SCALE} ${Access.Ramp} ${Mode.Rail}`);
    return lines.join("\n");
};

const SNAPSHOT_MAIN = `
#include "sample.hpp"
#include "read.hpp"

template <class T>
static void list(const char* label, uint32_t i, bursztyn::Column<T> values) {
    std::printf("%s %u=", label, i);
    for (size_t k = 0; k < values.size(); k++) std::printf(k ? ",%lld" : "%lld", static_cast<long long>(values[k]));
    std::printf("\\n");
}

static void found(std::optional<uint32_t> value) {
    if (value) std::printf("%u", *value);
    else std::printf("none");
}

int main(int, char** argv) {
    const std::vector<uint64_t> file = readFile(argv[1]);
    sample::Snapshot db;
    const bursztyn::Status status = db.open(reinterpret_cast<const uint8_t*>(file.data()), fileSize);
    if (status != bursztyn::Status::Ok) {
        std::printf("status=%s\\n", bursztyn::describe(status));
        return 0;
    }

    std::printf("city=%.*s\\n", static_cast<int>(db.city.size()), db.city.data());
    std::printf("strings=%u\\n", db.strings.count());

    for (uint32_t i = 0; i < db.stopId.size(); i++) {
        const std::string_view id = db.strings.get(db.stopId[i]);
        std::printf("stop %u id=%.*s lat=%d mode=%u access=%u ratio=%.3f\\n", i, static_cast<int>(id.size()), id.data(),
                    db.stopLat[i], static_cast<unsigned>(db.stopMode[i]), static_cast<unsigned>(db.stopAccess[i]), db.ratio[i]);
        list("routes", i, db.stopRoutes[i]);
        list("shape", i, db.shape[i]);
        std::printf("names %u=", i);
        for (size_t k = 0; k < db.names[i].size(); k++) {
            const std::string_view name = db.strings.get(db.names[i][k]);
            std::printf(k ? "|%.*s" : "%.*s", static_cast<int>(name.size()), name.data());
        }
        std::printf("\\nmodes %u=", i);
        for (size_t k = 0; k < db.modes[i].size(); k++) std::printf(k ? ",%u" : "%u", static_cast<unsigned>(db.modes[i][k]));
        std::printf("\\n");
        for (uint32_t row = db.calls.ptr[i]; row < db.calls.ptr[i + 1]; row++) {
            const std::string_view platform = db.strings.get(db.calls.platform[row]);
            std::printf("call %u %u: %u %d %d %u %u [%.*s] %u\\n", i, row, db.calls.stop[row], db.calls.at[row * 2],
                        db.calls.at[row * 2 + 1], static_cast<unsigned>(db.calls.access[row]),
                        static_cast<unsigned>(db.calls.mode[row]), static_cast<int>(platform.size()), platform.data(),
                        static_cast<unsigned>(db.calls.ride[row]));
        }
        std::printf("segment %u=", i);
        if (const auto row = db.segments.find(i, i + 1)) std::printf("%u %u", db.segments.start[*row], static_cast<unsigned>(db.segments.end[*row]));
        else std::printf("none");
        std::printf(" back=");
        found(db.segments.find(i + 1, i));
        std::printf("\\nuid %u=", 1000 - i * 3);
        found(db.byUid.find(1000 - i * 3));
        std::printf(" %u=", 1001 - i * 3);
        found(db.byUid.find(1001 - i * 3));
        std::printf("\\n");
    }

    std::ifstream keys(argv[2]);
    for (std::string key; std::getline(keys, key);) {
        std::printf("key [%s] stop=", key.c_str());
        found(db.findStopLookup(key));
        std::printf(" trip=");
        found(db.findTripLookup("trip:" + key));
        std::printf(" keyed=");
        if (const auto bucket = db.realtime.findIndex("rt:" + key)) {
            const auto values = db.realtime.buckets[*bucket];
            for (size_t n = 0; n < values.size(); n++) std::printf(n ? ",%u" : "%u", values[n]);
        } else {
            std::printf("none");
        }
        std::printf("\\n");
    }

    std::printf("blob=");
    for (size_t k = 0; k < db.blob.size(); k++) std::printf(k ? ",%u" : "%u", static_cast<unsigned>(db.blob[k]));
    std::printf("\\nconstants=%d %lld %.3f %d %.*s %u %.0f %u %u\\n", sample::precision, static_cast<long long>(sample::NO_SLOT),
                sample::half, sample::live ? 1 : 0, static_cast<int>(sample::label.size()), sample::label.data(),
                static_cast<unsigned>(sample::Kind::Bike), sample::kStopLatScale, static_cast<unsigned>(sample::StopAccess::Ramp),
                static_cast<unsigned>(sample::StopMode::Rail));
    return db.search.size() == 5 && db.packed.size() == 1 ? 0 : 1;
}
`;

const READ_HEADER = `
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

static size_t fileSize = 0;

// Into 8-byte words, so the bytes are aligned the way a snapshot's sections expect.
static std::vector<uint64_t> readFile(const char* path) {
    std::FILE* file = std::fopen(path, "rb");
    std::fseek(file, 0, SEEK_END);
    fileSize = static_cast<size_t>(std::ftell(file));
    std::fseek(file, 0, SEEK_SET);
    std::vector<uint64_t> words(fileSize / 8 + 1);
    if (std::fread(words.data(), 1, fileSize, file) != fileSize) fileSize = 0;
    std::fclose(file);
    return words;
}
`;

const liveSchema = defineRealtimeSchema(
    struct({
        uid: rtU32(),
        flags: rtU8(),
        block: rtU32({ sentinel: 0xffffffff }),
        lag: i16({ clamp: true, scale: 1000 }),
        location: coordPair({ scale: SCALE }),
        seenAt: epochSec(),
        expiresAt: epochSec({ sentinel: 0 }),
        name: str(5),
        canceled: bitset(64),
        title: text(),
        items: subList({ itemValue: rtU16(), itemDelay: i16(), itemCode: str(3) }),
        refs: subList({ ref: rtU32() }),
    }),
    { constants: { LIVE_MIN_SAMPLES: 2 } },
);

interface LiveStore extends RecordGetters<typeof liveSchema> {}
class LiveStore extends RealtimeRecordStore<typeof liveSchema> {
    constructor(buffer: SharedArrayBuffer = liveSchema.allocate(0, 0, 0, 0)) {
        super(buffer, liveSchema);
    }
}
installRecordAccessors(LiveStore, liveSchema);

const ROWS = [
    { uid: 7, block: 12 as number | undefined, lag: -30_000, name: "L15", title: "Zażółć gęślą jaźń 🚌", bits: [0, 33, 63], items: 3, refs: 0 },
    { uid: 0xfffffff0, block: undefined, lag: 9_000_000, name: "długie", title: "", bits: [], items: 0, refs: 2 },
    { uid: 3, block: 0, lag: 0, name: "", title: "x", bits: [5], items: 1, refs: 1 },
];

const fillStore = (store: LiveStore): SharedArrayBuffer => {
    const w = store.beginUpdate(ROWS.length, 4, 3, 64);
    ROWS.forEach((row, i) => {
        w.uid(row.uid);
        w.flags(i * 9);
        w.block(row.block);
        w.lag(row.lag);
        w.location([21.012345 + i, -52.5 - i]);
        w.seenAt(1_700_000_000_000 + i * 1000);
        w.expiresAt(i === 1 ? 1_800_000_000_000 : undefined);
        w.name(row.name);
        for (const bit of row.bits) w.canceled(bit);
        w.title(row.title);
        for (let k = 0; k < row.items; k++) {
            w.items.push();
            w.items.itemValue(i * 100 + k);
            w.items.itemDelay(-k * 60);
            w.items.itemCode(`c${k}`);
        }
        for (let k = 0; k < row.refs; k++) {
            w.refs.push();
            w.refs.ref(1000 + i * 10 + k);
        }
        w.commit();
    });
    return store.endUpdate();
};

// What the C++ program below prints, from the JS getters: C++ reads values as stored.
const dumpStore = (buffer: SharedArrayBuffer): string => {
    const store = new LiveStore(buffer);
    const lines = [`count=${store.count} version=${store.version}`];

    for (let i = 0; i < store.count; i++) {
        const bits: number[] = [];
        for (let bit = 0; bit < 64; bit++) {
            if (store.getCanceled(i, bit)) bits.push(bit);
        }
        const [x, y] = store.getLocation(i);
        lines.push(
            `row ${i}: ${store.getUid(i)} ${store.getFlags(i)} ${store.getBlock(i) ?? 0xffffffff} ${store.getLag(i) / 1000} ` +
                `${Math.round(x * SCALE)} ${Math.round(y * SCALE)} ${store.getSeenAt(i) / 1000} ${(store.getExpiresAt(i) ?? 0) / 1000} ` +
                `[${store.getName(i)}] [${store.getTitle(i)}] bits=${bits.join(",")}`,
        );
        for (let k = 0, at = store.getItemsPtr(i); k < store.getItemsLength(i); k++) {
            lines.push(`item ${at + k}: ${store.getItemValue(at + k)} ${store.getItemDelay(at + k)} [${store.getItemCode(at + k)}]`);
        }
        for (let k = 0, at = store.getRefsPtr(i); k < store.getRefsLength(i); k++) {
            lines.push(`ref ${at + k}: ${store.getRef(at + k)}`);
        }
    }
    lines.push("constants=2 1000 1000000 4294967295 0");
    return lines.join("\n");
};

const STORE_MAIN = `
#include "live.hpp"
#include "read.hpp"

int main(int, char** argv) {
    const std::vector<uint64_t> file = readFile(argv[1]);
    live::Store store;
    const bursztyn::Status status = store.open(reinterpret_cast<const uint8_t*>(file.data()), fileSize);
    if (status != bursztyn::Status::Ok) {
        std::printf("status=%s\\n", bursztyn::describe(status));
        return 0;
    }

    std::printf("count=%u version=%u\\n", store.count(), store.version());
    for (uint32_t row = 0; row < store.count(); row++) {
        const std::string_view name = store.name(row);
        const std::string_view title = store.title(row);
        std::printf("row %u: %u %u %u %d %d %d %u %u [%.*s] [%.*s] bits=", row, store.uid(row), static_cast<unsigned>(store.flags(row)),
                    store.block(row), static_cast<int>(store.lag(row)), store.location(row)[0], store.location(row)[1],
                    store.seenAt(row), store.expiresAt(row), static_cast<int>(name.size()), name.data(),
                    static_cast<int>(title.size()), title.data());
        bool first = true;
        for (uint32_t bit = 0; bit < 80; bit++) {
            if (!store.canceled(row, bit)) continue;
            std::printf(first ? "%u" : ",%u", bit);
            first = false;
        }
        std::printf("\\n");
        for (uint32_t k = 0, at = store.itemsPtr(row); k < store.itemsLength(row); k++) {
            const std::string_view code = store.itemCode(at + k);
            std::printf("item %u: %u %d [%.*s]\\n", at + k, static_cast<unsigned>(store.itemValue(at + k)),
                        static_cast<int>(store.itemDelay(at + k)), static_cast<int>(code.size()), code.data());
        }
        for (uint32_t k = 0, at = store.refsPtr(row); k < store.refsLength(row); k++) {
            std::printf("ref %u: %u\\n", at + k, store.ref(at + k));
        }
    }
    std::printf("constants=%d %.0f %.0f %u %u\\n", live::LIVE_MIN_SAMPLES, live::kLagScale, live::kLocationScale, live::kBlockNone,
                live::kExpiresAtNone);
    return 0;
}
`;

// A compiler to run the generated headers through: the machine's own, or WSL's
// on Windows. Without one the headers are still checked as text.
const toolchain = ((): { compile: string[]; wsl: boolean } | null => {
    const flags = ["-std=c++20", "-Wall", "-Wextra", "-Werror", "-O1", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"];
    for (const compiler of [process.env.CXX, "g++", "clang++", "c++"]) {
        if (compiler && spawnSync(compiler, ["--version"]).status === 0) return { compile: [compiler, ...flags], wsl: false };
    }
    if (process.platform === "win32" && spawnSync("wsl", ["g++", "--version"]).status === 0) {
        return { compile: ["wsl", "g++", ...flags], wsl: true };
    }
    return null;
})();

const dir = mkdtempSync(join(tmpdir(), "bursztyn-cpp-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const visible = (path: string): string =>
    toolchain!.wsl ? path.replace(/^([A-Za-z]):/, (_, drive: string) => `/mnt/${drive.toLowerCase()}`).replaceAll("\\", "/") : path;

const build = (name: string, files: Record<string, string>): string => {
    const folder = join(dir, name);
    mkdirSync(folder, { recursive: true });
    for (const [file, content] of Object.entries(files)) writeFileSync(join(folder, file), content);

    const binary = join(folder, "main");
    const [compiler, ...flags] = toolchain!.compile;
    const result = spawnSync(compiler, [...flags, visible(join(folder, "main.cc")), "-o", visible(binary)], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`the generated header does not compile:\n${result.stderr}`);
    return binary;
};

// The keys go in a file: a shell in between would drop the empty one and may respell the rest.
const run = (binary: string, file: string, bytes: Uint8Array, keys: string[] = []): string => {
    const path = join(dir, file);
    writeFileSync(path, bytes);
    writeFileSync(join(dir, "keys.txt"), keys.join("\n"));
    const command = toolchain!.wsl ? ["wsl", visible(binary)] : [binary];
    const result = spawnSync(command[0], [...command.slice(1), visible(path), visible(join(dir, "keys.txt"))], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`exit ${result.status}:\n${result.stdout}\n${result.stderr}`);
    return result.stdout.trimEnd();
};

describe.skipIf(toolchain === null)("a snapshot read through its generated header", () => {
    const binary = toolchain
        ? build("snapshot", {
              "bursztyn.hpp": renderRuntimeHeader(),
              "sample.hpp": renderSnapshotHeader(schema, { namespace: "sample" }),
              "read.hpp": READ_HEADER,
              "main.cc": SNAPSHOT_MAIN,
          })
        : "";
    const bytes = buildSnapshot();

    it("reads every field, lookup and constant as the JS readers do", () => {
        expect(run(binary, "sample.brsz", bytes, KEYS)).toBe(dumpSnapshot(bytes));
    });

    it("refuses a snapshot of another schema, version or format", () => {
        const other = defineSchema({ fields: { ...fields, extra: numArray(Uint8Array) }, version: 3 });
        expect(run(binary, "other.brsz", other.builder().build())).toMatch(/^status=laid out by another schema/);

        const older = defineSchema({ fields, version: 2 });
        expect(run(binary, "older.brsz", older.builder().build())).toMatch(/^status=at another schema version/);

        const format = bytes.slice();
        format[4] = 9;
        expect(run(binary, "format.brsz", format)).toBe("status=written in another format version");
        expect(run(binary, "junk.brsz", new Uint8Array(64).fill(7))).toBe("status=not a bursztyn buffer");
    });

    it("refuses a snapshot cut short instead of reading past its end", () => {
        expect(run(binary, "cut.brsz", bytes.slice(0, bytes.length - 40))).toBe("status=truncated");
        expect(run(binary, "header.brsz", bytes.slice(0, 48))).toBe("status=truncated");
        expect(run(binary, "empty.brsz", new Uint8Array(0))).toBe("status=not a bursztyn buffer");
    });
});

describe.skipIf(toolchain === null)("a realtime store read through its generated header", () => {
    const binary = toolchain
        ? build("store", {
              "bursztyn.hpp": renderRuntimeHeader(),
              "live.hpp": renderRealtimeHeader(liveSchema, { namespace: "live" }),
              "read.hpp": READ_HEADER,
              "main.cc": STORE_MAIN,
          })
        : "";

    it("reads every column and sub-list as the JS getters do", () => {
        const buffer = fillStore(new LiveStore());
        expect(run(binary, "live.bin", new Uint8Array(buffer))).toBe(dumpStore(buffer));
    });

    it("reads an empty store and one published again", () => {
        const store = new LiveStore();
        expect(run(binary, "empty.bin", new Uint8Array(store.buffer))).toBe("count=0 version=0\nconstants=2 1000 1000000 4294967295 0");

        fillStore(store);
        const again = fillStore(store);
        expect(run(binary, "again.bin", new Uint8Array(again))).toBe(dumpStore(again));
    });

    it("never reads past a section, whatever a row says", () => {
        const buffer = fillStore(new LiveStore());
        const view = new DataView(buffer);
        const rows = (RT_CAPACITY_WORD + liveSchema.sections.length) * 4;
        view.setUint32(RT_CAPACITY_WORD * 4 - 4, 1000, true);
        view.setUint32(rows + liveSchema.offsets.itemsPtr, 8, true);
        view.setUint16(rows + liveSchema.offsets.itemsCount, 500, true);
        view.setUint32(rows + liveSchema.recordSizes[0] + liveSchema.offsets.refsPtr, 0xfffffff0, true);
        view.setUint32(rows + liveSchema.offsets.title + 4, 0xffffff00, true);

        const lines = run(binary, "torn.bin", new Uint8Array(buffer)).split("\n");
        expect(lines[0]).toBe("count=10 version=1");
        expect(lines.filter((line) => line.startsWith("item "))).toEqual(["item 8: 0 0 []", "item 9: 0 0 []", "item 3: 200 0 [c0]"]);
        expect(lines.filter((line) => line.startsWith("ref "))).toEqual(["ref 2: 1020"]);
        expect(lines[1]).toContain("[L15] []");
    });

    it("refuses a buffer of another layout, and one cut short", () => {
        const other = defineRealtimeSchema(struct({ uid: rtU32() }));
        expect(run(binary, "other.bin", new Uint8Array(other.allocate(4)))).toMatch(/^status=laid out by another schema/);

        const buffer = new Uint8Array(fillStore(new LiveStore()));
        expect(run(binary, "cut.bin", buffer.slice(0, buffer.length - 8))).toBe("status=truncated");
        expect(run(binary, "junk.bin", new Uint8Array(64))).toBe("status=not a bursztyn buffer");
    });
});

describe("renderSnapshotHeader", () => {
    it("carries the schema's hash, version and section count", () => {
        const header = renderSnapshotHeader(schema, { namespace: "sample" });
        expect(header).toContain(`kSchemaHash = 0x${schema.hash.toString(16).padStart(16, "0")}ull;`);
        expect(header).toContain("kSchemaVersion = 3;");
        expect(header).toContain(`kSectionCount = ${schema.compiled.totalSections};`);
    });

    it("changes with anything the hash covers and with a constant", () => {
        const base = renderSnapshotHeader(schema, { namespace: "sample" });
        const rescaled = defineSchema({ fields: { ...fields, stopLat: numArray(Int32Array, { scale: 1e7 }) }, version: 3 });
        expect(renderSnapshotHeader(rescaled, { namespace: "sample" })).toContain("kStopLatScale = 10000000;");

        const constant = defineSchema({ fields, version: 3, constants: { precision: 100 } });
        expect(constant.hash).toBe(schema.hash);
        expect(renderSnapshotHeader(constant, { namespace: "sample" })).not.toBe(base);
    });

    it("refuses names C++ cannot spell or would define twice", () => {
        const render = (extra: Record<string, any>, constants = {}) =>
            renderSnapshotHeader(defineSchema({ fields: { strings: stringTable(), ...extra }, constants }), { namespace: "x" });

        expect(() => render({ "stop-id": stringRefArray() })).toThrow(/"stop-id" cannot be a C\+\+ identifier/);
        expect(() => render({ calls: multiBucketArray({ ptr: u32() }) })).toThrow(/calls\.ptr.*Rename the column/);
        expect(() => render({ a: multiBucketArray({ bMode: enumColumn(Mode) }), aBMode: enumArray(Mode) })).toThrow(
            /define ABMode twice/,
        );
        expect(() => render({ mode: enumArray(Mode) }, { Mode: 1 })).toThrow(/define Mode twice/);
        expect(() => render({}, { ratio: Infinity })).toThrow(/constants\.ratio/);
    });

    it("spells a keyword with a trailing underscore", () => {
        const header = renderSnapshotHeader(
            defineSchema({ fields: { strings: stringTable(), class: numArray(Uint8Array), kind: enumArray({ default: 0, new: 1 }) } }),
            { namespace: "x" },
        );
        expect(header).toContain("bursztyn::Column<uint8_t> class_;");
        expect(header).toContain("default_ = 0,");
    });
});

describe("renderRealtimeHeader", () => {
    it("carries the layout hash the buffers are allocated with", () => {
        const header = renderRealtimeHeader(liveSchema, { namespace: "live" });
        expect(header).toContain(`kLayoutHash = 0x${liveSchema.hash.toString(16).padStart(16, "0")}ull;`);
    });

    it("refuses a column named like the store's own members", () => {
        expect(() => renderRealtimeHeader(defineRealtimeSchema(struct({ count: rtU32() })), { namespace: "x" })).toThrow(
            /define count twice/,
        );
    });
});
