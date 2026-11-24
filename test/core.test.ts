import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'pathe'
import { parseSync } from 'oxc-parser'
import { afterEach, describe, expect, test } from 'vitest'
import { analyzeFile, applyFixes, check, loadRegistry, migrate as migrateSession, openSession, Project, resolveModes } from '../src/index'
import type { ExplicitImportsOptions } from '../src/index'

const fixture = resolve('test/fixtures')
const root = resolve(fixture, 'project')
const scratch: string[] = []
const elementPlusStyles = { externalStyles: ['element-plus'] }

function temporaryProject(files: Record<string, string>): string {
  const directory = mkdtempSync(resolve('test/.tmp-'))
  scratch.push(directory)
  for (const [file, content] of Object.entries(files)) {
    const path = resolve(directory, file)
    mkdirSync(resolve(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return directory
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function migrate(file: string, source: string, options: ExplicitImportsOptions = {}) {
  const project = new Project({ root, ...options })
  const registry = loadRegistry(project)
  const result = analyzeFile(file, source, project, registry)
  const output = applyFixes(result)
  const again = analyzeFile(file, output, project, registry)
  expect(again.findings.filter(finding => finding.fixable)).toEqual([])
  expect(applyFixes(again)).toBe(output)
  if (!file.endsWith('.vue')) expect(parseSync(file, output).errors).toEqual([])
  return { findings: result.findings, output }
}

describe('project registry', () => {
  test('resolves category modes and rejects malformed values', () => {
    expect(resolveModes()).toEqual({ imports: 'warn', components: 'warn', directives: 'warn' })
    expect(resolveModes({ components: 'off' })).toEqual({ imports: 'warn', components: 'off', directives: 'warn' })
    expect(resolveModes('strict')).toEqual({ imports: 'strict', components: 'strict', directives: 'strict' })
    expect(() => resolveModes({ imports: 'bad' } as never)).toThrow(/Invalid mode.*imports.*bad/)
  })

  test('discovers JSONC references, precise aliases and excludes', () => {
    const project = new Project({ root, alias: { '@extra': 'src/utils' }, exclude: ['**/ignored.vue'] })
    expect(project.srcDirs).toEqual(['src'])
    expect(project.aliasFor(resolve(root, 'src/components/users/AddUserDialog.vue'), true)).toBe('@ui/users/AddUserDialog.vue')
    expect(project.aliasFor(resolve(root, 'src/utils/index.mts'), false)).toBe('@extra')
    expect(project.aliasFor(resolve(root, 'src/utils/message.ts'), false)).toBe('exact')
    for (const path of ['node_modules/index.ts', 'Something.config.mts', 'Thing.test.vue', 'tests/Thing.vue', 'foo.d.cts', 'ignored.vue']) {
      expect(project.includes('src/' + path)).toBe(false)
    }
    expect(project.includes('src/code.mjs')).toBe(true)
    expect(project.includes('outside.ts')).toBe(false)
  })

  test('loads auto-import declarations and Vue augmentation entries', () => {
    const registry = loadRegistry(new Project({ root, alias: { exact: 'other' } }))
    expect(registry.imports.get('ElMessage')).toMatchObject({ from: '@/utils/message', exportName: 'ElMessage' })
    expect(registry.imports.get('useStore')).toMatchObject({ from: '@/store', exportName: 'default' })
    expect(registry.imports.get('formatCount')).toMatchObject({ from: '@/utils/format', exportName: 'default' })
    expect(registry.imports.get('definePage')).toMatchObject({ from: 'vue-router/experimental' })
    expect(registry.imports.get('VueRef')).toMatchObject({ from: 'vue', exportName: 'Ref', type: true })
    expect(registry.imports.get('LocalType')).toMatchObject({ from: '@/utils/types', exportName: 'LocalType', type: true })
    expect(registry.components.get('add-user-dialog')).toMatchObject({
      pascalName: 'AddUserDialog', kebabName: 'add-user-dialog', exportName: 'default',
      from: '@ui/users/AddUserDialog.vue', filePath: resolve(root, 'src/components/users/AddUserDialog.vue'),
    })
    expect(registry.components.get('ElButton')).toMatchObject({ from: 'element-plus', exportName: 'ElButton' })
    expect(registry.components.get('RouterLink')).toMatchObject({ from: 'vue-router' })
    expect(registry.components.get('RouterView')).toMatchObject({ from: 'vue-router' })
    expect(registry.directives.get('loading')).toMatchObject({ from: 'element-plus', local: 'vLoading', exportName: 'ElLoadingDirective' })
    expect(registry.directives.get('focus')).toMatchObject({ from: '@/directives/focus', local: 'vFocus' })
    expect(registry.directives.get('spin')).toMatchObject({ from: 'ant-design-vue', local: 'vSpin' })
  })

  test('prefers the dump, filters disabled items, and falls back to importer-relative paths', () => {
    const root = temporaryProject({
      '.unimport-items.json': JSON.stringify([
        { name: 'default', as: 'local', from: './utils/local.ts' },
        { name: 'Ref', from: 'vue', type: true },
        { name: 'ref', from: 'vue', disabled: true },
      ]),
      'auto-imports.d.ts': "declare global { const computed: typeof import('vue').computed } export {}",
    })
    const opts = { root }
    const registry = loadRegistry(new Project(opts))
    expect([...registry.imports.keys()]).toEqual(['local', 'Ref'])
    expect(registry.imports.get('Ref')).toMatchObject({ type: true })
    expect(migrate('nested/call.ts', 'local()', opts).output).toBe("import local from '../utils/local'\nlocal()")
  })
})

describe('scripts', () => {
  test('uses type-only imports for type queries, verified by TypeScript under verbatimModuleSyntax', () => {
    const source = "export type Result = typeof ref\nexport type Type = VueRef<LocalType>\n"
    const { output, findings } = migrate('src/types.ts', source)
    expect(findings.map(item => item.kind)).toEqual(['type', 'type', 'type'])
    expect(output).toContain("import type { ref, Ref as VueRef } from 'vue'")
    const dir = temporaryProject({
      'main.ts': output.replace('@/utils/types', './types'),
      'types.ts': 'export interface LocalType {}',
    })
    execFileSync(process.execPath, [
      resolve('node_modules/typescript/bin/tsc'), '--ignoreConfig', '--noEmit', '--strict', '--skipLibCheck',
      '--verbatimModuleSyntax', '--module', 'ESNext', '--moduleResolution', 'Bundler',
      '--target', 'ES2022', 'main.ts',
    ], { cwd: dir, stdio: 'pipe', timeout: 120_000 })
  }, 120_000)

  test('promotes mixed usages to runtime, honors hoisting, lexical shadows, and re-exports', () => {
    const source = [
      'type RefFactory = typeof ref',
      'const count = ref(1)',
      'function useLocal(computed: () => number) { return computed() }',
      'function nested() { useStore(); function useStore() {} }',
      'const { formatCount } = props',
      "export { definePage as route } from 'elsewhere'",
      'export type { RefFactory }',
    ].join('\n')
    const { findings, output } = migrate('src/counter.ts', source)
    expect(findings.map(({ name, kind }) => [name, kind])).toEqual([['ref', 'import']])
    expect(output.startsWith("import { ref } from 'vue'\n")).toBe(true)
  })

  test('ignores local files that would import themselves', () => {
    expect(migrate('src/utils/message.ts', 'ElMessage()').findings).toEqual([])
  })

  test.each(['ts', 'tsx', 'js', 'jsx', 'mts', 'mjs'])('migrates a script with .%s extension', ext => {
    expect(migrate('src/source.' + ext, 'ref(1)').output).toContain("import { ref } from 'vue'")
  })

  test.each(['cts', 'cjs'])('reports CommonJS runtime references in .%s', ext => {
    const { findings, output } = migrate('src/source.' + ext, 'module.exports = ref(1)')
    expect(findings).toMatchObject([{ name: 'ref', fixable: false, reason: expect.stringMatching(/CommonJS/) }])
    expect(output).toBe('module.exports = ref(1)')
  })

  test.each([
    ["import {} from 'vue'\n", "import { ref } from 'vue'\n"],
    ["import { computed } from 'vue'\n", "import { computed, ref } from 'vue'\n"],
    ["import { computed, } from 'vue'\n", "import { computed, ref, } from 'vue'\n"],
    ["import {\n  computed,\n} from 'vue'\n", "import {\n  computed,\n  ref,\n} from 'vue'\n"],
    ["import {\n  computed // existing\n} from 'vue'\n", "import {\n  computed, // existing\n  ref\n} from 'vue'\n"],
    ["import {\r\n\tcomputed,\r\n} from 'vue'\r\n", "import {\r\n\tcomputed,\r\n\tref,\r\n} from 'vue'\r\n"],
    ["import { computed /* } */ } from 'vue'\n", "import { computed, ref /* } */ } from 'vue'\n"],
  ])('merges named imports while retaining style %#', (before, after) => {
    expect(migrate('src/index.ts', before + 'ref(1)').output).toBe(after + 'ref(1)')
  })

  test('preserves a shebang, directive prologue, namespace import and trailing comment', () => {
    const source = '#!/usr/bin/env node\n"use client";\nimport * as Vue from "vue"; // namespace\nref(1)'
    const expected = '#!/usr/bin/env node\n"use client";\nimport * as Vue from "vue"; // namespace\nimport { ref } from "vue";\nref(1)'
    expect(migrate('src/entry.ts', source).output).toBe(expected)
    expect(migrate('src/entry.ts', '#!/usr/bin/env node\nref(1)').output)
      .toBe("#!/usr/bin/env node\nimport { ref } from 'vue'\nref(1)")
  })

  test('merges type-only declarations separately from runtime imports', () => {
    const source = "import { computed } from 'vue'\nimport type { App } from 'vue'\nconst count: VueRef<number> = ref(1)"
    expect(migrate('src/index.ts', source).output).toBe(
      "import { computed, ref } from 'vue'\nimport type { App, Ref as VueRef } from 'vue'\nconst count: VueRef<number> = ref(1)",
    )
  })
})

describe('Vue SFCs', () => {
  test('migrates setup scripts, templates, Vue Router components and directives', () => {
    const source = readFileSync(resolve(fixture, 'Setup.vue'), 'utf8')
    const { output, findings } = migrate('src/Setup.vue', source, elementPlusStyles)
    expect(findings.map(item => item.name)).toEqual([
      'definePage', 'ref', 'ElMessage', 'ElButton', 'loading', 'computed', 'AddUserDialog', 'RouterLink', 'RouterView', 'focus',
    ])
    expect(output).toContain("import { shallowRef, ref, computed } from 'vue'")
    expect(output).toContain("import { definePage } from 'vue-router/experimental'")
    expect(output).toContain("import { ElMessage } from 'exact'")
    expect(output).toContain("import { ElButton, ElLoadingDirective as vLoading } from 'element-plus'")
    expect(output).toContain("import { RouterLink, RouterView } from 'vue-router'")
    expect(output).toContain("import AddUserDialog from '@ui/users/AddUserDialog.vue'")
    expect(findings.find(item => item.name === 'loading')).toMatchObject({ line: 12, column: 14 })
    const { descriptor } = parse(output)
    const script = compileScript(descriptor, { id: 'test' })
    const template = compileTemplate({
      source: descriptor.template!.content, filename: 'Setup.vue', id: 'test',
      compilerOptions: { bindingMetadata: script.bindings },
    })
    expect(template.errors).toEqual([])
    expect(template.ast?.components).toEqual([])
    expect(template.ast?.directives).toEqual([])
  })

  test('supports ignore options and category modes', () => {
    const source = '<template><el-button v-loading="true" /> <RouterLink /> {{ ref(1) }}</template>'
    const { findings } = migrate('src/Options.vue', source, {
      ignoreDirectives: ['loading'], ignoreComponents: ['router-link'], mode: { imports: 'off' },
    })
    expect(findings.map(item => item.name)).toEqual(['ElButton'])
  })

  test('never imports the same SFC recursively', () => {
    const file = 'src/components/users/AddUserDialog.vue'
    expect(migrate(file, '<template><add-user-dialog /></template>').findings).toEqual([])
    expect(migrate(file, '<template><AddUserDialog /></template>').findings).toEqual([])
  })

  test('adds setup to template-only TS and JS files, or populates an existing empty block', () => {
    const source = '<template><RouterView /></template>'
    expect(migrate('src/Only.vue', source).output)
      .toBe("<script setup lang=\"ts\">\nimport { RouterView } from 'vue-router'\n</script>\n\n" + source)
    const root = temporaryProject({ 'components.d.ts': "declare module 'vue' { interface GlobalComponents { RouterView: typeof import('vue-router').RouterView } }" })
    expect(migrate('Only.vue', source, { root }).output).toMatch(/^<script setup>\n/)
    expect(migrate('src/Only.vue', '<script setup></script>\n' + source).output.match(/<script setup>/g)).toHaveLength(1)
  })

  test('registers components and directives in Options API and reports bindings requiring manual work', () => {
    const { output, findings } = migrate('src/Options.vue', readFileSync(resolve(fixture, 'Options.vue'), 'utf8'), elementPlusStyles)
    expect(output).toContain('import { ElButton } from "element-plus";')
    expect(output).toContain('import { RouterView } from "vue-router";')
    expect(output).toContain('import vFocus from "@/directives/focus";')
    expect(output).toContain('    Other: {},\n    ElButton,\n    RouterView,\n')
    expect(output).toContain('directives: { loading: {}, focus: vFocus },')
    expect(findings.filter(item => !item.fixable).map(item => item.name)).toEqual(['useStore'])
    expect(migrate('src/Options.vue', '<script>export default {}</script>\n<template><ElButton v-loading /></template>', elementPlusStyles).output)
      .toContain('export default { components: { ElButton }, directives: { loading: vLoading } }')
    expect(migrate('src/Options.vue', '<script>export default { components: external, directives: external }</script>\n<template><ElButton v-loading /></template>', elementPlusStyles).findings)
      .toMatchObject([
        { name: 'ElButton', fixable: false, reason: expect.stringMatching(/Options API components registry/) },
        { name: 'loading', fixable: false, reason: expect.stringMatching(/Options API directives registry/) },
      ])
  })

  test('shares normal script bindings and deduplicates new imports between blocks', () => {
    const source = [
      '<script lang="ts">',
      'const computed = () => 42',
      'const x = ref(0)',
      "import RouterLink from './RouterLink.vue'",
      '</script>',
      '<script setup lang="ts">',
      'const y = computed() + ref(1).value',
      'defineProps<{ title: string }>()',
      '</script>',
      '<template><RouterLink />{{ computed() }} {{ ref(1) }}</template>',
    ].join('\n')
    const { output, findings } = migrate('src/Dual.vue', source)
    expect(findings.map(item => item.name)).toEqual(['ref'])
    expect(output.match(/import \{ ref \}/g)).toHaveLength(1)
  })

  test('promotes a type query if the template needs a runtime binding', () => {
    const { findings, output } = migrate('src/Mixed.vue',
      '<script setup lang="ts">\ntype Factory = typeof ref\n</script>\n<template>{{ ref(1) }}</template>')
    expect(findings).toMatchObject([{ name: 'ref', kind: 'import', fixable: true }])
    expect(output).toContain("import { ref } from 'vue'")
  })
})

test('shares a runtime component import with a script type query', () => {
  const root = temporaryProject({
    'auto-imports.d.ts': "declare global { const RouterLink: typeof import('vue-router').RouterLink } export {}",
    'components.d.ts': "declare module 'vue' { interface GlobalComponents { RouterLink: typeof import('vue-router').RouterLink } }",
  })
  const source = '<script setup lang="ts">\ntype Link = typeof RouterLink\n</script>\n<template><RouterLink /></template>'
  const { findings, output } = migrate('Link.vue', source, { root, externalStyles: ['vue-router'] })
  expect(findings).toMatchObject([{ kind: 'type', fixable: true }, { kind: 'component', fixable: true }])
  expect(output).toContain("import { RouterLink } from 'vue-router'")
  expect(output).not.toContain('import type')
  const existing = source.replace('type Link = typeof RouterLink', "import type { RouterLink } from 'vue-router'")
  const upgraded = migrate('Link.vue', existing, { root })
  expect(upgraded.findings).toMatchObject([{ kind: 'component', fixable: true }])
  expect(upgraded.findings[0].conflict).toBeUndefined()
  expect(upgraded.output).toContain("import { RouterLink } from 'vue-router'")
  expect(upgraded.output).not.toContain('import type')
})

test('handles TSX component references and Vue dynamic binding arguments', () => {
  const { findings } = migrate('src/render.tsx', 'const render = () => <ElMessage />')
  expect(findings.map(finding => finding.name)).toEqual(['ElMessage'])
  const source = '<template><div :[formatCount]="1" />{{ "_ctx.useStore" }}</template>'
  const { output } = migrate('src/Dynamic.vue', source)
  expect(output).toContain("import formatCount from '@/utils/format'")
  expect(output).not.toContain('import useStore')
})

test('does not mistake braces in import comments for an empty named declaration', () => {
  const source = "import /* {} from */ 'vue'\nref(1)"
  expect(migrate('src/source.ts', source).output)
    .toBe("import /* {} from */ 'vue'\nimport { ref } from 'vue'\nref(1)")
})

describe('Phase 1 review regressions', () => {
  test('discovers runtime-core and global component/directive augmentations', () => {
    const root = temporaryProject({
      'components.d.ts': [
        "declare module '@vue/runtime-core' { interface GlobalComponents { ElButton: typeof import('element-plus/es').ElButton } }",
        "declare global { interface GlobalDirectives { vLoading: typeof import('element-plus/es').ElLoadingDirective } }",
        "declare module 'unrelated' { interface GlobalComponents { Wrong: typeof import('unrelated').Wrong } }",
        'export {}',
      ].join('\n'),
    })
    const { findings } = migrate('View.vue', '<template><ElButton v-loading /><Wrong /></template>', { root })
    expect(findings).toMatchObject([
      { name: 'Wrong', fixable: false, reason: expect.stringContaining('missing from the registry') },
      { name: 'ElButton', suggestion: "import { ElButton } from 'element-plus'" },
      { name: 'loading', suggestion: "import { ElLoadingDirective as vLoading } from 'element-plus'" },
    ])
  })

  test('registers an imported Options API component without duplicating the import', () => {
    const source = '<script lang="ts">\nimport { ElButton } from "element-plus"\nexport default (defineComponent({}) as object)\n</script>\n<template><ElButton /></template>'
    const { output, findings } = migrate('src/Existing.vue', source, elementPlusStyles)
    expect(output).toContain('defineComponent({ components: { ElButton } })')
    expect(output.match(/import \{ ElButton \}/g)).toHaveLength(1)
    expect(findings).toMatchObject([{ suggestion: 'Register ElButton in components', fixable: true }])
  })

  test.each([
    "defineProps<{ formatCount: number }>()",
    "defineProps(['formatCount'])",
    "import type { External } from './external'\nwithDefaults(defineProps<External & { formatCount?: number }>(), { formatCount: 0 })",
    "import type { External } from './external'\ninterface Own extends External { formatCount?: number }\nconst props = withDefaults(defineProps<Own>(), {})",
  ])('respects template props exposed by %s', script => {
    const { findings } = migrate('src/Props.vue',
      '<script setup lang="ts">\n' + script + '\n</script>\n<template>{{ formatCount }} {{ ref(1) }}</template>')
    expect(findings.map(item => item.name)).toEqual(['ref'])
    expect(findings[0].fixable).toBe(!script.includes('from'))
  })

  test('imports a dynamic component from a template expression', () => {
    const { findings, output } = migrate('src/Dynamic.vue', '<template><component :is="ElButton" /></template>', elementPlusStyles)
    expect(findings).toMatchObject([{ category: 'components', name: 'ElButton', fixable: true }])
    expect(output).toContain("import { ElButton } from 'element-plus'")
  })

  test('inherits baseUrl across extends and prefers more specific configs', () => {
    const root = temporaryProject({
      'configs/base.json': '{"compilerOptions":{"baseUrl":"../src"}}',
      'configs/intermediate.json': '{"extends":"./base.json"}',
      'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./old/*"]}}}',
      'tsconfig.web.json': '{"extends":"./configs/intermediate.json","compilerOptions":{"paths":{"@/*":["./web/*"]}}}',
    })
    const project = new Project({ root })
    expect(project.resolveLocal('@/widget', root)).toBe(resolve(root, 'src/web/widget'))
    const explicit = new Project({ root, alias: { '@/': 'src/override/' } })
    expect(explicit.aliasFor(resolve(root, 'src/override/widgets.ts'), false)).toBe('@/widgets')
  })

  test('uses exact aliases for extensionless declaration specifiers', () => {
    const { output } = migrate('src/use.ts', 'ElMessage()')
    expect(output).toBe("import { ElMessage } from 'exact'\nElMessage()")
  })

  test('only treats the query target as a value namespace lookup inside typeof', () => {
    const source = 'type Result = typeof ref<VueRef.Bar>\n'
    const { findings, output } = migrate('src/Query.ts', source)
    expect(findings).toMatchObject([{ name: 'ref', fixable: true }, { name: 'VueRef', fixable: true }])
    expect(output).toContain("import type { ref, Ref as VueRef } from 'vue'")
  })

  test('puts promoted runtime imports in the normal block when shared across both scripts', () => {
    const source = '<script lang="ts">\nexport type RefFactory = typeof ref\n</script>\n<script setup lang="ts">\nconst count = ref(1)\n</script>\n<template>{{ count }}</template>'
    const { output } = migrate('src/Promotion.vue', source)
    expect(output).toContain("<script lang=\"ts\">\nimport { ref } from 'vue'\nexport type")
    expect(output.match(/import \{ ref \}/g)).toHaveLength(1)
  })

  test('recognizes same-file /index and JavaScript specifiers without files on disk', () => {
    const root = temporaryProject({
      '.unimport-items.json': JSON.stringify([
        { name: 'localIndex', from: './src/module' },
        { name: 'localJS', from: './src/local.js' },
      ]),
    })
    expect(migrate('src/module/index.ts', 'localIndex()', { root }).findings).toEqual([])
    expect(migrate('src/local.ts', 'localJS()', { root }).findings).toEqual([])
  })

  test.each([{ name: 'ref', as: '' }, { name: '*' }, { name: 'default' }])('rejects malformed dump aliases %#', item => {
    const root = temporaryProject({ '.unimport-items.json': JSON.stringify([{ from: 'vue', ...item }]) })
    expect(() => loadRegistry(new Project({ root }))).toThrow(/Invalid unimport item/)
  })

  test('uses existing setup indentation for its first import', () => {
    const source = '<script setup lang="ts">\n  const count = ref(0)\n</script>\n<template>{{ count }}</template>'
    expect(migrate('src/Indented.vue', source).output).toContain("\n  import { ref } from 'vue'\n  const count")
  })
})

test('keeps the runtime registry entry when a declaration also re-exports it as a type', () => {
  const root = temporaryProject({
    'auto-imports.d.ts': "declare global { const ApiError: typeof import('./errors').ApiError }\nexport type { ApiError } from './errors'",
  })
  const result = migrate('src/Use.ts', 'throw new ApiError()', { root })
  expect(result.findings).toMatchObject([{ kind: 'import', fixable: true }])
  expect(result.output).toContain("import { ApiError } from '../errors'")
})

test('does not treat inline import type qualifiers as implicit imports', () => {
  const source = "type A = import('vue').VueRef\ntype B = typeof import('vue').ref\ntype C = import('vue').VueRef.Foo"
  expect(migrate('src/Inline.ts', source).findings).toEqual([])
})

test.each([
  ['function demo() { const VueRef = 1; type T = VueRef; return VueRef }', 'VueRef', "import type { Ref as VueRef } from 'vue'"],
  ['function helper() { type ref = number; return ref(1) }', 'ref', "import { ref } from 'vue'"],
])('imports names shadowed only in the opposite inner namespace %#', (source, name, statement) => {
  const { findings, output } = migrate('src/Shadow.ts', source)
  expect(findings).toHaveLength(1)
  expect(findings[0]).toMatchObject({ name, fixable: true })
  expect(output).toBe(statement + '\n' + source)
})

test('leaves a real top-level opposite-namespace collision manual', () => {
  const source = 'type ref = number\nexport const value = ref(1)'
  const { findings, output } = migrate('src/Collision.ts', source)
  expect(findings).toMatchObject([{
    name: 'ref', fixable: false,
    reason: expect.stringContaining("A local type declaration 'ref' owns this name"),
    conflict: { kind: 'type-declaration', local: 'ref', alias: 'refType' },
  }])
  expect(output).toBe(source)
})

test('does not insert code outside a self-closing script setup tag', () => {
  const source = '<script setup lang="ts" />\n<template><ElButton v-loading />{{ ref(1) }}</template>'
  const { findings, output } = migrate('src/SelfClosing.vue', source)
  expect(findings.map(({ name, fixable, reason }) => [name, fixable, reason])).toEqual(
    ['ElButton', 'loading', 'ref'].map(name => [name, false, 'Expand the self-closing <script setup /> before adding imports.']),
  )
  expect(output).toBe(source)
})

describe('module resolution during migration', () => {
  test('keeps an importable suffix when a wildcard alias points at an index directory', () => {
    const root = temporaryProject({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, types: [], paths: { '@/*': ['./src/*'] } },
        include: ['src'],
      }),
      'src/index.ts': 'export const useRoot = () => 1',
      '.unimport-items.json': '[{"name":"useRoot","from":"./src/index.ts"}]',
    })
    const { output } = migrate('src/Entry.ts', 'export const value = useRoot()', { root, alias: { '@': 'src' } })
    expect(output).toContain("from '@/index'")
    writeFileSync(resolve(root, 'src/Entry.ts'), output)
    execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', resolve(root, 'tsconfig.json')])
  })

  test.each([
    ['dump via alias', { '.unimport-items.json': '[{"from":"./src/utils/index.ts","name":"utility"}]' }, { '@': 'src' }, '@/utils/index'],
    ['dump via relative path', { '.unimport-items.json': '[{"from":"./src/utils/index.ts","name":"utility"}]' }, {}, './utils/index'],
    ['declaration via alias', { 'src/auto-imports.d.ts': "declare global { const utility: typeof import('./utils/index').utility } export {}" }, { '@': 'src' }, '@/utils/index'],
    ['declaration via relative path', { 'src/auto-imports.d.ts': "declare global { const utility: typeof import('./utils/index').utility } export {}" }, {}, './utils/index'],
  ] as const)('keeps the index module with a sibling file for %s', (_, registryFiles, alias, expected) => {
    const root = temporaryProject({
      ...registryFiles,
      'src/utils.ts': 'export const sibling = utility()',
      'src/utils/index.ts': 'export const utility = () => "index"',
    })
    const { output } = migrate('src/utils.ts', 'export const sibling = utility()', { root, alias })
    expect(output).toContain("import { utility } from '" + expected + "'")
    const project = new Project({ root, alias })
    expect(project.sameFile(resolve(root, 'src/utils/index'), resolve(root, 'src/utils.ts'))).toBe(false)
    expect(project.sameFile(resolve(root, 'src/utils/index'), resolve(root, 'src/utils/index.ts'))).toBe(true)
  })

  test.each(['Foo.ts', 'Foo/index.ts'])('shortens %s when Foo.vue shares its basename', script => {
    const root = temporaryProject({
      ['src/' + script]: 'export const foo = 1',
      'src/Foo.vue': '<template><div /></template>',
    })
    const project = new Project({ root, alias: { '@': 'src' } })
    expect(project.aliasFor(resolve(root, 'src', script), false)).toBe('@/Foo')
  })

  test('leaves ambiguous TypeScript paths to manual resolution', () => {
    const root = temporaryProject({
      '.unimport-items.json': '[{"from":"./src/utils.ts","name":"util"},{"from":"./src/utils/index.ts","name":"nested"}]',
      'src/utils.ts': 'export const util = () => "ts"',
      'src/utils.js': 'export const util = () => "js"',
      'src/utils/index.ts': 'export const nested = () => "ts-index"',
      'src/utils/index.js': 'export const nested = () => "js-index"',
    })
    const source = 'util(); nested()'
    const { findings, output } = migrate('src/Use.ts', source, { root, alias: { '@': 'src' } })
    expect(output).toBe(source)
    expect(findings).toMatchObject([
      { fixable: false, suggestion: "import { util } from '@/utils.ts'" },
      { fixable: false, suggestion: "import { nested } from '@/utils/index.ts'" },
    ])
  })

  test('keeps the index when a package manifest or an extensionless file can take precedence', () => {
    const root = temporaryProject({
      'src/utils/package.json': '{"main":"./main.js"}',
      'src/utils/main.js': 'export const util = () => "main"',
      'src/utils/index.ts': 'export const util = () => "index"',
      'src/other': 'export const util = () => "file"',
    })
    const project = new Project({ root, alias: { '@': 'src' } })
    expect(project.aliasFor(resolve(root, 'src/utils/index.ts'), false)).toBe('@/utils/index')
    expect(project.aliasFor(resolve(root, 'src/other/index.ts'), false)).toBe('@/other/index')
  })
})

describe('imported SFC props', () => {
  test.each([
    ['relative', './types', {}],
    ['tsconfig alias', '@/types', { 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}},"include":["src/**/*"]}' }],
    ['referenced tsconfig alias', '@/types', {
      'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.app.json"}]}',
      'tsconfig.app.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}},"include":["src/**/*"]}',
    }],
  ] as const)('resolves %s before matching template names to the registry', (_, specifier, config) => {
    const root = temporaryProject({
      ...config,
      '.unimport-items.json': '[{"from":"vue","name":"ref"}]',
      'src/types.ts': 'export interface Props { ref: string }',
    })
    const source = '<script setup lang="ts">\nimport type { Props } from ' + JSON.stringify(specifier)
      + '\ndefineProps<Props>()\n</script>\n<template>{{ ref }}</template>'
    expect(migrate('src/Props.vue', source, { root }).findings).toEqual([])
  })

  test('leaves unresolved template imports, components and directives untouched', () => {
    const source = '<script setup lang="ts">\nimport type { Props } from "./missing-types"\ndefineProps<Props>()\n</script>'
      + '\n<template><ElButton v-loading />{{ ref }}</template>'
    const result = migrate('src/Unresolved.vue', source, elementPlusStyles)
    expect(result.findings.map(({ category, fixable, reason }) => [category, fixable, reason])).toEqual(
      ['components', 'directives', 'imports'].map(category => [category, false, expect.stringContaining('externally imported prop types')]),
    )
    expect(result.output).toBe(source)
    const withScriptUsage = source.replace('defineProps<Props>()', 'defineProps<Props>()\nconst total = computed(() => 1)')
    const mixed = migrate('src/Unresolved.vue', withScriptUsage, elementPlusStyles)
    expect(mixed.findings.find(item => item.name === 'computed')?.fixable).toBe(true)
    expect(mixed.output).toContain('import { computed } from "vue"')
    expect(mixed.output).not.toContain('import { ref }')
  })

  test('retains a script-confirmed type finding even if the same name is unresolved in the template', () => {
    const source = '<script setup lang="ts">\nimport type { Props } from "./missing-types"\ndefineProps<Props>()\n'
      + 'type Factory = typeof ref\n</script>\n<template>{{ ref }}</template>'
    const { output, findings } = migrate('src/MixedUnresolved.vue', source)
    expect(findings).toMatchObject([{ name: 'ref', fixable: true }, { name: 'ref', fixable: false }])
    expect(output).toContain('import type { ref } from "vue"')
  })

  test('reads the current external type after its props change', () => {
    const root = temporaryProject({
      '.unimport-items.json': '[{"from":"vue","name":"ref"}]',
      'src/types.ts': 'export interface Props { label: string }',
    })
    const source = '<script setup lang="ts">\nimport type { Props } from "./types"\ndefineProps<Props>()\n</script>'
      + '\n<template>{{ ref }}</template>'
    const project = new Project({ root })
    const registry = loadRegistry(project)
    expect(analyzeFile('src/Props.vue', source, project, registry).findings).toHaveLength(1)
    writeFileSync(resolve(root, 'src/types.ts'), 'export interface Props { ref: string }')
    expect(analyzeFile('src/Props.vue', source, project, registry).findings).toEqual([])
  })
})

