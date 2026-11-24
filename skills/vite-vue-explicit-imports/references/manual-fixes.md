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

## Test global mocks

`audit --json` groups these into `tasks[kind=test-global-mock]` by `symbol` + proven `module`:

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

Replace global injection with an explicit module mock that keeps the same export shape:

```ts
// before
vi.stubGlobal('useRoute', vi.fn(() => ({ query: {} })))

// after
vi.mock('vue-router', async importOriginal => ({
  ...await importOriginal<typeof import('vue-router')>(),
  useRoute: vi.fn(() => ({ query: {} })),
}))
```

- `globalThis.useModelStore = ...` follows the same rule.
- `vi.stubGlobal('ElButton', Mock)` mocks a component import; import the component explicitly in
  the test and mock its module instead.
- `mount(Component, { global: { components: { ElButton: Mock } } })` must become
  `global: { stubs: { ElButton: Mock } }`.
- When `sourceResolution` is `'unresolved'` and `candidates` lists several modules, inspect the
  test's existing imports. If the module still cannot be proven, keep an explicit import and ask;
  do not guess.
- Update the test's own imports in the same edit; a `vi.mock` for a module that the test never
  imports has no effect.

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

## Multi-entry, Element Plus styles and `v-loading`

`preflight.entries.discovered` includes HTML/multi-page entries, `src/{main,index}.*`, and any
file under `src/` that calls `createApp`/`createSSRApp` (for example
`src/dev/image-editor-offline-main.ts`). `preflight.entries.gaps` and
`tasks[kind=style-coverage|entry-coverage]` list entries that diverge.

Before removing the resolver:

1. Confirm every entry imports the full Element Plus theme (`element-plus/dist/index.css` or
   `theme-chalk`), or pass `--external-styles element-plus` after an equivalent strategy.
2. For a high-frequency directive such as `v-loading` (`tasks[kind=high-frequency-directive]`),
   prefer one application-level registration in every entry over per-file imports:

   ```ts
   // src/main.ts and every other entry (src/dev/*-main.ts, additional HTML entries)
   import { ElLoading } from 'element-plus'
   app.use(ElLoading)
   ```

   Then set `ignoreDirectives: ['loading']` or pass `--ignore-directives loading`.
3. Remove per-file `import { ElLoadingDirective as vLoading }` from files that no longer need it.
4. Verify a production build per entry and spot-check the loading overlay at runtime.

`RouterLink`/`RouterView` import from `vue-router`; `definePage` imports from
`vue-router/experimental`. Preserve registry overrides such as a local `ElMessage` wrapper.

## Plugin exit review

- **Partial scan.** Fix diagnostics for compiler errors, unsupported SFC blocks, unresolved Vue
  metadata and alias fallbacks before verification.
- **Dynamic Vite or Vitest config.** Trace computed arrays, inline module loading, object spreads
  and shared helpers before removing calls or dependencies.
- **Generated declarations and ESLint globals.** Check other generators and explicit references
  before deleting an artifact, including an empty file. Review computed ESLint reads and YAML
  references manually.
- **Partial capability exit.** Keep `unplugin-vue-components` while directives still use it.
- **Git or workspace boundary.** Resolve ownership before opting in to edits. Leave parent
  workspace manifests to their owners.
- **Partial apply.** `finalize --apply` can report `applied: true` with `applyState: 'partial'`
  and `status: 'manual-review'`. The safe cleanup is done, but target 2 is not. Read each remaining
  item's `owner` and `nextStep`, finish it, then re-run `plan` → `verify` → `finalize`.
- **Verification failed or could not be isolated.** Fix command/config/dependency errors and
  re-run the same targeted verification before applying cleanup.
