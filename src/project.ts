import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { parse } from '@vue/compiler-sfc'
import { parseSync } from 'oxc-parser'
import type { Program } from 'oxc-parser'
import { dirname, isAbsolute, join, relative, resolve } from 'pathe'
import picomatch from 'picomatch'
import { globSync } from 'tinyglobby'
import { sourceOf } from './config-ast'
import { collectGlobalRegistrations } from './router-evidence'
import { applicationEntryGroups, entryStylePackages } from './style-evidence'
import { resolveModes } from './options'
import type { ExplicitImportsOptions } from './types'

export const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx|vue)$/
const SCRIPT_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/
const MODULE_EXTENSIONS = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.cjs', '.cts', '.json']
const TS_REPLACEMENTS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'],
}

export function isFile(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false
}

export const GENERATED_EXCLUDE = [
  '**/node_modules/**', '**/dist/**', '**/.git/**', '**/.nuxt/**', '**/.output/**', '**/*.d.{ts,mts,cts}',
]
export const TEST_PATHS = ['**/*.{test,spec}.*', '**/{test,tests,__tests__}/**']
const isTestPath = picomatch(TEST_PATHS, { dot: true })
const DEFAULT_EXCLUDE = [...GENERATED_EXCLUDE, '**/*.config.*', '**/e2e/**']

function viteConfigFromPackageScripts(root: string): string | undefined {
  const manifestFile = join(root, 'package.json')
  if (!isFile(manifestFile)) return
  try {
    const manifest = readJsonc<{ scripts?: Record<string, unknown> }>(manifestFile)
    if (!manifest.scripts || typeof manifest.scripts !== 'object') return
    for (const value of Object.values(manifest.scripts)) {
      if (typeof value !== 'string') continue
      for (const segment of value.split(/&&|\|\||;|\|/)) {
        const match = /\bvite\b(?![.-])[\s\S]*?(?:--config|-c)(?:=|\s+)['"]?([^\s'"]+)['"]?/.exec(segment)
        if (!match) continue
        const candidate = resolve(root, match[1])
        if (inside(relative(root, candidate)) && isFile(candidate)) return candidate
      }
    }
  } catch {
    // Ignore malformed package.json during config discovery.
  }
}

export function findViteConfig(root: string): string | undefined {
  const standard = ['ts', 'mts', 'js', 'mjs', 'cts', 'cjs'].map(ext => join(root, 'vite.config.' + ext)).find(isFile)
  if (standard) return standard
  const fromScripts = viteConfigFromPackageScripts(root)
  if (fromScripts) return fromScripts
  return globSync(['vite.config.*.{ts,mts,cts,js,mjs,cjs}', 'vite.*.config.{ts,mts,cts,js,mjs,cjs}'], {
    cwd: root, absolute: true,
  }).sort()[0]
}

export function findVitestConfigs(root: string): string[] {
  return globSync(['vitest.config{,.*}.{ts,mts,cts,js,mjs,cjs}', 'vitest.*.config.{ts,mts,cts,js,mjs,cjs}'], { cwd: root, absolute: true }).sort()
}

interface TsConfig {
  extends?: string | string[]
  compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> }
  references?: { path: string }[]
}

export function readJsonc<T>(file: string): T {
  const source = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g
  const uncommented = source.replace(tokens, token => token.startsWith('"') ? token : ' ')
  try {
    return JSON.parse(uncommented.replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token))
  } catch (error) {
    throw new Error(`Invalid JSONC in ${file}`, { cause: error })
  }
}

function inside(path: string): boolean {
  return path !== '..' && !path.startsWith('../') && !isAbsolute(path)
}

export function configPath(path: string): string {
  if (existsSync(path) && statSync(path).isDirectory()) return join(path, 'tsconfig.json')
  if (!existsSync(path) && !path.endsWith('.json') && existsSync(`${path}.json`)) return `${path}.json`
  return path
}

export type ResolveProjectOptions = ExplicitImportsOptions

export class Project {
  readonly root: string
  readonly srcDirs: string[]
  readonly modes: ReturnType<typeof resolveModes>
  readonly isTypeScript: boolean
  private readonly aliases = new Map<string, { path: string; wildcard: boolean; prefixOnly?: boolean }>()
  private readonly moduleExtensions: string[]
  private readonly exclude: (path: string) => boolean

