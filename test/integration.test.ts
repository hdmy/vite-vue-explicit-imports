import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'pathe'
import { build, createLogger, createServer } from 'vite'
import pkg from '../package.json'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { check, explicitImports, mergeReport, migrate, openSession } from '../src/index'
import type { Finding, Report } from '../src/index'

const scratch: string[] = []
const screen = 'src/pages/index.ts'
const original = 'export const counter = ref(0)\n'
const views = 'src/components/Panel.vue'
const declarations = [
  'export {}',
  "declare global { const ref: typeof import('vue').ref; const local: typeof import('./local').local }",
].join('\n')

function createProject(files: Record<string, string> = {}): string {
  const root = mkdtempSync(resolve('test/.tmp-'))
  scratch.push(root)
  for (const [file, contents] of Object.entries({
    'src/auto-imports.d.ts': declarations,
    'src/local.ts': 'export const local = () => 1',
    [screen]: original,
    [views]: '<template><ElButton /></template>',
    'components.d.ts': "declare module 'vue' { export interface GlobalComponents { ElButton: typeof import('element-plus/es').ElButton } }",
    ...files,
  })) {
    const path = resolve(root, file)
    mkdirSync(resolve(path, '..'), { recursive: true })
    writeFileSync(path, contents)
  }
  return root
}

function readReport(root: string, path = '.explicit-imports-report.json'): Report {
  return JSON.parse(readFileSync(resolve(root, path), 'utf8'))
}

function withoutRegistries(): string {
  const root = createProject()
  rmSync(resolve(root, 'src/auto-imports.d.ts'))
  rmSync(resolve(root, 'components.d.ts'))
  return root
}

const importsOnly = { imports: 'strict', components: 'off', directives: 'off' } as const

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('runner and reports', () => {
  test('checks directory and glob filters, honors excludes, and writes the report to a custom path', async () => {
    const root = createProject({ 'src/pages/ignore.ts': 'ref(1)' })
    const session = await openSession({ root, paths: ['src/pages', 'src/components/*.vue'], exclude: ['**/ignore.ts'] })
    const result = check(session, { report: 'reports/result.json' })
    expect(result.report.findings.map(item => item.name)).toEqual(['ElButton', 'ref'])
    expect(result.summary).toEqual({
      total: 2, imports: 1, components: 1, directives: 0,
      directories: {
        'src/components': { total: 1, imports: 0, components: 1, directives: 0 },
        'src/pages': { total: 1, imports: 1, components: 0, directives: 0 },
      },
    })
    expect(readReport(root, 'reports/result.json')).toEqual(result.report)
    expect(check(session, { report: false }).reportFile).toBeUndefined()
    expect(existsSync(resolve(root, '.explicit-imports-report.json'))).toBe(false)

    const first = result.report.findings[0]
    expect(mergeReport(result.report, first.file, []).findings).toEqual(result.report.findings.slice(1))
    const updated: Finding = { ...first, line: 7 }
    expect(mergeReport(result.report, first.file, [updated]).findings).toEqual([updated, result.report.findings[1]])
  })

  test('uses resolved Vite aliases and falls back to tsconfig plus explicit aliases', async () => {
    const root = createProject({
      [screen]: 'local()',
      'vite.config.ts': "import { resolve } from 'node:path'\nexport default { resolve: { alias: { '@vite-source': resolve(import.meta.dirname, 'src') } } }",
      'broken.config.ts': "throw new Error('config failed')",
      'tsconfig.json': '{"compilerOptions":{"paths":{"@fallback/*":["src/*"]}}}',
    })
    const resolved = await openSession({ root, paths: [screen] })
    expect(resolved.configError).toBeUndefined()
    expect(check(resolved, { report: false }).report.findings[0].suggestion).toBe("import { local } from '@vite-source/local'")
    expect(existsSync(resolve(root, 'node_modules/.vite-temp'))).toBe(false)
    const fallback = await openSession({ root, config: 'broken.config.ts', paths: [screen], alias: { '@fallback': 'src' } })
    expect(fallback.configError).toContain('config failed')
    expect(check(fallback, { report: false }).report.findings[0].suggestion).toBe("import { local } from '@fallback/local'")
  })

  test('bundles the intended index module after migrating a project with a sibling file', async () => {
    const root = createProject({
      '.unimport-items.json': '[{"from":"./src/utils/index.ts","name":"utility"}]',
      'src/entry.ts': 'export const result = utility()',
      'src/utils.ts': 'export const utility = () => "sibling-file"',
      'src/utils/index.ts': 'export const utility = () => "index-module"',
    })
    const session = await openSession({ root, paths: ['src/entry.ts'], alias: { '@': 'src' } })
    expect(migrate(session).changed).toEqual([resolve(root, 'src/entry.ts')])
    expect(readFileSync(resolve(root, 'src/entry.ts'), 'utf8')).toContain("from '@/utils/index'")
    const bundle = await build({
      root, configFile: false, logLevel: 'silent', resolve: { alias: { '@': resolve(root, 'src') } },
      build: { write: false, lib: { entry: resolve(root, 'src/entry.ts'), formats: ['es'] } },
    })
    const chunks = [bundle].flat().flatMap(result => 'output' in result ? result.output : [])
      .flatMap(output => output.type === 'chunk' ? [output.code] : [])
    expect(chunks.join('')).toContain('index-module')
    expect(chunks.join('')).not.toContain('sibling-file')
  })

  test('ignores an unused components registry when only imports are enabled', async () => {
    const root = withoutRegistries()
    writeFileSync(resolve(root, '.unimport-items.json'), '[{"from":"vue","name":"ref"}]')
    writeFileSync(resolve(root, 'components.d.ts'), 'breaking TS syntax {{{')
    const session = await openSession({ root, mode: importsOnly, componentsDts: 'components.d.ts' })
    expect(session.registry.sources).toEqual({ imports: resolve(root, '.unimport-items.json') })
    expect(check(session, { report: false }).report.findings).toMatchObject([{ name: 'ref' }])
  })

  test('distinguishes dry-run, written edits, and manual findings', async () => {
    const manual = 'src/pages/Manual.vue'
    const root = createProject({ [manual]: '<script>export default {}</script><template>{{ ref(0) }}</template>' })
    const session = await openSession({ root, paths: ['src/pages'] })
    const preview = migrate(session, { dryRun: true })
    expect(preview).toMatchObject({
      changed: [resolve(root, screen)], fixed: [{ name: 'ref' }], manual: [{ name: 'ref', fixable: false }],
    })
    expect(readFileSync(resolve(root, screen), 'utf8')).toBe(original)
    expect(migrate(session)).toEqual(preview)
    expect(readFileSync(resolve(root, screen), 'utf8')).toBe("import { ref } from 'vue'\n" + original)
    expect(migrate(session)).toMatchObject({ changed: [], fixed: [], manual: [{ name: 'ref' }] })
  })
})

