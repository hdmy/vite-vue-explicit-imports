import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'pathe'
import { afterEach, describe, expect, test } from 'vitest'
import { applyCleanup } from '../src/lifecycle-files'
import {
  analyzeGlobalDirectives,
  auditProject,
  check,
  migrate,
  openSession,
  planMigration,
  Project,
} from '../src/index'

const scratch: string[] = []

function makeProject(files: Record<string, string>, base?: string): string {
  const root = mkdtempSync(resolve(base ?? 'test/.tmp-p5-'))
  scratch.push(root)
  for (const [file, content] of Object.entries(files)) {
    const abs = resolve(root, file)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  return root
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('P0-02: deterministic directive migration (local-explicit default + explicit opt-in global registration)', () => {
  test('defaults to local explicit imports without expanding scope by frequency, and never treats GlobalDirectives as runtime registration', async () => {
    const pages = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [
      `src/pages/Page${i}.vue`,
      '<template><div v-loading="true" /></template>\n',
    ]))
    const root = makeProject({
      'package.json': JSON.stringify({
        type: 'module',
        dependencies: { vue: '^3.5.0', 'element-plus': '^2.9.0' },
      }),
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import 'element-plus/dist/index.css'",
        "import App from './pages/Page0.vue'",
        'const app = createApp(App)',
        "app.mount('#app')",
      ].join('\n') + '\n',
      ...pages,
      'src/components.d.ts': [
        'export {}',
        "declare module 'vue' {",
        '  export interface GlobalDirectives {',
        "    vLoading: typeof import('element-plus/es')['ElLoadingDirective']",
        '  }',
        '}',
      ].join('\n') + '\n',
    })

    const mainBefore = readFileSync(resolve(root, 'src/main.ts'), 'utf8')
    const audit = auditProject({ root })
    expect(audit.preflight.directives).toEqual([
      { name: 'v-loading', occurrences: 6, files: 6, defaultStrategy: 'local-explicit', registeredGlobally: false, module: 'element-plus' },
    ])

    const session = await openSession({ root, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const analysis = analyzeGlobalDirectives(session.project, session.registry)
    expect(analysis.directives).toContainEqual(expect.objectContaining({
      name: 'loading',
      strategy: 'local-explicit',
      requestedGlobal: false,
    }))

    // Default migrate preserves per-file scope (no automatic scope expansion by count)
    const result = migrate(session)
    expect(result.status).toBe('complete')
    expect(result.manual).toEqual([])
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(mainBefore)
    expect(existsSync(resolve(root, 'src/global-directives.d.ts'))).toBe(false)
    for (let i = 0; i < 6; i++) {
      expect(readFileSync(resolve(root, `src/pages/Page${i}.vue`), 'utf8'))
        .toContain("import { ElLoadingDirective as vLoading } from 'element-plus'")
    }
  })

  test('explicitly opted-in Element Plus v-loading registers across multiple entries, composes with entry auto-imports, preserves local bindings, and is dry-run safe and idempotent', async () => {
    const root = makeProject({
      'package.json': JSON.stringify({
        type: 'module',
        dependencies: { vue: '^3.5.0', 'element-plus': '^2.9.0' },
        devDependencies: { vitest: '^4.0.0' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { paths: { '@/*': ['./src/*'] } },
      }),
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'offline.html': '<div id="app"></div><script type="module" src="/src/dev/offline-main.ts"></script>\n',
      'vitest.config.ts': `export default { test: { setupFiles: ['./src/test/setup.ts'] } }\n`,
      'src/test/ui-stubs.ts': `export const UI_DIRECTIVE_STUBS = { loading: {} }\n`,
      'src/test/setup.ts': [
        "import { config } from '@vue/test-utils'",
        "import { UI_DIRECTIVE_STUBS } from './ui-stubs'",
        'config.global.directives = { ...UI_DIRECTIVE_STUBS }',
      ].join('\n') + '\n',
      'src/styles/element.scss': "@use 'element-plus/theme-chalk/src/index.scss';\n",
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import './styles/element.scss'",
        "import App from './App.vue'",
        'const bootCount = ref(0)',
        'const app = createApp(App)',
        "app.mount('#app')",
        'void bootCount',
      ].join('\n') + '\n',
      'src/dev/offline-main.ts': [
        "import { createApp } from 'vue'",
        "import 'element-plus/dist/index.css'",
        "import App from '../App.vue'",
        "createApp(App).mount('#app')",
      ].join('\n') + '\n',
      'src/App.vue': '<template><section v-loading="true">Home</section></template>\n',
      'src/Other.vue': '<script setup lang="ts">\nconst busy = ref(false)\n</script>\n<template><div v-loading="busy" /></template>\n',
      'src/LocalOverride.vue': '<script setup lang="ts">\nconst vLoading = { mounted() {} }\n</script>\n<template><div v-loading="true" /></template>\n',
      'src/App.spec.ts': "import { expect, test } from 'vitest'\ntest('ok', () => expect(true).toBe(true))\n",
      'src/auto-imports.d.ts': "export {}\ndeclare global { const ref: typeof import('vue').ref }\n",
      'src/components.d.ts': [
        'export {}',
        "declare module 'vue' {",
        '  export interface GlobalDirectives {',
        "    vLoading: typeof import('element-plus/es')['ElLoadingDirective']",
        '  }',
        '}',
      ].join('\n') + '\n',
    })

    const mainBefore = readFileSync(resolve(root, 'src/main.ts'), 'utf8')
    const offlineBefore = readFileSync(resolve(root, 'src/dev/offline-main.ts'), 'utf8')

    // 1. Dry-run with explicit opt-in writes zero files (including entries and src/global-directives.d.ts)
    const drySession = await openSession({ root, importsDts: 'src/auto-imports.d.ts', componentsDts: 'src/components.d.ts', includeTests: true, testRegistry: true })
    const dry = migrate(drySession, { dryRun: true, globalDirectives: ['loading'] })
    expect(dry.status).toBe('complete')
    expect(dry.manual).toEqual([])
    expect(dry.fixed).toEqual([])
    expect(dry.pending.some(f => f.category === 'directives' && f.name === 'loading')).toBe(true)
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(mainBefore)
    expect(readFileSync(resolve(root, 'src/dev/offline-main.ts'), 'utf8')).toBe(offlineBefore)
    expect(existsSync(resolve(root, 'src/global-directives.d.ts'))).toBe(false)

    // 2. Real migrate with explicit opt-in registers v-loading globally in BOTH entries + creates src/global-directives.d.ts
    const session = await openSession({ root, importsDts: 'src/auto-imports.d.ts', componentsDts: 'src/components.d.ts', includeTests: true, testRegistry: true })
    const result = migrate(session, { globalDirectives: ['v-loading'] })
    expect(result.status).toBe('complete')
    expect(result.manual).toEqual([])
    expect(result.fixed.some(f => f.category === 'directives' && f.name === 'loading')).toBe(true)

    const mainAfter = readFileSync(resolve(root, 'src/main.ts'), 'utf8')
    expect(mainAfter).toContain("import { createApp, ref } from 'vue'")
    expect(mainAfter).toContain("import { ElLoadingDirective } from 'element-plus'")
    expect(mainAfter).toContain("app.directive('loading', ElLoadingDirective)")
    expect(mainAfter.indexOf("app.directive('loading', ElLoadingDirective)")).toBeLessThan(mainAfter.indexOf("app.mount('#app')"))

    const offlineAfter = readFileSync(resolve(root, 'src/dev/offline-main.ts'), 'utf8')
    expect(offlineAfter).toContain("import { ElLoadingDirective } from 'element-plus'")
    expect(offlineAfter).toContain(".directive('loading', ElLoadingDirective).mount('#app')")

    // Per-file SFCs should NOT get duplicated local vLoading imports
    expect(readFileSync(resolve(root, 'src/App.vue'), 'utf8')).not.toContain('ElLoadingDirective')
    expect(readFileSync(resolve(root, 'src/Other.vue'), 'utf8')).not.toContain('ElLoadingDirective')
    // Real local directive binding must be preserved untouched
    expect(readFileSync(resolve(root, 'src/LocalOverride.vue'), 'utf8')).toContain('const vLoading = { mounted() {} }')

    // Standalone GlobalDirectives declaration created
    const dtsPath = resolve(root, 'src/global-directives.d.ts')
    expect(existsSync(dtsPath)).toBe(true)
    const dts = readFileSync(dtsPath, 'utf8')
    expect(dts).toContain("declare module 'vue'")
    expect(dts).toContain('export interface GlobalDirectives')
    expect(dts).toContain("vLoading: typeof import('element-plus')['ElLoadingDirective']")

    // 3. check passes WITHOUT ignoreDirectives (both with components.d.ts and registry-free after deleting it)
    const checkedWithDts = check(await openSession({ root, importsDts: 'src/auto-imports.d.ts', componentsDts: 'src/components.d.ts', includeTests: true, testRegistry: true }), { report: false })
    expect(checkedWithDts.summary.total).toBe(0)
    expect(checkedWithDts.completeness.status).toBe('completed')

    rmSync(resolve(root, 'src/components.d.ts'))
    const checked = check(await openSession({ root, importsDts: 'src/auto-imports.d.ts', reportUnknownComponents: true, includeTests: true, testRegistry: true }), { report: false })
    expect(checked.summary.total).toBe(0)
    expect(checked.completeness.status).toBe('completed')

    // 4. Repeat migrate is strictly idempotent (zero edits)
    const repeat = migrate(await openSession({ root, importsDts: 'src/auto-imports.d.ts', reportUnknownComponents: true, includeTests: true, testRegistry: true }), { globalDirectives: ['loading'] })
    expect(repeat.changed).toEqual([])
    expect(repeat.fixed).toEqual([])
    expect(repeat.manual).toEqual([])
  })

  test('migrates custom project directives globally when explicitly selected, without hardcoded UI library knowledge', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0"}}',
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'src/directives/focus.ts': 'export const focusDirective = { mounted(el: HTMLElement) { el.focus() } }\n',
      'src/directives/tooltip.ts': 'export default { mounted() {} }\n',
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import App from './App.vue'",
        'const app = createApp(App)',
        "app.mount('#app')",
      ].join('\n') + '\n',
      'src/App.vue': '<template><input v-focus v-tooltip="\'hi\'" /></template>\n',
      'src/components.d.ts': [
        'export {}',
        "declare module 'vue' {",
        '  export interface GlobalDirectives {',
        "    vFocus: typeof import('./directives/focus')['focusDirective']",
        "    vTooltip: typeof import('./directives/tooltip')['default']",
        '  }',
        '}',
      ].join('\n') + '\n',
    })

    const session = await openSession({ root, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const result = migrate(session, { globalDirectives: ['focus', 'tooltip'] })
    expect(result.status).toBe('complete')
    expect(result.manual).toEqual([])

    const main = readFileSync(resolve(root, 'src/main.ts'), 'utf8')
    expect(main).toContain("app.directive('focus', focusDirective)")
    expect(main).toContain("app.directive('tooltip',")
    expect(readFileSync(resolve(root, 'src/App.vue'), 'utf8')).not.toContain('focusDirective')
    expect(existsSync(resolve(root, 'src/global-directives.d.ts'))).toBe(true)

    rmSync(resolve(root, 'src/components.d.ts'))
    const checked = check(await openSession({ root, reportUnknownComponents: true, mode: { imports: 'off' } }), { report: false })
    expect(checked.summary.total).toBe(0)

    const repeat = migrate(await openSession({ root, reportUnknownComponents: true, mode: { imports: 'off' } }), { globalDirectives: ['focus', 'tooltip'] })
    expect(repeat.changed).toEqual([])
    expect(repeat.fixed).toEqual([])
  })

  test('preserves conflicting custom global directive implementations instead of overwriting them', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'src/custom-loading.ts': 'export const customLoading = { mounted() {} }\n',
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import 'element-plus/dist/index.css'",
        "import App from './App.vue'",
        "import { customLoading } from './custom-loading'",
        'const app = createApp(App)',
        "app.directive('loading', customLoading)",
        "app.mount('#app')",
      ].join('\n') + '\n',
      'src/App.vue': '<template><div v-loading="true" /></template>\n',
      'src/components.d.ts': [
        'export {}',
        "declare module 'vue' {",
        "  export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] }",
        '}',
      ].join('\n') + '\n',
    })

    const session = await openSession({ root, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const analysis = analyzeGlobalDirectives(session.project, session.registry, { globalDirectives: ['loading'] })
    expect(analysis.directives).toContainEqual(expect.objectContaining({
      name: 'loading',
      strategy: 'manual',
      conflictingEntries: [resolve(root, 'src/main.ts')],
    }))

    const mainBefore = readFileSync(resolve(root, 'src/main.ts'), 'utf8')
    const result = migrate(session, { globalDirectives: ['loading'] })
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(mainBefore)
    expect(result.manual.some(f => f.category === 'directives' && f.name === 'loading')).toBe(true)
  })

  test('falls back to per-file local import when test setup or entry createApp timing is unsafe, and respects Git boundaries', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"vitest":"^4.0.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import 'element-plus/dist/index.css'",
        "import App from './App.vue'",
        'const app = createApp(App)',
        "app.mount('#app')",
      ].join('\n') + '\n',
      'src/App.vue': '<template><div v-loading="true" /></template>\n',
      'src/App.spec.ts': "import { expect, test } from 'vitest'\ntest('ok', () => expect(1).toBe(1))\n",
      'src/components.d.ts': [
        'export {}',
        "declare module 'vue' {",
        "  export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] }",
        '}',
      ].join('\n') + '\n',
    })

    const session = await openSession({ root, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const analysis = analyzeGlobalDirectives(session.project, session.registry, { globalDirectives: ['loading'] })
    expect(analysis.directives).toContainEqual(expect.objectContaining({
      name: 'loading',
      strategy: 'local-fallback',
      requestedGlobal: true,
      testCoverage: expect.objectContaining({ status: 'unconfirmed' }),
    }))
    const mainBefore = readFileSync(resolve(root, 'src/main.ts'), 'utf8')
    const migrated = migrate(session, { globalDirectives: ['loading'] })
    expect(migrated.status).toBe('complete')
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(mainBefore)
    expect(readFileSync(resolve(root, 'src/App.vue'), 'utf8')).toContain('ElLoadingDirective as vLoading')

    // Conditional / multi-instance createApp falls back safely to local import
    const conditionalRoot = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'src/directives/focus.ts': 'export const focusDirective = { mounted() {} }\n',
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import App from './App.vue'",
        'if (globalThis.window) {',
        '  const app = createApp(App)',
        "  app.mount('#app')",
        '}',
      ].join('\n') + '\n',
      'src/App.vue': '<template><input v-focus /></template>\n',
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vFocus: typeof import('./directives/focus')['focusDirective'] } }\n",
    })
    const condSession = await openSession({ root: conditionalRoot, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const condAnalysis = analyzeGlobalDirectives(condSession.project, condSession.registry, { globalDirectives: ['focus'] })
    expect(condAnalysis.directives).toContainEqual(expect.objectContaining({
      name: 'focus',
      strategy: 'local-fallback',
      uneditableEntries: [resolve(conditionalRoot, 'src/main.ts')],
    }))
    const condMainBefore = readFileSync(resolve(conditionalRoot, 'src/main.ts'), 'utf8')
    migrate(condSession, { globalDirectives: ['focus'] })
    expect(readFileSync(resolve(conditionalRoot, 'src/main.ts'), 'utf8')).toBe(condMainBefore)
    expect(readFileSync(resolve(conditionalRoot, 'src/App.vue'), 'utf8')).toContain('focusDirective as vFocus')

    // Nested Git boundary on an entry prevents writing into the nested repository
    const nestedRoot = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/nested/main.ts"></script>\n',
      'src/nested/.git/HEAD': 'ref: refs/heads/main\n',
      'src/nested/focus.ts': 'export const focusDirective = { mounted() {} }\n',
      'src/nested/main.ts': "import { createApp } from 'vue'\nimport App from '../App.vue'\nconst app = createApp(App)\napp.mount('#app')\n",
      'src/App.vue': '<template><input v-focus /></template>\n',
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vFocus: typeof import('./nested/focus')['focusDirective'] } }\n",
    })
    const nestedEntryBefore = readFileSync(resolve(nestedRoot, 'src/nested/main.ts'), 'utf8')
    const nestedSession = await openSession({ root: nestedRoot, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const nestedMigrated = migrate(nestedSession, { globalDirectives: ['focus'] })
    expect(readFileSync(resolve(nestedRoot, 'src/nested/main.ts'), 'utf8')).toBe(nestedEntryBefore)
    expect(nestedMigrated.skipped.some(item => item.file === resolve(nestedRoot, 'src/nested/main.ts') && item.code === 'git-boundary')).toBe(true)
  })
})

