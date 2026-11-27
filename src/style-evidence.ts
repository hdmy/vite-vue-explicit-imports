import { readFileSync } from 'node:fs'
import { parse } from '@vue/compiler-sfc'
import { parseSync } from 'oxc-parser'
import { walk } from 'oxc-walker'
import { basename, dirname, extname, join, relative, resolve } from 'pathe'
import picomatch from 'picomatch'
import { globSync } from 'tinyglobby'
import { sourceOf } from './config-ast'

const styleExtensions = ['.css', '.scss', '.sass', '.less']
const themeImports = [
  ['element-plus', /^element-plus\/(?:dist\/index\.css|theme-chalk\/index\.css|theme-chalk\/src\/index(?:\.scss)?)$/],
  ['ant-design-vue', /^ant-design-vue\/dist\/antd\.(?:css|less)$/],
] as const

function htmlEntries(html: string): { specifier: string; module: boolean }[] {
  const result: { specifier: string; module: boolean }[] = []
  const tags = /<!--[\s\S]*?-->|<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>[\s\S]*?<\/script\s*>|<link\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi
  for (const [, script, link] of html.matchAll(tags)) {
    const text = script ?? link
    if (text === undefined) continue
    const attributes = Object.fromEntries([...text.matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g)]
      .map(([, name, double, single, bare]) => [name.toLowerCase(), double ?? single ?? bare]))
    const file = script !== undefined && attributes.type?.toLowerCase() === 'module' ? attributes.src
      : link !== undefined && attributes.rel?.toLowerCase().split(/\s+/).includes('stylesheet') ? attributes.href : undefined
    if (file) result.push({ specifier: file, module: script !== undefined })
  }
  return result
}

export interface ApplicationEntryRecord {
  /** Primary entry module of the group, when it has one. */
  entry?: string
  /** Entry modules and stylesheets that make up the group. */
  files: string[]
  source: 'html' | 'convention'
}

function htmlEntryRecords(root: string, resolveEntry: (specifier: string, html: string) => string | undefined,
  includeStyles: boolean,
): ApplicationEntryRecord[] {
  const htmlFiles = globSync('*.html', { cwd: root, absolute: true }).sort()
  return htmlFiles.flatMap(file => {
    let entries: ReturnType<typeof htmlEntries>
    try {
      entries = htmlEntries(readFileSync(file, 'utf8'))
    } catch {
      return [{ files: [], source: 'html' as const }]
    }
    const relevant = entries.filter(entry => entry.module || includeStyles)
    if (!relevant.length) return []
    const files = relevant.flatMap(({ specifier }) => {
      const path = resolveEntry(specifier, file)
      return path ? [path] : []
    })
    const module = relevant.find(entry => entry.module)
    const entry = module && resolveEntry(module.specifier, file)
    return [{ files, ...(entry ? { entry } : {}), source: 'html' as const }]
  })
}

/** HTML entry groups keep their source so audits can distinguish multi-page and convention entries. */
export function applicationEntryRecords(root: string, resolveEntry: (specifier: string, html: string) => string | undefined,
  includeStyles = false,
): ApplicationEntryRecord[] {
  const groups = htmlEntryRecords(root, resolveEntry, includeStyles)
  if (groups.length || (includeStyles && globSync('*.html', { cwd: root, absolute: true }).length)) return groups
  return globSync('src/{main,index}.{ts,tsx,js,jsx,mts,mjs}', { cwd: root, absolute: true }).sort()
    .map(file => ({ entry: file, files: [file], source: 'convention' as const }))
}

export function applicationEntryGroups(root: string, resolveEntry: (specifier: string, html: string) => string | undefined,
  includeStyles = false,
): string[][] {
  return applicationEntryRecords(root, resolveEntry, includeStyles).map(record => record.files)
}

