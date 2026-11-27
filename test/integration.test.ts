import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'pathe'
import { build, createLogger, createServer } from 'vite'
import pkg from '../package.json'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { auditProject, check, explicitImports, loadRegistry, mergeReport, migrate, openSession, planMigration, Project, writeReport } from '../src/index'
import type { Finding, Report, Session } from '../src/index'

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

  test('keeps check read-only unless a report path or report: true is requested', async () => {
    const root = createProject()
    const session = await openSession({ root })
    const implicit = check(session)
    expect(implicit.reportFile).toBeUndefined()
    expect(existsSync(resolve(root, '.explicit-imports-report.json'))).toBe(false)
    expect(implicit.report.completeness).toMatchObject({ status: 'incomplete', reasons: ['manual'] })
    const explicit = check(session, { report: 'reports/explicit.json' })
    expect(explicit.reportFile).toBe(resolve(root, 'reports/explicit.json'))
    expect(readReport(root, 'reports/explicit.json')).toEqual(explicit.report)
    const defaultPath = check(session, { report: true })
    expect(defaultPath.reportFile).toBe(resolve(root, '.explicit-imports-report.json'))
    expect(readReport(root).findings).toEqual(defaultPath.report.findings)
    expect(check(session, { report: false }).reportFile).toBeUndefined()
  })

  test('surfaces the project test scope without scanning tests by default', async () => {
    const testSource = 'export const count = ref(1)\n'
    const root = createProject({ 'src/Widget.spec.ts': testSource, 'tests/root.spec.ts': testSource })
    const session = await openSession({ root })
    expect(session.project.testFiles()).toEqual([resolve(root, 'src/Widget.spec.ts'), resolve(root, 'tests/root.spec.ts')])
    expect(session.project.sourceFiles().some(file => session.project.isTestFile(file))).toBe(false)
    expect(session.testScope).toEqual({ discovered: 2, included: 0, skipped: 2, registry: 'none', includeTests: false })

    const checked = check(session)
    expect(checked.report.scope?.testScope).toEqual(session.testScope)
    expect(checked.completeness).toMatchObject({ status: 'incomplete', reasons: ['manual', 'incomplete-scope'], skippedTests: 2 })

    const migration = migrate(session)
    expect(migration.testScope).toEqual(session.testScope)
    expect(migration.completeness.reasons).toContain('incomplete-scope')
    expect(readFileSync(resolve(root, 'tests/root.spec.ts'), 'utf8')).toBe(testSource)
  })

  test('labels shared and dedicated test registries for included tests', async () => {
    const root = createProject({ 'tests/root.spec.ts': 'export const count = ref(1)' })
    const shared = await openSession({ root, includeTests: true, testRegistry: true })
    expect(shared.testScope).toMatchObject({ discovered: 1, included: 1, skipped: 0, registry: 'shared', includeTests: true })
    const dedicated = await openSession({ root, includeTests: true, mode: importsOnly, testRegistry: { importsDts: 'src/auto-imports.d.ts' } })
    expect(dedicated.testScope).toMatchObject({ included: 1, skipped: 0, registry: 'dedicated' })
    const scoped = await openSession({ root, includeTests: true, testRegistry: true, paths: [screen] })
    expect(scoped.testScope).toMatchObject({ discovered: 1, included: 0, skipped: 1 })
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

  test('avoids shortening TypeScript paths when Vite resolves a Vue sibling first', async () => {
    const source = 'export const result = foo()'
    const root = createProject({
      '.unimport-items.json': '[{"from":"./src/Foo.ts","name":"foo"}]',
      'src/entry.ts': source,
      'src/Foo.ts': 'export const foo = () => "script"',
      'src/Foo.vue': '<template><div /></template>',
      'vite.config.ts': "export default { resolve: { extensions: ['.vue', '.ts', '.js'] } }",
    })
    const session = await openSession({ root, paths: ['src/entry.ts'], mode: importsOnly })
    expect(session.configError).toBeUndefined()
    expect(migrate(session)).toMatchObject({
      changed: [],
      manual: [{ name: 'foo', suggestion: "import { foo } from './Foo.ts'", fixable: false }],
    })
    expect(readFileSync(resolve(root, 'src/entry.ts'), 'utf8')).toBe(source)
    await expect(build({
      root, logLevel: 'silent', plugins: [explicitImports({ mode: importsOnly, report: false })],
      build: { write: false, lib: { entry: resolve(root, 'src/entry.ts'), formats: ['es'] } },
    })).rejects.toThrow('The source path cannot be shortened safely')
  })

  test('ignores an unused components registry when only imports are enabled', async () => {
    const root = withoutRegistries()
    writeFileSync(resolve(root, '.unimport-items.json'), '[{"from":"vue","name":"ref"}]')
    writeFileSync(resolve(root, 'components.d.ts'), 'breaking TS syntax {{{')
    const session = await openSession({ root, mode: importsOnly, componentsDts: 'components.d.ts' })
    expect(session.registry.sources).toEqual({ imports: resolve(root, '.unimport-items.json') })
    expect(check(session, { report: false }).report.findings).toMatchObject([{ name: 'ref' }])
  })

  test('isolates test declarations from the discovered application dump in a mixed batch', async () => {
    const testFile = 'tests/channel.test.ts'
    const root = createProject({
      [screen]: 'export const channel = getChannel()',
      [testFile]: 'export const channel = getChannel()',
      'src/app-channel.ts': 'export const getChannel = () => "app"',
      'tests/test-channel.ts': 'export const getChannel = () => "test"',
      '.unimport-items.json': '[{"from":"./src/app-channel.ts","name":"getChannel"}]',
      'tests/auto-imports.d.ts': "export {}; declare global { const getChannel: typeof import('./test-channel').getChannel }",
    })
    const options = { root, paths: [screen, testFile], includeTests: true, mode: importsOnly }
    await expect(openSession(options)).rejects.toThrow(/Select the registry for the included tests/)
    await expect(openSession({ ...options, testRegistry: {} })).rejects.toThrow(/Test registry: Missing imports registry/)
    const session = await openSession({ ...options, testRegistry: { importsDts: 'tests/auto-imports.d.ts' } })
    expect(check(session, { report: false }).report.findings.map(finding => finding.suggestion))
      .toEqual(["import { getChannel } from '../app-channel'", "import { getChannel } from './test-channel'"])
    expect(migrate(session).manual).toEqual([])
    expect(readFileSync(resolve(root, screen), 'utf8')).toContain("from '../app-channel'")
    expect(readFileSync(resolve(root, testFile), 'utf8')).toContain("from './test-channel'")
  })

  test('distinguishes dry-run, written edits, and manual findings', async () => {
    const manual = 'src/pages/Manual.vue'
    const root = createProject({ [manual]: '<script>export default {}</script><template>{{ ref(0) }}</template>' })
    const session = await openSession({ root, paths: ['src/pages'] })
    const preview = migrate(session, { dryRun: true })
    expect(preview).toMatchObject({
      changed: [resolve(root, screen)],
      fixable: [{ name: 'ref' }],
      fixed: [],
      pending: [{ name: 'ref' }],
      manual: [{ name: 'ref', fixable: false }],
      completeness: { status: 'incomplete', pending: 1, reasons: expect.arrayContaining(['manual', 'pending-changes']) },
    })
    expect(readFileSync(resolve(root, screen), 'utf8')).toBe(original)
    const written = migrate(session)
    expect(written).toMatchObject({
      changed: [resolve(root, screen)],
      fixable: [{ name: 'ref' }],
      fixed: [{ name: 'ref' }],
      pending: [],
      manual: [{ name: 'ref', fixable: false }],
      completeness: { status: 'incomplete', pending: 0, reasons: expect.arrayContaining(['manual']) },
    })
    expect(written.completeness.reasons).not.toContain('pending-changes')
    expect(readFileSync(resolve(root, screen), 'utf8')).toBe("import { ref } from 'vue'\n" + original)
    expect(migrate(session)).toMatchObject({ changed: [], fixed: [], pending: [], manual: [{ name: 'ref' }] })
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
    const initial = check(await openSession({ root }), { report: true }).report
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
      const { report } = check(await openSession({ root, paths: ['src/b.js'] }), { report: true })
      expect(report.findings).toHaveLength(1)
      await server.transformRequest('/src/a.js')
      await vi.waitFor(() => expect(readReport(root)).toMatchObject({ source: 'dev', findings: report.findings }))

      // A second CLI report includes a file the dev server has never transformed.
      const fromCli = check(await openSession({ root, paths: ['src/b.js', screen] }), { report: true }).report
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
    const { reportFile } = check(await openSession({ root }), { report: true })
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

describe('built CLI', { timeout: 120_000 }, () => {
  beforeAll(() => {
    execFileSync('pnpm', ['run', 'build'], { stdio: 'pipe' })
  }, 120_000)

  function invoke(root: string, ...args: string[]) {
    return spawnSync(process.execPath, [resolve('dist/cli.mjs'), ...args, '--root', root], { encoding: 'utf8', timeout: 60_000 })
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

  test('keeps dist/cli.mjs fresh, flags unresolved App.vue components by default, and fails exit 2 on template compile error', () => {
    const distMtime = statSync(resolve('dist/cli.mjs')).mtimeMs
    const latestSrcMtime = Math.max(...readdirSync(resolve('src')).filter(name => name.endsWith('.ts')).map(name => statSync(resolve('src', name)).mtimeMs))
    expect(distMtime).toBeGreaterThanOrEqual(latestSrcMtime)

    const root = createProject({
      'src/App.vue': '<template><SingletonComponents /></template>\n',
    })
    const unresolved = invoke(root, 'check', '--no-report', '--json', 'src/App.vue')
    expect(unresolved.status).toBe(1)
    expect(JSON.parse(unresolved.stdout)).toMatchObject({
      status: 'complete',
      summary: { total: 1, components: 1 },
      findings: [{ name: 'SingletonComponents', category: 'components', fixable: false }],
    })

    writeFileSync(resolve(root, 'src/Broken.vue'), '<template><div v-if /></template>\n')
    const failedCheck = invoke(root, 'check', '--no-report', '--json', 'src/Broken.vue')
    expect(failedCheck.status).toBe(2)
    expect(JSON.parse(failedCheck.stdout)).toMatchObject({ status: 'failed', diagnostics: [{ code: 'template-compile-error' }] })
    const failedMigrate = invoke(root, 'migrate', '--dry-run', '--json', 'src/Broken.vue')
    expect(failedMigrate.status).toBe(2)
    expect(JSON.parse(failedMigrate.stdout)).toMatchObject({ status: 'failed', changed: [] })
  })

  test('reports completeness in JSON and distinguishes fallback from failed scans', () => {
    const root = createProject({
      [screen]: 'export const value = 1',
      [views]: '<template><div/></template>',
      'vite.config.ts': "throw new Error('broken config')",
    })
    const flags = ['--json', '--no-report', '--category', 'imports']
    const fallback = invoke(root, 'check', ...flags)
    expect(fallback.status).toBe(0)
    expect(JSON.parse(fallback.stdout)).toMatchObject({ status: 'partial', findings: [],
      diagnostics: [{ code: 'vite-config-load-failed', severity: 'warning' }] })
    expect(invoke(root, 'check', ...flags, '--strict-completeness').status).toBe(2)
    const explicit = invoke(root, 'check', ...flags, '--config', 'vite.config.ts')
    expect(explicit.status).toBe(2)
    expect(JSON.parse(explicit.stdout)).toMatchObject({ status: 'failed',
      diagnostics: [{ code: 'vite-config-load-failed', severity: 'error' }] })

    rmSync(resolve(root, 'vite.config.ts'))
    writeFileSync(resolve(root, screen), 'export const =')
    for (const command of ['check', 'migrate']) {
      const result = invoke(root, command, ...flags)
      expect(result.status).toBe(2)
      expect(JSON.parse(result.stdout)).toMatchObject({ status: 'failed',
        diagnostics: [{ code: 'script-parse-error', severity: 'error' }] })
    }
    expect(invoke(root, 'check', '--no-report', '--category', 'imports').stdout).toContain('Scan failed')
  })

  test('supports lifecycle previews, dependency removal handoff and apply in the built CLI', () => {
    const config = "import Auto from 'unplugin-auto-import/vite'; export default { plugins: [Auto()] }"
    const root = createProject({
      [screen]: 'export const value = 1', [views]: '<template><div/></template>',
      'vite.config.ts': config, 'package.json': '{"devDependencies":{"unplugin-auto-import":"^1"}}',
    })
    const capabilities = ['--capabilities', 'script-imports']
    const textPlan = invoke(root, 'plan', ...capabilities)
    expect(textPlan.status).toBe(0)
    expect(textPlan.stdout).toContain('Migration ready')
    expect(textPlan.stdout).toContain('Edit vite.config.ts')
    expect(textPlan.stdout).toContain('Remove dependency unplugin-auto-import')
    expect(textPlan.stdout).toContain('Verification — not-run')
    const jsonPlan = invoke(root, 'plan', ...capabilities, '--json')
    const parsedPlan = JSON.parse(jsonPlan.stdout)
    expect(parsedPlan).toMatchObject({
      status: 'ready',
      targetCapabilities: ['script-imports', 'generated-type-declarations'],
      stages: { staticMigration: 'completed', infrastructureCleanup: 'incomplete', projectVerification: 'not-run' },
      verification: { status: 'not-run' },
      dependencyRemovals: [{ plugin: 'unplugin-auto-import', packageManager: 'npm', command: 'npm uninstall unplugin-auto-import' }],
    })
    expect(parsedPlan.toolVersion).toBeTruthy()
    expect(parsedPlan.plannedEdits[0]).toMatchObject({ relativeFile: 'vite.config.ts' })
    expect(parsedPlan.plannedEdits[0].before).toBeUndefined()
    const detailedPlan = JSON.parse(invoke(root, 'plan', ...capabilities, '--json', '--detailed').stdout)
    expect(detailedPlan.plannedEdits[0].before).toContain('Auto()')
    // Removed `verify` command is rejected cleanly
    const removedVerify = invoke(root, 'verify', ...capabilities)
    expect(removedVerify.status).toBe(2)
    const preview = invoke(root, 'finalize', '--dry-run', ...capabilities)
    expect(preview.status).toBe(0)
    expect(preview.stdout).toContain('Dry run. No files written.')
    expect(readFileSync(resolve(root, 'vite.config.ts'), 'utf8')).toBe(config)
    const reviewRoot = createProject({
      'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'; export default { plugins: [AutoImport({ resolvers: getResolvers() })] }",
      [screen]: 'export {}', [views]: '<template><div /></template>',
    })
    const review = invoke(reviewRoot, 'finalize', '--apply', '--json', ...capabilities)
    expect(review.status).toBe(1)
    expect(JSON.parse(review.stdout)).toMatchObject({ status: 'manual-review', applied: false })
    expect(invoke(reviewRoot, 'finalize', '--dry-run', ...capabilities).status).toBe(0)
    expect(invoke(root, 'finalize', '--apply', '--dry-run').status).toBe(2)
    const applied = invoke(root, 'finalize', '--apply', ...capabilities, '--json')
    expect(applied.status).toBe(0)
    expect(JSON.parse(applied.stdout)).toMatchObject({
      status: 'completed', applied: true,
      stages: { staticMigration: 'completed', infrastructureCleanup: 'incomplete', projectVerification: 'not-run' },
      verification: { status: 'not-run' },
    })
    expect(readFileSync(resolve(root, 'vite.config.ts'), 'utf8')).not.toContain('Auto')
    expect(existsSync(resolve(root, 'components.d.ts'))).toBe(true)
    expect(existsSync(resolve(root, 'src/auto-imports.d.ts'))).toBe(false)
    // package.json is NOT edited directly; dependency removal is delegated to the package manager
    expect(readFileSync(resolve(root, 'package.json'), 'utf8')).toContain('unplugin-auto-import')
    expect(invoke(root, 'finalize', ...capabilities, '--json').status).toBe(0)
  })

  test('delegates dependency uninstall to native package manager and never edits package.json or lockfiles', () => {
    const manifest = '{"scripts":{"lintcheck":"eslint ."},"devDependencies":{"unplugin-auto-import":"1"}}'
    const lockContent = "lockfileVersion: '9.0'\n"
    const root = createProject({
      [screen]: 'export {}', [views]: '<template><div/></template>',
      'package.json': manifest,
      'pnpm-lock.yaml': lockContent,
    })
    const plan = JSON.parse(invoke(root, 'plan', '--category', 'imports', '--json').stdout)
    expect(plan).toMatchObject({
      status: 'ready',
      dependencyRemovals: [{
        plugin: 'unplugin-auto-import',
        packageManager: 'pnpm',
        command: 'pnpm remove unplugin-auto-import',
      }],
      verification: { status: 'not-run' },
    })
    expect(plan.plannedEdits.some((edit: { file: string }) => edit.file.endsWith('package.json') || edit.file.endsWith('pnpm-lock.yaml'))).toBe(false)
    const applied = invoke(root, 'finalize', '--apply', '--category', 'imports', '--json')
    expect(applied.status).toBe(0)
    expect(readFileSync(resolve(root, 'package.json'), 'utf8')).toBe(manifest)
    expect(readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8')).toBe(lockContent)
    // Re-running plan before `pnpm remove` reports manual-review for dependency uninstall (not already-clean)
    const afterPlan = JSON.parse(invoke(root, 'plan', '--category', 'imports', '--json').stdout)
    expect(afterPlan).toMatchObject({
      status: 'manual-review',
      manualReview: [expect.objectContaining({ code: 'remove-dependencies', owner: 'agent' })],
      stages: { infrastructureCleanup: 'incomplete', projectVerification: 'not-run' },
    })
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

  test('checks unresolved components after deleting the registries', () => {
    const root = withoutRegistries()
    const flags = ['check', '--category', 'components', '--report-unknown-components', '--no-report', '--json']
    const result = invoke(root, ...flags)
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout).findings).toMatchObject([{ name: 'ElButton', fixable: false }])
    expect(invoke(root, ...flags, '--components-dts', 'missing.d.ts').status).toBe(2)
  })

  test('reads the Vue plugin custom element predicate in CLI and strict Vite mode', async () => {
    const root = withoutRegistries()
    writeFileSync(resolve(root, views), '<template><web-badge /></template>')
    const config = resolve(root, 'vite.config.mjs')
    writeFileSync(config, `export default { plugins: [{
      name: 'vite:vue', api: { options: { template: { compilerOptions: { isCustomElement: tag => tag === 'web-badge' } } } },
      transform(code, id) { if (id.endsWith('.vue')) return 'export default {}' }
    }] }`)
    const result = invoke(root, 'check', '--category', 'components', '--no-report', '--report-unknown-components', views)
    expect(result.status).toBe(0)
    await expect(build({
      root, configFile: config, logLevel: 'silent',
      plugins: [explicitImports({
        mode: { components: 'strict', imports: 'off', directives: 'off' },
        reportUnknownComponents: true, report: false,
      })], build: { write: false, rollupOptions: { input: resolve(root, views) } },
    })).resolves.toBeDefined()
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
    const tests = ['src/Widget.spec.ts', 'src/test/setup.ts', 'tests/root.spec.ts']
    const source = 'export const count = ref(1)\n'
    const root = createProject({ [screen]: 'export const counter = 0', [views]: '<template><div /></template>',
      ...Object.fromEntries(tests.map(file => [file, source])), 'src/test/skipped.ts': source })
    const ignored = invoke(root, 'check', '--no-report', '--json', 'src')
    expect(ignored.status).toBe(0)
    expect(JSON.parse(ignored.stdout).findings).toEqual([])
    const excluded = invoke(root, 'migrate', '--json', 'src')
    expect(JSON.parse(excluded.stdout).changed).toEqual([])
    const unconfirmed = invoke(root, 'check', '--no-report', '--include-tests', 'tests')
    expect(unconfirmed.status).toBe(2)
    expect(unconfirmed.stderr).toContain('Select the registry for the included tests')
    const rootOnly = invoke(root, 'check', '--no-report', '--json', '--include-tests', '--share-test-registry', 'tests')
    expect(rootOnly.status).toBe(1)
    expect(JSON.parse(rootOnly.stdout).findings).toMatchObject([{ file: resolve(root, 'tests/root.spec.ts'), name: 'ref' }])
    const included = invoke(root, 'check', '--no-report', '--json', '--include-tests', '--share-test-registry',
      'src', 'tests', '--exclude', '**/skipped.ts')
    expect(included.status).toBe(1)
    const files = tests.map(file => resolve(root, file))
    expect(JSON.parse(included.stdout).findings.map((finding: Finding) => finding.file)).toEqual(files)
    const changed = invoke(root, 'migrate', '--include-tests', '--share-test-registry', 'src', 'tests', '--json', '--exclude', '**/skipped.ts')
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

  test('reports completion state and enforces it only with --fail-on-incomplete', () => {
    const manual = 'src/Manual.vue'
    const root = createProject({
      [screen]: 'export const counter = ref(0)',
      [manual]: '<script>export default {}</script><template>{{ ref(0) }}</template>',
      'tests/root.spec.ts': 'export const count = ref(1)',
    })
    const checked = invoke(root, 'check', '--json')
    expect(checked.status).toBe(1)
    expect(JSON.parse(checked.stdout)).toMatchObject({
      completeness: { status: 'incomplete', reasons: ['manual', 'incomplete-scope'], skippedTests: 1 },
      scope: { testScope: { discovered: 1, included: 0, skipped: 1, registry: 'none', includeTests: false } },
    })
    expect(existsSync(resolve(root, '.explicit-imports-report.json'))).toBe(false)
    const text = invoke(root, 'check')
    expect(text.stdout).toContain('Tests — 1 discovered, 0 scanned, 1 skipped')
    expect(text.stdout).toContain('Completeness — incomplete · manual, incomplete-scope')
    expect(text.stdout).toContain('Migration not complete')

    const migrated = invoke(root, 'migrate', '--json', 'src')
    expect(migrated.status).toBe(0)
    expect(JSON.parse(migrated.stdout)).toMatchObject({
      changed: [resolve(root, screen)],
      completeness: { status: 'incomplete', reasons: ['manual', 'incomplete-scope'] },
      testScope: { discovered: 1, included: 0, skipped: 1 },
    })
    expect(invoke(root, 'migrate', '--fail-on-incomplete', '--json', 'src').status).toBe(1)

    const clean = createProject()
    const completed = invoke(clean, 'migrate', '--external-styles', 'element-plus', '--fail-on-incomplete', 'src')
    expect(completed.status).toBe(0)
    expect(completed.stdout).toContain('Migration complete')
  })

  test('separates preview exit status from migration completion in plan and finalize', () => {
    const config = "import Auto from 'unplugin-auto-import/vite'; export default { plugins: [Auto()] }"
    const blockedRoot = createProject({ [screen]: 'export const value = ref(0)', 'vite.config.ts': config })
    const capabilities = ['--capabilities', 'script-imports']
    const plan = invoke(blockedRoot, 'plan', ...capabilities, '--json')
    expect(plan.status).toBe(0)
    expect(JSON.parse(plan.stdout)).toMatchObject({
      status: 'blocked',
      completeness: { status: 'blocked', scopeStatus: 'blocked', reasons: ['blocked', 'incomplete-scope'] },
    })
    expect(invoke(blockedRoot, 'plan', ...capabilities, '--fail-on-incomplete').status).toBe(1)

    const reviewRoot = createProject({
      'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'; export default { plugins: [AutoImport({ resolvers: getResolvers() })] }",
      [screen]: 'export {}', [views]: '<template><div /></template>',
    })
    const preview = invoke(reviewRoot, 'finalize', '--dry-run', ...capabilities)
    expect(preview.status).toBe(0)
    expect(preview.stdout).toContain('Dry run. No files written.')
    expect(preview.stdout).toContain('Completeness — incomplete')
    expect(invoke(reviewRoot, 'finalize', '--dry-run', ...capabilities, '--fail-on-incomplete').status).toBe(1)
  })

  test('shows skipped tests and preflight risks before migration', () => {
    const root = createProject({
      'vite.config.ts': [
        "import Components from 'unplugin-vue-components/vite'",
        "import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'",
        "export default { plugins: [Components({ resolvers: [ElementPlusResolver()] })] }",
      ].join('\n'),
      'tests/root.spec.ts': 'export const count = 0',
      'src/nested/.git/HEAD': 'ref: refs/heads/main',
      'src/nested/view.ts': 'export const value = 1',
    })
    const audited = invoke(root, 'audit', '--format', 'json')
    expect(audited.status).toBe(0)
    expect(JSON.parse(audited.stdout).preflight).toMatchObject({
      tests: { discovered: 1, included: 0, skipped: 1, skippedFiles: ['tests/root.spec.ts'] },
      nestedRepos: [{ path: 'src/nested' }],
      manualDecisions: [expect.objectContaining({ code: 'resolver-side-effects', file: resolve(root, 'vite.config.ts') })],
    })
    const auditedText = invoke(root, 'audit')
    expect(auditedText.stdout).toContain('Test scope — 1 discovered, 0 covered by the migration scope, 1 skipped')
    expect(auditedText.stdout).toContain('Uncovered test tests/root.spec.ts')
    expect(auditedText.stdout).toContain('Nested repositories — 1')
    expect(auditedText.stdout).toContain('resolver-side-effects vite.config.ts')
    expect(auditedText.stdout).toContain('Preflight decisions — 1')

    const included = invoke(root, 'check', '--no-report', '--include-tests', '--share-test-registry', '--json')
    expect(included.status).toBe(1)
    expect(JSON.parse(included.stdout)).toMatchObject({
      scope: { testScope: { discovered: 1, included: 1, skipped: 0, registry: 'shared', includeTests: true } },
      completeness: { status: 'incomplete', reasons: expect.arrayContaining(['manual']), skippedTests: 0 },
    })
  })

  test('reports a partial apply state and enforces strict completion in finalize', () => {
    const fixture = () => createProject({
      [screen]: 'export const counter = 0',
      [views]: '<template><div /></template>',
      'src/web.auto-imports.d.ts': declarations,
      'vite.config.ts': "import Auto from 'unplugin-auto-import/vite'\nexport default { plugins: [Auto({ dts: 'src/web.auto-imports.d.ts' })] }",
      'package.json': JSON.stringify({
        type: 'module',
        scripts: { release: 'node scripts/release.mjs src/web.auto-imports.d.ts' },
        devDependencies: { 'unplugin-auto-import': '1' },
      }),
    })
    const partialRoot = fixture()
    const applied = invoke(partialRoot, 'finalize', '--apply', '--capabilities', 'script-imports', '--json')
    // A manual-review apply already exits 1 by design; the JSON and text carry the apply state.
    expect(applied.status).toBe(1)
    const parsed = JSON.parse(applied.stdout)
    expect(parsed).toMatchObject({ applied: true, applyState: 'partial', status: 'manual-review' })
    expect(parsed.completeness.status).toBe('incomplete')
    expect(existsSync(resolve(partialRoot, 'src/web.auto-imports.d.ts'))).toBe(true)
    expect(readFileSync(resolve(partialRoot, 'vite.config.ts'), 'utf8')).not.toContain('Auto')
    expect(parsed.manualReview).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'script-consumer', owner: 'developer', nextStep: expect.any(String) }),
      expect.objectContaining({ code: 'unhandled-consumer', file: resolve(partialRoot, 'src/web.auto-imports.d.ts') }),
    ]))

    const text = invoke(fixture(), 'finalize', '--apply', '--capabilities', 'script-imports')
    expect(text.status).toBe(1)
    expect(text.stdout).toContain('Apply state: partial')
    expect(text.stdout).toContain('Infrastructure cleanup is not complete')

    const preview = invoke(fixture(), 'finalize', '--dry-run', '--capabilities', 'script-imports')
    expect(preview.status).toBe(0)
    const strict = invoke(fixture(), 'finalize', '--dry-run', '--capabilities', 'script-imports', '--fail-on-incomplete', '--json')
    expect(strict.status).toBe(1)
    expect(JSON.parse(strict.stdout)).toMatchObject({ dryRun: true, applyState: 'none', completeness: { status: 'incomplete' } })
  })

  test('prints agent tasks, entry gaps and config references from audit', () => {
    const root = createProject({
      'src/auto-imports.d.ts': [
        'export {}',
        'declare global {',
        "  const ref: typeof import('vue').ref",
        "  const useRoute: typeof import('vue-router').useRoute",
        '}',
      ].join('\n'),
      'vite.config.ts': "import Auto from 'unplugin-auto-import/vite'\nexport default { plugins: [Auto({ dts: 'src/auto-imports.d.ts', eslintrc: { enabled: true } })] }",
      'index.html': '<script type="module" src="/src/main.ts"></script>',
      'src/main.ts': [
        "import { createApp } from 'vue'",
        "import 'element-plus/dist/index.css'",
        "import { ElLoading } from 'element-plus'",
        'const app = createApp({})',
        'app.use(ElLoading)',
      ].join('\n'),
      'src/dev/offline-main.ts': [
        "import { createApp } from 'vue'",
        "import 'element-plus/dist/index.css'",
        'createApp({})',
      ].join('\n'),
      'src/pages/a.spec.ts': "vi.stubGlobal('useRoute', vi.fn())\nvi.stubGlobal('ref', vi.fn())",
      '.oxlintrc.json': '{"ignorePatterns":["src/auto-imports.d.ts"]}',
    })
    const json = invoke(root, 'audit', '--format', 'json')
    expect(json.status).toBe(0)
    const parsed = JSON.parse(json.stdout)
    expect(parsed.tasks).toContainEqual(expect.objectContaining({
      kind: 'test-global-mock', symbol: 'useRoute', module: 'vue-router', sourceResolution: 'resolved',
    }))
    expect(parsed.tasks).toContainEqual(expect.objectContaining({
      kind: 'entry-coverage', symbol: 'ElLoading', module: 'element-plus',
    }))
    expect(parsed.preflight.entries.discovered).toHaveLength(2)
    expect(parsed.preflight.entries.gaps).toContainEqual(expect.objectContaining({
      kind: 'use', name: 'ElLoading', missing: [resolve(root, 'src/dev/offline-main.ts')],
    }))
    expect(parsed.configReferences).toContainEqual(expect.objectContaining({
      kind: 'oxlint', target: resolve(root, 'src/auto-imports.d.ts'), manualReview: false,
    }))
    expect(parsed.tasks.find((task: { kind: string }) => task.kind === 'test-scope')?.affectedFiles)
      .toEqual([resolve(root, 'src/pages/a.spec.ts')])

    const text = invoke(root, 'audit')
    expect(text.stdout).toContain('Entries — 2 discovered')
    expect(text.stdout).toContain('Entry gaps — 1')
    expect(text.stdout).toContain('Config references —')
    expect(text.stdout).toContain('Agent tasks —')
    expect(text.stdout).toContain('test-global-mock useRoute (vue-router)')
    expect(text.stdout).toContain('entry-coverage ElLoading (element-plus)')
    expect(text.stdout).toContain('test-scope · src/pages/a.spec.ts · include-test-scope')
    expect(text.stdout).not.toContain('../../src/pages/a.spec.ts')
  })

  test('prints the package version without help text', () => {
    const result = invoke(createProject(), '--version')
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout.trim().split('\n')).toEqual([expect.stringContaining('vite-vue-explicit-imports/' + pkg.version)])
  })

  test('reports Git boundaries through the CLI and supports repeated opt-in roots', () => {
    const first = 'src/one/main.ts'
    const second = 'src/two/main.ts'
    const root = createProject({
      'src/one/.git/HEAD': 'ref: refs/heads/main', 'src/two/.git/HEAD': 'ref: refs/heads/main',
      [first]: original, [second]: original,
    })
    const preview = invoke(root, 'migrate', '--dry-run', first, second)
    expect(preview.stdout).toContain('Skipped src/one/main.ts (src/one)')
    expect(preview.stdout).toContain('Skipped src/two/main.ts (src/two)')
    const result = invoke(root, 'migrate', '--json', '--allow-nested-repos', 'src/one', '--allow-nested-repos', 'src/two', first, second)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ changed: [resolve(root, first), resolve(root, second)], skipped: [] })
  })

  test('honors an explicitly false migrate dry-run flag', () => {
    const root = createProject()
    const result = invoke(root, 'migrate', '--dry-run=false', '--json', screen)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ dryRun: false, changed: [resolve(root, screen)] })
    expect(readFileSync(resolve(root, screen), 'utf8')).toContain("import { ref } from 'vue'")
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

  test('fails migrate --dry-run --fail-on-incomplete when pending changes exist', () => {
    const root = createProject({
      [views]: '<template><div /></template>',
      [screen]: original,
    })
    const preview = invoke(root, 'migrate', '--dry-run', '--fail-on-incomplete', '--json')
    expect(preview.status).toBe(1)
    expect(JSON.parse(preview.stdout)).toMatchObject({
      dryRun: true,
      changed: [resolve(root, screen)],
      fixable: [{ name: 'ref' }],
      fixed: [],
      pending: [{ name: 'ref' }],
      completeness: { status: 'incomplete', pending: 1, reasons: ['pending-changes'] },
    })
    expect(readFileSync(resolve(root, screen), 'utf8')).toBe(original)

    const applied = invoke(root, 'migrate', '--fail-on-incomplete', '--json')
    expect(applied.status).toBe(0)
    expect(JSON.parse(applied.stdout)).toMatchObject({
      dryRun: false,
      fixed: [{ name: 'ref' }],
      pending: [],
      completeness: { status: 'completed', pending: 0, reasons: [] },
    })
  })

  test('marks partial path batches and empty scans incomplete in CLI check and migrate', () => {
    const root = createProject({
      [screen]: 'export const a = 1\n',
      [views]: '<template><div /></template>',
      'src/local.ts': 'export const local = () => 1\n',
    })
    const partialCheck = invoke(root, 'check', '--fail-on-incomplete', '--json', screen)
    expect(partialCheck.status).toBe(1)
    expect(JSON.parse(partialCheck.stdout)).toMatchObject({
      sourceScope: { kind: 'partial', discovered: 3, included: 1, skipped: 2, empty: false },
      completeness: { status: 'incomplete', scopeStatus: 'completed', skippedSources: 2, reasons: ['incomplete-scope'] },
    })

    const partialMigrate = invoke(root, 'migrate', '--fail-on-incomplete', '--json', screen)
    expect(partialMigrate.status).toBe(1)
    expect(JSON.parse(partialMigrate.stdout)).toMatchObject({
      sourceScope: { kind: 'partial', discovered: 3, included: 1, skipped: 2, empty: false },
      completeness: { status: 'incomplete', scopeStatus: 'completed', skippedSources: 2, reasons: ['incomplete-scope'] },
    })

    const unmatched = invoke(root, 'check', '--fail-on-incomplete', '--json', 'src/does-not-exist.ts')
    expect(unmatched.status).toBe(1)
    expect(JSON.parse(unmatched.stdout)).toMatchObject({
      sourceScope: { kind: 'partial', discovered: 3, included: 0, skipped: 3, empty: true },
      completeness: { status: 'incomplete', scopeStatus: 'incomplete', reasons: ['incomplete-scope', 'empty-scope'] },
    })

    const emptyDir = mkdtempSync(resolve('test/.tmp-'))
    scratch.push(emptyDir)
    writeFileSync(resolve(emptyDir, 'auto-imports.d.ts'), declarations)
    writeFileSync(resolve(emptyDir, 'components.d.ts'), 'export {}\n')
    mkdirSync(resolve(emptyDir, 'src'), { recursive: true })
    const emptyScan = invoke(emptyDir, 'check', '--fail-on-incomplete', '--json')
    expect(emptyScan.status).toBe(1)
    expect(JSON.parse(emptyScan.stdout)).toMatchObject({
      sourceScope: { kind: 'partial', discovered: 0, included: 0, skipped: 0, empty: true },
      completeness: { status: 'incomplete', scopeStatus: 'incomplete', reasons: ['empty-scope'] },
    })
  })

  test('blocks CLI plan when --exclude omits discovered project files', () => {
    const root = createProject({
      'vite.config.ts': "import Auto from 'unplugin-auto-import/vite'; export default { plugins: [Auto()] }",
      [screen]: 'export const ok = 1\n',
      [views]: '<template><div /></template>',
      'src/skipped.ts': 'export const hidden = ref(0)\n',
    })
    const planned = invoke(root, 'plan', '--exclude', 'src/skipped.ts', '--fail-on-incomplete', '--json')
    expect(planned.status).toBe(1)
    const payload = JSON.parse(planned.stdout)
    expect(payload).toMatchObject({
      status: 'blocked',
      sourceScope: { kind: 'partial', skipped: 1 },
    })
    expect(payload.blockers).toContainEqual(expect.objectContaining({
      code: 'excluded-scope',
      file: resolve(root, 'src/skipped.ts'),
      files: [resolve(root, 'src/skipped.ts')],
    }))
  })

  test('accepts --test-imports-dts in standalone CLI audit without --include-tests', () => {
    const root = createProject({
      'tests/auto-imports.d.ts': "export {}\ndeclare global { const testHelper: typeof import('test-kit').testHelper }",
      'tests/example.spec.ts': "vi.stubGlobal('testHelper', vi.fn())\n",
    })
    const audited = invoke(root, 'audit', '--test-imports-dts', 'tests/auto-imports.d.ts', '--json')
    expect(audited.status).toBe(0)
    expect(JSON.parse(audited.stdout)).toMatchObject({
      testRegistrySource: 'dedicated',
      testSources: { imports: resolve(root, 'tests/auto-imports.d.ts') },
      findings: [expect.objectContaining({ kind: 'global-mock', name: 'testHelper' })],
      tasks: expect.arrayContaining([
        expect.objectContaining({ kind: 'test-global-mock', symbol: 'testHelper', module: 'test-kit', sourceResolution: 'resolved' }),
      ]),
    })
    const rejectedCheck = invoke(root, 'check', '--test-imports-dts', 'tests/auto-imports.d.ts')
    expect(rejectedCheck.status).toBe(2)
    expect(rejectedCheck.stderr).toContain('Test registry options require --include-tests.')
  })

  test('distinguishes partial capability exit from project-wide Target 2 exit in CLI finalize', () => {
    const root = createProject({
      'vite.config.ts': [
        "import AutoImport from 'unplugin-auto-import/vite'",
        "import Components from 'unplugin-vue-components/vite'",
        'export default { plugins: [AutoImport(), Components({ dts: "components.d.ts" })] }',
      ].join('\n'),
      'auto-imports.d.ts': declarations,
      'components.d.ts': "declare module 'vue' { interface GlobalComponents { ElButton: typeof import('element-plus')['ElButton'] } }",
      'package.json': '{"type":"module","devDependencies":{"unplugin-auto-import":"1","unplugin-vue-components":"1"}}',
      [screen]: 'export const ok = 1\n',
      [views]: '<template><div /></template>',
    })
    const partial = invoke(root, 'finalize', '--capabilities', 'script-imports', '--apply', '--fail-on-incomplete')
    expect(partial.status).toBe(1)
    expect(partial.stdout).toContain('Project exit — incomplete')
    expect(partial.stdout).toContain('Selected capabilities reached exit, but project-wide infrastructure cleanup is not complete')
    expect(partial.stdout).not.toContain('Infrastructure cleanup complete for the project.')
  })

  test('reports SourceScope roots and out-of-scope entries or paths, and honors --src-dirs', () => {
    const root = createProject({
      'index.html': '<script type="module" src="/app/main.ts"></script>\n',
      'app/main.ts': 'export const appCount = ref(0)\n',
      'packages/extra.ts': 'export const extraCount = ref(1)\n',
      [screen]: 'export const ok = 1\n',
      [views]: '<template><div /></template>',
    })

    const defaultJson = invoke(root, 'check', '--json')
    expect(defaultJson.status).toBe(0)
    expect(JSON.parse(defaultJson.stdout).sourceScope).toMatchObject({
      roots: ['src'],
      outOfScopeEntries: ['app/main.ts'],
    })

    const defaultText = invoke(root, 'check')
    expect(defaultText.status).toBe(0)
    expect(defaultText.stdout).toContain('roots src')
    expect(defaultText.stdout).toContain('Hint — Entry file(s) outside source roots (app/main.ts)')

    const outOfScopePathJson = invoke(root, 'check', '--json', 'packages/extra.ts')
    expect(outOfScopePathJson.status).toBe(0)
    expect(JSON.parse(outOfScopePathJson.stdout).sourceScope).toMatchObject({
      empty: true,
      roots: ['src'],
      outOfScopePaths: ['packages/extra.ts'],
    })

    const outOfScopePathText = invoke(root, 'check', 'packages/extra.ts')
    expect(outOfScopePathText.stdout).toContain('Hint — Requested path(s) outside source roots (packages/extra.ts)')

    const expanded = invoke(root, 'check', '--src-dirs', 'src,app,packages', '--json')
    expect(expanded.status).toBe(1)
    const expandedPayload = JSON.parse(expanded.stdout)
    expect(expandedPayload.sourceScope).toMatchObject({
      roots: ['src', 'app', 'packages'],
      discovered: 5,
      included: 5,
      skipped: 0,
      outOfScopeEntries: [],
    })
    expect(expandedPayload.findings.map((finding: { file: string }) => finding.file)).toEqual(
      expect.arrayContaining([resolve(root, 'app/main.ts'), resolve(root, 'packages/extra.ts')]),
    )
  })

  test('keeps out-of-scope entries incomplete under --fail-on-incomplete, blocks finalize, and clears once --src-dirs covers them', () => {
    const root = createProject({
      'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: 'src/auto-imports.d.ts' })] }\n",
      'node_modules/unplugin-auto-import/package.json': JSON.stringify({ name: 'unplugin-auto-import', type: 'module', exports: { './vite': './vite.js' } }),
      'node_modules/unplugin-auto-import/vite.js': "export default () => ({ name: 'unplugin-auto-import' })\n",
      'package.json': JSON.stringify({ type: 'module', devDependencies: { 'unplugin-auto-import': '1' } }, null, 2),
      'index.html': '<script type="module" src="/app/main.ts"></script>\n',
      'app/main.ts': 'export const appCount = ref(0)\n',
      [screen]: 'export const ok = 1\n',
      [views]: '<template><div /></template>',
    })
    rmSync(resolve(root, 'components.d.ts'))

    const batchCheck = invoke(root, 'check', '--category', 'imports', '--json')
    expect(batchCheck.status).toBe(0)
    expect(JSON.parse(batchCheck.stdout)).toMatchObject({
      sourceScope: { kind: 'partial', roots: ['src'], outOfScopeEntries: ['app/main.ts'] },
      completeness: {
        status: 'incomplete',
        scopeStatus: 'completed',
        outOfScopeEntries: 1,
        reasons: ['incomplete-scope'],
      },
    })

    const batchMigrate = invoke(root, 'migrate', '--category', 'imports', '--json')
    expect(batchMigrate.status).toBe(0)
    expect(JSON.parse(batchMigrate.stdout)).toMatchObject({
      sourceScope: { kind: 'partial', roots: ['src'], outOfScopeEntries: ['app/main.ts'] },
      completeness: {
        status: 'incomplete',
        scopeStatus: 'completed',
        outOfScopeEntries: 1,
        reasons: ['incomplete-scope'],
      },
    })

    expect(invoke(root, 'check', '--category', 'imports', '--fail-on-incomplete', '--json').status).toBe(1)
    expect(invoke(root, 'migrate', '--category', 'imports', '--fail-on-incomplete', '--json').status).toBe(1)

    const blockedPlan = invoke(root, 'plan', '--category', 'imports', '--json')
    expect(blockedPlan.status).toBe(0)
    expect(JSON.parse(blockedPlan.stdout)).toMatchObject({
      status: 'blocked',
      blockers: expect.arrayContaining([
        expect.objectContaining({
          code: 'out-of-scope-entries',
          files: [resolve(root, 'app/main.ts')],
        }),
      ]),
      completeness: { status: 'blocked', outOfScopeEntries: 1 },
      projectExit: { status: 'blocked' },
    })

    const blockedFinalize = invoke(
      root,
      'finalize',
      '--apply',
      '--category',
      'imports',
      '--json',
    )
    expect(blockedFinalize.status).toBe(1)
    expect(JSON.parse(blockedFinalize.stdout)).toMatchObject({
      status: 'blocked',
      applied: false,
      applyState: 'none',
      blockers: expect.arrayContaining([expect.objectContaining({ code: 'out-of-scope-entries' })]),
    })
    expect(existsSync(resolve(root, 'src/auto-imports.d.ts'))).toBe(true)

    const migrated = invoke(root, 'migrate', '--category', 'imports', '--src-dirs', 'src,app', '--fail-on-incomplete', '--json')
    expect(migrated.status).toBe(0)
    expect(JSON.parse(migrated.stdout)).toMatchObject({
      changed: [resolve(root, 'app/main.ts')],
      sourceScope: { kind: 'project', roots: ['src', 'app'], outOfScopeEntries: [] },
      completeness: { status: 'completed', outOfScopeEntries: 0, reasons: [] },
    })
    expect(readFileSync(resolve(root, 'app/main.ts'), 'utf8')).toContain("import { ref } from 'vue'")

    const strictCheck = invoke(root, 'check', '--category', 'imports', '--src-dirs', 'src,app', '--fail-on-incomplete', '--json')
    expect(strictCheck.status).toBe(0)
    expect(JSON.parse(strictCheck.stdout)).toMatchObject({
      sourceScope: { kind: 'project', roots: ['src', 'app'], outOfScopeEntries: [] },
      completeness: { status: 'completed', outOfScopeEntries: 0, reasons: [] },
    })

    const finalized = invoke(
      root,
      'finalize',
      '--apply',
      '--src-dirs',
      'src,app',
      '--category',
      'imports',
      '--json',
    )
    expect(finalized.status).toBe(0)
    expect(JSON.parse(finalized.stdout)).toMatchObject({
      status: 'completed',
      applied: true,
      applyState: 'complete',
      completeness: { outOfScopeEntries: 0 },
      dependencyRemovals: [expect.objectContaining({ plugin: 'unplugin-auto-import' })],
      stages: { staticMigration: 'completed', infrastructureCleanup: 'incomplete', projectVerification: 'not-run' },
    })
    expect(existsSync(resolve(root, 'src/auto-imports.d.ts'))).toBe(false)
    // After native package manager uninstall, plan reports already-clean and projectExit completed
    writeFileSync(resolve(root, 'package.json'), JSON.stringify({ type: 'module', devDependencies: {} }, null, 2))
    const done = invoke(root, 'plan', '--src-dirs', 'src,app', '--category', 'imports', '--json')
    expect(done.status).toBe(0)
    expect(JSON.parse(done.stdout)).toMatchObject({
      status: 'already-clean',
      completeness: { status: 'completed', outOfScopeEntries: 0, reasons: [] },
      projectExit: { status: 'completed' },
      stages: { staticMigration: 'unverified', infrastructureCleanup: 'completed', projectVerification: 'not-run' },
      staticDetection: { imports: 'unavailable-no-registry' },
    })

    // Human-readable `plan --fail-on-incomplete` on an already-clean project exits 0 with explicit unverified staticMigration note
    const cleanText = invoke(root, 'plan', '--src-dirs', 'src,app', '--category', 'imports', '--fail-on-incomplete')
    expect(cleanText.status).toBe(0)
    expect(cleanText.stdout).toContain('Stages — static migration unverified · infrastructure cleanup completed · project verification not-run')
    expect(cleanText.stdout).toContain('staticMigration is unverified')
  })

  test('unifies lifecycle exit codes across plan and finalize for scan failures and strict completeness', () => {
    const failedRoot = createProject({
      'vite.config.ts': "import Auto from 'unplugin-auto-import/vite'\nexport default { plugins: [Auto()] }",
      'auto-imports.d.ts': declarations,
      [screen]: 'export const =',
      [views]: '<template><div /></template>',
    })
    expect(invoke(failedRoot, 'plan', '--json').status).toBe(2)
    expect(invoke(failedRoot, 'finalize', '--dry-run', '--json').status).toBe(2)
    expect(invoke(failedRoot, 'finalize', '--apply', '--json').status).toBe(2)

    const partialRoot = createProject({
      'vite.config.ts': "import Auto from 'unplugin-auto-import/vite'\nexport default { plugins: [Auto()] }",
      'auto-imports.d.ts': declarations,
      [screen]: 'export const ok = 1\n',
      [views]: '<script setup lang="coffee">ok = 1</script><template><div /></template>',
    })
    expect(invoke(partialRoot, 'plan', '--strict-completeness', '--json').status).toBe(2)
    expect(invoke(partialRoot, 'finalize', '--dry-run', '--strict-completeness', '--json').status).toBe(2)
  })
})

