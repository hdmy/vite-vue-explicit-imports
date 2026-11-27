import { readFileSync } from 'node:fs'
import { parseSync } from 'oxc-parser'
import type { Node } from 'oxc-parser'
import { walk } from 'oxc-walker'
import { dirname, join, resolve } from 'pathe'
import { globSync } from 'tinyglobby'
import { insidePath } from './boundary'
import { isFile, Project } from './project'

export interface ImportEntry {
  local: string
  exportName: string
  from: string
  filePath?: string
  type?: boolean
  unresolvedReason?: string
}

export interface ComponentEntry extends ImportEntry {
  pascalName: string
  kebabName: string
}

export interface DirectiveEntry extends ImportEntry {
  name: string
}

export interface Registry {
  sources: { imports?: string; components?: string }
  imports: Map<string, ImportEntry>
  components: Map<string, ComponentEntry>
  directives: Map<string, DirectiveEntry>
}

export function kebabCase(name: string): string {
  return name.replace(/\B([A-Z])/g, '-$1').toLowerCase()
}

export function pascalCase(name: string): string {
  return name.replace(/(?:^|-)(\w)/g, (_, letter: string) => letter.toUpperCase())
}

export function staticName(node: Node): string | undefined {
  if (node.type === 'Identifier') return node.name
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
}

function importType(node: Node | null | undefined): { from: string; exportName: string } | undefined {
  if (!node) return
  if (node.type === 'TSTypeQuery') return importType(node.exprName)
  if (node.type === 'TSIndexedAccessType' && node.indexType.type === 'TSLiteralType') {
    const source = importType(node.objectType)
    const exportName = staticName(node.indexType.literal)
    if (source?.exportName === '*' && exportName) return { from: source.from, exportName }
  }
  if (node.type === 'TSImportType' && typeof node.source.value === 'string') {
    const exportName = node.qualifier ? staticName(node.qualifier) : '*'
    if (exportName) return { from: node.source.value, exportName }
  }
}

function discovery(root: string, explicit: string | undefined, basename: string, excluded?: ReadonlySet<string>): string | undefined {
  if (explicit !== undefined) {
    const file = resolve(root, explicit)
    return isFile(file) ? file : undefined
  }
  return [basename, `src/${basename}`, ...globSync(`src/*.${basename}`, { cwd: root }).sort()]
    .map(file => resolve(root, file)).find(file => !excluded?.has(file) && isFile(file))
}

interface DumpItem {
  name: string
  as?: string
  from: string
  type?: boolean
  disabled?: boolean
}

function readDump(file: string): DumpItem[] {
  const items: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(items)) throw new Error(`Expected an array in ${file}`)
  return items.map((item, index) => {
    if (!item || typeof item.name !== 'string' || !item.name
      || typeof item.from !== 'string' || !item.from
      || (item.as !== undefined && (typeof item.as !== 'string' || !item.as.trim()))
      || (['*', 'default'].includes(item.name) && !item.as)
      || (item.type !== undefined && typeof item.type !== 'boolean')
      || (item.disabled !== undefined && typeof item.disabled !== 'boolean')) {
      throw new Error(`Invalid unimport item at index ${index} in ${file}`)
    }
    return item
  })
}

export function assertRegistryReady(project: Project, registry: Registry): void {
  const { modes, options, root } = project
  if (modes.imports !== 'off') {
    const selected = options.unimportItems ?? options.importsDts
    const missing = selected !== undefined && !isFile(resolve(root, selected))
    if (!registry.sources.imports || missing) {
      throw new Error('Missing imports registry (.unimport-items.json or auto-imports.d.ts). '
        + (missing ? 'Configured path: ' + resolve(root, selected) + '. ' : '')
        + 'Generate it with unplugin-auto-import before scanning, set unimportItems/importsDts (CLI --unimport-items/--imports-dts), '
        + "or disable imports via --category or mode: { imports: 'off' }.")
    }
  }
  const requiresComponentRegistry = (modes.components !== 'off' || modes.directives !== 'off')
    && (!options.reportUnknownComponents || options.componentsDts !== undefined)
  if (requiresComponentRegistry && !registry.sources.components) {
    throw new Error('Missing components registry (components.d.ts). '
      + (options.componentsDts !== undefined ? 'Configured path: ' + resolve(root, options.componentsDts) + '. ' : '')
      + 'Generate it with unplugin-vue-components before scanning, set componentsDts (CLI --components-dts), '
      + 'or disable both components and directives via --category or mode.')
  }
}

