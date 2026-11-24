---
name: vite-vue-explicit-imports
description: Migrate a Vite and Vue 3 project from unplugin-auto-import and unplugin-vue-components to explicit imports with a coding agent. Use for preflight audits, deterministic batches, structured manual fixes, full verification and a safe capability-scoped plugin exit.
---

# Agent-first migration from auto-imports

You orchestrate the migration. The CLI performs deterministic source edits and publishes
machine-readable work: findings, `completeness`, `preflight`, `configReferences` and `tasks`.
You read the tasks, make targeted edits, verify with the project's own commands, and only then
remove the legacy infrastructure.

The goal has two levels:

1. Source and tests use explicit imports and template components resolve without the plugins.
2. `unplugin-auto-import`, `unplugin-vue-components`, their generated declarations and remaining
   config consumers are removed and the project passes its real typecheck, lint, tests and build.

Exit code `0` means the command succeeded, not that the migration is complete. Read
`completeness.status` (`completed`, `incomplete`, `blocked`) in every JSON result.

## Guardrails (non-negotiable)

- Do not edit unrelated business assertions, fixtures or production logic to make tests pass.
  If a test fails because the module contract changed, fix the import or the mock, not the assertion.
- Do not mix changes inside a nested Git repository (for example `src/commons`) into a host-repo
  commit. Commit inside the owning repository first, then update the parent's submodule pointer.
- Do not rewrite Vue `<template>` tags or PascalCase them with regex or scripted bulk replacement.
  If the project's ESLint enforces `vue/component-name-in-template-casing`, run the project's own
  `eslint --fix` and review the diff.
- Do not modify unrelated deploy config, CI scripts, generated lockfiles or template comments.
- Do not guess a module for a mocked symbol or a resolver. Use `sourceResolution: 'resolved'`;
  when it is `'unresolved'`, inspect `candidates` or ask, never invent an import.
- Keep legacy plugins and their registries available until every batch for the target
  capability is migrated and verified.

## Step 1 — Strategy and preflight

Keep the legacy setup installed. Run the audit and read its structured sections:

```sh
pnpm exec vite-vue-explicit-imports audit --json > /tmp/explicit-imports-audit.json
```

Decide and record, before touching source:

- **Test scope & registry ownership** — `preflight.tests.skippedFiles` and `tasks[kind=test-scope]`.
  Tests need `--include-tests`. An isolated `vitest.config.*` registry on disk is auto-discovered
  consistently across `audit`, `check`, `migrate` and `plan` (and never pollutes the app registry);
  otherwise pass `--test-imports-dts` / `--test-unimport-items` / `--test-components-dts`, or
  `--share-test-registry` only when the app registry truly applies. Explicit registry flags always win.
- **Source discovery scope** — inspect `sourceScope.roots` and `sourceScope.outOfScopeEntries` in
  `check --no-report --json`. If application entries live outside `src/` (for example root HTML
  entries under `app/`), pass `--src-dirs <dirs>` covering those roots (and include test directories
  such as `tests` when root-level tests exist). Uncovered entries keep `completeness.status` at
  `incomplete` (`incomplete-scope`) and trigger an `out-of-scope-entries` blocker in lifecycle commands.
- **Directive strategy** — `preflight.directives` and `tasks[kind=high-frequency-directive]`.
  A high-frequency directive such as `v-loading` keeps one application-level registration
  (`app.use(ElLoading)`) in every entry, then `ignoreDirectives: ['loading']`; per-file imports
  are the fallback for rare directives.
- **Entries and styles** — `preflight.entries.discovered` lists HTML/multi-page entries,
  `src/{main,index}.*`, and any file under `src/` that calls `createApp`/`createSSRApp`
  (for example `src/dev/*-main.ts`).
  `preflight.entries.gaps` and `tasks[kind=style-coverage|entry-coverage]` list entries that
  miss a full UI theme import or an `app.use`/`app.component` registration that other entries have.
  Pass `--external-styles element-plus` only after confirming equivalent style coverage in
  **every** entry.
