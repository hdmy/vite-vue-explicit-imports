import { resolve } from 'pathe'
import { isFile, Project } from './project'
import { assertRegistryReady, loadRegistry } from './registry'
import type { Registry } from './registry'
import type { ConfigDependencyGraph, GeneratedFile, PluginUsage } from './config-graph'
import type { TestRegistryOption, TestRegistrySource } from './types'

export interface ResolvedProjectRegistries {
  registry: Registry
  testRegistry?: Registry
  testRegistrySource: TestRegistrySource
}

export interface ResolveRegistryOptions {
  testRegistry?: TestRegistryOption
  configGraph?: ConfigDependencyGraph
  /** Test files are part of this scan and fall back to the application registry. */
  includesTests?: boolean
  /** Throw the CLI guidance when test files are scanned without any usable test registry. */
  requireTestRegistry?: boolean
  /** Assert that a dedicated test registry satisfies every active category mode. */
  assertTestRegistryReady?: boolean
}

export interface ConfigGraphOwnership {
  isAppUsage: (usage: PluginUsage) => boolean
  isVitestUsage: (usage: PluginUsage) => boolean
  isVitestOnlyUsage: (usage: PluginUsage) => boolean
  isVitestOnlyFile: (file: GeneratedFile) => boolean
  isVitestSharedFile: (file: GeneratedFile) => boolean
}

/**
 * Determine whether each config plugin usage and generated output belongs to Vite (app),
 * Vitest (test), or both, following local config import reachability.
 */
export function classifyConfigGraph(graph: ConfigDependencyGraph): ConfigGraphOwnership {
  const byFile = new Map(graph.configs.map(config => [config.file, config]))
  const reachable = (kind: 'vite' | 'vitest') => {
    const visited = new Set<string>()
    const stack = graph.configs.filter(config => config.kind === kind).map(config => config.file)
    while (stack.length) {
      const file = stack.pop()!
      if (visited.has(file)) continue
      visited.add(file)
      for (const imported of byFile.get(file)?.imports ?? []) {
        if (!visited.has(imported)) stack.push(imported)
      }
    }
    return visited
  }
  const appConfigs = reachable('vite')
  const vitestConfigs = reachable('vitest')
  const isVitestUsage = (usage: PluginUsage) => usage.configKind === 'vitest' || vitestConfigs.has(usage.configFile)
  const isAppUsage = (usage: PluginUsage) => usage.configKind === 'vite' || appConfigs.has(usage.configFile)
    || (usage.configKind === 'shared' && !vitestConfigs.has(usage.configFile))
  const isVitestOnlyUsage = (usage: PluginUsage) => isVitestUsage(usage) && !isAppUsage(usage)
  const isVitestOnlyFile = (file: GeneratedFile) => file.generators.length > 0 && file.generators.every(isVitestOnlyUsage)
  const isVitestSharedFile = (file: GeneratedFile) => !isVitestOnlyFile(file) && file.generators.some(isVitestUsage)
  return { isAppUsage, isVitestUsage, isVitestOnlyUsage, isVitestOnlyFile, isVitestSharedFile }
}

function mergeRegistry(target: Registry, extra: Registry): void {
  target.sources.imports ??= extra.sources.imports
  target.sources.components ??= extra.sources.components
  for (const [name, item] of extra.imports) if (!target.imports.has(name)) target.imports.set(name, item)
  for (const [name, item] of extra.components) if (!target.components.has(name)) target.components.set(name, item)
  for (const [name, item] of extra.directives) if (!target.directives.has(name)) target.directives.set(name, item)
}

function registryKeyFor(kind: GeneratedFile['kind']): 'importsDts' | 'componentsDts' | 'unimportItems' | undefined {
  return kind === 'imports-dts' ? 'importsDts' : kind === 'components-dts' ? 'componentsDts'
    : kind === 'unimport-items' ? 'unimportItems' : undefined
}

function loadSingle(project: Project, key: 'importsDts' | 'componentsDts' | 'unimportItems', file: string): Registry {
  return loadRegistry(new Project({ ...project.options, importsDts: undefined, unimportItems: undefined,
    componentsDts: undefined, [key]: file }), false)
}

/**
 * Resolve the application registry plus the registry used for test files.
 * Lifecycle, audit and session discovery share this so test scope never drifts between commands.
 */
