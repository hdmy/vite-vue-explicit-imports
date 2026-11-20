# vite-vue-explicit-imports

Give a Vite and Vue 3 project explicit imports for the composables, types, components and directives it currently auto-imports.

With coding agents, syntactic sugar is no longer worth trading explicitness for. Explicit imports show where a symbol comes from, including local overrides. They also let you remove `unplugin-auto-import` and `unplugin-vue-components` once migration is complete. Inspired by [antfu/nuxt-explicit-imports](https://github.com/antfu/nuxt-explicit-imports).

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

Keep the legacy plugins and registry files while migrating. The CLI discovers `.unimport-items.json` or `auto-imports.d.ts`, and `components.d.ts`. It also looks for these declarations and prefixed variants such as `src/web.components.d.ts` under `src/`.

On CI and clean checkouts, generate or commit the registries before running `check`, `migrate` or a `strict` build. A missing registry for an enabled category fails the scan. Use `--category imports` for projects that only use auto-imports, or set `mode: { imports: 'strict', components: 'off', directives: 'off' }` in Vite. Pass `--config vite.web.config.mts` when the project uses a non-default Vite config.

```sh
pnpm exec vite-vue-explicit-imports check
pnpm exec vite-vue-explicit-imports check --no-report --json
pnpm exec vite-vue-explicit-imports migrate --dry-run src/pages
pnpm exec vite-vue-explicit-imports migrate src/pages
pnpm exec vite-vue-explicit-imports check src/pages
```

Both commands accept file, directory and quoted glob filters relative to the root. `check` prints findings and counts per category and directory. Its exit code is 1 when findings remain and 0 when clean. CLI errors use exit code 2. `migrate` lists changes and manual findings. A successful invocation exits 0.

Shared flags include `--root <dir>`, `--config <file>`, `--category <list>`, `--imports-dts <file>`, `--components-dts <file>`, `--unimport-items <file>`, `--ignore-imports <list>`, `--ignore-components <list>`, `--ignore-directives <list>`, `--include-tests`, `--external-styles <list>`, `--exclude <list>` and `--json`. List flags accept comma-separated or repeated values. Configure brace-expansion globs through the JavaScript `exclude` option.

`check` writes `.explicit-imports-report.json` at the project root. Override it with `--report <path>` or disable it with `--no-report`. `migrate --dry-run` writes no source changes or report. Config loading is best effort. If it fails, CLI alias resolution uses project tsconfigs and explicit options.

## Include unit tests

`check` and `migrate` skip `*.test.*`, `*.spec.*` and `test/`, `tests/` or `__tests__/` directories by default. Pass `--include-tests` or set `includeTests: true` in `openSession` or `explicitImports` to include those files under the configured source directories. Generated folders, declaration files, E2E directories and explicit `--exclude` patterns stay excluded.

```sh
pnpm exec vite-vue-explicit-imports check --include-tests src
pnpm exec vite-vue-explicit-imports migrate --include-tests --dry-run src/test
```

```ts
import { check, openSession } from 'vite-vue-explicit-imports'

const session = await openSession({ srcDirs: ['src', 'tests'], includeTests: true })
const { report } = check(session, { report: false })
```

## Audit migration risks

Run the audit before removing the plugins or their registries. It scans test files throughout the project for registry-backed global mocks and Vue Test Utils component overrides. It also checks for nested Git repositories in source directories and looks for AutoImport usage and virtual imports in Vitest setups.

```sh
pnpm exec vite-vue-explicit-imports audit
pnpm exec vite-vue-explicit-imports audit --root ./apps/web --config vite.web.config.mts --format json
pnpm exec vite-vue-explicit-imports audit --imports-dts src/auto-imports.d.ts --components-dts src/components.d.ts --json --fail-on-findings
```

`audit` prints text by default. Use `--format json` or `--json` for findings, source locations, per-kind counts and the most frequently mocked symbols. Findings exit with status 0 by default, or 1 with `--fail-on-findings`. Invalid arguments, missing explicitly requested files and configuration parse errors exit with status 2.

The audit reads project files without executing config modules or writing a report. Alias and plugin detection uses static evidence, so review findings against computed or shared configurations. The output lists the loaded registries. Generate missing registries before relying on the mock and component-override counts.

```ts
import { auditProject } from 'vite-vue-explicit-imports'
import type { AuditReport } from 'vite-vue-explicit-imports'

const audit: AuditReport = auditProject({ root: './apps/web', config: 'vite.web.config.mts' })
```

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

The plugin reads sources from disk, so earlier transforms cannot hide implicit imports. It writes a report for the files Vite visits. Use `check` for a full inventory. Set `report: false` to skip report output.

| Option | Meaning |
| --- | --- |
| `mode` | One mode for all categories or a per-category map. |
| `root` | Project directory. Defaults to the Vite root in plugin use or the current directory in the CLI. |
| `srcDirs` | Scan roots. Defaults to `['src']` when present and `['.']` otherwise. |
| `includeTests` | Include unit test files and directories in the scan. Defaults to `false`. |
| `exclude` | Extra globs alongside dependency, build, config, declaration and test exclusions. |
| `alias` | Explicit local path aliases, such as `{ '@': 'src' }`. These override discovered aliases with the same key. |
| `unimportItems`, `importsDts`, `componentsDts` | Registry paths relative to the root. A discovered or explicit unimport dump takes priority over the imports declaration. |
| `packageSpecifiers` | Package specifier overrides. Defaults include `element-plus/es` → `element-plus` and `ant-design-vue/es` → `ant-design-vue`. |
| `ignoreImports`, `ignoreComponents`, `ignoreDirectives` | Intentional globals to exclude from migration. |
| `externalStyles` | UI packages whose styles are already supplied in every entry point. Runtime findings for Element Plus and Ant Design Vue require this confirmation before auto-migration. |
| `report` | Boolean or report path relative to the root. |

## Keep resolver styles

Element Plus and Ant Design Vue resolvers can inject CSS alongside runtime imports. Explicit imports bypass that injection. These findings count in checks and `strict` builds and require manual handling by default. Verify that every entry point, including secondary or offline builds, loads the global theme CSS or uses a style plugin such as `unplugin-element-plus`. Then opt in with `--external-styles element-plus` on the CLI or `externalStyles: ['element-plus']` in the API. Add `ant-design-vue` separately when its styles are covered. Type-only imports and local overrides remain eligible for automatic migration.

## Before and after

This example assumes Element Plus styles are supplied separately and `element-plus` was opted in.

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
- **A nested source directory is a Git submodule.** Review and commit edits inside the submodule first, then record its updated reference in the parent repository.

## Remove the legacy plugins

Use the initial `check` counts as a baseline. Migrate and verify one directory at a time, then promote each clean category to `strict`. After a full clean scan, remove the auto-import plugin calls from Vite, Vitest and ESLint configuration where applicable. Uninstall `unplugin-auto-import` and `unplugin-vue-components`. Remove the migration guard or disable its categories before deleting the registries. Delete generated `*.auto-imports.d.ts`, `*.components.d.ts`, `.eslintrc-auto-import.json` and `.unimport-items.json` and remove their configuration references. Run your typecheck, tests and build after teardown.

[MIT](LICENSE)