describe('resolver styles', () => {
  test('blocks runtime components and directives until their styles are confirmed', () => {
    const source = '<template><ElButton v-loading v-spin /></template>'
    const blocked = migrate('src/Styles.vue', source)
    expect(blocked.output).toBe(source)
    expect(blocked.findings).toMatchObject([
      { name: 'ElButton', fixable: false, reason: expect.stringContaining('--external-styles element-plus') },
      { name: 'loading', fixable: false, reason: expect.stringContaining('resolver-injected styles') },
      { name: 'spin', fixable: false, reason: expect.stringContaining('--external-styles ant-design-vue') },
    ])
    const allowed = migrate('src/Styles.vue', source, { externalStyles: ['element-plus', 'ant-design-vue'] })
    expect(allowed.findings.every(finding => finding.fixable)).toBe(true)
    expect(allowed.output).toContain("import { ElButton, ElLoadingDirective as vLoading } from 'element-plus'")
    expect(allowed.output).toContain("import { vSpin } from 'ant-design-vue'")
  })

  test('guards package subpaths while preserving type-only findings and local overrides', () => {
    const root = temporaryProject({
      '.unimport-items.json': JSON.stringify([
        { name: 'FormInstance', from: 'element-plus', type: true },
        { name: 'ElMessage', from: './src/utils/message.ts' },
        { name: 'ElNotice', from: 'element-plus/es/components/notification' },
        { name: 'message', as: 'antMessage', from: 'ant-design-vue/es/message' },
      ]),
    })
    const { output, findings } = migrate('src/Entry.ts', 'type Form = FormInstance\nElMessage(); ElNotice(); antMessage()', { root, alias: { '@': 'src' } })
    expect(findings).toMatchObject([
      { name: 'FormInstance', fixable: true }, { name: 'ElMessage', fixable: true },
      { name: 'ElNotice', fixable: false }, { name: 'antMessage', fixable: false },
    ])
    expect(output).toContain("import type { FormInstance } from 'element-plus'")
    expect(output).toContain("import { ElMessage } from '@/utils/message'")
  })
})

