import { numColumn, splitScale, stringRef, type ColumnSpec, type Columns } from "./columns.ts";
import { RetiredSignatureError, UnknownSignatureError } from "./errors.ts";
import {
    bucketArray,
    chunkedArray,
    codedArray,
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
} from "./fields/index.ts";
import { stringTable } from "./strings.ts";
import { enumColumnFromTag, enumFromSignature } from "./fields/enum.ts";
import { flagsColumnFromTag, flagsFromSignature } from "./fields/flags.ts";

// A named-value column or field whose member list does not parse — or parses
// into something the constructor refuses — is as unreadable as an unknown kind.
const readNamed = <T>(signature: string, read: () => T | null): T => {
    let result: T | null = null;
    try {
        result = read();
    } catch {
        // fall through to the refusal below
    }
    if (result === null) throw new UnknownSignatureError(signature);
    return result;
};
import type { IntegerArrayConstructor } from "./fields/coded.ts";
import type { Field, TypedArrayConstructor } from "./types.ts";

const TYPED_ARRAYS: Record<string, TypedArrayConstructor> = {
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
};

const typedArrayByName = (name: string, signature: string): TypedArrayConstructor => {
    const ctor = TYPED_ARRAYS[name];
    if (!ctor) throw new UnknownSignatureError(signature);
    return ctor;
};

const columnFromTag = (tag: string, signature: string): ColumnSpec => {
    if (tag === "strRef") return stringRef();
    if (tag.startsWith("enum:")) return readNamed(signature, () => enumColumnFromTag(tag));
    if (tag.startsWith("flags:")) return readNamed(signature, () => flagsColumnFromTag(tag));

    const [body, scale] = scaledOrThrow(tag, signature);
    const sep = body.lastIndexOf(":");
    if (sep === -1) throw new UnknownSignatureError(signature);

    const stride = Number(body.slice(sep + 1));
    if (!Number.isInteger(stride) || stride < 1) throw new UnknownSignatureError(signature);

    return numColumn(typedArrayByName(body.slice(0, sep), signature), stride, { scale });
};

const scaledOrThrow = (text: string, signature: string): [body: string, scale: number | undefined] => {
    const split = splitScale(text);
    if (!split) throw new UnknownSignatureError(signature);
    return split;
};

const columnsFromTags = (spec: string, signature: string): Columns => {
    const columns: Columns = {};
    if (spec.length === 0) return columns;

    for (const part of spec.split(",")) {
        const eq = part.indexOf("=");
        if (eq === -1) throw new UnknownSignatureError(signature);
        columns[part.slice(0, eq)] = columnFromTag(part.slice(eq + 1), signature);
    }

    return columns;
};

// "Int32Array" or "Int32Array:delta", the tail of a coded or chunked signature.
const codedFromTag = (rest: string, signature: string) => {
    const [name, flag, extra] = rest.split(":");
    if ((flag !== undefined && flag !== "delta") || extra !== undefined) throw new UnknownSignatureError(signature);
    return { ctor: typedArrayByName(name, signature) as IntegerArrayConstructor, options: { delta: flag === "delta" } };
};

export const fieldFromSignature = (signature: string): Field<any, any> => {
    const sep = signature.indexOf(":");
    const kind = sep === -1 ? signature : signature.slice(0, sep);
    const rest = sep === -1 ? "" : signature.slice(sep + 1);

    switch (kind) {
        case "stringTable":
            return stringTable();
        case "stringRefArray":
            return stringRefArray();
        case "singleStringRef":
            return singleStringRef();
        case "trigramIndex":
            return trigramIndex();
        case "sortedU32Index":
            return sortedU32Index();
        case "rawBytes":
            return rawBytes();
        case "num": {
            const [name, scale] = scaledOrThrow(rest, signature);
            return numArray(typedArrayByName(name, signature), { scale });
        }
        case "coded": {
            const { ctor, options } = codedFromTag(rest, signature);
            return codedArray(ctor, options);
        }
        case "chunked": {
            const { ctor, options } = codedFromTag(rest, signature);
            return chunkedArray(ctor, options);
        }
        case "enum":
            return readNamed(signature, () => enumFromSignature(signature));
        case "flags":
            return readNamed(signature, () => flagsFromSignature(signature));
        case "hashLookup":
            return hashLookup(rest.length > 0 ? { verifyVia: rest } : undefined);
        case "bucketArray":
            return bucketArray(columnFromTag(rest, signature));
        case "keyedIndex":
            return keyedIndex(columnFromTag(rest, signature));
        case "multiBucketArray":
            return multiBucketArray(columnsFromTags(rest, signature));
        case "pairIndex3":
            return pairIndex(columnsFromTags(rest, signature));
        // The two key placements before `pairIndex3`. 1.x kept them readable so
        // a snapshot could be migrated off them; 2.0 reads only the current
        // one, and says how to get there rather than "unknown".
        case "pairIndex2":
        case "pairIndex":
            throw new RetiredSignatureError(signature, "pairIndex3");
        default:
            throw new UnknownSignatureError(signature);
    }
};
