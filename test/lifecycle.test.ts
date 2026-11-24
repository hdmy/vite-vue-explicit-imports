import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'pathe'
import { build } from 'vite'
import { afterEach, expect, test, vi } from 'vitest'
import { discoverVerificationCommands, discoverVerificationPlan, finalizeMigration, planMigration, verifyMigration } from '../src/index'

const fault = vi.hoisted(() => ({ target: '' }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    renameSync(from: string, to: string) {
      if (to === fault.target && from.endsWith('/next')) throw new Error('Injected write error.')
      return fs.renameSync(from, to)
    },
  }
})

const scratch: string[] = []
const auto = "import AutoImport from 'unplugin-auto-import/vite'"
const components = "import Components from 'unplugin-vue-components/vite'"
const declarations = "export {}; declare global { const ref: typeof import('vue').ref }"
const componentsDts = "export {}; declare module 'vue' { interface GlobalComponents { Panel: typeof import('vue')['Transition'] } }"
const pass = 'node -e "console.log(\'isolated ok\')"'
const syntheticGates = { command: pass, gates: ['build', 'typecheck'] as ('build' | 'typecheck')[] }

function project(files: Record<string, string>): string {
  const root = mkdtempSync(resolve('test/.tmp-lifecycle-'))
  scratch.push(root)
  for (const [file, source] of Object.entries(files)) {
    const path = resolve(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source)
  }
  return root
}
const read = (root: string, file: string) => readFileSync(resolve(root, file), 'utf8')
const exists = (root: string, file: string) => existsSync(resolve(root, file))

afterEach(() => {
  fault.target = ''
  for (const root of scratch.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('plans mixed plugin exit by capability and retains unrelated component findings and artifacts', () => {
  const root = project({
    'src/App.vue': '<template><Panel/></template>',
    'vite.config.ts': auto + '\n' + components + '\nexport default { plugins: [AutoImport(), Components()] }',
    'auto-imports.d.ts': declarations,
    'components.d.ts': componentsDts,
    'package.json': '{"devDependencies":{"unplugin-auto-import":"1","unplugin-vue-components":"1"}}',
  })
  const plan = planMigration({ root, capabilities: ['script-imports'] })
  expect(plan).toMatchObject({ status: 'ready', scanStatus: 'complete', findingsSummary: { total: 0 },
    targetCapabilities: ['script-imports', 'generated-type-declarations'] })
  expect(plan.retainedPlugins).toMatchObject([{ usage: { plugin: 'unplugin-vue-components' }, reasons: [expect.stringContaining('outside')] }])
  const vite = plan.plannedEdits.find(item => item.file.endsWith('vite.config.ts'))!
  expect(vite.after).toContain('Components()')
  expect(vite.after).not.toContain('AutoImport')
  expect(plan.plannedDeletions.map(item => item.file)).toEqual([resolve(root, 'auto-imports.d.ts')])
  expect(planMigration({ root })).toMatchObject({ status: 'blocked', findingsSummary: { components: 1 } })
})

test('retains a component plugin serving directives and allows exit when directives are disabled', () => {
  const root = project({
    'src/main.ts': 'export const answer = 42',
    'vite.config.ts': components + '\nexport default { plugins: [Components()] }',
    'components.d.ts': componentsDts,
  })
  expect(planMigration({ root, categories: ['components'] }).retainedPlugins).toMatchObject([
    { reasons: [expect.stringContaining('template-directives')] },
  ])
  writeFileSync(resolve(root, 'vite.config.ts'), components + '\nexport default { plugins: [Components({ directives: false })] }')
  const plan = planMigration({ root, categories: ['components'] })
  expect(plan.retainedPlugins).toEqual([])
  expect(plan.plannedDeletions).toMatchObject([{ file: resolve(root, 'components.d.ts') }])
})

test.each([
  ['ElementPlusResolver', 'element-plus'],
  ['AntDesignVueResolver', 'ant-design-vue'],
])('requires explicit confirmation of %s side effects', (resolver, pkg) => {
  const root = project({
    'vite.config.ts': components + "\nimport { " + resolver + " as UI } from 'unplugin-vue-components/resolvers'\n"
      + 'export default { plugins: [Components({ directives: false, resolvers: [UI()] })] }',
    'components.d.ts': componentsDts,
    'package.json': '{"devDependencies":{"unplugin-vue-components":"1"}}',
  })
  expect(planMigration({ root })).toMatchObject({ status: 'manual-review', plannedEdits: [], plannedDeletions: [],
    manualReview: [{ code: 'resolver-side-effects', message: expect.stringContaining(pkg) }] })
  const plan = planMigration({ root, externalStyles: [pkg] })
  expect(plan.status).toBe('ready')
  expect(plan.plannedEdits).toHaveLength(2)
  expect(plan.plannedEdits.every(edit => !edit.after?.includes('unplugin-vue-components'))).toBe(true)
})

test('handles separate Vite and Vitest registries and keeps unknown dynamic configs for review', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'vitest.unit.config.ts': auto + "\nexport default { plugins: [AutoImport({ dts: './src/unit.auto-imports.d.ts' })] }",
    'vite.web.config.ts': components + '\nexport default { plugins: [Components(makeOptions())] }',
    'auto-imports.d.ts': declarations,
    'src/unit.auto-imports.d.ts': "export {}; declare global { const vi: typeof import('vitest').vi }",
    'test/example.test.ts': "import { vi } from 'vitest'; vi.fn()",
  })
  const imports = planMigration({ root, categories: ['imports'] })
  expect(imports.status).toBe('ready')
  expect(imports.plannedEdits.map(edit => edit.file)).toEqual([
    resolve(root, 'vite.config.ts'), resolve(root, 'vitest.unit.config.ts'),
  ])
  expect(imports.auditSummary.byKind['vitest-auto-import']).toBe(1)
  const all = planMigration({ root })
  expect(all.status).toBe('manual-review')
  expect(all.manualReview.some(item => item.code === 'dynamic-config')).toBe(true)
  expect(all.plannedEdits).toHaveLength(2)
  const result = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  expect(result).toMatchObject({ status: 'manual-review', applied: true, isolatedVerification: { status: 'passed' } })
  expect(read(root, 'vite.web.config.ts')).toContain('Components(makeOptions())')
})

test('blocks relevant audit findings while an unselected capability remains outside the gate', () => {
  const root = project({
    'vite.config.ts': auto + '\n' + components + '\nexport default { plugins: [AutoImport(), Components()] }',
    'auto-imports.d.ts': declarations,
    'components.d.ts': componentsDts,
    'test/sample.test.ts': 'globalThis.ref = vi.fn()',
  })
  const result = verifyMigration({ root, categories: ['imports'], verifyCommands: [syntheticGates] })
  expect(result).toMatchObject({ status: 'blocked', isolatedVerification: { status: 'skipped' }, plannedEdits: [] })
  expect(result.blockers).toContainEqual(expect.objectContaining({ code: 'global-mock' }))
  expect(planMigration({ root, categories: ['components'] }).blockers).toEqual([])
})

test.each([
  ['src/bad.ts', 'const =', 'failed'],
  ['src/Bad.vue', '<template lang="pug">div</template>', 'partial'],
])('blocks isolated verification when the scan for %s is incomplete', (file, source, scanStatus) => {
  const root = project({ [file]: source })
  expect(verifyMigration({ root, verifyCommands: [syntheticGates] })).toMatchObject({ status: 'blocked', scanStatus,
    blockers: [{ code: 'incomplete-scan' }], isolatedVerification: { status: 'skipped' } })
})

function installFixtureDependency(root: string, pkg: string, exports: string | Record<string, string>,
  entry: string, source: string) {
  const dependency = resolve(root, 'node_modules', pkg)
  mkdirSync(dependency, { recursive: true })
  writeFileSync(resolve(dependency, 'package.json'), JSON.stringify({ name: pkg, type: 'module', exports }))
  writeFileSync(resolve(dependency, entry), source)
}

function linkFixtureTools(root: string, ...packages: string[]) {
  mkdirSync(resolve(root, 'node_modules'), { recursive: true })
  for (const pkg of packages) symlinkSync(resolve('node_modules', pkg), resolve(root, 'node_modules', pkg))
}

function teardownProject() {
  return {
    'src/main.ts': 'export const answer = 42',
    'vite.config.ts': auto + `
import { ref } from 'vue'
const next = () => ({ name: 'keep' })
export default {
  plugins: [
    next(), // keep this comment, including its comma
    AutoImport({ eslintrc: { enabled: true }, dumpUnimportItems: true }) /* preserve, please */,
  ],
}
void ref
`,
    'auto-imports.d.ts': declarations,
    '.unimport-items.json': '[{"from":"vue","name":"ref"}]',
    '.eslintrc-auto-import.json': '{"globals":{}}',
    '.eslintrc.json': '{"extends":["eslint:recommended","./.eslintrc-auto-import.json"],"root":true}\n',
    'package.json': '{\n  "type": "module",\n  "devDependencies": {\n    "unplugin-auto-import": "^1",\n    "other": "^2"\n  }\n}\n',
    'tsconfig.json': '{\n  // keep this comment\n  "include": ["src/**/*.ts", "*.d.ts"],\n  "files": ["./auto-imports.d.ts"],\n}\n',
    'index.html': '<script type="module" src="/src/main.ts"></script>',
  }
}

test('previews and applies config, ESLint, JSONC and manifest cleanup idempotently', () => {
  const files = teardownProject()
  const root = project(files)
  const preview = finalizeMigration({ root, dryRun: true, verifyCommands: ['exit 42'] })
  expect(preview).toMatchObject({ status: 'ready', dryRun: true, applied: false })
  expect(preview.plannedEdits.map(edit => edit.file.split('/').at(-1)?.slice())).toEqual([
    'vite.config.ts', '.eslintrc.json', 'tsconfig.json', 'package.json',
  ])
  expect(preview.plannedDeletions).toHaveLength(3)
  for (const [file, content] of Object.entries(files)) expect(read(root, file)).toBe(content)
  expect(verifyMigration({ root })).toMatchObject({ status: 'manual-review', isolatedVerification: { status: 'skipped',
    reason: expect.stringContaining('--verify-cmd') } })
  expect(finalizeMigration({ root, apply: true })).toMatchObject({ applied: false, status: 'blocked' })
  expect(finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })).toMatchObject({
    status: 'completed', applied: true, appliedDeletions: expect.arrayContaining([resolve(root, 'auto-imports.d.ts')]),
  })
  expect(read(root, 'vite.config.ts')).toContain('/* preserve, please */')
  expect(read(root, 'vite.config.ts')).toContain('next(), // keep this comment')
  expect(read(root, 'vite.config.ts')).not.toContain('AutoImport')
  expect(read(root, 'tsconfig.json')).toContain('// keep this comment')
  expect(read(root, 'tsconfig.json')).not.toContain('"files"')
  expect(JSON.parse(read(root, '.eslintrc.json'))).toEqual({ root: true, extends: ['eslint:recommended'] })
  expect(JSON.parse(read(root, 'package.json')).devDependencies).toEqual({ other: '^2' })
  expect(finalizeMigration({ root, apply: true })).toMatchObject({ status: 'already-clean', applied: false, plannedEdits: [], plannedDeletions: [] })
  expect(exists(root, '.explicit-imports-report.json')).toBe(false)
})