export function isRegistryFile(project: Project, file: string): boolean {
  const { root, options, modes } = project
  const matches = (path: string | undefined) => path !== undefined && file === resolve(root, path)
  const conventional = (basename: string) => file === resolve(root, basename)
    || (dirname(file) === resolve(root, 'src') && (file.endsWith('/' + basename) || file.endsWith('.' + basename)))
  return (modes.imports !== 'off' && (matches(options.unimportItems) || matches(options.importsDts)
    || file === resolve(root, '.unimport-items.json') || conventional('auto-imports.d.ts')))
    || ((modes.components !== 'off' || modes.directives !== 'off')
      && (matches(options.componentsDts) || conventional('components.d.ts')))
}

export function resolverStylePackage(entry: ImportEntry): string | undefined {
  if (!entry.filePath) return ['element-plus', 'ant-design-vue'].find(pkg =>
    entry.from === pkg || entry.from.startsWith(pkg + '/'))
}

function dtsProgram(file: string) {
  const result = parseSync(file, readFileSync(file, 'utf8'), { lang: 'dts' })
  if (result.errors.length) throw new Error(`Could not parse ${file}: ${result.errors[0].message}`)
  return result.program
}

/** Component names declared by a Volar-style global augmentation shipped with a UI package. */
function augmentationComponents(file: string): string[] {
  const components = new Set<string>()
  walk(dtsProgram(file), {
    enter(node) {
      if (node.type !== 'TSInterfaceDeclaration' || node.id.name !== 'GlobalComponents') return
      for (const member of node.body.body) {
        if (member.type !== 'TSPropertySignature' || member.computed) continue
        const name = staticName(member.key)
        if (name) components.add(name)
      }
    },
  })
  return [...components]
}

function packageTypes(root: string): string | undefined {
  let manifest: { types?: unknown; typings?: unknown; exports?: unknown }
  try { manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) } catch { return }
  const fromExports = (value: unknown): unknown => {
    if (typeof value === 'string') return value
    if (!value || typeof value !== 'object') return
    const record = value as Record<string, unknown>
    if (record['.'] !== undefined) return fromExports(record['.'])
    return record.types ?? record.import ?? record.default
  }
  for (const candidate of [manifest.types, manifest.typings, fromExports(manifest.exports), 'es/index.d.ts', 'dist/index.d.ts']) {
    if (typeof candidate !== 'string') continue
    const file = resolve(root, candidate)
    if (isFile(file)) return file
  }
}

function resolveDeclaration(root: string, from: string, specifier: string): string | undefined {
  if (specifier.startsWith('.')) {
    const base = resolve(dirname(from), specifier)
    return [base.replace(/\.js$/, '.d.ts'), base + '.d.ts', join(base, 'index.d.ts'), base + '.ts'].find(isFile)
  }
  if (specifier === 'element-plus') return packageTypes(root)
  if (!specifier.startsWith('element-plus/')) return
  const base = join(root, specifier.slice('element-plus/'.length))
  return [base.replace(/\.mjs$/, '.d.ts'), base + '.d.ts', join(base, 'index.d.ts'), base + '.ts'].find(isFile)
}

/** Component-like declaration types used by UI packages, including Element Plus `SFCWithInstall`. */
function componentType(node: Node | null | undefined): boolean {
  if (!node) return false
  if (node.type === 'TSTypeReference') {
    const name = node.typeName.type === 'Identifier' ? node.typeName.name
      : node.typeName.type === 'TSQualifiedName' ? node.typeName.right.name : undefined
    return !!name && /(?:SFCWithInstall|DefineComponent|FunctionalComponent)$/.test(name)
  }
  if (node.type === 'TSIntersectionType') return node.types.some(componentType)
  if (node.type === 'TSParenthesizedType') return componentType(node.typeAnnotation)
  return false
}

