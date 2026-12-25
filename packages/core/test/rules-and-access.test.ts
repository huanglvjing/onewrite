import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createOneWrite,
  defineAction,
  defineAtomicRule,
  defineEffectRule,
  defineGuardRule,
  defineResource,
  OneWriteError,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
  type SyncUnitOfWorkDriver,
} from "../src/index.ts";

interface AppActor extends BaseActor {
  readonly id: string | null;
  readonly role: "anonymous" | "member" | "admin";
  readonly scopeId: string;
}

interface OrderState {
  subtotal: number;
  total: number;
  version: number;
}

const ProjectRes = defineResource("project", { serializeKey: (id: string) => id });
const OrderItemRes = defineResource("order_item", {
  serializeKey: (k: { orderId: string; itemId: string }) => `${k.orderId}:${k.itemId}`,
  belongsTo: {
    project: { resource: ProjectRes, mapKey: (k) => k.orderId },
  },
});
const OrderRes = defineResource("order", { serializeKey: (id: string) => id });

function createMemoryDriver(db: Map<string, OrderState>): SyncUnitOfWorkDriver<
  ReturnType<typeof buildMutators>,
  Map<string, OrderState>,
  AppActor
> {
  return {
    runTransaction<T>(fn: (tx: Map<string, OrderState>, sp: <S>(f: (t: Map<string, OrderState>) => S) => S) => T): T {
      const snapshot = new Map<string, OrderState>();
      for (const [k, v] of db) snapshot.set(k, { ...v });
      try {
        return fn(db, (spFn) => {
          const innerSnap = new Map<string, OrderState>();
          for (const [k, v] of db) innerSnap.set(k, { ...v });
          try {
            return spFn(db);
          } catch (e) {
            db.clear();
            for (const [k, v] of innerSnap) db.set(k, v);
            throw e;
          }
        });
      } catch (e) {
        db.clear();
        for (const [k, v] of snapshot) db.set(k, v);
        throw e;
      }
    },
    createMutators: buildMutators,
  };
}

function buildMutators(tx: Map<string, OrderState>, journal: FactJournal, _actor: AppActor) {
  return {
    items: {
      add: trackMutator(journal, {
        run: (p: { orderId: string; itemId: string; amount: number }) => {
          const cur = tx.get(p.orderId) ?? { subtotal: 0, total: 0, version: 0 };
          tx.set(p.orderId, { ...cur, subtotal: cur.subtotal + p.amount });
          return cur.subtotal + p.amount;
        },
        record: ([p]) => ({
          kind: "touch",
          resource: OrderItemRes,
          key: { orderId: p.orderId, itemId: p.itemId },
          op: "create",
        }),
      }),
    },
    orders: {
      markSubtotal: trackMutator(journal, {
        run: (orderId: string) => tx.get(orderId)!.subtotal,
        record: ([orderId]) => ({
          kind: "touch",
          resource: OrderRes,
          key: orderId,
          op: "update",
          aspects: ["subtotal"],
        }),
      }),
      computeTotalWithTax: trackMutator(journal, {
        run: (orderId: string) => {
          const cur = tx.get(orderId)!;
          cur.total = cur.subtotal + 10;
          return cur.total;
        },
        record: ([orderId]) => ({
          kind: "touch",
          resource: OrderRes,
          key: orderId,
          op: "update",
          aspects: ["total"],
        }),
      }),
      illegalProjectTouch: trackMutator(journal, {
        run: () => "illegal",
        record: () => ({
          kind: "touch",
          resource: ProjectRes,
          key: "p_illegal",
          op: "update",
        }),
      }),
    },
  };
}

type Env = OneWriteEnv<ReturnType<typeof buildMutators>, Map<string, OrderState>, AppActor>;