test.each(['...localComponents', '[dynamicKey]: CustomBtn', 'get CustomBtn() { return Button }'])(
  'does not mutate a dynamic Options API components registry with %s', component => {
    const source = '<script>export default { components: { ' + component + ' } }</script>\n<template><ElButton /></template>'
    const { output, findings } = migrate('src/Options.vue', source, elementPlusStyles)
    expect(findings).toMatchObject([{ name: 'ElButton', fixable: false, reason: expect.stringMatching(/Options API components registry/) }])
    expect(output).toBe(source)
  },
)

test('auto-migrates local SFC components by default while still guarding unconfirmed third-party UI packages', () => {
  const root = temporaryProject({
    'components.d.ts': [
      "declare module 'vue' { interface GlobalComponents {",
      "  TheWidget: typeof import('./src/ui/Widget.vue').default",
      "  ThirdPartyCard: typeof import('some-ui-kit').ThirdPartyCard",
      '} }',
    ].join('\n'),
    'auto-imports.d.ts': "export {}; declare global { const TheWidget: typeof import('./src/ui/Widget.vue').default }",
  })
  const source = '<script setup>const widget = TheWidget</script><template><TheWidget /><ThirdPartyCard /></template>'
  const result = migrate('src/Host.vue', source, { root })
  expect(result.findings).toMatchObject([
    { category: 'imports', name: 'TheWidget', fixable: true },
    { category: 'components', name: 'TheWidget', fixable: true },
    { category: 'components', name: 'ThirdPartyCard', fixable: false, reason: expect.stringContaining('some-ui-kit') },
  ])
  expect(result.output).toContain("import TheWidget from './ui/Widget.vue'")
  expect(result.output).not.toContain("from 'some-ui-kit'")
  expect(migrate('src/Host.vue', source, { root, externalStyles: ['some-ui-kit'] }).output)
    .toContain("import { ThirdPartyCard } from 'some-ui-kit'")
})

