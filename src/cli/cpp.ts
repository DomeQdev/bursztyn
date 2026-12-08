// `bursztyn cpp`: the C++ headers the config asks for, written out or checked
// against what is on disk. A header is everything C++ knows about a layout, so
// one left behind by a schema change is reported the way drift is.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { enforcement } from "../bundle.ts";
import { ConfigError, resolveHeaders, type HeaderTarget } from "../config.ts";
import { RUNTIME_HEADER_NAME, renderRuntimeHeader } from "../cpp/runtime.ts";
import { renderSnapshotHeader } from "../cpp/snapshot.ts";
import { renderRealtimeHeader } from "../realtime/cpp.ts";
import { RealtimeSchema } from "../realtime/schema.ts";
import { Schema } from "../schema.ts";
import { loadConfigFile, moduleExports } from "./load.ts";
import { args, bold, dim, fail, green, red, write } from "./terminal.ts";

interface HeaderFile {
    path: string;
    content: string;
}

const describesLayout = (value: unknown): value is Schema<any> | RealtimeSchema<any> =>
    value instanceof Schema || value instanceof RealtimeSchema;

const renderHeader = async (header: HeaderTarget): Promise<HeaderFile> => {
    const found = Object.entries(await moduleExports(header.schema)).filter((entry) => describesLayout(entry[1]));
    const names = found.map(([name]) => name);
    const match = header.export === undefined ? found : found.filter(([name]) => name === header.export);

    if (match.length !== 1) {
        return fail(
            header.export !== undefined
                ? `${header.schema} has no schema exported as ${bold(header.export)}.\n\n` +
                      (names.length > 0 ? `  It exports: ${names.join(", ")}` : `  It exports no schema at all.`)
                : found.length === 0
                  ? `${header.schema} does not export a schema.\n\n` +
                    `  Expected something built with ${bold("defineSchema()")} or ${bold("defineRealtimeSchema()")}.`
                  : `${header.schema} exports ${found.length} schemas: ${names.join(", ")}.\n\n` +
                    `  Say which one the header is for:  { "schema": "${header.schema}", "export": "${names[0]}" }`,
        );
    }

    const schema = match[0][1] as Schema<any> | RealtimeSchema<any>;
    const options = { namespace: header.name };
    return {
        path: header.path,
        content: schema instanceof Schema ? renderSnapshotHeader(schema, options) : renderRealtimeHeader(schema, options),
    };
};

/** Every header the config asks for, with the runtime they include first; null when it asks for none. */
const planHeaders = async (): Promise<HeaderFile[] | null> => {
    let plan: ReturnType<typeof resolveHeaders>;
    try {
        plan = resolveHeaders(await loadConfigFile());
    } catch (error) {
        if (error instanceof ConfigError) return fail(error.message);
        throw error;
    }
    if (plan === null) return null;

    // A header describes the schema as it is now, drifted or not.
    enforcement.enabled = false;

    const files: HeaderFile[] = [{ path: `${plan.out}/${RUNTIME_HEADER_NAME}`, content: renderRuntimeHeader() }];
    for (const header of plan.headers) files.push(await renderHeader(header));
    return files;
};

const onDisk = async (path: string): Promise<string | null> => readFile(resolve(path), "utf8").catch(() => null);

/** The headers that no longer say what their schemas do. Empty when the config asks for none. */
export const staleHeaders = async (): Promise<string[]> => {
    const stale: string[] = [];
    for (const file of (await planHeaders()) ?? []) {
        if ((await onDisk(file.path)) !== file.content) stale.push(file.path);
    }
    return stale;
};

/** Writes the headers that changed. False when the config asks for none. */
export const writeHeaders = async (): Promise<boolean> => {
    const files = await planHeaders();
    if (files === null) return false;

    for (const file of files) {
        if ((await onDisk(file.path)) === file.content) {
            write(`${green("✓")} ${file.path} ${dim("unchanged")}`);
            continue;
        }
        await mkdir(dirname(resolve(file.path)), { recursive: true });
        await writeFile(resolve(file.path), file.content);
        write(`${green("✓")} ${bold(file.path)}`);
    }
    return true;
};

export const reportStaleHeaders = (stale: string[]) => {
    write(`${red("✗")} C++ headers are out of date`);
    write("");
    for (const path of stale) write(`  ${red("~")} ${path}`);
    write("");
    write(`  Run:  ${bold("bursztyn cpp")}`);
};

export const runCpp = async () => {
    if (args.includes("--check")) {
        const stale = await staleHeaders();
        if (stale.length === 0) return write(`${green("✓")} C++ headers are up to date`);
        reportStaleHeaders(stale);
        process.exitCode = 1;
        return;
    }

    if (await writeHeaders()) return;

    fail(
        `No C++ headers configured.\n\n  Add them to bursztyn.config.json:\n\n` +
            `    { "cpp": { "out": "./native/gen", "headers": ["./src/schema.ts"] } }`,
    );
};