describe("Gate ordering, Fail-Closed AccessPolicy, multi-step derive & version writeback (#02, #06, #07, #08, #11, #18)", () => {
  it("runs Schema validation BEFORE AccessPolicy predicate and enforces anonymous actor.id === null rules (#02)", async () => {
    const db = new Map<string, OrderState>();
    let predicateReceivedParsedAmount: number | null = null;

    const ow = createOneWrite({
      driver: createMemoryDriver(db),
      guards: [
        defineGuardRule<Env>()({
          id: "guard:ban-locked",
          check: ({ actor }) => {
            if (actor.scopeId === "locked_tenant") {
              throw OneWriteError.forbidden("Tenant locked");
            }
          },
        }),
      ],
      actions: {
        publicPing: defineAction<Env>()({
          access: "public",
          input: z.object({ msg: z.string().default("hi") }),
          run: (_ctx, input) => input.msg,
        }),
        authOnly: defineAction<Env>()({
          access: "authenticated",
          input: z.object({}),
          run: () => "ok",
        }),
        roleOnly: defineAction<Env>()({
          access: { roles: ["admin"] },
          input: z.object({}),
          run: () => "admin_ok",
        }),
        customPredicate: defineAction<Env>()({
          access: ({ actor, input }) => {
            predicateReceivedParsedAmount = input.amount;
            return actor.id !== null && input.amount <= 100;
          },
          input: z.object({ amount: z.coerce.number() }),
          run: (_ctx, input) => input.amount,
        }),
      },
    });

    const anon: AppActor = { id: null, role: "admin", scopeId: "t1" }; // Even if role claims admin, id === null!
    const member: AppActor = { id: "u1", role: "member", scopeId: "t1" };

    // Public allows anonymous
    const pub = await ow.actions.publicPing({}, { actor: anon });
    expect(pub.data).toBe("hi");

    // Authenticated & Roles reject anonymous actor.id === null!
    await expect(ow.actions.authOnly({}, { actor: anon })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(ow.actions.roleOnly({}, { actor: anon })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(ow.actions.roleOnly({}, { actor: member })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    // Invalid schema throws VALIDATION_ERROR BEFORE calling customPredicate
    await expect(
      ow.actions.customPredicate({ amount: "not_a_num" as unknown as number }, { actor: member })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(predicateReceivedParsedAmount).toBeNull();

    // Coerced schema passes parsed number into customPredicate
    const okRes = await ow.actions.customPredicate(
      { amount: "80" as unknown as number },
      { actor: member }
    );
    expect(predicateReceivedParsedAmount).toBe(80);
    expect(okRes.data).toBe(80);

    // customPredicate returning false rejects with FORBIDDEN
    await expect(
      ow.actions.customPredicate({ amount: 250 }, { actor: member })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Global guard rejects locked tenant
    await expect(
      ow.actions.authOnly({}, { actor: { id: "u2", role: "member", scopeId: "locked_tenant" } })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("executes same-table aspect-ordered derive (subtotal -> total), single aggregate version bump, and migration skipInModes (#06, #07, #08, #18)", async () => {
    const db = new Map<string, OrderState>();
    let webhookCount = 0;
    let versionSqlCount = 0;

    const ow = createOneWrite({
      driver: createMemoryDriver(db),
      atomicRules: [
        // Registered in reverse order to prove Tarjan + Kahn sorts step1 -> step2!
        defineAtomicRule<Env>()({
          id: "derive:order-total",
          phase: "derive",
          watch: [OrderRes],
          watchAspects: ["subtotal"],
          emits: [{ resource: OrderRes, aspects: ["total"] }],
          run: ({ mutators }, facts) => {
            for (const oId of facts.affectedKeysOf(OrderRes)) {
              mutators.orders.computeTotalWithTax(oId);
            }
          },
        }),
        defineAtomicRule<Env>()({
          id: "derive:order-subtotal",
          phase: "derive",
          watch: [OrderItemRes],
          emits: [{ resource: OrderRes, aspects: ["subtotal"] }],
          run: ({ mutators }, facts) => {
            const seen = new Set(facts.affectedKeysOf(OrderItemRes).map((k) => k.orderId));
            for (const oId of seen) {
              mutators.orders.markSubtotal(oId);
            }
          },
        }),
        defineAtomicRule<Env>()({
          id: "version:order-once",
          phase: "version",
          watch: [OrderRes],
          run: ({ tx, recordVersion }, facts) => {
            for (const oId of facts.affectedKeysOf(OrderRes)) {
              versionSqlCount += 1;
              const st = tx.get(oId)!;
              st.version += 1;
              recordVersion(OrderRes, oId, st.version);
            }
          },
        }),
      ],
      effectRules: [
        defineEffectRule<Env>()({
          id: "effect:webhook",
          watch: [OrderRes],
          delivery: { mode: "immediate" },
          skipInModes: ["migration"],
          run: () => {
            webhookCount += 1;
          },
        }),
      ],
      actions: {
        addBatchItems: defineAction<Env>()({
          access: "authenticated",
          input: z.object({ orderId: z.string(), count: z.number() }),
          run: (ctx, input) => {
            for (let i = 0; i < input.count; i++) {
              ctx.mutators.items.add({
                orderId: input.orderId,
                itemId: `i_${String(i)}`,
                amount: 20,
              });
            }
          },
        }),
      },
    });

    const actor: AppActor = { id: "u1", role: "member", scopeId: "t1" };
    // Normal mode: 10 items added -> subtotal=200 -> total=210 -> version bumped ONCE -> webhook fires 1
    const receipt = await ow.actions.addBatchItems({ orderId: "ord_1", count: 10 }, { actor });
    expect(db.get("ord_1")).toEqual({ subtotal: 200, total: 210, version: 1 });
    expect(versionSqlCount).toBe(1);
    expect(receipt.entityVersions["order:ord_1"]).toBe(1);
    expect(webhookCount).toBe(1);

    // Migration mode: version bumps to 2, but webhook skipped!
    const migReceipt = await ow.actions.addBatchItems(
      { orderId: "ord_1", count: 2 },
      { actor, mode: "migration" }
    );
    expect(migReceipt.entityVersions["order:ord_1"]).toBe(2);
    expect(webhookCount).toBe(1);
  });

  it("blocks undeclared derive emits (#07) and runtime async Thenables inside sync boundaries (#11)", async () => {
    const db = new Map<string, OrderState>();
    const owIllegalEmit = createOneWrite({
      driver: createMemoryDriver(db),
      atomicRules: [
        defineAtomicRule<Env>()({
          id: "derive:rogue",
          phase: "derive",
          watch: [OrderItemRes],
          emits: [{ resource: OrderRes, aspects: ["subtotal"] }],
          run: ({ mutators }) => {
            mutators.orders.illegalProjectTouch(); // ProjectRes NOT in emits!
          },
        }),
      ],
      actions: {
        add: defineAction<Env>()({
          access: "public",
          input: z.object({}),
          run: (ctx) => ctx.mutators.items.add({ orderId: "o1", itemId: "i1", amount: 5 }),
        }),
      },
    });

    await expect(
      owIllegalEmit.actions.add({}, { actor: { id: "u1", role: "member", scopeId: "t1" } })
    ).rejects.toMatchObject({ code: "UNDECLARED_DERIVE_EMIT" });
    expect(db.size).toBe(0); // Rolled back!

    // Async Thenable inside Action.run throws SYNC_TX_ASYNC_FORBIDDEN
    const owBadAsync = createOneWrite({
      driver: createMemoryDriver(db),
      actions: {
        badRun: defineAction<Env>()({
          access: "public",
          input: z.object({}),
          run: () => Promise.resolve("illegal") as unknown as string,
        }),
      },
    });
    await expect(
      owBadAsync.actions.badRun({}, { actor: { id: null, role: "anonymous", scopeId: "t1" } })
    ).rejects.toMatchObject({ code: "SYNC_TX_ASYNC_FORBIDDEN" });

    // Undeclared aspect on an allowed resource in derive emits throws UNDECLARED_DERIVE_EMIT, plus skipInModes & ops filter
    const owAspectMismatch = createOneWrite({
      driver: createMemoryDriver(db),
      atomicRules: [
        defineAtomicRule<Env>()({
          id: "derive:skipped-in-migration",
          phase: "derive",
          watch: [OrderItemRes],
          ops: ["delete"],
          skipInModes: ["migration"],
          emits: [{ resource: OrderRes }],
          run: () => {},
        }),
        defineAtomicRule<Env>()({
          id: "derive:wrong-aspect",
          phase: "derive",
          watch: [OrderItemRes],
          ops: ["create"],
          emits: [{ resource: OrderRes, aspects: ["subtotal"] }],
          run: ({ mutators }) => {
            mutators.orders.computeTotalWithTax("o1"); // Emits aspect "total", not "subtotal"!
          },
        }),
      ],
      actions: {
        add: defineAction<Env>()({
          access: "public",
          input: z.object({}),
          run: (ctx) => ctx.mutators.items.add({ orderId: "o1", itemId: "i1", amount: 5 }),
        }),
      },
    });
    await expect(
      owAspectMismatch.actions.add({}, { actor: { id: "u1", role: "member", scopeId: "t1" } })
    ).rejects.toMatchObject({ code: "UNDECLARED_DERIVE_EMIT" });
  });

  it("rejects async Thenables across all synchronous hooks (AtomicRule phases, GuardRule, AccessPolicy, mutator) (#11)", async () => {
    const db = new Map<string, OrderState>();
    const anon: AppActor = { id: "u1", role: "member", scopeId: "t1" };

    // 1. Async Thenable returned by AtomicRule (derive / version / audit / outbox)
    for (const phase of ["derive", "version", "audit", "outbox"] as const) {
      const badRule =
        phase === "derive"
          ? defineAtomicRule<Env>()({
              id: `bad:${phase}`,
              phase: "derive",
              watch: [OrderItemRes],
              emits: [{ resource: OrderRes }],
              run: (() => Promise.resolve()) as any,
            })
          : phase === "version"
            ? defineAtomicRule<Env>()({
                id: `bad:${phase}`,
                phase: "version",
                watch: [OrderItemRes],
                run: (() => Promise.resolve()) as any,
              })
            : defineAtomicRule<Env>()({
                id: `bad:${phase}`,
                phase,
                watch: [OrderItemRes],
                run: (() => Promise.resolve()) as any,
              });

      const ow = createOneWrite({
        driver: createMemoryDriver(db),
        atomicRules: [badRule],
        actions: {
          go: defineAction<Env>()({
            access: "public",
            input: z.object({}),
            run: (ctx) => ctx.mutators.items.add({ orderId: "o1", itemId: "i1", amount: 1 }),
          }),
        },
      });
      await expect(ow.actions.go({}, { actor: anon })).rejects.toMatchObject({
        code: "SYNC_TX_ASYNC_FORBIDDEN",
      });
    }

    // 2. Async Thenable returned by GuardRule & AccessPolicy function & trackMutator
    const owAsyncGuard = createOneWrite({
      driver: createMemoryDriver(db),
      guards: [{ id: "g_async", check: (() => Promise.resolve()) as any }],
      actions: {
        go: defineAction<Env>()({ access: "public", input: z.object({}), run: () => 1 }),
      },
    });
    await expect(owAsyncGuard.actions.go({}, { actor: anon })).rejects.toMatchObject({
      code: "SYNC_TX_ASYNC_FORBIDDEN",
    });

    const owAsyncAccess = createOneWrite({
      driver: createMemoryDriver(db),
      actions: {
        go: defineAction<Env>()({
          access: (() => Promise.resolve(true)) as any,
          input: z.object({}),
          run: () => 1,
        }),
      },
    });
    await expect(owAsyncAccess.actions.go({}, { actor: anon })).rejects.toMatchObject({
      code: "SYNC_TX_ASYNC_FORBIDDEN",
    });

    const owAsyncMutator = createOneWrite({
      driver: {
        runTransaction: (fn) => fn(db, (sp) => sp(db)),
        createMutators: (_tx, j) => ({
          badRun: trackMutator(j, {
            run: (() => Promise.resolve(1)) as any,
            record: () => null,
          }),
          badRecord: trackMutator(j, {
            run: () => 1,
            record: (() => Promise.resolve(null)) as any,
          }),
        }),
      },
      actions: {
        r1: defineAction<any>()({
          access: "public",
          input: z.object({}),
          run: (ctx) => ctx.mutators.badRun(),
        }),
        r2: defineAction<any>()({
          access: "public",
          input: z.object({}),
          run: (ctx) => ctx.mutators.badRecord(),
        }),
      },
    });
    await expect(owAsyncMutator.actions.r1({}, { actor: anon })).rejects.toMatchObject({
      code: "SYNC_TX_ASYNC_FORBIDDEN",
    });
    await expect(owAsyncMutator.actions.r2({}, { actor: anon })).rejects.toMatchObject({
      code: "SYNC_TX_ASYNC_FORBIDDEN",
    });
  });

  it("throws CASCADE_DEPTH_EXCEEDED and rolls back when derive chain exceeds maxCascadeDepth while allowing chains at exact limit (P1-1)", async () => {
    const stages = Array.from({ length: 7 }, (_, i) =>
      defineResource(`stage_${String(i)}`, { serializeKey: String })
    );
    const written: string[] = [];

    const driver: SyncUnitOfWorkDriver<
      { touch: (idx: number) => void },
      string[],
      AppActor
    > = {
      runTransaction: (fn) => {
        const snap = [...written];
        try {
          return fn(written, (sp) => sp(written));
        } catch (err) {
          written.length = 0;
          written.push(...snap);
          throw err;
        }
      },
      createMutators: (tx, journal) => ({
        touch: trackMutator(journal, {
          run: (idx: number) => {
            tx.push(`s${String(idx)}`);
          },
          record: ([idx]) => ({
            kind: "touch",
            resource: stages[idx]!,
            key: "k1",
            op: "update",
          }),
        }),
      }),
    };

    type ChainEnv = OneWriteEnv<{ touch: (idx: number) => void }, string[], AppActor>;

    const buildChainOw = (chainLength: number, maxCascadeDepth: number) =>
      createOneWrite({
        driver,
        limits: { maxCascadeDepth },
        atomicRules: Array.from({ length: chainLength }, (_, i) =>
          defineAtomicRule<ChainEnv>()({
            id: `chain:${String(i)}`,
            phase: "derive",
            watch: [stages[i]!],
            emits: [{ resource: stages[i + 1]! }],
            run: ({ mutators }) => mutators.touch(i + 1),
          })
        ),
        actions: {
          start: defineAction<ChainEnv>()({
            access: "public",
            input: z.object({}),
            run: (ctx) => ctx.mutators.touch(0),
          }),
        },
      });

    const actor: AppActor = { id: "u1", role: "member", scopeId: "t1" };

    // 4-step derive chain succeeds cleanly under maxCascadeDepth = 4
    const owExact4 = buildChainOw(4, 4);
    await owExact4.actions.start({}, { actor });
    expect(written).toEqual(["s0", "s1", "s2", "s3", "s4"]);

    // 6-step derive chain throws CASCADE_DEPTH_EXCEEDED and rolls back completely under maxCascadeDepth = 4!
    written.length = 0;
    const owOver6 = buildChainOw(6, 4);
    await expect(owOver6.actions.start({}, { actor })).rejects.toMatchObject({
      code: "CASCADE_DEPTH_EXCEEDED",
    });
    expect(written).toEqual([]);
  });

  it("skips seq increment on in-place move No-op and skips both AtomicRule & EffectRule in migration mode (#18)", async () => {
    const db = new Map<string, string>([["d1", "fA"]]);
    let atomicAuditCount = 0;
    let effectPushCount = 0;
    const DocMoveRes = defineResource("doc_move", { serializeKey: String });

    const driver: SyncUnitOfWorkDriver<
      { moveDoc: (p: { id: string; toFolder: string }) => boolean },
      Map<string, string>,
      AppActor
    > = {
      runTransaction: (fn) => fn(db, (sp) => sp(db)),
      createMutators: (tx, journal) => ({
        moveDoc: trackMutator(journal, {
          run: (p) => {
            const cur = tx.get(p.id);
            if (cur === p.toFolder) {
              return false;
            }
            tx.set(p.id, p.toFolder);
            return true;
          },
          record: ([p], changed) =>
            changed ? { kind: "touch", resource: DocMoveRes, key: p.id, op: "update" } : null,
        }),
      }),
    };
    type MoveEnv = OneWriteEnv<
      { moveDoc: (p: { id: string; toFolder: string }) => boolean },
      Map<string, string>,
      AppActor
    >;

    const ow = createOneWrite({
      driver,
      atomicRules: [
        defineAtomicRule<MoveEnv>()({
          id: "audit:skip-mig",
          phase: "audit",
          watch: [DocMoveRes],
          skipInModes: ["migration"],
          run: () => {
            atomicAuditCount += 1;
          },
        }),
      ],
      effectRules: [
        defineEffectRule<MoveEnv>()({
          id: "effect:skip-mig",
          watch: [DocMoveRes],
          delivery: { mode: "immediate" },
          skipInModes: ["migration"],
          run: () => {
            effectPushCount += 1;
          },
        }),
      ],
      actions: {
        move: defineAction<MoveEnv>()({
          access: "public",
          input: z.object({ id: z.string(), toFolder: z.string() }),
          run: (ctx, input) => ctx.mutators.moveDoc(input),
        }),
      },
    });

    const actor: AppActor = { id: "u1", role: "member", scopeId: "t1" };

    // 1. In-place move (fA -> fA) returns null fact => seq stays 0, 0 rules fired
    await ow.actions.move({ id: "d1", toFolder: "fA" }, { actor });
    expect(ow.seq).toBe(0);
    expect(atomicAuditCount).toBe(0);
    expect(effectPushCount).toBe(0);

    // 2. Real move in migration mode => seq advances to 1, but both skipped rules fire 0 times
    await ow.actions.move({ id: "d1", toFolder: "fB" }, { actor, mode: "migration" });
    expect(ow.seq).toBe(1);
    expect(atomicAuditCount).toBe(0);
    expect(effectPushCount).toBe(0);

    // 3. Direct restricted derive journal & terminal rule aspect/op filter branches
    const auditAspectHits: string[] = [];
    const owFilters = createOneWrite({
      driver: {
        runTransaction: (fn) => fn(db, (sp) => sp(db)),
        createMutators: (_tx, j) => ({
          emitArrayAndNull: trackMutator(j, {
            run: (mode: "valid_arr" | "missing_aspect") => mode,
            record: ([m]) =>
              m === "valid_arr"
                ? [
                    {
                      kind: "touch",
                      resource: OrderRes,
                      key: "o1",
                      op: "update",
                      aspects: ["subtotal"],
                    },
                  ]
                : {
                    kind: "touch",
                    resource: OrderRes,
                    key: "o1",
                    op: "update",
                    // Missing aspects when rule only allows ["subtotal"] => throws OrderRes:*
                  },
          }),
          emitNull: trackMutator(j, { run: () => null, record: () => null }),
          touchRoot: trackMutator(j, {
            run: (aspect: string) => aspect,
            record: ([aspect]) => ({
              kind: "touch",
              resource: DocMoveRes,
              key: "d1",
              op: "update",
              aspects: [aspect],
            }),
          }),
        }),
      },
      atomicRules: [
        defineAtomicRule<any>()({
          id: "derive:arr-and-missing-aspect",
          phase: "derive",
          watch: [DocMoveRes],
          watchAspects: ["trigger_derive", "missing_aspect_case"],
          emits: [
            { resource: OrderRes, aspects: ["subtotal"] },
            { resource: OrderRes, aspects: ["tax"] },
          ],
          run: ({ mutators }, facts) => {
            mutators.emitNull();
            const hasMissing = facts
              .entriesOf(DocMoveRes)
              .some((e) => e.aspects.has("missing_aspect_case"));
            mutators.emitArrayAndNull(hasMissing ? "missing_aspect" : "valid_arr");
          },
        }),
        defineAtomicRule<any>()({
          id: "audit:only-special-aspect",
          phase: "audit",
          watch: [DocMoveRes],
          ops: ["update"],
          watchAspects: ["special"],
          run: () => {
            auditAspectHits.push("hit");
          },
        }),
        defineAtomicRule<any>()({
          id: "audit:only-delete-op",
          phase: "audit",
          watch: [DocMoveRes],
          ops: ["delete"],
          run: () => {
            auditAspectHits.push("delete_hit");
          },
        }),
      ],
      actions: {
        touch: defineAction<any>()({
          access: "public",
          input: z.object({ aspect: z.string() }),
          run: (ctx, input) => ctx.mutators.touchRoot(input.aspect),
        }),
      },
    });

    await owFilters.actions.touch({ aspect: "trigger_derive" }, { actor });
    expect(auditAspectHits).toEqual([]);
    await owFilters.actions.touch({ aspect: "special" }, { actor });
    expect(auditAspectHits).toEqual(["hit"]);
    await expect(
      owFilters.actions.touch({ aspect: "missing_aspect_case" }, { actor })
    ).rejects.toMatchObject({ code: "UNDECLARED_DERIVE_EMIT" });
  });
});
