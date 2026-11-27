import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'pathe'
import { afterEach, describe, expect, test } from 'vitest'
import {
  auditProject,
  check,
  finalizeMigration,
  migrate,
  openSession,
  planMigration,
} from '../src/index'

// The fixture-level verification scripts below (`node -e "process.exit(0)"`, temporary file
// checks) are flow-control simulations. They prove the migration workflow, gating and rollback
// behavior, not that a real business repository passes typecheck, lint, tests or a production
// build. The final SSR test runs real Vue/TypeScript compilation but still uses this generated
// fixture, not an external project.
const scratch: string[] = []

function createAppFixture(overrides: Record<string, string | null> = {}): string {
  const root = mkdtempSync(resolve('test/.tmp-acceptance-'))
  scratch.push(root)
  // `typecheck`, `lintcheck`, `test:unit` and `build:web` simulate flow control only.
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'fixture-web-app',
      type: 'module',
      scripts: {
        dev: 'vite --config vite.web.config.mts',
        typecheck: 'node -e "process.exit(0)"',
        lintcheck: 'node -e "process.exit(0)"',
        'test:unit': 'node -e "process.exit(0)"',
        'build:web': 'node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'src/web.auto-imports.d.ts\') || fs.existsSync(\'src/web.components.d.ts\')) process.exit(1)"',
      },
      dependencies: {
        vue: '^3.5.0',
        'vue-router': '^4.5.0',
        'element-plus': '^2.9.0',
      },
      devDependencies: {
        '@vitejs/plugin-vue': '^5.2.0',
        '@intlify/unplugin-vue-i18n': '^6.0.0',
        unocss: '^66.0.0',
        'unplugin-auto-import': '^19.0.0',
        'unplugin-vue-components': '^28.0.0',
        'unplugin-vue-router': '^0.12.0',
      },
    }, null, 2),
    'vite.web.config.mts': [
      "import { resolve } from 'node:path'",
      "import { defineConfig, loadEnv } from 'vite'",
      "import Vue from '@vitejs/plugin-vue'",
      "import VueRouter from 'unplugin-vue-router/vite'",
      "import VueI18nPlugin from '@intlify/unplugin-vue-i18n/vite'",
      "import UnoCSS from 'unocss/vite'",
      "import AutoImport from 'unplugin-auto-import/vite'",
      "import Components from 'unplugin-vue-components/vite'",
      "import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'",
      '',
      'export default defineConfig(({ mode }) => {',
      "  const env = loadEnv(mode, process.cwd(), '')",
      '  return {',
      '    resolve: {',
      "      alias: { '@': resolve(import.meta.dirname, 'src') },",
      '    },',
      '    plugins: [',
      '      Vue(),',
      '      VueRouter(),',
      '      AutoImport({',
      "        dts: 'src/web.auto-imports.d.ts',",
      '        eslintrc: { enabled: true, filepath: "./.eslintrc-auto-import.json" },',
      '        resolvers: [ElementPlusResolver()],',
      '      }),',
      '      Components({',
      "        dts: 'src/web.components.d.ts',",
      '        resolvers: [ElementPlusResolver()],',
      '      }),',
      '      VueI18nPlugin(),',
      '      UnoCSS(),',
      '    ],',
      '    server: { port: Number(env.PORT || 3000) },',
      '  }',
      '})',
    ].join('\n'),
    'vitest.config.mts': [
      "import { defineConfig, mergeConfig } from 'vitest/config'",
      "import AutoImport from 'unplugin-auto-import/vite'",
      '',
      'export default mergeConfig({}, defineConfig(() => ({',
      '  plugins: [AutoImport({ dts: "src/test.auto-imports.d.ts" })],',
      '  test: { environment: "jsdom" },',
      '})))',
    ].join('\n'),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@/*': ['src/*'] },
      },
      references: [{ path: './tsconfig.web.json' }],
    }, null, 2),
    'tsconfig.web.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@/*': ['src/*'] },
      },
      include: [
        'src/**/*.ts',
        'src/**/*.vue',
        'src/web.auto-imports.d.ts',
        'src/web.components.d.ts',
        'src/test.auto-imports.d.ts',
      ],
    }, null, 2),
    'eslint.config.mts': [
      "import autoImportGlobals from './.eslintrc-auto-import.json'",
      'export default [',
      '  { rules: { "no-console": "warn" } },',
      ']',
    ].join('\n'),
    '.eslintrc-auto-import.json': JSON.stringify({ globals: { ref: true, computed: true } }),
    'src/web.auto-imports.d.ts': [
      'export {}',
      'declare global {',
      "  const ref: typeof import('vue')['ref']",
      "  const computed: typeof import('vue')['computed']",
      '}',
    ].join('\n'),
    'src/test.auto-imports.d.ts': [
      'export {}',
      'declare global {',
      "  const describe: typeof import('vitest')['describe']",
      '}',
    ].join('\n'),
    'src/web.components.d.ts': [
      'export {}',
      "declare module 'vue' {",
      '  export interface GlobalComponents {',
      "    ElButton: typeof import('element-plus/es')['ElButton']",
      "    ElDialog: typeof import('element-plus/es')['ElDialog']",
      "    ElResult: typeof import('element-plus/es')['ElResult']",
      "    EmptyState: typeof import('./components/EmptyState.vue')['default']",
      "    OverlayToolbar: typeof import('./components/OverlayToolbar.vue')['default']",
      '  }',
      '  export interface ComponentCustomProperties {',
      "    vLoading: typeof import('element-plus/es')['ElLoadingDirective']",
      '  }',
      '}',
    ].join('\n'),
    'src/styles/element.scss': "@use 'element-plus/theme-chalk/src/index.scss' as *;\n",
    'src/main.ts': [
      "import { createApp } from 'vue'",
      "import { createRouter, createWebHistory } from 'vue-router'",
      "import './styles/element.scss'",
      "import App from './App.vue'",
      'const router = createRouter({ history: createWebHistory(), routes: [] })',
      'const app = createApp(App)',
      'app.use(router)',
      "app.mount('#app')",
    ].join('\n'),
    'src/components/EmptyState.vue': '<template><div class="empty">Empty</div></template>\n',
    'src/components/OverlayToolbar.vue': '<template><div class="toolbar">Tools</div></template>\n',
    'src/App.vue': [
      '<template>',
      '  <RouterView />',
      '  <EmptyState />',
      '</template>',
    ].join('\n'),
    'src/pages/403.vue': [
      '<template>',
      '  <section v-loading="false">',
      '    <ElResult title="403" />',
      '    <EmptyState />',
      '  </section>',
      '</template>',
    ].join('\n'),
    'src/pages/user-groups.vue': [
      '<script setup lang="ts">',
      'const loading = ref(false)',
      'const label = computed(() => (loading.value ? "Loading" : "Ready"))',
      '</script>',
      '<template>',
      '  <div v-loading="loading">',
      '    <ElButton>{{ label }}</ElButton>',
      '    <EmptyState />',
      '  </div>',
      '</template>',
    ].join('\n'),
    'src/components/ImageEditorOverlay.vue': [
      '<script lang="ts">',
      "import { defineComponent } from 'vue'",
      'export default defineComponent({',
      "  name: 'ImageEditorOverlay',",
      '  props: { open: Boolean, nested: Boolean },',
      '})',
      '</script>',
      '<template>',
      '  <ElDialog v-loading="false" :model-value="open">',
      '    <OverlayToolbar />',
      '    <ImageEditorOverlay v-if="nested" :open="false" />',
      '    <RouterView />',
      '  </ElDialog>',
      '</template>',
    ].join('\n'),
  }

  for (const [file, content] of Object.entries(overrides)) {
    if (content === null) delete files[file]
    else files[file] = content
  }

  for (const [file, content] of Object.entries(files)) {
    const full = resolve(root, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }

  const stubPlugin = (pkg: string, exports: Record<string, string>, entryFiles: Record<string, string>) => {
    const dir = resolve(root, 'node_modules', pkg)
    mkdirSync(dir, { recursive: true })
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: pkg, type: 'module', exports }))
    for (const [name, source] of Object.entries(entryFiles)) writeFileSync(resolve(dir, name), source)
  }
  const noopPlugin = 'export default () => ({ name: "stub" })\n'
  stubPlugin('@vitejs/plugin-vue', { '.': './index.mjs' }, { 'index.mjs': noopPlugin })
  stubPlugin('unplugin-vue-router', { './vite': './vite.mjs' }, { 'vite.mjs': noopPlugin })
  stubPlugin('@intlify/unplugin-vue-i18n', { './vite': './vite.mjs' }, { 'vite.mjs': noopPlugin })
  stubPlugin('unocss', { './vite': './vite.mjs' }, { 'vite.mjs': noopPlugin })
  stubPlugin('unplugin-auto-import', { './vite': './vite.mjs' }, { 'vite.mjs': noopPlugin })
  stubPlugin('unplugin-vue-components', { './vite': './vite.mjs', './resolvers': './resolvers.mjs' }, {
    'vite.mjs': noopPlugin,
    'resolvers.mjs': 'export const ElementPlusResolver = () => ({ type: "component", resolve: () => undefined })\n',
  })

  return root
}

