## Summary

<!-- Briefly describe what changed and why. -->

## Affected Packages

- [ ] `@onewrite/core`
- [ ] `@onewrite/sqlite`
- [ ] `@onewrite/testing`
- [ ] `@onewrite/reconciler`
- [ ] `@onewrite/react`
- [ ] Documentation / Examples only

## Verification Checklist

- [ ] `pnpm check:release` passes locally (`build`, `typecheck`, `lint`, `knip`, `test:coverage`, `pubcheck`, `size`)
- [ ] Added or updated unit / property / `TEMP TRIGGER` auditor tests
- [ ] Added a changeset (`pnpm changeset`) if any published package changed
- [ ] Ran `pnpm docs:llms` if `README.md`, `packages/*/README.md`, or `docs/guide/*.md` changed
