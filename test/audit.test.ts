import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'pathe'
import { afterEach, expect, test } from 'vitest'
import { auditProject, check, migrate, openSession, Project } from '../src/index'

const scratch: string[] = []
const importsDts = "export {}; declare global { const ref: typeof import('vue').ref }"
const componentsDts = "declare module 'vue' { interface GlobalComponents { ElButton: typeof import('element-plus').ElButton } }"

function project(files: Record<string, string>) {
  const root = mkdtempSync(resolve('test/.tmp-'))
  scratch.push(root)
  for (const [file, contents] of Object.entries({
    'src/auto-imports.d.ts': importsDts,
    'src/components.d.ts': componentsDts,
    ...files,
  })) {
    const path = resolve(root, file)
    mkdirSync(resolve(path, '..'), { recursive: true })
    writeFileSync(path, contents)
  }
  return root
}

afterEach(() => {
  for (const root of scratch.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('includes tests through the project and session API while respecting scan boundaries', async () => {
  const included = ['src/Widget.spec.ts', 'src/test/setup.ts', 'src/tests/helpers.ts', 'src/__tests__/Widget.ts', 'tests/outside.spec.ts']
  const excluded = ['src/Ignored.test.ts', 'src/.nuxt/auto.spec.ts', 'src/.output/server/test/index.ts',
    'src/node_modules/dep/item.test.ts', 'src/dist/setup.test.ts', 'src/.git/logs/a.spec.ts',
    'src/test/types.d.ts', 'src/e2e/login.spec.ts']
  const source = 'export const state = ref(0)'
  const root = project(Object.fromEntries([...included, ...excluded].map(file => [file, source])))
  expect(new Project({ root }).sourceFiles()).toEqual([])
  expect(new Project({ root, srcDirs: ['src'], includeTests: true }).includes('tests/outside.spec.ts')).toBe(false)
  const session = await openSession({ root, includeTests: true, testRegistry: true, exclude: ['**/Ignored.test.ts'] })
  const files = included.map(file => resolve(root, file)).sort()
  expect(session.files).toEqual(files)
  expect(check(session, { report: false }).report.findings.map(finding => finding.file)).toEqual(files)
  expect(migrate(session, { allowNestedRepos: ['src'] }).changed).toEqual(files)
  for (const file of files) expect(readFileSync(file, 'utf8')).toContain("import { ref } from 'vue'")
  for (const file of excluded) expect(readFileSync(resolve(root, file), 'utf8')).toBe(source)
})

test('reports matched global mocks and component overrides with locations and symbol counts', () => {
  const root = project({
    'src/Widget.spec.ts': [
      "vi.stubGlobal('ref', vi.fn())",
      "globalThis.ref = vi.fn()",
      "vi.stubGlobal('ElButton', ButtonMock)",
      "vi.stubGlobal('unrelated', false)",
      "other.stubGlobal('ref', value)",
      "// vi.stubGlobal('ref', ignored)",
      "const sample = \"globalThis.ref = ignored\"",
      "mount(Widget, { global: { components: { ElButton: ButtonMock, Other: Stub, ['el-button']: Stub } } })",
      "mount(Widget, { global: { stubs: { ElButton: true } } })",
    ].join('\n'),
    'test/setup.ts': "globalThis['ref'] = vi.fn()",
    '__tests__/helpers.js': "vi.stubGlobal('ElButton', ButtonMock)",
    'src/regular.ts': "vi.stubGlobal('ref', vi.fn())",
    'node_modules/dep/file.spec.ts': "vi.stubGlobal('ref', vi.fn())",
    '.output/setup.spec.ts': "vi.stubGlobal('ref', vi.fn())",
  })
  const { findings, summary } = auditProject({ root })
  expect(summary).toMatchObject({
    testFiles: 3, total: 7, byKind: { 'global-mock': 5, 'global-component': 2 },
    globalMocks: { files: 3, calls: 5, symbols: [{ name: 'ref', calls: 3 }, { name: 'ElButton', calls: 2 }] },
  })
  expect(findings.filter(finding => finding.kind === 'global-mock')).toContainEqual(expect.objectContaining({
    file: resolve(root, 'src/Widget.spec.ts'), line: 2, column: 1, name: 'ref', message: expect.stringContaining('vi.mock'),
  }))
  expect(findings.filter(finding => finding.kind === 'global-component').map(finding => finding.name)).toEqual(['ElButton', 'el-button'])
  expect(findings.filter(finding => finding.kind === 'global-component').every(finding => finding.message.includes('global.stubs'))).toBe(true)
})

test('detects declared submodules and nested Git markers inside source directories only', () => {
  const root = project({
    '.gitmodules': '[submodule "asset library"]\n\tpath = "src/asset library"\n[submodule "outside"]\n\tpath = shared/outside\n[submodule "uninitialized"]\n\tpath = src/uninitialized\n',
    'src/asset library/.git': 'gitdir: ../../.git/modules/asset library',
    'src/not-checked-out/.keep': '',
    'src/nested/.git/HEAD': 'ref: refs/heads/main',
    'src/linked/.git': 'gitdir: somewhere',
    '.git/HEAD': 'ref: refs/heads/main',
    'src/node_modules/dep/.git': 'gitdir: ignored',
    'shared/outside/.git': 'gitdir: ignored',
  })
  const { findings } = auditProject({ root })
  expect(findings.map(finding => finding.name).sort()).toEqual(['src/asset library', 'src/linked', 'src/nested', 'src/uninitialized'])
  expect(findings[0]).toMatchObject({ file: resolve(root, '.gitmodules'), line: 2, column: 1 })
})

test('reports Vitest AutoImport drift and missing aliases without executing project configs', () => {
  const root = project({
    'vite.web.config.mts': "import { writeFileSync } from 'node:fs'\nwriteFileSync('config-was-run', 'bad')\nexport default {}",
    'vitest.config.ts': [
      "import AutoImport from 'unplugin-auto-import/vite'",
      "export default { plugins: [AutoImport()], test: { alias: { 'virtual:covered': './stub.ts' } } }",
    ].join('\n'),
    'src/routes.ts': [
      "import { routes } from 'vue-router/auto-routes'",
      "const loaded = import('virtual:covered')",
      "export { routes as other } from 'virtual:missing'",
      "import type { A } from 'virtual:type-only'",
      "export { type B } from 'virtual:exported-type'",
      "const notAnImport = 'virtual:just-a-string'",
    ].join('\n'),
    'src/Widget.spec.ts': "import 'virtual:from-test'\nimport 'virtual:covered'",
    'src/View.vue': "<template><div /></template>\n<script setup lang=\"ts\">\nimport '~/theme'\nimport 'virtual:view'\n</script>",
  })
  const { findings } = auditProject({ root, config: 'vite.web.config.mts' })
  expect(findings.map(finding => [finding.name, finding.line])).toEqual([
    ['vue-router/auto-routes', 1], ['virtual:missing', 3], ['virtual:view', 4], ['virtual:from-test', 1], ['unplugin-auto-import', 1],
  ])
  expect(findings.at(-1)?.message).toContain('Vite config has no direct AutoImport reference')
})

test('recognizes route plugins, regex aliases, resolveId stubs and merged Vite configs', () => {
  const root = project({
    'vite.config.ts': "export default { resolve: { alias: [{ find: /^virtual:theme/, replacement: './theme' }] } }",
    'vitest.config.ts': [
      "import { mergeConfig } from 'vitest/config'",
      "import shared from './vite.config'",
      "import Pages from 'vue-router/vite'",
      "export default mergeConfig(shared, { plugins: [Pages(), { resolveId(id) { if (id === 'virtual:stub') return id } }] })",
    ].join('\n'),
    'src/routes.ts': "import 'vue-router/auto-routes'; import 'virtual:theme-dark'; import 'virtual:stub'; import 'virtual:unknown'",
  })
  expect(auditProject({ root }).findings).toMatchObject([{ kind: 'vitest-virtual-module', name: 'virtual:unknown' }])
})

test('rejects malformed or explicitly missing audit inputs and accepts named registries', () => {
  const root = project({
    'custom/imports.d.ts': importsDts.replaceAll('ref', 'computed'),
    'custom/components.d.ts': componentsDts,
    'broken.config.ts': 'export default {',
    'tests/override.ts': "vi.stubGlobal('computed', fn)",
  })
  expect(() => auditProject({ root, config: 'missing.config.mts' })).toThrow(/Audit input file does not exist/)
  expect(() => auditProject({ root, importsDts: 'missing.d.ts' })).toThrow(/Audit input file does not exist/)
  expect(() => auditProject({ root, config: 'broken.config.ts' })).toThrow(/Could not parse config/)
  expect(auditProject({ root, importsDts: 'custom/imports.d.ts', componentsDts: 'custom/components.d.ts' })).toMatchObject({
    sources: { imports: resolve(root, 'custom/imports.d.ts'), components: resolve(root, 'custom/components.d.ts') },
    findings: [{ name: 'computed' }],
  })
})

test('reports preflight test scope, nested repositories, and manual decisions', () => {
  const directives = "declare module 'vue' { interface GlobalDirectives { vLoading: typeof import('element-plus').ElLoadingDirective } }"
  const root = project({
    'components.d.ts': directives,
    'vite.config.ts': [
      "import Components from 'unplugin-vue-components/vite'",
      "import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'",
      "export default { plugins: [Components({ resolvers: [ElementPlusResolver()] })] }",
    ].join('\n'),
    'tests/root.spec.ts': 'export const count = 0',
    'src/nested/.git/HEAD': 'ref: refs/heads/main',
    'src/nested/view.ts': 'export const value = 1',
    ...Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`src/Page${index}.vue`, '<template><div v-loading /></template>'])),
  })
  const audit = auditProject({ root })
  expect(audit.preflight.tests).toEqual({ discovered: 1, included: 0, skipped: 1, skippedFiles: ['tests/root.spec.ts'] })
  expect(audit.preflight.nestedRepos).toMatchObject([{ path: 'src/nested' }])
  expect(audit.preflight.manualDecisions).toContainEqual(expect.objectContaining({
    code: 'resolver-side-effects', file: resolve(root, 'vite.config.ts'), action: expect.stringContaining('--external-styles'),
  }))
  expect(audit.preflight.manualDecisions).toContainEqual(expect.objectContaining({
    code: 'directive-strategy', message: expect.stringContaining('v-loading'), action: expect.stringContaining('side effects'),
  }))
  expect(auditProject({ root, includeTests: true }).preflight.tests).toMatchObject({ discovered: 1, included: 1, skipped: 0 })
  expect(auditProject({ root, externalStyles: ['element-plus'] }).preflight.manualDecisions
    .filter(item => item.code === 'resolver-side-effects')).toEqual([])
})