- **Nested repositories** — `preflight.nestedRepos` and `tasks[kind=nested-repository]`.
  Plan a separate commit in each owning repository. Inside a nested repo, imports must stay
  relative; a cross-repository import is reported as a manual finding.
- **Config consumers** — `configReferences` and `tasks[kind=generated-file-reference|dynamic-config]`
  cover ESLint, `.oxlintrc.json`, tsconfig, package scripts and Vite/Vitest configs.
- **Scan completeness** — `check --no-report --json`; fix diagnostics before migrating the batch.

```sh
pnpm exec vite-vue-explicit-imports check --no-report --json src
pnpm exec vite-vue-explicit-imports plan --json --capabilities script-imports
```

## Step 2 — Deterministic batch migration

Migrate source first, then tests, in small path-scoped batches. Preview and inspect every batch:

```sh
pnpm exec vite-vue-explicit-imports migrate --dry-run src/pages src/components
pnpm exec vite-vue-explicit-imports migrate src/pages src/components

pnpm exec vite-vue-explicit-imports migrate --include-tests --share-test-registry \
  --dry-run src tests
pnpm exec vite-vue-explicit-imports migrate --include-tests --share-test-registry src tests
```

- A batch can legitimately succeed while `completeness` stays `incomplete`: remaining `manual`
  findings, `skipped` files, skipped tests or `outOfScopeEntries` (`incomplete-scope`) are normal at
  this stage (`scopeStatus: 'completed'` reports the selected batch while project-level `status`
  stays `incomplete`).
- Do not write into a nested repository unless it belongs to the batch; pass its exact root with
  `--allow-nested-repos` and keep that commit separate.
- After each batch, run the project's formatter/lint for import ordering
  (`eslint --fix`, `oxlint --fix`) — never a regex template rewrite. Then run `check` again.
- Re-running `migrate` on unchanged files must produce no diff.

## Step 3 — Agent fixes from structured tasks

Re-run `audit --json` and work task by task. Each task carries `kind`, `symbol`, `module`
(only when proven), `sourceResolution`, `candidates`, `autoFixable`, `affectedFiles`,
`locations`, `suggestedAction` and `verification`.

| `kind` | Typical action |
| --- | --- |
| `test-global-mock` | Replace `vi.stubGlobal('symbol', ...)` / `globalThis.symbol = ...` with `vi.mock('<module>', ...)` that preserves the import contract. Only when the module is resolved. |
| `test-global-component` | Move Vue Test Utils `global.components` overrides to `global.stubs`. |
| `high-frequency-directive` | Add one application-level registration per entry, then ignore the directive in the tool config. |
| `resolver-side-effects` | Confirm styles/side effects for the resolver package or pass `--external-styles` after entry coverage is proven. |
| `style-coverage` / `entry-coverage` | Align every entry listed in `affectedFiles`; check HTML entries, `src/dev/*-main.ts` and other `createApp` files. |
| `generated-file-reference` | Update the referenced ESLint/oxlint/tsconfig/script entry before deleting the generated file. |
| `dynamic-config` | Inspect manual config changes; the tool will not edit them. |
| `nested-repository` | Commit the affected files inside that repository. |
| `test-scope` | Decide whether the skipped tests belong to the migration and include them. |

Rules for task execution:

- `autoFixable: false` always means a human-level decision; the CLI will not do it for you.
- `sourceResolution: 'unresolved'` with `candidates` requires inspecting each candidate; if you
  cannot prove the module, leave the mock explicit or ask. Never infer from a name prefix.
- Type/component name conflicts appear on findings as `conflict.kind`
  (`type-import` / `type-declaration` / `value-binding`). Keep the template component name and
  rename the conflicting type with an alias such as `XxxType`; do not rename the component.
- Same-source `import type` findings are auto-promoted by `migrate`. Mixed declarations keep
  non-runtime specifiers as inline `type` imports; do not flatten them.
- Keep changes scoped to `affectedFiles`. Do not opportunistically refactor.

See [manual fixes](references/manual-fixes.md) for concrete before/after patterns.