/**
 * Collect component names the package really exports from its components directory.
 * Re-exports are followed, so a name here is backed by the installed package rather than a name guess.
 */
function componentExports(file: string, root: string, seen: Set<string>, names = new Set<string>()): Set<string> {
  if (seen.has(file) || seen.size > 400) return names
  seen.add(file)
  const componentsDir = join(root, 'es', 'components')
  const withinComponents = file === componentsDir || file.startsWith(componentsDir + '/')
  for (const statement of dtsProgram(file).body) {
    if (statement.type === 'ExportAllDeclaration') {
      const target = resolveDeclaration(root, file, statement.source.value)
      if (target) componentExports(target, root, seen, names)
      continue
    }
    if (statement.type !== 'ExportNamedDeclaration' || !withinComponents) continue
    const declaration = statement.declaration
    if (declaration?.type !== 'VariableDeclaration') continue
    for (const item of declaration.declarations) {
      if (item.id.type === 'Identifier' && componentType(item.id.typeAnnotation?.typeAnnotation)) names.add(item.id.name)
    }
  }
  return names
}

const elementPlusComponentCache = new Map<string, string[] | undefined>()

/** Verified Element Plus component exports for one installed package root. */
function elementPlusComponents(root: string): string[] | undefined {
  if (elementPlusComponentCache.has(root)) return elementPlusComponentCache.get(root)
  let names: string[] | undefined
  try {
    const globalDts = resolve(root, 'global.d.ts')
    if (isFile(globalDts)) {
      const declared = augmentationComponents(globalDts)
      if (declared.length) names = declared
    }
    names ??= (() => {
      const entry = packageTypes(root)
      return entry ? [...componentExports(entry, root, new Set())] : undefined
    })()
  } catch {
    // Unreadable package declarations cannot prove that a name exists.
  }
  elementPlusComponentCache.set(root, names)
  return names
}

function hasDeclaredExport(file: string, exportName: string, root: string, seen = new Set<string>()): boolean {
  if (seen.has(file) || seen.size > 400) return false
  seen.add(file)
  let program: ReturnType<typeof dtsProgram>
  try { program = dtsProgram(file) } catch { return false }
  for (const statement of program.body) {
    if (statement.type === 'ExportAllDeclaration') {
      const target = resolveDeclaration(root, file, statement.source.value)
      if (target && hasDeclaredExport(target, exportName, root, seen)) return true
      continue
    }
    if (statement.type !== 'ExportNamedDeclaration') continue
    if (statement.declaration?.type === 'VariableDeclaration') {
      if (statement.declaration.declarations.some(item => item.id.type === 'Identifier' && item.id.name === exportName)) return true
    }
    if (statement.specifiers.some(spec => staticName(spec.exported) === exportName)) return true
  }
  return false
}

const elementPlusLoadingDirectiveCache = new Map<string, boolean>()

function elementPlusHasLoadingDirective(root: string): boolean {
  if (elementPlusLoadingDirectiveCache.has(root)) return elementPlusLoadingDirectiveCache.get(root)!
  let found = false
  try {
    const loadingDts = resolve(root, 'es/components/loading/index.d.ts')
    if (isFile(loadingDts) && hasDeclaredExport(loadingDts, 'ElLoadingDirective', root)) found = true
    if (!found) {
      const entry = packageTypes(root)
      if (entry && hasDeclaredExport(entry, 'ElLoadingDirective', root)) found = true
    }
  } catch {
    found = false
  }
  elementPlusLoadingDirectiveCache.set(root, found)
  return found
}

/**
 * Fill components (and verified directives) missing from a hand-maintained `components.d.ts`
 * from the installed Element Plus package. Requires project evidence and verified package exports;
 * style gating stays in analysis.
 */
