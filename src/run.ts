import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { isAbsolute, relative, resolve } from 'pathe'
import picomatch from 'picomatch'
import type { ResolvedConfig } from 'vite'
import pkg from '../package.json'
import { analyzeFile } from './analyze'
import { createWriteBoundary, findNestedGitRepos } from './boundary'
import { discoverConfigDependencies } from './config-graph'
import type { ConfigDependencyGraph } from './config-graph'
import { applyFixes } from './fix'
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
    kind: skipped > 0 || empty || outOfScopeEntries.length > 0 ? 'partial' : 'project',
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
    try {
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
        : await resolveVite5Config(viteApi, root, configFile)
      resolveExtensions = config.resolve.extensions
      viteAliases = normalizeViteAliases(config.resolve.alias, config.root, diagnostics, configFile)
      isCustomElement = vueCustomElement(config)
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error)
      diagnostics.push({ code: 'vite-config-load-failed', severity: options.config === undefined ? 'warning' : 'error',
        file: configFile, message: 'Vite config aliases unavailable. Using project tsconfig and explicit aliases.', detail: configError })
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

export function migrate(session: Session, { dryRun = false, strictCompleteness = false, allowNestedRepos = false }: MigrateOptions = {}) {
  const { results, status, diagnostics } = scan(session, (analysis, activeRegistry) => {
    const hasErrors = analysis.diagnostics.some(item => item.severity === 'error')
    const changed = !hasErrors && analysis.findings.some(finding => finding.fixable)
      ? applyFixes(analysis) : analysis.source
    return {
      file: analysis.file, findings: analysis.findings, hasErrors, activeRegistry,
      output: changed === analysis.source ? undefined : changed,
    }
  })
  const { project } = session
  const testScope = session.testScope ?? sessionTestScope(session)
  const sourceScope = session.sourceScope ?? sessionSourceScope(session)
  const candidates = results.filter(item => item.output !== undefined).map(item => item.file)
  const boundary = candidates.length
    ? createWriteBoundary(project.root, findNestedGitRepos(project, candidates), allowNestedRepos)
    : undefined
  const inputs = new Set(session.files)
  const skipped = new Map<string, SkippedFile>()
  const postAnalysisErrors = new Set<string>()
  const migrationDiagnostics = [...diagnostics]
  for (const diagnostic of diagnostics) {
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
  for (const { file, hasErrors, output, activeRegistry } of results) {
    if (status === 'failed' || (strictCompleteness && status === 'partial') || hasErrors || output === undefined) continue
    const checkResult = boundary!.check(file)
    if (!checkResult.allowed) {
      if (checkResult.code === 'unreadable-path') {
        skipped.set(file, { file, code: 'scan-error', reason: checkResult.reason })
        migrationDiagnostics.push({ code: 'file-read-error', severity: 'error', file, message: checkResult.reason,
          detail: checkResult.detail })
      } else if (checkResult.code === 'git-boundary') {
        skipped.set(file, { file, code: 'git-boundary', repoRoot: checkResult.repoRoot, reason: checkResult.reason })
      } else {
        skipped.set(file, { file, code: 'external-path', targetPath: checkResult.targetPath, reason: checkResult.reason })
        migrationDiagnostics.push({ code: 'external-path', severity: 'warning', file, message: checkResult.reason, detail: checkResult.targetPath })
      }
      continue
    }
    const post = analyzeFile(file, output, project, activeRegistry)
    if (post.diagnostics.length) migrationDiagnostics.push(...post.diagnostics)
    if (post.diagnostics.some(item => item.severity === 'error')) {
      postAnalysisErrors.add(file)
      const message = post.diagnostics.find(item => item.severity === 'error')!.message
      skipped.set(file, { file, code: 'scan-error', reason: `Transformed output failed re-analysis: ${message}` })
      continue
    }
    plannedWrites.set(file, { output, remaining: post.findings })
  }
  const finalStatus = scanStatus(migrationDiagnostics)
  const withholdAll = finalStatus === 'failed' || (strictCompleteness && finalStatus === 'partial')
  for (const { file, findings, hasErrors, output } of results) {
    if (withholdAll || hasErrors || postAnalysisErrors.has(file)) {
      const reason = postAnalysisErrors.has(file)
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
      const eliminated = eliminatedFindings(findings, planned.remaining)
      fixable.push(...eliminated)
      if (!dryRun) {
        writeFileSync(file, planned.output)
        fixed.push(...eliminated)
      } else {
        pending.push(...eliminated)
      }
      changed.push(file)
      for (const finding of planned.remaining) {
        manual.push(finding.fixable
          ? { ...finding, fixable: false, reason: finding.reason ?? 'Automatic fix did not resolve this finding.' }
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
  return {
    changed, skipped: [...skipped.values()].sort((a, b) => a.file.localeCompare(b.file)),
    status: finalStatus, diagnostics: sortDiagnostics(migrationDiagnostics),
    fixable: sortFindings(fixable), fixed: sortFindings(fixed), pending: sortFindings(pending), manual: sortFindings(manual),
    testScope, sourceScope,
    completeness: migrationCompleteness({
      scanStatus: finalStatus, manual: manual.length, skipped: skipped.size,
      pending: pending.length,
      testScope, sourceScope,
    }),
  }
}