describe('P0-03: external registry path resolution & non-impacting Vite aliases', () => {
  test('resolves local component paths from an external --components-dts file without breaking self-recursive components', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"}}',
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
      'src/components/TaxonomyTagTreeItem.vue': [
        '<script setup lang="ts">',
        'defineProps<{ children?: { id: string }[] }>()',
        '</script>',
        '<template>',
        '  <div>',
        '    <ElButton />',
        '    <TaxonomyTagTreeItem v-for="child in children" :key="child.id" />',
        '  </div>',
        '</template>',
      ].join('\n') + '\n',
      'src/App.vue': '<template><TaxonomyTagTreeItem /><MissingComp /></template>\n',
    })

    const externalDir = mkdtempSync(resolve(tmpdir(), 'p5-ext-registry-'))
    scratch.push(externalDir)
    const externalComponentsDts = resolve(externalDir, 'web.components.d.ts')
    writeFileSync(externalComponentsDts, [
      'export {}',
      "declare module 'vue' {",
      '  export interface GlobalComponents {',
      "    ElButton: typeof import('element-plus/es')['ElButton']",
      "    TaxonomyTagTreeItem: typeof import('./src/components/TaxonomyTagTreeItem.vue')['default']",
      "    MissingComp: typeof import('./src/components/DoesNotExist.vue')['default']",
      '  }',
      '}',
    ].join('\n') + '\n')

    const session = await openSession({
      root,
      componentsDts: externalComponentsDts,
      externalStyles: ['element-plus'],
      mode: { imports: 'off' },
    })
    const result = migrate(session)

    // Self-recursive TaxonomyTagTreeItem.vue must NOT import itself, only ElButton
    const treeItem = readFileSync(resolve(root, 'src/components/TaxonomyTagTreeItem.vue'), 'utf8')
    expect(treeItem).toContain("import { ElButton } from 'element-plus'")
    expect(treeItem).not.toContain('TaxonomyTagTreeItem.vue')

    // App.vue resolves TaxonomyTagTreeItem cleanly using project alias, never a broken /tmp path
    const app = readFileSync(resolve(root, 'src/App.vue'), 'utf8')
    expect(app).toContain("import TaxonomyTagTreeItem from '@/components/TaxonomyTagTreeItem.vue'")
    expect(app).not.toContain(externalDir)
    expect(app).not.toContain('import MissingComp')

    // MissingComp must be reported as a manual finding with a clear reason
    expect(result.manual).toContainEqual(expect.objectContaining({
      file: resolve(root, 'src/App.vue'),
      name: 'MissingComp',
      fixable: false,
    }))
  })

  test('ignores bare-package and node_modules Vite aliases while keeping alias-fallback for local regex aliases', async () => {
    const root = makeProject({
      'package.json': '{"type":"module"}',
      'vite.config.ts': [
        "import { resolve } from 'node:path'",
        'export default {',
        '  resolve: {',
        '    alias: [',
        "      { find: 'vue-i18n', replacement: 'vue-i18n/dist/vue-i18n.runtime.esm-bundler.js' },",
        "      { find: /^lodash$/, replacement: resolve(import.meta.dirname, 'node_modules/lodash-es/lodash.js') },",
        '    ],',
        '  },',
        '}',
      ].join('\n') + '\n',
      'src/main.ts': 'export const ok = 1\n',
    })

    const session = await openSession({ root, reportUnknownComponents: true, mode: { imports: 'off' } })
    expect(session.diagnostics.filter(d => d.code === 'alias-fallback')).toEqual([])
    const checked = check(session, { report: false })
    expect(checked.completeness.status).toBe('completed')

    // Local regex alias MUST still produce alias-fallback
    writeFileSync(resolve(root, 'vite.config.ts'), [
      "import { resolve } from 'node:path'",
      'export default {',
      '  resolve: {',
      '    alias: [',
      "      { find: /^~src\\/(.*)/, replacement: resolve(import.meta.dirname, 'src/$1') },",
      '    ],',
      '  },',
      '}',
    ].join('\n') + '\n')
    const localRegexSession = await openSession({ root, reportUnknownComponents: true, mode: { imports: 'off' } })
    expect(localRegexSession.diagnostics.some(d => d.code === 'alias-fallback')).toBe(true)

    // ESM .mts config using __dirname (e.g. vite.web.config.mts) must fall back to bundle configLoader cleanly
    const mtsRoot = makeProject({
      'package.json': '{"type":"module"}',
      'vite.config.mts': [
        "import { resolve } from 'node:path'",
        'export default {',
        '  resolve: {',
        '    alias: {',
        "      '@': resolve(__dirname, 'src'),",
        "      'vue-i18n': 'vue-i18n/dist/vue-i18n.runtime.esm-bundler.js',",
        '    },',
        '  },',
        '}',
      ].join('\n') + '\n',
      'src/main.ts': 'export const ok = 1\n',
    })
    const mtsSession = await openSession({ root: mtsRoot, reportUnknownComponents: true, mode: { imports: 'off' } })
    expect(mtsSession.diagnostics).toEqual([])
  })
})