test('uses scoped references before removing individual import specifiers', () => {
  const root = project({
    'vite.config.ts': `import AutoImport, { helper as keep } from 'unplugin-auto-import/vite'
      function other(AutoImport: number) { return AutoImport }
      export default { plugins: [keep(), (AutoImport())] }
      void other`,
    'auto-imports.d.ts': declarations,
    'package.json': '{"devDependencies":{"unplugin-auto-import":"1"}}',
  })
  const result = planMigration({ root })
  expect(result.status).toBe('manual-review')
  expect(result.plannedEdits).toHaveLength(1)
  expect(result.plannedEdits[0].after).toContain("{ helper as keep } from 'unplugin-auto-import/vite'")
  expect(result.plannedEdits[0].after).toContain('return AutoImport')
  expect(result.plannedEdits[0].after).not.toContain('(AutoImport())')
})

test('retains empty globals when imported into a complex ESLint config', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport({ eslintrc: { enabled: true } })] }',
    '.eslintrc-auto-import.json': '{"globals":{}}',
    'auto-imports.d.ts': declarations,
    'eslint.config.mjs': "import data from './.eslintrc-auto-import.json'\nexport default [{ languageOptions: { globals: data.globals } }]",
  })
  const preview = planMigration({ root })
  expect(preview.status).toBe('manual-review')
  expect(preview.plannedDeletions.map(item => item.file)).toEqual([resolve(root, 'auto-imports.d.ts')])
  expect(preview.manualReview).toContainEqual(expect.objectContaining({ code: 'unhandled-consumer' }))
})

test('verifies pure AutoImport exit with real Vite and TypeScript using ancestor workspace dependencies', () => {
  const files = teardownProject()
  files['src/main.ts'] = "import { ref } from 'vue'; export const answer = ref(42).value"
  const dir = project(Object.fromEntries(Object.entries(files).map(([file, contents]) => ['apps/web/' + file, contents])))
  const root = resolve(dir, 'apps/web')
  writeFileSync(resolve(dir, 'pnpm-workspace.yaml'), 'packages: ["apps/*"]')
  symlinkSync(resolve('node_modules'), resolve(dir, 'node_modules'))
  const result = verifyMigration({ root, verifyCommands: [
    'node ../../node_modules/vite/bin/vite.js build',
    'node ../../node_modules/typescript/bin/tsc --noEmit',
    'test -f dist/index.html && test ! -f auto-imports.d.ts',
  ] })
  if (result.isolatedVerification.status === 'failed') {
    throw new Error(result.isolatedVerification.commands.filter(command => !command.passed)
      .map(command => command.stdout + command.stderr).join('\n'))
  }
  expect(result).toMatchObject({ status: 'ready', isolatedVerification: { status: 'passed',
    commands: [{ passed: true, exitCode: 0 }, { passed: true, exitCode: 0 }, { passed: true, exitCode: 0 }] } })
  for (const [file, content] of Object.entries(files)) expect(read(root, file)).toBe(content)
  expect(exists(root, 'dist')).toBe(false)
}, 180_000)

test('aborts the real cleanup when removing the generated declarations breaks tsc', () => {
  const files = teardownProject()
  files['auto-imports.d.ts'] += '\ndeclare global { const generatedGlobal: number }'
  files['src/main.ts'] = 'export const answer = generatedGlobal'
  const root = project(files)
  symlinkSync(resolve('node_modules'), resolve(root, 'node_modules'))
  const result = finalizeMigration({ root, apply: true, allowIncompleteVerification: true, verifyCommands: [
    'node node_modules/typescript/bin/tsc --noEmit', pass,
  ] })
  expect(result).toMatchObject({ status: 'blocked', applied: false, isolatedVerification: {
    status: 'failed', commands: [{ passed: false, stdout: expect.stringContaining('generatedGlobal') }, { passed: true }],
  } })
  for (const [file, content] of Object.entries(files)) expect(read(root, file)).toBe(content)
})

test('rolls back edits and deletions when a real-workspace replacement fails', () => {
  const files = teardownProject()
  const root = project(files)
  fault.target = resolve(root, 'package.json')
  const result = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  expect(result).toMatchObject({ status: 'blocked', applied: false, blockers: [{ code: 'apply-failed',
    message: expect.stringContaining('Injected write error') }] })
  for (const [file, content] of Object.entries(files)) expect(read(root, file)).toBe(content)
})

test('marks isolation unverified for external shared config and leaves the parent manifest untouched', () => {
  const workspace = project({
    'pnpm-workspace.yaml': 'packages: ["apps/*"]',
    'package.json': '{"devDependencies":{"unplugin-auto-import":"1"}}',
    'apps/web/vite.config.ts': "import base from '../../base'; export default base",
    'base.ts': auto + '\nexport default { plugins: [AutoImport({ dts: false, imports: [] })] }',
  })
  const root = resolve(workspace, 'apps/web')
  const result = verifyMigration({ root, verifyCommands: [syntheticGates] })
  expect(result).toMatchObject({ status: 'manual-review', isolatedVerification: { status: 'unverified' }, plannedEdits: [] })
  expect(read(workspace, 'package.json')).toContain('unplugin-auto-import')
})

test('cleans unused static ESLint imports and reads while preserving unrelated statements', () => {
  const root = project({
    'eslint.config.mjs': `import globals from './.eslintrc-auto-import.json';
      import { readFileSync as read } from 'node:fs';
      const data = read('./.eslintrc-auto-import.json', 'utf8');
      export default [];`,
    '.eslintrc.cjs': "const globals = require('./.eslintrc-auto-import.json'); module.exports = {};",
    '.eslintrc-auto-import.json': '{"globals":{}}',
  })
  const plan = planMigration({ root, categories: ['imports'] })
  expect(plan).toMatchObject({ status: 'ready', plannedDeletions: [{ file: resolve(root, '.eslintrc-auto-import.json') }] })
  expect(plan.plannedEdits).toHaveLength(2)
  expect(plan.plannedEdits.every(edit => !edit.after?.includes('.eslintrc-auto-import.json'))).toBe(true)
  expect(plan.plannedEdits.find(edit => edit.file.endsWith('.mjs'))?.after).toContain('export default [];')
})

test('blocks without writing the real project when removing the legacy plugin breaks a working Vite build', async () => {
  const files = teardownProject()
  files['src/main.ts'] = "import 'virtual:fixture-generated-by-plugin'"
  const root = project(files)
  linkFixtureTools(root, 'vite', 'vue')
  installFixtureDependency(root, 'unplugin-auto-import', { './vite': './vite.mjs' }, 'vite.mjs', `
    export default () => ({
      name: 'virtual-fixture',
      resolveId(id) { if (id === 'virtual:fixture-generated-by-plugin') return '\\0' + id },
      load(id) { if (id === '\\0virtual:fixture-generated-by-plugin') return 'export default 42' },
    })
  `)
  await expect(build({ root, logLevel: 'silent', build: { write: false } })).resolves.toBeDefined()
  const result = finalizeMigration({ root, apply: true, allowIncompleteVerification: true, verifyCommands: ['node node_modules/vite/bin/vite.js build'] })
  expect(result).toMatchObject({ status: 'blocked', applied: false, isolatedVerification: {
    status: 'failed', commands: [{ passed: false, stderr: expect.stringContaining('virtual:fixture-generated-by-plugin') }],
  } })
  for (const [file, content] of Object.entries(files)) expect(read(root, file)).toBe(content)
  expect(exists(root, 'dist')).toBe(false)
})

test.each(['unimportItems', 'importsDts', 'componentsDts'] as const)('rejects an explicitly missing test registry %s', key => {
  const root = project({})
  expect(() => planMigration({ root, testRegistry: { [key]: 'missing-registry' } })).toThrow('Test registry file does not exist: missing-registry')
})

test.each([true, false])('handles an extended tsconfig when its last files entry is removed (own include: %s)', withInclude => {
  const root = project({
    'auto-imports.d.ts': declarations,
    'base.json': '{}',
    'tsconfig.json': JSON.stringify({ extends: './base.json', files: ['./auto-imports.d.ts'], ...(withInclude && { include: ['src'] }) }),
    'src/main.ts': 'export const value = 1',
  })
  const plan = planMigration({ root })
  if (withInclude) {
    expect(plan.plannedEdits.map(edit => JSON.parse(edit.after!))).toEqual([{ extends: './base.json', include: ['src'] }])
    expect(plan.plannedDeletions).toHaveLength(1)
  } else {
    expect(plan.plannedEdits).toEqual([])
    expect(plan.plannedDeletions).toEqual([])
    expect(plan.manualReview).toContainEqual(expect.objectContaining({ code: 'unsafe-consumer-edit' }))
  }
})

test('keeps components while migrating directives and allows a directives-only plugin to exit', () => {
  const originalConfig = components + '\nexport default { plugins: [Components()] }'
  const root = project({ 'vite.config.ts': originalConfig, 'components.d.ts': componentsDts })
  const retained = planMigration({ root, categories: ['directives'] })
  expect(retained.retainedPlugins).toMatchObject([{ reasons: [expect.stringContaining('template-components')] }])
  expect(retained.plannedDeletions).toEqual([])
  writeFileSync(resolve(root, 'vite.config.ts'), originalConfig.replace('Components()', 'Components({ dirs: [] })'))
  const exclusive = verifyMigration({ root, categories: ['directives'], verifyCommands: [syntheticGates] })
  expect(exclusive).toMatchObject({ status: 'ready', targetCapabilities: ['template-directives', 'generated-type-declarations'],
    plannedDeletions: [{ file: resolve(root, 'components.d.ts') }], retainedPlugins: [] })
})