function elementPlusFallback(project: Project, registry: Registry): void {
  if (project.modes.components === 'off' && project.modes.directives === 'off') return
  const mapped = [...registry.components.values(), ...registry.directives.values()]
    .some(entry => !entry.filePath && (entry.from === 'element-plus' || entry.from.startsWith('element-plus/')))
  if (!mapped && !project.declaresElementPlus()) return
  const root = project.resolvePackageRoot('element-plus')
  if (!root) return
  if (project.modes.components !== 'off') {
    const names = elementPlusComponents(root)
    if (names) {
      const ignored = new Set((project.options.ignoreComponents ?? [])
        .flatMap(name => [name, kebabCase(name), pascalCase(name)]))
      for (const name of names.sort()) {
        if (!/^El[A-Z]/.test(name) || ignored.has(name)) continue
        const pascalName = pascalCase(name)
        const kebabName = kebabCase(pascalName)
        if (registry.components.has(pascalName) || registry.components.has(kebabName)) continue
        const entry: ComponentEntry = { from: 'element-plus', exportName: name, local: name, pascalName, kebabName }
        registry.components.set(pascalName, entry)
        registry.components.set(kebabName, entry)
      }
    }
  }
  if (project.modes.directives !== 'off' && !registry.directives.has('loading')) {
    const ignored = project.options.ignoreDirectives?.some(ignore =>
      kebabCase(ignore.replace(/^v(?=[A-Z])/, '').replace(/^v-/, '')) === 'loading')
    if (!ignored && elementPlusHasLoadingDirective(root)) {
      registry.directives.set('loading', {
        from: 'element-plus', exportName: 'ElLoadingDirective', local: 'vLoading', name: 'loading',
      })
    }
  }
}

