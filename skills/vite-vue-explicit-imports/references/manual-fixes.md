# Manual fixes and real migration cases

Use this reference after `migrate` has applied every deterministic edit. Work from the JSON
contracts (`findings[].conflict`, `tasks[]`, `configReferences`, `preflight`) instead of scanning
diffs by eye. Every change stays inside the task's `affectedFiles`.

## Guardrails

- Do not edit unrelated assertions, fixtures or business logic to force tests green.
- Do not commit nested repository changes (for example `src/commons`) from the host repository.
  Commit inside the owning repository, then update the parent pointer.
- Do not rewrite `<template>` tags or PascalCase component names with regex. If the project's
  ESLint requires `vue/component-name-in-template-casing`, run the project's `eslint --fix`.
- Do not touch unrelated deploy config, CI scripts, lockfiles or template comments.
- Never guess a module source. `sourceResolution: 'unresolved'` means inspect `candidates` (or ask)
  before writing an import.

## Component import gaps (the 10 real cases)

### 1. Same-source `import type` (ImageVideoPreview, XhsCoverResult)

`migrate` promotes a same-source type-only binding when the template needs a runtime value.
It resolves relative paths and aliases through `Project.sameFile`, so `./components` and
`@/components/...` that point at the same file are treated as one module.

```ts
// before
import type BaseImageView from './BaseImageView.vue'
import type { XhsCoverResultItem } from './components'

// after
import BaseImageView from './BaseImageView.vue'
import { XhsCoverResultItem } from './components'
```

Mixed declarations keep unrelated specifiers type-only (valid under `verbatimModuleSyntax`):

```ts
import type { BaseImageView, OtherType } from './components'
// becomes
import { BaseImageView, type OtherType } from './components'
```

Inline type specifiers lose only the needed modifier:

```ts
import { type BaseImageView, OtherValue } from './components'
// becomes
import { BaseImageView, OtherValue } from './components'
```

If a type import is not auto-promoted, re-run `check` and read the finding: a blocked style gate
or unresolved metadata keeps it manual on purpose. Do not hand-convert it before that gate passes.

### 2. Type/component same-name conflicts (CreativeCanvasNode, LiveCutContentScore, ImageGenerationInput)

The tool keeps `fixable: false` and attaches `conflict` to the finding:

```json
{
  "kind": "component",
  "name": "CreativeCanvasNode",
  "fixable": false,
  "conflict": {
    "kind": "type-import",
    "local": "CreativeCanvasNode",
    "from": "./types",
    "sameModule": false,
    "alias": "CreativeCanvasNodeType"
  }
}
```

Fix by keeping the template component name and aliasing the type binding:

```ts
// before
import type { CreativeCanvasNode } from './types'
// after
import type { CreativeCanvasNode as CreativeCanvasNodeType } from './types'
import CreativeCanvasNode from './CreativeCanvasNode.vue'
```

Use the same pattern for a local `interface LiveCutContentScore`/`type ImageGenerationInput`
(`conflict.kind: 'type-declaration'`) and for `value-binding` conflicts. Update every type
annotation and exported type that referenced the old name in the affected file. Do not rename the
component tag.

### 3. Element Plus registry gaps (ElTreeSelect ×2, ElTree, ElOptionGroup)

When `components.d.ts` misses an Element Plus component, the registry is completed from the
installed package if the project has evidence (`element-plus` dependency, `ElementPlusResolver`
configuration or an existing Element Plus mapping) **and** the package declaration exports the
name. The finding then carries the normal import suggestion, still gated by style coverage.

```sh
pnpm exec vite-vue-explicit-imports migrate --external-styles element-plus \
  src/components/content-library/UploadToLibrary.vue \
  src/components/taxonomies/TaxonomiesCategoryTreeSelect.vue \
  src/components/filters/TreePopover.vue \
  src/components/taxonomies/TaxonomiesLabelSelect.vue
```