test('verifies an actual mixed-config Vite build after exiting only script imports', () => {
  const root = project({
    'vite.config.ts': auto + '\n' + components + '\nexport default { plugins: [AutoImport(), Components()] }',
    'auto-imports.d.ts': declarations,
    'components.d.ts': componentsDts,
    'package.json': '{"type":"module","devDependencies":{"unplugin-auto-import":"1","unplugin-vue-components":"1"}}',
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'src/main.ts': 'export const value = 1',
  })
  linkFixtureTools(root, 'vite')
  installFixtureDependency(root, 'unplugin-vue-components', { './vite': './vite.mjs' }, 'vite.mjs', `
    export default () => ({
      name: 'components-fixture',
      transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'components-fixture-retained' }, injectTo: 'head' }],
    })
  `)
  const result = finalizeMigration({ root, apply: true, categories: ['imports'], allowIncompleteVerification: true, verifyCommands: [
    'node node_modules/vite/bin/vite.js build',
    'node -e "if (!require(\'node:fs\').readFileSync(\'dist/index.html\', \'utf8\').includes(\'components-fixture-retained\')) process.exit(1)"',
  ] })
  expect(result).toMatchObject({ status: 'completed', applied: true, isolatedVerification: { status: 'passed' } })
  expect(read(root, 'vite.config.ts')).toContain('Components()')
  expect(exists(root, 'components.d.ts')).toBe(true)
  expect(exists(root, 'auto-imports.d.ts')).toBe(false)
  expect(exists(root, 'dist')).toBe(false)
  expect(JSON.parse(read(root, 'package.json')).devDependencies).toEqual({ 'unplugin-vue-components': '1' })
})

test('runs separate Vite and Vitest commands for distinct configurations in the same isolated replica', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'vitest.unit.config.ts': auto + '\nexport default { plugins: [AutoImport({ dts: "./unit.auto-imports.d.ts" })], test: { include: ["test/unit.test.ts"] } }',
    'auto-imports.d.ts': declarations,
    'unit.auto-imports.d.ts': "export {}; declare global { const expect: typeof import('vitest').expect }",
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'src/main.ts': 'export const value = 1',
    'test/unit.test.ts': "import { expect, test } from 'vitest'; test('uses explicit imports', () => expect(1 + 1).toBe(2))",
  })
  linkFixtureTools(root, 'vite', 'vitest')
  const commands = [
    'node node_modules/vite/bin/vite.js build --config vite.config.ts',
    'node node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts',
  ]
  const result = verifyMigration({ root, allowIncompleteVerification: true, verifyCommands: commands })
  expect(result).toMatchObject({ status: 'ready', isolatedVerification: {
    status: 'passed', commands: commands.map(command => ({ command, passed: true })),
  } })
  expect(read(root, 'vitest.unit.config.ts')).toContain('AutoImport(')
  expect(exists(root, 'unit.auto-imports.d.ts')).toBe(true)
  expect(exists(root, 'dist')).toBe(false)
})

test('applies to the selected workspace package and verifies npm tsconfig extends without editing the parent manifest', () => {
  const workspace = project({
    'pnpm-workspace.yaml': 'packages: ["apps/*"]',
    'package.json': '{"devDependencies":{"unplugin-auto-import":"1"}}',
    'apps/web/vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'apps/web/auto-imports.d.ts': declarations,
    'apps/web/tsconfig.json': '{"extends":"@fixture/tsconfig/base.json","include":["src","."],"files":["auto-imports.d.ts"]}',
    'apps/web/src/main.ts': 'export const answer = 42',
  })
  linkFixtureTools(workspace, 'typescript')
  installFixtureDependency(workspace, '@fixture/tsconfig', { './base.json': './base.json' }, 'base.json', '{"compilerOptions":{"strict":true}}')
  const root = resolve(workspace, 'apps/web')
  const result = finalizeMigration({ root, apply: true, allowIncompleteVerification: true, verifyCommands: ['node ../../node_modules/typescript/bin/tsc --noEmit'] })
  expect(result).toMatchObject({ status: 'manual-review', applied: true, isolatedVerification: { status: 'passed' },
    manualReview: [{ code: 'workspace-dependency', file: resolve(workspace, 'package.json') }] })
  expect(exists(root, 'auto-imports.d.ts')).toBe(false)
  expect(read(workspace, 'package.json')).toBe('{"devDependencies":{"unplugin-auto-import":"1"}}')
})

test('reports an explicitly missing config and leaves dry-run and failed apply read-only', () => {
  const root = project({ 'src/main.ts': 'export const value = 1' })
  const options = { root, config: 'missing.vite.ts', verifyCommands: ['touch should-not-exist'] }
  expect(finalizeMigration({ ...options, dryRun: true })).toMatchObject({ status: 'blocked', dryRun: true, applied: false, scanStatus: 'failed' })
  expect(finalizeMigration({ ...options, apply: true })).toMatchObject({ status: 'blocked', applied: false })
  expect(exists(root, 'should-not-exist')).toBe(false)
  expect(exists(root, '.explicit-imports-report.json')).toBe(false)
})

test('requires verification before deleting non-empty generated declarations even without glob coverage', () => {
  const nonEmptyRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': 'export {}\ndeclare global { const generatedGlobal: number }',
    'tsconfig.json': '{"include":["src/**/*.ts"],"files":["./auto-imports.d.ts"]}',
    'src/main.ts': 'export const value = generatedGlobal',
  })
  const plan = planMigration({ root: nonEmptyRoot })
  expect(plan.plannedDeletions).toMatchObject([{
    file: resolve(nonEmptyRoot, 'auto-imports.d.ts'), requiresVerification: true,
  }])
  const blocked = finalizeMigration({ root: nonEmptyRoot, apply: true })
  expect(blocked).toMatchObject({
    status: 'blocked', applied: false, blockers: [{ code: 'verification-incomplete' }],
  })
  expect(exists(nonEmptyRoot, 'auto-imports.d.ts')).toBe(true)
  expect(read(nonEmptyRoot, 'tsconfig.json')).toContain('auto-imports.d.ts')

  const emptyRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': 'export {}\n',
    'tsconfig.json': '{"include":["src/**/*.ts"],"files":["./auto-imports.d.ts"]}',
    'src/main.ts': 'export const value = 1',
  })
  expect(planMigration({ root: emptyRoot }).plannedDeletions).toMatchObject([{
    file: resolve(emptyRoot, 'auto-imports.d.ts'), requiresVerification: false,
  }])
  expect(finalizeMigration({ root: emptyRoot, apply: true })).toMatchObject({
    status: 'blocked', applied: false, blockers: [{ code: 'verification-incomplete' }],
  })
  expect(exists(emptyRoot, 'auto-imports.d.ts')).toBe(true)
  const applied = finalizeMigration({ root: emptyRoot, apply: true, verifyCommands: [syntheticGates] })
  expect(applied).toMatchObject({ status: 'completed', applied: true })
  expect(exists(emptyRoot, 'auto-imports.d.ts')).toBe(false)
})

test('retains package dependencies still referenced by project scripts, Vue SFCs, or package.json scripts', () => {
  const scriptRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'package.json': '{"devDependencies":{"unplugin-auto-import":"1"}}',
    'scripts/generate.mjs': "import AutoImport from 'unplugin-auto-import/vite'\nexport default AutoImport()\n",
    'src/main.ts': 'export const value = 1',
  })
  const scriptPlan = planMigration({ root: scriptRoot })
  expect(scriptPlan).toMatchObject({
    status: 'manual-review',
    manualReview: [{ code: 'retained-dependency', file: resolve(scriptRoot, 'package.json') }],
  })
  expect(scriptPlan.plannedEdits.map(edit => edit.file)).not.toContain(resolve(scriptRoot, 'package.json'))

  const pkgScriptRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'package.json': '{"scripts":{"gen":"node -e \\"import(\'unplugin-auto-import\')\\""},"devDependencies":{"unplugin-auto-import":"1"}}',
    'src/main.ts': 'export const value = 1',
  })
  const pkgScriptPlan = planMigration({ root: pkgScriptRoot })
  expect(pkgScriptPlan).toMatchObject({
    status: 'manual-review',
    manualReview: [{ code: 'retained-dependency', file: resolve(pkgScriptRoot, 'package.json') }],
  })
  expect(pkgScriptPlan.plannedEdits.map(edit => edit.file)).not.toContain(resolve(pkgScriptRoot, 'package.json'))

  const mixedRefRoot = project({
    'vite.config.ts': auto + '\n' + components + '\nexport default { plugins: [AutoImport(), Components()] }',
    'auto-imports.d.ts': declarations,
    'components.d.ts': componentsDts,
    'package.json': '{"devDependencies":{"unplugin-auto-import":"1","unplugin-vue-components":"1"}}',
    'scripts/broken.mjs': "const broken = 'unplugin-auto-import' + (",
    'src/Tool.vue': "<script setup lang=\"ts\">\nimport Components from 'unplugin-vue-components/vite'\nvoid Components\n</script>\n<template><div /></template>\n",
  })
  const mixedRefPlan = planMigration({ root: mixedRefRoot })
  expect(mixedRefPlan.manualReview.filter(item => item.code === 'retained-dependency')).toHaveLength(2)
  expect(mixedRefPlan.plannedEdits.map(edit => edit.file)).not.toContain(resolve(mixedRefRoot, 'package.json'))

  const commentOnlyRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'package.json': '{"devDependencies":{"unplugin-auto-import":"1"}}',
    'scripts/notes.ts': '// migrated away from unplugin-auto-import\nexport const ok = true\n',
    'src/main.ts': 'export const value = 1',
  })
  const commentOnlyPlan = planMigration({ root: commentOnlyRoot })
  expect(commentOnlyPlan.manualReview.filter(item => item.code === 'retained-dependency')).toEqual([])
  expect(commentOnlyPlan.plannedEdits.map(edit => edit.file)).toContain(resolve(commentOnlyRoot, 'package.json'))
})