test('auto-migrates Element Plus components and v-loading when full theme CSS or SCSS is imported', () => {
  const root = temporaryProject({
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['src/*'] } } }),
    'src/main.ts': "import '@/styles/element.scss'",
    'src/styles/element.scss': "@use 'element-plus/theme-chalk/src/index.scss' as *;",
    'src/components/PageHeader.vue': '<template><header /></template>',
    'components.d.ts': [
      "declare module 'vue' { interface GlobalComponents {",
      "  ElButton: typeof import('element-plus/es').ElButton",
      "  ElTable: typeof import('element-plus/es').ElTable",
      "  PageHeader: typeof import('./src/components/PageHeader.vue').default",
      '}',
      'interface GlobalDirectives {',
      "  vLoading: typeof import('element-plus/es').ElLoadingDirective",
      '} }',
    ].join('\n'),
  })
  const page = '<template><PageHeader /><el-table v-loading="busy"><el-button /></el-table></template>'
  const { findings, output } = migrate('src/pages/403.vue', page, { root })
  expect(findings.every(item => item.fixable)).toBe(true)
  expect(output).toContain('<script setup lang="ts">')
  expect(output).toContain("import PageHeader from '@/components/PageHeader.vue'")
  expect(output).toContain("import { ElTable, ElLoadingDirective as vLoading, ElButton } from 'element-plus'")
})

test('reports unresolved component tags and directives by default, respecting ignore lists and explicit opt-out', () => {
  const source = `<script setup>
import Known from './Known.vue'
</script>
<template><main><Transition><Known /></Transition><global-widget /><el-tree-select /><ElTreeSelect /><div v-permission /></main></template>`
  const defaultResult = migrate('src/Widget.vue', source)
  expect(defaultResult.findings).toMatchObject([
    { name: 'global-widget', line: 4, kind: 'component', fixable: false },
    { name: 'el-tree-select', line: 4, kind: 'component', fixable: false },
    { name: 'v-permission', line: 4, kind: 'directive', fixable: false },
  ])
  expect(defaultResult.output).toBe(source)
  const filtered = migrate('src/Widget.vue', source, { ignoreComponents: ['GlobalWidget'], ignoreDirectives: ['permission'] })
  expect(filtered.findings).toMatchObject([{ name: 'el-tree-select', line: 4, kind: 'component', fixable: false }])
  expect(migrate('src/Widget.vue', source, { reportUnknownComponents: false }).findings).toEqual([])
})

test('does not falsely report static global registrations, Vue built-ins, or self-recursive components as unresolved', () => {
  const root = temporaryProject({
    'components.d.ts': "declare module 'vue' { export interface GlobalComponents {} }",
    'src/main.ts': [
      "import { createApp } from 'vue'",
      "import { createRouter, createWebHistory } from 'vue-router'",
      'const app = createApp({})',
      "app.component('SingletonBanner', {})",
      "app.directive('track', {})",
      'app.use(createRouter({ history: createWebHistory(), routes: [] }))',
      "app.mount('#app')",
    ].join('\n'),
  })
  const source = [
    '<template>',
    '  <KeepAlive><Teleport to="body"><Suspense><RouterView /></Suspense></Teleport></KeepAlive>',
    '  <SingletonBanner v-track />',
    '  <AppShell />',
    '  <SingletonComponents />',
    '</template>',
  ].join('\n')
  const { findings } = migrate('src/AppShell.vue', source, { root })
  expect(findings).toMatchObject([
    { name: 'SingletonComponents', category: 'components', kind: 'component', fixable: false },
  ])
})

test('merges runtime specifiers into a default-only import without changing its style', () => {
  const source = 'import Vue /* keep */ from "vue";\r\nconst count: VueRef<number> = ref(1);'
  expect(migrate('src/Default.ts', source).output).toBe(
    'import Vue, { ref } /* keep */ from "vue";\r\nimport type { Ref as VueRef } from "vue";\r\nconst count: VueRef<number> = ref(1);',
  )
})