describe('backwards-compatible Report and Session types', () => {
  test('accepts legacy Report and Session payloads and recomputes completeness in mergeReport', () => {
    const root = createProject({ [screen]: 'export const ok = 1\n', [views]: '<template><div /></template>' })
    const project = new Project({ root })
    const registry = loadRegistry(project)
    const legacySession: Session = { project, registry, files: [resolve(root, screen)] }
    expect(check(legacySession, { report: false }).status).toBe('complete')

    const legacyReport: Report = {
      version: 1,
      toolVersion: pkg.version,
      generatedAt: new Date().toISOString(),
      source: 'check',
      scope: { root, srcDirs: ['src'], includeTests: false },
      modes: { imports: 'warn', components: 'warn', directives: 'warn' },
      findings: [{
        file: resolve(root, screen), line: 1, column: 1, category: 'imports', kind: 'import',
        name: 'ref', suggestion: "import { ref } from 'vue'", fixable: true,
      }],
    }
    const reportFile = resolve(root, '.explicit-imports-report.json')
    writeReport(reportFile, legacyReport)
    expect(JSON.parse(readFileSync(reportFile, 'utf8'))).toMatchObject({ status: 'complete', diagnostics: [] })

    const baseScope = { root, srcDirs: ['src'], includeTests: false }
    const withCompleteness: Report = {
      ...legacyReport,
      scope: {
        ...baseScope,
        sourceScope: { kind: 'project', discovered: 1, included: 1, skipped: 0, paths: [], empty: false },
      },
      completeness: {
        status: 'incomplete', reasons: ['manual'], scanStatus: 'complete',
        manual: 1, skipped: 0, skippedTests: 0, skippedSources: 0, pending: 0, scopeStatus: 'incomplete',
      },
    }
    const cleared = mergeReport(withCompleteness, resolve(root, screen), [])
    expect(cleared.completeness).toMatchObject({ status: 'completed', scopeStatus: 'completed', manual: 0, reasons: [] })

    const errored = mergeReport(cleared, resolve(root, screen), [], [{
      code: 'script-parse-error', severity: 'error', file: resolve(root, screen), message: 'Unexpected token',
    }])
    expect(errored.completeness).toMatchObject({ status: 'incomplete', scanStatus: 'failed', reasons: ['scan-failed'] })

    const partialScopeReport: Report = {
      ...withCompleteness,
      scope: {
        ...baseScope,
        sourceScope: { kind: 'partial', discovered: 2, included: 1, skipped: 1, paths: [screen], empty: false },
      },
    }
    const mergedPartial = mergeReport(partialScopeReport, resolve(root, screen), [])
    expect(mergedPartial.completeness).toMatchObject({
      status: 'incomplete', scopeStatus: 'completed', skippedSources: 1, reasons: ['incomplete-scope'],
    })
  })
})