Without `--external-styles` (or an equivalent full-theme import in every entry) the finding stays
manual with the resolver-side-effect reason. Confirm `element-plus/dist/index.css` or
`theme-chalk` full import in every application entry before passing the flag.

### 4. Nested repository path ownership (`src/commons`)

Inside a nested repository, imports must stay relative so the submodule keeps working in other
hosts. `migrate` never writes host aliases there.

```ts
// inside src/commons, before
import { insightPlatformMenus } from '@/commons/menus/menus'
// after
import { insightPlatformMenus } from './menus'
```

An import from a nested repo to a host-only module (`@/stores/usePortalStore`) is reported as
`fixable: false` with a cross-repository reason. Move the shared code into the owning repository or
expose it as an explicit package dependency; do not inject the host alias. If the batch includes
the nested repo, pass `--allow-nested-repos <its exact root>` and commit separately.

## Test global mocks & VTU component stubs (semantic repair, no generic mock generator)

`audit --json` detects global mocks (`vi.stubGlobal`, `globalThis`/`window`/`global` assignments,
`vi.spyOn(globalThis, ...)`, `Object.assign(globalThis|window|global, ...)`) and Vue Test Utils
`global.components` overrides (both per-spec `mount(..., { global: { components } })` and Vitest
`setupFiles` assignments/spreads such as `config.global.components = { ...UI_COMPONENT_STUBS }`).
It groups them into `tasks[kind=test-global-mock]` and `tasks[kind=test-global-component]` by
`symbol` + proven `module`.

Do **not** run a generic mock-generation script. Every test mock encodes a specific contract with
the unit under test and must be repaired semantically while keeping all real business assertions
untouched.

### 1. Replacing global composable/function mocks (`test-global-mock`)

```json
{
  "kind": "test-global-mock",
  "symbol": "useRoute",
  "module": "vue-router",
  "sourceResolution": "resolved",
  "autoFixable": false,
  "affectedFiles": ["src/pages/__tests__/history.spec.ts"],
  "suggestedAction": "review-module-mock",
  "verification": ["run-affected-tests"]
}
```

Choose the narrowest replacement that preserves the module's real export shape and test intent:

- **Partial module mock (preserves unrelated exports from the same module):**

```ts
// before
vi.stubGlobal('useRoute', vi.fn(() => ({ query: {} })))

// after
const mockUseRoute = vi.hoisted(() => vi.fn(() => ({ query: {} })))
vi.mock('vue-router', async importOriginal => ({
  ...await importOriginal<typeof import('vue-router')>(),
  useRoute: mockUseRoute,
}))
```

- **Per-test return value overrides:** hoist a shared spy via `vi.hoisted(...)` (or import the mocked
  function and call `vi.mocked(useRoute).mockReturnValue(...)` in `beforeEach` / individual tests)
  instead of mutating `window.useRoute = ...` or `global.useRoute = ...`.
- **Spying on real implementations:** replace `vi.spyOn(globalThis, 'useFoo')` with
  `import * as fooMod from '@/composables/foo'` + `vi.spyOn(fooMod, 'useFoo')` (or `vi.mock` when
  the ESM namespace is non-configurable).
- **Bulk `Object.assign(window, { ... })` / `globalThis` setup:** split by proven source module
  (each module gets its own `vi.mock(...)` or real import/DI), never blindly forwarding every key to
  one fake module.
- **Unresolved sources:** when `sourceResolution` is `'unresolved'` and `candidates` lists several
  modules, inspect the test's and SUT's real imports. If the module still cannot be proven, keep an
  explicit import or ask — never guess from a name prefix.
- **Keep imports & mocks aligned:** `vi.mock('<specifier>', ...)` must match the resolved module
  that the SUT actually imports after migration (for example `@/stores/user` vs `./stores/user`
  resolving to the same file, or `element-plus` when the SUT imports `{ ElMessage } from 'element-plus'`).

### 2. Moving VTU `global.components` to `global.stubs` & reviewing `global.directives` (`test-global-component`, `test-global-directive`)

