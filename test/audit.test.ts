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
  const included = ['src/Widget.spec.ts', 'src/test/setup.ts', 'src/tests/helpers.ts', 'src/__tests__/Widget.ts']
  const excluded = ['src/Ignored.test.ts', 'src/.nuxt/auto.spec.ts', 'src/.output/server/test/index.ts',
    'src/node_modules/dep/item.test.ts', 'src/dist/setup.test.ts', 'src/.git/logs/a.spec.ts',
    'src/test/types.d.ts', 'src/e2e/login.spec.ts', 'tests/outside.spec.ts']
  const source = 'export const state = ref(0)'
  const root = project(Object.fromEntries([...included, ...excluded].map(file => [file, source])))
  expect(new Project({ root }).sourceFiles()).toEqual([])
  const session = await openSession({ root, includeTests: true, exclude: ['**/Ignored.test.ts'] })
  const files = included.map(file => resolve(root, file)).sort()
  expect(session.files).toEqual(files)
  expect(check(session, { report: false }).report.findings.map(finding => finding.file)).toEqual(files)
  expect(migrate(session).changed).toEqual(files)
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
    'src/View.vue': "<template><div /></template>\n<script setup lang=\"ts\">\nimport '~/theme'\nimport 'virtual:view'\n</script>",
  })
  const { findings } = auditProject({ root, config: 'vite.web.config.mts' })
  expect(findings.map(finding => [finding.name, finding.line])).toEqual([
    ['vue-router/auto-routes', 1], ['virtual:missing', 3], ['virtual:view', 4], ['unplugin-auto-import', 1],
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