describe('P1: enhanced VTU global.components stub and global mock risk detection', () => {
  test('detects VTU global.components spreads in Vitest setupFiles and spec files without Vitest Components plugin, plus window/global/spyOn mocks', () => {
    const root = makeProject({
      'package.json': '{"type":"module","devDependencies":{"vitest":"^4.0.0"}}',
      'vite.config.ts': [
        "import AutoImport from 'unplugin-auto-import/vite'",
        "import Components from 'unplugin-vue-components/vite'",
        "export default { plugins: [AutoImport({ dts: 'src/auto-imports.d.ts' }), Components({ dts: 'src/components.d.ts' })] }",
      ].join('\n') + '\n',
      'vitest.config.ts': [
        "import AutoImport from 'unplugin-auto-import/vite'",
        "export default { plugins: [AutoImport({ dts: 'src/vitest-auto-imports.d.ts' })], test: { setupFiles: ['./src/test/setup.ts'] } }",
      ].join('\n') + '\n',
      'src/auto-imports.d.ts': "export {}\ndeclare global { const ref: typeof import('vue').ref }\n",
      'src/vitest-auto-imports.d.ts': "export {}\ndeclare global { const ref: typeof import('vue').ref; const useRouter: typeof import('vue-router').useRouter }\n",
      'src/components.d.ts': [
        'export {}',
        "declare module 'vue' {",
        '  export interface GlobalComponents {',
        "    ElButton: typeof import('element-plus/es')['ElButton']",
        "    ElDialog: typeof import('element-plus/es')['ElDialog']",
        "    ElPopover: typeof import('element-plus/es')['ElPopover']",
        '  }',
        '}',
      ].join('\n') + '\n',
      'src/test/ui-stubs.ts': 'export const UI_COMPONENT_STUBS = { ElButton: { template: "<button />" } }\n',
      'src/test/setup.ts': [
        "import { config } from '@vue/test-utils'",
        "import { UI_COMPONENT_STUBS } from './ui-stubs'",
        'config.global.components = { ...UI_COMPONENT_STUBS }',
        'config.global.components.ElDialog = { template: "<div />" }',
      ].join('\n') + '\n',
      'src/sample.spec.ts': [
        "import { mount } from '@vue/test-utils'",
        "import { vi } from 'vitest'",
        'window.useRouter = vi.fn()',
        ';(globalThis as any).useRouter = vi.fn()',
        'global.ref = vi.fn()',
        "vi.spyOn(globalThis, 'ref')",
        'Object.assign(window, { ref: vi.fn() })',
        "Object.defineProperty(globalThis, 'ref', { value: vi.fn() })",
        'mount({}, { global: { components: { elPopover: { template: "<span />" } } } })',
      ].join('\n') + '\n',
      'src/main.ts': 'export const ok = 1\n',
    })

    const audit = auditProject({ root, includeTests: true })
    const globalComponents = audit.findings.filter(f => f.kind === 'global-component')
    expect(globalComponents).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: resolve(root, 'src/test/setup.ts'), name: 'ElButton' }),
      expect.objectContaining({ file: resolve(root, 'src/test/setup.ts'), name: 'ElDialog' }),
      expect.objectContaining({ file: resolve(root, 'src/sample.spec.ts'), name: 'elPopover' }),
    ]))
    const componentTasks = audit.tasks.filter(t => t.kind === 'test-global-component')
    expect(componentTasks.some(t => t.module?.startsWith('element-plus'))).toBe(true)

    const globalMocks = audit.findings.filter(f => f.kind === 'global-mock')
    expect(globalMocks.filter(f => f.file === resolve(root, 'src/sample.spec.ts')).length).toBeGreaterThanOrEqual(6)
    expect(globalMocks.map(f => f.name)).toEqual(expect.arrayContaining(['useRouter', 'ref']))

    // Lifecycle plan must surface both risks as blockers when test scope is active
    const plan = planMigration({ root })
    expect(plan.status).toBe('blocked')
    expect(plan.blockers.map(b => b.code)).toEqual(expect.arrayContaining(['global-component', 'global-mock']))
    expect(new Project({ root }).discoveredTestFiles()).toContain(resolve(root, 'src/sample.spec.ts'))
  })

  test('detects VTU global.directives stub risks and shared test helper blast radius with diagnostic bindings', () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"vitest":"^4.0.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'vitest.config.ts': "export default { test: { setupFiles: ['./src/test/setup.ts'] } }\n",
      'src/main.ts': "import { createApp } from 'vue'\nconst app = createApp({})\napp.mount('#app')\n",
      'src/auto-imports.d.ts': "export {}\ndeclare global { const useRouter: typeof import('vue-router').useRouter }\n",
      'src/components.d.ts': [
        'export {}',
        "declare module 'vue' {",
        '  export interface GlobalDirectives {',
        "    vLoading: typeof import('element-plus/es')['ElLoadingDirective']",
        '  }',
        '}',
      ].join('\n') + '\n',
      'src/test/setup.ts': [
        "import { config } from '@vue/test-utils'",
        'config.global.directives = { loading: {} }',
      ].join('\n') + '\n',
      'src/test/helpers.ts': [
        "import { vi } from 'vitest'",
        "export function stubRouter() { vi.stubGlobal('useRouter', vi.fn()) }",
      ].join('\n') + '\n',
      'src/a.spec.ts': [
        "import { mount } from '@vue/test-utils'",
        "import { stubRouter } from './test/helpers'",
        'stubRouter()',
        'mount({}, { global: { directives: { loading: {} } } })',
      ].join('\n') + '\n',
      'src/b.spec.ts': [
        "import { stubRouter } from './test/helpers'",
        'stubRouter()',
      ].join('\n') + '\n',
    })

    const audit = auditProject({ root, includeTests: true })
    // VTU directive stub risks reported when directive is not globally registered at runtime
    const directiveFindings = audit.findings.filter(f => f.kind === 'global-directive')
    expect(directiveFindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: resolve(root, 'src/test/setup.ts'), name: 'v-loading', binding: 'config.global.directives.loading' }),
      expect.objectContaining({ file: resolve(root, 'src/a.spec.ts'), name: 'v-loading', binding: 'global.directives.loading' }),
    ]))
    const directiveTask = audit.tasks.find(t => t.kind === 'test-global-directive')!
    expect(directiveTask).toMatchObject({
      symbol: 'v-loading',
      module: 'element-plus',
      originalBinding: 'config.global.directives.loading',
      suggestedAction: 'review-directive-stub',
    })
    expect(directiveTask.currentBinding).toContain('vLoading')
    expect(directiveTask.affectedTestFiles).toEqual(expect.arrayContaining([
      resolve(root, 'src/a.spec.ts'),
      resolve(root, 'src/b.spec.ts'),
    ]))

    // Shared test helper file scanned and blast radius populated with importing specs
    const helperMockTask = audit.tasks.find(t => t.kind === 'test-global-mock' && t.symbol === 'useRouter')!
    expect(helperMockTask).toMatchObject({
      module: 'vue-router',
      affectedFiles: [resolve(root, 'src/test/helpers.ts')],
      affectedTestFiles: [resolve(root, 'src/a.spec.ts'), resolve(root, 'src/b.spec.ts')],
    })
    expect(helperMockTask.originalBinding).toContain('vi.stubGlobal')
    expect(helperMockTask.currentBinding).toContain('vue-router')

    // Once v-loading is genuinely registered globally at runtime across all entries, directive stub risk clears
    writeFileSync(resolve(root, 'src/main.ts'), [
      "import { createApp } from 'vue'",
      "import { ElLoadingDirective } from 'element-plus'",
      'const app = createApp({})',
      "app.directive('loading', ElLoadingDirective)",
      "app.mount('#app')",
    ].join('\n') + '\n')
    const afterRegister = auditProject({ root, includeTests: true })
    expect(afterRegister.findings.filter(f => f.kind === 'global-directive')).toEqual([])
    expect(afterRegister.preflight.directives).toEqual([])
  })

  test('blocks plan with missing-registry when dynamic AutoImport lacks auto-imports.d.ts instead of reporting false 0 findings', () => {
    const root = makeProject({
      'package.json': '{"type":"module","devDependencies":{"unplugin-auto-import":"^1"}}',
      'vite.config.ts': [
        "import AutoImport from 'unplugin-auto-import/vite'",
        'const options = { imports: ["vue"] }',
        'export default { plugins: [AutoImport(options)] }',
      ].join('\n') + '\n',
      'src/main.ts': 'export const count = ref(1)\n',
    })

    const plan = planMigration({ root, capabilities: ['script-imports'] })
    expect(plan.status).toBe('blocked')
    expect(plan.stages.staticMigration).toBe('blocked')
    expect(plan.blockers).toContainEqual(expect.objectContaining({ code: 'missing-registry' }))
  })

  test('detects global-mock risks in audit even when vitest.config.ts sets AutoImport({ dts: false })', () => {
    const root = makeProject({
      'package.json': '{"type":"module","devDependencies":{"vitest":"^4.0.0","unplugin-auto-import":"^1"}}',
      'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: 'src/web.auto-imports.d.ts' })] }\n",
      'vitest.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: false })] }\n",
      'src/web.auto-imports.d.ts': "export {}\ndeclare global { const usePortalStore: typeof import('./stores/portal').usePortalStore }\n",
      'src/stores/portal.ts': 'export function usePortalStore() { return {} }\n',
      'src/a.spec.ts': "import { vi } from 'vitest'\nvi.stubGlobal('usePortalStore', vi.fn())\n",
    })

    const audit = auditProject({ root, includeTests: true })
    expect(audit.findings.filter(f => f.kind === 'global-mock')).toEqual([
      expect.objectContaining({
        file: resolve(root, 'src/a.spec.ts'),
        name: 'usePortalStore',
        evidenceSource: 'app-registry-candidate',
      }),
    ])
    expect(audit.tasks).toContainEqual(expect.objectContaining({
      kind: 'test-global-mock',
      symbol: 'usePortalStore',
      sourceResolution: 'unresolved',
      evidenceSource: 'app-registry-candidate',
      candidates: ['./stores/portal'],
    }))
  })
})

