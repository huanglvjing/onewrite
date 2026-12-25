const FNV_OFFSET_A = 0xcbf29ce484222325n;
const FNV_OFFSET_B = 0x84222325cbf29ce4n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

const encoder: TextEncoder = new TextEncoder();

export function computePayloadHash(rawInput: unknown): string {
  let h1 = FNV_OFFSET_A;
  let h2 = FNV_OFFSET_B;

  const writeByte = (b: number): void => {
    const big = BigInt(b & 0xff);
    h1 = ((h1 ^ big) * FNV_PRIME) & MASK_64;
    h2 = ((h2 * FNV_PRIME) ^ big) & MASK_64;
  };

  const writeUint32 = (n: number): void => {
    writeByte(n);
    writeByte(n >>> 8);
    writeByte(n >>> 16);
    writeByte(n >>> 24);
  };

  const writeBytes = (bytes: Uint8Array): void => {
    writeUint32(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      writeByte(bytes[i]!);
    }
  };

  const writeString = (str: string): void => {
    writeBytes(encoder.encode(str));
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
          writeString(value.toISOString());
          return;
        }
        if (value instanceof Uint8Array) {
          writeByte(0x09);
          writeBytes(value);
          return;
        }
        if (Array.isArray(value)) {
          writeByte(0x0a);
          writeUint32(value.length);
          for (let i = 0; i < value.length; i++) feed(value[i]);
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
        return;
      }
      default:
        writeByte(0x0f);
        writeString(String(value));
    }
  };

  feed(rawInput);
  return `${h1.toString(16).padStart(16, "0")}${h2.toString(16).padStart(16, "0")}`;
}