test('protects nested Git repository configs, generated files, and consumers during plan and finalize until explicitly allowed', () => {
  const sharedConfigRoot = project({
    'vite.config.ts': "import shared from './src/shared/config'\nexport default shared",
    'src/shared/.git/HEAD': 'ref: refs/heads/main',
    'src/shared/config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
  })
  const sharedPlan = planMigration({ root: sharedConfigRoot })
  expect(sharedPlan).toMatchObject({
    status: 'manual-review',
    plannedEdits: [],
    plannedDeletions: [],
    retainedPlugins: [{ usage: { configFile: resolve(sharedConfigRoot, 'src/shared/config.ts') } }],
    manualReview: expect.arrayContaining([expect.objectContaining({
      code: 'git-boundary', file: resolve(sharedConfigRoot, 'src/shared/config.ts'),
    })]),
  })
  const withheld = finalizeMigration({ root: sharedConfigRoot, apply: true, verifyCommands: [syntheticGates] })
  expect(withheld).toMatchObject({ status: 'manual-review', applied: false })
  expect(read(sharedConfigRoot, 'src/shared/config.ts')).toContain('AutoImport()')
  expect(exists(sharedConfigRoot, 'auto-imports.d.ts')).toBe(true)

  const allowed = finalizeMigration({
    root: sharedConfigRoot, apply: true, allowNestedRepos: ['src/shared'], verifyCommands: [syntheticGates],
  })
  expect(allowed).toMatchObject({ status: 'completed', applied: true, isolatedVerification: { status: 'passed' } })
  expect(read(sharedConfigRoot, 'src/shared/config.ts')).not.toContain('AutoImport()')
  expect(exists(sharedConfigRoot, 'auto-imports.d.ts')).toBe(false)

  const generatedInNestedRoot = project({
    'vite.config.ts': auto + "\nexport default { plugins: [AutoImport({ dts: './src/shared/auto-imports.d.ts' })] }",
    'src/shared/.git/HEAD': 'ref: refs/heads/main',
    'src/shared/auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
  })
  const generatedResult = finalizeMigration({ root: generatedInNestedRoot, apply: true, verifyCommands: [syntheticGates] })
  expect(generatedResult).toMatchObject({
    status: 'manual-review',
    plannedDeletions: [],
    manualReview: expect.arrayContaining([expect.objectContaining({
      code: 'git-boundary', file: resolve(generatedInNestedRoot, 'src/shared/auto-imports.d.ts'),
    })]),
  })
  expect(exists(generatedInNestedRoot, 'src/shared/auto-imports.d.ts')).toBe(true)

  const consumerInNestedRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'tsconfig.json': '{"references":[{"path":"./src/shared/tsconfig.json"}]}',
    'src/shared/.git/HEAD': 'ref: refs/heads/main',
    'src/shared/tsconfig.json': '{"files":["../../auto-imports.d.ts"],"include":["."]}',
    'src/main.ts': 'export const value = 1',
  })
  const consumerPlan = planMigration({ root: consumerInNestedRoot })
  expect(consumerPlan).toMatchObject({
    status: 'manual-review',
    plannedDeletions: [],
    manualReview: expect.arrayContaining([expect.objectContaining({
      code: 'git-boundary', file: resolve(consumerInNestedRoot, 'src/shared/tsconfig.json'),
    })]),
  })
  expect(consumerPlan.plannedEdits.map(edit => edit.file)).not.toContain(resolve(consumerInNestedRoot, 'src/shared/tsconfig.json'))
})

test('keeps application and test registries separate during lifecycle scans and audits', () => {
  const appDts = [
    'export {}',
    "declare global { const appOnly: typeof import('vue').ref; type Shared = import('vue').Ref }",
  ].join('\n')
  const testDts = [
    'export {}',
    "declare global { const testOnly: typeof import('@test/utils').testOnly; const Shared: typeof import('@test/utils').Shared }",
  ].join('\n')

  const explicitRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': appDts,
    'test.auto-imports.d.ts': testDts,
    'src/main.ts': 'export const a = testOnly()',
    'test/unit.test.ts': 'export const b = appOnly(0)\nglobalThis.appOnly = () => 1\n',
  })
  const explicitClean = planMigration({ root: explicitRoot, testRegistry: { importsDts: 'test.auto-imports.d.ts' } })
  expect(explicitClean).toMatchObject({ status: 'ready', findingsSummary: { total: 0 }, blockers: [] })

  writeFileSync(resolve(explicitRoot, 'test/unit.test.ts'), 'export const b = Shared()\n')
  const explicitCollision = planMigration({ root: explicitRoot, testRegistry: { importsDts: 'test.auto-imports.d.ts' } })
  expect(explicitCollision).toMatchObject({
    status: 'blocked',
    findingsSummary: { total: 1, imports: 1 },
    blockers: [{ code: 'remaining-findings' }],
  })

  writeFileSync(resolve(explicitRoot, 'test/unit.test.ts'), 'globalThis.testOnly = () => 1\n')
  const explicitAudit = planMigration({ root: explicitRoot, testRegistry: { importsDts: 'test.auto-imports.d.ts' } })
  expect(explicitAudit).toMatchObject({
    status: 'blocked',
    blockers: expect.arrayContaining([expect.objectContaining({ code: 'global-mock' })]),
  })

  const vitestRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'vitest.unit.config.ts': auto + "\nexport default { plugins: [AutoImport({ dts: './unit.auto-imports.d.ts' })] }",
    'auto-imports.d.ts': appDts,
    'unit.auto-imports.d.ts': testDts,
    'src/main.ts': 'export const a = testOnly()',
    'test/unit.test.ts': 'export const b = appOnly(0)\n',
  })
  expect(planMigration({ root: vitestRoot })).toMatchObject({ status: 'ready', findingsSummary: { total: 0 }, blockers: [] })

  writeFileSync(resolve(vitestRoot, 'test/unit.test.ts'), 'export const b = Shared()\n')
  expect(planMigration({ root: vitestRoot })).toMatchObject({
    status: 'blocked',
    findingsSummary: { total: 1, imports: 1 },
    blockers: [{ code: 'remaining-findings' }],
  })
})

test('cleans up functional vite.web.config.mts while preserving Vue, Router, I18n, and UnoCSS and enforces plugin accounting', () => {
  const root = project({
    'vite.web.config.mts': [
      "import { defineConfig, loadEnv } from 'vite'",
      "import Vue from '@vitejs/plugin-vue'",
      "import VueRouter from 'unplugin-vue-router/vite'",
      "import VueI18nPlugin from '@intlify/unplugin-vue-i18n/vite'",
      "import UnoCSS from 'unocss/vite'",
      "import AutoImport from 'unplugin-auto-import/vite'",
      "import Components from 'unplugin-vue-components/vite'",
      "import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'",
      'export default defineConfig(({ mode }) => {',
      "  const env = loadEnv(mode, process.cwd(), '')",
      '  return {',
      '    plugins: [',
      '      Vue(),',
      '      VueRouter(),',
      "      AutoImport({ dts: 'src/web.auto-imports.d.ts', resolvers: [ElementPlusResolver()] }),",
      "      Components({ dts: 'src/web.components.d.ts', resolvers: [ElementPlusResolver()] }),",
      '      VueI18nPlugin(),',
      '      UnoCSS(),',
      '    ],',
      '    server: { port: Number(env.PORT || 3000) },',
      '  }',
      '})',
    ].join('\n'),
    'src/main.ts': "import 'element-plus/dist/index.css'\nexport const ready = true\n",
    'src/web.auto-imports.d.ts': declarations,
    'src/web.components.d.ts': "declare module 'vue' { export interface GlobalComponents { ElButton: typeof import('element-plus/es').ElButton } }",
    'tsconfig.web.json': JSON.stringify({ include: ['src/**/*.ts', 'src/web.auto-imports.d.ts', 'src/web.components.d.ts'] }),
    'package.json': JSON.stringify({
      devDependencies: {
        'unplugin-auto-import': '^19.0.0',
        'unplugin-vue-components': '^28.0.0',
        'unplugin-vue-router': '^0.12.0',
        unocss: '^66.0.0',
      },
    }),
  })
  const plan = planMigration({ root })
  expect(plan.status).toBe('ready')
  expect(plan.detectedPlugins).toHaveLength(2)
  expect(plan.plannedRemovals).toHaveLength(2)
  expect(plan.retainedPlugins).toHaveLength(0)
  expect(plan.unresolvedPlugins).toHaveLength(0)
  expect(plan.detectedPlugins.length).toBe(plan.plannedRemovals.length + plan.retainedPlugins.length + plan.unresolvedPlugins.length)

  const viteEdit = plan.plannedEdits.find(edit => edit.file === resolve(root, 'vite.web.config.mts'))!
  expect(viteEdit.after).not.toContain('AutoImport')
  expect(viteEdit.after).not.toContain('Components')
  expect(viteEdit.after).not.toContain('ElementPlusResolver')
  expect(viteEdit.after).toContain('Vue()')
  expect(viteEdit.after).toContain('VueRouter()')
  expect(viteEdit.after).toContain('VueI18nPlugin()')
  expect(viteEdit.after).toContain('UnoCSS()')

  const pkgEdit = plan.plannedEdits.find(edit => edit.file === resolve(root, 'package.json'))!
  expect(pkgEdit.after).not.toContain('unplugin-auto-import')
  expect(pkgEdit.after).not.toContain('unplugin-vue-components')
  expect(pkgEdit.after).toContain('unplugin-vue-router')
  expect(pkgEdit.after).toContain('unocss')

  // Dynamic plugin config must land in unresolvedPlugins and never report status: 'ready'
  const dynamicRoot = project({
    'vite.web.config.mts': [
      "import { defineConfig } from 'vite'",
      "import AutoImport from 'unplugin-auto-import/vite'",
      "export default defineConfig(({ mode }) => ({ plugins: [mode === 'dev' && AutoImport()] }))",
    ].join('\n'),
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const ok = true\n',
  })
  const dynamicPlan = planMigration({ root: dynamicRoot })
  expect(dynamicPlan.status).toBe('manual-review')
  expect(dynamicPlan.detectedPlugins).toHaveLength(1)
  expect(dynamicPlan.plannedRemovals).toHaveLength(0)
  expect(dynamicPlan.unresolvedPlugins).toHaveLength(1)
  expect(dynamicPlan.detectedPlugins.length).toBe(
    dynamicPlan.plannedRemovals.length + dynamicPlan.retainedPlugins.length + dynamicPlan.unresolvedPlugins.length,
  )
})