describe('P5 finalization regressions (P0-P2)', () => {
  test('P0-1: ignores post-mount app.directive registrations and non-Vue local createApp helpers', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import 'element-plus/dist/index.css'",
        "import { ElLoadingDirective } from 'element-plus'",
        "import App from './App.vue'",
        'const app = createApp(App)',
        "app.mount('#app')",
        "app.directive('loading', ElLoadingDirective)",
      ].join('\n') + '\n',
      'src/helper.ts': [
        'function createApp(x: unknown) { return { mount() {}, directive() {} } }',
        'const fake = createApp({})',
        "fake.mount('#fake')",
      ].join('\n') + '\n',
      'src/App.vue': '<template><div v-loading="true" /></template>\n',
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] } }\n",
    })

    const session = await openSession({ root, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const analysis = analyzeGlobalDirectives(session.project, session.registry, { globalDirectives: ['loading'] })
    // helper.ts is not a Vue entry; main.ts post-mount directive must NOT count as already-global
    expect(analysis.entries).toEqual([resolve(root, 'src/main.ts')])
    expect(analysis.directives).toContainEqual(expect.objectContaining({
      name: 'loading',
      strategy: 'global-registration',
      registeredEntries: [],
      missingEntries: [resolve(root, 'src/main.ts')],
    }))
    const migrated = migrate(session, { globalDirectives: ['loading'] })
    const mainAfter = readFileSync(resolve(root, 'src/main.ts'), 'utf8')
    expect(mainAfter.indexOf("app.directive('loading', ElLoadingDirective)")).toBeLessThan(mainAfter.indexOf("app.mount('#app')"))
    expect(migrated.globalDirectives?.[0]?.strategy).toBe('global-registration')
  })

  test('P0-2: intersects directive setupFiles coverage across multiple Vitest configs instead of unioning', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"vitest":"^4.0.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'vitest.config.ts': "export default { test: { setupFiles: ['./src/test/setup-unit.ts'] } }\n",
      'vitest.browser.config.ts': "export default { test: { setupFiles: ['./src/test/setup-browser.ts'] } }\n",
      'src/test/setup-unit.ts': "import { config } from '@vue/test-utils'\nconfig.global.directives = { loading: {} }\n",
      'src/test/setup-browser.ts': "import { config } from '@vue/test-utils'\nconfig.global.directives = {}\n",
      'src/main.ts': "import { createApp } from 'vue'\nimport 'element-plus/dist/index.css'\nimport App from './App.vue'\nconst app = createApp(App)\napp.mount('#app')\n",
      'src/App.vue': '<template><div v-loading="true" /></template>\n',
      'src/App.spec.ts': "import { expect, test } from 'vitest'\ntest('ok', () => expect(1).toBe(1))\n",
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] } }\n",
    })

    const session = await openSession({ root, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const analysis = analyzeGlobalDirectives(session.project, session.registry, { globalDirectives: ['loading'] })
    expect(analysis.directives).toContainEqual(expect.objectContaining({
      name: 'loading',
      strategy: 'local-fallback',
      testCoverage: expect.objectContaining({ status: 'unconfirmed' }),
    }))
  })

  test('P0-3: never reports staticMigration completed once imports plugin and registry are removed', () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0"}}',
      'vite.config.ts': 'export default { plugins: [] }\n',
      'src/main.ts': 'export const count = ref(1)\n',
    })

    const plan = planMigration({ root })
    expect(plan.status).toBe('already-clean')
    expect(plan.stages.infrastructureCleanup).toBe('completed')
    expect(plan.stages.staticMigration).toBe('unverified')
    expect(plan.staticDetection).toEqual({
      imports: 'unavailable-no-registry',
      components: 'registry-free',
      directives: 'registry-free',
    })
  })

  test('P0-4: external registry does not guess a unique candidate file inside srcDirs when path is not root-anchored', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0"}}',
      'src/components/Foo.vue': '<template><div /></template>\n',
      'src/App.vue': '<template><Foo /></template>\n',
    })
    const extDir = mkdtempSync(resolve(tmpdir(), 'p5-ext-no-guess-'))
    scratch.push(extDir)
    const extDts = resolve(extDir, 'components.d.ts')
    writeFileSync(extDts, "export {}\ndeclare module 'vue' { export interface GlobalComponents { Foo: typeof import('./components/Foo.vue')['default'] } }\n")

    const session = await openSession({ root, componentsDts: extDts, mode: { imports: 'off' } })
    const result = migrate(session)
    expect(result.changed).toEqual([])
    expect(result.manual).toContainEqual(expect.objectContaining({
      name: 'Foo',
      fixable: false,
      reason: expect.stringContaining('without guessing its original directory'),
    }))
  })

  test('P0-5: keeps vue-i18n clean while still emitting alias-fallback for wildcard regex or non-installed bare aliases', async () => {
    const root = makeProject({
      'package.json': '{"type":"module"}',
      'vite.config.ts': [
        'export default {',
        '  resolve: {',
        '    alias: [',
        "      { find: 'vue-i18n', replacement: 'vue-i18n/dist/vue-i18n.runtime.esm-bundler.js' },",
        "      { find: /^vue-i18n\\/(.*)/, replacement: 'vue-i18n/dist/$1' },",
        "      { find: 'custom-virtual', replacement: 'uninstalled-pkg/entry' },",
        '    ],',
        '  },',
        '}',
      ].join('\n') + '\n',
      'src/main.ts': 'export const ok = 1\n',
    })
    const session = await openSession({ root, reportUnknownComponents: true, mode: { imports: 'off' } })
    const fallbacks = session.diagnostics.filter(d => d.code === 'alias-fallback')
    expect(fallbacks).toHaveLength(2)
    expect(fallbacks.some(d => d.message.includes('vue-i18n\\/'))).toBe(true)
    expect(fallbacks.some(d => d.message.includes('custom-virtual'))).toBe(true)
  })

  test('P1-6: protects generated components.d.ts from deletion when an already-global directive lacks a standalone GlobalDirectives declaration', () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"typescript":"^5.8.0","unplugin-vue-components":"^1"}}',
      'tsconfig.json': '{"compilerOptions":{"strict":true}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'vite.config.ts': "import Components from 'unplugin-vue-components/vite'\nexport default { plugins: [Components({ dts: 'src/components.d.ts' })] }\n",
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import 'element-plus/dist/index.css'",
        "import { ElLoadingDirective } from 'element-plus'",
        "import App from './App.vue'",
        'const app = createApp(App)',
        "app.directive('loading', ElLoadingDirective)",
        "app.mount('#app')",
      ].join('\n') + '\n',
      'src/App.vue': '<template><div v-loading="true" /></template>\n',
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] } }\n",
    })

    const blockedPlan = planMigration({ root })
    expect(blockedPlan.status).toBe('manual-review')
    expect(blockedPlan.manualReview).toContainEqual(expect.objectContaining({
      code: 'missing-directive-declaration',
      file: resolve(root, 'src/components.d.ts'),
    }))
    expect(blockedPlan.plannedDeletions.some(d => d.file === resolve(root, 'src/components.d.ts'))).toBe(false)

    // Once standalone src/global-directives.d.ts preserves vLoading, components.d.ts becomes deletable
    writeFileSync(resolve(root, 'src/global-directives.d.ts'), "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus')['ElLoadingDirective'] } }\n")
    const readyPlan = planMigration({ root })
    expect(readyPlan.manualReview.filter(m => m.code === 'missing-directive-declaration')).toEqual([])
    expect(readyPlan.plannedDeletions.some(d => d.file === resolve(root, 'src/components.d.ts'))).toBe(true)
  })

  test('P1-9 & P2-10: directive report reflects actual executed fallback on Git boundary, and out-of-scope explicit paths mark completeness incomplete', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/nested/main.ts"></script>\n',
      'src/nested/.git/HEAD': 'ref: refs/heads/main\n',
      'src/nested/focus.ts': 'export const focusDirective = { mounted() {} }\n',
      'src/nested/main.ts': "import { createApp } from 'vue'\nimport App from '../App.vue'\nconst app = createApp(App)\napp.mount('#app')\n",
      'src/App.vue': '<template><input v-focus /></template>\n',
      'extra/outside.ts': 'export const outside = 1\n',
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vFocus: typeof import('./nested/focus')['focusDirective'] } }\n",
    })

    const nestedSession = await openSession({ root, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const migrated = migrate(nestedSession, { globalDirectives: ['focus'] })
    expect(migrated.globalDirectives).toContainEqual(expect.objectContaining({
      name: 'focus',
      strategy: 'local-fallback',
      reason: expect.stringContaining('write boundary'),
    }))

    // Explicit path outside srcDirs marks sourceScope partial and completeness incomplete
    const scopedSession = await openSession({ root, paths: ['src', 'extra/outside.ts'], reportUnknownComponents: true, mode: { imports: 'off' } })
    expect(scopedSession.sourceScope.kind).toBe('partial')
    expect(scopedSession.sourceScope.outOfScopePaths).toEqual(['extra/outside.ts'])
    const checked = check(scopedSession, { report: false })
    expect(checked.completeness.status).toBe('incomplete')
    expect(checked.completeness.reasons).toContain('incomplete-scope')
    expect(checked.completeness.outOfScopePaths).toBe(1)
  })

  test('P1-7: withholds entry edits when GlobalDirectives declaration cannot be planned and rolls back atomic entry + declaration commits on failure', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"typescript":"^5.8.0"}}',
      'tsconfig.json': '{"compilerOptions":{"strict":true}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import 'element-plus/dist/index.css'",
        "import App from './App.vue'",
        'const app = createApp(App)',
        "app.mount('#app')",
      ].join('\n') + '\n',
      'src/App.vue': '<template><div v-loading="true" /></template>\n',
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] } }\n",
    })
    // 1. Pre-create a directory at src/global-directives.d.ts so declaration planning fails; entry edit must be withheld
    mkdirSync(resolve(root, 'src/global-directives.d.ts'))
    const mainBefore = readFileSync(resolve(root, 'src/main.ts'), 'utf8')
    const session = await openSession({ root, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
    const result = migrate(session, { globalDirectives: ['loading'] })
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(mainBefore)
    expect(result.globalDirectives).toContainEqual(expect.objectContaining({
      name: 'loading',
      strategy: 'manual',
      reason: expect.stringContaining('GlobalDirectives declaration'),
    }))

    // 2. Direct transactional rollback check: creating a new file + modifying an existing file rolls back both on failure
    rmSync(resolve(root, 'src/global-directives.d.ts'), { recursive: true, force: true })
    const newDts = resolve(root, 'src/global-directives.d.ts')
    const missingEntry = resolve(root, 'src/does-not-exist.ts')
    expect(() => applyCleanup(root, new Map([
      [newDts, { after: 'export {}\n', mode: 0o644 }],
      [resolve(root, 'src/main.ts'), { before: Buffer.from(mainBefore), after: mainBefore + '// edited\n', mode: 0o644 }],
      [missingEntry, { before: Buffer.from('stale'), after: 'next', mode: 0o644 }],
    ]))).toThrow()
    expect(existsSync(newDts)).toBe(false)
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(mainBefore)
  })

  test('P0-1 (final): rejects conditional, unexecuted, or overwritten config.global.directives in Vitest setupFiles', async () => {
    const cases = [
      // Conditional registration
      "import { config } from '@vue/test-utils'\nif (process.env.ENABLE) { config.global.directives = { loading: {} } }\n",
      // Unexecuted function body
      "import { config } from '@vue/test-utils'\nfunction register() { config.global.directives = { loading: {} } }\nvoid register\n",
      // Subsequent top-level overwrite wipes loading
      "import { config } from '@vue/test-utils'\nconfig.global.directives = { loading: {} }\nconfig.global.directives = {}\n",
    ]
    for (const setupCode of cases) {
      const root = makeProject({
        'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"vitest":"^4.0.0"}}',
        'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
        'vitest.config.ts': "export default { test: { setupFiles: ['./src/test/setup.ts'] } }\n",
        'src/test/setup.ts': setupCode,
        'src/main.ts': "import { createApp } from 'vue'\nimport 'element-plus/dist/index.css'\nimport App from './App.vue'\nconst app = createApp(App)\napp.mount('#app')\n",
        'src/App.vue': '<template><div v-loading="true" /></template>\n',
        'src/App.spec.ts': "import { expect, test } from 'vitest'\ntest('ok', () => expect(1).toBe(1))\n",
        'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] } }\n",
      })
      const session = await openSession({ root, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
      const analysis = analyzeGlobalDirectives(session.project, session.registry, { globalDirectives: ['loading'] })
      expect(analysis.directives).toContainEqual(expect.objectContaining({
        name: 'loading',
        strategy: 'local-fallback',
        testCoverage: expect.objectContaining({ status: 'unconfirmed' }),
      }))
    }
  })

  test('P0-2 (final): global directive migration respects --exclude and never modifies excluded entry files', async () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'offline.html': '<div id="app"></div><script type="module" src="/src/dev/offline-main.ts"></script>\n',
      'src/main.ts': "import { createApp } from 'vue'\nimport 'element-plus/dist/index.css'\nimport App from './App.vue'\nconst app = createApp(App)\napp.mount('#app')\n",
      'src/dev/offline-main.ts': "import { createApp } from 'vue'\nimport 'element-plus/dist/index.css'\nimport App from '../App.vue'\ncreateApp(App).mount('#app')\n",
      'src/App.vue': '<template><div v-loading="true" /></template>\n',
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] } }\n",
    })
    const offlineBefore = readFileSync(resolve(root, 'src/dev/offline-main.ts'), 'utf8')
    const mainBefore = readFileSync(resolve(root, 'src/main.ts'), 'utf8')

    const session = await openSession({
      root,
      componentsDts: 'src/components.d.ts',
      exclude: ['**/offline-main.ts'],
      mode: { imports: 'off' },
    })
    const result = migrate(session, { globalDirectives: ['loading'] })
    expect(readFileSync(resolve(root, 'src/dev/offline-main.ts'), 'utf8')).toBe(offlineBefore)
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(mainBefore)
    expect(result.globalDirectives).toContainEqual(expect.objectContaining({
      name: 'loading',
      strategy: 'local-fallback',
      reason: expect.stringContaining('outside the active migration scope'),
    }))
    expect(readFileSync(resolve(root, 'src/App.vue'), 'utf8')).toContain('ElLoadingDirective as vLoading')
  })

  test('P1-3 (final): requires declare module vue augmentation and non-any typing for standalone GlobalDirectives', () => {
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"typescript":"^5.8.0","unplugin-vue-components":"^1"}}',
      'tsconfig.json': '{"compilerOptions":{"strict":true}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'vite.config.ts': "import Components from 'unplugin-vue-components/vite'\nexport default { plugins: [Components({ dts: 'src/components.d.ts' })] }\n",
      'src/main.ts': "import { createApp } from 'vue'\nimport 'element-plus/dist/index.css'\nimport { ElLoadingDirective } from 'element-plus'\nimport App from './App.vue'\nconst app = createApp(App)\napp.directive('loading', ElLoadingDirective)\napp.mount('#app')\n",
      'src/App.vue': '<template><div v-loading="true" /></template>\n',
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] } }\n",
      // Non-vue module interface AND `any` typing inside vue module must NOT satisfy type coverage
      'src/fake.d.ts': "export interface GlobalDirectives { vLoading: typeof import('element-plus')['ElLoadingDirective'] }\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: any } }\n",
    })

    const plan = planMigration({ root })
    expect(plan.manualReview).toContainEqual(expect.objectContaining({
      code: 'missing-directive-declaration',
      file: resolve(root, 'src/components.d.ts'),
    }))
    expect(plan.plannedDeletions.some(d => d.file === resolve(root, 'src/components.d.ts'))).toBe(false)
  })

  test('P1-4 (final): Lifecycle separates candidate global mocks and VTU directive stubs', () => {
    // Candidate global-mock (Vitest dts: false) + VTU global.directives stub -> manualReview, not hard confirmed blocker
    const root = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"vitest":"^4.0.0","unplugin-auto-import":"^1","unplugin-vue-components":"^1"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nimport Components from 'unplugin-vue-components/vite'\nexport default { plugins: [AutoImport({ dts: 'src/auto-imports.d.ts' }), Components({ dts: 'src/components.d.ts' })] }\n",
      'vitest.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: false })], test: { setupFiles: ['./src/test/setup.ts'] } }\n",
      'src/auto-imports.d.ts': "export {}\ndeclare global { const usePortalStore: typeof import('./stores/portal').usePortalStore }\n",
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus/es')['ElLoadingDirective'] } }\n",
      'src/stores/portal.ts': 'export function usePortalStore() { return {} }\n',
      'src/main.ts': "import { createApp } from 'vue'\nimport 'element-plus/dist/index.css'\nconst app = createApp({})\napp.mount('#app')\n",
      'src/test/setup.ts': "import { config } from '@vue/test-utils'\nconfig.global.directives = { loading: {} }\n",
      'src/a.spec.ts': "import { vi } from 'vitest'\nvi.stubGlobal('usePortalStore', vi.fn())\n",
    })
    // Without --share-test-registry, Vitest dts: false produces app-registry-candidate -> manualReview (not hard blocker)
    const candidatePlan = planMigration({ root })
    expect(candidatePlan.blockers.filter(b => b.code === 'global-mock')).toEqual([])
    expect(candidatePlan.manualReview).toContainEqual(expect.objectContaining({ code: 'global-mock-candidate' }))
    expect(candidatePlan.manualReview).toContainEqual(expect.objectContaining({ code: 'global-directive' }))

    // With explicit testRegistry: true (--share-test-registry), the same mock is confirmed -> hard blocker
    const confirmedPlan = planMigration({ root, testRegistry: true })
    expect(confirmedPlan.blockers).toContainEqual(expect.objectContaining({ code: 'global-mock' }))
    expect(confirmedPlan.manualReview).toContainEqual(expect.objectContaining({ code: 'global-directive' }))
  })

  test('P0/P1 (polish): rejects invalid object-literal directive values, invalid GlobalDirectives types/referenced tsconfig exclusions, and --exclude on global-directives.d.ts', async () => {
    // 1. Object-literal assignment with invalid value (`undefined` / `null`) and spread overwrite must not confirm coverage
    for (const setupCode of [
      "import { config } from '@vue/test-utils'\nconfig.global.directives = { loading: undefined }\n",
      "import { config } from '@vue/test-utils'\nconfig.global.directives = { loading: {} }\nconfig.global.directives = { ...config.global.directives, loading: undefined }\n",
    ]) {
      const setupInvalidRoot = makeProject({
        'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"vitest":"^4.0.0"}}',
        'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
        'vitest.config.ts': "export default { test: { setupFiles: ['./src/test/setup.ts'] } }\n",
        'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus')['ElLoadingDirective'] } }\n",
        'src/main.ts': "import { createApp } from 'vue'\nimport 'element-plus/dist/index.css'\nconst app = createApp({})\napp.mount('#app')\n",
        'src/App.vue': '<template><div v-loading="true" /></template>\n',
        'src/test/setup.ts': setupCode,
        'src/a.spec.ts': 'export {}\n',
      })
      const session = await openSession({ root: setupInvalidRoot, componentsDts: 'src/components.d.ts', mode: { imports: 'off' } })
      const invalidAnalysis = analyzeGlobalDirectives(session.project, session.registry, { globalDirectives: ['loading'] })
      expect(invalidAnalysis.testCoveredDirectives).not.toContain('loading')
      expect(invalidAnalysis.directives[0]?.strategy).toBe('local-fallback')
    }

    // 2. Invalid GlobalDirectives property type (`vLoading: string`) and referenced tsconfig exclusion must preserve components.d.ts
    const badTypeRoot = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"},"devDependencies":{"unplugin-vue-components":"^1"}}',
      'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.web.json"}]}\n',
      'tsconfig.web.json': '{"include":["src/app/**/*"]}\n',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'vite.config.ts': "import Components from 'unplugin-vue-components/vite'\nexport default { plugins: [Components({ dts: 'src/components.d.ts' })] }\n",
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus')['ElLoadingDirective'] } }\n",
      'src/main.ts': "import { createApp } from 'vue'\nimport { ElLoadingDirective } from 'element-plus'\nconst app = createApp({})\napp.directive('loading', ElLoadingDirective)\napp.mount('#app')\n",
      'src/app/bad-type.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: string } }\n",
      'src/outside/good-type.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus')['ElLoadingDirective'] } }\n",
    })
    const badTypePlan = planMigration({ root: badTypeRoot })
    expect(badTypePlan.manualReview).toContainEqual(expect.objectContaining({
      code: 'missing-directive-declaration',
      file: resolve(badTypeRoot, 'src/components.d.ts'),
    }))
    expect(badTypePlan.plannedDeletions.some(d => d.file === resolve(badTypeRoot, 'src/components.d.ts'))).toBe(false)

    // 3. Explicit --exclude matching src/global-directives.d.ts must withhold global registration and not create the excluded file
    const excludedDeclRoot = makeProject({
      'package.json': '{"type":"module","dependencies":{"vue":"^3.5.0","element-plus":"^2.9.0"}}',
      'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>\n',
      'src/components.d.ts': "export {}\ndeclare module 'vue' { export interface GlobalDirectives { vLoading: typeof import('element-plus')['ElLoadingDirective'] } }\n",
      'src/main.ts': "import { createApp } from 'vue'\nimport 'element-plus/dist/index.css'\nconst app = createApp({})\napp.mount('#app')\n",
      'src/App.vue': '<template><div v-loading="true" /></template>\n',
    })
    const excludedSession = await openSession({
      root: excludedDeclRoot,
      componentsDts: 'src/components.d.ts',
      exclude: ['**/global-directives.d.ts'],
      mode: { imports: 'off' },
    })
    const excludedReport = migrate(excludedSession, { globalDirectives: ['loading'] })
    expect(existsSync(resolve(excludedDeclRoot, 'src/global-directives.d.ts'))).toBe(false)
    expect(readFileSync(resolve(excludedDeclRoot, 'src/main.ts'), 'utf8')).not.toContain("app.directive('loading'")
    expect(excludedReport.globalDirectives).toContainEqual(expect.objectContaining({
      name: 'loading',
      strategy: 'manual',
    }))
  })
})