function styleImports(source: string): string[] {
  const result: string[] = []
  const tokens = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"[^"\r\n]*"|'[^'\r\n]*'|@(?:import|use|forward)\s+(?:\(\w+\)\s*)?(?:url\(\s*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;)]+))/g
  for (const [, double, single, bare] of source.matchAll(tokens)) {
    const path = double ?? single ?? bare
    if (path && !/[#{}$]/.test(path)) result.push(path)
  }
  return result
}

function scriptImports(file: string, source: string): string[] {
  const { program, errors } = parseSync(file, source)
  if (errors.length) return []
  const result: string[] = []
  walk(program, {
    enter(node) {
      if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
        || node.type === 'IfStatement' || node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') this.skip()
      if (node.type === 'ImportExpression') return
      const path = sourceOf(node)
      if (path) result.push(path)
    },
  })
  return result
}

interface StyleCoverageTools {
  localFile: (path: string, from: string, relativeFallback?: boolean) => string | undefined
  coverage: (roots: string[]) => Set<string>
}

function styleCoverageTools(root: string, isFile: (path: string) => boolean,
  resolveLocal: (from: string, directory: string) => string | undefined,
  sourceModule: (path: string) => string | undefined,
): StyleCoverageTools {
  const localFile = (path: string, from: string, relativeFallback = false) => {
    const spec = path.split(/[?#]/, 1)[0]
    if (!spec || /^(?:\/\/|[\w+.-]+:)/.test(spec)) return
    const directory = dirname(from)
    const file = spec.startsWith('/') && (relativeFallback || !isFile(spec)) ? resolve(root, '.' + spec)
      : resolveLocal(spec.replace(/^~/, ''), directory) ?? (relativeFallback ? resolve(directory, spec) : undefined)
    if (!file) return
    const candidates = extname(file) ? [file, join(dirname(file), '_' + basename(file))]
      : styleExtensions.flatMap(ext => [file + ext, join(dirname(file), '_' + basename(file) + ext), join(file, '_index' + ext), join(file, 'index' + ext)])
    return sourceModule(file) ?? candidates.find(isFile)
  }
  const coverage = (roots: string[]) => {
    const covered = new Set<string>()
    const visited = new Set<string>()
    const visit = (file: string, depth = 0) => {
      if (visited.has(file) || depth > 512 || relative(root, file).split('/').includes('node_modules')) return
      visited.add(file)
      let source: string
      try { source = readFileSync(file, 'utf8') } catch { return }
      const next = (specifier: string, stylesheet = false) => {
        const theme = themeImports.find(([, matcher]) => matcher.test(specifier.replace(/^~/, '')))
        if (theme) covered.add(theme[0])
        else {
          const target = localFile(specifier, file, stylesheet)
          if (target) visit(target, depth + 1)
        }
      }
      if (styleExtensions.includes(extname(file))) {
        styleImports(source).forEach(path => next(path, true))
      } else if (file.endsWith('.vue')) {
        const { descriptor, errors } = parse(source, { filename: file })
        if (errors.length) return
        for (const block of [descriptor.script, descriptor.scriptSetup]) {
          if (block?.src) next(block.src)
          else if (block) scriptImports(file + '.' + (block.lang ?? 'js'), block.content).forEach(path => next(path))
        }
        for (const block of descriptor.styles) {
          if (block.scoped || block.module) continue
          if (block.src) next(block.src, true)
          else styleImports(block.content).forEach(path => next(path, true))
        }
      } else {
        scriptImports(file, source).forEach(path => next(path))
      }
    }
    for (const file of roots) visit(file)
    return covered
  }
  return { localFile, coverage }
}

export function entryStylePackages(root: string, isFile: (path: string) => boolean,
  resolveLocal: (from: string, directory: string) => string | undefined,
  sourceModule: (path: string) => string | undefined,
): Set<string> {
  const { localFile, coverage } = styleCoverageTools(root, isFile, resolveLocal, sourceModule)
  const entries = applicationEntryGroups(root, (specifier, file) => localFile(specifier, file, true), true)
  const [first, ...remaining] = entries
  if (!first) return new Set()
  const covered = coverage(first)
  for (const roots of remaining) {
    if (!covered.size) break
    const supported = coverage(roots)
    for (const theme of covered) if (!supported.has(theme)) covered.delete(theme)
  }
  return covered
}

export type ApplicationEntrySource = 'html' | 'convention' | 'create-app'

export interface ApplicationEntryReport {
  file: string
  source: ApplicationEntrySource
  /** UI packages whose full theme or style entry this application entry loads. */
  styles: string[]
  /** `app.use(Name)` registrations in this entry. */
  uses: string[]
  /** Static `app.component('Name')` registrations in this entry. */
  components: string[]
  /** Static `app.directive('name')` registrations in this entry. */
  directives: string[]
  /** Static imports in the entry, used to resolve registered plugin modules. */
  imports: { from: string; local: string }[]
}

export type EntryGapKind = 'style' | 'use' | 'component' | 'directive'

export interface EntryGap {
  kind: EntryGapKind
  name: string
  /** Entries that do not cover the name while at least one other entry does. */
  missing: string[]
}

export interface EntryInspection {
  entries: ApplicationEntryReport[]
  /** Styles or themes loaded by every application entry. */
  styles: string[]
  gaps: EntryGap[]
}

const entryScript = /\.(?:[cm]?[jt]s|[jt]sx)$/
// Mirrors the generated-file exclusions without importing project.ts (which imports this module).
const entryScanIgnore = ['**/node_modules/**', '**/dist/**', '**/.git/**', '**/.nuxt/**', '**/.output/**']
const isTestEntry = picomatch(['**/*.{test,spec}.*', '**/{test,tests,__tests__}/**'], { dot: true })

export function createAppEntries(
  root: string,
  known: Set<string>,
  srcDirs: readonly string[] = ['src'],
  overrides?: ReadonlyMap<string, string>,
): string[] {
  const candidates = [...new Set(srcDirs.flatMap(dir => globSync('**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}', {
    cwd: resolve(root, dir), absolute: true, ignore: entryScanIgnore,
  })))]
  return candidates
    .filter(file => {
      if (known.has(file) || isTestEntry(relative(root, file))) return false
      let source: string
      try { source = overrides?.get(file) ?? readFileSync(file, 'utf8') } catch { return false }
      if (!source.includes('createApp') && !source.includes('createSSRApp')) return false
      const parsed = parseSync(file, source)
      if (parsed.errors.length) return false
      const createNames = new Set<string>()
      const vueNamespaces = new Set<string>()
      for (const stmt of parsed.program.body) {
        if (stmt.type === 'ImportDeclaration' && stmt.source.value === 'vue' && stmt.importKind !== 'type') {
          for (const spec of stmt.specifiers) {
            if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
              const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
              if (imported === 'createApp' || imported === 'createSSRApp') createNames.add(spec.local.name)
            } else if (spec.type === 'ImportNamespaceSpecifier') {
              vueNamespaces.add(spec.local.name)
            }
          }
        }
      }
      if (!createNames.size && !vueNamespaces.size) return false
      let found = false
      walk(parsed.program, {
        enter(node) {
          if (found || node.type !== 'CallExpression') return
          if (node.callee.type === 'Identifier' && createNames.has(node.callee.name)) {
            found = true
            this.skip()
          } else if (node.callee.type === 'MemberExpression' && !node.callee.computed
            && node.callee.object.type === 'Identifier' && vueNamespaces.has(node.callee.object.name)
            && node.callee.property.type === 'Identifier'
            && (node.callee.property.name === 'createApp' || node.callee.property.name === 'createSSRApp')) {
            found = true
            this.skip()
          }
        },
      })
      return found
    })
    .sort()
}

function entryRegistrations(file: string): Pick<ApplicationEntryReport, 'uses' | 'components' | 'directives' | 'imports'> {
  const empty = { uses: [], components: [], directives: [], imports: [] }
  if (!entryScript.test(file)) return empty
  let source: string
  try { source = readFileSync(file, 'utf8') } catch { return empty }
  const parsed = parseSync(file, source)
  if (parsed.errors.length) return empty
  const apps = new Set<string>()
  const isAppChain = (expr: unknown): boolean => {
    if (!expr || typeof expr !== 'object' || !('type' in expr)) return false
    const node = expr as { type: string; name?: string; callee?: unknown; object?: unknown; property?: unknown }
    if (node.type === 'Identifier' && node.name && apps.has(node.name)) return true
    if (node.type === 'CallExpression' && node.callee && typeof node.callee === 'object') {
      const callee = node.callee as { type: string; name?: string; object?: unknown; property?: unknown }
      if (callee.type === 'Identifier' && callee.name && /^(?:createApp|createSSRApp)$/.test(callee.name)) return true
      if (callee.type === 'MemberExpression') {
        const prop = callee.property as { type: string; name?: string; value?: unknown } | undefined
        const method = prop?.type === 'Identifier' ? prop.name : prop?.type === 'Literal' && typeof prop.value === 'string' ? prop.value : undefined
        if (method && ['use', 'component', 'directive', 'provide', 'mixin'].includes(method)) return isAppChain(callee.object)
      }
    }
    return false
  }
  walk(parsed.program, {
    enter(node) {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init && isAppChain(node.init)) {
        apps.add(node.id.name)
      }
    },
  })
  const groups = { uses: new Set<string>(), components: new Set<string>(), directives: new Set<string>() }
  const imports: { from: string; local: string }[] = []
  walk(parsed.program, {
    enter(node) {
      if (node.type === 'ImportDeclaration') {
        for (const specifier of node.specifiers) imports.push({ from: node.source.value, local: specifier.local.name })
        return
      }
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return
      const property = node.callee.property
      const method = property.type === 'Identifier' ? property.name
        : property.type === 'Literal' && typeof property.value === 'string' ? property.value : undefined
      if (!method || !['use', 'component', 'directive'].includes(method)) return
      if (!isAppChain(node.callee.object)) return
      const argument = node.arguments[0]
      const name = argument?.type === 'Identifier' ? argument.name
        : argument?.type === 'MemberExpression'
          ? (argument.property.type === 'Identifier' ? argument.property.name : undefined)
          : argument?.type === 'Literal' && typeof argument.value === 'string' ? argument.value : undefined
      if (!name) return
      const target = method === 'use' ? groups.uses : method === 'component' ? groups.components : groups.directives
      target.add(name)
    },
  })
  return {
    uses: [...groups.uses].sort(),
    components: [...groups.components].sort(),
    directives: [...groups.directives].sort(),
    imports: imports.sort((a, b) => a.from.localeCompare(b.from) || a.local.localeCompare(b.local)),
  }
}

/** Discover every application entry and the styles and plugin registrations it covers. */
export function inspectApplicationEntries(root: string, isFile: (path: string) => boolean,
  resolveLocal: (from: string, directory: string) => string | undefined,
  sourceModule: (path: string) => string | undefined,
  srcDirs: readonly string[] = ['src'],
): EntryInspection {
  const { localFile, coverage } = styleCoverageTools(root, isFile, resolveLocal, sourceModule)
  const records = applicationEntryRecords(root, (specifier, file) => localFile(specifier, file, true), true)
  const known = new Set(records.flatMap(record => record.files))
  const entries: ApplicationEntryReport[] = records.flatMap(record => {
    const file = record.entry ?? record.files[0]
    if (!file) return []
    return [{ file, source: record.source, styles: [...coverage(record.files)].sort(), ...entryRegistrations(file) }]
  })
  for (const file of createAppEntries(root, known, srcDirs)) {
    entries.push({ file, source: 'create-app', styles: [...coverage([file])].sort(), ...entryRegistrations(file) })
  }
  entries.sort((a, b) => a.file.localeCompare(b.file))
  const allStyles = [...new Set(entries.flatMap(entry => entry.styles))].sort()
  const styles = allStyles.filter(style => entries.every(entry => entry.styles.includes(style)))
  const gaps: EntryGap[] = []
  const unions: [EntryGapKind, string[], (entry: ApplicationEntryReport) => string[]][] = [
    ['style', allStyles, entry => entry.styles],
    ['use', [...new Set(entries.flatMap(entry => entry.uses))].sort(), entry => entry.uses],
    ['component', [...new Set(entries.flatMap(entry => entry.components))].sort(), entry => entry.components],
    ['directive', [...new Set(entries.flatMap(entry => entry.directives))].sort(), entry => entry.directives],
  ]
  for (const [kind, names, values] of unions) for (const name of names) {
    const missing = entries.filter(entry => !values(entry).includes(name)).map(entry => entry.file)
    if (missing.length) gaps.push({ kind, name, missing })
  }
  return { entries, styles, gaps }
}