test('discovers non-mutating verification commands from package.json and respects package manager runner', () => {
  const pnpmRoot = project({
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'package.json': JSON.stringify({
      scripts: {
        typecheck: 'vue-tsc --noEmit',
        lint: 'eslint . --fix',
        lintcheck: 'eslint .',
        test: 'vitest',
        'test:unit': 'vitest run',
        'test:e2e': 'playwright test',
        dev: 'vite dev',
        'build:web': 'vite build -c vite.web.config.mts',
      },
    }),
  })
  expect(discoverVerificationCommands(pnpmRoot)).toEqual([
    'pnpm run typecheck',
    'pnpm run lintcheck',
    'pnpm run test:unit',
    'pnpm run build:web',
  ])

  const yarnRoot = project({
    'package.json': JSON.stringify({
      packageManager: 'yarn@4.0.0',
      scripts: {
        'type-check': 'tsc --noEmit',
        lint: 'eslint . --fix',
        test: 'vitest --watch',
        build: 'vite build',
      },
    }),
  })
  expect(discoverVerificationCommands(yarnRoot)).toEqual([
    'yarn type-check',
    'yarn build',
  ])
})

test('auto-discovers package.json scripts during verify and finalize, allows explicit override, and fails on regenerated files', () => {
  const files = {
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const ok = 1\n',
    'package.json': JSON.stringify({
      type: 'module',
      scripts: {
        typecheck: 'node -e "process.exit(0)"',
        build: 'node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'auto-imports.d.ts\')) process.exit(1)"',
      },
      devDependencies: { 'unplugin-auto-import': '^19.0.0' },
    }),
  }
  const root = project(files)

  // Auto-discovered commands run when verifyCommands is omitted
  const verified = verifyMigration({ root })
  expect(verified).toMatchObject({
    status: 'ready',
    isolatedVerification: {
      status: 'passed',
      commandSource: 'discovered',
      commands: [
        { command: 'npm run typecheck', passed: true },
        { command: 'npm run build', passed: true },
      ],
    },
  })

  // Explicit verifyCommands overrides auto-discovery
  const explicit = verifyMigration({ root, verifyCommands: [syntheticGates] })
  expect(explicit).toMatchObject({
    status: 'ready',
    isolatedVerification: {
      status: 'passed',
      commandSource: 'explicit',
      commands: [{ command: pass, passed: true }],
    },
  })

  expect(verifyMigration({ root, verifyCommands: ['npm run typecheck && npm run build'] })).toMatchObject({
    status: 'manual-review', isolatedVerification: { commandSource: 'explicit', missingGates: ['typecheck', 'build'] },
  })
  expect(verifyMigration({ root, verifyCommands: ["echo 'vite build; tsc --noEmit'"] })).toMatchObject({
    isolatedVerification: { commandSource: 'explicit', missingGates: ['typecheck', 'build'] },
  })

  // Fails if a verification command regenerates a deleted generated file, leaving workspace untouched
  const regenRoot = project({
    ...files,
    // The script regenerates the deleted file indirectly, so the safety net (not the static
    // consumer check) must catch it during isolated verification.
    'scripts/regenerate.mjs': "import { writeFileSync } from 'node:fs'\nwriteFileSync('auto-imports.d.ts', 'export {}')\n",
    'package.json': JSON.stringify({
      type: 'module',
      scripts: {
        typecheck: 'node -e "process.exit(0)"',
        build: 'node scripts/regenerate.mjs',
      },
      devDependencies: { 'unplugin-auto-import': '^19.0.0' },
    }),
  })
  const blocked = finalizeMigration({ root: regenRoot, apply: true })
  expect(blocked).toMatchObject({
    status: 'blocked',
    applied: false,
    isolatedVerification: {
      status: 'failed',
      commandSource: 'discovered',
      reason: expect.stringContaining('regenerated deleted file: auto-imports.d.ts'),
    },
  })
  expect(exists(regenRoot, 'auto-imports.d.ts')).toBe(true)
  expect(read(regenRoot, 'vite.config.ts')).toContain('AutoImport()')
})


test('plans and finalizes AutoImport with VueRouterAutoImports and fixed outputs', () => {
  const root = project({
    'vite.config.ts': auto + `\nimport { VueRouterAutoImports } from 'unplugin-vue-router'
      export default { plugins: [AutoImport({ imports: ['vue', 'pinia', 'vue-i18n', '@vueuse/core', VueRouterAutoImports] })] }`,
    'auto-imports.d.ts': declarations,
  })
  expect(planMigration({ root })).toMatchObject({ status: 'ready', plannedRemovals: [{ plugin: 'unplugin-auto-import' }] })
  expect(finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })).toMatchObject({ status: 'completed', applied: true })
  expect(read(root, 'vite.config.ts')).not.toContain('AutoImport(')
})

test('requires verification for manifest-only legacy dependency removal', () => {
  const root = project({ 'package.json': '{"devDependencies":{"unplugin-auto-import":"1"}}' })
  expect(finalizeMigration({ root, apply: true })).toMatchObject({
    status: 'blocked', applied: false, blockers: [{ code: 'verification-incomplete' }],
  })
  expect(read(root, 'package.json')).toContain('unplugin-auto-import')
  expect(finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })).toMatchObject({ status: 'completed', applied: true })
})

test.each([true, false])('gates resolver removal on entry-linked Element Plus styles (%s)', reachable => {
  const root = project({
    'vite.config.ts': components + "\nimport { ElementPlusResolver } from 'unplugin-vue-components/resolvers'; export default { plugins: [Components({ resolvers: [ElementPlusResolver()] })] }",
    'components.d.ts': 'export {}',
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'src/main.ts': reachable ? "import './styles/element.scss'" : 'export {}',
    'src/styles/element.scss': "@use 'element-plus/theme-chalk/src/index.scss';",
  })
  const result = planMigration({ root })
  expect(result.plannedRemovals).toHaveLength(reachable ? 1 : 0)
  if (!reachable) expect(result.manualReview).toContainEqual(expect.objectContaining({ code: 'resolver-side-effects' }))
  expect(planMigration({ root, externalStyles: ['element-plus'] }).plannedRemovals).toHaveLength(1)
})

test('uses an inline Vue custom element rule before and after isolated cleanup', () => {
  const root = project({
    'vite.config.ts': components + "\nimport vue from '@vitejs/plugin-vue'; export default { plugins: [vue({ template: { compilerOptions: { isCustomElement: tag => tag.startsWith('Tres') || tag === 'primitive' } } }), Components()] }",
    'components.d.ts': 'export {}',
    'src/App.vue': '<template><TresCanvas><TresMesh/><primitive/></TresCanvas></template>',
  })
  const verified = verifyMigration({ root, verifyCommands: [syntheticGates] })
  expect(verified).toMatchObject({ status: 'ready', scanStatus: 'complete', findingsSummary: { total: 0 } })
  expect(finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })).toMatchObject({ status: 'completed', applied: true })
})

test('flags unresolvable Vue compiler options as an incomplete scan without inventing unknown component findings', () => {
  const root = project({
    'vite.config.ts': components + "\nimport vue from '@vitejs/plugin-vue'; export default { plugins: [vue({ ...missingOptions }), Components()] }",
    'components.d.ts': 'export {}',
    'src/App.vue': '<template><TresCanvas><TresMesh/><primitive/></TresCanvas></template>',
  })
  expect(planMigration({ root })).toMatchObject({
    status: 'blocked', scanStatus: 'partial', findingsSummary: { total: 0 },
    diagnostics: [{ code: 'unresolved-vue-compiler-options' }],
  })
})

test('keeps dynamically configured directives until both template capabilities are selected', () => {
  const root = project({
    'vite.config.ts': components + '\nexport default { plugins: [Components({ directives: enableDirectives })] }',
    'components.d.ts': 'export {}',
  })
  expect(planMigration({ root, categories: ['components'] })).toMatchObject({ status: 'manual-review', plannedRemovals: [] })
  expect(planMigration({ root, categories: ['components', 'directives'] }).plannedRemovals).toHaveLength(1)
})

test.each([true, false])('requires every HTML app to cover the resolver theme before cleanup (%s)', bothCovered => {
  const config = components + "\nimport { ElementPlusResolver } from 'unplugin-vue-components/resolvers'; export default { plugins: [Components({ resolvers: [ElementPlusResolver()] })] }"
  const root = project({
    'vite.config.ts': config,
    'components.d.ts': 'export {}',
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'admin.html': '<script type="module" src="/src/admin.ts"></script>',
    'src/main.ts': "import 'element-plus/theme-chalk/index.css'",
    'src/admin.ts': bothCovered ? "import './main'" : 'export {}',
  })
  const plan = planMigration({ root })
  const finalized = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  if (bothCovered) {
    expect(plan.plannedRemovals).toHaveLength(1)
    expect(finalized).toMatchObject({ status: 'completed', applied: true })
  } else {
    for (const result of [plan, finalized]) {
      expect(result).toMatchObject({ status: 'manual-review', plannedRemovals: [],
        manualReview: expect.arrayContaining([expect.objectContaining({ code: 'resolver-side-effects' })]) })
    }
    expect(finalized.applied).toBe(false)
    expect(read(root, 'vite.config.ts')).toBe(config)
  }
})

test.each([true, false])('counts plugin registrations in finalize only when a Vue app installs it (%s)', installed => {
  const config = components + '\nexport default { plugins: [Components()] }'
  const root = project({
    'vite.config.ts': config,
    'components.d.ts': 'export {}',
    'src/App.vue': '<template><LegacyWidget v-legacy /><UnusedGlobal/></template>',
    'src/main.ts': `
      import { createApp } from 'vue';
      import plugin from './plugin';
      const registry = { component(n, v) {}, directive(n, v) {} };
      registry.component('LegacyWidget', {});
      registry.directive('legacy', {});
      function register(app) { app.component('UnusedGlobal', {}) }
      const app = createApp({});
      ${installed ? 'app.use(plugin); register(app); app.mount("#app");' : 'registry.use?.(plugin);'}
    `,
    'src/plugin.ts': "export default { install(app) { app.component('LegacyWidget', {}); app.directive('legacy', {}) } }",
  })
  const result = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  if (installed) {
    expect(result).toMatchObject({ status: 'completed', applied: true, isolatedVerification: { status: 'passed' } })
  } else {
    expect(result).toMatchObject({ status: 'blocked', applied: false, findingsSummary: { components: 2, directives: 1 } })
    expect(read(root, 'vite.config.ts')).toBe(config)
  }
})

