import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { dirname, isAbsolute, relative, resolve } from 'pathe'
import picomatch from 'picomatch'
import type { ResolvedConfig } from 'vite'
import pkg from '../package.json'
import { analyzeFile } from './analyze'
import { createWriteBoundary, findNestedGitRepos } from './boundary'
import { discoverConfigDependencies } from './config-graph'
import type { ConfigDependencyGraph } from './config-graph'
import {
  analyzeGlobalDirectives, applyGlobalDirectiveToEntry, planGlobalDirectiveDeclaration,
} from './directives'
import type { GlobalDirectivePlanItem, PlannedDeclarationEdit } from './directives'
import { applyFixes } from './fix'
import { applyCleanup } from './lifecycle-files'
import type { CleanupSnapshot } from './lifecycle-files'
import { findViteConfig, Project } from './project'
import { resolveProjectRegistries } from './registries'
import { assertRegistryReady } from './registry'
import type { Registry } from './registry'
import { countFindings, migrationCompleteness, reportPath, scanStatus, sortDiagnostics, sortFindings, summarizeByDirectory, writeReport } from './report'
import type {
  ExplicitImportsOptions, Finding, NormalizedReport, ScanDiagnostic, SkippedFile, SourceScope, TestRegistryOption,
  TestRegistrySource, TestScope,
} from './types'

export interface SessionOptions extends ExplicitImportsOptions {
  config?: string
  paths?: string[]
  testRegistry?: TestRegistryOption
}

export interface Session {
  project: Project
  registry: Registry
  testRegistry?: Registry
  /** Where the registry for included test files came from, when not inferable from `testRegistry`. */
  testRegistrySource?: TestRegistrySource
  files: string[]
  paths?: string[]
  configError?: string
  diagnostics?: ScanDiagnostic[]
  testScope?: TestScope
  sourceScope?: SourceScope
}

/** A session returned by `openSession()`, with diagnostics and scope snapshots populated. */
export interface OpenedSession extends Session {
  diagnostics: ScanDiagnostic[]
  testScope: TestScope
  sourceScope: SourceScope
}

/** Test coverage of this session: discovered, included, skipped, and the registry behind included tests. */
export function sessionTestScope(session: Pick<Session, 'project' | 'files' | 'testRegistry' | 'testRegistrySource'>): TestScope {
  const includedFiles = session.files.filter(file => session.project.isTestFile(file))
  const included = new Set(includedFiles)
  const discovered = session.project.discoveredTestFiles()
  const registry: TestRegistrySource = !includedFiles.length ? 'none'
    : session.testRegistrySource ?? (session.testRegistry ? 'dedicated' : 'shared')
  return {
    discovered: discovered.length,
    included: includedFiles.length,
    skipped: discovered.filter(file => !included.has(file)).length,
    registry,
    includeTests: Boolean(session.project.options.includeTests),
  }
}

/** Non-test source coverage of this session, separating partial batches and empty scans from project-wide scans. */
export function sessionSourceScope(session: Pick<Session, 'project' | 'files' | 'paths'>): SourceScope {
  const discovered = session.project.discoveredSourceFiles()
  const includedFiles = session.files.filter(file => !session.project.isTestFile(file))
  const included = new Set(includedFiles)
  const skipped = discovered.filter(file => !included.has(file)).length
  const paths = session.paths ? [...session.paths] : []
  const empty = session.files.length === 0
  const outOfScopeEntries = session.project.outOfScopeEntryFiles()
  const discoveredTests = paths.length ? session.project.discoveredTestFiles() : []
  const outOfScopePaths = [...new Set(paths.flatMap(rawPath => {
    const absolute = resolve(session.project.root, rawPath)
    const rel = relative(session.project.root, absolute)
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel) || !existsSync(absolute)) return []
    const prefix = absolute.endsWith('/') ? absolute : absolute + '/'
    const matched = session.files.some(file => file === absolute || file.startsWith(prefix))
    if (matched || session.project.inSourceRoots(absolute) || session.project.isTestFile(absolute)) return []
    if (discoveredTests.some(file => file === absolute || file.startsWith(prefix))) return []
    return [rel]
  }))].sort()
  return {
    kind: skipped > 0 || empty || outOfScopeEntries.length > 0 || outOfScopePaths.length > 0 ? 'partial' : 'project',
    roots: [...session.project.srcDirs],
    discovered: discovered.length,
    included: includedFiles.length,
    skipped,
    paths,
    empty,
    outOfScopeEntries,
    ...(outOfScopePaths.length ? { outOfScopePaths } : {}),
  }
}

const BARE_PACKAGE_SPECIFIER = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:\/.*)?$/i