describe('Vite plugin', () => {
  test('warns once for an unchanged file and clears stale findings after a clean transform', async () => {
    const root = createProject({ 'src/entry.js': 'export const value = ref(1)' })
    const logger = createLogger('silent')
    const warn = vi.spyOn(logger, 'warn')
    const report = 'reports/dev.json'
    const server = await createServer({
      root, configFile: false, customLogger: logger, server: { middlewareMode: true, ws: false },
      plugins: [
        {
          name: 'simulate-auto-import', enforce: 'pre',
          transform(code, id) { if (id.endsWith('/entry.js')) return "import { ref } from 'vue'\n" + code },
        },
        explicitImports({ mode: 'warn', report }),
      ],
    })
    try {
      await server.transformRequest('/src/entry.js')
      server.moduleGraph.invalidateAll()
      await server.transformRequest('/src/entry.js')
      expect(warn.mock.calls.filter(([message]) => message.includes('src/entry.js'))).toHaveLength(1)
      await vi.waitFor(() => {
        expect(readReport(root, report)).toMatchObject({ source: 'dev', findings: [{ name: 'ref' }] })
      })
      writeFileSync(resolve(root, 'src/entry.js'), 'export const value = 1')
      server.moduleGraph.invalidateAll()
      await server.transformRequest('/src/entry.js')
      await vi.waitFor(() => expect(readReport(root, report).findings).toEqual([]))
    } finally {
      await server.close()
    }
  })

  test('merges a transformed file into a prior report and keeps findings from unvisited files', async () => {
    const root = createProject({ 'src/entry.js': 'export const value = ref(1)' })
    const initial = check(await openSession({ root })).report
    const entry = resolve(root, 'src/entry.js')
    writeFileSync(entry, '// Moved down a line\nexport const value = ref(1)')
    const server = await createServer({
      root, configFile: false, logLevel: 'silent', server: { middlewareMode: true, ws: false },
      plugins: [explicitImports()],
    })
    try {
      await server.transformRequest('/src/entry.js')
      await vi.waitFor(() => expect(readReport(root)).toMatchObject({
        source: 'dev', findings: initial.findings.map(finding => finding.file === entry ? { ...finding, line: 2 } : finding),
      }))
    } finally {
      await server.close()
    }
  })

  test('merges a CLI report written while dev is running and clears its deleted entries', async () => {
    const root = createProject({
      'src/a.js': 'export const a = 1',
      'src/b.js': 'export const b = ref(1)',
    })
    const server = await createServer({
      root, configFile: false, logLevel: 'silent', server: { middlewareMode: true, ws: false },
      plugins: [explicitImports()],
    })
    try {
      const { report } = check(await openSession({ root, paths: ['src/b.js'] }))
      expect(report.findings).toHaveLength(1)
      await server.transformRequest('/src/a.js')
      await vi.waitFor(() => expect(readReport(root)).toMatchObject({ source: 'dev', findings: report.findings }))

      // A second CLI report includes a file the dev server has never transformed.
      const fromCli = check(await openSession({ root, paths: ['src/b.js', screen] })).report
      expect(fromCli.findings).toHaveLength(2)
      const deleted = resolve(root, 'src/b.js')
      rmSync(deleted)
      server.watcher.emit('unlink', deleted)
      await vi.waitFor(() => expect(readReport(root)).toMatchObject({
        source: 'dev', findings: fromCli.findings.filter(finding => finding.file !== deleted),
      }))
    } finally {
      await server.close()
    }
  })

  test('reloads the dev registry after a registry file changes', async () => {
    const root = createProject({ 'src/entry.js': 'export const value = ref(1)' })
    const dump = resolve(root, '.unimport-items.json')
    writeFileSync(dump, '[]')
    const server = await createServer({
      root, configFile: false, logLevel: 'silent', server: { middlewareMode: true, ws: false },
      plugins: [explicitImports()],
    })
    try {
      await server.transformRequest('/src/entry.js')
      await vi.waitFor(() => expect(readReport(root).findings).toEqual([]))
      writeFileSync(dump, '[{"from":"vue","name":"ref"}]')
      server.watcher.emit('change', dump)
      await server.transformRequest('/src/entry.js')
      await vi.waitFor(() => expect(readReport(root).findings).toMatchObject([{ name: 'ref' }]))
    } finally {
      await server.close()
    }
  })

  test('leaves the existing report byte-for-byte when closing without a transform', async () => {
    const root = createProject()
    const { reportFile } = check(await openSession({ root }))
    const original = readFileSync(reportFile!, 'utf8')
    const server = await createServer({
      root, configFile: false, logLevel: 'silent', server: { middlewareMode: true, ws: false },
      plugins: [explicitImports()],
    })
    await server.close()
    expect(readFileSync(reportFile!, 'utf8')).toBe(original)
  })

  test('ignores malformed report JSON and writes valid findings after a transform', async () => {
    const root = createProject({ 'src/entry.js': 'export const value = ref(1)' })
    writeFileSync(resolve(root, '.explicit-imports-report.json'), '{"version":1')
    await build({
      root, configFile: false, logLevel: 'silent',
      plugins: [explicitImports()],
      build: { write: false, rollupOptions: { input: resolve(root, 'src/entry.js') } },
    })
    expect(readReport(root)).toMatchObject({ source: 'build', findings: [{ name: 'ref' }] })
  })

  test('removes a deleted file from the watch report and build warning summary', async () => {
    const root = createProject({
      'src/entry.js': "import './deleted.js'\nexport const value = ref(0)",
      'src/deleted.js': 'ref(1)',
    })
    const deleted = resolve(root, 'src/deleted.js')
    const logger = createLogger('silent')
    const warn = vi.spyOn(logger, 'warn')
    const plugin = explicitImports()
    const watchChange = plugin.watchChange
    if (typeof watchChange !== 'function') throw new Error('Expected a watchChange hook')
    await build({
      root, configFile: false, customLogger: logger,
      plugins: [{
        name: 'simulate-watch-delete',
        enforce: 'pre',
        buildEnd: {
          order: 'pre',
          sequential: true,
          async handler() {
            rmSync(deleted)
            await watchChange.call(this, deleted, { event: 'delete' })
          },
        },
      }, plugin],
      build: { write: false, rollupOptions: { input: resolve(root, 'src/entry.js') } },
    })
    const messages = warn.mock.calls.map(([message]) => message)
    expect(messages.some(message => message.includes('src/deleted.js:'))).toBe(true)
    expect(messages.filter(message => message.includes('finding(s)'))).toEqual([
      '[explicit-imports] 1 finding(s) (1 imports, 0 components, 0 directives).',
    ])
    expect(readReport(root).findings.map(finding => finding.file)).toEqual([resolve(root, 'src/entry.js')])
  })

  test.each([false, true])('the first strict build uses the dump generated in buildStart (explicit: %s)', async explicit => {
    const root = withoutRegistries()
    await expect(build({
      root, configFile: false, logLevel: 'silent',
      plugins: [
        explicitImports({ mode: importsOnly, unimportItems: explicit ? '.unimport-items.json' : undefined, report: false }),
        {
          name: 'generate-auto-imports',
          async buildStart() {
            await Promise.resolve()
            writeFileSync(resolve(root, '.unimport-items.json'), '[{"from":"vue","name":"ref"}]')
          },
        },
      ],
      build: { write: false, rollupOptions: { input: resolve(root, screen) } },
    })).rejects.toThrow(/src\/pages\/index\.ts:1:24[\s\S]*import \{ ref \} from 'vue'/)
  })

  test('fails a strict build when an enabled registry is missing', async () => {
    const root = withoutRegistries()
    const options = {
      root, configFile: false as const, logLevel: 'silent' as const,
      build: { write: false, rollupOptions: { input: resolve(root, screen) } },
    }
    await expect(build({ ...options, plugins: [explicitImports({ mode: 'strict' })] }))
      .rejects.toThrow(/Missing imports registry.*--unimport-items/)
    writeFileSync(resolve(root, '.unimport-items.json'), '[]')
    await expect(build({ ...options, plugins: [explicitImports({ mode: 'strict' })] }))
      .rejects.toThrow(/Missing components registry.*--components-dts/)
    await expect(build({ ...options, plugins: [explicitImports({ mode: importsOnly })] })).resolves.toBeDefined()
  })

  test('fails a strict build with a file location, suggestion and migration hint', async () => {
    const root = createProject({ 'src/entry.js': 'export const value = ref(1)' })
    await expect(build({
      root, configFile: false, logLevel: 'silent',
      plugins: [explicitImports({ mode: 'strict' })],
      build: { write: false, rollupOptions: { input: resolve(root, 'src/entry.js') } },
    })).rejects.toThrow(/src\/entry\.js:1:22[\s\S]*import \{ ref \} from 'vue'[\s\S]*vite-vue-explicit-imports migrate/)
    expect(readReport(root)).toMatchObject({ source: 'build', findings: [{ name: 'ref' }] })
  })

  test.each(['warn', 'off'] as const)('finishes a build in %s mode', async mode => {
    const root = createProject({ 'src/entry.js': 'export const value = ref(1)' })
    const logger = createLogger('silent')
    const warn = vi.spyOn(logger, 'warn')
    await build({
      root, configFile: false, customLogger: logger,
      plugins: [explicitImports({ mode, report: mode === 'warn' })],
      build: { write: false, rollupOptions: { input: resolve(root, 'src/entry.js') } },
    })
    const messages = warn.mock.calls.map(([message]) => message).filter(message => message.startsWith('[explicit-imports]'))
    if (mode === 'warn') {
      expect(messages).toHaveLength(2)
      expect(messages[1]).toContain('1 finding(s)')
      expect(readReport(root).source).toBe('build')
    } else {
      expect(messages).toEqual([])
      expect(existsSync(resolve(root, '.explicit-imports-report.json'))).toBe(false)
    }
  })
})