test.each([
  ['lint only', { lintcheck: 'eslint .' }, ['typecheck', 'build']],
  ['build only', { build: pass }, ['typecheck']],
])('blocks auto-discovered verification for TypeScript teardown with %s', (_name, scripts, missingGates) => {
  const config = auto + '\nexport default { plugins: [AutoImport()] }'
  const manifest = JSON.stringify({ scripts, devDependencies: { 'unplugin-auto-import': '1' } })
  const root = project({
    'vite.config.js': config,
    'src/main.js': 'export const ok = 1',
    'tsconfig.web-only.json': '{}',
    'auto-imports.d.ts': declarations,
    'package.json': manifest,
  })
  const verified = verifyMigration({ root })
  expect(verified).toMatchObject({ status: 'manual-review', isolatedVerification: { status: 'skipped', commandSource: 'discovered', missingGates },
    manualReview: expect.arrayContaining([expect.objectContaining({
      code: 'verification-incomplete', message: expect.stringContaining(missingGates.join(', ')) })]),
  })
  expect(finalizeMigration({ root, apply: true })).toMatchObject({ status: 'blocked', applied: false,
    blockers: [{ code: 'verification-incomplete', message: expect.stringContaining(missingGates.join(', ')) }],
  })
  expect(read(root, 'vite.config.js')).toBe(config)
  expect(read(root, 'package.json')).toBe(manifest)
  expect(read(root, 'auto-imports.d.ts')).toBe(declarations)
  expect(verifyMigration({ root, verifyCommands: [pass], allowIncompleteVerification: true })).toMatchObject({
    status: 'ready', isolatedVerification: { status: 'passed', commandSource: 'explicit', missingGates: ['typecheck', 'build'],
      verificationWaiver: { missingGates: ['typecheck', 'build'] } },
  })
})

test.each([true, false])('passes auto-discovered required verification gates with TypeScript = %s', useTypeScript => {
  const extension = useTypeScript ? 'ts' : 'js'
  const root = project({
    [`vite.config.${extension}`]: auto + '\nexport default { plugins: [AutoImport()] }',
    [`src/main.${extension}`]: 'export const ok = 1',
    'auto-imports.d.ts': declarations,
    'package.json': JSON.stringify({ scripts: { ...(useTypeScript && { typecheck: pass }), build: pass } }),
  })
  const coverage = { typecheck: useTypeScript, build: true, lint: false, test: false }
  expect(discoverVerificationPlan(root).coverage).toEqual(coverage)
  expect(verifyMigration({ root })).toMatchObject({ status: 'ready',
    isolatedVerification: { status: 'passed', commandSource: 'discovered', coverage, missingGates: [] },
  })
  expect(finalizeMigration({ root, apply: true })).toMatchObject({ status: 'completed', applied: true })
})

test.each([true, false])('counts registrations in an imported bootstrap only when invoked (%s)', called => {
  const root = project({
    'vite.config.ts': components + '\nexport default { plugins: [Components()] }',
    'components.d.ts': 'export {}',
    'src/App.vue': '<template><GlobalBadge v-focus/><RouterView/></template>',
    'src/main.ts': "import { bootstrap } from './bootstrap.ts';" + (called ? ' void bootstrap().catch(console.error)' : ''),
    'src/bootstrap.ts': `import { createApp } from 'vue';
      import { createRouter } from 'vue-router';
      export async function bootstrap() {
        const app = createApp({});
        app.use(createRouter({}));
        app.component('GlobalBadge', {});
        app.directive('focus', {});
        app.mount('#app');
      }`,
  })
  const result = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  if (called) {
    expect(result).toMatchObject({ status: 'completed', applied: true, findingsSummary: { total: 0 }, isolatedVerification: { status: 'passed' } })
  } else {
    expect(result).toMatchObject({ status: 'blocked', applied: false, findingsSummary: { components: 2, directives: 1 } })
    expect(exists(root, 'components.d.ts')).toBe(true)
  }
})

test.each(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb'])('reports a parent workspace %s without leaving a stale manifest', name => {
  const manifest = '{"devDependencies":{"unplugin-auto-import":"1"}}'
  const lock = 'workspace lock contents'
  const workspace = project({
    'pnpm-workspace.yaml': 'packages: [apps/*]',
    [name]: lock,
    'apps/web/package.json': manifest,
  })
  const root = resolve(workspace, 'apps/web')
  const issue = { code: 'lockfile-update-required', file: resolve(workspace, name) }
  expect(planMigration({ root })).toMatchObject({ status: 'manual-review', manualReview: [issue] })
  expect(finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })).toMatchObject({
    status: 'manual-review', applied: false, manualReview: [issue],
  })
  expect(read(workspace, name)).toBe(lock)
  expect(read(root, 'package.json')).toBe(manifest)
})

function pnpmProject() {
  const manifest = JSON.stringify({ devDependencies: { 'unplugin-auto-import': 'link:./fixture-auto-import' } })
  const root = project({
    'package.json': manifest,
    'fixture-auto-import/package.json': '{"name":"unplugin-auto-import","version":"1.0.0"}',
  })
  execFileSync('pnpm', ['install', '--lockfile-only', '--ignore-scripts', '--offline', '--lockfile-dir', root], { cwd: root, stdio: 'pipe' })
  return { root, manifest, lock: read(root, 'pnpm-lock.yaml') }
}

test('refreshes and atomically applies a local pnpm lockfile with the manifest', { timeout: 120_000 }, () => {
  const { root, manifest, lock } = pnpmProject()
  expect(lock).toContain('unplugin-auto-import')
  const lockfile = resolve(root, 'pnpm-lock.yaml')
  for (const preview of [planMigration({ root }), finalizeMigration({ root, dryRun: true })]) {
    const pending = preview.plannedEdits.find(edit => edit.file === lockfile)
    expect(pending).toMatchObject({ pending: true })
    expect(pending).not.toHaveProperty('after')
    expect(read(root, 'pnpm-lock.yaml')).toBe(lock)
  }
  const verified = verifyMigration({ root, verifyCommands: [syntheticGates] })
  expect(verified).toMatchObject({ status: 'ready', plannedEdits: expect.arrayContaining([expect.objectContaining({ file: resolve(root, 'pnpm-lock.yaml'), pending: false, diff: expect.stringContaining('unplugin-auto-import') })]) })
  expect(read(root, 'pnpm-lock.yaml')).toBe(lock)
  expect(read(root, 'package.json')).toBe(manifest)
  const result = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  expect(result).toMatchObject({ status: 'completed', applied: true, appliedEdits: [resolve(root, 'package.json'), resolve(root, 'pnpm-lock.yaml')] })
  expect(read(root, 'pnpm-lock.yaml')).not.toContain('unplugin-auto-import')
  expect(read(root, 'package.json')).not.toContain('unplugin-auto-import')
  execFileSync('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--offline'], { cwd: root, stdio: 'pipe' })
})

test('preserves the manifest and pnpm lockfile when offline resolution fails', { timeout: 120_000 }, () => {
  const { root, lock } = pnpmProject()
  const manifest = '{"devDependencies":{"unplugin-auto-import":"link:./fixture-auto-import","explicit-imports-offline-missing-fixture":"1.2.3"}}'
  writeFileSync(resolve(root, 'package.json'), manifest)
  const result = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  expect(result).toMatchObject({ status: 'manual-review', applied: false,
    manualReview: [{ code: 'lockfile-update-required', file: resolve(root, 'pnpm-lock.yaml') }] })
  expect(read(root, 'pnpm-lock.yaml')).toBe(lock)
  expect(read(root, 'package.json')).toBe(manifest)
})

test('rolls back the manifest if the refreshed pnpm lockfile cannot be applied', { timeout: 120_000 }, () => {
  const { root, manifest, lock } = pnpmProject()
  fault.target = resolve(root, 'pnpm-lock.yaml')
  expect(finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })).toMatchObject({
    status: 'blocked', applied: false, blockers: [{ code: 'apply-failed' }],
  })
  expect(read(root, 'package.json')).toBe(manifest)
  expect(read(root, 'pnpm-lock.yaml')).toBe(lock)
})

test('holds the plugin for dynamic scan sources while allowing a static preset constant', () => {
  const config = auto + "\nimport { VueRouterAutoImports } from 'unplugin-vue-router';\n"
  const root = project({
    'vite.config.ts': config + "const imports = process.env.ROUTER ? [VueRouterAutoImports] : ['vue']; export default { plugins:[AutoImport({ imports })] }",
    'auto-imports.d.ts': declarations,
  })
  const dynamic = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  expect(dynamic).toMatchObject({ status: 'manual-review', applied: false, plannedRemovals: [] })
  expect(dynamic.unresolvedPlugins[0].usage.dynamicRisks).toContain('unknown-sources')
  writeFileSync(resolve(root, 'vite.config.ts'), config + "const imports = ['vue', VueRouterAutoImports] as const; export default { plugins:[AutoImport({ imports })] }")
  expect(finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })).toMatchObject({ status: 'completed', applied: true })
})

test('does not count a lint script as build or typecheck and accepts explicitly classified custom commands', () => {
  const manifest = JSON.stringify({ scripts: { lintcheck: 'eslint .', 'custom-types': 'pnpm exec tsc --noEmit', 'custom-build': 'vite build' },
    devDependencies: { 'unplugin-auto-import': '1' } })
  const root = project({ 'package.json': manifest, 'src/main.ts': 'export {}' })
  const options = { root, verifyCommands: ['pnpm run lintcheck'] }
  expect(verifyMigration(options)).toMatchObject({
    status: 'manual-review', manualReview: [{ code: 'verification-incomplete' }],
    isolatedVerification: { missingGates: ['typecheck', 'build'], coverage: { lint: true, typecheck: false, build: false } },
  })
  expect(finalizeMigration({ ...options, apply: true })).toMatchObject({
    status: 'blocked', applied: false, blockers: [{ code: 'verification-incomplete' }],
  })
  expect(read(root, 'package.json')).toBe(manifest)
  const verified = verifyMigration({ root, verifyCommands: ['pnpm custom-types'] })
  expect(verified.isolatedVerification).toMatchObject({ missingGates: ['build'], coverage: { typecheck: true } })
  expect(finalizeMigration({ root, apply: true, verifyCommands: [
    { command: pass, gates: ['build'] }, { command: pass, gates: ['typecheck'] },
  ] })).toMatchObject({ status: 'completed', applied: true })
})

