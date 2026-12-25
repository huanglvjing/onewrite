const TAG_KEY = "$ow";

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const len = hex.length / 2;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toTaggedValue(val: unknown): unknown {
  if (val === undefined) {
    return { [TAG_KEY]: "u" };
  }
  if (typeof val === "bigint") {
    return { [TAG_KEY]: "b", v: val.toString() };
  }
  if (typeof val === "number") {
    if (Number.isNaN(val)) {
      return { [TAG_KEY]: "n", v: "NaN" };
    }
    if (!Number.isFinite(val)) {
      return { [TAG_KEY]: "n", v: val > 0 ? "Inf" : "-Inf" };
    }
    return val;
  }
  if (val === null || typeof val !== "object") {
    return val;
  }
  if (val instanceof Date) {
    return { [TAG_KEY]: "d", v: val.toISOString() };
  }
  if (val instanceof Uint8Array) {
    return { [TAG_KEY]: "y", v: bytesToHex(val) };
  }
  if (Array.isArray(val)) {
    return val.map((item) => toTaggedValue(item));
  }

  const record = val as Record<string, unknown>;
  const mapped: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    const propVal = record[key];
    if (propVal !== undefined) {
      mapped[key] = toTaggedValue(propVal);
    }
  }
  if (Object.prototype.hasOwnProperty.call(record, TAG_KEY)) {
    return { [TAG_KEY]: "esc", v: mapped };
  }
  return mapped;
}

function fromTaggedValue(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object") {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => fromTaggedValue(item));
  }

  const obj = raw as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, TAG_KEY) && typeof obj[TAG_KEY] === "string") {
    const tag = obj[TAG_KEY];
    switch (tag) {
      case "u":
        return undefined;
      case "b":
        return BigInt(obj.v as string);
      case "n":
        if (obj.v === "NaN") return Number.NaN;
        return obj.v === "Inf" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
      case "d":
        return new Date(obj.v as string);
      case "y":
        return hexToBytes(obj.v as string);
      case "esc": {
        const inner = obj.v as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(inner)) {
          out[k] = fromTaggedValue(inner[k]);
        }
        return out;
      }
    }
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    out[key] = fromTaggedValue(obj[key]);
  }
  return out;
}

export function encodeStructured(value: unknown): string {
  return JSON.stringify(toTaggedValue(value));
}

export function decodeStructured<T = unknown>(encoded: string): T {
  return fromTaggedValue(JSON.parse(encoded)) as T;
}
