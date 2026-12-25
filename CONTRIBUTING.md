# Contributing to OneWrite

Thank you for your interest in contributing to OneWrite! This document covers local setup, architectural rules, commit conventions, and pull request checks.

---

## 1. Prerequisites & Setup

- **Node.js `>= 22.13.0`** (Node 22.13+, Node 24 LTS, or Node 26)
- **pnpm `>= 10.0.0`** (Corepack recommended: `corepack enable`)
- Optional: **Bun `>= 1.4`** to run native `bun:sqlite` integration tests locally

```bash
git clone https://github.com/huanglvjing/onewrite.git
cd onewrite
pnpm install
pnpm check:dev
```

---

## 2. Repository Structure & Design Constraints

- `packages/core` & `packages/reconciler`: Pure Web Standard TypeScript (zero `node:*` imports, zero third-party runtime dependencies).
- `packages/sqlite`: Duck-typed synchronous SQLite driver (`node:sqlite`, `better-sqlite3`, `bun:sqlite`).
- `packages/react`: React 18/19 view hooks built on `useSyncExternalStore`.
- `packages/testing`: Dev/test utilities (`attachSqliteAuditor`, `createFakeClock`, `verifyActionCatalog`, `createOneWriteBoundaryRule`).
- `docs/guide/`: English user-facing guides.
- `docs/design/`: Five-volume Chinese internal architecture specifications.

Key codebase invariants enforced by `pnpm lint` and `pnpm knip`:
1. Unidirectional file layering (`L0 -> L1 -> L2 -> L3`) with zero circular imports.
2. Timers, clocks, and UUIDs in `packages/*/src/` must flow through `src/env.ts`; numeric thresholds belong in `src/config.ts`.
3. No `utils.ts` / `helpers.ts` grab-bag files and only one root `src/index.ts` per package.

---

## 3. Workflow, Commits & Changesets

1. Create a feature or fix branch from `main`.
2. Follow **Conventional Commits** (`feat(core): ...`, `fix(reconciler): ...`, `docs: ...`, `test: ...`).
3. If your change modifies a published package under `packages/*`, generate a changeset:
   ```bash
   pnpm changeset
   ```
4. If you edit `README.md`, `packages/*/README.md`, or `docs/guide/*.md`, regenerate `llms-full.txt`:
   ```bash
   pnpm docs:llms
   ```

---

## 4. Pull Request Checklist

Before opening a pull request, ensure every gate passes locally:

- [ ] `pnpm check:release` passes (`build`, `typecheck`, `eslint --max-warnings=0`, `knip --strict`, `test:coverage`, `publint` + `attw`, and `size-limit`).
- [ ] New behavior or bug fixes include unit, property (`fast-check`), or `TEMP TRIGGER` auditor tests.
- [ ] Documentation snippets in `README.md` / `packages/*/README.md` remain in sync with `examples/readme-snippets`.
- [ ] `pnpm docs:llms` has been run if any user-facing documentation changed.
