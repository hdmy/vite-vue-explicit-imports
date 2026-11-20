import { readFileSync, statSync } from 'node:fs'
import { parse } from '@vue/compiler-sfc'
import { parseSync } from 'oxc-parser'
import type { Node } from 'oxc-parser'
import { walk } from 'oxc-walker'
import { basename, dirname, isAbsolute, relative, resolve } from 'pathe'
import picomatch from 'picomatch'
import { globSync } from 'tinyglobby'
import { findViteConfig, findVitestConfigs, GENERATED_EXCLUDE, isFile, Project, TEST_PATHS } from './project'
import { loadRegistry, staticName } from './registry'
import type { Registry } from './registry'
import type { ExplicitImportsOptions } from './types'

export interface AuditOptions extends ExplicitImportsOptions {
  config?: string
}

export type AuditKind = 'global-mock' | 'global-component' | 'git-submodule' | 'vitest-auto-import' | 'vitest-virtual-module'

export interface AuditFinding {
  kind: AuditKind
  file: string
  line: number
  column: number
  name: string
  message: string
}

export interface AuditReport {
  root: string
  sources: Registry['sources']
  findings: AuditFinding[]
  summary: {
    total: number
    testFiles: number
    byKind: Record<AuditKind, number>
    globalMocks: { files: number; calls: number; symbols: { name: string; calls: number }[] }
  }
}

function stringValue(node: Node | null | undefined): string | undefined {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined
}

function member(node: Node): string | undefined {
  if (node.type === 'MemberExpression') return node.computed ? stringValue(node.property) : staticName(node.property)
}

function sourceOf(node: Node): string | undefined {
  if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
    if (node.type === 'ImportDeclaration' && node.specifiers.length
      && node.specifiers.every(spec => spec.type === 'ImportSpecifier' && spec.importKind === 'type')) return
    if (node.type === 'ExportNamedDeclaration' && node.specifiers.length
      && node.specifiers.every(spec => spec.exportKind === 'type')) return
    if ((node.type === 'ImportDeclaration' ? node.importKind : node.exportKind) !== 'type') return stringValue(node.source)
  }
  if (node.type === 'ImportExpression') return stringValue(node.source)
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
    return stringValue(node.arguments[0])
  }
}

function isVirtual(source: string): boolean {
  return source.startsWith('virtual:') || source === 'vue-router/auto-routes' || source === 'vue-router/auto'
    || source === '~pages' || source.startsWith('~pages/')
}

function testRisks(node: Node, registry: Registry, add: AddFinding): void {
  let name: string | undefined
  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
    && node.callee.object.type === 'Identifier' && node.callee.object.name === 'vi' && member(node.callee) === 'stubGlobal') {
    name = stringValue(node.arguments[0])
  }
  if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left.type === 'MemberExpression'
    && node.left.object.type === 'Identifier' && node.left.object.name === 'globalThis') {
    name = member(node.left)
  }
  if (name) {
    const entry = registry.imports.get(name)
    if ((entry && !entry.type) || registry.components.has(name)) {
      add('global-mock', name, node.start, 'Replace the global mock with vi.mock(...) for the imported module.')
    }
  }

  if (node.type !== 'Property' || node.kind !== 'init' || propertyName(node) !== 'global'
    || node.value.type !== 'ObjectExpression') return
  for (const item of node.value.properties) {
    if (item.type !== 'Property' || propertyName(item) !== 'components' || item.value.type !== 'ObjectExpression') continue
    for (const component of item.value.properties) {
      if (component.type !== 'Property') continue
      const key = propertyName(component)
      if (key && registry.components.has(key)) {
        add('global-component', key, component.key.start, 'Move this Vue Test Utils override from global.components to global.stubs.')
      }
    }
  }
}

function propertyName(prop: Extract<Node, { type: 'Property' }>): string | undefined {
  return prop.computed ? stringValue(prop.key) : staticName(prop.key)
}