function resolveRegistryLocalPath(
  project: Project, registryFile: string, from: string,
): { filePath?: string; unresolvedReason?: string } {
  if (!from.startsWith('.')) return { filePath: project.resolveLocal(from, dirname(registryFile)) }
  const concrete = (candidate: string) => project.sourceModule(candidate) ?? (isFile(candidate) ? candidate : undefined)
  const direct = resolve(dirname(registryFile), from)
  if (insidePath(project.root, registryFile)) {
    // An in-project registry always resolves relative to its own directory; never guess sibling srcDirs.
    return { filePath: concrete(direct) ?? direct }
  }
  // External registry outside project root: accept only an explicit direct path into the project
  // or a path explicitly anchored at project root via a configured srcDir prefix (e.g. `./src/...`).
  const directConcrete = concrete(direct)
  if (directConcrete && insidePath(project.root, directConcrete)) return { filePath: directConcrete }
  const normalizedFrom = from.replace(/^\.\//, '')
  const anchoredAtRoot = project.srcDirs.some(dir => {
    const cleanDir = dir.replace(/^\.\/|\/$/g, '')
    return cleanDir !== '' && cleanDir !== '.' && (normalizedFrom === cleanDir || normalizedFrom.startsWith(cleanDir + '/'))
  })
  if (anchoredAtRoot) {
    const rootCandidate = concrete(resolve(project.root, from))
    if (rootCandidate && insidePath(project.root, rootCandidate)) return { filePath: rootCandidate }
  }
  return {
    unresolvedReason: `Could not safely resolve relative path '${from}' from external registry '${registryFile}' without guessing its original directory.`,
  }
}

export function loadRegistry(project: Project, discover = true, excludeFiles?: ReadonlySet<string>): Registry {
  const { root, options } = project
  const registry: Registry = { sources: {}, imports: new Map(), components: new Map(), directives: new Map() }
  const packages = { 'element-plus/es': 'element-plus', 'ant-design-vue/es': 'ant-design-vue', ...options.packageSpecifiers }
  const normalize = (file: string, local: string, from: string, exportName: string): ImportEntry => {
    const resolved = resolveRegistryLocalPath(project, file, from)
    if (resolved.filePath) {
      return { from: project.aliasFor(resolved.filePath, resolved.filePath.endsWith('.vue')) ?? from, exportName, local, filePath: resolved.filePath }
    }
    if (resolved.unresolvedReason) {
      return { from, exportName, local, unresolvedReason: resolved.unresolvedReason }
    }
    return { from: Object.hasOwn(packages, from) ? packages[from as keyof typeof packages] : from, exportName, local }
  }
  const addImport = (file: string, local: string, from: string, exportName: string, type = false) => {
    if (!options.ignoreImports?.includes(local) && (!type || registry.imports.get(local)?.type !== false)) {
      registry.imports.set(local, { ...normalize(file, local, from, exportName), type })
    }
  }
  const parse = (file: string) => {
    const result = parseSync(file, readFileSync(file, 'utf8'), { lang: 'dts' })
    if (result.errors.length) throw new Error(`Could not parse ${file}: ${result.errors[0].message}`)
    return result.program
  }

  if (project.modes.imports !== 'off') {
    const defaultDump = resolve(root, '.unimport-items.json')
    const dump = options.unimportItems !== undefined
      ? resolve(root, options.unimportItems)
      : discover && options.importsDts === undefined && !excludeFiles?.has(defaultDump) ? defaultDump : undefined
    if (dump && isFile(dump)) {
      for (const item of readDump(dump)) {
        if (!item.disabled) addImport(dump, item.as ?? item.name, item.from, item.name, item.type)
      }
      registry.sources.imports = dump
    } else if (options.unimportItems === undefined && (discover || options.importsDts !== undefined)) {
      const file = discovery(root, options.importsDts, 'auto-imports.d.ts', excludeFiles)
      if (file) {
        registry.sources.imports = file
        walk(parse(file), {
          enter(node) {
            if (node.type === 'TSModuleDeclaration' && !node.global) this.skip()
            if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
              const ref = importType(node.id.typeAnnotation?.typeAnnotation)
              if (ref) addImport(file, node.id.name, ref.from, ref.exportName)
            }
            if (node.type === 'TSTypeAliasDeclaration') {
              const ref = importType(node.typeAnnotation)
              if (ref) addImport(file, node.id.name, ref.from, ref.exportName, true)
            }
            if (node.type === 'ExportNamedDeclaration' && node.source) {
              for (const spec of node.specifiers) {
                if (node.exportKind !== 'type' && spec.exportKind !== 'type') continue
                const local = staticName(spec.exported)
                const imported = staticName(spec.local)
                if (local && imported) addImport(file, local, node.source.value, imported, true)
              }
            }
          },
        })
      }
    }
  }

  if (project.modes.components === 'off' && project.modes.directives === 'off') return registry
  if (!discover && options.componentsDts === undefined) return registry
  const file = discovery(root, options.componentsDts, 'components.d.ts', excludeFiles)
  if (!file) return registry
  registry.sources.components = file
  walk(parse(file), {
    enter(node) {
      if (node.type === 'TSModuleDeclaration' && !node.global
        && !['vue', '@vue/runtime-core'].includes(staticName(node.id) ?? '')) this.skip()
      if (node.type !== 'TSInterfaceDeclaration'
        || !['GlobalComponents', 'GlobalDirectives', 'ComponentCustomDirectives', 'ComponentCustomProperties'].includes(node.id.name)) return
      for (const prop of node.body.body) {
        if (prop.type !== 'TSPropertySignature' || prop.computed) continue
        const key = staticName(prop.key)
        const ref = importType(prop.typeAnnotation?.typeAnnotation)
        if (!key || !ref) continue
        if (node.id.name === 'ComponentCustomProperties' && !/^v[A-Z]/.test(key)) continue
        if (node.id.name !== 'GlobalComponents' || /^v[A-Z]/.test(key)) {
          const name = kebabCase(key.replace(/^v(?=[A-Z])/, '').replace(/^v-/, ''))
          const local = `v${pascalCase(name)}`
          if (options.ignoreDirectives?.some(ignore => ignore === name || ignore === local)) continue
          registry.directives.set(name, { ...normalize(file, local, ref.from, ref.exportName), name })
        } else {
          const pascalName = pascalCase(key)
          const kebabName = kebabCase(pascalName)
          if (options.ignoreComponents?.some(ignore => [key, pascalName, kebabName].includes(ignore))) continue
          const entry = { ...normalize(file, pascalName, ref.from, ref.exportName), pascalName, kebabName }
          registry.components.set(pascalName, entry)
          registry.components.set(kebabName, entry)
        }
      }
    },
  })
  elementPlusFallback(project, registry)
  return registry
}