test('groups test global mocks and component overrides into resolved agent tasks', () => {
  const root = project({
    'src/auto-imports.d.ts': [
      'export {}',
      'declare global {',
      "  const ref: typeof import('vue').ref",
      "  const useRoute: typeof import('vue-router').useRoute",
      '}',
    ].join('\n'),
    'src/pages/__tests__/history.spec.ts': [
      "import { useRoute } from 'vue-router'",
      "vi.stubGlobal('useRoute', vi.fn())",
      'globalThis.ref = vi.fn()',
      "vi.stubGlobal('ElButton', Mock)",
      "vi.stubGlobal('mystery', Mock)",
    ].join('\n'),
    'tests/other.spec.ts': [
      'vi.stubGlobal("ref", vi.fn())',
      "mount(Widget, { global: { components: { ElButton: Mock } } })",
    ].join('\n'),
  })
  const { tasks, summary } = auditProject({ root })
  expect(tasks).toContainEqual(expect.objectContaining({
    kind: 'test-global-mock', symbol: 'ref', module: 'vue', sourceResolution: 'resolved', autoFixable: false,
    affectedFiles: [resolve(root, 'src/pages/__tests__/history.spec.ts'), resolve(root, 'tests/other.spec.ts')],
    suggestedAction: 'review-module-mock', verification: ['run-affected-tests'],
    locations: expect.arrayContaining([
      expect.objectContaining({ file: resolve(root, 'src/pages/__tests__/history.spec.ts'), line: 3 }),
    ]),
  }))
  expect(tasks).toContainEqual(expect.objectContaining({
    kind: 'test-global-mock', symbol: 'useRoute', module: 'vue-router', sourceResolution: 'resolved',
  }))
  expect(tasks).toContainEqual(expect.objectContaining({
    kind: 'test-global-mock', symbol: 'ElButton', module: 'element-plus', sourceResolution: 'resolved',
  }))
  expect(tasks).toContainEqual(expect.objectContaining({
    kind: 'test-global-component', symbol: 'ElButton', module: 'element-plus',
    suggestedAction: 'review-global-stub', affectedFiles: [resolve(root, 'tests/other.spec.ts')],
  }))
  expect(tasks.some(task => task.symbol === 'mystery')).toBe(false)
  expect(summary.tasks).toBe(tasks.length)
})

