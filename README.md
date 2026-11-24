# vite-vue-explicit-imports

Give a Vite and Vue 3 project explicit imports for the composables, types, components and directives it currently auto-imports.

With coding agents, syntactic sugar is no longer worth trading explicitness for. Explicit imports show where a symbol comes from, including local overrides. They also let you remove `unplugin-auto-import` and `unplugin-vue-components` once migration is complete. Inspired by [antfu/nuxt-explicit-imports](https://github.com/antfu/nuxt-explicit-imports).

## Agent-first workflow

The CLI owns deterministic edits and machine-readable state. A coding agent owns the decisions
that cannot be automated safely.

| Phase | Command | What to read |
| --- | --- | --- |
| 1. Strategy and preflight | `audit --json`, `check --no-report --json` | `preflight.tests`, `preflight.directives`, `preflight.entries`, `preflight.nestedRepos`, `configReferences`, `tasks` |
| 2. Deterministic batch | `migrate --dry-run <paths>` then `migrate <paths>`, then the project's `eslint --fix`/`oxlint --fix` | `changed`, `manual`, `skipped`, `completeness` |
| 3. Targeted agent fixes | edit `tasks[].affectedFiles` via `audit --json` | `tasks` (`kind`, `symbol`, `module`, `sourceResolution`, `candidates`, `suggestedAction`) and `findings[].conflict` |
| 4. Full verification | project typecheck, ESLint, Oxlint, tests, production build; `check --fail-on-incomplete` | `completeness.status`, `diagnostics`, repeated `migrate` diff |
| 5. Safe exit | `plan` → `verify` → `finalize --dry-run` → `finalize --apply` | `status`, `applied`, `manualReview`, `blockers`, `isolatedVerification` |

`tasks` is the agent contract. Each entry has `kind`, optional `symbol`, `module` (only when proven),
`sourceResolution` (`resolved`/`unresolved`), optional `candidates`, `autoFixable`, sorted
`affectedFiles`, optional `locations`, `suggestedAction` and `verification`. Kinds include
`test-global-mock`, `test-global-component`, `high-frequency-directive`, `resolver-side-effects`,
`style-coverage`, `entry-coverage`, `generated-file-reference`, `dynamic-config`,
`nested-repository` and `test-scope`. The tool never guesses a module: unresolved sources stay
`unresolved` with candidate modules instead of a fabricated import.

Guardrails for agents: do not edit unrelated business assertions, do not merge nested-repository
changes into the host repo, do not rewrite Vue template tags or PascalCase names with regex, and do
not modify unrelated deploy/CI/template-comment content. Import ordering and project-mandated
template casing are handled by the project's own `eslint --fix`/`oxlint --fix`.

The shipped skill (`skills/vite-vue-explicit-imports/SKILL.md`) and
[manual fixes](skills/vite-vue-explicit-imports/references/manual-fixes.md) describe the full loop,
including the ten real component cases, test global mocks, `.oxlintrc.json` consumers, multi-entry
styles and `v-loading`.

## Install

```sh
pnpm add -D vite-vue-explicit-imports
```

Use Node.js 20.19+ on the 20.x line, or Node.js 22.12+. The Vite plugin supports Vite 5+ and Vue 3.3+.

Install the migration skill for your coding agent.

```sh
npx skills add hdmy/vite-vue-explicit-imports
```

## CLI

Keep the legacy plugins and registry files while migrating. The CLI discovers `.unimport-items.json` or `auto-imports.d.ts`, and `components.d.ts`. It also looks for these declarations and prefixed variants such as `src/web.components.d.ts` under `src/`. Across `audit`, `check`, `migrate` and lifecycle commands, static config-graph ownership keeps Vite application registries and Vitest-only registries separated so a Vitest declaration cannot pollute application resolution; explicit `--imports-dts`/`--unimport-items`/`--components-dts` and `--test-*`/`--share-test-registry` flags always take precedence.

When `components.d.ts` misses Element Plus components, the registry is completed from the installed `element-plus` package. This needs evidence (an `element-plus` dependency, an `ElementPlusResolver` configuration, or an existing Element Plus registry mapping) and verifies each name against the package's `global.d.ts` augmentations or its declaration export graph. Names that cannot be verified stay unresolved, and resolver style gating still applies.

On CI and clean checkouts, generate or commit the registries before running `check`, `migrate` or a `strict` build. A missing registry for an enabled category fails the scan. Use `--category imports` for projects that only use auto-imports, or set `mode: { imports: 'strict', components: 'off', directives: 'off' }` in Vite. The CLI automatically discovers `vite.config.*`, `package.json#scripts` `--config`/`-c` targets, and prefixed configs such as `vite.web.config.mts`; pass `--config <file>` to override.

```sh
pnpm exec vite-vue-explicit-imports check
pnpm exec vite-vue-explicit-imports check --no-report --json
pnpm exec vite-vue-explicit-imports migrate --dry-run src/pages
pnpm exec vite-vue-explicit-imports migrate src/pages
pnpm exec vite-vue-explicit-imports check src/pages
```

Both commands accept file, directory and quoted glob filters relative to the root. `check` prints findings and counts per category and directory. It exits 1 when findings remain and 0 when there are no findings. A failed scan or CLI error takes precedence and exits 2. `migrate` lists changes, manual findings and skipped files. A successful batch, including one with Git boundary skips, exits 0. Both commands exit 2 on a partial scan with `--strict-completeness`.

Exit status only reports whether the command succeeded. Both commands also print a `Completeness` line and include a `completeness` object in JSON: `completed` means the scoped source and tests were scanned with no manual findings and no uncovered application entries, `incomplete` lists what remains (`manual`, `skipped`, `incomplete-scope`, `scan-partial`), and `blocked` mirrors a lifecycle blocker. Discovered application entries outside `--src-dirs` (reported in `sourceScope.outOfScopeEntries` and `completeness.outOfScopeEntries`) mark `sourceScope.kind: 'partial'` and add `incomplete-scope`: batched `check`/`migrate` runs can still succeed with `scopeStatus: 'completed'`, but project-level `completeness.status` never reports `completed` until `--src-dirs` covers those entries. Add `--fail-on-incomplete` to make `check`, `migrate`, `plan`, `verify` and `finalize` exit `1` while the migration is not complete. A batch migration stays successful by default, so existing scripts keep working.

Shared flags include `--root <dir>`, `--config <file>`, `--src-dirs <list>`, `--category <list>`, `--imports-dts <file>`, `--components-dts <file>`, `--unimport-items <file>`, `--ignore-imports <list>`, `--ignore-components <list>`, `--ignore-directives <list>`, `--include-tests`, `--external-styles <list>`, `--exclude <list>`, `--strict-completeness`, `--fail-on-incomplete` and `--json`. List flags accept comma-separated or repeated values. Configure brace-expansion globs through the JavaScript `exclude` option.

`check` is read-only by default and writes no report. Pass `--report <path>` (or API `report: '<path>'` / `report: true` for `.explicit-imports-report.json`) to write one; `--no-report` keeps the explicit opt-out. The written report includes `toolVersion`, `generatedAt`, scan `scope` (with `sourceScope` and `testScope`), `completeness` and diagnostics. `migrate --dry-run` previews source edits without writing source files or a report. It loads the Vite config for the same resolution as a normal migration, so plug-ins with config-time side effects can still write files. Both commands include `status` and `diagnostics` in JSON and summarize diagnostics in text. Findings continue to describe implicit imports and template usages, including unresolved template components and directives by default (respecting Vue built-ins, self-recursive SFCs, and static `app.component` / `app.directive` / `vue-router` registrations).

- `complete` means the selected files were scanned without diagnostics.
- `partial` covers unresolved Vue script metadata, unsupported blocks, ambiguous sources and alias fallbacks. If the automatically discovered Vite config fails to load, the scan is partial and uses project tsconfigs and explicit aliases.
- `failed` covers script or SFC parse errors, Vue template compile errors, source read errors and failures loading an explicitly requested Vite config. A failed scan exits `2` and prevents migration writes. With `--strict-completeness`, a partial scan also exits `2` and prevents migration writes.

### Git boundaries and import formatting

`migrate` skips edits in nested Git repositories and symlinks resolving outside the project root by default. It shares the audit command's detection of `.gitmodules` entries and nested `.git` markers. Both previews and writes report skipped paths with their repository roots or external target paths. JSON includes a `skipped` list with `git-boundary`, `external-path`, or `scan-error` codes.

Imports written inside a nested repository (for example a checked-out submodule) always use relative paths, never host-only aliases such as `@/commons/...`. An import that would leave the repository owning the importing file (for example a submodule file importing a host store alias) stays a manual finding with `fixable: false` and a cross-repository reason.

```sh
pnpm exec vite-vue-explicit-imports migrate --dry-run src
pnpm exec vite-vue-explicit-imports migrate --allow-nested-repos src/shared,src/widgets src
```

Pass `--allow-nested-repos <list>` with comma-separated or repeated repository roots, relative to the project root or absolute. Pass `all` to allow every nested repository. A listed parent repository grants access only to that repository. Git metadata and parent submodule references stay untouched. The API accepts `allowNestedRepos: true` or an array of roots.

The codemod reuses matching named imports and can append named values to a default-only value import. It keeps type-only imports separate, deduplicates specifiers and wraps long named imports at 100 characters. Wrapped imports preserve existing quote, semicolon, newline, indentation and trailing comma conventions where available. New multiline imports default to two spaces and a trailing comma.

A same-source `import type` binding that a template component or runtime value needs is promoted in place, across relative paths and aliases that resolve to the same file. In a mixed declaration such as `import type { BaseImageView, OtherType } from './components'`, only the needed specifier becomes a value; the rest keep an inline `import { type OtherType }` modifier under `verbatimModuleSyntax`. An inline `import { type BaseImageView }` loses only that modifier. A same-name type binding from a different module stays manual: the finding carries a structured `conflict` (`kind`, `from`, `sameModule`, `alias`) and suggests renaming the type, for example `import type { X as XType }`.

## Include unit tests

`check` and `migrate` skip `*.test.*`, `*.spec.*` and `test/`, `tests/` or `__tests__/` directories by default. Pass `--include-tests` to scan matching files throughout the project. Explicit `--src-dirs` / API `srcDirs` limits both source and test discovery (so include root test directories such as `tests` when customizing `--src-dirs` alongside root-level tests). Generated folders, declaration files, E2E directories and explicit `--exclude` patterns stay excluded.

Skipped tests are never silently reported as complete. `Project.testFiles()`, `session.testScope`, `report.scope.testScope` and the `migrate` result expose the discovered, scanned and skipped test file counts plus the test registry source (`none`, `shared`, `dedicated` or `auto-discovered`). Any skipped test file adds `incomplete-scope` to `completeness`.

When a CLI batch includes tests, an isolated `vitest.config.*` registry that exists on disk is auto-discovered consistently with `audit` and lifecycle (`testRegistrySource: 'auto-discovered'`); missing isolated Vitest registries fail the scan rather than silently scanning with an empty registry. Otherwise supply the registry generated for that test setup with `--test-unimport-items` or `--test-imports-dts` for imports and `--test-components-dts` for components and directives, or pass `--share-test-registry` only after confirming the application registry also applies to tests. Explicit test registry flags always override auto-discovery. Use separate batches and `--config` if the test setup has different Vite aliases or Vue compiler options. Configure the Vite guard with the registry and source scope for the Vite or Vitest config it runs in.

```sh
pnpm exec vite-vue-explicit-imports check --include-tests --category imports --test-unimport-items .test-unimport-items.json tests
pnpm exec vite-vue-explicit-imports migrate --include-tests --share-test-registry --dry-run src/test
```

```ts
import { check, openSession } from 'vite-vue-explicit-imports'

const session = await openSession({
  srcDirs: ['src', 'tests'],
  includeTests: true,
  testRegistry: { unimportItems: '.test-unimport-items.json', componentsDts: 'test.components.d.ts' },
})
const { report } = check(session, { report: false })
```

After migrating or merging upstream, pass `--report-unknown-components` to `check` to include unresolved template tags missing from the component registry. These are manual findings. Once the legacy registries are removed, run `check --category components --report-unknown-components` for a registry-free scan. Pass custom elements and components with confirmed global registration via `--ignore-components`.

## Audit migration risks

Run the audit before removing the plugins or their registries. It scans test files throughout the project for registry-backed global mocks and Vue Test Utils component overrides. It also checks for nested Git repositories in source directories and looks for AutoImport usage and virtual imports in Vitest setups.

```sh
pnpm exec vite-vue-explicit-imports audit
pnpm exec vite-vue-explicit-imports audit --root ./apps/web --config vite.web.config.mts --format json
pnpm exec vite-vue-explicit-imports audit --imports-dts src/auto-imports.d.ts --components-dts src/components.d.ts --json --fail-on-findings
```

`audit` prints text by default. Use `--format json` or `--json` for findings, source locations, per-kind counts and the most frequently mocked symbols. Findings exit with status 0 by default, or 1 with `--fail-on-findings`. Invalid arguments, missing explicitly requested files and configuration parse errors exit with status 2.

The JSON output is the agent preflight contract:

- `tasks` — grouped work items. Test global mocks and component overrides are aggregated by symbol and proven module with `affectedFiles`, call `locations`, `suggestedAction: 'review-module-mock' | 'review-global-stub'` and `verification`. Entry, style, directive, resolver, config and nested-repo tasks share the same shape.
- `preflight.directives` — high-frequency global directives with `occurrences`, `files` and `recommendGlobal`, for choosing one application-level registration over per-file imports.
- `preflight.entries` — every application entry (`html`, `convention`, `create-app`) with the UI `styles` it loads and its `uses`/`components`/`directives` registrations, plus `gaps` where entries diverge (for example a `src/dev/*-main.ts` entry missing `app.use(ElLoading)`).
- `preflight.tests`, `preflight.nestedRepos`, `preflight.manualDecisions` — test scope, Git ownership and decisions such as unconfirmed resolver side effects or dynamic config.
- `configReferences` — static references from ESLint, `.oxlintrc.json`, tsconfig, Vite/Vitest configs and package scripts to generated files, with `removableSafely`, `manualReview`, the source `line` for code references and `jsonPath` for JSON references. A package script that consumes the generated file (reads, copies, lints, passes it as an argument or regenerates it) is a deletion-blocking consumer and becomes a `manual-review` item; a script that only asserts the file is absent (for example a build check) is advisory and does not protect it. Scripts are never edited automatically.

The audit reads project files without executing config modules or writing a report. Alias and plugin detection uses static evidence, so review findings against computed or shared configurations. The output lists the loaded registries. Generate missing registries before relying on the mock and component-override counts.

```ts
import { auditProject } from 'vite-vue-explicit-imports'
import type { AuditReport } from 'vite-vue-explicit-imports'

const audit: AuditReport = auditProject({ root: './apps/web', config: 'vite.web.config.mts' })
```

## Configuration dependency graph

```ts
import { discoverConfigDependencies } from 'vite-vue-explicit-imports'

const graph = discoverConfigDependencies({ root: '.', config: 'vite.web.config.mts' })
```

The graph analyzes Vite, Vitest, shared configuration, ESLint, `.oxlintrc.json`, TypeScript and package manifests without executing configuration code. Scripts that only assert a generated file is absent (for example a build check) are listed in `scriptReferences` and do not block deletion. Scripts that consume the file (read, copy, lint, pass as an argument or regenerate it) are `script-consumer` consumers: the generated file is kept and the script requires manual review. Plugin entries include their static options, capabilities, and source spans. Generated files list the configurations that generate or consume them. `safeToDelete` from static discovery requires an existing, empty in-project file, no active generators, and no unhandled consumers or configuration uncertainty. The lifecycle separately evaluates which files become eligible after planned plugin and consumer edits. TypeScript glob coverage drops a deleted file automatically. Verify the resulting project with typecheck after removing generated declarations. Review `manualReview` before editing dynamic or shared configuration.

## Plan, migrate, verify, and finalize

Use `plan` to identify the targeted plugins, findings and cleanup work. Run `migrate` on reviewed batches, then use `verify` and `finalize` for plugin exit. The lifecycle commands support `--json`, `--category`, and `--capabilities`. Select either categories or capabilities. With neither flag, the lifecycle targets all detected capabilities. It scans project sources and tests. Generated declarations and ESLint globals are included when their generating capabilities are targeted. A plugin stays in place while it still serves an unselected source capability.

`--capabilities` accepts `script-imports`, `template-components`, `template-directives`, `resolver-side-effects`, `generated-type-declarations` and `generated-eslint-globals`. The first three correspond to the `imports`, `components` and `directives` categories.

```sh
pnpm exec vite-vue-explicit-imports plan --category imports
pnpm exec vite-vue-explicit-imports migrate --category imports --dry-run src
pnpm exec vite-vue-explicit-imports migrate --category imports src
pnpm exec vite-vue-explicit-imports verify --category imports --verify-cmd 'pnpm run typecheck' --verify-cmd 'pnpm run build'
pnpm exec vite-vue-explicit-imports finalize --dry-run --category imports
pnpm exec vite-vue-explicit-imports finalize --apply --category imports --verify-cmd 'pnpm run typecheck' --verify-cmd 'pnpm run build'
```

- `plan` prints proposed diffs and deletions, retained and unresolved plugins, blockers, and items for manual review. Every blocker and manual-review item carries `file`/`files`, `reason`, `owner` (`agent`/`developer`/`tool`) and `nextStep`, so an agent can open the file and act without re-deriving the decision. Statuses are `ready`, `already-clean`, `manual-review`, and `blocked`. Plans always include tests and publish `sourceScope`, `testScope`, a structured `preflight` (skipped tests, nested Git repositories, manual decisions, high-frequency directives and application-entry style/registration gaps), and `completeness` that separates command success from migration completion. Discovered application entries outside `--src-dirs` emit an `out-of-scope-entries` blocker until `--src-dirs` covers them, preventing `verify` and `finalize --apply` from exiting early. Use `--detailed` with `--json` to include full `before`/`after` file payloads. The command exits `0` when it produces a plan, or `2` on an argument or fatal error. With `--fail-on-incomplete` it exits `1` while the plan is blocked, needs review, or misses scope.
- `verify` checks scan completeness, remaining findings, audit risks, and config dependencies, then applies the proposed cleanup to a temporary copy and runs verification commands sequentially (auto-discovering non-mutating `typecheck`, `lintcheck`, `test:unit`, and `build` scripts from `package.json`, or using explicit `--verify-cmd` commands). It also verifies that deleted files are absent, removed legacy plugins do not reappear, no unresolved template usages remain, and verification commands do not regenerate deleted files. It exits `0` for `ready` or `already-clean`, `1` for `blocked` or `manual-review`, and `2` on an argument or fatal error. `--fail-on-incomplete` also fails a `ready` result whose `completeness` is not `completed`.
- `finalize` defaults to a read-only preview. With `--apply`, it runs isolated verification before changing the project, rolls back if a write or deletion fails, and reports `completed` (or `already-clean` when nothing remains to clean). The result carries `applyState`: `none` (nothing applied), `partial` (safe cleanup applied but manual items or blockers remain, never reported as target 2 complete) or `complete`. A partial apply keeps `completeness.status: incomplete`; `--fail-on-incomplete` exits `1` for previews and plans that are still incomplete. Removing a legacy plugin or its dependency, deleting non-empty generated declarations, and cleanup that depends on TypeScript glob coverage require isolated verification. The command exits `0` for a successful preview or an apply with status `completed` or `already-clean`. All other apply statuses, including `manual-review` and `blocked`, exit `1`. Argument and fatal errors exit `2`. `--dry-run` and `--apply` are mutually exclusive. `--fail-on-incomplete` makes a preview exit `1` unless `completeness` is `completed`.

Static top-level functional configs (`export default defineConfig(({ mode }) => ({ plugins: [...] }))` and `mergeConfig(...)`) are supported for plugin cleanup without touching unrelated plugins such as `Vue()`, `VueRouter()`, `VueI18nPlugin()`, or `UnoCSS()`. Full-theme CSS/SCSS imports for Element Plus and Ant Design Vue are detected automatically; otherwise pass `--external-styles element-plus` or `--external-styles ant-design-vue` after confirming resolver side effects are covered. Branched/conditional dynamic configs, inline plugin loading, unknown resolvers, shared configs outside the project, files inside nested Git repositories (unless opted in with `--allow-nested-repos`), and generated files with unresolved consumers require manual review. Computed ESLint paths, YAML references and a TypeScript config whose final `files` entry would be removed without a local `include` or project references are also reviewed manually. A package dependency in a parent workspace manifest remains with its owner. The temporary copy isolates project files and links installed dependencies through `node_modules`. Commands run outside an operating-system sandbox with the caller’s permissions and can write to external paths or linked dependencies. Use trusted project-local commands.

Infrastructure cleanup requires a build and, for TypeScript projects, a typecheck. This applies to auto-discovered and explicit commands. Missing gates produce `verification-incomplete` and block apply. Explicit commands can be classified with `--verify-cmd 'build=./scripts/compile-app'` or `--verify-cmd 'typecheck=./scripts/check-types'`. The API accepts `{ command, gates }` entries in `verifyCommands`. Reports show `coverage` and `missingGates`. Use `--allow-incomplete-verification` only when accepting specific missing gates. The result retains the missing gates and records the waiver in `verificationWaiver`.

The plan and dry-run list a writable project-local pnpm lockfile as pending. Dependency removal computes the actual edit offline in the temporary copy, with scripts disabled. A frozen lockfile check must pass before the manifest and lockfile are applied together. An external, unsupported or unrefreshable lockfile leaves cleanup unapplied with `lockfile-update-required` for manual review.

`already-clean` means no legacy auto-import infrastructure remains. The lifecycle still checks for unresolved components and directives without a registry. Keep the project’s TypeScript or Vue typecheck, ESLint, builds and tests running to catch regressions. `completed` means planned cleanup was applied after verification under the reported gate policy. Check `missingGates` and any waiver before treating it as full verification.

The repository acceptance suite uses real Vite and Vue compilation, TypeScript and SSR to test explicit imports and cleanup. Element Plus and the legacy plugins are lightweight fixtures. Verify ElementPlusResolver styles and runtime behavior in the actual target project.

The public API exposes `planMigration(options)`, `verifyMigration(options)`, `finalizeMigration(options)`, `discoverVerificationPlan(root, workspaceRoot)` and the command-only `discoverVerificationCommands(root, workspaceRoot)`.

Automatic theme coverage requires a static dependency chain in every app entry. Module scripts and stylesheets in the same HTML file count as one entry. Static HTML pages without either kind of declaration are excluded. Projects without root HTML files check each conventional `src/main.*` or `src/index.*` entry separately. For coverage that cannot be established statically, confirm it with `--external-styles`.

Global Vue registrations are scoped to mounted apps and exported SSR apps reachable from application entries. A template shared across apps, or without a provable app root, uses the intersection of their registrations.

Lifecycle scans use the Vue plugin's `isCustomElement` compiler option. Inline rules can be read statically. Imported options or spreads can be resolved by loading the Vite configuration in a temporary copy. If the rule remains unresolved, a diagnostic marks the template scan partial and blocks cleanup.

## Vite plugin

```ts
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { explicitImports } from 'vite-vue-explicit-imports/vite'

export default defineConfig({
  plugins: [
    explicitImports({ mode: { imports: 'strict', components: 'warn', directives: 'off' } }),
    vue(),
  ],
})
```

- `off` skips that category.
- `warn` reports each finding once per unchanged file. This is the default for each category.
- `strict` fails a transform when the category has a finding.

The plugin reads sources from disk, so earlier transforms cannot hide implicit imports. It writes a report for the files Vite visits. Use `check` for a full inventory. Diagnostics in the report are updated when a file is transformed or deleted. Any enabled category makes diagnostics visible in the Vite log, including warnings in a strict-only build. When any category is strict, source syntax and template compile errors fail the transform. Set `report: false` to skip report output.

| Option | Meaning |
| --- | --- |
| `mode` | One mode for all categories or a per-category map. |
| `root` | Project directory. Defaults to the Vite root in plugin use or the current directory in the CLI. |
| `srcDirs` | Scan roots. Defaults to `['src']` when present and `['.']` otherwise. |
| `includeTests` | Include unit test files and directories in the scan. Defaults to `false`. |
| `exclude` | Extra globs alongside dependency, build, config, declaration and test exclusions. |
| `alias` | Explicit local path aliases, such as `{ '@': 'src' }`. These override discovered aliases with the same key. |
| `unimportItems`, `importsDts`, `componentsDts` | Registry paths relative to the root. Explicit paths take priority over discovery. An explicit unimport dump takes priority over an explicit imports declaration. |
| `packageSpecifiers` | Package specifier overrides. Defaults include `element-plus/es` → `element-plus` and `ant-design-vue/es` → `ant-design-vue`. |
| `ignoreImports`, `ignoreComponents`, `ignoreDirectives` | Intentional globals to exclude from migration. |
| `externalStyles` | Package names, module paths or project-relative source prefixes whose resolver effects are covered. |
| `isCustomElement` | Vue compiler predicate for custom elements. Defaults to the resolved `@vitejs/plugin-vue` setting when available. |
| `report` | Boolean or report path relative to the root. |

## Keep resolver styles

Local project SFCs, `vue`, and `vue-router` components and directives migrate automatically without `--external-styles`. For Element Plus and Ant Design Vue, full-theme CSS/SCSS entry imports (such as `element-plus/dist/index.css` or `element-plus/theme-chalk/src/index.scss`) are detected automatically; when a project relies on on-demand resolver style injection instead, those components and directives stay manual until you confirm style coverage with `--external-styles element-plus` or `--external-styles ant-design-vue`. Regular auto-imports for local utilities and type-only imports remain eligible for automatic migration.

## Before and after

This example assumes `element-plus` and `vue-router` were confirmed with `--external-styles`.

```diff
 <script setup lang="ts">
+import { ref } from 'vue'
+import { definePage } from 'vue-router/experimental'
+import { RouterLink, RouterView } from 'vue-router'
+import { ElButton } from 'element-plus'
+
 definePage({ name: 'home' })
 const count = ref(0)
 </script>

 <template>
   <ElButton @click="count++">{{ count }}</ElButton>
   <RouterLink to="/">Home</RouterLink>
   <RouterView />
 </template>
```

If Element Plus `v-loading` is intentionally global, register it once with `import { ElLoading } from 'element-plus'` and `app.use(ElLoading)` in `src/main.ts`. Configure `ignoreDirectives: ['loading']` or pass `--ignore-directives loading`.

## Real-World Pitfalls

- **Vitest and Vite import different globals.** Compare AutoImport options in `vitest.config.*` and `vite.config.*`. Replace `vi.stubGlobal` and `globalThis` assignments with `vi.mock(...)` against the actual imported module. Move Vue Test Utils overrides from `global.components` to `global.stubs`. If imports now reach `vue-router/auto-routes`, load the route plugin in Vitest or configure a resolvable alias or stub. [Vitest module mocks](https://vitest.dev/guide/mocking/modules.html) · [Vue Test Utils mounting options](https://test-utils.vuejs.org/api/#global)
- **A whole-object `v-model` reassigns a reactive constant.** Explicitly importing `reactive` lets Vue classify `const form = reactive(...)` as `SETUP_REACTIVE_CONST`. A whole-object `v-model="form"` may then produce `ILLEGAL_REASSIGNMENT` in Vite or Rolldown. Bind individual fields, handle the update by mutating the existing object, or use a `ref` if replacing the entire value is intentional.
- **UI stubs need the public API used by composite components.** If an explicit `ElInputNumber` import triggers a null access on mount, check whether the global `ElInputStub` exposes its input ref with `expose({ input })` and provides the expected input element.
- **A source directory belongs to a nested Git repository.** Review its skipped files and target its root explicitly if it belongs in the batch. Handle commits and parent references in their owning repositories.

## Complete acceptance example

A full migration on a real project, with the checks an agent must perform:

```sh
# 1. Baseline and preflight (keep the legacy plugins installed)
git status --short
pnpm exec vite-vue-explicit-imports audit --json > /tmp/audit-before.json
pnpm exec vite-vue-explicit-imports check --no-report --json src > /tmp/check-before.json

# Inspect tasks[] and preflight: test scope, entries/gaps, directives, nested repos, config refs.

# 2. Deterministic batches (source, then tests)
pnpm exec vite-vue-explicit-imports migrate --dry-run src/pages src/components
pnpm exec vite-vue-explicit-imports migrate src/pages src/components
pnpm exec vite-vue-explicit-imports migrate --include-tests --share-test-registry src tests
pnpm exec eslint --fix src tests      # import ordering and project-mandated template casing
pnpm exec oxlint --fix src tests

# 3. Fix every remaining task by kind (test-global-mock, high-frequency-directive,
#    entry-coverage, generated-file-reference, ...), then verify:

# 4. Project verification and idempotency
pnpm run typecheck
pnpm run lint
pnpm run test:unit
pnpm run build                        # per entry when the project has multiple HTML entries
pnpm exec vite-vue-explicit-imports check --include-tests --share-test-registry --fail-on-incomplete
pnpm exec vite-vue-explicit-imports migrate --include-tests --share-test-registry --dry-run --fail-on-incomplete

# 5. Capability exit
pnpm exec vite-vue-explicit-imports plan --capabilities script-imports,template-components --fail-on-incomplete
pnpm exec vite-vue-explicit-imports verify --capabilities script-imports,template-components   --verify-cmd 'typecheck=pnpm run typecheck' --verify-cmd 'lint=pnpm run lint'   --verify-cmd 'test=pnpm run test:unit' --verify-cmd 'build=pnpm run build'
pnpm exec vite-vue-explicit-imports finalize --apply --capabilities script-imports,template-components   --verify-cmd 'typecheck=pnpm run typecheck' --verify-cmd 'lint=pnpm run lint'   --verify-cmd 'test=pnpm run test:unit' --verify-cmd 'build=pnpm run build'
```

Acceptance means all of the following, not only exit code 0:

- `check` reports `completeness.status: completed` with the intended test scope; the repeated
  `migrate` dry run reports no changes.
- No source or test relies on auto-imported values, components or directives.
- The project's real typecheck, ESLint/Oxlint, unit tests and every production entry build pass.
- `unplugin-auto-import`/`unplugin-vue-components`, their registries and every config consumer
  (`eslint.config.*`, `.oxlintrc.json`, `tsconfig*.json`, package scripts) are updated or removed.
- A dirty nested repository (for example `src/commons`) has its own commit and the parent pointer
  is updated separately; no host-only alias was written inside it.
- No unrelated business assertion, deploy file, CI script or template comment changed.

A `finalize --apply` result with `status: manual-review`, `applied: true` and
`applyState: 'partial'` is a safe partial cleanup, not a finished migration. Read each remaining
`manualReview` item's `owner` and `nextStep`, resolve it, and repeat from `plan`; use
`--allow-incomplete-verification` only with a recorded, reviewed reason.

## Remove the legacy plugins

Use the initial `check` counts as a baseline. Migrate and verify one directory at a time, then promote each clean category to `strict`. After a full clean scan, run `plan`, verify the proposed cleanup with your build, typecheck and tests, and then apply it with `finalize --apply`. Resolve any retained plugins, registries or manifest entries listed for manual review.

[MIT](LICENSE)