test('leaves attributed and namespace imports separate from new named imports', () => {
  const source = 'import Vue from "vue" with { type: "example" };\nimport * as allVue from "vue";\nref(1)'
  expect(migrate('src/Attributed.ts', source).output).toBe(source.replace('ref(1)', 'import { ref } from "vue";\nref(1)'))
})

test('deduplicates requests against each other and existing imports', () => {
  const project = new Project({ root })
  const analysis = analyzeFile('src/Duplicates.ts', "import { computed } from 'vue'\ncomputed(() => ref(1))", project, loadRegistry(project))
  const requests = analysis.scripts[0].requests
  requests.push({ ...requests[0] }, { from: 'vue', exportName: 'computed', local: 'computed', type: false })
  expect(applyFixes(analysis)).toBe("import { computed, ref } from 'vue'\ncomputed(() => ref(1))")
})

const longNames = ['alphaWithLongDescriptiveName', 'betaWithLongDescriptiveName', 'gammaWithLongDescriptiveName']
const longPackage = 'package-with-a-deliberately-long-name'
function wrappingProject(): string {
  return temporaryProject({
    'auto-imports.d.ts': 'export {}; declare global { ' + longNames.map(name =>
      `const ${name}: typeof import('${longPackage}').${name}`).join('; ') + ' }',
  })
}

test('wraps new named imports using surrounding quotes, semicolons, indentation and CRLF', () => {
  const root = wrappingProject()
  const source = '<script setup lang="ts">\r\n\timport { existing } from "another";\r\n\t' + longNames.map(name => name + '()').join('; ') + ';\r\n</script>'
  const { output } = migrate('src/Wrapped.vue', source, { root })
  const wrapped = ['\timport {', ...longNames.map(name => '\t\t' + name + ','), '\t} from "' + longPackage + '";'].join('\r\n')
  expect(output).toContain(wrapped)
  expect(output.replace(wrapped + '\r\n', '')).toBe(source)
})

test.each([true, false])('wraps existing named imports and preserves comments and trailing comma preference (%s)', trailing => {
  const root = wrappingProject()
  const source = `import { existing /* existing, } */${trailing ? ',' : ''} } from "${longPackage}";\n`
    + longNames.map(name => name + '()').join('\n')
  const { output } = migrate('src/Wrapped.ts', source, { root })
  const expected = ['import {', '  existing /* existing, } */,', ...longNames.map((name, index) =>
    '  ' + name + (trailing || index < longNames.length - 1 ? ',' : '')), `} from "${longPackage}";`].join('\n')
  expect(output).toBe(expected + '\n' + longNames.map(name => name + '()').join('\n'))
})

test('wraps additions to a default-only import with the file’s multiline import style', () => {
  const root = wrappingProject()
  const head = 'import {\n    existing\n} from "another";\n'
  const source = head + `import Default from "${longPackage}";\n` + longNames.map(name => name + '()').join('\n')
  const { output } = migrate('src/DefaultLong.ts', source, { root })
  expect(output).toBe(head + ['import Default, {', ...longNames.map((name, index) =>
    '    ' + name + (index < longNames.length - 1 ? ',' : '')), `} from "${longPackage}";`, ...longNames.map(name => name + '()')].join('\n'))
})

test('uses statement style for new imports in a script without existing imports', () => {
  const root = wrappingProject()
  const code = 'const label = "demo";\n' + longNames.map(name => name + '();').join('\n')
  const { output } = migrate('src/Style.ts', code, { root })
  expect(output).toBe(['import {', ...longNames.map(name => '  ' + name + ','), `} from "${longPackage}";`, code].join('\n'))
})

test.each([true, false])('detects only full theme styles reachable through a static app entry (HTML: %s)', html => {
  const root = temporaryProject({
    ...(html && { 'index.html': '<link rel="stylesheet" href="/src/styles/base.css"><script type="module" src="/src/main.ts"></script>' }),
    'src/main.ts': "import './App.vue'",
    'src/App.vue': '<template><div/></template><style lang="scss" src="./styles/element.scss"></style>',
    'src/styles/base.css': 'body { margin: 0 }',
    'src/styles/element.scss': "@forward 'palette';",
    'src/styles/_palette.scss': "@use 'element-plus/theme-chalk/src/index.scss' as *;",
    'src/styles/unused.scss': "@use 'ant-design-vue/dist/antd.less';",
  })
  expect([...new Project({ root }).detectedStylePackages()]).toEqual(['element-plus'])
})

test('an orphan full theme cannot make an Element Plus finding fixable', () => {
  const root = temporaryProject({
    'index.html': '<script type="module" src="/src/client.ts"></script>',
    'src/client.ts': 'export {}',
    'src/main.ts': "import './styles/unused-element.scss'",
    'src/styles/unused-element.scss': "@use 'element-plus/theme-chalk/src/index.scss';",
    'components.d.ts': "declare module 'vue' { interface GlobalComponents { ElButton: typeof import('element-plus').ElButton } }",
  })
  const source = '<template><ElButton /></template>'
  expect(migrate('src/App.vue', source, { root })).toMatchObject({
    output: source, findings: [{ fixable: false, reason: expect.stringContaining('--external-styles element-plus') }],
  })
  expect(migrate('src/App.vue', source, { root, externalStyles: ['element-plus'] }).output).toContain("import { ElButton } from 'element-plus'")
})

test.each([
  ["import { createApp as app } from 'vue'; import { createRouter as router } from 'vue-router'; app({}).use(router({})).mount('#app')", undefined],
  ["import { createSSRApp } from 'vue'; import router from './router'; const app = createSSRApp({}); app.use(router); export default app", "import { createRouter } from 'vue-router'; export default createRouter({})"],
  ["import * as Vue from 'vue'; import { router as installed } from './router'; Vue.createApp({}).use({}).use(installed).mount('#app')", "import { createRouter } from 'vue-router'; const router = createRouter({}); export { router }"],
  ["import { createApp } from 'vue'; import { createRouter } from 'vue-router'; const router = createRouter({}); const plugin = { install(app) { app.use(router) } }; createApp({}).use(plugin).mount('#app')", undefined],
])('recognizes RouterView when a Vue application installs a confirmed router', (main, router) => {
  const root = temporaryProject({ 'src/main.ts': main, ...(router && { 'src/router/index.ts': router }) })
  expect(migrate('src/Host.vue', '<template><RouterView /></template>', { root }).findings).toEqual([])
  expect([...new Project({ root }).globalRegistrations().components]).toEqual(['RouterLink', 'RouterView'])
})

test('reports RouterView when a router is unused and only axios calls use()', () => {
  const root = temporaryProject({
    'src/main.ts': "import axios from 'axios'; import { createRouter } from 'vue-router'; const router = createRouter({}); axios.interceptors.request.use(router)",
  })
  expect(migrate('src/Host.vue', '<template><RouterView /></template>', { root }).findings)
    .toMatchObject([{ name: 'RouterView', fixable: false }])
})

test.each([true, false])('requires theme coverage in each HTML app before fixing registered components (%s)', async bothCovered => {
  const root = temporaryProject({
    'index.html': '<link rel="stylesheet" href="/src/theme.scss"><script type="module" src="/src/main.ts"></script>',
    'admin.html': '<script type="module" src="/src/admin.ts"></script>',
    'about.html': '<h1>About</h1>',
    'src/main.ts': 'export {}',
    'src/admin.ts': bothCovered ? "import './theme.scss'" : 'export {}',
    'src/theme.scss': "@use 'element-plus/theme-chalk/src/index.scss';",
    'src/App.vue': '<template><ElButton /></template>',
    'components.d.ts': "declare module 'vue' { interface GlobalComponents { ElButton: typeof import('element-plus').ElButton } }",
  })
  expect(new Project({ root }).detectedStylePackages().has('element-plus')).toBe(bothCovered)
  const options = { root, mode: { imports: 'off' as const, directives: 'off' as const } }
  const session = await openSession(options)
  expect(check(session, { report: false }).report.findings).toMatchObject([{ name: 'ElButton', fixable: bothCovered }])
  const result = migrateSession(session, { dryRun: true })
  if (bothCovered) expect(result.changed).toEqual([resolve(root, 'src/App.vue')])
  else {
    expect(result.changed).toEqual([])
    expect(result.manual).toMatchObject([{ reason: expect.stringContaining('--external-styles element-plus') }])
    const confirmed = await openSession({ ...options, externalStyles: ['element-plus'] })
    expect(migrateSession(confirmed, { dryRun: true }).changed).toEqual([resolve(root, 'src/App.vue')])
  }
})

test.each([
  ['independent fallback scripts', { 'src/index.ts': 'export {}' }],
  ['unresolvable HTML entry', {
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'admin.html': '<script type="module" src="/src/missing.ts"></script>',
  }],
  ['static HTML only', { 'about.html': '<h1>About</h1>' }],
])('rejects theme coverage with %s', (_case, files) => {
  const root = temporaryProject({
    'src/main.ts': "import 'element-plus/theme-chalk/index.css'",
    ...files,
  } as Record<string, string>)
  expect(new Project({ root }).detectedStylePackages().has('element-plus')).toBe(false)
})

test('recognizes direct, chained and installed Vue registrations across source modules', () => {
  const root = temporaryProject({
    'src/main.ts': `
      import { createApp } from 'vue';
      import { createSSRApp as create } from 'vue';
      import { installFeatures, setupApp } from './features';
      const app = create({}).use(installFeatures).component('ChainedCard', {}).directive('chained', {});
      app.component('GlobalCard', {});
      app.directive('focus', {});
      app.use({ install(app) { app.component('PluginCard', {}); app.directive('plugin', {}) } });
      setupApp(app);
      app.mount('#app');
    `,
    'src/features.ts': `
      import { createRouter } from 'vue-router';
      const router = createRouter({});
      export const installFeatures = app => {
        app.component('FeatureCard', {});
        app.directive('feature', {});
        app.use(router);
      };
      export function setupApp(app) {
        app.component('HelperCard', {});
        app.directive('helper', {});
      }
    `,
  })
  const tags = '<GlobalCard v-focus/><ChainedCard v-chained/><PluginCard v-plugin/><FeatureCard v-feature/><HelperCard v-helper/><RouterView/>'
  expect(migrate('src/App.vue', '<template>' + tags + '</template>', { root }).findings).toEqual([])
  expect(new Project({ root }).globalRegistrations()).toMatchObject({
    components: new Set(['GlobalCard', 'ChainedCard', 'PluginCard', 'FeatureCard', 'HelperCard', 'RouterLink', 'RouterView']),
    directives: new Set(['focus', 'chained', 'plugin', 'feature', 'helper']),
  })
})

