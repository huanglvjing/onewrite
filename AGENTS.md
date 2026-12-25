# AGENTS.md

> Instructions for AI coding agents modifying the `onewrite` repository.

## Project Overview

OneWrite (`@onewrite/*`) is a zero-runtime-dependency TypeScript monorepo with two decoupled halves:
- **Write side** (single-process synchronous SQLite): `@onewrite/core`, `@onewrite/sqlite`, `@onewrite/testing`
- **Read side** (framework-agnostic & React 18/19 autosave reconciler): `@onewrite/reconciler`, `@onewrite/react`
- **Examples**: `examples/virtual-grid-board` (Vite React app), `examples/desktop-doc-workspace`, `examples/readme-snippets` (executable README snippet tests)

## Environment & Commands

- Requires **Node.js `>= 22.13.0`** and **pnpm `11.22.0`** (`packageManager` in root `package.json`).
- `pnpm check:dev` — Run during iteration: `build -> typecheck (incl. types.test-d.ts) -> lint:dev -> vitest run`.
- `pnpm check:release` — **Mandatory before finishing any task**: `build -> typecheck -> strict lint -> knip --strict -> test:coverage -> pubcheck (publint + attw) -> size-limit`.
- `pnpm exec vitest run packages/core` — Run tests for a single package or directory.
- `pnpm docs:llms` — Regenerate `llms-full.txt` after editing `README.md`, `packages/*/README.md`, or `docs/guide/*.md`.

## Architectural & Lint Invariants

1. **Unidirectional intra-package layers (`L0 -> L1 -> L2 -> L3`)**: Enforced by `eslint-plugin-boundaries` and `eslint-plugin-import-x/no-cycle` in `eslint.config.mjs`. Lower layers must never import higher layers.
2. **Pure Web Standard cores**: `packages/core/src` and `packages/reconciler/src` must never import `node:*` modules or use Node `Buffer` (use `Uint8Array`, `TextEncoder`, `TextDecoder`).
3. **Environment primitive isolation**: Outside `packages/*/src/env.ts`, source files in `packages/*/src` must not call global `Date.now`, `performance.now`, `Math.random`, `crypto.randomUUID`, `setTimeout`, `clearTimeout`, `setInterval`, `queueMicrotask`, or `console.*`. Inject and call `RuntimeEnvironment` / `ReconcilerEnvironment`.
4. **Centralized constants**: Tunable thresholds and magic numbers belong in `packages/*/src/config.ts` (not inline in logic files).
5. **No junk files or nested barrels**: Filenames `utils.ts`, `helpers.ts`, `common.ts`, `shared.ts`, `misc.ts` and nested `src/**/index.ts` barrels are forbidden by ESLint. Each package has a single `src/index.ts`.
6. **Zero third-party runtime dependencies**: Every published `packages/*/package.json` must keep zero external `"dependencies"` (only `workspace:*` links where applicable).

## Documentation & Release Sync Rules

- Adding or changing a public export requires updating `docs/guide/api-inventory.md`, the package's `README.md`, and creating a changeset (`pnpm changeset`).
- Adding or changing an `ErrorCode` or `SqliteAuditorErrorCode` requires updating `docs/guide/errors.md` and `README.md` / `README.zh-CN.md`.
- Code blocks in `README.md` Quick Start and `packages/*/README.md` Minimal Examples are locked verbatim by `examples/readme-snippets/test/verify-doc-snippets.test.ts`; update the test first, then sync the Markdown block and run `pnpm docs:llms`.
- Internal architecture RFCs (Chinese, 5 volumes) live in `docs/design/`.

## Prohibited Actions

- Never lower coverage thresholds (`vitest.shared.ts`) or `size-limit` budgets (`package.json`) without explicit maintainer approval.
- Never skip or early-return tests (`it.skip`, conditional `if (!existsSync(dist)) return`) to make gates pass.
- Never commit `dist/`, `coverage/`, or temporary scratch files.