test('checks unresolved template usages even when all legacy infrastructure is already gone', () => {
  const root = project({ 'src/App.vue': '<template><UnknownComp v-unknown/></template>' })
  for (const result of [planMigration({ root }), finalizeMigration({ root, apply: true })]) {
    expect(result).toMatchObject({ status: 'blocked', detectedCapabilities: [], findingsSummary: { components: 1, directives: 1 } })
  }
  writeFileSync(resolve(root, 'src/App.vue'), '<template><div/></template>')
  expect(finalizeMigration({ root, apply: true })).toMatchObject({ status: 'already-clean', applied: false })
})

test('exposes test scope, preflight risks, and completion state without changing migration gates', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'vitest.unit.config.ts': auto + "\nexport default { plugins: [AutoImport({ dts: './src/unit.auto-imports.d.ts' })] }",
    'src/unit.auto-imports.d.ts': "export {}; declare global { const vi: typeof import('vitest').vi }",
    'test/example.test.ts': "import { vi } from 'vitest'; vi.fn()",
    'src/nested/.git/HEAD': 'ref: refs/heads/main',
    'src/nested/local.ts': 'export const local = 1',
  })
  const plan = planMigration({ root })
  expect(plan.testScope).toEqual({ discovered: 1, included: 1, skipped: 0, registry: 'auto-discovered', includeTests: true })
  expect(plan.preflight.tests).toMatchObject({ discovered: 1, included: 1, skipped: 0 })
  expect(plan.preflight.nestedRepos).toMatchObject([{ path: 'src/nested' }])
  expect(plan.completeness).toMatchObject({ status: 'incomplete', scanStatus: plan.scanStatus, skippedTests: 0 })
  expect(plan.completeness.reasons.length).toBeGreaterThan(0)

  const clean = project({ 'src/main.ts': 'export const value = 1' })
  const nothing = planMigration({ root: clean })
  expect(nothing).toMatchObject({ status: 'already-clean', testScope: { discovered: 0, included: 0, skipped: 0, registry: 'none' },
    completeness: { status: 'completed', reasons: [] } })
})

test('marks previews as pending and only an applied migration as completed', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
    'package.json': '{"devDependencies":{"unplugin-auto-import":"1"}}',
  })
  expect(planMigration({ root })).toMatchObject({
    status: 'ready', completeness: { status: 'incomplete', reasons: ['pending-changes'] },
  })
  expect(finalizeMigration({ root, dryRun: true, verifyCommands: [syntheticGates] })).toMatchObject({
    status: 'ready', completeness: { status: 'incomplete', reasons: ['pending-changes'] },
  })
  expect(read(root, 'vite.config.ts')).toContain('AutoImport()')
  expect(finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })).toMatchObject({
    status: 'completed', applied: true, completeness: { status: 'completed', reasons: [] },
  })
})

test('does not report unrelated generated-file consumers for a scoped capability', () => {
  const root = project({
    'vite.config.ts': auto + '\n' + components
      + '\nexport default { plugins: [AutoImport(), Components({ dts: "components.d.ts" })] }',
    'auto-imports.d.ts': declarations,
    'components.d.ts': componentsDts,
    '.oxlintrc.json': '{"overrides":[{"files":["components.d.ts"],"rules":{}}]}',
    'package.json': JSON.stringify({
      type: 'module',
      scripts: { release: 'node scripts/release.mjs components.d.ts' },
      devDependencies: { 'unplugin-auto-import': '1' },
    }),
    'src/main.ts': 'export const value = 1',
  })
  const plan = planMigration({ root, capabilities: ['script-imports'] })
  expect(plan.manualReview.filter(item => item.code === 'oxlint-consumer' || item.code === 'script-consumer')).toEqual([])
  expect(plan.manualReview).not.toContainEqual(expect.objectContaining({
    code: 'unhandled-consumer', file: resolve(root, 'components.d.ts'),
  }))
  expect(plan.plannedDeletions.map(item => item.file)).not.toContain(resolve(root, 'components.d.ts'))
})

test('publishes owner, reason and nextStep on blockers and manual review items', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = ref(0)',
  })
  const plan = planMigration({ root })
  expect(plan.status).toBe('blocked')
  expect(plan.blockers).toContainEqual(expect.objectContaining({
    code: 'remaining-findings', owner: 'agent', reason: expect.any(String), nextStep: expect.stringContaining('migrate'),
  }))

  const resolverRoot = project({
    'vite.config.ts': auto + "\nimport { ElementPlusResolver } from 'unplugin-vue-components/resolvers'\nexport default { plugins: [AutoImport({ resolvers: [ElementPlusResolver()] })] }",
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
  })
  const review = planMigration({ root: resolverRoot })
  expect(review.manualReview).toContainEqual(expect.objectContaining({
    code: 'resolver-side-effects', owner: 'developer', file: resolve(resolverRoot, 'vite.config.ts'),
    reason: expect.any(String), nextStep: expect.stringContaining('--external-styles'),
  }))
})

test('reports actionable verification blockers', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
    'package.json': '{"type":"module","scripts":{"lintcheck":"eslint ."},"devDependencies":{"unplugin-auto-import":"1"}}',
  })
  const verified = verifyMigration({ root })
  expect(verified.manualReview).toContainEqual(expect.objectContaining({
    code: 'verification-incomplete', owner: 'developer', reason: expect.any(String),
    nextStep: expect.stringContaining('verification commands'),
  }))
  const blocked = finalizeMigration({ root, apply: true })
  expect(blocked.blockers).toContainEqual(expect.objectContaining({
    code: 'verification-incomplete', owner: 'developer', nextStep: expect.stringContaining('typecheck'),
  }))
})

test('applies safe cleanup and reports a partial apply when a consuming script keeps a generated file', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
    'package.json': JSON.stringify({
      type: 'module',
      scripts: { release: 'node scripts/release.mjs auto-imports.d.ts' },
      devDependencies: { 'unplugin-auto-import': '1' },
    }),
  })
  const result = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  expect(result).toMatchObject({
    applied: true, applyState: 'partial', status: 'manual-review',
    completeness: { status: 'incomplete', reasons: expect.arrayContaining(['manual']) },
    isolatedVerification: { status: 'passed' },
  })
  expect(exists(root, 'auto-imports.d.ts')).toBe(true)
  expect(result.manualReview).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'script-consumer', file: resolve(root, 'package.json'), owner: 'developer', nextStep: expect.any(String) }),
    expect.objectContaining({ code: 'unhandled-consumer', file: resolve(root, 'auto-imports.d.ts'), owner: 'agent' }),
  ]))
  expect(read(root, 'vite.config.ts')).not.toContain('AutoImport')
  expect(read(root, 'package.json')).not.toContain('unplugin-auto-import')
})

test('keeps a generated file referenced by .oxlintrc.json overrides', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
    '.oxlintrc.json': '{"overrides":[{"files":["auto-imports.d.ts"],"rules":{}}]}',
    'package.json': '{"type":"module","devDependencies":{"unplugin-auto-import":"1"}}',
  })
  const result = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  expect(result).toMatchObject({ applied: true, applyState: 'partial', status: 'manual-review' })
  expect(exists(root, 'auto-imports.d.ts')).toBe(true)
  expect(result.manualReview).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'oxlint-consumer', file: resolve(root, '.oxlintrc.json'), owner: 'agent' }),
    expect.objectContaining({ code: 'unhandled-consumer', file: resolve(root, 'auto-imports.d.ts') }),
  ]))
})

test('leaves applyState as none when nothing was applied', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = ref(0)',
  })
  const result = finalizeMigration({ root, apply: true })
  expect(result).toMatchObject({ applied: false, applyState: 'none', status: 'blocked' })
  expect(read(root, 'vite.config.ts')).toContain('AutoImport()')
})

test('blocks lifecycle planning when --exclude omits discovered sources or tests', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
    'src/skipped.ts': 'export const count = ref(0)',
    'tests/unit.spec.ts': 'export const ok = true',
  })
  const excludedSource = planMigration({ root, exclude: ['src/skipped.ts'] })
  expect(excludedSource).toMatchObject({
    status: 'blocked',
    sourceScope: { kind: 'partial', discovered: 2, included: 1, skipped: 1, empty: false },
    completeness: { status: 'blocked', skippedSources: 1, reasons: expect.arrayContaining(['blocked', 'incomplete-scope']) },
    projectExit: { status: 'blocked' },
  })
  expect(excludedSource.blockers).toContainEqual(expect.objectContaining({
    code: 'excluded-scope',
    file: resolve(root, 'src/skipped.ts'),
    files: [resolve(root, 'src/skipped.ts')],
  }))

  const excludedTest = planMigration({ root, exclude: ['tests/**'] })
  expect(excludedTest.status).toBe('blocked')
  expect(excludedTest.testScope).toMatchObject({ discovered: 1, included: 0, skipped: 1 })
  expect(excludedTest.blockers).toContainEqual(expect.objectContaining({
    code: 'excluded-scope',
    file: resolve(root, 'tests/unit.spec.ts'),
    files: [resolve(root, 'tests/unit.spec.ts')],
  }))
})

test('distinguishes capability-level exit from project-wide Target 2 exit via projectExit', () => {
  const root = project({
    'vite.config.ts': auto + '\n' + components
      + '\nexport default { plugins: [AutoImport(), Components({ dts: "components.d.ts" })] }',
    'auto-imports.d.ts': declarations,
    'components.d.ts': componentsDts,
    'package.json': '{"type":"module","devDependencies":{"unplugin-auto-import":"1","unplugin-vue-components":"1"}}',
    'src/main.ts': 'export const value = 1',
  })
  const partial = finalizeMigration({
    root, capabilities: ['script-imports'], apply: true, verifyCommands: [syntheticGates],
  })
  expect(partial).toMatchObject({
    status: 'completed',
    applied: true,
    applyState: 'complete',
    completeness: { status: 'incomplete', scopeStatus: 'completed', reasons: ['incomplete-scope'] },
    projectExit: {
      status: 'incomplete',
      remainingCapabilities: ['template-components', 'template-directives', 'generated-type-declarations'],
      remainingPlugins: ['unplugin-vue-components'],
    },
  })

  const full = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  expect(full).toMatchObject({
    status: 'completed',
    applied: true,
    applyState: 'complete',
    completeness: { status: 'completed', scopeStatus: 'completed', reasons: [] },
    projectExit: { status: 'completed', remainingCapabilities: [], remainingPlugins: [] },
  })
})

