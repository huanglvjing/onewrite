import { describe, expectTypeOf, it } from "vitest";
import { z } from "zod";
import {
  createOneWrite,
  defineAction,
  defineAtomicRule,
  defineEffectRule,
  defineResource,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type MutationReceipt,
  type OneWriteEnv,
  type SyncUnitOfWorkDriver,
} from "../src/index.ts";

interface MockSqliteTx {
  prepare(sql: string): {
    run(...args: unknown[]): { changes: number };
    get(...args: unknown[]): unknown;
  };
}

interface StrictTenantActor extends BaseActor {
  readonly id: string;
  readonly role: "member" | "admin";
  readonly scopeId: string;
}

const DocRes = defineResource("doc", {
  serializeKey: (k: { tenantId: string; docId: string }) => `${k.tenantId}:${k.docId}`,
});

function _createMutators(tx: MockSqliteTx, journal: FactJournal, actor: StrictTenantActor) {
  return {
    docs: {
      rename: trackMutator(journal, {
        run: (p: { docId: string; title: string }) => {
          tx.prepare("UPDATE docs SET title = ? WHERE tenant_id = ? AND id = ?").run(
            p.title,
            actor.scopeId,
            p.docId
          );
          return { updatedId: p.docId };
        },
        record: ([p]) => ({
          kind: "touch",
          resource: DocRes,
          key: { tenantId: actor.scopeId, docId: p.docId },
          op: "update",
        }),
      }),
    },
  };
}

type AppEnv = OneWriteEnv<ReturnType<typeof _createMutators>, MockSqliteTx, StrictTenantActor>;

declare const driver: SyncUnitOfWorkDriver<
  ReturnType<typeof _createMutators>,
  MockSqliteTx,
  StrictTenantActor
>;

type IsAny<T> = 0 extends 1 & T ? true : false;

describe("Compile-time type locks (N-1 zero-any guarantee)", () => {
  it("preserves exact generic types without degrading to any or unknown", () => {
    const renameAction = defineAction<AppEnv>()({
      access: { roles: ["member", "admin"] },
      input: z.object({ docId: z.string(), title: z.string() }),
      run: (ctx, input) => {
        // @ts-expect-error ActionContext must NOT expose raw tx
        void ctx.tx;
        // @ts-expect-error Invalid mutator method must fail compilation
        ctx.mutators.docs.nonExistent();
        expectTypeOf(ctx.actor.scopeId).toEqualTypeOf<string>();
        return ctx.mutators.docs.rename(input);
      },
    });

    const slowImportAction = defineAction<AppEnv>()({
      access: "authenticated",
      input: z.object({ url: z.string() }),
      prepare: async (_prepCtx, input) => ({ payload: input.url }),
      run: (_ctx, _input, prepared) => prepared.payload.length,
    });

    const compositeAction = defineAction<AppEnv>()({
      access: "authenticated",
      input: z.object({ docId: z.string() }),
      run: (ctx, input) => {
        const subOut = ctx.invoke(renameAction, { docId: input.docId, title: "Child" });
        expectTypeOf(subOut).toEqualTypeOf<{ updatedId: string }>();

        // @ts-expect-error Statically forbid nested ctx.invoke on an action with async prepare
        ctx.invoke(slowImportAction, { url: "https://example.com" });
        return subOut.updatedId;
      },
    });

    const standaloneRule = defineAtomicRule<AppEnv>()({
      id: "audit:standalone",
      phase: "audit",
      watch: [DocRes],
      run: (tx, _facts, meta) => {
        const txNotAny: IsAny<typeof tx> = false;
        const actorNotAny: IsAny<typeof meta.actor> = false;
        void txNotAny;
        void actorNotAny;
        expectTypeOf(tx).toEqualTypeOf<MockSqliteTx>();
        expectTypeOf(meta.actor.scopeId).toEqualTypeOf<string>();
        // @ts-expect-error tx is MockSqliteTx, not any
        tx.unknownSqlMethod();
      },
    });

    const ow = createOneWrite({
      driver,
      atomicRules: [
        standaloneRule,
        {
          id: "outbox:inline",
          phase: "outbox",
          watch: [DocRes],
          run: (tx, _facts, meta) => {
            const inlineTxNotAny: IsAny<typeof tx> = false;
            void inlineTxNotAny;
            expectTypeOf(tx).toEqualTypeOf<MockSqliteTx>();
            expectTypeOf(meta.actor).toEqualTypeOf<StrictTenantActor>();
          },
        },
      ],
      effectRules: [
        defineEffectRule<AppEnv>()({
          id: "effect:notify",
          watch: [DocRes],
          delivery: { mode: "immediate" },
          run: (_batch, meta) => {
            if (meta) {
              expectTypeOf(meta.actor.scopeId).toEqualTypeOf<string>();
            }
          },
        }),
      ],
      actions: {
        "doc.rename": renameAction,
        "doc.composite": compositeAction,
      },
    });

    type RenameCall = (typeof ow.actions)["doc.rename"];
    const callNotAny: IsAny<RenameCall> = false;
    void callNotAny;

    expectTypeOf(
      ow.actions["doc.rename"](
        { docId: "d1", title: "Hello" },
        { actor: { id: "u1", role: "member", scopeId: "t1" } }
      )
    ).toEqualTypeOf<Promise<MutationReceipt<{ updatedId: string }>>>();

    // @ts-expect-error Wrong input property type must fail compilation
    void ow.actions["doc.rename"]({ docId: 999, title: "x" }, { actor: { id: "u1", role: "member", scopeId: "t1" } });

    // @ts-expect-error readEnvelope rejects async functions at compile time
    ow.readEnvelope(async () => "bad");

    const envRes = ow.readEnvelope(() => ({ count: 5 }));
    expectTypeOf(envRes.data).toEqualTypeOf<{ count: number }>();
  });
});
