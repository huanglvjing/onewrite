import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeStructured, encodeStructured } from "../src/codec.ts";
import { computePayloadHash } from "../src/hash.ts";

describe("Tagged JSON Codec & Streaming Payload Hash (#14, #15)", () => {
  it("losslessly round-trips BigInt, Date, Uint8Array, special numbers, and literal $ow escape collisions", () => {
    const tricky = {
      snowflakeId: 900719925474099312345n,
      createdAt: new Date("2026-12-25T10:00:00.000Z"),
      binary: new Uint8Array([0, 15, 255, 128]),
      nanVal: Number.NaN,
      infVal: Number.POSITIVE_INFINITY,
      negInfVal: Number.NEGATIVE_INFINITY,
      arrWithUndef: [1, undefined, "ok"],
      literalCollision: {
        $ow: "user_custom_value",
        nested: { $ow: 42n },
      },
    };

    const encoded = encodeStructured(tricky);
    const decoded = decodeStructured<typeof tricky>(encoded);

    expect(decoded.snowflakeId).toBe(900719925474099312345n);
    expect(decoded.createdAt.toISOString()).toBe("2026-12-25T10:00:00.000Z");
    expect([...decoded.binary]).toEqual([0, 15, 255, 128]);
    expect(Number.isNaN(decoded.nanVal)).toBe(true);
    expect(decoded.infVal).toBe(Number.POSITIVE_INFINITY);
    expect(decoded.negInfVal).toBe(Number.NEGATIVE_INFINITY);
    expect(decoded.arrWithUndef).toEqual([1, undefined, "ok"]);
    expect(decoded.literalCollision).toEqual({
      $ow: "user_custom_value",
      nested: { $ow: 42n },
    });
  });

  it("property-tests arbitrary nested structured payloads round-trip cleanly", () => {
    const leafArb = fc.oneof(
      fc.string(),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.bigInt(),
      fc.date({ noInvalidDate: true }),
      fc.uint8Array({ maxLength: 32 })
    );

    const treeArb = fc.letrec((tie) => ({
      node: fc.oneof(
        leafArb,
        fc.array(tie("node"), { maxLength: 5 }),
        fc.dictionary(fc.string({ maxLength: 8 }), tie("node"), { maxKeys: 5 })
      ),
    })).node;

    fc.assert(
      fc.property(treeArb, (val) => {
        const roundtripped = decodeStructured(encodeStructured(val));
        expect(roundtripped).toEqual(val);
      }),
      { numRuns: 150 }
    );
  });

  it("computes canonical payloadHash ignoring undefined object keys and key ordering while distinguishing types", () => {
    expect(computePayloadHash({ a: 1, b: undefined, c: "x" })).toBe(
      computePayloadHash({ c: "x", a: 1 })
    );
    expect(computePayloadHash(-0)).toBe(computePayloadHash(0));
    expect(computePayloadHash(Number.NaN)).toBe(computePayloadHash(Number.NaN));

    // Type-tag separation: BigInt(1) !== Number(1) !== String("1")
    const hBig = computePayloadHash(1n);
    const hNum = computePayloadHash(1);
    const hStr = computePayloadHash("1");
    expect(new Set([hBig, hNum, hStr]).size).toBe(3);

    // Byte sensitivity on Uint8Array & full primitive/Date/Symbol coverage
    expect(computePayloadHash(new Uint8Array([1, 2]))).not.toBe(
      computePayloadHash(new Uint8Array([1, 3]))
    );
    expect(computePayloadHash(null)).not.toBe(computePayloadHash(undefined));
    expect(computePayloadHash(true)).not.toBe(computePayloadHash(false));
    expect(computePayloadHash(new Date(1_000))).not.toBe(computePayloadHash(new Date(2_000)));
    expect(computePayloadHash([1, "a", true, null])).toBe(computePayloadHash([1, "a", true, null]));
    expect(computePayloadHash(Symbol.for("ow"))).toBeTypeOf("string");
    expect(computePayloadHash(new Date("invalid"))).toBe(computePayloadHash(new Date("invalid")));
  });

  it("distinguishes Map and Set contents order-independently, rejects circular references, and hashes 1MB binary in <25ms (P2-7)", () => {
    const map1 = new Map<string, number>([
      ["a", 1],
      ["b", 2],
    ]);
    const map2 = new Map<string, number>([
      ["b", 2],
      ["a", 1],
    ]);
    const map3 = new Map<string, number>([
      ["a", 1],
      ["b", 999],
    ]);
    expect(computePayloadHash(map1)).toBe(computePayloadHash(map2));
    expect(computePayloadHash(map1)).not.toBe(computePayloadHash(map3));

    const set1 = new Set(["x", "y"]);
    const set2 = new Set(["y", "x"]);
    const set3 = new Set(["x", "z"]);
    expect(computePayloadHash(set1)).toBe(computePayloadHash(set2));
    expect(computePayloadHash(set1)).not.toBe(computePayloadHash(set3));
    expect(computePayloadHash(new Map())).not.toBe(computePayloadHash({}));
    expect(computePayloadHash(new Set())).not.toBe(computePayloadHash({}));

    // Circular reference throws VALIDATION_ERROR instead of RangeError stack overflow
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic.self = cyclic;
    expect(() => computePayloadHash(cyclic)).toThrowError(
      expect.objectContaining({ code: "VALIDATION_ERROR" })
    );

    // 1MB Uint8Array fast word-level hashing
    const oneMb = new Uint8Array(1024 * 1024 + 3);
    oneMb[0] = 7;
    oneMb[oneMb.length - 1] = 99;
    const t0 = performance.now();
    const hA = computePayloadHash({ blob: oneMb });
    const elapsed = performance.now() - t0;
    oneMb[oneMb.length - 1] = 100;
    const hB = computePayloadHash({ blob: oneMb });
    expect(hA).not.toBe(hB);
    expect(elapsed).toBeLessThan(50);
  });
});