export function resolveProjectRegistries(project: Project, options: ResolveRegistryOptions = {}): ResolvedProjectRegistries {
  const graph = options.configGraph
  const ownership = graph ? classifyConfigGraph(graph) : undefined
  const vitestOnlyPaths = new Set<string>()
  const vitestOnlyFiles: GeneratedFile[] = []
  const vitestSharedFiles: GeneratedFile[] = []
  let hasIsolatedVitest = false

  if (graph && ownership) {
    for (const file of graph.generatedFiles) {
      if (!registryKeyFor(file.kind)) continue
      if (ownership.isVitestOnlyFile(file)) {
        vitestOnlyPaths.add(file.path)
        hasIsolatedVitest = true
      }
    }
    if (!hasIsolatedVitest) {
      hasIsolatedVitest = graph.plugins.some(usage => usage.plugin !== 'vite-vue-explicit-imports' && ownership.isVitestOnlyUsage(usage))
    }
  }

  // Never let Vitest-only generated files at conventional paths pollute the application registry.
  const registry = loadRegistry(project, true, vitestOnlyPaths.size ? vitestOnlyPaths : undefined)
  const appSources = new Set(Object.values(registry.sources))

  if (graph && ownership) {
    for (const file of graph.generatedFiles) {
      if (!file.exists || file.empty === undefined) continue
      const key = registryKeyFor(file.kind)
      if (!key) continue
      if (ownership.isVitestOnlyFile(file)) {
        vitestOnlyFiles.push(file)
        continue
      }
      if (ownership.isVitestSharedFile(file)) vitestSharedFiles.push(file)
      if (appSources.has(file.path)) continue
      if (key === 'componentsDts' ? project.options.componentsDts : project.options.importsDts || project.options.unimportItems) continue
      mergeRegistry(registry, loadSingle(project, key, file.path))
      appSources.add(file.path)
    }
  }

  let testRegistry: Registry | undefined
  let testRegistrySource: TestRegistrySource = 'none'
  const testOption = options.testRegistry
  const includesTests = options.includesTests ?? true
  if (testOption !== undefined && testOption !== true) {
    for (const file of Object.values(testOption)) {
      if (file !== undefined && !isFile(resolve(project.root, file))) throw new Error(`Test registry file does not exist: ${file}`)
    }
    const testProject = new Project({ ...project.options, importsDts: undefined, unimportItems: undefined,
      componentsDts: undefined, ...testOption })
    testRegistry = loadRegistry(testProject, false)
    if (options.assertTestRegistryReady) {
      try {
        assertRegistryReady(testProject, testRegistry)
      } catch (error) {
        throw new Error(`Test registry: ${(error as Error).message}`, { cause: error })
      }
    }
    testRegistrySource = includesTests ? 'dedicated' : 'none'
  } else if (testOption === true) {
    testRegistrySource = includesTests ? 'shared' : 'none'
  } else if (graph && ownership && hasIsolatedVitest) {
    testRegistry = { imports: new Map(), components: new Map(), directives: new Map(), sources: {} }
    for (const file of [...vitestOnlyFiles, ...vitestSharedFiles]) {
      const key = registryKeyFor(file.kind)
      if (key) mergeRegistry(testRegistry, loadSingle(project, key, file.path))
    }
    const loadedTestSources = Boolean(testRegistry.sources.imports || testRegistry.sources.components)
    if (options.assertTestRegistryReady) {
      const vitestUsages = graph.plugins.filter(usage => usage.plugin !== 'vite-vue-explicit-imports' && ownership.isVitestUsage(usage))
      const vitestHasImports = vitestUsages.some(usage => usage.plugin === 'unplugin-auto-import' || usage.capabilities.includes('script-imports'))
      const vitestHasComponents = vitestUsages.some(usage => usage.plugin === 'unplugin-vue-components'
        || usage.capabilities.includes('template-components') || usage.capabilities.includes('template-directives'))
      const testProject = new Project({
        ...project.options,
        importsDts: undefined,
        unimportItems: undefined,
        componentsDts: undefined,
        mode: {
          imports: vitestHasImports ? project.modes.imports : 'off',
          components: vitestHasComponents ? project.modes.components : 'off',
          directives: vitestHasComponents ? project.modes.directives : 'off',
        },
      })
      try {
        assertRegistryReady(testProject, testRegistry)
      } catch (error) {
        throw new Error(`Test registry: ${(error as Error).message}`, { cause: error })
      }
    }
    if (options.requireTestRegistry && !loadedTestSources) {
      throw new Error('Select the registry for the included tests with --test-unimport-items/--test-imports-dts and/or --test-components-dts. '
        + 'Use --share-test-registry (testRegistry: true) only when the application registry also applies to tests.')
    }
    testRegistrySource = includesTests && loadedTestSources ? 'auto-discovered' : 'none'
  } else if (options.requireTestRegistry) {
    throw new Error('Select the registry for the included tests with --test-unimport-items/--test-imports-dts and/or --test-components-dts. '
      + 'Use --share-test-registry (testRegistry: true) only when the application registry also applies to tests.')
  } else if (includesTests) {
    testRegistrySource = 'shared'
  }

  return { registry, testRegistry, testRegistrySource }
}