test('marks conflicting mock sources unresolved with candidates instead of guessing', () => {
  const root = project({
    'src/auto-imports.d.ts': "export {}\ndeclare global { const useRoute: typeof import('vue-router').useRoute }",
    'tests/a.spec.ts': "import { useRoute } from 'other-a'\nvi.stubGlobal('useRoute', vi.fn())",
    'tests/b.spec.ts': "import { useRoute } from 'other-b'\nvi.stubGlobal('useRoute', vi.fn())",
  })
  const task = auditProject({ root }).tasks.find(item => item.kind === 'test-global-mock')!
  expect(task).toMatchObject({
    symbol: 'useRoute', sourceResolution: 'unresolved', candidates: ['other-a', 'other-b', 'vue-router'],
    affectedFiles: [resolve(root, 'tests/a.spec.ts'), resolve(root, 'tests/b.spec.ts')],
  })
  expect(task.module).toBeUndefined()
})

test('warns about high-frequency directives and per-entry style and registration gaps', () => {
  const pages = Object.fromEntries(Array.from({ length: 5 }, (_, index) =>
    [`src/pages/Page${index}.vue`, '<template><div v-loading /></template>']))
  const root = project({
    'src/components.d.ts': "declare module 'vue' { interface GlobalDirectives { vLoading: typeof import('element-plus').ElLoadingDirective } }",
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'src/main.ts': [
      "import { createApp } from 'vue'",
      "import 'element-plus/dist/index.css'",
      "import { ElLoading } from 'element-plus'",
      "import { createPinia } from 'pinia'",
      'const app = createApp({})',
      'const pinia = createPinia()',
      'app.use(ElLoading)',
      'app.use(pinia)',
    ].join('\n'),
    'src/dev/offline-main.ts': [
      "import { createApp } from 'vue'",
      "import 'element-plus/dist/index.css'",
      'createApp({})',
    ].join('\n'),
    'src/legacy-main.ts': [
      "import { createApp } from 'vue'",
      'const app = createApp({})',
    ].join('\n'),
    ...pages,
  })
  const audit = auditProject({ root })
  expect(audit.preflight.directives).toEqual([
    { name: 'v-loading', occurrences: 5, files: 5, defaultStrategy: 'local-explicit', registeredGlobally: false, module: 'element-plus' },
  ])
  expect(audit.preflight.entries.discovered).toMatchObject([
    { file: resolve(root, 'src/dev/offline-main.ts'), source: 'create-app', styles: ['element-plus'], uses: [] },
    { file: resolve(root, 'src/legacy-main.ts'), source: 'create-app', styles: [], uses: [] },
    { file: resolve(root, 'src/main.ts'), source: 'html', styles: ['element-plus'], uses: ['ElLoading', 'pinia'] },
  ])
  expect(audit.preflight.entries.styles).toEqual([])
  expect(audit.preflight.entries.gaps).toEqual([
    { kind: 'style', name: 'element-plus', missing: [resolve(root, 'src/legacy-main.ts')] },
    { kind: 'use', name: 'ElLoading', missing: [resolve(root, 'src/dev/offline-main.ts'), resolve(root, 'src/legacy-main.ts')] },
    { kind: 'use', name: 'pinia', missing: [resolve(root, 'src/dev/offline-main.ts'), resolve(root, 'src/legacy-main.ts')] },
  ])
  expect(audit.tasks).toContainEqual(expect.objectContaining({
    kind: 'high-frequency-directive', symbol: 'v-loading', module: 'element-plus',
    affectedFiles: pages && Object.keys(pages).map(file => resolve(root, file)).sort(),
    suggestedAction: 'plan-directive-registration',
    locations: expect.arrayContaining([expect.objectContaining({ file: resolve(root, 'src/pages/Page0.vue'), line: 1 })]),
  }))
  expect(audit.tasks).toContainEqual(expect.objectContaining({
    kind: 'style-coverage', symbol: 'element-plus', module: 'element-plus',
    affectedFiles: [resolve(root, 'src/legacy-main.ts')], suggestedAction: 'align-entry-styles',
  }))
  expect(audit.tasks).toContainEqual(expect.objectContaining({
    kind: 'entry-coverage', symbol: 'ElLoading', module: 'element-plus', sourceResolution: 'resolved',
    affectedFiles: [resolve(root, 'src/dev/offline-main.ts'), resolve(root, 'src/legacy-main.ts')],
    suggestedAction: 'align-entry-registrations',
  }))
  expect(audit.tasks).toContainEqual(expect.objectContaining({
    kind: 'entry-coverage', symbol: 'pinia', sourceResolution: 'unresolved',
    affectedFiles: [resolve(root, 'src/dev/offline-main.ts'), resolve(root, 'src/legacy-main.ts')],
  }))
})