  constructor(readonly options: ResolveProjectOptions = {}) {
    this.root = resolve(options.root ?? process.cwd())
    const src = join(this.root, 'src')
    this.srcDirs = options.srcDirs ?? (existsSync(src) && statSync(src).isDirectory() ? ['src'] : ['.'])
    this.moduleExtensions = [...new Set([...MODULE_EXTENSIONS, ...options.resolveExtensions ?? []])]
    this.modes = resolveModes(options.mode)
    this.exclude = picomatch([...DEFAULT_EXCLUDE, ...(options.includeTests ? [] : TEST_PATHS), ...options.exclude ?? []], { dot: true })

    const visited = new Map<string, string | undefined>()
    const load = (filename: string): string | undefined => {
      const file = configPath(filename)
      if (visited.has(file) || !existsSync(file)) return visited.get(file)
      visited.set(file, undefined)
      const config = readJsonc<TsConfig>(file)
      const directory = dirname(file)
      let inheritedBase: string | undefined
      for (const parent of [config.extends ?? []].flat()) {
        if (parent.startsWith('.') || isAbsolute(parent)) inheritedBase = load(resolve(directory, parent)) ?? inheritedBase
      }
      const { baseUrl, paths } = config.compilerOptions ?? {}
      const base = baseUrl === undefined ? inheritedBase : resolve(directory, baseUrl)
      visited.set(file, base)
      for (const [key, targets] of Object.entries(paths ?? {})) {
        const target = targets[0]
        if (!target) continue
        if (key.endsWith('/*') && target.endsWith('/*')) {
          this.aliases.set(key.slice(0, -2), { path: resolve(base ?? directory, target.slice(0, -2)), wildcard: true, prefixOnly: true })
        } else if (!key.includes('*') && !target.includes('*')) {
          this.aliases.set(key, { path: resolve(base ?? directory, target), wildcard: false })
        }
      }
      for (const reference of config.references ?? []) load(resolve(directory, reference.path))
      return base
    }
    for (const name of ['tsconfig.json', 'tsconfig.app.json', 'tsconfig.web.json']) load(join(this.root, name))
    for (const [key, path] of Object.entries(options.alias ?? {})) {
      const alias = key.replace(/(?:\/\*)?\/+$/, '').replace(/\/\*$/, '')
      this.aliases.set(alias, {
        path: resolve(this.root, path.replace(/(?:\/\*)?\/+$/, '').replace(/\/\*$/, '')),
        wildcard: true,
        prefixOnly: key.includes('/*') || this.aliases.get(alias)?.prefixOnly,
      })
    }
    this.isTypeScript = visited.size > 0 || globSync('tsconfig*.json', { cwd: this.root }).length > 0
      || this.sourceFiles().some(file => /\.(?:[cm]?ts|tsx)$/.test(file))
  }

  sourceFiles(): string[] {
    const dirs = this.options.includeTests && !this.options.srcDirs ? ['.'] : this.srcDirs
    const files = dirs.flatMap(dir => globSync('**/*.{ts,tsx,js,jsx,mts,mjs,cts,cjs,vue}', {
      cwd: resolve(this.root, dir), expandDirectories: false, absolute: true,
      ignore: GENERATED_EXCLUDE,
    }))
    return [...new Set(files)].filter(file => this.includes(file)).sort()
  }

  inSourceRoots(file: string): boolean {
    const absolute = resolve(this.root, file)
    return this.srcDirs.some(dir => inside(relative(resolve(this.root, dir), absolute)))
  }

  includes(file: string): boolean {
    const absolute = resolve(this.root, file)
    const path = relative(this.root, absolute)
    return SOURCE_EXTENSIONS.test(absolute) && !this.exclude(path)
      && (this.inSourceRoots(absolute)
        || (this.options.includeTests === true && !this.options.srcDirs && inside(path) && isTestPath(path)))
  }

  isTestFile(file: string): boolean {
    return isTestPath(relative(this.root, resolve(this.root, file)))
  }

  private cachedDiscoveredSources?: string[]