afterEach(() => {
  for (const root of scratch.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('real-project-shaped acceptance matrix (fixture-level verification is simulated)', () => {
  test('1-2. discovers vite.web.config.mts by default and flags unresolved App.vue components instead of returning total 0', async () => {
    const root = createAppFixture({
      'src/App.vue': '<template><RouterView /><SingletonComponents /></template>\n',
    })
    const session = await openSession({ root })
    const result = check(session, { report: false })
    expect(result.status).toBe('complete')
    expect(result.report.toolVersion).toBeTruthy()
    expect(result.report.scope).toMatchObject({ root, srcDirs: ['src'], includeTests: false })

    // RouterView is globally registered via app.use(router); SingletonComponents is unresolved and must be flagged
    const appFindings = result.report.findings.filter(f => f.file.endsWith('src/App.vue'))
    expect(appFindings).toHaveLength(1)
    expect(appFindings[0]).toMatchObject({
      name: 'SingletonComponents',
      category: 'components',
      fixable: false,
    })

    // Plan must stay blocked while unresolved template components exist
    const plan = planMigration({ root })
    expect(plan.status).toBe('blocked')
    expect(plan.findingsSummary.total).toBeGreaterThan(0)
  })

  test('3-5. migrates template-only 403.vue, <script setup> user-groups.vue, and Options API ImageEditorOverlay.vue with components & directives', async () => {
    const root = createAppFixture()
    const session = await openSession({
      root,
      importsDts: 'src/web.auto-imports.d.ts',
      componentsDts: 'src/web.components.d.ts',
    })
    const migration = migrate(session, { globalDirectives: ['loading'] })
    expect(migration.status).toBe('complete')
    expect(migration.manual).toEqual([])
    expect(migration.fixed.length).toBeGreaterThanOrEqual(8)

    // Opted-in v-loading is safely registered globally in src/main.ts + src/global-directives.d.ts instead of duplicated per file
    const main = readFileSync(resolve(root, 'src/main.ts'), 'utf8')
    expect(main).toContain("import { ElLoadingDirective } from 'element-plus'")
    expect(main).toContain("app.directive('loading', ElLoadingDirective)")
    const globalDts = readFileSync(resolve(root, 'src/global-directives.d.ts'), 'utf8')
    expect(globalDts).toContain('vLoading')

    // 403.vue: template-only SFC gets <script setup lang="ts"> with ElResult, EmptyState (v-loading covered globally)
    const page403 = readFileSync(resolve(root, 'src/pages/403.vue'), 'utf8')
    expect(page403).toContain('<script setup lang="ts">')
    expect(page403).toContain('ElResult')
    expect(page403).not.toContain('ElLoadingDirective as vLoading')
    expect(page403).toContain('EmptyState')

    // user-groups.vue: Vue composables + ElButton + EmptyState (v-loading covered globally)
    const userGroups = readFileSync(resolve(root, 'src/pages/user-groups.vue'), 'utf8')
    expect(userGroups).toMatch(/import \{ (?:ref, computed|computed, ref) \} from ['"]vue['"]/)
    expect(userGroups).toContain('ElButton')
    expect(userGroups).not.toContain('ElLoadingDirective as vLoading')
    expect(userGroups).toContain('EmptyState')

    // ImageEditorOverlay.vue: Options API registers components; ignores self-recursion, RouterView, and global v-loading
    const overlay = readFileSync(resolve(root, 'src/components/ImageEditorOverlay.vue'), 'utf8')
    expect(overlay).toContain('ElDialog')
    expect(overlay).toContain('OverlayToolbar')
    expect(overlay).toContain('components: {')
    expect(overlay).not.toContain('ElLoadingDirective as vLoading')
    expect(overlay.split('</script>')[0]).not.toContain('RouterView')

    // Re-checking after migration yields 0 findings without ignoreDirectives
    const recheck = check(await openSession({
      root,
      importsDts: 'src/web.auto-imports.d.ts',
      componentsDts: 'src/web.components.d.ts',
    }), { report: false })
    expect(recheck.summary.total).toBe(0)
  })

  test('6. gates Element Plus resolver side effects when full theme import is absent and unblocks when full SCSS theme is present', async () => {
    const noThemeRoot = createAppFixture({
      'src/styles/element.scss': null,
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import App from './App.vue'",
        "createApp(App).mount('#app')",
      ].join('\n'),
      'src/App.vue': '<template><div/></template>\n',
      'src/pages/403.vue': '<template><ElResult /></template>\n',
      'src/pages/user-groups.vue': null,
      'src/components/ImageEditorOverlay.vue': null,
    })

    // Without full theme CSS/SCSS, Element Plus components stay manual without --external-styles
    const session = await openSession({ root: noThemeRoot, componentsDts: 'src/web.components.d.ts' })
    const result = check(session, { report: false })
    const elResult = result.report.findings.find(f => f.name === 'ElResult')
    expect(elResult).toMatchObject({ fixable: false, reason: expect.stringContaining('--external-styles element-plus') })

    // And removing Components({ resolvers: [ElementPlusResolver()] }) requires confirmation
    writeFileSync(resolve(noThemeRoot, 'src/pages/403.vue'), '<script setup lang="ts">\nimport { ElResult } from "element-plus"\n</script>\n<template><ElResult /></template>\n')
    const gatedPlan = planMigration({ root: noThemeRoot })
    expect(gatedPlan.status).toBe('manual-review')
    expect(gatedPlan.unresolvedPlugins).toHaveLength(2)
    expect(gatedPlan.manualReview.some(item => item.code === 'resolver-side-effects')).toBe(true)
    expect(gatedPlan.detectedPlugins.length).toBe(
      gatedPlan.plannedRemovals.length + gatedPlan.retainedPlugins.length + gatedPlan.unresolvedPlugins.length,
    )
  })

  test('7-10 & 12. completes full end-to-end cleanup across functional vite/vitest/tsconfig/eslint/package.json with auto-discovered verification and idempotency', { timeout: 180_000 }, async () => {
    const root = createAppFixture()

    // Step 1: migrate source code
    const session = await openSession({
      root,
      importsDts: 'src/web.auto-imports.d.ts',
      componentsDts: 'src/web.components.d.ts',
    })
    const migrated = migrate(session)
    expect(migrated.status).toBe('complete')
    expect(migrated.manual).toEqual([])

    // Step 2: plan migration and verify plugin accounting invariant + stages
    const plan = planMigration({ root })
    expect(plan.status).toBe('ready')
    expect(plan.detectedPlugins).toHaveLength(3)
    expect(plan.plannedRemovals).toHaveLength(3)
    expect(plan.retainedPlugins).toHaveLength(0)
    expect(plan.unresolvedPlugins).toHaveLength(0)
    expect(plan.detectedPlugins.length).toBe(
      plan.plannedRemovals.length + plan.retainedPlugins.length + plan.unresolvedPlugins.length,
    )
    expect(plan.stages).toEqual({
      staticMigration: 'completed',
      infrastructureCleanup: 'incomplete',
      projectVerification: 'not-run',
    })
    expect(plan.verification.status).toBe('not-run')
    expect(plan.dependencyRemovals.map(d => d.plugin).sort()).toEqual([
      'unplugin-auto-import',
      'unplugin-vue-components',
    ])

    // Step 3: finalize --apply executes safe config edits and generated file deletions without editing package.json
    const applied = finalizeMigration({ root, apply: true })
    expect(applied.status).toBe('completed')
    expect(applied.applied).toBe(true)
    expect(applied.verification.status).toBe('not-run')
    expect(applied.stages).toEqual({
      staticMigration: 'completed',
      infrastructureCleanup: 'incomplete',
      projectVerification: 'not-run',
    })

    // Functional vite.web.config.mts preserves Vue, VueRouter, VueI18nPlugin, UnoCSS
    const viteConfig = readFileSync(resolve(root, 'vite.web.config.mts'), 'utf8')
    expect(viteConfig).not.toContain('AutoImport')
    expect(viteConfig).not.toContain('Components')
    expect(viteConfig).not.toContain('ElementPlusResolver')
    expect(viteConfig).toContain('Vue()')
    expect(viteConfig).toContain('VueRouter()')
    expect(viteConfig).toContain('VueI18nPlugin()')
    expect(viteConfig).toContain('UnoCSS()')

    // Functional vitest.config.mts removes AutoImport
    const vitestConfig = readFileSync(resolve(root, 'vitest.config.mts'), 'utf8')
    expect(vitestConfig).not.toContain('AutoImport')
    expect(vitestConfig).toContain('jsdom')

    // tsconfig.web.json, eslint.config.mts, and generated files are all cleaned; package.json awaits package manager
    const tsconfigWeb = readFileSync(resolve(root, 'tsconfig.web.json'), 'utf8')
    expect(tsconfigWeb).not.toContain('web.auto-imports.d.ts')
    expect(tsconfigWeb).not.toContain('web.components.d.ts')
    expect(tsconfigWeb).not.toContain('test.auto-imports.d.ts')
    const eslintConfig = readFileSync(resolve(root, 'eslint.config.mts'), 'utf8')
    expect(eslintConfig).not.toContain('.eslintrc-auto-import.json')
    expect(eslintConfig).toContain('no-console')
    expect(existsSync(resolve(root, 'src/web.auto-imports.d.ts'))).toBe(false)
    expect(existsSync(resolve(root, 'src/web.components.d.ts'))).toBe(false)
    expect(existsSync(resolve(root, 'src/test.auto-imports.d.ts'))).toBe(false)
    expect(existsSync(resolve(root, '.eslintrc-auto-import.json'))).toBe(false)

    // Before package manager uninstall, plan reports remove-dependencies manual review (not already-clean)
    const awaitingDeps = planMigration({ root })
    expect(awaitingDeps.status).toBe('manual-review')
    expect(awaitingDeps.manualReview).toContainEqual(expect.objectContaining({ code: 'remove-dependencies', owner: 'agent' }))
    expect(awaitingDeps.stages.infrastructureCleanup).toBe('incomplete')

    // Step 4: simulate Agent running the native package manager removal command
    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
    expect(pkg.devDependencies['unplugin-auto-import']).toBeDefined()
    expect(pkg.devDependencies['unplugin-vue-components']).toBeDefined()
    delete pkg.devDependencies['unplugin-auto-import']
    delete pkg.devDependencies['unplugin-vue-components']
    writeFileSync(resolve(root, 'package.json'), JSON.stringify(pkg, null, 2))
    expect(pkg.devDependencies['unplugin-vue-router']).toBeDefined()
    expect(pkg.devDependencies.unocss).toBeDefined()

    // Step 5: idempotency — re-running plan and finalize yields already-clean with verification still not-run
    const rePlan = planMigration({ root })
    expect(rePlan.status).toBe('already-clean')
    expect(rePlan.findingsSummary.total).toBe(0)
    expect(rePlan.plannedEdits).toEqual([])
    expect(rePlan.plannedDeletions).toEqual([])
    expect(rePlan.dependencyRemovals).toEqual([])
    expect(rePlan.detectedPlugins).toEqual([])
    expect(rePlan.stages).toEqual({
      staticMigration: 'unverified',
      infrastructureCleanup: 'completed',
      projectVerification: 'not-run',
    })
    expect(rePlan.staticDetection).toEqual({
      imports: 'unavailable-no-registry',
      components: 'registry-free',
      directives: 'registry-free',
    })
    expect(rePlan.verification.status).toBe('not-run')

    const reFinalize = finalizeMigration({ root, apply: true })
    expect(reFinalize.status).toBe('already-clean')
    expect(reFinalize.applied).toBe(false)

    const postSession = await openSession({
      root,
      mode: { imports: 'off', components: 'warn', directives: 'off' },
      reportUnknownComponents: true,
    })
    const postCheck = check(postSession, { report: false })
    expect(postCheck).toMatchObject({ status: 'complete', summary: { total: 0 } })
  })

  test('10b. never executes user scripts or modifies package.json during plan/finalize and keeps verification not-run', async () => {
    const root = createAppFixture()
    const session = await openSession({
      root,
      importsDts: 'src/web.auto-imports.d.ts',
      componentsDts: 'src/web.components.d.ts',
    })
    migrate(session)

    // Even if build:web would fail when run, finalize only performs deterministic cleanup and marks verification not-run
    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
    pkg.scripts['build:web'] = 'node -e "process.exit(1)"'
    const pkgRaw = JSON.stringify(pkg, null, 2)
    writeFileSync(resolve(root, 'package.json'), pkgRaw)

    const result = finalizeMigration({ root, apply: true })
    expect(result.status).toBe('completed')
    expect(result.applied).toBe(true)
    expect(result.verification).toMatchObject({ status: 'not-run' })
    expect(result.stages).toEqual({
      staticMigration: 'completed',
      infrastructureCleanup: 'incomplete',
      projectVerification: 'not-run',
    })
    expect(readFileSync(resolve(root, 'package.json'), 'utf8')).toBe(pkgRaw)
  })

  test('11. blocks check, migrate, and finalize with failed scan status on template-compile-error', async () => {
    const root = createAppFixture({
      'src/pages/Broken.vue': '<template><div v-if /></template>\n',
    })
    const session = await openSession({ root, paths: ['src/pages/Broken.vue'] })
    const checked = check(session, { report: false })
    expect(checked).toMatchObject({
      status: 'failed',
      diagnostics: [{ code: 'template-compile-error', severity: 'error' }],
    })

    const migrated = migrate(session, { dryRun: true })
    expect(migrated).toMatchObject({ status: 'failed', changed: [] })

    const plan = planMigration({ root })
    expect(plan.status).toBe('blocked')
    expect(plan.scanStatus).toBe('failed')
    expect(plan.blockers.some(b => b.code === 'incomplete-scan')).toBe(true)
  })
})

test('P0-P3 linkage: read-only check, strict completion, type promotion, structured audit and partial apply', async () => {
  const root = mkdtempSync(resolve('test/.tmp-acceptance-'))
  scratch.push(root)
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      type: 'module',
      // Fixture-level simulations: they validate workflow control, not a real project build.
      scripts: {
        typecheck: 'node -e "process.exit(0)"',
        build: 'node -e "process.exit(0)"',
        release: 'node scripts/release.mjs src/web.auto-imports.d.ts',
      },
      dependencies: { vue: '^3.5.0' },
      devDependencies: { 'unplugin-auto-import': '^19.0.0' },
    }),
    'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: 'src/web.auto-imports.d.ts' })] }\n",
    'src/web.auto-imports.d.ts': [
      'export {}',
      'declare global {',
      "  const ref: typeof import('vue')['ref']",
      "  const VueRef: typeof import('vue')['Ref']",
      '}',
    ].join('\n'),
    'components.d.ts': "declare module 'vue' { interface GlobalComponents {} }\n",
    'src/main.ts': 'export const value = 1\n',
    'src/typed.ts': "import type { ref } from 'vue'\nconst count = ref(0)\nexport type Result = VueRef<number>\n",
    'src/pages/a.spec.ts': 'export const value = 1\n',
    '.oxlintrc.json': JSON.stringify({ overrides: [{ files: ['src/web.auto-imports.d.ts'], rules: {} }] }),
  }
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(resolve(root, file)), { recursive: true })
    writeFileSync(resolve(root, file), content)
  }

  // P0: check is read-only by default, and completion distinguishes remaining work and skipped tests.
  const session = await openSession({ root })
  const checked = check(session)
  expect(checked.reportFile).toBeUndefined()
  expect(existsSync(resolve(root, '.explicit-imports-report.json'))).toBe(false)
  expect(checked.completeness).toMatchObject({
    status: 'incomplete', reasons: expect.arrayContaining(['manual', 'incomplete-scope']),
  })

  // P1: same-source type imports are promoted deterministically.
  const migrated = migrate(await openSession({ root, paths: ['src/typed.ts'] }))
  expect(migrated.changed).toEqual([resolve(root, 'src/typed.ts')])
  const typed = readFileSync(resolve(root, 'src/typed.ts'), 'utf8')
  expect(typed).toContain("import { ref } from 'vue'")
  expect(typed).toContain("import type { Ref as VueRef } from 'vue'")

  // P2: audit exposes config references and the skipped test scope.
  const audit = auditProject({ root })
  expect(audit.preflight.tests).toMatchObject({ discovered: 1, included: 0, skipped: 1 })
  expect(audit.configReferences).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'script', file: resolve(root, 'package.json'), manualReview: true }),
    expect.objectContaining({ kind: 'oxlint', file: resolve(root, '.oxlintrc.json'), manualReview: true }),
  ]))

  // P3: safe cleanup applies, but the generated file referenced by a script and oxlint is kept.
  const finalized = finalizeMigration({ root, apply: true })
  expect(finalized).toMatchObject({
    applied: true, applyState: 'partial', status: 'manual-review',
    completeness: { status: 'incomplete' },
  })
  expect(existsSync(resolve(root, 'src/web.auto-imports.d.ts'))).toBe(true)
  expect(readFileSync(resolve(root, 'vite.config.ts'), 'utf8')).not.toContain('AutoImport')
  const issues = [...finalized.blockers, ...finalized.manualReview]
  expect(issues.length).toBeGreaterThan(0)
  for (const issue of issues) {
    expect(issue.owner).toMatch(/^(agent|developer|tool)$/)
    expect(issue.reason).toBeTruthy()
    expect(issue.nextStep).toBeTruthy()
  }
  expect(finalized.manualReview).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'script-consumer', file: resolve(root, 'package.json'), owner: 'developer' }),
    expect.objectContaining({ code: 'oxlint-consumer', file: resolve(root, '.oxlintrc.json'), owner: 'agent' }),
  ]))
  expect(finalized.completeness.status).not.toBe('completed')
})