## Step 4 — Full verification

Run the project's real commands, not fixtures or synthetic gates:

- typecheck (`vue-tsc`/`tsc` per the project config), ESLint and Oxlint;
- unit tests for all affected Vitest projects;
- production build for every entry (multi-page builds included);
- any project-specific style/multi-entry check.

Then prove the migration is complete and idempotent (pass `--src-dirs <dirs>` if application entries
live outside `src/`):

```sh
pnpm exec vite-vue-explicit-imports check --include-tests --share-test-registry --fail-on-incomplete
pnpm exec vite-vue-explicit-imports migrate --include-tests --share-test-registry --fail-on-incomplete --dry-run
```

`check` must report `completeness.status: completed` for the full project scope. Searching the repo
for `unplugin-auto-import`, `unplugin-vue-components`,
`auto-imports.d.ts`, `components.d.ts` and `.eslintrc-auto-import.json` should only find the
files you are about to remove.

If `v-loading` is intentionally global, verify every entry installs it and the tool ignores the
directive; import `RouterLink`/`RouterView` from `vue-router` and `definePage` from
`vue-router/experimental` explicitly.

## Step 5 — Safe capability exit

```sh
pnpm exec vite-vue-explicit-imports plan --capabilities script-imports,template-components --fail-on-incomplete
pnpm exec vite-vue-explicit-imports verify --capabilities script-imports,template-components \
  --verify-cmd 'typecheck=pnpm run typecheck' --verify-cmd 'build=pnpm run build' \
  --verify-cmd 'test=pnpm run test:unit'
pnpm exec vite-vue-explicit-imports finalize --dry-run --capabilities script-imports,template-components \
  --verify-cmd 'typecheck=pnpm run typecheck' --verify-cmd 'build=pnpm run build' \
  --verify-cmd 'test=pnpm run test:unit'
# Only after the dry run is reviewed and verification passes:
pnpm exec vite-vue-explicit-imports finalize --apply --capabilities script-imports,template-components \
  --verify-cmd 'typecheck=pnpm run typecheck' --verify-cmd 'build=pnpm run build' \
  --verify-cmd 'test=pnpm run test:unit'
```

Read the result, not only the exit code:

- `status: completed` + `applied: true` + `applyState: complete` — target 2 reached.
- `status: manual-review` + `applied: true` + `applyState: partial` — safe partial cleanup was
  applied; target 2 is **not** complete. `completeness.status` stays `incomplete`. Resolve each
  remaining `manualReview` item and re-run.
- Every `blockers[]`/`manualReview[]` item exposes `file`/`files`, `reason`, `owner`
  (`agent`/`developer`/`tool`) and `nextStep`. Follow `nextStep` literally; do not invent a
  different cleanup order.
- `status: blocked` — no changes were applied. Fix blockers (verification, missing registries,
  `out-of-scope-entries`, `excluded-scope`, unfinished consumers) first.
- `--verify-cmd` must cover the required gates (typecheck for TypeScript projects, build always);
  use `--allow-incomplete-verification` only with an explicit, recorded reason.

## Pitfalls

- Compare `unplugin-auto-import` scope between `vite.config.*` and each `vitest.config.*`.
  Replacing a global mock with `vi.mock` can change what the module exports; update the test
  imports and mocks together.
- Under `verbatimModuleSyntax`, mixed type/runtime imports must keep `type` modifiers. A promoted
  declaration and a new type import are emitted as separate statements.
- Element Plus components resolved from the installed package still obey style gating. Confirm
  full-theme imports or `--external-styles` before removing the resolver.
- `.oxlintrc.json`, ESLint and tsconfig entries that reference generated files can be removed only
  when the generated file is deleted; other entries need manual review. A package script that
  consumes a generated file blocks its deletion (manual review); a script that only asserts the
  file is absent does not.
- Whole-object `v-model="form"` on `const form = reactive(...)` can surface as
  `ILLEGAL_REASSIGNMENT` after importing `reactive`; fix the binding, not the type.