function packageRootName(specifier: string): string {
  return specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0]
}

function exactBarePackageFind(find: string | RegExp, root: string): string | undefined {
  let literal: string | undefined
  if (typeof find === 'string') {
    literal = find
  } else if (find instanceof RegExp) {
    // Only allow exact anchored bare package literals such as /^lodash$/ or /^vue-i18n$/.
    const match = /^\^((?:@[a-z0-9-~][a-z0-9-._~]*\\?\/)?[a-z0-9-~][a-z0-9-._~]*(?:\\?\/[a-z0-9-._~\\]+)*)\$$/i.exec(find.source)
    if (!match) return undefined
    literal = match[1].replace(/\\([/.])/g, '$1')
    if (/[\\^$*+?()[\]{}|]/.test(literal)) return undefined
  }
  if (!literal || !BARE_PACKAGE_SPECIFIER.test(literal)) return undefined
  const firstSegment = literal.split('/')[0]
  if (existsSync(resolve(root, literal)) || (firstSegment && !firstSegment.startsWith('@') && existsSync(resolve(root, firstSegment)))) {
    return undefined
  }
  return literal
}

function isSafeNonLocalPackageAlias(find: string | RegExp, replacement: string, root: string): boolean {
  if (!replacement || /\$[\d&`']/.test(replacement)) return false
  const findPackage = exactBarePackageFind(find, root)
  if (!findPackage) return false
  const normalized = replacement.replace(/\\/g, '/')
  if (/(?:^|\/)node_modules(?:\/|$)/.test(normalized)) return true
  if (isAbsolute(replacement) || replacement.startsWith('.') || replacement.startsWith('/')) return false
  if (/^[a-zA-Z]:[\\/]/.test(replacement)) return false
  if (!BARE_PACKAGE_SPECIFIER.test(replacement)) return false
  const firstSegment = normalized.split('/')[0]
  if (existsSync(resolve(root, replacement)) || (firstSegment && !firstSegment.startsWith('@') && existsSync(resolve(root, firstSegment)))) {
    return false
  }
  // Only ignore bare-to-bare package aliases when targeting the same package root (e.g. vue-i18n -> vue-i18n/dist/...)
  // or a package demonstrably installed in node_modules.
  const targetRoot = packageRootName(normalized)
  return targetRoot === packageRootName(findPackage) || existsSync(resolve(root, 'node_modules', targetRoot))
}

export function normalizeViteAliases(aliases: ResolvedConfig['resolve']['alias'], root: string, diagnostics: ScanDiagnostic[] = [], file?: string): Record<string, string> {
  const paths = new Map<string, string>()
  const seen = new Set<string>()
  for (const { find, replacement, customResolver } of aliases) {
    // Vite injects these browser-runtime aliases even in projects without any user aliases.
    if (find instanceof RegExp && ['^\\/?@vite\\/env', '^\\/?@vite\\/client'].includes(find.source)
      && replacement.startsWith('/@fs/') && /\/vite\/dist\/client\/(?:env|client)\.mjs$/.test(replacement) && !customResolver) continue
    if (typeof find === 'string') {
      if (!find || seen.has(find)) continue
      seen.add(find)
      if (!customResolver && (isAbsolute(replacement) || replacement.startsWith('.'))) {
        paths.set(find, resolve(root, replacement))
        continue
      }
      if (!customResolver && isSafeNonLocalPackageAlias(find, replacement, root)) continue
    } else if (!customResolver && isSafeNonLocalPackageAlias(find, replacement, root)) {
      continue
    }
    diagnostics.push({ code: 'alias-fallback', severity: 'warning', file,
      message: `Vite alias ${String(find)} cannot be represented as a static path. Using supported project aliases where available.` })
  }
  return Object.fromEntries(paths)
}

export function vueCustomElement(config: ResolvedConfig): ExplicitImportsOptions['isCustomElement'] {
  const api = config.plugins.find(plugin => plugin.name === 'vite:vue')?.api as {
    options?: { template?: { compilerOptions?: Pick<ExplicitImportsOptions, 'isCustomElement'> } }
  } | undefined
  const predicate = api?.options?.template?.compilerOptions?.isCustomElement
  if (typeof predicate === 'function') return predicate
}

export async function openSession(options: SessionOptions = {}): Promise<OpenedSession> {
  const root = resolve(options.root ?? process.cwd())
  const configFile = options.config === undefined
    ? findViteConfig(root)
    : resolve(root, options.config)
  let viteAliases: Record<string, string> = {}
  let resolveExtensions: string[] | undefined
  let isCustomElement: ExplicitImportsOptions['isCustomElement']
  const diagnostics: ScanDiagnostic[] = []
  let configError: string | undefined
  if (configFile) {
    const previousCwd = process.cwd()
    try {
      // Align CWD with the target project root while loading Vite config so relative resolve('src')
      // aliases and plugin presets (e.g. unplugin-auto-import @vueuse/core) resolve against root.
      if (previousCwd !== root) process.chdir(root)
      // Prefer the project's Vite version when it can be resolved from the config.
      const vite = await (async () => {
        const require = createRequire(configFile)
        let entry: string
        try { entry = require.resolve('vite') } catch { return import('vite') }
        return import(pathToFileURL(entry).href) as Promise<typeof import('vite')>
      })()
      const viteApi = typeof vite.resolveConfig === 'function' ? vite : (vite as unknown as { default: typeof vite }).default
      const major = Number.parseInt(viteApi.version, 10)
      const config = major >= 6
        ? await viteApi.resolveConfig({ root, configFile, configLoader: 'runner' }, 'serve')
            .catch(() => viteApi.resolveConfig({ root, configFile, configLoader: 'bundle' }, 'serve'))
        : await resolveVite5Config(viteApi, root, configFile)
      resolveExtensions = config.resolve.extensions
      viteAliases = normalizeViteAliases(config.resolve.alias, config.root, diagnostics, configFile)
      isCustomElement = vueCustomElement(config)
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error)
      diagnostics.push({ code: 'vite-config-load-failed', severity: options.config === undefined ? 'warning' : 'error',
        file: configFile, message: 'Vite config aliases unavailable. Using project tsconfig and explicit aliases.', detail: configError })
    } finally {
      if (process.cwd() !== previousCwd) {
        try { process.chdir(previousCwd) } catch { /* ignore */ }
      }
    }
  }
  const project = new Project({ resolveExtensions, ...options, root,
    isCustomElement: options.isCustomElement ?? isCustomElement, alias: { ...viteAliases, ...options.alias } })
  const filters = options.paths?.map(path => {
    const absolute = resolve(root, path)
    const matches = picomatch(relative(root, absolute), { dot: true })
    return (file: string) => file === absolute || file.startsWith(absolute.endsWith('/') ? absolute : absolute + '/')
      || matches(relative(root, file))
  })
  const files = project.sourceFiles().filter(file => !filters?.length || filters.some(matches => matches(file)))
  const includesTests = files.some(file => project.isTestFile(file))
  const activeModes = Object.values(project.modes).some(mode => mode !== 'off')
  let configGraph: ConfigDependencyGraph | undefined
  try {
    configGraph = discoverConfigDependencies({ root, config: options.config })
  } catch {
    // Fall back to direct registry discovery when static config inspection fails.
  }
  const resolved = resolveProjectRegistries(project, {
    configGraph,
    testRegistry: includesTests && activeModes ? options.testRegistry : undefined,
    includesTests,
    requireTestRegistry: includesTests && activeModes,
    assertTestRegistryReady: includesTests && activeModes,
  })
  const onlyTests = files.length > 0 && files.every(file => project.isTestFile(file))
  const registry = resolved.testRegistry && onlyTests ? resolved.testRegistry : resolved.registry
  if (registry !== resolved.testRegistry) assertRegistryReady(project, registry)
  const paths = options.paths?.length ? options.paths : undefined
  const base = { project, registry, testRegistry: resolved.testRegistry, testRegistrySource: resolved.testRegistrySource,
    files, paths, configError, diagnostics }
  return {
    ...base,
    testScope: sessionTestScope(base),
    sourceScope: sessionSourceScope(base),
  }
}

async function resolveVite5Config(vite: typeof import('vite'), root: string, file: string) {
  // Vite 5 has no in-memory runner. Let Node load the config and ask Vite to resolve it.
  const module = await import(pathToFileURL(file).href)
  const config = typeof module.default === 'function'
    ? await module.default({ command: 'serve', mode: 'development', isSsrBuild: false, isPreview: false })
    : await module.default
  return vite.resolveConfig({ ...config, root, configFile: false }, 'serve')
}

function scan<T>(session: Session, collect: (analysis: ReturnType<typeof analyzeFile>, activeRegistry: Registry) => T) {
  const { project, registry, testRegistry, files } = session
  const diagnostics = [...(session.diagnostics ?? [])]
  const results: T[] = []
  for (const file of files) {
    let source: string
    try {
      source = readFileSync(file, 'utf8')
    } catch (error) {
      diagnostics.push({ code: 'file-read-error', severity: 'error', file,
        message: 'Could not read source file.', detail: error instanceof Error ? error.message : String(error) })
      continue
    }
    const activeRegistry = (project.isTestFile(file) && testRegistry) || registry
    const analysis = analyzeFile(file, source, project, activeRegistry)
    diagnostics.push(...analysis.diagnostics)
    results.push(collect(analysis, activeRegistry))
  }
  return { results, status: scanStatus(diagnostics), diagnostics: sortDiagnostics(diagnostics) }
}

export function check(session: Session, options: Pick<ExplicitImportsOptions, 'report'> = {}) {
  const { project } = session
  const testScope = session.testScope ?? sessionTestScope(session)
  const sourceScope = session.sourceScope ?? sessionSourceScope(session)
  const { results, status, diagnostics } = scan(session, analysis => analysis.findings)
  const findings = sortFindings(results.flat())
  const completeness = migrationCompleteness({ scanStatus: status, manual: findings.length, testScope, sourceScope })
  const report: NormalizedReport = {
    version: 1,
    toolVersion: pkg.version,
    generatedAt: new Date().toISOString(),
    source: 'check',
    scope: {
      root: project.root,
      srcDirs: project.srcDirs,
      ...(session.paths?.length ? { paths: session.paths } : {}),
      includeTests: Boolean(project.options.includeTests),
      testScope,
      sourceScope,
    },
    modes: project.modes,
    findings,
    status,
    diagnostics,
    completeness,
  }
  // Read-only unless a report path (or `report: true`) was requested explicitly.
  const setting = options.report ?? project.options.report
  const reportFile = typeof setting === 'string' ? reportPath(project.root, setting)
    : setting === true ? reportPath(project.root) : undefined
  if (reportFile) writeReport(reportFile, report)
  return {
    report, reportFile, status, diagnostics, completeness, testScope, sourceScope,
    summary: { ...countFindings(findings), directories: summarizeByDirectory(findings, project.root) },
  }
}

export interface MigrateOptions {
  dryRun?: boolean
  strictCompleteness?: boolean
  allowNestedRepos?: boolean | string[]
  /** Directives explicitly opted in for application-level global registration (default: local explicit imports). */
  globalDirectives?: string[]
}

const findingKey = (finding: Pick<Finding, 'category' | 'kind' | 'name'>) => `${finding.category}\0${finding.kind}\0${finding.name}`
const exactFindingKey = (finding: Pick<Finding, 'category' | 'kind' | 'name' | 'fixable'>) => `${findingKey(finding)}\0${finding.fixable ? '1' : '0'}`

/** Findings from `before` that are no longer present in `after` (matched as a multiset, ignoring shifted line numbers). */
function eliminatedFindings(before: readonly Finding[], after: readonly Finding[]): Finding[] {
  const exactRemaining = new Map<string, number>()
  const fallbackRemaining = new Map<string, number>()
  for (const finding of after) {
    const exact = exactFindingKey(finding)
    exactRemaining.set(exact, (exactRemaining.get(exact) ?? 0) + 1)
  }
  const unmatched: Finding[] = []
  for (const finding of before) {
    const exact = exactFindingKey(finding)
    const count = exactRemaining.get(exact) ?? 0
    if (count > 0) exactRemaining.set(exact, count - 1)
    else unmatched.push(finding)
  }
  for (const [exact, count] of exactRemaining) {
    if (count <= 0) continue
    const base = exact.slice(0, -2)
    fallbackRemaining.set(base, (fallbackRemaining.get(base) ?? 0) + count)
  }
  const eliminated: Finding[] = []
  for (const finding of unmatched) {
    const key = findingKey(finding)
    const count = fallbackRemaining.get(key) ?? 0
    if (count > 0) fallbackRemaining.set(key, count - 1)
    else eliminated.push(finding)
  }
  return eliminated
}

function recordBoundarySkip(
  file: string,
  checkResult: Extract<ReturnType<ReturnType<typeof createWriteBoundary>['check']>, { allowed: false }>,
  skipped: Map<string, SkippedFile>,
  diagnostics: ScanDiagnostic[],
) {
  if (checkResult.code === 'unreadable-path') {
    skipped.set(file, { file, code: 'scan-error', reason: checkResult.reason })
    diagnostics.push({
      code: 'file-read-error', severity: 'error', file, message: checkResult.reason,
      detail: checkResult.detail,
    })
  } else if (checkResult.code === 'git-boundary') {
    skipped.set(file, { file, code: 'git-boundary', repoRoot: checkResult.repoRoot, reason: checkResult.reason })
  } else {
    skipped.set(file, { file, code: 'external-path', targetPath: checkResult.targetPath, reason: checkResult.reason })
    diagnostics.push({
      code: 'external-path', severity: 'warning', file, message: checkResult.reason,
      detail: checkResult.targetPath,
    })
  }
}

export function migrate(session: Session, { dryRun = false, strictCompleteness = false, allowNestedRepos = false, globalDirectives }: MigrateOptions = {}) {
  const { project, registry, testRegistry, files } = session
  const testScope = session.testScope ?? sessionTestScope(session)
  const sourceScope = session.sourceScope ?? sessionSourceScope(session)
  const inputs = new Set(files)
  const skipped = new Map<string, SkippedFile>()
  const postAnalysisErrors = new Set<string>()
  const migrationDiagnostics: ScanDiagnostic[] = [...(session.diagnostics ?? [])]
  const initialStatus = scanStatus(migrationDiagnostics)

  // Phase 1: Analyze directive strategies; only apply app-level registration for explicitly opted-in directives.
  const directivePlan = project.modes.directives !== 'off'
    ? analyzeGlobalDirectives(project, registry, { files, globalDirectives })
    : undefined
  const executedDirectives: GlobalDirectivePlanItem[] = (directivePlan?.directives ?? []).map(item => ({ ...item }))
  const executedByName = new Map(executedDirectives.map(item => [item.name, item]))
  const blockedDirectives = new Map<string, string>()
  for (const item of executedDirectives) {
    if (item.strategy === 'manual' && item.conflictingEntries.length > 0) {
      blockedDirectives.set(item.name, item.reason)
    }
  }

  const entryOverrides = new Map<string, string>()
  const appliedGlobalDirectives: GlobalDirectivePlanItem[] = []
  let plannedDeclaration: PlannedDeclarationEdit | undefined

  const rawGlobalCandidates = (directivePlan?.directives ?? []).filter(item =>
    item.strategy === 'global-registration'
    && !!item.source
    && item.missingEntries.length > 0)

  const globalCandidates: GlobalDirectivePlanItem[] = []
  if (initialStatus === 'failed' || (strictCompleteness && initialStatus === 'partial')) {
    for (const item of rawGlobalCandidates) {
      const reportItem = executedByName.get(item.name)
      if (reportItem) {
        reportItem.strategy = 'manual'
        reportItem.reason = 'Global directive registration withheld because the initial scan did not meet the required completeness.'
      }
    }
  } else {
    for (const item of rawGlobalCandidates) {
      // Respect active migration scope (--exclude, --src-dirs, positional paths): never edit out-of-scope entries.
      const outOfScopeEntries = item.missingEntries.filter(entry => !inputs.has(entry))
      if (outOfScopeEntries.length) {
        const reportItem = executedByName.get(item.name)
        if (reportItem) {
          reportItem.strategy = 'local-fallback'
          reportItem.reason = `Application entry ${outOfScopeEntries.map(f => relative(project.root, f)).join(', ')} is outside the active migration scope (--exclude, --src-dirs, or paths); falling back to per-file local imports.`
        }
        continue
      }
      globalCandidates.push(item)
    }
  }

  if (globalCandidates.length) {
    const candidateEntryFiles = [...new Set(globalCandidates.flatMap(item => item.missingEntries))]
    const entryBoundary = createWriteBoundary(
      project.root,
      findNestedGitRepos(project, [...files, ...candidateEntryFiles]),
      allowNestedRepos,
    )
    for (const item of globalCandidates) {
      let boundaryReason: string | undefined
      for (const entry of item.missingEntries) {
        const checkResult = entryBoundary.check(entry)
        if (!checkResult.allowed) {
          recordBoundarySkip(entry, checkResult, skipped, migrationDiagnostics)
          boundaryReason ??= checkResult.reason
        }
      }
      if (boundaryReason) {
        const reportItem = executedByName.get(item.name)
        if (reportItem) {
          reportItem.strategy = 'local-fallback'
          reportItem.reason = `Global registration skipped because an application entry is blocked by write boundary (${boundaryReason}); falling back to per-file local imports.`
        }
        continue
      }

      const trial = new Map<string, string>()
      let allEditable = true
      for (const entry of item.missingEntries) {
        let current: string
        try {
          current = trial.get(entry) ?? entryOverrides.get(entry) ?? readFileSync(entry, 'utf8')
        } catch {
          allEditable = false
          break
        }
        const edited = applyGlobalDirectiveToEntry(entry, current, [item.source!], project)
        if (edited === undefined) {
          allEditable = false
          break
        }
        trial.set(entry, edited)
      }
      if (!allEditable) {
        const reportItem = executedByName.get(item.name)
        if (reportItem) {
          reportItem.strategy = 'local-fallback'
          reportItem.reason = `Could not safely apply AST app.directive registration for v-${item.name} in all missing entries; falling back to per-file local imports.`
        }
        continue
      }
      for (const [entry, edited] of trial) entryOverrides.set(entry, edited)
      appliedGlobalDirectives.push(item)
    }

    if (appliedGlobalDirectives.length) {
      const needsDecl = appliedGlobalDirectives.some(item => item.needsTypeDeclaration)
      const candidateDecl = planGlobalDirectiveDeclaration(project, appliedGlobalDirectives)
      if (candidateDecl) {
        const declRel = relative(project.root, candidateDecl.file)
        const excludeMatchers = project.options.exclude?.length
          ? project.options.exclude.map(pattern => picomatch(pattern, { dot: true }))
          : []
        const excludedByUser = excludeMatchers.some(match => match(declRel) || match(candidateDecl.file))
        const targetToCheck = candidateDecl.existed ? candidateDecl.file : dirname(candidateDecl.file)
        const checkResult = entryBoundary.check(targetToCheck)
        if (excludedByUser) {
          // Respect user --exclude: never create/edit an excluded GlobalDirectives declaration file.
          entryOverrides.clear()
          for (const item of appliedGlobalDirectives) {
            const reportItem = executedByName.get(item.name)
            if (reportItem) {
              reportItem.strategy = 'manual'
              reportItem.reason = `Global directive declaration '${declRel}' is excluded by --exclude; withholding entry edits.`
            }
          }
          appliedGlobalDirectives.length = 0
        } else if (checkResult.allowed) {
          plannedDeclaration = candidateDecl
        } else {
          recordBoundarySkip(candidateDecl.file, checkResult, skipped, migrationDiagnostics)
          // Without a writable GlobalDirectives declaration, withhold global registration rather than leaving broken types.
          entryOverrides.clear()
          for (const item of appliedGlobalDirectives) {
            const reportItem = executedByName.get(item.name)
            if (reportItem) {
              reportItem.strategy = 'manual'
              reportItem.reason = `Global directive declaration '${declRel}' is blocked by write boundary (${checkResult.reason}).`
            }
          }
          appliedGlobalDirectives.length = 0
        }
      } else if (needsDecl) {
        // Required GlobalDirectives declaration could not be planned (e.g. unreadable or non-regular target); withhold atomically.
        entryOverrides.clear()
        for (const item of appliedGlobalDirectives) {
          const reportItem = executedByName.get(item.name)
          if (reportItem) {
            reportItem.strategy = 'manual'
            reportItem.reason = `Could not safely plan standalone GlobalDirectives declaration for v-${item.name}; withholding entry edits.`
          }
        }
        appliedGlobalDirectives.length = 0
      }
    }
  }

  // Phase 2: Scan all session files, composing entry directive edits with regular per-file fixes.
  interface FileResult {
    file: string
    originalSource: string
    findings: Finding[]
    hasErrors: boolean
    activeRegistry: Registry
    output?: string
  }
  const results: FileResult[] = []
  const finalEntryOverrides = new Map<string, string>(entryOverrides)
  const analyzeBaseOptions = blockedDirectives.size ? { blockedDirectives } : undefined

  for (const file of files) {
    let originalSource: string
    try {
      originalSource = readFileSync(file, 'utf8')
    } catch (error) {
      migrationDiagnostics.push({
        code: 'file-read-error', severity: 'error', file,
        message: 'Could not read source file.', detail: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    const activeRegistry = (project.isTestFile(file) && testRegistry) || registry
    const before = analyzeFile(file, originalSource, project, activeRegistry, analyzeBaseOptions)
    migrationDiagnostics.push(...before.diagnostics)
    const hasErrors = before.diagnostics.some(item => item.severity === 'error')
    const stagedEntry = entryOverrides.get(file)
    const workingSource = stagedEntry ?? originalSource
    const needsDirectiveReanalysis = stagedEntry !== undefined
      || (entryOverrides.size > 0 && before.findings.some(finding => finding.category === 'directives'))
    const working = !hasErrors && needsDirectiveReanalysis
      ? analyzeFile(file, workingSource, project, activeRegistry, {
          overrides: entryOverrides,
          ...(blockedDirectives.size ? { blockedDirectives } : {}),
        })
      : before
    const transformed = !hasErrors && working.findings.some(finding => finding.fixable)
      ? applyFixes(working)
      : workingSource
    const output = transformed === originalSource ? undefined : transformed
    if (stagedEntry !== undefined && output !== undefined) {
      finalEntryOverrides.set(file, output)
    }
    results.push({
      file,
      originalSource,
      findings: before.findings,
      hasErrors,
      activeRegistry,
      output,
    })
  }

  const status = scanStatus(migrationDiagnostics)
  const extraEntryFiles = [...finalEntryOverrides.keys()].filter(entry => !inputs.has(entry))
  const candidates = [
    ...results.filter(item => item.output !== undefined).map(item => item.file),
    ...extraEntryFiles,
  ]
  const boundary = candidates.length
    ? createWriteBoundary(project.root, findNestedGitRepos(project, candidates), allowNestedRepos)
    : undefined

  for (const diagnostic of migrationDiagnostics) {
    if (diagnostic.severity === 'error' && diagnostic.file && inputs.has(diagnostic.file)) {
      skipped.set(diagnostic.file, { file: diagnostic.file, code: 'scan-error', reason: diagnostic.message })
    }
  }

  const changed: string[] = []
  const fixable: Finding[] = []
  const fixed: Finding[] = []
  const pending: Finding[] = []
  const manual: Finding[] = []
  const plannedWrites = new Map<string, { output: string; remaining: Finding[] }>()
  const extraEntryWrites = new Map<string, string>()

  const postEntryOverrides = finalEntryOverrides.size > 0 ? new Map(finalEntryOverrides) : undefined
  const postAnalyzeOptions = (postEntryOverrides || blockedDirectives.size > 0)
    ? {
        ...(postEntryOverrides ? { overrides: postEntryOverrides } : {}),
        ...(blockedDirectives.size ? { blockedDirectives } : {}),
      }
    : undefined

  // Validate out-of-session entry edits (if any) before post-analyzing session files.
  for (const entry of extraEntryFiles) {
    if (status === 'failed' || (strictCompleteness && status === 'partial')) continue
    const output = finalEntryOverrides.get(entry)!
    const checkResult = boundary!.check(entry)
    if (!checkResult.allowed) {
      recordBoundarySkip(entry, checkResult, skipped, migrationDiagnostics)
      continue
    }
    const post = analyzeFile(entry, output, project, registry, postAnalyzeOptions)
    if (post.diagnostics.length) migrationDiagnostics.push(...post.diagnostics)
    if (post.diagnostics.some(item => item.severity === 'error')) {
      postAnalysisErrors.add(entry)
      const message = post.diagnostics.find(item => item.severity === 'error')!.message
      skipped.set(entry, { file: entry, code: 'scan-error', reason: `Transformed output failed re-analysis: ${message}` })
      continue
    }
    extraEntryWrites.set(entry, output)
  }

  for (const { file, hasErrors, output, activeRegistry } of results) {
    if (status === 'failed' || (strictCompleteness && status === 'partial') || hasErrors || output === undefined) continue
    const checkResult = boundary!.check(file)
    if (!checkResult.allowed) {
      recordBoundarySkip(file, checkResult, skipped, migrationDiagnostics)
      continue
    }
    const post = analyzeFile(file, output, project, activeRegistry, postAnalyzeOptions)
    if (post.diagnostics.length) migrationDiagnostics.push(...post.diagnostics)
    if (post.diagnostics.some(item => item.severity === 'error')) {
      postAnalysisErrors.add(file)
      const message = post.diagnostics.find(item => item.severity === 'error')!.message
      skipped.set(file, { file, code: 'scan-error', reason: `Transformed output failed re-analysis: ${message}` })
      continue
    }
    plannedWrites.set(file, { output, remaining: post.findings })
  }

  let finalStatus = scanStatus(migrationDiagnostics)
  const withholdAll = finalStatus === 'failed' || (strictCompleteness && finalStatus === 'partial')
  let globalEntriesValid = !withholdAll
    && [...finalEntryOverrides.keys()].every(entry =>
      !postAnalysisErrors.has(entry)
      && !skipped.has(entry)
      && (plannedWrites.has(entry) || extraEntryWrites.has(entry)))

  // Commit global-directive entry edits and GlobalDirectives declaration atomically with rollback on failure.
  const atomicCommittedFiles = new Set<string>()
  let directiveTransactionError: string | undefined
  if (!dryRun && globalEntriesValid && (finalEntryOverrides.size > 0 || plannedDeclaration)) {
    const snapshots = new Map<string, CleanupSnapshot>()
    try {
      for (const [entry, output] of finalEntryOverrides) {
        snapshots.set(entry, {
          before: readFileSync(entry),
          after: output,
          mode: lstatSync(entry).mode,
        })
      }
      if (plannedDeclaration) {
        snapshots.set(plannedDeclaration.file, plannedDeclaration.existed
          ? { before: readFileSync(plannedDeclaration.file), after: plannedDeclaration.content, mode: lstatSync(plannedDeclaration.file).mode }
          : { after: plannedDeclaration.content, mode: 0o644 })
      }
      applyCleanup(project.root, snapshots)
      for (const file of snapshots.keys()) atomicCommittedFiles.add(file)
    } catch (error) {
      directiveTransactionError = error instanceof Error ? error.message : String(error)
      globalEntriesValid = false
      for (const file of snapshots.keys()) {
        migrationDiagnostics.push({
          code: 'file-read-error',
          severity: 'error',
          file,
          message: 'Atomic global-directive registration write failed and was rolled back.',
          detail: directiveTransactionError,
        })
        skipped.set(file, {
          file,
          code: 'scan-error',
          reason: `Global directive registration write failed and was rolled back: ${directiveTransactionError}`,
        })
      }
      finalStatus = scanStatus(migrationDiagnostics)
    }
  }

  if (!globalEntriesValid && appliedGlobalDirectives.length) {
    const reason = directiveTransactionError
      ? `Global directive registration write failed and was rolled back: ${directiveTransactionError}`
      : 'Global directive registration withheld because one or more entry edits failed validation or completeness checks.'
    for (const item of appliedGlobalDirectives) {
      const reportItem = executedByName.get(item.name)
      if (reportItem) {
        reportItem.strategy = 'manual'
        reportItem.reason = reason
      }
    }
  }

  for (const { file, originalSource, findings, hasErrors, output, activeRegistry } of results) {
    if (withholdAll || hasErrors || postAnalysisErrors.has(file) || (directiveTransactionError && finalEntryOverrides.has(file))) {
      const reason = directiveTransactionError && finalEntryOverrides.has(file)
        ? `Global directive registration write failed and was rolled back: ${directiveTransactionError}`
        : postAnalysisErrors.has(file)
          ? 'Migration withheld because the transformed output failed re-analysis.'
          : 'Migration withheld because the scan did not meet the required completeness.'
      if (output !== undefined && !skipped.has(file)) skipped.set(file, { file, code: 'scan-error', reason })
      manual.push(...findings.map(finding => finding.fixable ? { ...finding, fixable: false, reason } : finding))
      continue
    }
    if (output !== undefined) {
      const planned = plannedWrites.get(file)
      if (planned === undefined) {
        const reason = skipped.get(file)?.reason ?? 'File write was skipped.'
        manual.push(...findings.map(finding => finding.fixable ? { ...finding, fixable: false, reason } : finding))
        continue
      }
      const remaining = globalEntriesValid
        ? planned.remaining
        : analyzeFile(file, planned.output, project, activeRegistry, analyzeBaseOptions).findings
      const eliminated = eliminatedFindings(findings, remaining)
      fixable.push(...eliminated)
      if (!dryRun) {
        if (!atomicCommittedFiles.has(file)) writeFileSync(file, planned.output)
        fixed.push(...eliminated)
      } else {
        pending.push(...eliminated)
      }
      changed.push(file)
      for (const finding of remaining) {
        manual.push(finding.fixable
          ? { ...finding, fixable: false, reason: finding.reason ?? 'Automatic fix did not resolve this finding.' }
          : finding)
      }
      continue
    }
    if (globalEntriesValid && finalEntryOverrides.size > 0 && findings.some(finding => finding.category === 'directives')) {
      const post = analyzeFile(file, originalSource, project, activeRegistry, postAnalyzeOptions)
      const eliminated = eliminatedFindings(findings, post.findings)
      if (eliminated.length) {
        fixable.push(...eliminated)
        if (!dryRun) fixed.push(...eliminated)
        else pending.push(...eliminated)
      }
      for (const finding of post.findings) {
        manual.push(finding.fixable
          ? { ...finding, fixable: false, reason: finding.reason ?? 'Automatic fix produced no change for this finding.' }
          : finding)
      }
      continue
    }
    for (const finding of findings) {
      manual.push(finding.fixable
        ? { ...finding, fixable: false, reason: finding.reason ?? 'Automatic fix produced no change for this finding.' }
        : finding)
    }
  }

  if (globalEntriesValid) {
    for (const entry of extraEntryWrites.keys()) {
      changed.push(entry)
    }
    if (plannedDeclaration) {
      changed.push(plannedDeclaration.file)
    }
    if (!dryRun && (finalEntryOverrides.size > 0 || plannedDeclaration)) {
      project.invalidateEntryCache()
    }
  }

  return {
    changed, skipped: [...skipped.values()].sort((a, b) => a.file.localeCompare(b.file)),
    status: finalStatus, diagnostics: sortDiagnostics(migrationDiagnostics),
    fixable: sortFindings(fixable), fixed: sortFindings(fixed), pending: sortFindings(pending), manual: sortFindings(manual),
    testScope, sourceScope,
    ...(executedDirectives.length ? { globalDirectives: executedDirectives } : {}),
    completeness: migrationCompleteness({
      scanStatus: finalStatus, manual: manual.length, skipped: skipped.size,
      pending: pending.length,
      testScope, sourceScope,
    }),
  }
}