/** Collect static config evidence without importing or executing the target project's plugins. */
function configEvidence(file: string, seen = new Set<string>()) {
  const source = readFileSync(file, 'utf8')
  const parsed = parseSync(file, source)
  if (parsed.errors.length) throw new Error(`Could not parse config ${file}: ${parsed.errors[0].message}`)
  const aliases: ((specifier: string) => boolean)[] = []
  const imports = new Map<string, string>()
  const packages = new Set<string>()
  const merged: string[] = []
  let autoImport: { file: string; source: string; offset: number } | undefined
  seen.add(file)

  const addAlias = (find: string) => aliases.push(specifier => specifier === find || specifier.startsWith(find + '/'))
  walk(parsed.program, {
    enter(node) {
      const specifier = sourceOf(node)
      if (specifier && /^unplugin-auto-import(?:\/|$)/.test(specifier)) autoImport ??= { file, source, offset: node.start }
      if (node.type === 'ImportDeclaration' && specifier) {
        for (const spec of node.specifiers) imports.set(spec.local.name, specifier)
      }
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        const source = sourceOf(node.init)
        if (source) imports.set(node.id.name, source)
      }
      if (node.type === 'Property' && propertyName(node) === 'alias') {
        if (node.value.type === 'ObjectExpression') {
          for (const alias of node.value.properties) {
            if (alias.type !== 'Property') continue
            const find = propertyName(alias)
            if (find) addAlias(find)
          }
        }
        if (node.value.type === 'ArrayExpression') {
          for (const entry of node.value.elements) {
            if (entry?.type !== 'ObjectExpression') continue
            const find = entry.properties.find(prop => prop.type === 'Property' && propertyName(prop) === 'find')
            if (find?.type !== 'Property' || find.value.type !== 'Literal') continue
            if (typeof find.value.value === 'string') addAlias(find.value.value)
            else if ('regex' in find.value) {
              const regex = new RegExp(find.value.regex.pattern, find.value.regex.flags.replace(/[gy]/g, ''))
              aliases.push(specifier => regex.test(specifier))
            }
          }
        }
      }
      if (node.type === 'Property' && propertyName(node) === 'resolveId' && /Function/.test(node.value.type)) {
        walk(node.value, {
          enter(candidate) {
            if (candidate.type !== 'BinaryExpression' && candidate.type !== 'SwitchCase') return
            const nodes = candidate.type === 'BinaryExpression' && ['===', '=='].includes(candidate.operator)
              ? [candidate.left, candidate.right] : candidate.type === 'SwitchCase' ? [candidate.test] : []
            for (const item of nodes) {
              const name = stringValue(item)
              if (name && isVirtual(name)) addAlias(name)
            }
          },
        })
      }
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
        const name = node.callee.name
        const from = imports.get(name)
        if (from) packages.add(from)
        if (name === 'mergeConfig' && from && /^(vite|vitest\/config)$/.test(from)) {
          for (const argument of node.arguments) {
            const config = argument.type === 'Identifier' && imports.get(argument.name)
            if (typeof config === 'string' && config.startsWith('.')) merged.push(config)
          }
        }
      }
    },
  })

  for (const config of merged) {
    const path = resolve(dirname(file), config)
    const found = [path, ...['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'].map(ext => path + ext)].find(isFile)
    if (!found || seen.has(found)) continue
    const inherited = configEvidence(found, seen)
    autoImport ??= inherited.autoImport
    aliases.push(...inherited.aliases)
    for (const name of inherited.packages) packages.add(name)
  }
  return { aliases, packages, autoImport }
}

function covered(specifier: string, evidence: ReturnType<typeof configEvidence>): boolean {
  if (evidence.aliases.some(matches => matches(specifier))) return true
  for (const plugin of evidence.packages) {
    if ((specifier === 'vue-router/auto-routes' || specifier === 'vue-router/auto')
      && /^(?:unplugin-vue-router(?:\/|$)|vue-router\/(?:vite|unplugin\/))/.test(plugin)) return true
    if ((specifier === '~pages' || specifier.startsWith('~pages/')) && /^vite-plugin-pages(?:\/|$)/.test(plugin)) return true
    if (specifier === 'virtual:generated-layouts' && /^vite-plugin-vue-layouts(?:\/|$)/.test(plugin)) return true
  }
  return false
}

type AddFinding = (kind: AuditKind, name: string, offset: number, message: string) => void