describe('scan completeness', () => {
  test.each([
    ['src/broken.ts', 'export const =', 'script-parse-error', 'failed', 1],
    ['src/Broken.vue', '<template><div/></template>\n<script setup lang="ts">\nconst =\n</script>', 'script-parse-error', 'failed', 3],
    ['src/Broken.vue', '<template><div></template>', 'sfc-parse-error', 'failed', 1],
    ['src/Broken.vue', '<template>\n<div v-if />\n</template>', 'template-compile-error', 'failed', 2],
    ['src/Broken.vue', '<script setup lang="ts">import type { Props } from "./missing"; defineProps<Props>()</script>\n<template><div/></template>',
      'unresolved-script-metadata', 'partial', 2],
    ['src/Broken.vue', '<template lang="pug">div hello</template>', 'unsupported-block', 'partial', 1],
    ['src/Broken.vue', '<script lang="coffee">x = 1</script><template><div/></template>', 'unsupported-block', 'partial', 1],
    ['src/Broken.vue', '<template src="./view.html"/><script src="./view.js"/>', 'unsupported-block', 'partial', 1],
  ])('records a diagnostic when %s cannot be fully scanned (%s)', async (file, source, code, status, line) => {
    const root = createProject({ [file]: source })
    const { report } = check(await openSession({ root, paths: [file] }), { report: true })
    expect(report).toMatchObject({ status, findings: [] })
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code, file: resolve(root, file), line,
      column: expect.any(Number) }))
    expect(readReport(root)).toEqual(report)
  })

  test('discovers vite.web.config.mts by default and prefers package.json script --config targets', async () => {
    const root = createProject({
      'vite.web.config.mts': `export default { resolve: { alias: { '@web': '${resolve('src')}' } } }`,
      'vite.admin.config.mts': `export default { resolve: { alias: { '@admin': '${resolve('src')}' } } }`,
      'package.json': JSON.stringify({
        scripts: { dev: 'vite --config vite.web.config.mts', build: 'vite build --config vite.web.config.mts' },
      }),
      'src/local.ts': 'export const local = () => 1',
      'src/pages/index.ts': 'export const x = local()\n',
    })
    const opened = await openSession({ root })
    expect(opened.diagnostics).toEqual([])
    expect(opened.project.resolveLocal('@web/local', root)).toBeDefined()
    expect(opened.project.resolveLocal('@admin/local', root)).toBeUndefined()
  })

  test('records ambiguous module sources separately from migration findings', async () => {
    const root = createProject({
      [screen]: 'local()',
      'src/local.js': 'export const local = () => 2',
      'src/auto-imports.d.ts': "declare global { const local: typeof import('./local.ts').local } export {}",
    })
    const { report } = check(await openSession({ root, paths: [screen] }))
    expect(report).toMatchObject({ status: 'partial', findings: [{ name: 'local', fixable: false }],
      diagnostics: [{ code: 'ambiguous-source', severity: 'warning', line: 1, column: 1 }] })
    expect(mergeReport(report, resolve(root, screen), [])).toMatchObject({ status: 'complete', diagnostics: [] })
  })

  test('reports a vanished input and keeps failed migrations from editing files', async () => {
    const root = createProject({ 'src/Gone.ts': '' })
    const session = await openSession({ root })
    rmSync(resolve(root, 'src/Gone.ts'))
    expect(check(session).report).toMatchObject({ status: 'failed', diagnostics: [{ code: 'file-read-error' }] })
    expect(migrate(session)).toMatchObject({ status: 'failed', changed: [], fixed: [] })
    expect(readFileSync(resolve(root, screen), 'utf8')).toBe(original)
  })

  test('ignores Vite runtime aliases but reports configured regex and custom resolvers', async () => {
    const root = createProject({ 'vite.config.ts': 'export default {}' })
    const scan = async () => check(await openSession({ root }), { report: false }).report
    expect(await scan()).toMatchObject({ status: 'complete', diagnostics: [] })
    writeFileSync(resolve(root, 'vite.config.ts'), `export default { resolve: { alias: [
      { find: /^~source/, replacement: '/src' },
      { find: 'custom', replacement: '/src', customResolver() {} }
    ] } }`)
    const report = await scan()
    expect(report).toMatchObject({ status: 'partial' })
    expect(report.diagnostics).toHaveLength(2)
    expect(report.diagnostics.every(item => item.code === 'alias-fallback' && item.severity === 'warning')).toBe(true)
  })

  test.each([
    ['src/Broken.ts', 'export const =', 'script-parse-error', 'failed'],
    ['src/Broken.vue', '<template><div v-if /></template>', 'template-compile-error', 'failed'],
  ])('strict build rejects incomplete syntax in %s and persists the diagnostic', async (file, source, code, status) => {
    const root = createProject({ [file]: source })
    await expect(build({ root, configFile: false, logLevel: 'silent',
      plugins: [explicitImports({ mode: importsOnly })], build: { write: false, rollupOptions: { input: resolve(root, file) } },
    })).rejects.toThrow(code)
    expect(readReport(root)).toMatchObject({ status, diagnostics: [{ code, file: resolve(root, file) }], findings: [] })
  })

  test('logs and persists partial warnings in a strict-only build', async () => {
    const file = 'src/Partial.vue'
    const root = createProject({ [file]: '<template lang="pug">div hello</template>' })
    const logger = createLogger('silent')
    const warn = vi.spyOn(logger, 'warn')
    await build({ root, configFile: false, customLogger: logger,
      plugins: [explicitImports({ mode: importsOnly }), { name: 'fixture-vue', transform: (_, id) =>
        id.endsWith('.vue') ? 'export default {}' : undefined }],
      build: { write: false, rollupOptions: { input: resolve(root, file) } },
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unsupported-block'))
    expect(readReport(root)).toMatchObject({ status: 'partial', diagnostics: [{ code: 'unsupported-block', severity: 'warning' }] })
  })

  test('warns and replaces incomplete diagnostics on retransformation and deletion', async () => {
    const file = 'src/Partial.vue'
    const source = '<template lang="pug">div hello</template>'
    const root = createProject({ [file]: source })
    const logger = createLogger('silent')
    const warn = vi.spyOn(logger, 'warn')
    const server = await createServer({ root, configFile: false, customLogger: logger,
      server: { middlewareMode: true, ws: false },
      plugins: [explicitImports({ mode: 'warn' }), { name: 'fixture-vue', transform: (_, id) =>
        id.endsWith('.vue') ? 'export default {}' : undefined }],
    })
    const path = resolve(root, file)
    const transform = async (content: string) => {
      writeFileSync(path, content)
      server.moduleGraph.invalidateAll()
      await server.transformRequest('/' + file)
    }
    try {
      await transform(source)
      await vi.waitFor(() => expect(readReport(root)).toMatchObject({ status: 'partial', diagnostics: [{ code: 'unsupported-block' }] }))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('unsupported-block'))
      await transform('<template><div /></template>')
      await vi.waitFor(() => expect(readReport(root)).toMatchObject({ status: 'complete', diagnostics: [] }))
      await transform(source)
      await vi.waitFor(() => expect(readReport(root).status).toBe('partial'))
      rmSync(path)
      server.watcher.emit('unlink', path)
      await vi.waitFor(() => expect(readReport(root)).toMatchObject({ status: 'complete', diagnostics: [] }))
    } finally {
      await server.close()
    }
  })
})