test('reports config references from oxlint and package scripts with manual tasks', () => {
  const root = project({
    'vite.config.ts': "import Auto from 'unplugin-auto-import/vite'\nexport default { plugins: [Auto({ dts: 'auto-imports.d.ts', eslintrc: { enabled: true } })] }",
    'vitest.config.ts': "import './auto-imports.d.ts'\nexport default {}",
    'auto-imports.d.ts': 'export {}',
    '.eslintrc-auto-import.json': '{"globals":{}}',
    '.oxlintrc.json': JSON.stringify({
      ignorePatterns: ['auto-imports.d.ts'],
      overrides: [
        { files: ['./auto-imports.d.ts'], rules: {} },
        { files: ['./auto-imports.d.ts'], excludedFiles: ['src/legacy.ts'] },
      ],
    }),
    'package.json': '{"scripts":{"release":"node scripts/release.mjs auto-imports.d.ts"}}',
  })
  const { configReferences, tasks, preflight } = auditProject({ root })
  const target = resolve(root, 'auto-imports.d.ts')
  expect(configReferences).toContainEqual({
    file: resolve(root, '.oxlintrc.json'), kind: 'oxlint', target, removableSafely: true,
    reason: 'Static oxlint ignore pattern.', manualReview: false, jsonPath: ['ignorePatterns', 0],
  })
  // Two overrides referencing the same file stay distinct references.
  expect(configReferences.filter(reference => reference.kind === 'oxlint' && reference.manualReview).map(reference => reference.jsonPath))
    .toEqual([['overrides', 0, 'files', 0], ['overrides', 1, 'files', 0]])
  expect(configReferences).toContainEqual({
    file: resolve(root, '.oxlintrc.json'), kind: 'oxlint', target, removableSafely: false,
    reason: 'Review the oxlint entry that references the generated file.', manualReview: true,
    jsonPath: ['overrides', 0, 'files', 0],
  })
  expect(configReferences).toContainEqual({
    file: resolve(root, 'package.json'), kind: 'script', target, removableSafely: false,
    reason: 'Package script "release" references auto-imports.d.ts. Review it before deleting the generated file.',
    manualReview: true,
  })
  expect(configReferences).toContainEqual(expect.objectContaining({
    file: resolve(root, 'vitest.config.ts'), kind: 'vitest', target, line: 1, manualReview: true,
  }))
  expect(tasks.filter(task => task.kind === 'generated-file-reference')).toMatchObject([
    { affectedFiles: [resolve(root, '.oxlintrc.json')], suggestedAction: 'review-config-reference' },
    { affectedFiles: [resolve(root, 'package.json')], suggestedAction: 'review-config-reference' },
    { affectedFiles: [resolve(root, 'vitest.config.ts')], suggestedAction: 'review-config-reference' },
  ])
  expect(preflight.manualDecisions).toContainEqual(expect.objectContaining({
    code: 'oxlint-consumer', file: resolve(root, '.oxlintrc.json'),
  }))
})