test('reports unregisterable receivers and helpers that never receive a verified Vue app', async () => {
  const root = temporaryProject({
    'components.d.ts': 'export {}',
    'src/App.vue': '<template><LegacyWidget v-legacy /><UnusedGlobal/><FakeHelper/><Reassigned/><GetterChain/></template>',
    'src/main.ts': `
      import { createApp } from 'vue';
      const registry = { component(n: string, v: unknown) {}, directive(n: string, v: unknown) {} };
      registry.component('LegacyWidget', {});
      registry.directive('legacy', {});
      function register(app) { app.component('UnusedGlobal', {}) }
      function fake(app) { app.component('FakeHelper', {}) }
      fake(registry);
      function replaced(app) { app = registry; app.component('Reassigned', {}); }
      const app = createApp({});
      replaced(app);
      app.component('OtherWidget').component('GetterChain', {});
    `,
  })
  const session = await openSession({ root, mode: { imports: 'off' } })
  const findings = check(session, { report: false }).report.findings
  expect(findings.map(item => item.name).sort()).toEqual(['FakeHelper', 'GetterChain', 'LegacyWidget', 'Reassigned', 'UnusedGlobal', 'v-legacy'])
  expect(findings.every(item => item.fixable === false)).toBe(true)
})

test.each([
  ['awaited bootstrap', 'async function bootstrap() { setup() }\nawait bootstrap()'],
  ['void bootstrap', 'async function bootstrap() { setup() }\nvoid bootstrap()'],
  ['promise continuation', 'async function bootstrap() { setup() }\nbootstrap().catch(console.error)'],
  ['arrow function', 'const init = () => { setup() }; init()'],
  ['async IIFE', '(async () => { setup() })()'],
])('finds Vue registrations through a top-level %s invocation', (_name, invocation) => {
  const root = temporaryProject({
    'src/main.ts': `
      import { createApp } from 'vue';
      import { createRouter } from 'vue-router';
      function setup() {
        const app = createApp({});
        app.use(createRouter({}));
        app.component('GlobalBadge', {});
        app.directive('focus', {});
        app.mount('#app');
      }
      ${invocation}
    `,
  })
  expect(new Project({ root }).globalRegistrations()).toEqual({
    components: new Set(['RouterLink', 'RouterView', 'GlobalBadge']), directives: new Set(['focus']),
  })
})

test('keeps Vue global registrations unresolved when startup is only exported or guarded', () => {
  const root = temporaryProject({
    'src/main.ts': `
      import { createApp } from 'vue';
      import { createRouter } from 'vue-router';
      export function neverCalled() {
        const app = createApp({});
        app.use(createRouter({}));
        app.component('NeverRegistered', {});
      }
      false && neverCalled();
      if (false) neverCalled();
      while (false) neverCalled();
    `,
  })
  const source = '<template><RouterView/><NeverRegistered/></template>'
  expect(migrate('src/App.vue', source, { root }).findings.map(item => item.name).sort()).toEqual(['NeverRegistered', 'RouterView'])
})

test('ignores unmounted app instances and registrations from detached modules', () => {
  const root = temporaryProject({
    'src/main.ts': `
      import { createApp } from 'vue';
      import App from './App.vue';
      const unusedApp = createApp(App);
      unusedApp.component('BaseLayout', {});
      createApp(App).mount('#app');
    `,
    'src/App.vue': '<template><BaseLayout/><DetachedWidget/></template>',
    'src/detached.ts': "import { createApp } from 'vue'; createApp({}).component('DetachedWidget', {}).mount('#detached')",
  })
  expect(migrate('src/App.vue', readFileSync(resolve(root, 'src/App.vue'), 'utf8'), { root }).findings.map(item => item.name))
    .toEqual(['BaseLayout', 'DetachedWidget'])
})

test.each(['separate HTML', 'shared entry', 'shared factory'])('scopes global registrations by App root with a %s', layout => {
  const root = temporaryProject({
    ...(layout === 'separate HTML' ? {
      'a.html': '<script type="module" src="/src/main-a.ts"></script>',
      'b.html': '<script type="module" src="/src/main-b.ts"></script>',
    } : { 'src/main.ts': layout === 'shared entry' ? "import './main-a'; import './main-b'" : `
      import { createApp } from 'vue';
      import A from './AppA.vue';
      import B from './AppB.vue';
      function create(root) { return createApp(root) }
      create(A).component('GlobalWidget', {}).mount('#a');
      create(B).mount('#b');
    ` }),
    'src/main-a.ts': "import { createApp } from 'vue'; import App from './AppA.vue'; createApp(App).component('GlobalWidget', {}).mount('#a')",
    'src/main-b.ts': "import { createApp } from 'vue'; import App from './AppB.vue'; createApp(App).mount('#b')",
    'src/AppA.vue': "<script setup>import Shared from './Shared.vue'</script><template><GlobalWidget/><Shared/></template>",
    'src/AppB.vue': "<script setup>import Shared from './Shared.vue'</script><template><GlobalWidget/><Shared/></template>",
    'src/Shared.vue': '<template><GlobalWidget/></template>',
  })
  const checkFile = (path: string) => migrate(path, readFileSync(resolve(root, path), 'utf8'), { root }).findings.map(item => item.name)
  expect(checkFile('src/AppA.vue')).toEqual([])
  expect(checkFile('src/AppB.vue')).toEqual(['GlobalWidget'])
  expect(checkFile('src/Shared.vue')).toEqual(['GlobalWidget'])
  expect(new Project({ root }).globalRegistrations(resolve(root, 'src/orphan.vue')).components.size).toBe(0)
})

test('uses a returned SSR entry app while ignoring an exported helper that mutates a mounted app', () => {
  const root = temporaryProject({
    'src/main.ts': `
      import { createApp, createSSRApp } from 'vue';
      import App from './App.vue';
      import Server from './Server.vue';
      const app = createApp(App);
      app.mount('#app');
      export function unused() { app.component('Unused', {}); return app }
      export default () => createSSRApp(Server).component('ServerWidget', {})
    `,
    'src/App.vue': '<template><Unused/></template>',
    'src/Server.vue': '<template><ServerWidget/></template>',
  })
  expect(new Project({ root }).globalRegistrations(resolve(root, 'src/App.vue')).components.size).toBe(0)
  expect(new Project({ root }).globalRegistrations(resolve(root, 'src/Server.vue')).components).toEqual(new Set(['ServerWidget']))
})