describe('nested Git migration boundaries', () => {
  test('shares declared and discovered boundaries with audit and opts in by exact repository root', async () => {
    const declared = 'src/declared/main.ts'
    const nested = 'src/independent/main.ts'
    const child = 'src/independent/child/main.ts'
    const root = createProject({
      '.git/HEAD': 'ref: refs/heads/main',
      '.gitmodules': '[submodule "declared"]\n  path = src/declared\n',
      'src/independent/.git/HEAD': 'ref: refs/heads/nested',
      'src/independent/child/.git': 'gitdir: ../../../.git/modules/child',
      [declared]: original, [nested]: original, [child]: original,
    })
    const session = await openSession({ root, paths: [screen, declared, nested, child] })
    const roots = ['src/declared', 'src/independent', 'src/independent/child']
    const audit = auditProject({ root })
    expect(audit.findings.filter(item => item.kind === 'git-submodule').map(item => item.name).sort()).toEqual(roots)
    const preview = migrate(session, { dryRun: true })
    expect(preview.changed).toEqual([resolve(root, screen)])
    expect(preview.skipped).toMatchObject([...roots].sort((a, b) => (a + '/main.ts').localeCompare(b + '/main.ts')).map(path => ({
      code: 'git-boundary', repoRoot: resolve(root, path), file: resolve(root, path, 'main.ts'),
    })))
    const actual = migrate(session, { allowNestedRepos: ['src/declared', resolve(root, 'src/independent')] })
    expect(actual.changed).toEqual([declared, nested, screen].map(path => resolve(root, path)).sort())
    expect(actual.skipped).toMatchObject([{ file: resolve(root, child), code: 'git-boundary' }])
    expect(readFileSync(resolve(root, child), 'utf8')).toBe(original)
    expect(migrate(session, { allowNestedRepos: true }).changed).toEqual([resolve(root, child)])
    expect(migrate(session)).toMatchObject({ changed: [], skipped: [], fixed: [] })
    expect(readFileSync(resolve(root, '.gitmodules'), 'utf8')).toBe('[submodule "declared"]\n  path = src/declared\n')
  })

  test('protects the owning nested repo when srcDirs starts below its Git marker', async () => {
    const file = 'src/nested/lib/main.ts'
    const root = createProject({ 'src/nested/.git/HEAD': 'ref: refs/heads/main', [file]: original })
    const session = await openSession({ root, srcDirs: ['src/nested/lib'] })
    expect(migrate(session)).toMatchObject({ changed: [], skipped: [{ file: resolve(root, file), repoRoot: resolve(root, 'src/nested') }] })
    expect(readFileSync(resolve(root, file), 'utf8')).toBe(original)
  })

  test('protects a different repository reached through a source symlink', async () => {
    const nested = createProject({ '.git/HEAD': 'ref: refs/heads/main', 'main.ts': original })
    const root = createProject()
    symlinkSync(nested, resolve(root, 'src/linked'))
    const file = resolve(root, 'src/linked/main.ts')
    const session = await openSession({ root, paths: [file] })
    expect(migrate(session)).toMatchObject({ changed: [], skipped: [{ file, repoRoot: nested, code: 'git-boundary' }] })
    expect(readFileSync(resolve(nested, 'main.ts'), 'utf8')).toBe(original)
    expect(migrate(session, { allowNestedRepos: ['src/linked'] }).changed).toEqual([file])
  })

  test('blocks writes through symlinks pointing outside the project root without a Git marker', async () => {
    const outside = mkdtempSync(resolve('test/.tmp-outside-'))
    scratch.push(outside)
    writeFileSync(resolve(outside, 'main.ts'), original)
    const root = createProject()
    symlinkSync(outside, resolve(root, 'src/linked'))
    const linked = resolve(root, 'src/linked/main.ts')
    const physicalTarget = realpathSync(resolve(outside, 'main.ts'))
    const local = resolve(root, screen)
    const session = await openSession({ root, paths: [local, linked] })

    const strict = migrate(session, { strictCompleteness: true })
    expect(strict).toMatchObject({
      changed: [], status: 'partial',
      skipped: expect.arrayContaining([expect.objectContaining({ file: linked, code: 'external-path', targetPath: physicalTarget })]),
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'external-path', severity: 'warning', file: linked, detail: physicalTarget })]),
    })
    expect(readFileSync(local, 'utf8')).toBe(original)
    expect(readFileSync(resolve(outside, 'main.ts'), 'utf8')).toBe(original)

    const result = migrate(session)
    expect(result).toMatchObject({
      changed: [local], status: 'partial',
      skipped: [{ file: linked, code: 'external-path', targetPath: physicalTarget }],
      diagnostics: [{ code: 'external-path', severity: 'warning', file: linked, detail: physicalTarget }],
    })
    expect(readFileSync(resolve(outside, 'main.ts'), 'utf8')).toBe(original)

    expect(migrate(session, { allowNestedRepos: true })).toMatchObject({
      changed: [], status: 'partial',
      skipped: [{ file: linked, code: 'external-path', targetPath: physicalTarget }],
    })
    expect(migrate(session, { allowNestedRepos: ['src/linked'] })).toMatchObject({
      changed: [], status: 'partial',
      skipped: [{ file: linked, code: 'external-path', targetPath: physicalTarget }],
    })
    expect(readFileSync(resolve(outside, 'main.ts'), 'utf8')).toBe(original)

    const cli = spawnSync(process.execPath, [resolve('dist/cli.mjs'), 'migrate', '--root', root, '--dry-run', 'src/linked'], { encoding: 'utf8' })
    expect(cli.status).toBe(0)
    expect(cli.stdout).toContain(`Skipped src/linked/main.ts (${physicalTarget})`)
  })

  test('blocks a symlink inside an allowed nested Git repo when it points to another unallowed Git repo', async () => {
    const deep = createProject({ '.git/HEAD': 'ref: refs/heads/deep', 'main.ts': original })
    const root = createProject({ 'src/allowed/.git/HEAD': 'ref: refs/heads/allowed' })
    symlinkSync(deep, resolve(root, 'src/allowed/link'))
    const file = resolve(root, 'src/allowed/link/main.ts')
    const session = await openSession({ root, paths: [file] })
    expect(migrate(session, { allowNestedRepos: ['src/allowed'] })).toMatchObject({
      changed: [], skipped: [{ file, repoRoot: deep, code: 'git-boundary' }],
    })
    expect(readFileSync(resolve(deep, 'main.ts'), 'utf8')).toBe(original)
  })

  test('migrates and is idempotent in a plain directory', async () => {
    const root = createProject()
    const session = await openSession({ root, paths: [screen] })
    expect(migrate(session, { dryRun: true })).toMatchObject({ changed: [resolve(root, screen)], skipped: [] })
    expect(readFileSync(resolve(root, screen), 'utf8')).toBe(original)
    expect(migrate(session)).toMatchObject({ changed: [resolve(root, screen)], skipped: [] })
    expect(migrate(session)).toMatchObject({ changed: [], skipped: [] })
  })

  test('keeps imports inside a nested repository relative and blocks host-only paths', async () => {
    const matrix = 'src/commons/menus/ProductMatrix.vue'
    const source = [
      '<script setup lang="ts">',
      'const store = usePortalStore()',
      '</script>',
      '<template><MenuItem /><span>{{ menu.insight }}</span></template>',
    ].join('\n')
    const root = createProject({
      'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}',
      '.git/HEAD': 'ref: refs/heads/main',
      'src/commons/.git/HEAD': 'ref: refs/heads/main',
      'src/commons/menus/menus.ts': 'export const menu = { insight: 1 }\n',
      'src/commons/menus/MenuItem.vue': '<template><div /></template>',
      'src/stores/usePortalStore.ts': 'export const usePortalStore = () => ({})\n',
      'src/auto-imports.d.ts': [
        'export {}',
        'declare global {',
        "  const menu: typeof import('@/commons/menus/menus').menu",
        "  const usePortalStore: typeof import('@/stores/usePortalStore').usePortalStore",
        '}',
      ].join('\n'),
      'components.d.ts': "declare module 'vue' { interface GlobalComponents {"
        + " MenuItem: typeof import('@/commons/menus/MenuItem.vue').default } }",
      [matrix]: source,
    })
    const session = await openSession({ root, paths: ['src/commons'] })
    expect(session.project.aliasFor(resolve(root, 'src/commons/menus/MenuItem.vue'), false, resolve(root, matrix)))
      .toBe('./MenuItem.vue')
    expect(session.project.crossRepositoryImport(resolve(root, matrix), resolve(root, 'src/stores/usePortalStore.ts'))).toBe(true)
    expect(session.project.crossRepositoryImport(resolve(root, matrix), resolve(root, 'src/commons/menus/menus.ts'))).toBe(false)

    const result = migrate(session, { allowNestedRepos: ['src/commons'] })
    expect(result.changed).toEqual([resolve(root, matrix)])
    const output = readFileSync(resolve(root, matrix), 'utf8')
    expect(output).toContain("import MenuItem from './MenuItem.vue'")
    expect(output).toContain("import { menu } from './menus'")
    expect(output).not.toContain('@/commons')
    expect(output).not.toContain('@/stores')
    expect(result.manual).toMatchObject([{
      name: 'usePortalStore', fixable: false, reason: expect.stringContaining('different Git repository'),
    }])
    expect(result.manual[0].conflict).toBeUndefined()
    expect(readFileSync(resolve(root, 'src/stores/usePortalStore.ts'), 'utf8')).toBe('export const usePortalStore = () => ({})\n')

    const again = migrate(session, { allowNestedRepos: ['src/commons'] })
    expect(again).toMatchObject({ changed: [], skipped: [] })
    expect(readFileSync(resolve(root, matrix), 'utf8')).toBe(output)
  })

  test('moves fixable findings in boundary-skipped files to manual so fixable and pending stay consistent', async () => {
    const root = createProject({
      '.git/HEAD': 'ref: refs/heads/main',
      'src/nested/.git/HEAD': 'ref: refs/heads/nested',
      'src/nested/view.ts': original,
      [screen]: 'export const ok = 1\n',
      [views]: '<template><div /></template>',
    })
    const nestedFile = resolve(root, 'src/nested/view.ts')
    const session = await openSession({ root })

    for (const dryRun of [true, false]) {
      const result = migrate(session, { dryRun })
      expect(result).toMatchObject({
        changed: [],
        fixable: [],
        fixed: [],
        pending: [],
        skipped: [{ file: nestedFile, code: 'git-boundary' }],
        manual: [{ file: nestedFile, name: 'ref', fixable: false, reason: expect.stringContaining('nested Git repository') }],
        completeness: { status: 'incomplete', manual: 1, skipped: 1, pending: 0 },
      })
    }
    expect(readFileSync(nestedFile, 'utf8')).toBe(original)
  })

  test('shares Vite and Vitest registry ownership consistently across audit, check, migrate, and lifecycle', async () => {
    const root = mkdtempSync(resolve('test/.tmp-'))
    scratch.push(root)
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ type: 'module', devDependencies: { 'unplugin-auto-import': '1' } }, null, 2),
      'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: 'src/web.auto-imports.d.ts' })] }\n",
      'vitest.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: 'src/test.auto-imports.d.ts' })] }\n",
      'src/web.auto-imports.d.ts': "export {}\ndeclare global {\n  const useShared: typeof import('app-kit')['useShared']\n}\n",
      'src/test.auto-imports.d.ts': "export {}\ndeclare global {\n  const useShared: typeof import('test-kit')['useShared']\n}\n",
      'custom-app.d.ts': "export {}\ndeclare global {\n  const useShared: typeof import('override-app')['useShared']\n}\n",
      'custom-test.d.ts': "export {}\ndeclare global {\n  const useShared: typeof import('override-test')['useShared']\n}\n",
      'src/app.ts': 'export const appValue = useShared()\n',
      'tests/app.spec.ts': "vi.stubGlobal('useShared', vi.fn())\nexport const testValue = useShared()\n",
    }
    for (const [file, contents] of Object.entries(files)) {
      const target = resolve(root, file)
      mkdirSync(resolve(target, '..'), { recursive: true })
      writeFileSync(target, contents)
    }

    const mode = { imports: 'warn', components: 'off', directives: 'off' } as const
    const appReg = resolve(root, 'src/web.auto-imports.d.ts')
    const testReg = resolve(root, 'src/test.auto-imports.d.ts')

    // 1. audit resolves app and test registries separately and maps the test mock to test-kit
    const audit = auditProject({ root, mode })
    expect(audit.sources.imports).toBe(appReg)
    expect(audit.testSources?.imports).toBe(testReg)
    expect(audit.testRegistrySource).toBe('auto-discovered')
    expect(audit.findings).toContainEqual(expect.objectContaining({
      kind: 'global-mock',
      file: resolve(root, 'tests/app.spec.ts'),
      name: 'useShared',
    }))
    expect(audit.tasks).toContainEqual(expect.objectContaining({
      kind: 'test-global-mock',
      symbol: 'useShared',
      module: 'test-kit',
      affectedFiles: [resolve(root, 'tests/app.spec.ts')],
    }))

    // 2. check without tests must NOT let alphabetically earlier src/test.auto-imports.d.ts pollute app resolution
    const appSession = await openSession({ root, mode })
    expect(appSession.registry.sources.imports).toBe(appReg)
    expect(check(appSession, { report: false }).report.findings).toMatchObject([
      { file: resolve(root, 'src/app.ts'), name: 'useShared', suggestion: "import { useShared } from 'app-kit'" },
    ])

    // 3. check with includeTests auto-discovers the isolated Vitest registry and resolves each side to its own module
    const mixedSession = await openSession({ root, includeTests: true, mode })
    expect(mixedSession.registry.sources.imports).toBe(appReg)
    expect(mixedSession.testRegistry?.sources.imports).toBe(testReg)
    expect(mixedSession.testRegistrySource).toBe('auto-discovered')
    expect(check(mixedSession, { report: false }).report.findings).toMatchObject([
      { file: resolve(root, 'src/app.ts'), name: 'useShared', suggestion: "import { useShared } from 'app-kit'" },
      { file: resolve(root, 'tests/app.spec.ts'), name: 'useShared', suggestion: "import { useShared } from 'test-kit'" },
    ])

    // 4. explicit overrides (--share-test-registry and explicit app/test paths) remain intact
    const sharedSession = await openSession({ root, includeTests: true, mode, testRegistry: true })
    expect(sharedSession.testRegistrySource).toBe('shared')
    expect(check(sharedSession, { report: false }).report.findings.map(finding => finding.suggestion))
      .toEqual(["import { useShared } from 'app-kit'", "import { useShared } from 'app-kit'"])

    const explicitSession = await openSession({
      root,
      includeTests: true,
      mode,
      importsDts: 'custom-app.d.ts',
      testRegistry: { importsDts: 'custom-test.d.ts' },
    })
    expect(explicitSession.testRegistrySource).toBe('dedicated')
    expect(check(explicitSession, { report: false }).report.findings.map(finding => finding.suggestion))
      .toEqual(["import { useShared } from 'override-app'", "import { useShared } from 'override-test'"])

    // 5. lifecycle plan uses the exact same app/test ownership
    const blockedPlan = planMigration({ root, capabilities: ['script-imports'] })
    expect(blockedPlan.testScope.registry).toBe('auto-discovered')
    expect(blockedPlan.status).toBe('blocked')
    expect(blockedPlan.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'remaining-findings' }),
      expect.objectContaining({ code: 'global-mock' }),
    ]))

    // 6. migrate writes app-kit to src/app.ts and test-kit to tests/app.spec.ts, unblocking lifecycle plan once mock is migrated
    const migrated = migrate(mixedSession)
    expect(migrated.manual).toEqual([])
    expect(readFileSync(resolve(root, 'src/app.ts'), 'utf8')).toContain("import { useShared } from 'app-kit'")
    expect(readFileSync(resolve(root, 'tests/app.spec.ts'), 'utf8')).toContain("import { useShared } from 'test-kit'")

    writeFileSync(
      resolve(root, 'tests/app.spec.ts'),
      "import { useShared } from 'test-kit'\nvi.mock('test-kit', () => ({ useShared: vi.fn() }))\nexport const testValue = useShared()\n",
    )
    const readyPlan = planMigration({ root, capabilities: ['script-imports'] })
    expect(readyPlan.testScope.registry).toBe('auto-discovered')
    expect(readyPlan.status).toBe('ready')
    expect(readyPlan.blockers).toEqual([])
  })

  test('fails openSession when an isolated Vitest registry is missing and preserves confirmation without isolated Vitest', async () => {
    const missingVitestRoot = mkdtempSync(resolve('test/.tmp-'))
    scratch.push(missingVitestRoot)
    for (const [file, contents] of Object.entries({
      'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: 'src/web.auto-imports.d.ts' })] }\n",
      'vitest.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: 'src/missing-test.auto-imports.d.ts' })] }\n",
      'src/web.auto-imports.d.ts': "export {}\ndeclare global { const useShared: typeof import('app-kit')['useShared'] }\n",
      'src/app.ts': 'export const appValue = useShared()\n',
      'tests/app.spec.ts': 'export const testValue = useShared()\n',
    })) {
      const target = resolve(missingVitestRoot, file)
      mkdirSync(resolve(target, '..'), { recursive: true })
      writeFileSync(target, contents)
    }
    const mode = { imports: 'warn', components: 'off', directives: 'off' } as const
    // App-only session still succeeds
    await expect(openSession({ root: missingVitestRoot, mode })).resolves.toMatchObject({
      registry: { sources: { imports: resolve(missingVitestRoot, 'src/web.auto-imports.d.ts') } },
    })
    // Including tests must fail rather than silently scanning with an empty test registry
    await expect(openSession({ root: missingVitestRoot, includeTests: true, mode }))
      .rejects.toThrow(/Test registry: Missing imports registry/)

    // A Vitest config that only merges vite.config.ts without an isolated Vitest plugin still requires explicit confirmation
    const mergedVitestRoot = mkdtempSync(resolve('test/.tmp-'))
    scratch.push(mergedVitestRoot)
    for (const [file, contents] of Object.entries({
      'vite.config.ts': "import AutoImport from 'unplugin-auto-import/vite'\nexport default { plugins: [AutoImport({ dts: 'src/web.auto-imports.d.ts' })] }\n",
      'vitest.config.ts': "import { mergeConfig } from 'vitest/config'\nimport viteConfig from './vite.config'\nexport default mergeConfig(viteConfig, { test: {} })\n",
      'src/web.auto-imports.d.ts': "export {}\ndeclare global { const useShared: typeof import('app-kit')['useShared'] }\n",
      'src/app.ts': 'export const appValue = useShared()\n',
      'tests/app.spec.ts': 'export const testValue = useShared()\n',
    })) {
      const target = resolve(mergedVitestRoot, file)
      mkdirSync(resolve(target, '..'), { recursive: true })
      writeFileSync(target, contents)
    }
    await expect(openSession({ root: mergedVitestRoot, includeTests: true, mode }))
      .rejects.toThrow(/Select the registry for the included tests/)
    await expect(openSession({ root: mergedVitestRoot, includeTests: true, mode, testRegistry: true }))
      .resolves.toMatchObject({ testRegistrySource: 'shared' })
  })
})