  /**
   * Non-test source files discovered within `srcDirs`, before user `exclude` rules.
   * `sourceFiles()` narrows this to the executed scope.
   */
  discoveredSourceFiles(): string[] {
    if (this.cachedDiscoveredSources) return this.cachedDiscoveredSources
    const excluded = picomatch(DEFAULT_EXCLUDE, { dot: true })
    const files = this.srcDirs.flatMap(dir => globSync('**/*.{ts,tsx,js,jsx,mts,mjs,cts,cjs,vue}', {
      cwd: resolve(this.root, dir), expandDirectories: false, absolute: true, ignore: GENERATED_EXCLUDE,
    }))
    this.cachedDiscoveredSources = [...new Set(files)]
      .filter(file => SOURCE_EXTENSIONS.test(file) && !isTestPath(relative(this.root, file))
        && this.inSourceRoots(file)
        && !excluded(relative(this.root, file)))
      .sort()
    return this.cachedDiscoveredSources
  }

  private cachedOutOfScopeEntries?: string[]

  /**
   * Root-relative paths of application entry modules (for example root HTML `<script type="module">` entries)
   * that resolve to concrete project source files outside `srcDirs`.
   */
  outOfScopeEntryFiles(): string[] {
    if (this.cachedOutOfScopeEntries) return this.cachedOutOfScopeEntries
    const excluded = picomatch(DEFAULT_EXCLUDE, { dot: true })
    const resolveImport = (from: string, specifier: string) => {
      const path = specifier.startsWith('/') && !isFile(specifier) ? resolve(this.root, '.' + specifier)
        : this.resolveLocal(specifier, dirname(from))
      return path && this.concreteFiles(path).find(file => SOURCE_EXTENSIONS.test(file)
        && inside(relative(this.root, file)) && !relative(this.root, file).split('/').includes('node_modules'))
    }
    const entries = applicationEntryGroups(this.root, (specifier, html) => {
      const path = specifier.split(/[?#]/, 1)[0]
      if (!path || /^(?:\/\/|[\w+.-]+:)/.test(path)) return
      return resolveImport(html, path.startsWith('.') || path.startsWith('/') ? path : './' + path)
    }).flat()
    this.cachedOutOfScopeEntries = [...new Set(entries)]
      .filter(file => {
        const rel = relative(this.root, file)
        return SOURCE_EXTENSIONS.test(file) && inside(rel) && !this.inSourceRoots(file)
          && !isTestPath(rel) && !excluded(rel)
      })
      .map(file => relative(this.root, file))
      .sort()
    return this.cachedOutOfScopeEntries
  }

  private cachedDiscoveredTests?: string[]

  /** Test files the project contains, before user `exclude` rules. */
  discoveredTestFiles(): string[] {
    if (this.cachedDiscoveredTests) return this.cachedDiscoveredTests
    const excluded = picomatch(DEFAULT_EXCLUDE, { dot: true })
    const files = (this.options.srcDirs ?? ['.']).flatMap(dir => globSync('**/*.{ts,tsx,js,jsx,mts,mjs,cts,cjs,vue}', {
      cwd: resolve(this.root, dir), expandDirectories: false, absolute: true, ignore: GENERATED_EXCLUDE,
    }))
    this.cachedDiscoveredTests = [...new Set(files)]
      .filter(file => isTestPath(relative(this.root, file)) && !excluded(relative(this.root, file)))
      .sort()
    return this.cachedDiscoveredTests
  }

  private cachedTestFiles?: string[]

  /**
   * Test files in the executed scan scope, independent of `includeTests`.
   * Used to report tests a scan skipped instead of silently ignoring them.
   */
  testFiles(): string[] {
    if (this.cachedTestFiles) return this.cachedTestFiles
    const excluded = this.options.exclude?.length ? picomatch(this.options.exclude, { dot: true }) : () => false
    this.cachedTestFiles = this.discoveredTestFiles().filter(file => !excluded(relative(this.root, file)))
    return this.cachedTestFiles
  }

  resolveLocal(from: string, directory: string): string | undefined {
    if (from.startsWith('.') || isAbsolute(from)) return resolve(directory, from)
    for (const [alias, entry] of [...this.aliases].sort(([a], [b]) => b.length - a.length)) {
      if (from === alias && !entry.prefixOnly) return entry.path
      if (entry.wildcard && from.startsWith(`${alias}/`)) return resolve(entry.path, from.slice(alias.length + 1))
    }
  }

  private moduleFiles(stem: string): string[] {
    return [stem, ...this.moduleExtensions.map(extension => stem + extension)].filter(isFile)
  }

  private concreteFiles(path: string): string[] {
    if (isFile(path)) return [path]
    const extension = SCRIPT_EXTENSION.exec(path)?.[0]
    if (extension) return (TS_REPLACEMENTS[extension] ?? []).map(ext => path.slice(0, -extension.length) + ext).filter(isFile)
    if (path.endsWith('.vue') || path.endsWith('.json')) return []
    const files = this.moduleFiles(path)
    if (files.length || isFile(join(path, 'package.json'))) return files
    return this.moduleFiles(join(path, 'index'))
  }

  private shortenModule(file: string): string {
    const stem = file.replace(SCRIPT_EXTENSION, '')
    const concrete = this.concreteFiles(file)
    if (stem !== file && this.moduleFiles(stem).some(candidate => !concrete.includes(candidate))) return file
    if (!stem.endsWith('/index') || concrete.length > 1) return stem
    const directory = dirname(stem)
    if (this.moduleFiles(directory).length || isFile(join(directory, 'package.json'))) return stem
    const indexes = this.moduleFiles(stem)
    return indexes.some(candidate => !concrete.includes(candidate)) ? stem : directory
  }

  aliasFor(absPath: string, keepExtension: boolean, importingFile?: string): string | undefined {
    const file = resolve(absPath)
    const target = keepExtension ? file : this.shortenModule(file)
    const relativePath = () => {
      if (!importingFile) return
      const path = relative(dirname(importingFile), target)
      return path === '..' || path.startsWith('../') ? path : path ? `./${path}` : './'
    }
    // A nested repository must not depend on host-only aliases, even for its own files.
    const owner = importingFile ? this.repositoryRoot(importingFile) : undefined
    if (owner && owner !== this.root) return relativePath()
    for (const [alias, entry] of [...this.aliases].reverse().sort(([, a], [, b]) => b.path.length - a.path.length)) {
      if ((file === entry.path && !entry.prefixOnly) || (!entry.wildcard && this.sameFile(file, entry.path))) return alias
      const suffix = relative(entry.path, file)
      if (entry.wildcard && suffix && inside(suffix)) {
        const shortened = relative(entry.path, target)
        // A tsconfig paths entry like @/* only matches specifiers with a suffix.
        const path = shortened === '' && entry.prefixOnly ? suffix.replace(SCRIPT_EXTENSION, '')
          : inside(shortened) ? shortened : suffix
        return path ? `${alias}/${path}` : alias
      }
    }
    if (importingFile) return relativePath()
  }

  private readonly repositoryRoots = new Map<string, string | undefined>()
  private cachedSubmodules?: Set<string>

  private submoduleRoots(): Set<string> {
    if (this.cachedSubmodules) return this.cachedSubmodules
    const roots = new Set<string>()
    const file = join(this.root, '.gitmodules')
    if (isFile(file)) {
      let submodule = false
      try {
        for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
          if (/^\s*\[/.test(line)) submodule = /^\s*\[\s*submodule\s+"/i.test(line)
          const match = submodule ? /^\s*path\s*=\s*(?:"([^"]+)"|([^;#]+))/i.exec(line) : null
          const path = match?.[1] ?? match?.[2]?.trim()
          if (path) roots.add(resolve(this.root, path))
        }
      } catch {
        // An unreadable .gitmodules cannot declare ownership.
      }
    }
    this.cachedSubmodules = roots
    return roots
  }

  /** Nearest Git repository root (the project root or a nested repository) that owns this file. */
  repositoryRoot(file: string): string | undefined {
    const absolute = resolve(this.root, file)
    const declared = this.submoduleRoots()
    const visited: string[] = []
    let owner: string | undefined
    for (let directory = dirname(absolute); ; directory = dirname(directory)) {
      if (this.repositoryRoots.has(directory)) {
        owner = this.repositoryRoots.get(directory)
        break
      }
      visited.push(directory)
      if (declared.has(directory) || existsSync(join(directory, '.git'))) {
        owner = directory
        break
      }
      if (directory === this.root || !inside(relative(this.root, directory))) break
    }
    for (const directory of visited) this.repositoryRoots.set(directory, owner)
    return owner
  }

  /** True when the importing file lives in a nested repository and the target does not. */
  crossRepositoryImport(importer: string, target: string): boolean {
    const owner = this.repositoryRoot(importer)
    return !!owner && owner !== this.root && this.repositoryRoot(target) !== owner
  }

  private readonly packageRoots = new Map<string, string | undefined>()

  /** Resolve an installed package directory using Node resolution, then a bounded node_modules walk. */
  resolvePackageRoot(name: string): string | undefined {
    if (this.packageRoots.has(name)) return this.packageRoots.get(name)
    let root: string | undefined
    try {
      root = dirname(createRequire(join(this.root, 'package.json')).resolve(name + '/package.json'))
    } catch {
      for (let directory = this.root; ; directory = dirname(directory)) {
        const candidate = join(directory, 'node_modules', name)
        if (isFile(join(candidate, 'package.json'))) {
          root = candidate
          break
        }
        if (dirname(directory) === directory) break
      }
    }
    this.packageRoots.set(name, root)
    return root
  }

  private cachedElementPlus?: boolean

  /** Evidence that the project uses Element Plus beyond a hand-maintained registry. */
  declaresElementPlus(): boolean {
    if (this.cachedElementPlus !== undefined) return this.cachedElementPlus
    let used = false
    const manifest = join(this.root, 'package.json')
    if (isFile(manifest)) {
      try {
        const pkg = readJsonc<Record<string, Record<string, unknown> | undefined>>(manifest)
        used = ['dependencies', 'devDependencies', 'peerDependencies'].some(section =>
          !!pkg[section] && Object.hasOwn(pkg[section]!, 'element-plus'))
      } catch {
        // Ignore a malformed manifest; config evidence can still apply.
      }
    }
    if (!used) {
      const configs = [
        findViteConfig(this.root),
        ...findVitestConfigs(this.root),
        ...globSync(['vite*.config.*', 'vitest*.config.*'], { cwd: this.root, absolute: true }),
      ].filter((file): file is string => !!file)
      for (const config of new Set(configs)) {
        try {
          if (readFileSync(config, 'utf8').includes('ElementPlusResolver')) {
            used = true
            break
          }
        } catch {
          // Unreadable configuration files are reported by config discovery instead.
        }
      }
    }
    this.cachedElementPlus = used
    return used
  }

  sameFile(a: string | undefined, b: string): boolean {
    if (!a) return false
    const first = resolve(a)
    const second = resolve(b)
    if (first === second) return true
    const firstFiles = this.concreteFiles(first)
    const secondFiles = this.concreteFiles(second)
    if (firstFiles.length || secondFiles.length) {
      return firstFiles.length === 1 && secondFiles.length === 1 && firstFiles[0] === secondFiles[0]
    }
    if ([first, second].some(file => isFile(join(file, 'package.json')))) return false
    const normalize = (file: string) => file.replace(SCRIPT_EXTENSION, '').replace(/\/index$/, '')
    return normalize(first) === normalize(second)
  }

  private cachedApps?: ReturnType<typeof collectGlobalRegistrations>
  private readonly reachableFromRoot = new Map<string, Set<string>>()

  invalidateEntryCache(): void {
    this.cachedApps = undefined
    this.reachableFromRoot.clear()
    this.cachedStylePackages = undefined
  }

  private computeAppRegistrations(overrides?: ReadonlyMap<string, string>) {
    const programs = new Map<string, Program>()
    const dependencies = new Map<string, string[]>()
    const resolveImport = (from: string, specifier: string) => {
      const path = specifier.startsWith('/') && !isFile(specifier) ? resolve(this.root, '.' + specifier)
        : this.resolveLocal(specifier, dirname(from))
      return path && this.concreteFiles(path).find(file => SOURCE_EXTENSIONS.test(file)
        && inside(relative(this.root, file)) && !relative(this.root, file).split('/').includes('node_modules'))
    }
    const entries = applicationEntryGroups(this.root, (specifier, html) => {
      const path = specifier.split(/[?#]/, 1)[0]
      if (!path || /^(?:\/\/|[\w+.-]+:)/.test(path)) return
      return resolveImport(html, path.startsWith('.') || path.startsWith('/') ? path : './' + path)
    })
    const visit = (file: string) => {
      if (dependencies.has(file)) return
      const links: string[] = []
      dependencies.set(file, links)
      let source: string
      try { source = overrides?.get(file) ?? readFileSync(file, 'utf8') } catch { return }
      function collect(program: Program, target: (path: string) => void) {
        for (const statement of program.body) {
          const specifier = sourceOf(statement)
          if (specifier) target(specifier)
        }
      }
      const add = (specifier: string) => {
        const target = resolveImport(file, specifier)
        if (target) links.push(target)
      }
      if (file.endsWith('.vue')) {
        const { descriptor, errors } = parse(source, { filename: file })
        if (errors.length) return
        for (const block of [descriptor.script, descriptor.scriptSetup]) {
          if (!block) continue
          if (block.src) add(block.src)
          else {
            const parsed = parseSync(file + '.' + (block.lang ?? 'js'), block.content)
            if (!parsed.errors.length) collect(parsed.program, add)
          }
        }
      } else {
        const parsed = parseSync(file, source)
        if (parsed.errors.length) return
        programs.set(file, parsed.program)
        collect(parsed.program, add)
      }
      links.forEach(visit)
    }
    entries.flat().forEach(visit)
    const apps = collectGlobalRegistrations(programs, entries, dependencies, resolveImport)
    const reachableMap = new Map<string, Set<string>>()
    for (const app of apps) {
      if (!app.root || reachableMap.has(app.root)) continue
      const reachable = new Set([app.root])
      for (const file of reachable) for (const imported of dependencies.get(file) ?? []) reachable.add(imported)
      reachableMap.set(app.root, reachable)
    }
    return { apps, reachableMap }
  }

  private readonly overrideAppsCache = new WeakMap<
    ReadonlyMap<string, string>,
    { apps: ReturnType<typeof collectGlobalRegistrations>; reachableMap: Map<string, Set<string>> }
  >()

  private appRegistrations(overrides?: ReadonlyMap<string, string>) {
    if (overrides?.size) {
      let cached = this.overrideAppsCache.get(overrides)
      if (!cached) {
        cached = this.computeAppRegistrations(overrides)
        this.overrideAppsCache.set(overrides, cached)
      }
      return cached
    }
    if (!this.cachedApps) {
      const computed = this.computeAppRegistrations()
      this.cachedApps = computed.apps
      this.reachableFromRoot.clear()
      for (const [key, value] of computed.reachableMap) this.reachableFromRoot.set(key, value)
    }
    return { apps: this.cachedApps, reachableMap: this.reachableFromRoot }
  }

  registeredApps(overrides?: ReadonlyMap<string, string>): ReturnType<typeof collectGlobalRegistrations> {
    return this.appRegistrations(overrides).apps
  }

  globalRegistrations(file?: string, overrides?: ReadonlyMap<string, string>): { components: Set<string>; directives: Set<string> } {
    const { apps, reachableMap } = this.appRegistrations(overrides)
    const local = file ? apps.filter(app => (app.root ? reachableMap.get(app.root) : app.entryModules)?.has(file)) : []
    const relevant = local.length === 1 ? local : apps
    const intersection = (kind: 'components' | 'directives') => new Set([...(relevant[0]?.[kind] ?? [])]
      .filter(name => relevant.every(app => app[kind].has(name))))
    return { components: intersection('components'), directives: intersection('directives') }
  }

  /** Resolve a local module path to its concrete script or Vue source file. */
  sourceModule(path: string): string | undefined {
    return this.concreteFiles(path).find(file => SOURCE_EXTENSIONS.test(file))
  }

  private cachedStylePackages?: Set<string>

  detectedStylePackages(): Set<string> {
    if (this.cachedStylePackages) return this.cachedStylePackages
    this.cachedStylePackages = entryStylePackages(this.root, isFile,
      (specifier, directory) => this.resolveLocal(specifier, directory),
      path => this.sourceModule(path))
    return this.cachedStylePackages
  }
}
