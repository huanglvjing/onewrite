import { OneWriteError } from "./errors.ts";

const FNV32_A = 0x811c9dc5;
const FNV32_B = 0x9e3779b9;
const FNV32_C = 0x85ebca6b;
const FNV32_D = 0xc2b2ae35;
const FNV32_PRIME = 0x01000193;

const encoder: TextEncoder = new TextEncoder();

export function computePayloadHash(rawInput: unknown): string {
  return hashWithAncestors(rawInput, new Set<object>());
}

function hashWithAncestors(rawInput: unknown, ancestors: Set<object>): string {
  let a = FNV32_A;
  let b = FNV32_B;
  let c = FNV32_C;
  let d = FNV32_D;

  const mixWord = (w: number): void => {
    a = Math.imul(a ^ w, FNV32_PRIME);
    b = Math.imul(b ^ ((w >>> 8) | (w << 24)), FNV32_PRIME);
    c = Math.imul(c ^ ((w >>> 16) | (w << 16)), FNV32_C);
    d = Math.imul(d ^ ((w >>> 24) | (w << 8)), FNV32_D);
  };

  const writeByte = (byteVal: number): void => {
    mixWord(byteVal & 0xff);
  };

  const writeUint32 = (n: number): void => {
    mixWord(n >>> 0);
  };

  const writeBytes = (bytes: Uint8Array): void => {
    const len = bytes.length;
    writeUint32(len);
    const view = new DataView(bytes.buffer, bytes.byteOffset, len);
    const wordEnd = len - (len & 3);
    for (let i = 0; i < wordEnd; i += 4) {
      mixWord(view.getUint32(i, true));
    }
    for (let i = wordEnd; i < len; i++) {
      writeByte(bytes[i]!);
    }
  };

  const writeString = (str: string): void => {
    writeBytes(encoder.encode(str));
  };

  const enterObject = (obj: object): void => {
    if (ancestors.has(obj)) {
      throw OneWriteError.validationError("Circular reference detected in action input payload.");
    }
    ancestors.add(obj);
  };

  const feed = (value: unknown): void => {
    if (value === null) {
      writeByte(0x01);
      return;
    }
    if (value === undefined) {
      writeByte(0x02);
      return;
    }
    switch (typeof value) {
      case "boolean":
        writeByte(value ? 0x03 : 0x04);
        return;
      case "number":
        writeByte(0x05);
        writeString(Number.isNaN(value) ? "NaN" : Object.is(value, -0) ? "0" : String(value));
        return;
      case "bigint":
        writeByte(0x06);
        writeString(value.toString());
        return;
      case "string":
        writeByte(0x07);
        writeString(value);
        return;
      case "object": {
        if (value instanceof Date) {
          writeByte(0x08);
          writeString(Number.isNaN(value.getTime()) ? "InvalidDate" : value.toISOString());
          return;
        }
        if (value instanceof Uint8Array) {
          writeByte(0x09);
          writeBytes(value);
          return;
        }
        enterObject(value);
        try {
          if (Array.isArray(value)) {
            writeByte(0x0a);
            writeUint32(value.length);
            for (let i = 0; i < value.length; i++) {
              feed(value[i]);
            }
            return;
          }
          if (value instanceof Map) {
            writeByte(0x0c);
            const pairs: Array<readonly [string, string]> = [];
            for (const [mk, mv] of value.entries()) {
              pairs.push([hashWithAncestors(mk, ancestors), hashWithAncestors(mv, ancestors)]);
            }
            pairs.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0));
            writeUint32(pairs.length);
            for (const [hk, hv] of pairs) {
              writeString(hk);
              writeString(hv);
            }
            return;
          }
          if (value instanceof Set) {
            writeByte(0x0d);
            const itemHashes: string[] = [];
            for (const item of value.values()) {
              itemHashes.push(hashWithAncestors(item, ancestors));
            }
            itemHashes.sort();
            writeUint32(itemHashes.length);
            for (const ih of itemHashes) {
              writeString(ih);
            }
            return;
          }
          writeByte(0x0b);
          const obj = value as Record<string, unknown>;
          const keys = Object.keys(obj)
            .filter((k) => obj[k] !== undefined)
            .sort();
          writeUint32(keys.length);
          for (const k of keys) {
            writeString(k);
            feed(obj[k]);
          }
        } finally {
          ancestors.delete(value);
        }
        return;
      }
      default:
        writeByte(0x0f);
        writeString(String(value));
    }
  };

  feed(rawInput);
  const hex32 = (n: number): string => (n >>> 0).toString(16).padStart(8, "0");
  return `${hex32(a)}${hex32(b)}${hex32(c)}${hex32(d)}`;
}