describe('Phase P1 codemod gaps', () => {
  const tsconfig = '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}'
  const typecheckVerbatim = (dir: string) => execFileSync(process.execPath, [
    resolve('node_modules/typescript/bin/tsc'), '--ignoreConfig', '--noEmit', '--strict', '--skipLibCheck',
    '--verbatimModuleSyntax', '--module', 'ESNext', '--moduleResolution', 'Bundler',
    '--target', 'ES2022', 'main.ts',
  ], { cwd: dir, stdio: 'pipe', timeout: 120_000 })

  function typeImportProject(files: Record<string, string> = {}): string {
    return temporaryProject({
      'tsconfig.json': tsconfig,
      'components.d.ts': [
        "declare module 'vue' {",
        '  interface GlobalComponents {',
        "    BaseImageView: typeof import('@/components/common/BaseImageView.vue').default",
        "    BaseVideoView: typeof import('@/components/common/BaseVideoView.vue').default",
        '  }',
        '}',
      ].join('\n'),
      'src/components/common/BaseImageView.vue': '<template><div /></template>',
      'src/components/common/BaseVideoView.vue': '<template><div /></template>',
      ...files,
    })
  }

  function barrelProject(files: Record<string, string> = {}): string {
    return temporaryProject({
      'tsconfig.json': tsconfig,
      'components.d.ts': [
        "declare module 'vue' {",
        '  interface GlobalComponents {',
        "    BaseImageView: typeof import('@/components/common/components').BaseImageView",
        "    XhsCoverResultItem: typeof import('@/components/common/components').XhsCoverResultItem",
        '  }',
        '}',
      ].join('\n'),
      'src/components/common/components.ts': [
        'export const BaseImageView = {}',
        'export const XhsCoverResultItem = {}',
        'export const OtherValue = 1',
        'export type OtherType = { id: number }',
      ].join('\n'),
      ...files,
    })
  }

  test('promotes default type imports for sibling template components', () => {
    const root = typeImportProject()
    const source = [
      '<script setup lang="ts">',
      "import type BaseImageView from './BaseImageView.vue'",
      "import type BaseVideoView from './BaseVideoView.vue'",
      '</script>',
      '<template><BaseImageView /><BaseVideoView /></template>',
    ].join('\n')
    const { findings, output } = migrate('src/components/common/Probe.vue', source, { root })
    expect(findings).toMatchObject([
      { name: 'BaseImageView', kind: 'component', fixable: true },
      { name: 'BaseVideoView', kind: 'component', fixable: true },
    ])
    expect(findings.every(finding => finding.conflict === undefined)).toBe(true)
    expect(output).toContain("import BaseImageView from './BaseImageView.vue'")
    expect(output).toContain("import BaseVideoView from './BaseVideoView.vue'")
    expect(output).not.toContain('import type')
    expect(migrate('src/components/common/Probe.vue', output, { root }).findings).toEqual([])
  })

  test('promotes a same-source type import used by a runtime script value', () => {
    const source = "import type { ref } from 'vue'\nconst count = ref(1)"
    const { findings, output } = migrate('src/counter.ts', source)
    expect(findings).toMatchObject([{ name: 'ref', kind: 'import', fixable: true }])
    expect(output).toBe("import { ref } from 'vue'\nconst count = ref(1)")

    const mixed = "import type { ref, Ref } from 'vue'\nconst count: Ref<number> = ref(1)"
    expect(migrate('src/mixed.ts', mixed).output).toBe("import { ref, type Ref } from 'vue'\nconst count: Ref<number> = ref(1)")
  })

  test('upgrades an Options API type import and registers the component', () => {
    const root = typeImportProject()
    const source = [
      '<script lang="ts">',
      "import type BaseImageView from './BaseImageView.vue'",
      'export default {}',
      '</script>',
      '<template><BaseImageView /></template>',
    ].join('\n')
    const { findings, output } = migrate('src/components/common/Probe.vue', source, { root })
    expect(findings).toMatchObject([{ name: 'BaseImageView', fixable: true }])
    expect(output).toContain("import BaseImageView from './BaseImageView.vue'")
    expect(output).toContain('components: { BaseImageView }')
    expect(migrate('src/components/common/Probe.vue', output, { root }).findings).toEqual([])
  })

  test('promotes a single named type import through an alias while keeping the relative source', () => {
    const root = barrelProject()
    const source = [
      '<script setup lang="ts">',
      "import type { XhsCoverResultItem } from './components'",
      '</script>',
      '<template><XhsCoverResultItem /></template>',
    ].join('\n')
    const { findings, output } = migrate('src/components/common/Probe.vue', source, { root })
    expect(findings).toMatchObject([{ name: 'XhsCoverResultItem', fixable: true }])
    expect(output).toContain("import { XhsCoverResultItem } from './components'")
    expect(migrate('src/components/common/Probe.vue', output, { root }).findings).toEqual([])
  })

  test('keeps unrelated specifiers type-only in a mixed type import', () => {
    const root = barrelProject()
    const source = [
      '<script setup lang="ts">',
      "import type { BaseImageView, OtherType } from './components'",
      'export type Shape = OtherType',
      '</script>',
      '<template><BaseImageView /></template>',
    ].join('\n')
    const { findings, output } = migrate('src/components/common/Probe.vue', source, { root })
    expect(findings).toMatchObject([{ name: 'BaseImageView', fixable: true }])
    expect(output).toContain("import { BaseImageView, type OtherType } from './components'")
    expect(output.match(/import \{/g)).toHaveLength(1)
    expect(migrate('src/components/common/Probe.vue', output, { root }).findings).toEqual([])

    const script = /<script setup lang="ts">\n([\s\S]*?)<\/script>/.exec(output)![1]
    const dir = temporaryProject({
      'main.ts': script + '\nexport const component = BaseImageView\nexport type View = typeof component',
      'components.ts': 'export const BaseImageView = {}\nexport type OtherType = { id: number }',
    })
    execFileSync(process.execPath, [
      resolve('node_modules/typescript/bin/tsc'), '--ignoreConfig', '--noEmit', '--strict', '--skipLibCheck',
      '--verbatimModuleSyntax', '--module', 'ESNext', '--moduleResolution', 'Bundler',
      '--target', 'ES2022', 'main.ts',
    ], { cwd: dir, stdio: 'pipe', timeout: 120_000 })
  }, 120_000)

  test('drops an inline type modifier only from the specifier that needs a value', () => {
    const root = barrelProject()
    const source = [
      '<script setup lang="ts">',
      "import { type BaseImageView, OtherValue } from './components'",
      '</script>',
      '<template><BaseImageView />{{ OtherValue }}</template>',
    ].join('\n')
    const { output } = migrate('src/components/common/Probe.vue', source, { root })
    expect(output).toContain("import { BaseImageView, OtherValue } from './components'")
    expect(output).not.toContain('type BaseImageView')
    expect(migrate('src/components/common/Probe.vue', output, { root }).findings).toEqual([])
  })

  function conflictProject(files: Record<string, string> = {}): string {
    return temporaryProject({
      'tsconfig.json': tsconfig,
      'components.d.ts': [
        "declare module 'vue' {",
        '  interface GlobalComponents {',
        "    CreativeCanvasNode: typeof import('@/components/CreativeCanvasNode.vue').default",
        "    LiveCutContentScore: typeof import('@/components/LiveCutContentScore.vue').default",
        "    ImageGenerationInput: typeof import('@/components/ImageGenerationInput.vue').default",
        '  }',
        '}',
      ].join('\n'),
      'src/components/CreativeCanvasNode.vue': '<template><div /></template>',
      'src/components/LiveCutContentScore.vue': '<template><div /></template>',
      'src/components/ImageGenerationInput.vue': '<template><div /></template>',
      'src/types.ts': 'export interface CreativeCanvasNode { id: number }\nexport interface ImageGenerationInput { value: string }',
      ...files,
    })
  }

  test('reports a type import from another module as a structured conflict', () => {
    const root = conflictProject()
    const source = [
      '<script setup lang="ts">',
      "import type { CreativeCanvasNode } from '../types'",
      'const node: CreativeCanvasNode = { id: 1 }',
      '</script>',
      '<template><CreativeCanvasNode :node="node" /></template>',
    ].join('\n')
    const { findings, output } = migrate('src/pages/Canvas.vue', source, { root })
    expect(findings).toMatchObject([{
      name: 'CreativeCanvasNode', fixable: false,
      conflict: { kind: 'type-import', local: 'CreativeCanvasNode', from: '../types', sameModule: false, alias: 'CreativeCanvasNodeType' },
    }])
    expect(findings[0].reason).toContain('import type { CreativeCanvasNode as CreativeCanvasNodeType } from \'../types\'')
    expect(findings[0].suggestion).toContain("import CreativeCanvasNode from '@/components/CreativeCanvasNode.vue'")
    expect(output).toBe(source)
  })

  test('reports a local type declaration as a structured conflict', () => {
    const root = conflictProject()
    const source = [
      '<script setup lang="ts">',
      'interface LiveCutContentScore { score: number }',
      '</script>',
      '<template><LiveCutContentScore /></template>',
    ].join('\n')
    const { findings, output } = migrate('src/pages/Live.vue', source, { root })
    expect(findings).toMatchObject([{
      name: 'LiveCutContentScore', fixable: false,
      conflict: { kind: 'type-declaration', local: 'LiveCutContentScore', alias: 'LiveCutContentScoreType' },
    }])
    expect(findings[0].reason).toContain('LiveCutContentScoreType')
    expect(output).toBe(source)
  })

  test('reports a default type import from another module as a structured conflict', () => {
    const root = conflictProject()
    const source = [
      '<script setup lang="ts">',
      "import type ImageGenerationInput from '../types'",
      '</script>',
      '<template><ImageGenerationInput /></template>',
    ].join('\n')
    const { findings } = migrate('src/pages/Detail.vue', source, { root })
    expect(findings).toMatchObject([{
      name: 'ImageGenerationInput', fixable: false,
      conflict: { kind: 'type-import', from: '../types', alias: 'ImageGenerationInputType' },
    }])
  })

  function elementPlusProject(options: { global?: string; manifest?: string; componentsDts?: string } = {}): string {
    return temporaryProject({
      'package.json': options.manifest ?? '{"dependencies":{"element-plus":"^2.11.0"}}',
      'components.d.ts': options.componentsDts
        ?? "declare module 'vue' { interface GlobalComponents { ElButton: typeof import('element-plus/es').ElButton } }",
      'node_modules/element-plus/package.json': '{"name":"element-plus","version":"0.0.0","types":"es/index.d.ts"}',
      ...options.global === undefined ? {} : { 'node_modules/element-plus/global.d.ts': options.global },
      'node_modules/element-plus/es/index.d.ts': "export * from 'element-plus/es/components'\nexport declare const version: string",
      'node_modules/element-plus/es/components/index.d.ts': "export * from './tree-select'\nexport * from './tree'\nexport * from './option-group'",
      'node_modules/element-plus/es/components/tree-select/index.d.ts': 'export declare const ElTreeSelect: SFCWithInstall<unknown>',
      'node_modules/element-plus/es/components/tree/index.d.ts': 'export declare const ElTree: SFCWithInstall<unknown>',
      'node_modules/element-plus/es/components/option-group/index.d.ts': 'export declare const ElOptionGroup: SFCWithInstall<unknown>',
    })
  }

  test('resolves Element Plus components missing from components.d.ts from verified package augmentations', () => {
    const root = elementPlusProject({
      global: [
        "declare module 'vue' {",
        '  export interface GlobalComponents {',
        "    ElTreeSelect: typeof import('element-plus')['ElTreeSelect']",
        "    ElTree: typeof import('element-plus')['ElTree']",
        "    ElOptionGroup: typeof import('element-plus')['ElOptionGroup']",
        '  }',
        '}',
      ].join('\n'),
    })
    const registry = loadRegistry(new Project({ root }))
    expect(registry.components.get('ElTreeSelect')).toMatchObject({ from: 'element-plus', exportName: 'ElTreeSelect' })
    expect(registry.components.get('el-option-group')).toMatchObject({ exportName: 'ElOptionGroup' })

    const sources = {
      'src/UploadToLibrary.vue': '<template><ElTreeSelect /></template>',
      'src/TaxonomiesCategoryTreeSelect.vue': '<template><ElTreeSelect /></template>',
      'src/TreePopover.vue': '<template><ElTree /></template>',
      'src/TaxonomiesLabelSelect.vue': '<template><ElOptionGroup /></template>',
    }
    for (const [file, source] of Object.entries(sources)) {
      const name = /<([A-Z]\w+)/.exec(source)![1]
      const gated = migrate(file, source, { root })
      expect(gated.findings).toMatchObject([{ name, fixable: false, reason: expect.stringContaining('--external-styles element-plus') }])
      expect(gated.output).toBe(source)
      const allowed = migrate(file, source, { root, externalStyles: ['element-plus'] })
      expect(allowed.findings).toMatchObject([{ name, fixable: true }])
      expect(allowed.output).toContain(`import { ${name} } from 'element-plus'`)
      expect(migrate(file, allowed.output, { root, externalStyles: ['element-plus'] }).findings).toEqual([])
    }
  })

  test('verifies Element Plus names against the installed package export graph', () => {
    const root = elementPlusProject()
    const registry = loadRegistry(new Project({ root }))
    expect([...registry.components.keys()]).toEqual(expect.arrayContaining([
      'ElTreeSelect', 'ElTree', 'ElOptionGroup', 'el-tree-select', 'el-tree', 'el-option-group',
    ]))
    expect(registry.components.has('version')).toBe(false)

    const missing = migrate('src/Unknown.vue', '<template><ElMissing /></template>', { root })
    expect(missing.findings).toMatchObject([{ name: 'ElMissing', fixable: false, reason: expect.stringContaining('missing from the registry') }])
  })

  test('accepts an ElementPlusResolver configuration as project evidence', () => {
    const root = elementPlusProject({
      manifest: '{"dependencies":{"vue":"^3.0.0"}}',
      componentsDts: "declare module 'vue' { interface GlobalComponents { Panel: typeof import('./src/Panel.vue').default } }",
    })
    mkdirSync(resolve(root, 'src'), { recursive: true })
    writeFileSync(resolve(root, 'src/Panel.vue'), '<template><div /></template>')
    writeFileSync(resolve(root, 'vite.config.ts'), [
      "import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'",
      'export default { plugins: [ElementPlusResolver()] }',
    ].join('\n'))
    expect(loadRegistry(new Project({ root })).components.has('ElTreeSelect')).toBe(true)
  })

  function rewriteProject(): string {
    return temporaryProject({
      'tsconfig.json': tsconfig,
      'components.d.ts': [
        "declare module 'vue' {",
        '  interface GlobalComponents {',
        "    AnotherLongComponentName: typeof import('@/components/common/components').AnotherLongComponentName",
        "    VeryLongComponentNameOne: typeof import('@/components/common/components').VeryLongComponentNameOne",
        "    VeryLongComponentNameTwo: typeof import('@/components/common/components').VeryLongComponentNameTwo",
        '  }',
        '}',
      ].join('\n'),
      'src/components/common/components.ts': [
        'export const AnotherLongComponentName = {}',
        'export const VeryLongComponentNameOne = {}',
        'export const VeryLongComponentNameTwo = {}',
        'export type SomeOtherTypeLongName = { id: number }',
      ].join('\n'),
    })
  }

  test('keeps a new type import separate when promoting a type declaration', () => {
    const source = "import type { ref } from 'vue'\nconst count = ref(1)\ntype R = VueRef<number>"
    const { findings, output } = migrate('src/promote.ts', source)
    expect(findings).toMatchObject([{ name: 'ref', fixable: true }, { name: 'VueRef', fixable: true }])
    expect(output).toBe("import { ref } from 'vue'\nimport type { Ref as VueRef } from 'vue'\nconst count = ref(1)\ntype R = VueRef<number>")
    expect(output).not.toContain('{ ref, Ref as VueRef }')

    const dir = temporaryProject({ 'main.ts': output + '\nexport type Result = VueRef<number>' })
    typecheckVerbatim(dir)
  }, 120_000)

  test('preserves an inline type drop when a long import is reflowed', () => {
    const root = rewriteProject()
    const source = [
      '<script setup lang="ts">',
      "import { type VeryLongComponentNameOne, AnotherLongComponentName } from '@/components/common/components'",
      '</script>',
      '<template><VeryLongComponentNameOne /><VeryLongComponentNameTwo /></template>',
    ].join('\n')
    const { output } = migrate('src/components/common/Probe.vue', source, { root })
    expect(output).toMatch(/import \{\n  VeryLongComponentNameOne,/)
    expect(output).not.toContain('type VeryLongComponentNameOne')
    expect(output).toContain('VeryLongComponentNameTwo')
  })

  test('preserves kept inline type specifiers when a long import is reflowed', () => {
    const root = rewriteProject()
    const source = [
      '<script setup lang="ts">',
      "import type { VeryLongComponentNameOne, SomeOtherTypeLongName } from '@/components/common/components'",
      'export type Shape = SomeOtherTypeLongName',
      '</script>',
      '<template><VeryLongComponentNameOne /><VeryLongComponentNameTwo /></template>',
    ].join('\n')
    const { output } = migrate('src/components/common/Probe.vue', source, { root })
    expect(output).toMatch(/import \{\n  VeryLongComponentNameOne,\n  type SomeOtherTypeLongName,/)
    expect(output).not.toMatch(/import \{\n  VeryLongComponentNameOne,\n  SomeOtherTypeLongName/)

    const script = /<script setup lang="ts">\n([\s\S]*?)<\/script>/.exec(output)![1]
    const dir = temporaryProject({
      'main.ts': script.replaceAll('@/components/common/components', './components'),
      'components.ts': [
        'export const VeryLongComponentNameOne = {}',
        'export const VeryLongComponentNameTwo = {}',
        'export type SomeOtherTypeLongName = { id: number }',
      ].join('\n'),
    })
    typecheckVerbatim(dir)
  }, 120_000)

  test('keeps a blocked specifier type-only when a sibling specifier is promoted', () => {
    const root = temporaryProject({
      'auto-imports.d.ts': "export {}\ndeclare global { const useWidget: typeof import('some-ui-kit').useWidget }",
      'components.d.ts': "declare module 'vue' { interface GlobalComponents { ThirdPartyCard: typeof import('some-ui-kit').ThirdPartyCard } }",
    })
    const source = [
      '<script setup lang="ts">',
      "import type { ThirdPartyCard, useWidget } from 'some-ui-kit'",
      'useWidget()',
      '</script>',
      '<template><ThirdPartyCard /></template>',
    ].join('\n')
    const { findings, output } = migrate('src/Widget.vue', source, { root })
    expect(findings).toMatchObject([
      { name: 'useWidget', fixable: true },
      { name: 'ThirdPartyCard', fixable: false, reason: expect.stringContaining('--external-styles some-ui-kit') },
    ])
    expect(findings[1].conflict).toBeUndefined()
    expect(output).toBe([
      '<script setup lang="ts">',
      "import { type ThirdPartyCard, useWidget } from 'some-ui-kit'",
      'useWidget()',
      '</script>',
      '<template><ThirdPartyCard /></template>',
    ].join('\n'))

    const allowed = migrate('src/Widget.vue', source, { root, externalStyles: ['some-ui-kit'] })
    expect(allowed.findings.every(finding => finding.fixable)).toBe(true)
    expect(allowed.output).toContain("import { ThirdPartyCard, useWidget } from 'some-ui-kit'")
  })

  test('keeps package subpaths distinct when promoting and reusing imports', () => {
    const root = temporaryProject({
      'tsconfig.json': tsconfig,
      'auto-imports.d.ts': "export {}\ndeclare global { const definePage: typeof import('vue-router/experimental').definePage }",
      'components.d.ts': "declare module 'vue' { interface GlobalComponents { RouterLink: typeof import('vue-router').RouterLink } }",
    })
    const promoteSource = "import type { definePage } from 'vue-router'\ndefinePage()"
    const promoted = migrate('src/routes.ts', promoteSource, { root })
    expect(promoted.findings).toMatchObject([{
      name: 'definePage', fixable: false,
      conflict: { kind: 'type-import', from: 'vue-router', sameModule: false },
    }])
    expect(promoted.output).toBe(promoteSource)

    const reuseSource = [
      '<script lang="ts">',
      "import { RouterLink } from 'vue-router/experimental'",
      'export default {}',
      '</script>',
      '<template><RouterLink /></template>',
    ].join('\n')
    const reused = migrate('src/Link.vue', reuseSource, { root })
    expect(reused.findings).toMatchObject([{
      name: 'RouterLink', fixable: false,
      conflict: { kind: 'value-binding', from: 'vue-router/experimental' },
    }])
    expect(reused.findings[0].reason).toContain('Resolve the name clash')
    expect(reused.output).toBe(reuseSource)
  })

  test('normalizes configured package subpaths when comparing import sources', () => {
    const source = [
      '<script setup lang="ts">',
      'import type { ElButton } from "element-plus/es"',
      '</script>',
      '<template><ElButton /></template>',
    ].join('\n')
    const { output } = migrate('src/El.vue', source, { externalStyles: ['element-plus'] })
    expect(output).toContain('import { ElButton } from "element-plus/es"')
    expect(output).not.toContain('import type')
  })

  test('explains a same-source type import that imports a different name', () => {
    const root = barrelProject()
    const source = [
      '<script setup lang="ts">',
      "import type { OtherType as BaseImageView } from './components'",
      '</script>',
      '<template><BaseImageView /></template>',
    ].join('\n')
    const { findings, output } = migrate('src/components/common/Probe.vue', source, { root })
    expect(findings).toMatchObject([{
      name: 'BaseImageView', fixable: false,
      conflict: { kind: 'type-import', from: './components', sameModule: true, alias: 'BaseImageViewType' },
    }])
    expect(findings[0].reason).toContain("brings in 'OtherType'")
    expect(findings[0].reason).toContain('BaseImageViewType')
    expect(output).toBe(source)
  })

  test('treats declared submodule paths as repository owners for import paths', () => {
    const root = temporaryProject({
      '.gitmodules': '[submodule "commons"]\n  path = src/commons\n',
      'tsconfig.json': tsconfig,
      'src/commons/menus/a.ts': 'export const a = 1',
      'src/commons/menus/b.ts': 'export const b = 2',
      'src/host.ts': 'export const host = 1',
    })
    const project = new Project({ root })
    expect(project.repositoryRoot(resolve(root, 'src/commons/menus/b.ts'))).toBe(resolve(root, 'src/commons'))
    expect(project.aliasFor(resolve(root, 'src/commons/menus/a.ts'), false, resolve(root, 'src/commons/menus/b.ts'))).toBe('./a')
    expect(project.crossRepositoryImport(resolve(root, 'src/commons/menus/b.ts'), resolve(root, 'src/host.ts'))).toBe(true)
    expect(project.crossRepositoryImport(resolve(root, 'src/host.ts'), resolve(root, 'src/commons/menus/a.ts'))).toBe(false)
  })

  test('does not invent Element Plus entries without project or registry evidence', () => {
    const root = elementPlusProject({
      manifest: '{"dependencies":{"vue":"^3.0.0"}}',
      componentsDts: "declare module 'vue' { interface GlobalComponents { Panel: typeof import('./src/Panel.vue').default } }",
    })
    mkdirSync(resolve(root, 'src'), { recursive: true })
    writeFileSync(resolve(root, 'src/Panel.vue'), '<template><div /></template>')
    expect(loadRegistry(new Project({ root })).components.has('ElTreeSelect')).toBe(false)
  })
})