test('keeps a dynamic-config task when the same config also references a generated file', () => {
  const root = project({
    'vite.config.ts': [
      "import AutoImport from 'unplugin-auto-import/vite'",
      "import './auto-imports.d.ts'",
      'export default { plugins: [AutoImport({ resolvers: getResolvers() })] }',
    ].join('\n'),
    'auto-imports.d.ts': 'export {}',
    'src/main.ts': 'export const value = 1',
  })
  const { tasks, configReferences, preflight } = auditProject({ root })
  expect(configReferences).toContainEqual(expect.objectContaining({
    file: resolve(root, 'vite.config.ts'), target: resolve(root, 'auto-imports.d.ts'), manualReview: true,
  }))
  expect(preflight.manualDecisions).toContainEqual(expect.objectContaining({
    code: 'dynamic-config', file: resolve(root, 'vite.config.ts'),
  }))
  expect(tasks).toContainEqual(expect.objectContaining({
    kind: 'dynamic-config', affectedFiles: [resolve(root, 'vite.config.ts')],
  }))
  expect(tasks).toContainEqual(expect.objectContaining({
    kind: 'generated-file-reference', affectedFiles: [resolve(root, 'vite.config.ts')],
  }))
})

test('scans .vue test files through the same project test scope', () => {
  const root = project({
    'src/Widget.spec.vue': '<script setup lang="ts">\nvi.stubGlobal(\'ref\', vi.fn())\n</script>',
    'src/e2e/login.spec.ts': "vi.stubGlobal('ref', vi.fn())",
  })
  const audit = auditProject({ root })
  expect(audit.summary.testFiles).toBe(audit.preflight.tests.discovered)
  expect(audit.preflight.tests.discovered).toBe(1)
  expect(audit.findings).toContainEqual(expect.objectContaining({
    kind: 'global-mock', name: 'ref', file: resolve(root, 'src/Widget.spec.vue'),
  }))
  expect(audit.findings.some(finding => finding.file === resolve(root, 'src/e2e/login.spec.ts'))).toBe(false)
  const task = audit.tasks.find(item => item.kind === 'test-scope')
  expect(task?.affectedFiles).toEqual([resolve(root, 'src/Widget.spec.vue')])
})