test('attaches file and files to lifecycle blockers across registry, findings, scan, and verification gates', () => {
  const missingRegRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'src/main.ts': 'export const value = 1',
  })
  expect(planMigration({ root: missingRegRoot }).blockers).toContainEqual(expect.objectContaining({
    code: 'missing-registry',
    file: resolve(missingRegRoot, 'vite.config.ts'),
    files: [resolve(missingRegRoot, 'vite.config.ts')],
  }))

  const findingsRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/a.ts': 'export const a = ref(0)',
    'src/b.ts': 'export const b = ref(1)',
  })
  expect(planMigration({ root: findingsRoot }).blockers).toContainEqual(expect.objectContaining({
    code: 'remaining-findings',
    file: resolve(findingsRoot, 'src/a.ts'),
    files: [resolve(findingsRoot, 'src/a.ts'), resolve(findingsRoot, 'src/b.ts')],
  }))

  const brokenRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/broken.ts': 'export const =',
  })
  expect(planMigration({ root: brokenRoot }).blockers).toContainEqual(expect.objectContaining({
    code: 'incomplete-scan',
    file: resolve(brokenRoot, 'src/broken.ts'),
    files: [resolve(brokenRoot, 'src/broken.ts')],
  }))

  const verifyRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
    'package.json': '{"type":"module","scripts":{"lint":"eslint ."},"devDependencies":{"unplugin-auto-import":"1"}}',
  })
  expect(finalizeMigration({ root: verifyRoot, apply: true }).blockers).toContainEqual(expect.objectContaining({
    code: 'verification-incomplete',
    file: resolve(verifyRoot, 'package.json'),
    files: [resolve(verifyRoot, 'package.json')],
  }))
  const failCommand = `${JSON.stringify(process.execPath)} -e "process.exit(1)"`
  expect(finalizeMigration({ root: verifyRoot, apply: true, verifyCommands: [{ command: failCommand, gates: ['build', 'typecheck'] }] }).blockers)
    .toContainEqual(expect.objectContaining({
      code: 'verification-failed',
      file: resolve(verifyRoot, 'package.json'),
      files: [resolve(verifyRoot, 'package.json')],
    }))
})

test('isolates Vitest-only registries from app registry and blocks when either side is missing', () => {
  const missingApp = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'vitest.unit.config.ts': auto + "\nexport default { plugins: [AutoImport({ dts: './src/unit.auto-imports.d.ts' })] }",
    'src/unit.auto-imports.d.ts': "export {}; declare global { const vi: typeof import('vitest').vi }",
    'src/main.ts': 'export const value = 1',
    'test/example.test.ts': "import { vi } from 'vitest'; vi.fn()",
  })
  const appBlocked = planMigration({ root: missingApp })
  expect(appBlocked.status).toBe('blocked')
  expect(appBlocked.blockers).toContainEqual(expect.objectContaining({
    code: 'missing-registry',
    capability: 'script-imports',
    files: expect.arrayContaining([resolve(missingApp, 'vite.config.ts')]),
  }))

  const missingVitestHelper = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'vitest.shared.ts': auto + "\nexport const baseTestConfig = { plugins: [AutoImport({ dts: './tests/vitest-auto-imports.d.ts' })] }",
    'vitest.config.ts': "import { baseTestConfig } from './vitest.shared'\nexport default baseTestConfig",
    'src/main.ts': 'export const value = 1',
    'tests/example.test.ts': 'export const ok = true',
  })
  const testBlocked = planMigration({ root: missingVitestHelper })
  expect(testBlocked.status).toBe('blocked')
  expect(testBlocked.blockers).toContainEqual(expect.objectContaining({
    code: 'missing-registry',
    capability: 'script-imports',
    files: expect.arrayContaining([resolve(missingVitestHelper, 'vitest.shared.ts')]),
  }))
})

test('excludes retained guard plugin from projectExit.remainingPlugins and reports already-clean when no legacy plugins remain', () => {
  const guardOnly = project({
    'vite.config.ts': "import { explicitImports } from 'vite-vue-explicit-imports'\nexport default { plugins: [explicitImports()] }",
    'package.json': '{"type":"module","devDependencies":{"vite-vue-explicit-imports":"1"}}',
    'src/main.ts': 'export const value = 1',
  })
  const partialGuard = planMigration({ root: guardOnly, capabilities: ['script-imports'] })
  expect(partialGuard).toMatchObject({
    status: 'already-clean',
    plannedEdits: [],
    plannedDeletions: [],
    completeness: { status: 'completed', pending: 0, reasons: [] },
    projectExit: { status: 'completed', remainingCapabilities: [], remainingPlugins: [] },
  })

  const withLegacy = project({
    'vite.config.ts': [
      auto,
      "import { explicitImports } from 'vite-vue-explicit-imports'",
      'export default { plugins: [AutoImport(), explicitImports()] }',
    ].join('\n'),
    'auto-imports.d.ts': declarations,
    'package.json': '{"type":"module","devDependencies":{"unplugin-auto-import":"1","vite-vue-explicit-imports":"1"}}',
    'src/main.ts': 'export const value = 1',
  })
  const partialPlan = planMigration({ root: withLegacy, capabilities: ['script-imports'] })
  expect(partialPlan.projectExit.remainingPlugins).toEqual(['unplugin-auto-import'])
  expect(partialPlan.projectExit.remainingPlugins).not.toContain('vite-vue-explicit-imports')
})

test('reports unapplied planned edits and deletions as completeness.pending until apply succeeds', () => {
  const readyRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
    'package.json': '{"type":"module","devDependencies":{"unplugin-auto-import":"1"}}',
  })
  const readyPlan = planMigration({ root: readyRoot })
  expect(readyPlan.status).toBe('ready')
  expect(readyPlan.completeness.pending).toBe(readyPlan.plannedEdits.length + readyPlan.plannedDeletions.length)

  const partialRoot = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'src/main.ts': 'export const value = 1',
    'package.json': JSON.stringify({
      type: 'module',
      scripts: { release: 'node scripts/release.mjs auto-imports.d.ts' },
      devDependencies: { 'unplugin-auto-import': '1' },
    }),
  })
  const reviewPlan = planMigration({ root: partialRoot })
  expect(reviewPlan.status).toBe('manual-review')
  expect(reviewPlan.plannedEdits.length).toBeGreaterThan(0)
  expect(reviewPlan.completeness.pending).toBe(reviewPlan.plannedEdits.length + reviewPlan.plannedDeletions.length)
  expect(reviewPlan.completeness.reasons).toEqual(expect.arrayContaining(['manual', 'pending-changes']))

  const applied = finalizeMigration({ root: partialRoot, apply: true, verifyCommands: [syntheticGates] })
  expect(applied).toMatchObject({
    applied: true,
    applyState: 'partial',
    status: 'manual-review',
    completeness: { status: 'incomplete', pending: 0 },
  })
  expect(applied.completeness.reasons).toContain('manual')
  expect(applied.completeness.reasons).not.toContain('pending-changes')
})

test('blocks lifecycle plan, verify, and finalize on out-of-scope entries until srcDirs covers them', () => {
  const root = project({
    'vite.config.ts': auto + '\nexport default { plugins: [AutoImport()] }',
    'auto-imports.d.ts': declarations,
    'package.json': '{"type":"module","devDependencies":{"unplugin-auto-import":"1"}}',
    'index.html': '<script type="module" src="/app/main.ts"></script>\n',
    'src/main.ts': 'export const ok = 1\n',
    'app/main.ts': 'export const appCount = ref(0)\n',
  })

  const blockedPlan = planMigration({ root })
  expect(blockedPlan).toMatchObject({
    status: 'blocked',
    sourceScope: { kind: 'partial', roots: ['src'], outOfScopeEntries: ['app/main.ts'] },
    completeness: { status: 'blocked', outOfScopeEntries: 1, reasons: expect.arrayContaining(['blocked', 'incomplete-scope']) },
    projectExit: { status: 'blocked' },
  })
  expect(blockedPlan.blockers).toContainEqual(expect.objectContaining({
    code: 'out-of-scope-entries',
    files: [resolve(root, 'app/main.ts')],
  }))

  const blockedVerify = verifyMigration({ root, verifyCommands: [syntheticGates] })
  expect(blockedVerify.status).toBe('blocked')
  expect(blockedVerify.isolatedVerification.status).toBe('skipped')

  const blockedFinalize = finalizeMigration({ root, apply: true, verifyCommands: [syntheticGates] })
  expect(blockedFinalize).toMatchObject({
    status: 'blocked',
    applied: false,
    applyState: 'none',
  })
  expect(existsSync(resolve(root, 'auto-imports.d.ts'))).toBe(true)

  // Covering app/ with srcDirs reveals the remaining finding in app/main.ts first
  const uncoveredFinding = planMigration({ root, srcDirs: ['src', 'app'] })
  expect(uncoveredFinding.status).toBe('blocked')
  expect(uncoveredFinding.blockers.map(item => item.code)).toEqual(['remaining-findings'])

  // Once app/main.ts is migrated explicitly, plan becomes ready and finalize completes cleanly
  writeFileSync(resolve(root, 'app/main.ts'), "import { ref } from 'vue'\nexport const appCount = ref(0)\n")
  const readyPlan = planMigration({ root, srcDirs: ['src', 'app'] })
  expect(readyPlan).toMatchObject({
    status: 'ready',
    blockers: [],
    sourceScope: { kind: 'project', roots: ['src', 'app'], outOfScopeEntries: [] },
    completeness: { outOfScopeEntries: 0 },
  })

  const applied = finalizeMigration({ root, srcDirs: ['src', 'app'], apply: true, verifyCommands: [syntheticGates] })
  expect(applied).toMatchObject({
    status: 'completed',
    applied: true,
    applyState: 'complete',
    completeness: { status: 'completed', outOfScopeEntries: 0, reasons: [] },
    projectExit: { status: 'completed' },
  })
  expect(existsSync(resolve(root, 'auto-imports.d.ts'))).toBe(false)
})


