<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/logo-light.svg" alt="OneWrite logo" width="240" />
</p>

# `@onewrite/reconciler`

Zero-dependency entity-coordinated field draft reconciler and monotonic read watermark tracker.

[![npm version](https://img.shields.io/npm/v/@onewrite/reconciler?color=059669)](https://www.npmjs.com/package/@onewrite/reconciler)
[![bundle size](https://img.shields.io/badge/min%2Bgzip-5.03%20kB-059669)](https://github.com/huanglvjing/onewrite/blob/main/package.json)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/huanglvjing/onewrite/blob/main/LICENSE)

Part of **[OneWrite](https://github.com/huanglvjing/onewrite)** (read-side framework-agnostic draft reconciler). Works with **any backend** (REST, GraphQL, tRPC, Electron/Tauri IPC, or `@onewrite/core`) and pairs with [`@onewrite/react`](https://www.npmjs.com/package/@onewrite/react) for React 18/19 applications.

---

## Field State Machine & Row Coordination

<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/field-state-light.svg" alt="OneWrite FieldStateMachine transitions across clean, composing, dirty, saving, retrying, conflict, and error states" width="760" />
</p>

`ReconcilerStore` keeps clean fields at zero allocated state-machine instances. On edit, focus, or CJK IME `compositionStart()`, a `FieldStateMachine` is lazily created and coordinated per `entityKey` through `EntityCoordinator`, so editing multiple columns on the same row chains `expectedVersion` sequentially instead of racing against itself.

---

## Installation

```bash
# pnpm
pnpm add @onewrite/reconciler

# npm
npm install @onewrite/reconciler

# yarn
yarn add @onewrite/reconciler

# bun
bun add @onewrite/reconciler
```

Zero runtime dependencies. Pure Web Standard TypeScript (no `node:*` or React dependency).

---

## Minimal Example

```ts
import {
  buildFieldCompositeKey,
  createReconcilerStore,
  type FieldRegistrationOptions,
} from "@onewrite/reconciler";

export async function runStandaloneReconcilerDemo() {
  const store = createReconcilerStore({
    config: { defaultDebounceMs: 300 },
  });

  let serverVersion = 5;
  const savedLog: Array<{ field: string; value: string; expectedVersion: number }> = [];

  const titleField: FieldRegistrationOptions<string> = {
    entityKey: "row:101",
    fieldName: "title",
    serverValue: "Draft spec",
    serverVersion,
    onSave: async ({ value, expectedVersion }) => {
      savedLog.push({ field: "title", value, expectedVersion });
      serverVersion += 1;
      return { newVersion: serverVersion };
    },
  };

  const noteField: FieldRegistrationOptions<string> = {
    entityKey: "row:101",
    fieldName: "note",
    serverValue: "Pending review",
    serverVersion,
    onSave: async ({ value, expectedVersion }) => {
      savedLog.push({ field: "note", value, expectedVersion });
      serverVersion += 1;
      return { newVersion: serverVersion };
    },
  };

  // Edit two columns on the same row back-to-back while row is at version 5
  store.editField(titleField, "Final v0.1 spec");
  store.editField(noteField, "Reviewed and approved");

  // Flush both columns: EntityCoordinator serializes v5 -> v6 -> v7 without self-conflict
  await Promise.all([store.flushField(titleField), store.flushField(noteField)]);

  const noteKey = buildFieldCompositeKey("row:101", "note");
  return {
    savedLog,
    summary: store.getSummary("row:"),
    noteSnapshot: store.getFieldSnapshot<string>(noteKey),
  };
}
```

---

## Monotonic Read Watermarks (`WatermarkTracker`)

Use `createWatermarkTracker` to guard asynchronous list/detail fetches against stale out-of-order responses and detect server restarts (`epoch` changes) or missed stream packets (`onGapDetected`):

```ts
import { createWatermarkTracker } from "@onewrite/reconciler";

const watermark = createWatermarkTracker({
  onGapDetected: (epoch, lastSeq) => {
    // Request missed packets via ow.getChangesSince(epoch, lastSeq, { scopeId })
    void epoch;
    void lastSeq;
  },
});

const outcome = watermark.reconcileRead("tasks:list", ["task"], {
  epoch: "ep_1",
  seq: 12,
  data: [{ id: "t_1", title: "Fresh snapshot" }],
});
// outcome.accepted === true; older responses (seq < 12) automatically return cached seq=12 data
void outcome;
```

---

## API Overview

| Export | Kind | Description |
| :--- | :--- | :--- |
| `createReconcilerStore(options?)` | Function | Create a `ReconcilerStore` instance with optional `config`, `env`, `observer` (`ReconcilerObserver`), and row-level batch patch handler `onSaveEntityPatch`. |
| `ReconcilerStore` | Class | Flyweight store (`subscribeField`, `getFieldSnapshot`, `syncServerSnapshot`, `editField`, `compositionStartField`, `compositionEndField`, `focusField`, `blurField`, `detachFieldView`, `flushField`, `acceptRemoteField`, `forceOverwriteField`, `resolveConflictField`, `subscribeSummary`, `getSummary`, `listPendingEntries`, `inspectActiveFields`, `clearScope`, `activeMachineCount`). |
| `buildFieldCompositeKey(entityKey, fieldName?)` | Function | Build the composite field key (`${entityKey}\u0000${fieldName}`, defaulting `fieldName` to `"value"`). |
| `FieldStateMachine` | Class | Underlying single-field E1–E12 state machine class. |
| `createWatermarkTracker(options?)` | Function | Create a `WatermarkTracker` instance for monotonic `{ epoch, seq }` read watermarks. |
| `WatermarkTracker` | Class | Monotonic read guard (`applyStreamPacket`, `reconcileRead`, `triggerFullResync`, `subscribeInvalidations`, `getCursor`, `waitForSeq`). |
| `resolveReconcilerConfig(config?)` | Function | Validate and apply defaults to `ReconcilerConfig`. |
| `defaultIsRetryableError(error)` | Function | Default retry predicate excluding non-retryable codes and HTTP `400..499` (except `408` and `429`). |
| `defaultReconcilerEnv` | Constant | Default `ReconcilerEnvironment` using `globalThis` timers, `Date.now`, and `crypto.randomUUID`. |

Exported default constants: `DEFAULT_DEBOUNCE_MS` (`800`), `DEFAULT_MAX_CONFLICT_REBASES` (`3`), `DEFAULT_MAX_RETRIES` (`3`), `DEFAULT_RETRY_BASE_MS` (`500`), `DEFAULT_RETRY_MAX_MS` (`8_000`), `DEFAULT_WAIT_FOR_SEQ_TIMEOUT_MS` (`5_000`), `DEFAULT_CONFLICT_STRATEGY` (`"keep-local-and-flag"`), `DEFAULT_FIELD_NAME` (`"value"`).

---

## Configuration & Defaults (`ReconcilerConfig`)

| Option | Default | Description |
| :--- | :--- | :--- |
| `defaultDebounceMs` | `800` | Debounce delay in milliseconds before firing `onSave` after typing stops. |
| `defaultMaxWaitMs` | `undefined` | Optional maximum wait time in milliseconds during continuous typing. |
| `defaultMaxConflictRebases` | `3` | Maximum automatic silent rebases when an in-flight save hits `REVISION_CONFLICT` with an unchanged column value; exceeding settles into `error`. |
| `defaultMaxRetries` | `3` | Maximum exponential-backoff retries for transient network or `5xx` errors. |
| `defaultRetryBaseMs` | `500` | Initial retry backoff delay in milliseconds. |
| `defaultRetryMaxMs` | `8_000` | Maximum single-step retry backoff delay in milliseconds (`>= defaultRetryBaseMs`). |
| `defaultConflictStrategy` | `"keep-local-and-flag"` | Either `"keep-local-and-flag"` (pause autosave and expose `conflict`) or `"rebase-on-edit"` (clear conflict on next edit). |
| `isRetryableError` | `defaultIsRetryableError` | Custom predicate classifying transient vs deterministic save errors. |

---

## Compatibility & Limitations

- Runs in any modern browser, Electron renderer, Tauri WebView, Node.js `>= 22.13`, or Bun environment.
- Designed for structured form fields and data-grid cells; not a character-level rich-text CRDT or multi-day offline database replica.

## Links

- [Main Repository](https://github.com/huanglvjing/onewrite#readme)
- [Frontend Getting Started & L1–L3 Backend Tiers](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/getting-started-frontend.md)
- [Core Concepts](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/concepts.md)
