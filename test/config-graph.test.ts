import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'pathe'
import { afterEach, expect, test } from 'vitest'
import { CAPABILITIES, discoverConfigDependencies } from '../src/index'

const scratch: string[] = []
function project(files: Record<string, string>) {
  const root = mkdtempSync(resolve('test/.tmp-config-'))
  scratch.push(root)
  for (const [name, source] of Object.entries(files)) {
    const path = resolve(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source)
  }
  return root
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const auto = "import Auto from 'unplugin-auto-import/rolldown';"
const components = "import Components from 'unplugin-vue-components/vite';"
const resolvers = "import { ElementPlusResolver as Element, AntDesignVueResolver } from 'unplugin-vue-components/resolvers';"

test('discovers auto-import capabilities, static options, outputs and editable source spans', () => {
  const call = "Auto({ imports: ['vue'], dirs: ['src/hooks'], dts: true, eslintrc: { enabled: true }, dumpUnimportItems: true, include: [/\\.vue$/], exclude: ['tests'] })"
  const config = auto + 'export default { plugins: [' + call + '] }'
  const root = project({ 'vite.config.ts': config })
  const { plugins, generatedFiles } = discoverConfigDependencies({ root })
  expect(plugins).toHaveLength(1)
  const [usage] = plugins
  expect(usage).toMatchObject({
    plugin: 'unplugin-auto-import', configKind: 'vite', importSpecifier: 'unplugin-auto-import/rolldown',
    localName: 'Auto', dynamic: false, options: {
      imports: ['vue'], dirs: ['src/hooks'], dts: './auto-imports.d.ts',
      eslintrc: { enabled: true, filepath: './.eslintrc-auto-import.json' },
      dumpUnimportItems: '.unimport-items.json', include: ['/\\.vue$/'], exclude: ['tests'],
    },
    capabilities: ['script-imports', 'generated-type-declarations', 'generated-eslint-globals'],
  })
  expect(config.slice(usage.importSpan.start, usage.importSpan.end)).toBe(auto)
  expect(config.slice(usage.callSpan.start, usage.callSpan.end)).toBe(call)
  expect(usage.arrayElementSpan).toEqual(usage.callSpan)
  expect(generatedFiles.filter(file => file.generators.length).map(file => file.kind).sort()).toEqual([
    'eslint-globals', 'imports-dts', 'unimport-items',
  ])
})

test('distinguishes component defaults, disabled capabilities and proven resolver options in mixed configs', () => {
  const root = project({
    'vite.config.ts': components + 'export default { plugins: [Components()] }',
    'vite.web.config.mts': components + auto + resolvers + `
      const opts = { dirs: [], directives: false, dts: false };
      export default { plugins: [
        Components(opts),
        Components({ dirs: [], directives: false, resolvers: [Element({ importStyle: false })] }),
        Components({ resolvers: [AntDesignVueResolver()] }),
        Auto({ imports: [], dirs: [], presets: [], resolvers: [], dts: false }),
        Auto({ resolvers: [Element()] }),
      ] };`,
  })
  const { plugins } = discoverConfigDependencies({ root })
  expect(plugins.map(plugin => plugin.capabilities)).toEqual([
    ['template-components', 'template-directives', 'generated-type-declarations'],
    [],
    ['template-components', 'generated-type-declarations'],
    ['template-components', 'template-directives', 'resolver-side-effects', 'generated-type-declarations'],
    [],
    CAPABILITIES.filter(capability => ['script-imports', 'resolver-side-effects', 'generated-type-declarations'].includes(capability)),
  ])
  expect(plugins.every(plugin => !plugin.dynamic)).toBe(true)
  expect(plugins[2].options.resolvers).toMatchObject([{ name: 'ElementPlusResolver', importStyle: false, mayHaveSideEffects: false }])
})

test('follows Vitest mergeConfig, explicit entries and shared workspace config dependencies', () => {
  const dir = project({
    'package.json': '{"workspaces":["apps/*"],"devDependencies":{"unplugin-auto-import":"^1"}}',
    'pnpm-workspace.yaml': 'packages: ["apps/*"]',
    'apps/web/package.json': '{"dependencies":{"unplugin-vue-components":"^2"}}',
    'apps/web/vite.web.config.mts': "import { setup } from '../shared/plugins.js'; export default { plugins: setup }",
    'apps/web/vitest.unit.config.ts': auto + 'export default { plugins: [Auto()] }',
    'apps/web/vitest.config.ts': "import { mergeConfig } from 'vitest/config'; import vite from './vite.web.config.mts'; export default mergeConfig(vite, {});",
    'apps/web/custom.ts': "import { explicitImports as guard } from 'vite-vue-explicit-imports/vite'; export default { plugins: [guard()] };",
    'apps/shared/package.json': '{"devDependencies":{"unplugin-vue-components":"^3"}}',
    'apps/shared/plugins.ts': components + 'export const setup = [Components({ dts: false })];',
  })
  const root = resolve(dir, 'apps/web')
  const graph = discoverConfigDependencies({ root, config: 'custom.ts' })
  expect(graph.workspaceRoot).toBe(dir)
  expect(graph.configs).toEqual(expect.arrayContaining([
    expect.objectContaining({ file: resolve(root, 'vitest.config.ts'), kind: 'vitest', imports: [resolve(root, 'vite.web.config.mts')] }),
    expect.objectContaining({ file: resolve(root, 'vite.web.config.mts'), imports: [resolve(dir, 'apps/shared/plugins.ts')] }),
  ]))
  expect(graph.plugins.map(({ configKind, plugin }) => [configKind, plugin])).toEqual([
    ['vitest', 'unplugin-auto-import'], ['vite', 'vite-vue-explicit-imports'], ['shared', 'unplugin-vue-components'],
  ])
  expect(graph.dependencies.map(({ version }) => version)).toEqual(['^2', '^1', '^3'])
  expect(graph.manualReview).toContainEqual(expect.objectContaining({ file: resolve(dir, 'apps/shared/plugins.ts'), code: 'external-config' }))
  rmSync(resolve(dir, 'pnpm-workspace.yaml'))
  expect(discoverConfigDependencies({ root }).workspaceRoot).toBe(dir)
})

test('records generated files and all ESLint, TS and framework consumers before permitting deletion', () => {
  const root = project({
    'vite.config.ts': auto + `export default { plugins: [Auto({ dts: 'src/app.auto-imports.d.ts',
      eslintrc: { enabled: true, filepath: 'globals.json' } })] };`,
    'vitest.config.ts': "import './src/app.auto-imports.d.ts'; export default {};",
    'eslint.config.mjs': "import globals from './globals.json'; import { readFileSync } from 'node:fs'; export default [globals, readFileSync('./globals.json')];",
    '.eslintrc.json': '{"extends":["./globals.json","./.eslintrc-auto-import.json"]}',
    '.eslintrc.cjs': "module.exports = require('./globals.json');",
    '.eslintrc.yaml': 'extends: [./globals.json]',
    'package.json': '{"eslintConfig":{"extends":"./globals.json"}}',
    'tsconfig.json': '{"files":[],"references":[{"path":"./configs/app"}]}',
    'tsconfig.app.json': '{"extends":"./configs/shared.json","include":["*.d.ts","src/**/*.d.ts","src/app.auto-imports.d.ts"]}',
    'configs/app.json': '{"extends":"./shared.json","files":["../src/app.auto-imports.d.ts"]}',
    'configs/shared.json': '{"compilerOptions":{"types":["../src/app.auto-imports.d.ts"]}}',
    'globals.json': '{"globals":{}}',
    '.eslintrc-auto-import.json': '{"globals":{}}',
    'src/app.auto-imports.d.ts': 'export {}; declare global {}',
    'components.d.ts': "declare module 'vue' { interface GlobalComponents {} }",
  })
  const graph = discoverConfigDependencies({ root })
  const output = (path: string) => graph.generatedFiles.find(item => item.path === resolve(root, path))!
  expect(output('globals.json')).toMatchObject({ exists: true, empty: true, safeToDelete: false, generators: [graph.plugins[0]] })
  expect(output('globals.json').consumers).toHaveLength(6)
  expect(output('globals.json').consumers).toContainEqual(expect.objectContaining({ jsonPath: ['eslintConfig', 'extends'] }))
  expect(output('.eslintrc-auto-import.json')).toMatchObject({ empty: true, generators: [], safeToDelete: false })
  const dts = output('src/app.auto-imports.d.ts')
  expect(dts).toMatchObject({ empty: true, safeToDelete: false })
  expect(dts.consumers.filter(item => item.coverage === 'explicit').map(item => item.jsonPath)).toEqual(expect.arrayContaining([
    ['include', 2], ['files', 0], ['compilerOptions', 'types', 0],
  ]))
  expect(dts.consumers).toEqual(expect.arrayContaining([
    expect.objectContaining({ coverage: 'glob' }), expect.objectContaining({ kind: 'vitest' }),
  ]))
  expect(output('components.d.ts')).toMatchObject({ empty: true, consumers: [{ coverage: 'glob' }] })
})

test('distinguishes unused output from active generators and unhandled explicit references', () => {
  const root = project({
    'vite.config.ts': components + 'export default { plugins: [Components({ dirs: [], directives: false })] }',
    'components.d.ts': 'export {}',
    'auto-imports.d.ts': 'export {}; declare global { const ref: number }',
    '.eslintrc-auto-import.json': '{"globals":{}}',
    'tsconfig.app.json': '{"include":["*.d.ts"],"files":["auto-imports.d.ts"]}',
  })
  const results = Object.fromEntries(discoverConfigDependencies({ root }).generatedFiles.map(file => [file.kind, file]))
  expect(results['components-dts']).toMatchObject({ empty: true, safeToDelete: false })
  expect(results['imports-dts']).toMatchObject({ empty: false, safeToDelete: false })
  expect(results['eslint-globals']).toMatchObject({ empty: true, safeToDelete: true })
})

test('flags helper placement, spread arrays, dynamic resolver and options, and config parse failures', () => {
  const root = project({
    'vite.config.ts': components + auto + `
      import sharedOpts from './options';
      function helper() { return Components({ resolvers: [customResolver({ importStyle: false })] }); }
      export default { plugins: [...getPlugins(), Auto(sharedOpts), test ? helper() : Auto({ ...sharedOpts })] };`,
    'options.ts': 'export default {}',
    'vite.broken.config.mts': 'export default { plugins: [',
  })
  const graph = discoverConfigDependencies({ root })
  expect(graph.plugins).toHaveLength(3)
  expect(graph.plugins.every(plugin => plugin.dynamic && plugin.dynamicReasons.length)).toBe(true)
  expect(graph.plugins[0].capabilities).toContain('resolver-side-effects')
  expect(graph.manualReview.map(item => item.code)).toEqual(expect.arrayContaining([
    'dynamic-config', 'unparsed-config', 'resolver-side-effects',
  ]))
  expect(graph.configs.find(item => item.file.endsWith('vite.broken.config.mts'))?.dynamic).toBe(true)
})

test('records CJS plugin calls and dynamic ESLint paths for manual review', () => {
  const root = project({
    'vite.config.cjs': "const Auto = require('unplugin-auto-import/vite'); module.exports = { plugins: [Auto()] }",
    'eslint.config.mjs': "import { createRequire } from 'node:module'; createRequire(import.meta.url)('./.eslintrc-auto-import.json'); readFileSync(`${folder}/.eslintrc-auto-import.json`);",
  })
  const graph = discoverConfigDependencies({ root })
  expect(graph.plugins).toMatchObject([{ plugin: 'unplugin-auto-import', dynamic: false }])
  expect(graph.generatedFiles.find(file => file.kind === 'eslint-globals')?.consumers).toMatchObject([
    { removableSafely: false }, { removableSafely: false },
  ])
})

test('retains custom disabled output paths and flags mutated options or indirect plugin calls', () => {
  const root = project({
    'vite.config.ts': auto + `
      const mutable = { dts: false };
      mutate(mutable);
      const factory = Auto;
      export default { plugins: [Auto(mutable), factory(), Auto({ eslintrc: { enabled: false, filepath: 'custom-globals.json' } })] };`,
    '.eslintrc.json': '{"extends":["./custom-globals.json"]}',
    'custom-globals.json': '{"globals":{}}',
  })
  const graph = discoverConfigDependencies({ root })
  expect(graph.plugins).toMatchObject([
    { dynamic: true }, { dynamic: false, options: { eslintrc: { enabled: false } } },
  ])
  expect(graph.manualReview).toContainEqual(expect.objectContaining({ reason: expect.stringContaining('indirectly') }))
  expect(graph.generatedFiles.find(file => file.path === resolve(root, 'custom-globals.json'))).toMatchObject({
    generators: [], consumers: [
      { kind: 'eslint', jsonPath: ['extends', 0] },
      { kind: 'vite', removableSafely: false },
    ], safeToDelete: false,
  })
})

test.each(['.', './'])('matches %s as the TypeScript include or exclude root', pattern => {
  const root = project({
    'tsconfig.json': JSON.stringify({ include: [pattern] }),
    'tsconfig.app.json': JSON.stringify({ extends: '@vue/tsconfig/tsconfig.dom.json', include: ['*.d.ts'], exclude: [pattern] }),
    'auto-imports.d.ts': 'export {}',
  })
  const graph = discoverConfigDependencies({ root })
  expect(graph.manualReview).toEqual([])
  const generated = graph.generatedFiles.find(file => file.kind === 'imports-dts')!
  expect(generated.consumers).toMatchObject([{ file: resolve(root, 'tsconfig.json'), coverage: 'glob' }])
})

test.each([
  "module.exports = { plugins: [require('unplugin-auto-import/vite')()] }",
  "export default { plugins: [(await import('unplugin-auto-import/vite')).default()] }",
])('requires manual review for inline plugin loading', source => {
  const root = project({ 'vite.config.mjs': source })
  const graph = discoverConfigDependencies({ root })
  expect(graph.configs).toMatchObject([{ dynamic: true }])
  expect(graph.manualReview).toContainEqual(expect.objectContaining({ code: 'dynamic-config' }))
})

test('infers components from custom globs and distinguishes hoisted generator paths from consumers', () => {
  const root = project({
    'vite.config.ts': components + "const opts = { dirs: [], globs: ['ui/**/*.vue'], dts: 'custom.d.ts' }; export default { plugins: [Components(opts)] };",
    'custom.d.ts': 'export {}; declare global { const legacy: number }',
    'auto-imports.d.ts': 'export {}; declare global { const orphan: number }',
  })
  const graph = discoverConfigDependencies({ root })
  expect(graph.plugins[0].capabilities).toContain('template-components')
  expect(graph.generatedFiles.find(file => file.path === resolve(root, 'custom.d.ts'))).toMatchObject({ consumers: [], generators: [graph.plugins[0]] })
  expect(graph.generatedFiles.find(file => file.path === resolve(root, 'auto-imports.d.ts'))).toMatchObject({
    exists: true, empty: false, consumers: [], generators: [], safeToDelete: false,
  })
})

test('treats top-level functional Vite and Vitest configs as static while keeping branches and multiple returns dynamic', () => {
  const root = project({
    'vite.web.config.mts': [
      "import { defineConfig, loadEnv } from 'vite'",
      "import Vue from '@vitejs/plugin-vue'",
      "import VueRouter from 'unplugin-vue-router/vite'",
      "import AutoImport from 'unplugin-auto-import/vite'",
      "import Components from 'unplugin-vue-components/vite'",
      "import UnoCSS from 'unocss/vite'",
      'export default defineConfig(({ mode }) => {',
      "  const env = loadEnv(mode, process.cwd(), '')",
      '  return {',
      '    plugins: [Vue(), VueRouter(), AutoImport({ dts: "src/auto-imports.d.ts" }), Components({ dts: "src/components.d.ts" }), UnoCSS()],',
      '    server: { port: Number(env.PORT || 3000) },',
      '  }',
      '})',
    ].join('\n'),
    'vite.arrow.config.mts': auto + '\nexport default () => ({ plugins: [Auto({ dts: "src/arrow.d.ts" })] })',
    'vitest.config.mts': [
      "import { defineConfig, mergeConfig } from 'vitest/config'",
      "import AutoImport from 'unplugin-auto-import/vite'",
      "import viteConfig from './vite.web.config.mts'",
      'export default defineConfig(env => mergeConfig(viteConfig(env), defineConfig({',
      '  plugins: [AutoImport({ dts: "src/test-auto-imports.d.ts" })],',
      '})))',
    ].join('\n'),
    'vite.conditional.config.mts': [
      "import { defineConfig } from 'vite'",
      "import AutoImport from 'unplugin-auto-import/vite'",
      'export default defineConfig(({ mode }) => {',
      "  if (mode === 'test') return { plugins: [] }",
      '  return { plugins: [AutoImport()] }',
      '})',
    ].join('\n'),
    'vite.branch.config.mts': [
      "import { defineConfig } from 'vite'",
      "import AutoImport from 'unplugin-auto-import/vite'",
      "export default defineConfig(({ mode }) => ({ plugins: [mode === 'dev' && AutoImport()] }))",
    ].join('\n'),
  })
  const graph = discoverConfigDependencies({ root })
  const byFile = (name: string) => graph.plugins.filter(item => item.configFile.endsWith(name))
  expect(byFile('vite.web.config.mts')).toMatchObject([
    { plugin: 'unplugin-auto-import', dynamic: false, arrayElementSpan: { start: expect.any(Number) } },
    { plugin: 'unplugin-vue-components', dynamic: false, arrayElementSpan: { start: expect.any(Number) } },
  ])
  expect(byFile('vite.arrow.config.mts')).toMatchObject([{ plugin: 'unplugin-auto-import', dynamic: false }])
  expect(byFile('vitest.config.mts')).toMatchObject([{ plugin: 'unplugin-auto-import', dynamic: false }])
  expect(byFile('vite.conditional.config.mts')).toMatchObject([{ plugin: 'unplugin-auto-import', dynamic: true }])
  expect(byFile('vite.branch.config.mts')).toMatchObject([{ plugin: 'unplugin-auto-import', dynamic: true }])
})

test('keeps legacy plugin edits static with imported presets but classifies unknown outputs and effects', () => {
  const root = project({
    'vite.config.ts': auto + components + `import { VueRouterAutoImports } from 'unplugin-vue-router'
      export default { plugins: [
        Auto({ imports: ['vue', 'pinia', 'vue-i18n', '@vueuse/core', VueRouterAutoImports], include: filters }),
        Auto({ imports: VueRouterAutoImports, dts: declarationPath, ignore: helper() }),
        Components({ dirs: [], globs: componentGlobs, directives: registerDirectives }),
        Components({ resolvers: unknownResolvers }),
      ] }`,
  })
  const { plugins, configs } = discoverConfigDependencies({ root })
  expect(plugins).toMatchObject([
    { dynamic: false, dynamicRisks: [], capabilities: ['script-imports', 'generated-type-declarations'] },
    { dynamic: true, dynamicRisks: ['unknown-outputs'] },
    { dynamic: true, dynamicRisks: ['unknown-sources', 'unknown-directives'], capabilities: ['template-components', 'template-directives', 'generated-type-declarations'] },
    { dynamic: true, dynamicRisks: ['unknown-side-effects'] },
  ])
  expect(configs[0].dynamic).toBe(true)
})

test.each(['imports', 'presets', 'dirs', 'globs'])('requires static evidence for %s options', option => {
  const setup = option === 'globs' ? components : auto
  const factory = option === 'globs' ? 'Components' : 'Auto'
  const root = project({
    'vite.config.ts': setup + `
      const conditional = process.env.ENABLE_ROUTER ? ['vue', 'vue-router'] : ['vue'];
      const literals = ['vue'] as const;
      const mapped = [...literals, { pinia: ['storeToRefs'] }];
      export default { plugins: [
        ${factory}({ ${option}: conditional }),
        ${factory}({ ${option}: getImports() }),
        ${factory}({ ${option}: mode === 'dev' ? ['a'] : ['b'] }),
        ${factory}({ ${option}: [mode && 'a', ...getImports()] }),
        ${factory}({ ${option}: mapped }),
      ] }`,
  })
  const { plugins } = discoverConfigDependencies({ root })
  expect(plugins.slice(0, 4).every(usage => usage.dynamic && usage.dynamicRisks.includes('unknown-sources'))).toBe(true)
  expect(plugins.at(-1)).toMatchObject({ dynamic: false })
})

test('records oxlint and package script references to generated files', () => {
  const root = project({
    'vite.config.ts': auto + "export default { plugins: [Auto({ dts: 'auto-imports.d.ts', eslintrc: { enabled: true } })] }",
    'auto-imports.d.ts': 'export {}',
    '.eslintrc-auto-import.json': '{"globals":{}}',
    '.oxlintrc.json': JSON.stringify({
      ignorePatterns: ['auto-imports.d.ts'],
      overrides: [{ files: ['./auto-imports.d.ts'], rules: {} }],
    }),
    'package.json': '{"scripts":{"release":"node scripts/release.mjs auto-imports.d.ts"},"devDependencies":{"unplugin-auto-import":"1"}}',
  })
  const graph = discoverConfigDependencies({ root })
  const dts = graph.generatedFiles.find(file => file.kind === 'imports-dts')!
  expect(dts.consumers).toContainEqual(expect.objectContaining({
    kind: 'oxlint', removableSafely: true, jsonPath: ['ignorePatterns', 0],
  }))
  expect(dts.consumers).toContainEqual(expect.objectContaining({
    kind: 'oxlint', removableSafely: false, jsonPath: ['overrides', 0, 'files', 0],
  }))
  expect(dts.safeToDelete).toBe(false)
  expect(graph.manualReview).toContainEqual(expect.objectContaining({
    code: 'oxlint-consumer', file: resolve(root, '.oxlintrc.json'),
  }))
  // A consuming script protects the generated file and needs manual review.
  expect(dts.consumers).toContainEqual(expect.objectContaining({
    kind: 'script', file: resolve(root, 'package.json'), removableSafely: false,
    reason: 'Package script "release" references auto-imports.d.ts. Review it before deleting the generated file.',
  }))
  expect(graph.manualReview).toContainEqual(expect.objectContaining({
    code: 'script-consumer', file: resolve(root, 'package.json'),
  }))
  expect(graph.scriptReferences).toEqual([])
})

test('does not protect a generated file from a script that only asserts its absence', () => {
  const root = project({
    'vite.config.ts': auto + "export default { plugins: [Auto({ dts: 'auto-imports.d.ts' })] }",
    'auto-imports.d.ts': 'export {}',
    'package.json': JSON.stringify({
      scripts: {
        build: 'node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'auto-imports.d.ts\')) process.exit(1)"',
        check: 'test ! -f auto-imports.d.ts',
        copy: 'cp auto-imports.d.ts dist/',
        verify: 'node -e "const fs = require(\'node:fs\'); if (!fs.existsSync(\'auto-imports.d.ts\')) process.exit(1)"',
      },
      devDependencies: { 'unplugin-auto-import': '1' },
    }),
  })
  const graph = discoverConfigDependencies({ root })
  const dts = graph.generatedFiles.find(file => file.kind === 'imports-dts')!
  // Absence assertions are advisory; copy and positive presence checks are real consumers.
  expect(graph.scriptReferences.map(item => item.script).sort()).toEqual(['build', 'check'])
  expect(dts.consumers.filter(consumer => consumer.kind === 'script').map(consumer => consumer.reason.split('"')[1]).sort())
    .toEqual(['copy', 'verify'])
  expect(graph.manualReview.filter(item => item.code === 'script-consumer')).toHaveLength(2)
})


test('treats conditional and composite script references as consumers, not absence assertions', () => {
  const root = project({
    'vite.config.ts': auto + "export default { plugins: [Auto({ dts: 'auto-imports.d.ts' })] }",
    'auto-imports.d.ts': 'export {}',
    'package.json': JSON.stringify({
      scripts: {
        // Exists means consume; only the else branch throws.
        conditional: 'node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'auto-imports.d.ts\')) { doWork() } else { throw new Error(\'missing\') }"',
        // Consumes and asserts absence in one command.
        composite: 'cp auto-imports.d.ts dist/ && test ! -f auto-imports.d.ts',
        // Consumes the generated file before an unrelated existsSync check.
        prefixRead: 'node -e "const fs = require(\'node:fs\'); fs.readFileSync(\'auto-imports.d.ts\', \'utf8\'); if (fs.existsSync(\'dist/bad\')) process.exit(1)"',
        // Requires the generated file before an unrelated existsSync check.
        prefixRequire: 'node -e "require(\'./auto-imports.d.ts\'); if (fs.existsSync(\'other\')) process.exit(1)"',
        // Shell command before inline node -e.
        shellPrefix: 'cp a b && node -e "if (fs.existsSync(\'auto-imports.d.ts\')) process.exit(1)"',
        // Shell fallback after inline node -e.
        shellSuffix: 'node -e "if (fs.existsSync(\'auto-imports.d.ts\')) process.exit(1)" || node scripts/fallback.mjs',
        // Trailing multiline code after a line comment.
        commentTrailing: 'node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'auto-imports.d.ts\')) process.exit(1) // check\nrequire(\'./use\')"',
        // Side-effectful throw payload.
        throwSideEffect: 'node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'auto-imports.d.ts\')) throw new Error(fs.readFileSync(\'auto-imports.d.ts\', \'utf8\'))"',
        // Pure destructured existsSync + throw remains a non-consuming absence assertion.
        pureThrow: 'node -e "const { existsSync } = require(\'node:fs\'); if (existsSync(\'auto-imports.d.ts\')) { throw new Error(\'stale\') }"',
      },
      devDependencies: { 'unplugin-auto-import': '1' },
    }),
  })
  const graph = discoverConfigDependencies({ root })
  const dts = graph.generatedFiles.find(file => file.kind === 'imports-dts')!
  expect(graph.scriptReferences.map(item => item.script)).toEqual(['pureThrow'])
  expect(dts.consumers.filter(consumer => consumer.kind === 'script').map(consumer => consumer.reason.split('"')[1]).sort())
    .toEqual(['commentTrailing', 'composite', 'conditional', 'prefixRead', 'prefixRequire', 'shellPrefix', 'shellSuffix', 'throwSideEffect'])
  expect(graph.manualReview.filter(item => item.code === 'script-consumer')).toHaveLength(8)
})

test('does not match prefixed generated filenames against default auto-imports.d.ts in package scripts', () => {
  const root = project({
    'vite.config.ts': auto + "export default { plugins: [Auto({ dts: 'src/web.auto-imports.d.ts' })] }",
    'src/web.auto-imports.d.ts': 'export {}',
    'package.json': JSON.stringify({
      scripts: {
        check: 'node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'src/web.auto-imports.d.ts\')) process.exit(1)"',
      },
      devDependencies: { 'unplugin-auto-import': '1' },
    }),
  })
  const graph = discoverConfigDependencies({ root })
  expect(graph.manualReview.filter(item => item.code === 'script-consumer')).toEqual([])
  expect(graph.scriptReferences).toEqual([expect.objectContaining({
    script: 'check', targetFile: resolve(root, 'src/web.auto-imports.d.ts'),
  })])
})
