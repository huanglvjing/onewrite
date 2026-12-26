<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/logo-light.svg" alt="OneWrite logo" width="240" />
</p>

# `@onewrite/sqlite`

Zero-dependency synchronous SQLite Unit-of-Work driver and persistent idempotency store compatible with node:sqlite, better-sqlite3, and bun:sqlite.

[![npm version](https://img.shields.io/npm/v/@onewrite/sqlite?color=0284c7)](https://www.npmjs.com/package/@onewrite/sqlite)
[![zero native deps](https://img.shields.io/badge/native%20addons-none%20(duck--typed)-0284c7)](https://github.com/huanglvjing/onewrite/tree/main/packages/sqlite)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/huanglvjing/onewrite/blob/main/LICENSE)

Part of **[OneWrite](https://github.com/huanglvjing/onewrite)** (write-side SQLite storage adapter). Connects [`@onewrite/core`](https://www.npmjs.com/package/@onewrite/core) to local synchronous SQLite engines without bundling any C++ native binary dependency.

---

## Architecture Context

<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/architecture-light.svg" alt="OneWrite architecture showing @onewrite/sqlite connecting @onewrite/core to node:sqlite, better-sqlite3, or bun:sqlite" width="760" />
</p>

`@onewrite/sqlite` implements `SyncUnitOfWorkDriver` (`BEGIN IMMEDIATE` root transactions and `SAVEPOINT` nested checkpoints) and `SyncIdempotencyStore` over a minimal structural `SyncSqlDatabase` interface (`exec` + `prepare().run/get/all`), normalizing subtle behavioral differences across `node:sqlite`, `better-sqlite3`, and `bun:sqlite`.

---

## Installation

```bash
# pnpm
pnpm add @onewrite/core @onewrite/sqlite

# npm
npm install @onewrite/core @onewrite/sqlite

# yarn
yarn add @onewrite/core @onewrite/sqlite

# bun
bun add @onewrite/core @onewrite/sqlite
```

Bring whichever synchronous SQLite engine your runtime uses:
- **Node.js `>= 22.13.0`**: built-in `import { DatabaseSync } from "node:sqlite"` (no extra install needed)
- **Electron / Node.js production**: `better-sqlite3`
- **Bun**: built-in `import { Database } from "bun:sqlite"`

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
import {
  createSqliteDriver,
  createSqliteIdempotencyStore,
  type SyncSqlDatabase,
} from "@onewrite/sqlite";
import { z } from "zod";

const NoteRes = defineResource("note", {
  serializeKey: (k: { scopeId: string; id: string }) => `${k.scopeId}:${k.id}`,
});

function createNoteMutators(tx: SyncSqlDatabase, journal: FactJournal, actor: BaseActor) {
  const scopeId = actor.scopeId ?? "default";
  return {
    upsertNote: trackMutator(journal, {
      run: (p: { id: string; body: string }) => {
        tx.prepare(
          "INSERT INTO notes (scope_id, id, body) VALUES (?, ?, ?) ON CONFLICT(scope_id, id) DO UPDATE SET body = excluded.body"
        ).run(scopeId, p.id, p.body);
        return { id: p.id };
      },
      record: ([p]) => ({
        kind: "touch",
        resource: NoteRes,
        key: { scopeId, id: p.id },
        op: "create",
      }),
    }),
  };
}

type NoteEnv = OneWriteEnv<ReturnType<typeof createNoteMutators>, SyncSqlDatabase, BaseActor>;

export async function runSqlitePackageDemo() {
  // Swap DatabaseSync with better-sqlite3's Database or bun:sqlite's Database without changing driver code
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE notes (scope_id TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (scope_id, id))");

  const ow = createOneWrite({
    driver: createSqliteDriver(db, createNoteMutators, {
      busyTimeoutMs: 5_000,
      enforceWalMode: true,
    }),
    idempotencyStore: createSqliteIdempotencyStore(db, {
      tableName: "_onewrite_idempotency",
      expiredCleanupBatchSize: 32,
    }),
    actions: {
      "note.save": defineAction<NoteEnv>()({
        access: "authenticated",
        input: z.object({ id: z.string(), body: z.string() }),
        run: (ctx, input) => ctx.mutators.upsertNote(input),
      }),
    },
  });

  return ow.actions["note.save"](
    { id: "n_1", body: "Hello SQLite" },
    { actor: { id: "u_1", role: "editor", scopeId: "ws_1" }, operationKey: "op_n_1" }
  );
}
```

---

## API Overview

| Export | Kind | Description |
| :--- | :--- | :--- |
| `createSqliteDriver(db, createMutators, config?)` | Function | Wrap a `SyncSqlDatabase` in a `SyncUnitOfWorkDriver` using `BEGIN IMMEDIATE` and nested `SAVEPOINT` frames. |
| `createSqliteIdempotencyStore(db, config?)` | Function | Create a SQLite-backed `SyncIdempotencyStore` with `INSERT OR IGNORE` concurrency safety and bounded expired-row pruning. |
| `SyncSqlDatabase` | Type | Minimal duck-typed SQLite interface (`exec(sql)` and `prepare(sql)`). |
| `SyncSqlStatement` | Type | Prepared statement interface (`run(...params)`, `get(...params)`, `all(...params)`). |
| `SyncSqlRunResult` | Type | Statement execution result (`{ changes: number \| bigint; lastInsertRowid?: number \| bigint }`). |
| `SqliteDriverConfig` | Type | Configuration options for `createSqliteDriver`. |
| `SqliteIdempotencyConfig` | Type | Configuration options for `createSqliteIdempotencyStore`. |
| `ResolvedSqliteDriverConfig` | Type | Normalized driver configuration type. |
| `ResolvedSqliteIdempotencyConfig` | Type | Normalized idempotency store configuration type. |

---

## Configuration & Defaults

### `SqliteDriverConfig`

| Option | Default | Description |
| :--- | :--- | :--- |
| `savepointPrefix` | `"ow_sp_"` | SQL identifier prefix for nested `SAVEPOINT` names (`/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/`). |
| `busyTimeoutMs` | `5_000` | Applied via `PRAGMA busy_timeout` on driver initialization (integer `>= 0`). |
| `enforceWalMode` | `true` | Runs `PRAGMA journal_mode = WAL` and verifies `"wal"` (file DB) or `"memory"` (`:memory:` DB); throws `INVALID_CONFIG` otherwise. |

### `SqliteIdempotencyConfig`

| Option | Default | Description |
| :--- | :--- | :--- |
| `tableName` | `"_onewrite_idempotency"` | SQLite table name created automatically if absent (`/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/`). |
| `expiredCleanupBatchSize` | `32` | Maximum expired rows pruned per cleanup pass via `WHERE rowid IN (SELECT rowid ... LIMIT ?)` (`0` disables automatic batch pruning). |
| `expiredCleanupInterval` | `1` | Run batch expired-row pruning every `N` writes (integer `>= 1`; set e.g. `32` on hot write loops to amortize range deletes while precompiled SQLite statements remain cached per connection). |

---

## Cross-Engine Differences Handled Automatically

1. **Missing-row return value**: `bun:sqlite` `.get()` returns `null` when no row matches, while `node:sqlite` and `better-sqlite3` return `undefined`; `@onewrite/sqlite` normalizes both cleanly.
2. **`DELETE ... LIMIT ?` portability**: Uses `WHERE rowid IN (SELECT rowid ... LIMIT ?)` so TTL pruning runs identically on builds of SQLite compiled without `SQLITE_ENABLE_UPDATE_DELETE_LIMIT` (including `node:sqlite`).
3. **`BigInt` row counters**: Coerces `number | bigint` `.changes` and integer columns safely.

> **Limitation:** Async remote SQLite clients (`@libsql/client` over HTTP, Cloudflare D1) and Cloudflare Durable Objects `SqlStorage` (which disallows raw `BEGIN IMMEDIATE` / `SAVEPOINT` SQL) are not compatible with `@onewrite/sqlite` in `v0.1.0`.

## Links

- [Main Repository](https://github.com/huanglvjing/onewrite#readme)
- [Backend Getting Started Guide](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/getting-started-backend.md)
- [Error Codes Reference](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/errors.md)