function submodules(project: Project, findings: AuditFinding[]): void {
  const seen = new Set<string>()
  const generated = picomatch(GENERATED_EXCLUDE, { dot: true })
  const add = (path: string, file: string, line: number) => {
    if (seen.has(path) || !project.srcDirs.some(dir => {
      const suffix = relative(resolve(project.root, dir), path)
      return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('../')
    })) return
    if (generated(relative(project.root, path) + '/')) return
    seen.add(path)
    findings.push({
      kind: 'git-submodule', file, line, column: 1, name: relative(project.root, path),
      message: 'Source changes here belong to a separate Git repository. Commit them there before updating the parent repository reference.',
    })
  }
  const modules = resolve(project.root, '.gitmodules')
  if (isFile(modules)) {
    let submodule = false
    readFileSync(modules, 'utf8').split(/\r?\n/).forEach((line, index) => {
      if (/^\s*\[/.test(line)) submodule = /^\s*\[\s*submodule\s+"/i.test(line)
      const match = submodule && /^\s*path\s*=\s*(?:"([^"]+)"|([^;#]+))/i.exec(line)
      if (match) add(resolve(project.root, (match[1] ?? match[2]).trim()), modules, index + 1)
    })
  }
  for (const dir of project.srcDirs) {
    const source = resolve(project.root, dir)
    for (const marker of globSync('**/.git', {
      cwd: source, absolute: true, dot: true, onlyFiles: false, followSymbolicLinks: false,
      ignore: GENERATED_EXCLUDE.filter(pattern => !pattern.includes('.git')),
    })) {
      if (dirname(marker) !== project.root) add(dirname(marker), marker, 1)
    }
  }
}

export function auditProject(options: AuditOptions = {}): AuditReport {
  const root = resolve(options.root ?? process.cwd())
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Project root is not a directory: ${root}`)
  for (const file of [options.importsDts, options.componentsDts, options.unimportItems, options.config]) {
    if (file !== undefined && !isFile(resolve(root, file))) throw new Error(`Audit input file does not exist: ${resolve(root, file)}`)
  }
  const project = new Project({ ...options, root })
  const registry = loadRegistry(project)
  const findings: AuditFinding[] = []
  const annotate = (file: string, source: string): AddFinding => (kind, name, offset, message) => {
    const lines = source.slice(0, offset).split(/\r\n|\r|\n/)
    findings.push({ kind, file, name, line: lines.length, column: lines.at(-1)!.length + 1, message })
  }
  const viteConfig = options.config === undefined ? findViteConfig(root) : resolve(root, options.config)
  const vite = viteConfig ? configEvidence(viteConfig) : undefined
  const vitest = findVitestConfigs(root).map(file => ({ file, ...configEvidence(file) }))
  for (const config of vitest) {
    if (!config.autoImport) continue
    const { file, source, offset } = config.autoImport
    const configName = basename(config.file)
    annotate(file, source)('vitest-auto-import', 'unplugin-auto-import', offset,
      vite && !vite.autoImport
        ? configName + ' still uses unplugin-auto-import. The Vite config has no direct AutoImport reference. Review which globals the tests still receive.'
        : configName + ' still uses unplugin-auto-import. Compare its scope with Vite before removing the plugin.')
  }

  const isTest = picomatch(TEST_PATHS, { dot: true })
  const tests = globSync('**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}', {
    cwd: root, absolute: true, followSymbolicLinks: false, ignore: [...GENERATED_EXCLUDE, ...options.exclude ?? []],
  }).filter(file => isTest(relative(root, file)))
  const testFiles = new Set(tests)
  const files = new Set([...tests, ...(vitest.length ? project.sourceFiles() : [])])
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    const add = annotate(file, source)
    const isTestFile = testFiles.has(file)
    const inspect = (code: string, filename: string, start: number) => {
      const addAtOffset: AddFinding = (kind, name, offset, message) => add(kind, name, start + offset, message)
      const result = parseSync(filename, code)
      if (result.errors.length) return
      walk(result.program, {
        enter(node) {
          if (isTestFile) testRisks(node, registry, addAtOffset)
          else {
            const specifier = sourceOf(node)
            if (!specifier || !isVirtual(specifier)) return
            const missing = vitest.filter(config => !covered(specifier, config))
            if (missing.length) {
              addAtOffset('vitest-virtual-module', specifier, node.start,
                'No matching alias or plugin was detected in ' + missing.map(config => basename(config.file)).join(', ')
                + '. Verify Vitest can resolve this module or add an alias or stub.')
            }
          }
        },
      })
    }
    if (!file.endsWith('.vue')) inspect(source, file, 0)
    else {
      const { descriptor } = parse(source, { filename: file })
      for (const script of [descriptor.script, descriptor.scriptSetup]) {
        if (!script?.src && script && ['js', 'jsx', 'ts', 'tsx'].includes(script.lang ?? 'js')) {
          inspect(script.content, file + '.' + (script.lang ?? 'js'), script.loc.start.offset)
        }
      }
    }
  }
  submodules(project, findings)
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column)
  const byKind = { 'global-mock': 0, 'global-component': 0, 'git-submodule': 0, 'vitest-auto-import': 0, 'vitest-virtual-module': 0 }
  const mockFiles = new Set<string>()
  const symbols = new Map<string, number>()
  for (const finding of findings) {
    byKind[finding.kind]++
    if (finding.kind === 'global-mock') {
      mockFiles.add(finding.file)
      symbols.set(finding.name, (symbols.get(finding.name) ?? 0) + 1)
    }
  }
  return {
    root, sources: registry.sources, findings,
    summary: {
      total: findings.length, testFiles: tests.length, byKind,
      globalMocks: {
        files: mockFiles.size, calls: byKind['global-mock'],
        symbols: [...symbols].map(([name, calls]) => ({ name, calls }))
          .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
      },
    },
  }
}