test('uses dedicated and auto-discovered test registries in standalone audit', () => {
  const dedicatedRoot = project({
    'src/auto-imports.d.ts': "export {}\ndeclare global { const ref: typeof import('vue').ref }",
    'tests/auto-imports.d.ts': "export {}\ndeclare global { const testHelper: typeof import('test-kit').testHelper }",
    'tests/example.spec.ts': "vi.stubGlobal('testHelper', vi.fn())",
  })
  const dedicated = auditProject({ root: dedicatedRoot, testRegistry: { importsDts: 'tests/auto-imports.d.ts' } })
  expect(dedicated.testRegistrySource).toBe('dedicated')
  expect(dedicated.testSources).toEqual({ imports: resolve(dedicatedRoot, 'tests/auto-imports.d.ts') })
  expect(dedicated.findings).toContainEqual(expect.objectContaining({
    kind: 'global-mock', name: 'testHelper', file: resolve(dedicatedRoot, 'tests/example.spec.ts'),
  }))
  expect(dedicated.tasks).toContainEqual(expect.objectContaining({
    kind: 'test-global-mock', symbol: 'testHelper', module: 'test-kit', sourceResolution: 'resolved',
  }))

  const autoRoot = project({
    'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport()] }",
    'vitest.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: './tests/vitest-auto-imports.d.ts' })] }",
    'auto-imports.d.ts': "export {}\ndeclare global { const ref: typeof import('vue').ref }",
    'tests/vitest-auto-imports.d.ts': "export {}\ndeclare global { const vitestHelper: typeof import('vitest-kit').vitestHelper }",
    'tests/example.spec.ts': "vi.stubGlobal('vitestHelper', vi.fn())",
  })
  const auto = auditProject({ root: autoRoot })
  expect(auto.testRegistrySource).toBe('auto-discovered')
  expect(auto.testSources).toEqual({ imports: resolve(autoRoot, 'tests/vitest-auto-imports.d.ts') })
  expect(auto.findings).toContainEqual(expect.objectContaining({
    kind: 'global-mock', name: 'vitestHelper', file: resolve(autoRoot, 'tests/example.spec.ts'),
  }))
  expect(auto.tasks).toContainEqual(expect.objectContaining({
    kind: 'test-global-mock', symbol: 'vitestHelper', module: 'vitest-kit', sourceResolution: 'resolved',
  }))
})

