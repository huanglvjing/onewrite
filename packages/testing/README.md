<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/logo-light.svg" alt="OneWrite logo" width="240" />
</p>

# `@onewrite/testing`

Deterministic FakeClock, SQLite TEMP TRIGGER physical ledger auditor, Action catalog verifier, and ESLint architectural boundary rule for OneWrite.

[![npm version](https://img.shields.io/npm/v/@onewrite/testing?color=0284c7)](https://www.npmjs.com/package/@onewrite/testing)
[![dev only](https://img.shields.io/badge/environment-dev%20%26%20test%20only-d97706)](https://github.com/huanglvjing/onewrite/tree/main/packages/testing)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/huanglvjing/onewrite/blob/main/LICENSE)

Part of **[OneWrite](https://github.com/huanglvjing/onewrite)** (write-side testing and static guardrails).

> **Development & Test Environments Only:** Install `@onewrite/testing` in `devDependencies`. Do not attach `attachSqliteAuditor` in production traffic—it installs temporary audit triggers onto every business table to compare physical row mutations against `ExactFactView` before `COMMIT`.

---

## Architecture Context

<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/architecture-light.svg" alt="OneWrite architecture showing @onewrite/testing verifying SQLite writes via TEMP TRIGGER hooks inside observer.onBeforeCommit" width="760" />
</p>

`@onewrite/testing` closes the gap between human/AI-authored `trackMutator.record` callbacks and actual SQLite storage mutations by capturing `OLD.*` and `NEW.*` row states via SQLite `TEMP TRIGGER` listeners and reconciling them synchronously inside `OneWriteObserver.onBeforeCommit`.

---

## Installation

```bash
# pnpm
pnpm add -D @onewrite/testing

# npm
npm install -D @onewrite/testing

# yarn
yarn add -D @onewrite/testing

# bun
bun add -d @onewrite/testing
```

---

## Minimal Example

```ts
import { DatabaseSync } from "node:sqlite";
import {
  createOneWrite,
  defineAction,
  defineResource,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
} from "@onewrite/core";
import { createSqliteDriver, type SyncSqlDatabase } from "@onewrite/sqlite";
import {
  attachSqliteAuditor,
  createFakeClock,
  verifyActionCatalog,
} from "@onewrite/testing";
import { z } from "zod";

const ItemRes = defineResource("item", {
  serializeKey: (k: string) => k,
});

function createItemMutators(tx: SyncSqlDatabase, journal: FactJournal, _actor: BaseActor) {
  return {
    insertItem: trackMutator(journal, {
      run: (p: { id: string; name: string }) => {
        tx.prepare("INSERT INTO items (id, name) VALUES (?, ?)").run(p.id, p.name);
        return p.id;
      },
      record: ([p]) => ({ kind: "touch", resource: ItemRes, key: p.id, op: "create" }),
    }),
  };
}

type ItemEnv = OneWriteEnv<ReturnType<typeof createItemMutators>, SyncSqlDatabase, BaseActor>;

export async function runTestingPackageDemo() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL)");

  const clock = createFakeClock(1_700_000_000_000);
  const auditor = attachSqliteAuditor(db, {
    tables: {
      items: {
        resource: ItemRes,
        toRowPk: (key: string) => key,
      },
    },
  });

  const actions = {
    "item.create": defineAction<ItemEnv>()({
      access: "authenticated",
      input: z.object({ id: z.string(), name: z.string() }),
      run: (ctx, input) => ctx.mutators.insertItem(input),
    }),
  };

  const ow = createOneWrite({
    driver: createSqliteDriver(db, createItemMutators),
    observer: auditor.observer,
    env: clock,
    actions,
  });

  const catalogReport = await verifyActionCatalog({
    actions,
    instance: ow,
    probes: [
      {
        actionName: "item.create",
        validSampleInput: { id: "probe_1", name: "Probe item" },
      },
    ],
  });

  const receipt = await ow.actions["item.create"](
    { id: "item_1", name: "Verified write" },
    { actor: { id: "u_1", role: "member" } }
  );

  auditor.detach();
  return { catalogReport, receipt };
}
```

---

## API Overview

| Export | Kind | Description |
| :--- | :--- | :--- |
| `attachSqliteAuditor(db, options)` | Function | Install `TEMP TRIGGER` listeners onto business tables (auto-skipping `sqlite_%`, `_onewrite_%`, and virtual table shadow tables) and return `{ observer, auditedTables, refreshTriggers, reset, detach }`. |
| `SqliteAuditorError` | Class | Subclass of `OneWriteError` carrying structured `auditorCode` (`SqliteAuditorErrorCode`) and `tableName`. |
| `createFakeClock(initialMs?)` | Function | Create a deterministic `FakeClock` implementing `RuntimeEnvironment` (`advanceBy`, `advanceByAsync`, `runAllTimers`, `pendingTimerCount`). |
| `verifyActionCatalog(options)` | Function | Assert every action declares a non-empty fail-closed `access` policy, and optionally run anonymous `FORBIDDEN`, rollback zero-leak, and idempotent replay probes. |
| `createOneWriteBoundaryRule(options?)` | Function | Create a dependency-free ESLint rule forbidding raw SQLite imports or `.exec()` / `.prepare()` calls outside mutator/migration files. |

---

## Structured `SqliteAuditorErrorCode` Values

| `auditorCode` | Trigger Condition |
| :--- | :--- |
| `UNMAPPED_TABLE_WRITE` | A transaction modified a table neither mapped in `options.tables` nor listed in `options.ignoreTables`. |
| `AUDITOR_UNTRACKED_WRITE` | SQLite physically modified a row that was not recorded in `FactJournal`. |
| `AUDITOR_PHANTOM_FACT` | `FactJournal` recorded a key that had no physical row change in SQLite. |
| `AUDITOR_OP_MISMATCH` | Folded `ExactFactView` operation (`create` / `update` / `delete`) differs from physical row changes. |
| `AUDITOR_PARENT_FK_MISMATCH` | Physical `OLD.<parentFkColumn>` or `NEW.<parentFkColumn>` disagrees with `initialKey` / `key`. |
| `AUDITOR_DDL_AFTER_ATTACH` | A table was created after `attachSqliteAuditor` without calling `auditor.refreshTriggers()`. |

## Default Options for `createOneWriteBoundaryRule`

| Option | Default |
| :--- | :--- |
| `allowedFilePatterns` | `["mutators.ts", "/mutators/", "/migrations/", "/db/", ".test.ts", ".test.tsx", ".spec.ts"]` |
| `restrictedImports` | `["node:sqlite", "better-sqlite3", "bun:sqlite"]` |
| `restrictedObjects` | `["db", "rawDb", "sqlite"]` (matches both top-level identifiers and member chains such as `this.db` or `ctx.sqlite`) |
| `restrictedWriteMethods` | `["exec", "prepare"]` |

## Links

- [Main Repository](https://github.com/huanglvjing/onewrite#readme)
- [Recipes: ESLint Write Boundary & Auditor](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/recipes.md)
- [Error Codes Reference](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/errors.md)
