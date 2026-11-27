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
- **Directive strategy** — `preflight.directives`, `globalDirectives` from `migrate`, and
  `tasks[kind=high-frequency-directive]`.
  Global directive registration is an application architecture decision, not a frequency-based import
  deduplication:
  - By default, `migrate` preserves original per-file scope and emits local explicit imports for
    auto-imported directives with a proven module source (`defaultStrategy: 'local-explicit'`). It
    never auto-expands scope based on usage count, and `GlobalDirectives` type declarations are
    **never** treated as proof of runtime registration (`registeredGlobally` checks real runtime
    `app.directive` / `app.use` calls).
  - Existing real runtime global registrations and local/custom directive bindings are preserved.
  - Only when you or the user explicitly choose to globalize a public directive, pass
    `--global-directives <list>` (for example `--global-directives loading`). Before applying
    app-level registration, `migrate` verifies all 7 preconditions: unambiguous single app instance
    per entry, all discovered entries, no conflicting same-name global bindings, unconditional
    pre-`mount` registration timing, standalone `GlobalDirectives` type declaration, style side-effect
    coverage, and test environment `config.global.directives` coverage. If any precondition cannot be
    proven, it safely falls back to per-file local imports or emits a manual finding.
  - Do **not** use `--ignore-directives` to hide unmigrated directives; `check` recognizes real
    runtime global registrations automatically.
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
- **Scan completeness** — `check --no-report --json`; fix real diagnostics before migrating the
  batch (bare-package / `node_modules` Vite aliases such as `vue-i18n` do not cause false
  `alias-fallback` warnings; never treat 0 findings as complete when a registry is missing or
  diagnostics are present).

```sh
pnpm exec vite-vue-explicit-imports check --no-report --json src
pnpm exec vite-vue-explicit-imports plan --json --capabilities script-imports
```

## Step 2 — Deterministic batch migration

Migrate source first, then tests, in small path-scoped batches. Preview and inspect every batch:

```sh
pnpm exec vite-vue-explicit-imports migrate --dry-run src/pages src/components
pnpm exec vite-vue-explicit-imports migrate src/pages src/components

# Optional: only when explicitly opting a public directive into app-level global registration:
# pnpm exec vite-vue-explicit-imports migrate --global-directives loading --dry-run src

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
(only when proven), `sourceResolution`, optional `originalBinding`, `currentBinding`,
`affectedTestFiles` (Vitest `setupFiles` and shared test helper blast radius), `candidates`,
`autoFixable`, `affectedFiles`, `locations`, `suggestedAction` and `verification`.

| `kind` | Typical action |
| --- | --- |
| `test-global-mock` | Replace `vi.stubGlobal`, `globalThis`/`window`/`global` assignments, `vi.spyOn(globalThis, ...)`, and `Object.assign(globalThis, ...)` (including inside shared test helper files; inspect `affectedTestFiles`) with explicit `vi.mock('<module>', ...)` or real module imports/DI that preserve the export contract. Never use a generic mock generator or guess unresolved modules. |
| `test-global-component` | Move Vue Test Utils `global.components` overrides (including shared stub spreads in Vitest `setupFiles` such as `...UI_COMPONENT_STUBS`) to `global.stubs`. |
| `test-global-directive` | Review VTU `global.directives` / `config.global.directives` stubs for directives that are NOT globally registered at runtime. Once migrated to local explicit `vXxx` imports, VTU `global.directives` no longer intercepts them; either register the directive globally (`--global-directives <name>`) or update the affected tests/stubs (`affectedTestFiles`). |
| `high-frequency-directive` | By default directives migrate as per-file local explicit imports. Decide with the user whether to keep local imports or explicitly opt into app-level registration with `--global-directives <name>`. Preserve real local bindings and conflicting custom global implementations. Do not mask with `--ignore-directives`. |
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
- **Batched test verification:** after fixing a batch of `test-global-mock` / `test-global-component` /
  `test-global-directive` files (and any shared test helpers' `affectedTestFiles`), run Vitest
  directly on those affected test files first (`pnpm vitest run <files>`), keep every real business
  assertion intact, and only advance to the next batch once that batch passes.
- Keep changes scoped to `affectedFiles`. Do not opportunistically refactor.

See [manual fixes](references/manual-fixes.md) for concrete before/after patterns.

## Step 4 — Static completeness and idempotency

Before removing legacy plugins, prove static migration is complete and idempotent (pass
`--src-dirs <dirs>` if application entries live outside `src/`):

```sh
pnpm exec vite-vue-explicit-imports check --include-tests --share-test-registry --fail-on-incomplete
pnpm exec vite-vue-explicit-imports migrate --include-tests --share-test-registry --fail-on-incomplete --dry-run
```

`check` must report `completeness.status: completed` for the full project scope without relying on
`--ignore-directives` to hide unmigrated directives. Import `RouterLink`/`RouterView` from
`vue-router` and `definePage` from `vue-router/experimental` explicitly.

## Step 5 — Infrastructure exit and real project verification

The CLI handles deterministic config edits and generated-file deletions atomically (with rollback on
write/delete failure), but **does not** edit `package.json`/lockfiles and **does not** run or fake
project verification (`stages.projectVerification` is always `'not-run'`).

```sh
# 1. Inspect cleanup plan and dependency removal commands
pnpm exec vite-vue-explicit-imports plan --fail-on-incomplete