test('builds, typechecks and renders real Vue after resolver and registry cleanup', { timeout: 240_000 }, async () => {
  const root = mkdtempSync(resolve('test/.tmp-acceptance-real-'))
  scratch.push(root)
  const vite = 'node node_modules/vite/bin/vite.js'
  const files = {
    'package.json': JSON.stringify({
      name: 'real-vue-exit-fixture', private: true, type: 'module',
      scripts: {
        typecheck: 'node node_modules/typescript/bin/tsc --noEmit',
        build: `${vite} build && ${vite} build --ssr src/render.ts --outDir dist/ssr && node dist/ssr/render.js`,
      },
      devDependencies: { 'unplugin-auto-import': '1', 'unplugin-vue-components': '1' },
    }),
    'vite.config.mts': `
      import vue from '@vitejs/plugin-vue'
      import { templateCompilerOptions } from '@tresjs/core'
      import AutoImport from 'unplugin-auto-import/vite'
      import Components from 'unplugin-vue-components/vite'
      import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'
      export default { plugins: [
        vue({ ...templateCompilerOptions }),
        AutoImport({ dts: 'src/auto-imports.d.ts' }),
        Components({ dts: 'src/components.d.ts', resolvers: [ElementPlusResolver()] }),
      ] }
    `,
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', skipLibCheck: true },
      include: ['src/**/*.ts', 'src/**/*.d.ts'],
    }),
    'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>',
    'src/main.ts': "import { createApp } from 'vue'; import App from './App.vue'; import 'element-plus/dist/index.css'; createApp(App).mount('#app')",
    'src/render.ts': `
      import { createSSRApp } from 'vue'
      import { renderToString } from 'vue/server-renderer'
      import App from './App.vue'
      const html = await renderToString(createSSRApp(App))
      for (const expected of ['class="el-button"', 'data-loading="active"', 'local: 7', '<TresCanvas', '<TresMesh', '<primitive']) {
        if (!html.includes(expected)) throw new Error('Missing SSR output: ' + expected + ' in ' + html)
      }
      console.log('SSR verified:', html)
    `,
    'src/App.vue': `<script setup lang="ts">
      const count = useCounter()
      </script>
      <template>
        <main v-loading="true">
          <ElButton><LocalPanel :count="count" /></ElButton>
          <TresCanvas><TresMesh/><primitive/></TresCanvas>
        </main>
      </template>`,
    'src/LocalPanel.vue': '<script setup lang="ts">defineProps<{ count: number }>()</script><template><span>local: {{ count }}</span></template>',
    'src/useCounter.ts': 'export const useCounter = () => ref(7)',
    'src/vue.d.ts': "/// <reference types=\"vite/client\" />\ndeclare module '*.vue' { import type { DefineComponent } from 'vue'; const component: DefineComponent; export default component }",
    'src/auto-imports.d.ts': "export {}; declare global { const ref: typeof import('vue').ref; const useCounter: typeof import('./useCounter').useCounter }",
    'src/components.d.ts': `export {}; declare module 'vue' {
      interface GlobalComponents {
        ElButton: typeof import('element-plus').ElButton
        LocalPanel: typeof import('./LocalPanel.vue').default
      }
      interface GlobalDirectives { vLoading: typeof import('element-plus').ElLoadingDirective }
    }`,
    'node_modules/@tresjs/core/package.json': '{"name":"@tresjs/core","type":"module","exports":"./index.js"}',
    'node_modules/@tresjs/core/index.js': `
      const customTags = new Set(['TresCanvas', 'TresMesh', 'primitive'])
      export const templateCompilerOptions = { template: { compilerOptions: { isCustomElement: tag => customTags.has(tag) } } }
    `,
    'node_modules/unplugin-auto-import/package.json': '{"name":"unplugin-auto-import","type":"module","exports":{"./vite":"./vite.js"}}',
    'node_modules/unplugin-auto-import/vite.js': "export default () => ({ name: 'fixture-legacy-auto-import' })",
    'node_modules/unplugin-vue-components/package.json': '{"name":"unplugin-vue-components","type":"module","exports":{"./vite":"./vite.js","./resolvers":"./resolvers.js"}}',
    'node_modules/unplugin-vue-components/vite.js': "export default () => ({ name: 'fixture-legacy-components' })",
    'node_modules/unplugin-vue-components/resolvers.js': 'export const ElementPlusResolver = () => () => undefined',
    'node_modules/element-plus/package.json': '{"name":"element-plus","type":"module","exports":{".":{"types":"./index.d.ts","default":"./index.js"},"./dist/index.css":"./dist/index.css"}}',
    'node_modules/element-plus/index.js': `
      import { defineComponent, h } from 'vue'
      export const ElButton = defineComponent({
        setup(_, { slots }) { return () => h('button', { class: 'el-button' }, slots.default?.()) },
      })
      export const ElLoadingDirective = {
        getSSRProps(binding) { return binding.value ? { 'data-loading': 'active' } : {} },
      }
    `,
    'node_modules/element-plus/index.d.ts': "import type { DefineComponent, Directive } from 'vue'; export const ElButton: DefineComponent; export const ElLoadingDirective: Directive<HTMLElement, boolean>",
    'node_modules/element-plus/dist/index.css': '.el-button { border: 1px solid currentColor }',
  }
  for (const [file, content] of Object.entries(files)) {
    const path = resolve(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  mkdirSync(resolve(root, 'node_modules/@vitejs'), { recursive: true })
  for (const dependency of ['vue', 'vite', '@vitejs/plugin-vue', 'typescript']) {
    symlinkSync(resolve('node_modules', dependency), resolve(root, 'node_modules', dependency))
  }

  const session = await openSession({ root })
  const migrated = migrate(session)
  expect(migrated).toMatchObject({ status: 'complete', changed: [resolve(root, 'src/App.vue'), resolve(root, 'src/useCounter.ts')], manual: [] })
  const app = readFileSync(resolve(root, 'src/App.vue'), 'utf8')
  expect(app).toContain('ElLoadingDirective as vLoading')
  expect(app).toContain('<TresCanvas><TresMesh/><primitive/></TresCanvas>')
  expect(app.split('</script>')[0]).not.toContain('TresMesh')
  const isCustomElement = session.project.options.isCustomElement
  expect(planMigration({ root, isCustomElement })).toMatchObject({ status: 'ready', findingsSummary: { total: 0 } })

  const applied = finalizeMigration({ root, isCustomElement, apply: true })
  if (applied.status !== 'completed') {
    throw new Error(JSON.stringify({ status: applied.status, diagnostics: applied.diagnostics, blockers: applied.blockers,
      manualReview: applied.manualReview, verification: applied.verification }))
  }
  expect(applied).toMatchObject({
    applied: true,
    stages: { staticMigration: 'completed', infrastructureCleanup: 'incomplete', projectVerification: 'not-run' },
    verification: { status: 'not-run' },
  })
  for (const file of ['src/auto-imports.d.ts', 'src/components.d.ts', 'dist']) expect(existsSync(resolve(root, file))).toBe(false)
  expect(readFileSync(resolve(root, 'vite.config.mts'), 'utf8')).not.toMatch(/unplugin-auto-import|unplugin-vue-components/)
  // Agent runs real project typecheck and build in the workspace
  execFileSync('npm', ['run', 'typecheck'], { cwd: root, encoding: 'utf8' })
  expect(execFileSync('npm', ['run', 'build'], { cwd: root, encoding: 'utf8' })).toContain('SSR verified:')
  // Simulate native package manager removal of legacy dependencies
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  delete pkg.devDependencies['unplugin-auto-import']
  delete pkg.devDependencies['unplugin-vue-components']
  writeFileSync(resolve(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  expect(planMigration({ root, isCustomElement })).toMatchObject({
    status: 'already-clean',
    stages: { staticMigration: 'unverified', infrastructureCleanup: 'completed', projectVerification: 'not-run' },
    staticDetection: { imports: 'unavailable-no-registry', components: 'registry-free', directives: 'registry-free' },
  })
  expect(finalizeMigration({ root, isCustomElement, apply: true }).status).toBe('already-clean')
})