Once SFCs explicitly `import { ElButton } from 'element-plus'`, Vue resolves `ElButton` directly
from the local import binding rather than looking it up in `app.config.globalProperties` /
`global.components`. Overrides registered in `global.components` silently stop intercepting the
component! Similarly, when an auto-imported directive migrates to a per-file local import
(`import { ElLoadingDirective as vLoading } from 'element-plus'`), VTU `global.directives` /
`config.global.directives` stubs no longer intercept it unless the directive is genuinely registered
globally at runtime.

- **Check shared helper blast radius:** when `audit --json` finds a global mock or VTU stub inside
  a Vitest `setupFiles` module or a shared test helper (for example `src/test/helpers.ts`), read
  `task.affectedTestFiles` along with `originalBinding` and `currentBinding` so you run Vitest on
  every importing spec file after updating the helper.

- **In Vitest `setupFiles` (including shared stub maps such as `UI_COMPONENT_STUBS`):**

```ts
// before (src/test/setup.ts)
import { config } from '@vue/test-utils'
import { UI_COMPONENT_STUBS } from './ui-stubs'
config.global.components = { ...UI_COMPONENT_STUBS }

// after (src/test/setup.ts)
import { config } from '@vue/test-utils'
import { UI_COMPONENT_STUBS } from './ui-stubs'
config.global.stubs = { ...config.global.stubs, ...UI_COMPONENT_STUBS }
```

- **In individual test files:**

```ts
// before
mount(Page, { global: { components: { ElDialog: DialogStub } } })

// after
mount(Page, { global: { stubs: { ElDialog: DialogStub } } })
```

- **Check stub public APIs:** when a composite component accesses a ref on a stubbed child (for
  example `ElInputNumber` reading `inputRef.value.input`), update the stub to expose that expected
  ref/slot/emit rather than weakening assertions in the test.

### 3. Batched verification & preserving real business assertions

- Group affected test files by module/feature (typically 3–10 files per batch) and run Vitest on
  each batch immediately after editing: `pnpm vitest run <batch-files>`.
- **Never delete, weaken, or `skip` real business assertions** to get a green run. If an assertion
  fails after switching from a global stub to `vi.mock` or `global.stubs`, inspect why the contract
  diverged (missing named export, missing `expose(...)`, wrong mock reset timing, or unmocked
  sibling composable) and fix the mock/stub contract instead.

## ESLint, Oxlint and other generated-file consumers

`configReferences` lists every static reference to `auto-imports.d.ts`, `components.d.ts`,
`.eslintrc-auto-import.json` and custom outputs:

- `removableSafely: true` — a static array entry (`ignorePatterns`, `extends`). The cleanup can
  remove it when the generated file is deleted.
- `manualReview: true` — overrides, computed paths, script references. Update the entry before
  deleting the file. `tasks[kind=generated-file-reference]` names the config and target.

```jsonc
// .eslintrc.json
{ "extends": ["./node_modules/.eslintrc-auto-import.json"] } // remove after the file is deleted
```

```jsonc
// .oxlintrc.json
{
  "ignorePatterns": ["auto-imports.d.ts"],          // removable when the file is deleted
  "overrides": [{ "files": ["components.d.ts"] }]   // review the override first
}
```

Package scripts that consume generated files (read, copy, lint, pass as an argument, or
regenerate them) are `kind: 'script'` consumers: the generated file is kept and the item becomes
`manual-review`. Update the script first, then re-run `plan`. A script that only asserts the
generated file is absent (for example `if (fs.existsSync('auto-imports.d.ts')) process.exit(1)`)
is advisory and does not protect the file. Scripts are never edited automatically — check the
script's purpose before changing it.

`tsconfig` `files`/`include`/`types` entries are removed with the generated file; a config whose
final `files` entry would disappear needs an explicit `include` first. Keep computed ESLint paths
and YAML references for manual review.

## Multi-entry, Element Plus styles and deterministic directive migration (`v-loading` & custom directives)