# 2. Preview, then apply safe config and generated-file teardown
pnpm exec vite-vue-explicit-imports finalize --dry-run
pnpm exec vite-vue-explicit-imports finalize --apply

# 3. Uninstall legacy dependencies with the project's native package manager
#    (use the exact commands printed under dependencyRemovals / remove-dependencies)
pnpm remove unplugin-auto-import unplugin-vue-components

# 4. Confirm infrastructure cleanup is complete (expects status: already-clean)
pnpm exec vite-vue-explicit-imports plan --fail-on-incomplete

# 5. Run real project verification in the actual workspace or a Git worktree
pnpm run typecheck
pnpm run lint
pnpm run test:unit
pnpm run build                        # per entry when the project has multiple HTML entries
```

Read all three stage fields in `plan`/`finalize` JSON — never conflate them:

- `stages.staticMigration`: `'completed'` means source and test explicit-import migration is
  statically clean.
- `stages.infrastructureCleanup`: `'completed'` means legacy plugins, generated files, config
  consumers, and `package.json` dependencies are all removed (`status: 'already-clean'`).
  Right after `finalize --apply`, if legacy packages are still in `package.json`, `finalize`
  reports `status: 'manual-review'`, `applyState: 'partial'`, `stages.infrastructureCleanup: 'incomplete'`,
  and a `remove-dependencies` manual-review item with the native uninstall command.
- `stages.projectVerification`: always `'not-run'` (`verification.status: 'not-run'`). Target 2
  acceptance is only reached after **you** run the project's real typecheck, lint, unit tests, and
  production build(s) in the workspace or a Git worktree and compare **specific before-vs-after
  failing items** (test names, file paths, compiler errors — never just aggregate failure counts)
  to prove zero migration-induced regressions.
- Every `blockers[]`/`manualReview[]` item exposes `file`/`files`, `reason`, `owner`
  (`agent`/`developer`/`tool`) and `nextStep`. Follow `nextStep` literally; do not invent a
  different cleanup order.

## Step 6 — Final delivery checklist

Before handing back the migration, verify every item:

- **Static migration & idempotency:** `check --fail-on-incomplete` reports `completeness.status: completed` and a repeat `migrate --dry-run` produces zero changes.
- **Infrastructure teardown:** `plan --fail-on-incomplete` reports `status: already-clean` and `stages.infrastructureCleanup: completed` after running the native package manager uninstall command.
- **Real project verification diff:** `typecheck`, `lint`, `test`, and every production `build` ran in the real workspace or a Git worktree, with exact before-vs-after failure-item comparison (zero newly introduced failures).
- **Project conventions & agent instructions:** inspect `AGENTS.md`, `CLAUDE.md`, and repository development guidelines (for example `CONTRIBUTING.md` or `.cursor/rules/*`) for stale auto-import instructions (such as "do not import `ref`/`computed` or Element Plus components manually" or references to deleted `auto-imports.d.ts` / `components.d.ts`), and update or flag them so future coding agents do not reintroduce implicit imports.
- **Boundaries & diff hygiene:** nested Git repositories are kept separate, and no unrelated business assertions, CI/deploy configs, or template comments were modified.

## Pitfalls

- Compare `unplugin-auto-import` scope between `vite.config.*` and each `vitest.config.*`.
  Replacing a global mock with `vi.mock` can change what the module exports; update the test
  imports and mocks together, and preserve all real business assertions.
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