describe('built CLI', { timeout: 30_000 }, () => {
  beforeAll(() => {
    execFileSync('pnpm', ['run', 'build'], { stdio: 'pipe' })
  }, 30_000)

  function invoke(root: string, ...args: string[]) {
    return spawnSync(process.execPath, [resolve('dist/cli.mjs'), ...args, '--root', root], { encoding: 'utf8', timeout: 15_000 })
  }

  test('ships executable entry points and supports check, JSON, explicit reports and exit codes', () => {
    const root = createProject()
    for (const file of ['index.mjs', 'index.d.mts', 'vite.mjs', 'vite.d.mts', 'cli.mjs']) {
      expect(existsSync(resolve('dist', file))).toBe(true)
    }
    expect(readFileSync(resolve('dist/cli.mjs'), 'utf8')).toMatch(/^#!\/usr\/bin\/env node/)
    const checkText = invoke(root, 'check', '--report', 'report/custom.json', '--category', 'imports')
    expect(checkText.status).toBe(1)
    expect(checkText.stdout).toContain('src/pages/index.ts')
    expect(checkText.stdout).toContain('src/pages — 1 total, 1 imports')
    expect(readReport(root, 'report/custom.json').findings).toHaveLength(1)
    const checkJSON = invoke(root, 'check', '--json', '--no-report', 'src/components')
    expect(checkJSON.status).toBe(1)
    expect(JSON.parse(checkJSON.stdout)).toMatchObject({ version: 1, findings: [{ name: 'ElButton' }] })
    expect(existsSync(resolve(root, '.explicit-imports-report.json'))).toBe(false)
    const invalid = invoke(root, 'check', '--category', 'wrong')
    expect(invalid.status).toBe(2)
    expect(invalid.stderr).toContain('Invalid category')
  })

  test('fails CLI check and migrate with exit 2 if an enabled registry is missing', () => {
    const root = withoutRegistries()
    for (const command of ['check', 'migrate']) {
      const result = invoke(root, command, '--no-report')
      expect(result.status).toBe(2)
      expect(result.stderr).toMatch(/Missing imports registry.*--unimport-items/)
    }
    writeFileSync(resolve(root, '.unimport-items.json'), '[{"from":"vue","name":"ref"}]')
    expect(invoke(root, 'check', '--no-report').stderr).toMatch(/Missing components registry.*--components-dts/)
    const detected = invoke(root, 'check', '--category', 'imports', '--no-report', '--json')
    expect(detected.status).toBe(1)
    expect(JSON.parse(detected.stdout).findings).toMatchObject([{ name: 'ref' }])
    writeFileSync(resolve(root, screen), 'export const counter = 0')
    expect(invoke(root, 'check', '--category', 'imports', '--no-report').status).toBe(0)
  })

  test('only migrates resolver-styled components when their packages are confirmed', () => {
    const root = createProject()
    const blocked = invoke(root, 'migrate', '--json', views)
    expect(blocked.status).toBe(0)
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      changed: [], manual: [{ name: 'ElButton', reason: expect.stringContaining('--external-styles element-plus') }],
    })
    expect(readFileSync(resolve(root, views), 'utf8')).toBe('<template><ElButton /></template>')
    const allowed = invoke(root, 'migrate', '--json', '--external-styles', 'ant-design-vue', '--external-styles', 'element-plus', views)
    expect(allowed.status).toBe(0)
    expect(JSON.parse(allowed.stdout)).toMatchObject({ changed: [resolve(root, views)], manual: [] })
    expect(readFileSync(resolve(root, views), 'utf8')).toContain("import { ElButton } from 'element-plus'")
  })

  test('accepts repeated list flags alongside comma-separated values', () => {
    const root = createProject({
      [views]: '<template><div v-loading v-focus v-visible v-other /></template>',
      'components.d.ts': "declare module 'vue' { interface GlobalDirectives {"
        + ['Loading', 'Focus', 'Visible', 'Other'].map(name => "v" + name + ": typeof import('directives').v" + name).join(';')
        + '} }',
    })
    const result = invoke(root, 'check', '--category', 'directives', '--no-report', '--json',
      '--ignore-directives', 'loading,visible', '--ignore-directives', 'focus', views)
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout).findings.map((finding: Finding) => finding.name)).toEqual(['other'])
  })

  test('checks and migrates test files only when --include-tests is enabled', () => {
    const tests = ['src/Widget.spec.ts', 'src/test/setup.ts']
    const source = 'export const count = ref(1)\n'
    const root = createProject({ [screen]: 'export const counter = 0', [views]: '<template><div /></template>',
      ...Object.fromEntries(tests.map(file => [file, source])), 'src/test/skipped.ts': source })
    const ignored = invoke(root, 'check', '--no-report', '--json', 'src')
    expect(ignored.status).toBe(0)
    expect(JSON.parse(ignored.stdout).findings).toEqual([])
    const excluded = invoke(root, 'migrate', '--json', 'src')
    expect(JSON.parse(excluded.stdout).changed).toEqual([])
    const included = invoke(root, 'check', '--no-report', '--json', '--include-tests',
      'src', '--exclude', '**/skipped.ts')
    expect(included.status).toBe(1)
    const files = tests.map(file => resolve(root, file))
    expect(JSON.parse(included.stdout).findings.map((finding: Finding) => finding.file)).toEqual(files)
    const changed = invoke(root, 'migrate', '--include-tests', 'src', '--json', '--exclude', '**/skipped.ts')
    expect(changed.status).toBe(0)
    expect(JSON.parse(changed.stdout).changed).toEqual(files)
    for (const file of files) expect(readFileSync(file, 'utf8')).toBe("import { ref } from 'vue'\n" + source)
    expect(readFileSync(resolve(root, 'src/test/skipped.ts'), 'utf8')).toBe(source)
  })

  test('audits with text or JSON and uses the requested finding exit policy', () => {
    const externalMock = "vi.stubGlobal('local', vi.fn())"
    const root = createProject({
      'test/x.spec.ts': externalMock,
      'vitest.config.ts': 'export default {}',
      'src/routes.ts': "import 'vue-router/auto-routes'",
      'vite.web.config.mts': "import { writeFileSync } from 'node:fs'\nwriteFileSync(new URL('./config-was-run', import.meta.url), 'yes')\nexport default {}",
      'custom/imports.d.ts': "export {}; declare global { const local: typeof import('vue').ref }",
      'custom/components.d.ts': 'export {}',
    })
    const flags = ['--config', 'vite.web.config.mts', '--imports-dts', 'custom/imports.d.ts',
      '--components-dts', 'custom/components.d.ts']
    const txt = invoke(root, 'audit', ...flags)
    expect(txt.status).toBe(0)
    expect(txt.stdout).toContain('Global mocks — 1 call(s) in 1 file(s)')
    expect(txt.stdout).toContain('test/x.spec.ts:1:1')
    expect(txt.stdout).toContain('vi.mock')
    expect(txt.stdout).toContain('vue-router/auto-routes')
    const json = invoke(root, 'audit', '--format', 'json', '--fail-on-findings', ...flags)
    expect(json.status).toBe(1)
    expect(JSON.parse(json.stdout)).toMatchObject({
      summary: { total: 2, testFiles: 1, globalMocks: { files: 1, calls: 1, symbols: [{ name: 'local', calls: 1 }] } },
    })
    const shorthand = invoke(root, 'audit', '--json', ...flags)
    expect(shorthand.status).toBe(0)
    expect(JSON.parse(shorthand.stdout)).toEqual(JSON.parse(json.stdout))
    expect(readFileSync(resolve(root, 'test/x.spec.ts'), 'utf8')).toBe(externalMock)
    expect(existsSync(resolve(root, 'config-was-run'))).toBe(false)
    expect(existsSync(resolve(root, '.explicit-imports-report.json'))).toBe(false)
    expect(invoke(createProject(), 'audit', '--fail-on-findings').status).toBe(0)
  })

  test('reports audit argument and configuration errors with exit 2', () => {
    const root = createProject()
    expect(invoke(root, 'audit', '--format', 'csv')).toMatchObject({ status: 2, stderr: expect.stringContaining('Invalid audit format') })
    expect(invoke(root, 'audit', '--format')).toMatchObject({ status: 2, stderr: expect.stringContaining('value is missing') })
    expect(invoke(root, 'audit', '--config', 'missing.mts')).toMatchObject({ status: 2, stderr: expect.stringContaining('missing.mts') })
  })

  test('prints the package version without help text', () => {
    const result = invoke(createProject(), '--version')
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout.trim().split('\n')).toEqual([expect.stringContaining('vite-vue-explicit-imports/' + pkg.version)])
  })

  test('dry-runs migrations then writes changes and exits clean on a new check', () => {
    const root = createProject()
    const preview = invoke(root, 'migrate', '--no-report', '--dry-run', 'src/pages')
    expect(preview.status).toBe(0)
    expect(preview.stdout).toContain('Would update src/pages/index.ts')
    expect(preview.stdout).not.toContain('src/components')
    expect(preview.stdout).toContain('1 file(s), 1 fixable')
    expect(readFileSync(resolve(root, screen), 'utf8')).toBe(original)
    const migration = invoke(root, 'migrate', '--json', 'src/pages')
    expect(migration.status).toBe(0)
    expect(JSON.parse(migration.stdout)).toMatchObject({ changed: [resolve(root, screen)], fixed: [{ name: 'ref' }], manual: [] })
    const verified = invoke(root, 'check', 'src/pages')
    expect(verified.status).toBe(0)
    expect(verified.stdout).toContain('0 total')
  })
})