`preflight.entries.discovered` includes HTML/multi-page entries, `src/{main,index}.*`, and any
file under `src/` that calls `createApp`/`createSSRApp` (for example
`src/dev/image-editor-offline-main.ts`). `preflight.entries.gaps` and
`tasks[kind=style-coverage|entry-coverage]` list entries that diverge.

How `migrate` handles directives deterministically:

1. **Verified source only:** directive module sources come strictly from `GlobalDirectives`,
   resolver mappings, or existing `app.directive` registrations — never guessed by directive name.
   `GlobalDirectives` type declarations are **never** treated as proof of runtime registration.
2. **Local explicit import by default:** without `--global-directives`, `migrate` preserves original
   per-file scope and inserts `import { ElLoadingDirective as vLoading } from 'element-plus'` (or
   the verified local/custom directive import) in each file using the directive. It never
   auto-expands scope based on usage frequency.
3. **Explicit opt-in global registration (`--global-directives <list>`):** when you or the user
   explicitly choose to register a public directive at the application level (for example
   `migrate --global-directives loading`), `migrate` verifies all 7 preconditions — single
   unambiguous app instance per entry, all entries discovered, no conflicting same-name bindings,
   unconditional pre-`mount` registration timing, standalone `GlobalDirectives` typing, style
   side-effect coverage, and test setup `config.global.directives` coverage — then inserts the
   explicit import and `app.directive('<name>', ...)` in every entry plus `src/global-directives.d.ts`:

   ```ts
   // inserted into src/main.ts and every other entry (e.g. src/dev/*-main.ts)
   import { ElLoadingDirective } from 'element-plus'
   app.directive('loading', ElLoadingDirective)
   ```

   `check` recognizes real `app.directive` / `app.use` registrations automatically — do **not** add
   `--ignore-directives loading` to mask unmigrated directives.
4. **Preserved local & conflicting custom directives:** component-local `const vLoading = ...`
   bindings stay untouched; an existing conflicting `app.directive('loading', customImpl)` is never
   overwritten and is emitted as a manual finding for review.
5. **Safe fallback:** if an explicitly selected directive fails any safety precondition (for example
   conditional/multi-instance `createApp`, an SSR helper, or unconfirmed Vitest `setupFiles`
   directive coverage), `migrate` falls back to per-file local directive imports (or a manual
   finding when styles/source/Git boundary are unresolved).
6. **Verify production builds** per entry and spot-check directive behavior at runtime.

`RouterLink`/`RouterView` import from `vue-router`; `definePage` imports from
`vue-router/experimental`. Preserve registry overrides such as a local `ElMessage` wrapper.

## Plugin exit review

- **Partial scan.** Fix diagnostics for compiler errors, unsupported SFC blocks, unresolved Vue
  metadata and local regex/resolver alias fallbacks before teardown.
- **Dynamic Vite or Vitest config.** Trace computed arrays, inline module loading, object spreads
  and shared helpers before removing calls or dependencies.
- **Generated declarations and ESLint globals.** Check other generators and explicit references
  before deleting an artifact, including an empty file. Review computed ESLint reads and YAML
  references manually.
- **Partial capability exit.** Keep `unplugin-vue-components` while directives still use it.
- **Git or workspace boundary.** Resolve ownership before opting in to edits. Leave parent
  workspace manifests to their owners.
- **Native dependency uninstall.** `finalize --apply` intentionally does not edit `package.json` or
  lockfiles. After applying config/artifact cleanup, run the exact native command reported in
  `dependencyRemovals[].command` (e.g. `pnpm remove unplugin-auto-import unplugin-vue-components`),
  then re-run `plan` to confirm `status: 'already-clean'` and `stages.infrastructureCleanup: 'completed'`.
- **Real project verification.** `stages.projectVerification` is always `'not-run'`. Execute the
  project's real `typecheck`, `lint`, `test`, and `build` commands in the actual workspace or a
  clean Git worktree before claiming acceptance.