test('resolves AgentTask sources per file using local bindings and isolates conflicts', () => {
  const root = project({
    'src/auto-imports.d.ts': "export {}\ndeclare global { const useRoute: typeof import('vue-router').useRoute }",
    'tests/aliased.spec.ts': "import { useRoute as customRoute } from 'custom-router'\nvi.stubGlobal('useRoute', vi.fn())\nvoid customRoute",
    'tests/clean.spec.ts': "vi.stubGlobal('useRoute', vi.fn())",
    'tests/conflict.spec.ts': "import { useRoute } from 'other-router'\nvi.stubGlobal('useRoute', vi.fn())",
  })
  const mockTasks = auditProject({ root }).tasks.filter(task => task.kind === 'test-global-mock' && task.symbol === 'useRoute')
  expect(mockTasks).toEqual([
    expect.objectContaining({
      symbol: 'useRoute',
      module: 'vue-router',
      sourceResolution: 'resolved',
      affectedFiles: [resolve(root, 'tests/aliased.spec.ts'), resolve(root, 'tests/clean.spec.ts')],
    }),
    expect.objectContaining({
      symbol: 'useRoute',
      sourceResolution: 'unresolved',
      candidates: ['other-router', 'vue-router'],
      affectedFiles: [resolve(root, 'tests/conflict.spec.ts')],
    }),
  ])
  expect(mockTasks[1].module).toBeUndefined()
})

test('keeps Vitest-only conventional outputs out of app registry and avoids app fallback when Vitest output is missing', () => {
  const vitestOnlyRoot = project({
    'vite.config.ts': 'export default { plugins: [] }',
    'vitest.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport()] }",
    'auto-imports.d.ts': "export {}\ndeclare global { const vitestHelper: typeof import('vitest-kit').vitestHelper }",
    'tests/example.spec.ts': "vi.stubGlobal('vitestHelper', vi.fn())",
  })
  rmSync(resolve(vitestOnlyRoot, 'src/auto-imports.d.ts'))
  const vitestOnlyAudit = auditProject({ root: vitestOnlyRoot })
  expect(vitestOnlyAudit.sources.imports).toBeUndefined()
  expect(vitestOnlyAudit.testRegistrySource).toBe('auto-discovered')
  expect(vitestOnlyAudit.testSources).toEqual({ imports: resolve(vitestOnlyRoot, 'auto-imports.d.ts') })
  expect(vitestOnlyAudit.findings).toContainEqual(expect.objectContaining({
    kind: 'global-mock', name: 'vitestHelper', file: resolve(vitestOnlyRoot, 'tests/example.spec.ts'),
  }))

  const missingVitestRoot = project({
    'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport()] }",
    'vitest.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: './tests/vitest-auto-imports.d.ts' })] }",
    'auto-imports.d.ts': "export {}\ndeclare global { const ref: typeof import('vue').ref }",
    'tests/example.spec.ts': "vi.stubGlobal('ref', vi.fn())",
  })
  rmSync(resolve(missingVitestRoot, 'src/auto-imports.d.ts'))
  const missingVitestAudit = auditProject({ root: missingVitestRoot })
  expect(missingVitestAudit.sources.imports).toBe(resolve(missingVitestRoot, 'auto-imports.d.ts'))
  expect(missingVitestAudit.testRegistrySource).toBe('none')
  expect(missingVitestAudit.testSources).toBeUndefined()
  expect(missingVitestAudit.findings.filter(finding => finding.kind === 'global-mock')).toEqual([])
})

