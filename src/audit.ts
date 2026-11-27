import { propertyName, sourceOf, stringValue } from './config-ast'
import { readFileSync, statSync } from 'node:fs'
import { parse } from '@vue/compiler-sfc'
import { parseSync } from 'oxc-parser'
import type { Node, ObjectExpression, Program } from 'oxc-parser'
import { walk } from 'oxc-walker'
import { basename, dirname, relative, resolve } from 'pathe'
import { findNestedGitRepos } from './boundary'
import type { NestedGitRepo } from './boundary'
import { discoverConfigDependencies } from './config-graph'
import type { ConfigConsumer, ConfigDependencyGraph, ManualReviewItem, SourceSpan } from './config-graph'
import { findViteConfig, findVitestConfigs, isFile, Project } from './project'
import { resolveProjectRegistries } from './registries'
import { staticName } from './registry'
import type { Registry } from './registry'
import { inspectApplicationEntries } from './style-evidence'
import type { ApplicationEntryReport, EntryGap, EntryInspection } from './style-evidence'
import type { AgentTask, ExplicitImportsOptions, TestRegistryOption, TestRegistrySource } from './types'

export { findNestedGitRepos }
export type { NestedGitRepo }

export interface AuditOptions extends ExplicitImportsOptions {
  config?: string
  testRegistry?: TestRegistryOption
}

export type AuditKind = 'global-mock' | 'global-component' | 'global-directive' | 'git-submodule' | 'vitest-auto-import' | 'vitest-virtual-module'

export interface AuditFinding {
  kind: AuditKind
  file: string
  line: number
  column: number
  name: string
  message: string
  /** Original global/VTU binding expression observed at this location (e.g. `vi.stubGlobal('useRoute')`, `global.components.ElButton`). */
  binding?: string
  /** Distinguishes confirmed test-registry bindings from app-registry candidate risks. */
  evidenceSource?: 'confirmed-test-registry' | 'app-registry-candidate'
}

export interface ConfigReference {
  /** Configuration or script file that references the generated file. */
  file: string
  kind: ConfigConsumer['kind'] | 'script'
  /** Generated file being referenced. */
  target: string
  removableSafely: boolean
  reason: string
  /** True when the reference needs a manual decision before the generated file is deleted. */
  manualReview: boolean
  /** Source line of a static code reference. */
  line?: number
  /** JSON path of a static JSON reference. */
  jsonPath?: (string | number)[]
}

export interface AuditReport {
  root: string
  sources: Registry['sources']
  /** Registry sources used for test files when a dedicated or auto-discovered test registry is active. */
  testSources?: Registry['sources']
  testRegistrySource?: TestRegistrySource
  findings: AuditFinding[]
  /** Grouped, machine-readable work items for a coding agent. */
  tasks: AgentTask[]
  /** Every static reference from configs and scripts to a generated file. */
  configReferences: ConfigReference[]
  summary: {
    total: number
    testFiles: number
    byKind: Record<AuditKind, number>
    globalMocks: { files: number; calls: number; symbols: { name: string; calls: number }[] }
    tasks: number
    configReferences: number
  }
  preflight: PreflightReport
}

export type PreflightDecisionCode = ManualReviewItem['code'] | 'directive-strategy'

/** A decision the migrating agent must make by hand before or during the migration. */
export interface PreflightDecision {
  code: PreflightDecisionCode
  file?: string
  message: string
  action: string
}

/** Test coverage of the migration scope this preflight assumes. */
export interface PreflightTests {
  discovered: number
  included: number
  skipped: number
  skippedFiles: string[]
}

export interface PreflightRepo {
  root: string
  file: string
  line: number
  /** Repository root relative to the project root. */
  path: string
}

export interface PreflightDirective {
  /** Template directive with its Vue spelling, e.g. `v-loading`. */
  name: string
  occurrences: number
  files: number
  /** Default migration keeps per-file local explicit imports unless already registered globally at runtime. */
  defaultStrategy: 'local-explicit' | 'already-global'
  /** True only when runtime `app.directive(...)` registrations cover all discovered entries (never inferred from GlobalDirectives types). */
  registeredGlobally: boolean
  module?: string
}

export interface PreflightEntries {
  discovered: ApplicationEntryReport[]
  /** Styles or themes loaded by every application entry. */
  styles: string[]
  gaps: EntryGap[]
}

export interface PreflightReport {
  tests: PreflightTests
  nestedRepos: PreflightRepo[]
  manualDecisions: PreflightDecision[]
  /** Directives found in templates with their runtime registration status and default strategy. */
  directives: PreflightDirective[]
  /** Application entries and the style/registration coverage they differ on. */
  entries: PreflightEntries
}

const decisionActions: Record<ManualReviewItem['code'], string> = {
  'resolver-side-effects': 'Confirm the resolver side effects, for example with --external-styles <package>.',
  'dynamic-config': 'Review the dynamic configuration by hand; the tool will not edit it.',
  'unparsed-config': 'Inspect the configuration manually; it could not be parsed statically.',
  'external-config': 'Change the shared configuration in the project that owns it.',
  'complex-eslint': 'Review the ESLint globals configuration manually.',
  'oxlint-consumer': 'Update or remove the reference before deleting the generated file.',
  'script-consumer': 'Update the package script before deleting the generated file.',
  'unreadable-generated-file': 'Inspect the generated file and its consumers manually.',
}

function graphDecisions(graph: ConfigDependencyGraph): PreflightDecision[] {
  const decisions: PreflightDecision[] = []
  const add = (code: PreflightDecisionCode, message: string, file: string | undefined, action: string) => {
    if (decisions.some(item => item.code === code && item.file === file && item.message === message)) return
    decisions.push({ code, message, action, ...(file === undefined ? {} : { file }) })
  }
  for (const item of graph.manualReview) add(item.code, item.reason, item.file, decisionActions[item.code])
  for (const config of graph.configs) {
    if (!config.dynamic) continue
    if (decisions.some(item => item.code === 'dynamic-config' && item.file === config.file)) continue
    add('dynamic-config', 'The configuration is dynamic and is not edited automatically.', config.file, decisionActions['dynamic-config'])
  }
  return decisions
}

export interface ResolverRisk {
  file: string
  packages: string[]
  expressions: string[]
}

/** Resolvers whose style side effects are neither confirmed nor structurally safe. */
function resolverRisks(project: Project, graph: ConfigDependencyGraph, externalStyles: string[] | undefined): ResolverRisk[] {
  const covered = project.detectedStylePackages()
  const risks: ResolverRisk[] = []
  for (const usage of graph.plugins) {
    if (!usage.capabilities.includes('resolver-side-effects')) continue
    const unconfirmed = (usage.options.resolvers ?? []).filter(resolver => resolver.mayHaveSideEffects
      && (!resolver.package || (!externalStyles?.includes(resolver.package) && !covered.has(resolver.package))))
    if (!unconfirmed.length) continue
    risks.push({
      file: usage.configFile,
      packages: [...new Set(unconfirmed.flatMap(resolver => resolver.package ? [resolver.package] : []))].sort(),
      expressions: [...new Set(unconfirmed.flatMap(resolver => resolver.package ? [] : [resolver.expression]))].sort(),
    })
  }
  return risks
}

function resolverDecisions(risks: ResolverRisk[]): PreflightDecision[] {
  return risks.map(risk => ({
    code: 'resolver-side-effects', file: risk.file,
    message: `Resolver side effects are unconfirmed for ${[...risk.packages, ...risk.expressions].join(', ')}.`,
    action: decisionActions['resolver-side-effects'],
  }))
}

const DIRECTIVE_NODE = 7
const HIGH_FREQUENCY_FILES = 5
const HIGH_FREQUENCY_OCCURRENCES = 10

export interface DirectiveUsageReport {
  /** Kebab-case directive name without the `v-` prefix. */
  name: string
  occurrences: number
  files: string[]
  locations: { file: string; line: number }[]
}

/** Static template evidence for every registered global directive. */
function directiveUsage(project: Project, registry: Registry): DirectiveUsageReport[] {
  if (!registry.directives.size) return []
  const usage = new Map<string, { occurrences: number; files: Set<string>; locations: { file: string; line: number }[] }>()
  for (const file of project.sourceFiles()) {
    if (!file.endsWith('.vue')) continue
    let source: string
    try { source = readFileSync(file, 'utf8') } catch { continue }
    const template = parse(source, { filename: file }).descriptor.template
    if (!template?.ast) continue
    const templateStart = template.loc.start.offset
    const visit = (node: {
      props?: { type: number; name: string; loc?: { start: { offset: number } } }[]
      children?: unknown[]
      branches?: unknown[]
    }) => {
      for (const prop of node.props ?? []) {
        if (prop.type !== DIRECTIVE_NODE || !registry.directives.has(prop.name)) continue
        const entry = usage.get(prop.name) ?? { occurrences: 0, files: new Set<string>(), locations: [] }
        entry.occurrences++
        entry.files.add(file)
        const line = source.slice(0, templateStart + (prop.loc?.start.offset ?? 0)).split(/\r\n|\n|\r/).length
        entry.locations.push({ file, line })
        usage.set(prop.name, entry)
      }
      for (const child of [...node.children ?? [], ...node.branches ?? []]) {
        if (child && typeof child === 'object') visit(child as Parameters<typeof visit>[0])
      }
    }
    visit(template.ast)
  }
  return [...usage].map(([name, entry]) => ({ name, occurrences: entry.occurrences,
    files: [...entry.files].sort(),
    locations: entry.locations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
  })).sort((a, b) => a.name.localeCompare(b.name))
}

const highFrequency = (report: DirectiveUsageReport) => report.files.length >= HIGH_FREQUENCY_FILES
  || report.occurrences >= HIGH_FREQUENCY_OCCURRENCES

function directiveDecisions(reports: DirectiveUsageReport[], globallyRegistered: ReadonlySet<string>): PreflightDecision[] {
  return reports.filter(report => !globallyRegistered.has(report.name) && highFrequency(report)).map(report => ({
    code: 'directive-strategy',
    message: `v-${report.name} is used ${report.occurrences} time(s) in ${report.files.length} file(s) without runtime app.directive coverage.`,
    action: `Default migration uses local explicit imports to preserve original scope. Confirm directive side effects, or explicitly opt into application-level registration via --global-directives ${report.name} after verifying entries, styles, types, and test setup.`,
  }))
}

function preflightDirectives(reports: DirectiveUsageReport[], registry: Registry, globallyRegistered: ReadonlySet<string>): PreflightDirective[] {
  return reports.map(report => {
    const entry = registry.directives.get(report.name)
    const registeredGlobally = globallyRegistered.has(report.name)
    return {
      name: `v-${report.name}`,
      occurrences: report.occurrences,
      files: report.files.length,
      defaultStrategy: registeredGlobally ? 'already-global' : 'local-explicit',
      registeredGlobally,
      ...(entry?.from ? { module: entry.from } : {}),
    }
  })
}

function preflightReport(project: Project, registry: Registry, graph: ConfigDependencyGraph | undefined,
  directives: DirectiveUsageReport[], risks: ResolverRisk[], entries: EntryInspection,
  globallyRegisteredDirectives: ReadonlySet<string>,
): PreflightReport {
  const discovered = project.discoveredTestFiles()
  const included = project.options.includeTests ? project.testFiles() : []
  const includedSet = new Set(included)
  const skippedFiles = discovered.filter(file => !includedSet.has(file))
  const manualDecisions = graph ? graphDecisions(graph) : []
  manualDecisions.push(...resolverDecisions(risks), ...directiveDecisions(directives, globallyRegisteredDirectives))
  return {
    tests: { discovered: discovered.length, included: included.length, skipped: skippedFiles.length,
      skippedFiles: skippedFiles.map(file => relative(project.root, file)) },
    nestedRepos: findNestedGitRepos(project).map(repo => ({
      root: repo.root, file: repo.file, line: repo.line, path: relative(project.root, repo.root),
    })),
    manualDecisions,
    directives: preflightDirectives(directives, registry, globallyRegisteredDirectives),
    entries: { discovered: entries.entries, styles: entries.styles, gaps: entries.gaps },
  }
}

const kindLabels: Record<string, string> = {
  style: 'style', use: 'app.use', component: 'app.component', directive: 'app.directive',
}

interface TaskInput {
  findings: AuditFinding[]
  registry: Registry
  testRegistry: Registry
  importsByFile: Map<string, { local: string; imported: string; from: string; type: boolean }[]>
  directives: DirectiveUsageReport[]
  globallyRegisteredDirectives: ReadonlySet<string>
  resolverRisks: ResolverRisk[]
  entries: EntryInspection
  configReferences: ConfigReference[]
  manualDecisions: PreflightDecision[]
  nestedRepos: PreflightRepo[]
  tests: PreflightTests
  /** Absolute paths of discovered tests outside this audit scope. */
  skippedTestFiles: string[]
  /** Absolute paths of Vitest setup files (affect every test file). */
  setupFiles: ReadonlySet<string>
  /** All scanned test files (`*.spec.*`/`*.test.*`). */
  allTestFiles: readonly string[]
  /** Map from shared test helper file path to the test files that import it. */
  helperImporters: ReadonlyMap<string, ReadonlySet<string>>
}

/** Group raw findings and preflight evidence into deterministic agent tasks. */
function buildTasks(input: TaskInput): AgentTask[] {
  const tasks: AgentTask[] = []
  const normalizeDirective = (raw: string) => raw.replace(/^v(?=[A-Z])/, '').replace(/^v-/, '')
    .replace(/\B([A-Z])/g, '-$1').toLowerCase()
  const resolveForFile = (symbol: string, file: string, prefer: 'import' | 'component' | 'directive' = 'import') => {
    const modules = new Set<string>()
    const importedBindings: string[] = []
    if (prefer === 'directive') {
      const norm = normalizeDirective(symbol)
      const localVar = `v${toPascal(norm)}`
      for (const item of input.importsByFile.get(file) ?? []) {
        if (!item.type && item.local === localVar) {
          modules.add(item.from)
          importedBindings.push(item.imported === item.local
            ? `import { ${item.imported} } from '${item.from}'`
            : item.imported === 'default'
              ? `import ${item.local} from '${item.from}'`
              : `import { ${item.imported} as ${item.local} } from '${item.from}'`)
        }
      }
      const directiveEntry = input.testRegistry.directives.get(norm) ?? input.registry.directives.get(norm)
      if (directiveEntry?.from) modules.add(directiveEntry.from)
      if (modules.size === 1) {
        return {
          module: [...modules][0],
          sourceResolution: 'resolved' as const,
          exportName: directiveEntry?.exportName,
          importedBinding: importedBindings[0],
        }
      }
      if (modules.size > 1) return { sourceResolution: 'unresolved' as const, candidates: [...modules].sort() }
      return { sourceResolution: 'unresolved' as const }
    }
    // Only match the actual local binding in this file; aliased imports like
    // `import { useRoute as customRoute }` do not bind `useRoute`.
    for (const item of input.importsByFile.get(file) ?? []) {
      if (!item.type && item.local === symbol) {
        modules.add(item.from)
        importedBindings.push(item.imported === item.local
          ? `import { ${item.imported} } from '${item.from}'`
          : item.imported === 'default'
            ? `import ${item.local} from '${item.from}'`
            : `import { ${item.imported} as ${item.local} } from '${item.from}'`)
      }
    }
    const pascal = toPascal(symbol)
    const componentEntry = input.testRegistry.components.get(symbol)
      ?? input.testRegistry.components.get(pascal)
      ?? input.registry.components.get(symbol)
      ?? input.registry.components.get(pascal)
    const entry = prefer === 'component'
      ? componentEntry ?? input.testRegistry.imports.get(symbol)
      : input.testRegistry.imports.get(symbol) ?? input.testRegistry.components.get(symbol)
    if (entry?.from) modules.add(entry.from)
    if (modules.size === 1) {
      return {
        module: [...modules][0],
        sourceResolution: 'resolved' as const,
        exportName: entry?.exportName,
        importedBinding: importedBindings[0],
      }
    }
    if (modules.size > 1) return { sourceResolution: 'unresolved' as const, candidates: [...modules].sort() }
    return { sourceResolution: 'unresolved' as const }
  }
  const locations = (findings: AuditFinding[]) => findings
    .map(finding => ({ file: finding.file, line: finding.line, detail: finding.binding ? `${finding.binding} — ${finding.message}` : finding.message }))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)

  const affectedTestsForFiles = (files: readonly string[]): string[] | undefined => {
    const impacted = new Set<string>()
    let hasShared = false
    for (const file of files) {
      if (input.setupFiles.has(file)) {
        hasShared = true
        for (const testFile of input.allTestFiles) impacted.add(testFile)
      } else {
        const importers = input.helperImporters.get(file)
        if (importers?.size) {
          hasShared = true
          for (const testFile of importers) impacted.add(testFile)
        }
      }
    }
    if (!hasShared) return undefined
    return [...impacted].sort()
  }

  const addSymbolTasks = (
    kind: 'global-mock' | 'global-component' | 'global-directive',
    taskKind: 'test-global-mock' | 'test-global-component' | 'test-global-directive',
    prefer: 'import' | 'component' | 'directive',
    suggestedAction: string,
    messageFor: (symbol: string) => string,
    reasonFor: (bucket: { symbol: string; module?: string; sourceResolution: 'resolved' | 'unresolved'; candidates: string[] }) => string,
    currentBindingFor: (bucket: { symbol: string; module?: string; exportName?: string; importedBinding?: string }) => string | undefined,
  ) => {
    const buckets = new Map<string, {
      symbol: string
      module?: string
      exportName?: string
      importedBinding?: string
      sourceResolution: 'resolved' | 'unresolved'
      evidenceSource?: AgentTask['evidenceSource']
      candidates: Set<string>
      bindings: Set<string>
      findings: AuditFinding[]
    }>()
    for (const finding of input.findings) {
      if (finding.kind !== kind) continue
      const resolution = resolveForFile(finding.name, finding.file, prefer)
      const isCandidateOnly = finding.evidenceSource === 'app-registry-candidate'
      const effectiveResolution: 'resolved' | 'unresolved' = isCandidateOnly ? 'unresolved' : resolution.sourceResolution
      const effectiveModule = effectiveResolution === 'resolved' ? resolution.module : undefined
      const key = effectiveResolution === 'resolved'
        ? `${finding.name}\0resolved\0${effectiveModule}\0${finding.evidenceSource ?? ''}`
        : `${finding.name}\0unresolved\0${finding.evidenceSource ?? ''}`
      const bucket = buckets.get(key) ?? {
        symbol: finding.name,
        module: effectiveModule,
        exportName: effectiveResolution === 'resolved' ? resolution.exportName : undefined,
        importedBinding: effectiveResolution === 'resolved' ? resolution.importedBinding : undefined,
        sourceResolution: effectiveResolution,
        ...(finding.evidenceSource ? { evidenceSource: finding.evidenceSource } : {}),
        candidates: new Set<string>(),
        bindings: new Set<string>(),
        findings: [],
      }
      if (effectiveResolution === 'resolved' && resolution.importedBinding && !bucket.importedBinding) {
        bucket.importedBinding = resolution.importedBinding
      }
      if (isCandidateOnly && resolution.module) {
        bucket.candidates.add(resolution.module)
      }
      if (resolution.sourceResolution === 'unresolved' && resolution.candidates) {
        for (const candidate of resolution.candidates) bucket.candidates.add(candidate)
      }
      if (finding.binding) bucket.bindings.add(finding.binding)
      bucket.findings.push(finding)
      buckets.set(key, bucket)
    }
    const sorted = [...buckets.values()].sort((a, b) =>
      a.symbol.localeCompare(b.symbol)
      || (a.sourceResolution === b.sourceResolution ? 0 : a.sourceResolution === 'resolved' ? -1 : 1)
      || (a.module ?? '').localeCompare(b.module ?? ''))
    for (const bucket of sorted) {
      const files = [...new Set(bucket.findings.map(finding => finding.file))].sort()
      const candidates = [...bucket.candidates].sort()
      const originalBinding = [...bucket.bindings].sort()[0]
      const currentBinding = currentBindingFor(bucket)
      const affectedTestFiles = affectedTestsForFiles(files)
      tasks.push({
        kind: taskKind,
        symbol: bucket.symbol,
        ...(bucket.module ? { module: bucket.module } : {}),
        sourceResolution: bucket.sourceResolution,
        ...(bucket.evidenceSource ? { evidenceSource: bucket.evidenceSource } : {}),
        ...(bucket.sourceResolution === 'unresolved' && candidates.length ? { candidates } : {}),
        ...(originalBinding ? { originalBinding } : {}),
        ...(currentBinding ? { currentBinding } : {}),
        autoFixable: false,
        affectedFiles: files,
        ...(affectedTestFiles?.length ? { affectedTestFiles } : {}),
        locations: locations(bucket.findings),
        suggestedAction,
        verification: ['run-affected-tests'],
        message: messageFor(bucket.symbol),
        reason: bucket.evidenceSource === 'app-registry-candidate'
          ? `Candidate risk from application registry (Vitest has no dedicated registry / sets dts: false). Confirm whether tests rely on '${bucket.symbol}'${candidates.length ? ` (candidate: ${candidates.join(', ')})` : ''} before editing.`
          : reasonFor({ symbol: bucket.symbol, module: bucket.module, sourceResolution: bucket.sourceResolution, candidates }),
      })
    }
  }

  addSymbolTasks(
    'global-mock', 'test-global-mock', 'import', 'review-module-mock',
    symbol => `Replace global mocks for ${symbol} with explicit module mocks.`,
    bucket => bucket.sourceResolution === 'unresolved'
      ? `Explicit ESM imports bypass globalThis/window mocks, and the source module for '${bucket.symbol}' is unresolved${bucket.candidates.length ? ` (candidates: ${bucket.candidates.join(', ')})` : ''}.`
      : `Explicit ESM imports read '${bucket.symbol}' directly from '${bucket.module}' instead of globalThis/window, so global mocks no longer intercept calls.`,
    bucket => bucket.importedBinding
      ?? (bucket.module ? `explicit ESM import '${bucket.symbol}' from '${bucket.module}'` : undefined),
  )
  addSymbolTasks(
    'global-component', 'test-global-component', 'component', 'review-global-stub',
    symbol => `Move the global ${symbol} component override from global.components to global.stubs.`,
    bucket => bucket.sourceResolution === 'unresolved'
      ? `Explicitly imported components bypass Vue Test Utils global.components, and the source module for '${bucket.symbol}' could not be proven uniquely.`
      : `Once '${bucket.symbol}' is imported explicitly from '${bucket.module}', Vue Test Utils global.components no longer intercepts it; use global.stubs instead.`,
    bucket => bucket.importedBinding
      ?? (bucket.module ? `explicit component import '${toPascal(bucket.symbol)}' from '${bucket.module}'` : undefined),
  )
  addSymbolTasks(
    'global-directive', 'test-global-directive', 'directive', 'review-directive-stub',
    symbol => `Align Vue Test Utils global.directives override for ${symbol} with the chosen directive scope.`,
    bucket => `Local explicit directive imports (${`v${toPascal(normalizeDirective(bucket.symbol))}`}) shadow Vue Test Utils global.directives overrides. Either opt into application-level app.directive registration (--global-directives ${normalizeDirective(bucket.symbol)}) or mock the directive module explicitly.`,
    bucket => bucket.importedBinding
      ?? (bucket.module ? `local directive import 'v${toPascal(normalizeDirective(bucket.symbol))}' from '${bucket.module}' (unless globally registered)` : undefined),
  )
  for (const report of input.directives.filter(item => !input.globallyRegisteredDirectives.has(item.name) && highFrequency(item))) {
    const entry = input.registry.directives.get(report.name)
    tasks.push({
      kind: 'high-frequency-directive', symbol: `v-${report.name}`,
      ...(entry?.from ? { module: entry.from, sourceResolution: 'resolved' as const } : { sourceResolution: 'unresolved' as const }),
      originalBinding: `template directive v-${report.name} (auto-imported)`,
      currentBinding: entry?.from ? `default local explicit import v${toPascal(report.name)} from '${entry.from}' (or opt-in app.directive('${report.name}', ...))` : undefined,
      autoFixable: false, affectedFiles: report.files,
      locations: report.locations.map(location => ({ ...location })),
      suggestedAction: 'plan-directive-registration', verification: ['review-entry-registrations', 'run-affected-tests'],
      message: `v-${report.name} is used ${report.occurrences} time(s) in ${report.files.length} file(s). Default migration uses local explicit imports; pass --global-directives ${report.name} only if you explicitly choose application-level registration.`,
      reason: 'Global directive registration is an application architecture decision. Confirm app instances, entries, same-name bindings, registration timing, GlobalDirectives types, style side effects, and test setup before opting in.',
    })
  }
  for (const risk of input.resolverRisks) {
    for (const name of risk.packages) tasks.push({
      kind: 'resolver-side-effects', symbol: name, module: name, sourceResolution: 'resolved', autoFixable: false,
      affectedFiles: [risk.file], suggestedAction: 'confirm-resolver-side-effects',
      verification: ['review-entry-styles', 'run-build'],
      message: `Confirm the ${name} resolver side effects before removing the plugin.`,
    })
    for (const expression of risk.expressions) tasks.push({
      kind: 'resolver-side-effects', symbol: expression, sourceResolution: 'unresolved', autoFixable: false,
      affectedFiles: [risk.file], suggestedAction: 'confirm-resolver-side-effects',
      verification: ['review-entry-styles', 'run-build'],
      message: `Resolver ${expression} cannot be resolved statically; identify its module and side effects.`,
    })
  }
  for (const gap of input.entries.gaps) {
    if (gap.kind === 'style') {
      tasks.push({
        kind: 'style-coverage', symbol: gap.name, module: gap.name, sourceResolution: 'resolved', autoFixable: false,
        affectedFiles: gap.missing, suggestedAction: 'align-entry-styles',
        verification: ['review-entry-styles', 'run-build'],
        message: `Full ${gap.name} styles are loaded by other entries but not by ${gap.missing.length} entry/entries.`,
      })
      continue
    }
    const values = (entry: ApplicationEntryReport) => gap.kind === 'use' ? entry.uses
      : gap.kind === 'component' ? entry.components : entry.directives
    const registering = input.entries.entries.filter(entry => !gap.missing.includes(entry.file) && values(entry).includes(gap.name))
    const modules = new Set<string>()
    for (const entry of registering) for (const item of entry.imports) if (item.local === gap.name) modules.add(item.from)
    tasks.push({
      kind: 'entry-coverage', symbol: gap.name,
      ...(modules.size === 1 ? { module: [...modules][0], sourceResolution: 'resolved' as const }
        : modules.size > 1 ? { sourceResolution: 'unresolved' as const, candidates: [...modules].sort() }
        : { sourceResolution: 'unresolved' as const }),
      autoFixable: false, affectedFiles: gap.missing, suggestedAction: 'align-entry-registrations',
      verification: ['review-entry-registrations', 'run-build'],
      message: `${kindLabels[gap.kind]} ${gap.name} is registered by other entries but missing from ${gap.missing.length} entry/entries.`,
    })
  }
  const configTaskFiles = new Set<string>()
  for (const reference of input.configReferences) {
    if (!reference.manualReview) continue
    configTaskFiles.add(reference.file)
    tasks.push({
      kind: 'generated-file-reference', symbol: basename(reference.target), sourceResolution: 'resolved', autoFixable: false,
      affectedFiles: [reference.file], suggestedAction: 'review-config-reference',
      verification: ['run-typecheck', 'run-lint'],
      message: `${basename(reference.target)} is referenced from ${basename(reference.file)} and cannot be removed automatically.`,
      reason: reference.reason,
    })
  }
  for (const decision of input.manualDecisions) {
    if (decision.code === 'resolver-side-effects' || decision.code === 'directive-strategy') continue
    if (!decision.file) continue
    const kind = decision.code === 'dynamic-config' || decision.code === 'unparsed-config' || decision.code === 'external-config'
      ? 'dynamic-config' : 'generated-file-reference'
    if (kind === 'generated-file-reference' && configTaskFiles.has(decision.file)) continue
    tasks.push({
      kind,
      sourceResolution: decision.code === 'unparsed-config' || decision.code === 'complex-eslint' ? 'unresolved' : 'resolved',
      autoFixable: false, affectedFiles: [decision.file],
      suggestedAction: kind === 'dynamic-config' ? 'review-dynamic-config' : 'review-config-reference',
      verification: ['run-typecheck', 'run-lint'], message: decision.message, reason: decision.action,
    })
  }
  for (const repo of input.nestedRepos) tasks.push({
    kind: 'nested-repository', symbol: repo.path, sourceResolution: 'resolved', autoFixable: false,
    affectedFiles: [repo.root], suggestedAction: 'commit-in-owning-repository',
    verification: ['review-submodule-status'],
    message: `${repo.path} belongs to a separate Git repository. Commit changes there before updating the parent reference.`,
  })
  if (input.tests.skipped) tasks.push({
    kind: 'test-scope', sourceResolution: 'resolved', autoFixable: false,
    affectedFiles: input.skippedTestFiles, suggestedAction: 'include-test-scope',
    verification: ['rerun-check-with-tests'],
    message: `${input.tests.skipped} discovered test file(s) are outside this audit scope.`,
  })

  const unique = new Map(tasks.map(task => [JSON.stringify([task.kind, task.symbol ?? '', task.module ?? '',
    task.sourceResolution, task.affectedFiles, task.suggestedAction]), task]))
  return [...unique.values()].sort((a, b) => a.kind.localeCompare(b.kind)
    || (a.symbol ?? '').localeCompare(b.symbol ?? '')
    || (a.affectedFiles[0] ?? '').localeCompare(b.affectedFiles[0] ?? '')
    || a.suggestedAction.localeCompare(b.suggestedAction))
}

function member(node: Node): string | undefined {
  if (node.type === 'MemberExpression') return node.computed ? stringValue(node.property) : staticName(node.property)
}

function isVirtual(source: string): boolean {
  return source.startsWith('virtual:') || source === 'vue-router/auto-routes' || source === 'vue-router/auto'
    || source === '~pages' || source.startsWith('~pages/')
}

const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'global'])

const toPascal = (value: string) => value.replace(/(?:^|-)(\w)/g, (_, ch: string) => ch.toUpperCase())

function unwrapExpression(node: Node | null | undefined): Node | undefined {
  let current = node ?? undefined
  while (current && (current.type === 'ParenthesizedExpression' || current.type === 'TSAsExpression'
    || current.type === 'TSSatisfiesExpression' || current.type === 'TSNonNullExpression')) {
    current = current.expression
  }
  return current
}

interface TestObjectContext {
  project: Project
  file: string
  localObjects: Map<string, ObjectExpression>
  importedObjects: Map<string, { file: string; exportName: string }>
}

function buildTestObjectContext(file: string, program: Program, project: Project): TestObjectContext {
  const localObjects = new Map<string, ObjectExpression>()
  const importedObjects = new Map<string, { file: string; exportName: string }>()
  for (const stmt of program.body) {
    if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
      const target = project.resolveLocal(stmt.source.value, dirname(file))
      const resolved = target && project.sourceModule(target)
      if (!resolved) continue
      for (const spec of stmt.specifiers) {
        if (spec.type === 'ImportDefaultSpecifier') {
          importedObjects.set(spec.local.name, { file: resolved, exportName: 'default' })
        } else if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
          const imported = spec.imported.type === 'Identifier' ? spec.imported.name : String(spec.imported.value)
          importedObjects.set(spec.local.name, { file: resolved, exportName: imported })
        }
      }
    }
    const decl = stmt.type === 'ExportNamedDeclaration' && !stmt.source ? stmt.declaration : stmt
    if (decl?.type === 'VariableDeclaration') {
      for (const item of decl.declarations) {
        if (item.id.type !== 'Identifier' || !item.init) continue
        const init = unwrapExpression(item.init)
        if (init?.type === 'ObjectExpression') localObjects.set(item.id.name, init)
      }
    }
  }
  return { project, file, localObjects, importedObjects }
}

function exportedObjectEntries(file: string, exportName: string, project: Project, visited: Set<string>): string[] {
  if (!isFile(file)) return []
  let source: string
  try { source = readFileSync(file, 'utf8') } catch { return [] }
  const parsed = parseSync(file, source)
  if (parsed.errors.length) return []
  const ctx = buildTestObjectContext(file, parsed.program, project)
  for (const stmt of parsed.program.body) {
    if (exportName === 'default' && stmt.type === 'ExportDefaultDeclaration') {
      return collectComponentEntries(stmt.declaration, ctx, stmt.start, visited).map(entry => entry.key)
    }
    if (stmt.type === 'ExportNamedDeclaration' && !stmt.source) {
      if (stmt.declaration?.type === 'VariableDeclaration') {
        for (const decl of stmt.declaration.declarations) {
          if (decl.id.type === 'Identifier' && decl.id.name === exportName && decl.init) {
            return collectComponentEntries(decl.init, ctx, decl.start, visited).map(entry => entry.key)
          }
        }
      }
      for (const spec of stmt.specifiers) {
        const exported = spec.exported.type === 'Identifier' ? spec.exported.name : String(spec.exported.value)
        if (exported === exportName && spec.local.type === 'Identifier') {
          const local = ctx.localObjects.get(spec.local.name)
          if (local) return collectComponentEntries(local, ctx, local.start, visited).map(entry => entry.key)
        }
      }
    }
  }
  return []
}

function collectComponentEntries(
  node: Node | null | undefined,
  ctx: TestObjectContext,
  fallbackOffset: number,
  visited = new Set<string>(),
): { key: string; offset: number }[] {
  const unwrapped = unwrapExpression(node)
  if (!unwrapped) return []
  if (unwrapped.type === 'ObjectExpression') {
    const entries: { key: string; offset: number }[] = []
    for (const prop of unwrapped.properties) {
      if (prop.type === 'Property') {
        const key = propertyName(prop)
        if (key) entries.push({ key, offset: prop.key.start })
      } else if (prop.type === 'SpreadElement') {
        entries.push(...collectComponentEntries(prop.argument, ctx, prop.start, visited))
      }
    }
    return entries
  }
  if (unwrapped.type === 'Identifier') {
    const local = ctx.localObjects.get(unwrapped.name)
    if (local) {
      return collectComponentEntries(local, ctx, fallbackOffset, visited).map(entry => ({
        key: entry.key, offset: fallbackOffset,
      }))
    }
    const imported = ctx.importedObjects.get(unwrapped.name)
    if (imported) {
      const visitKey = `${imported.file}\0${imported.exportName}`
      if (visited.has(visitKey)) return []
      visited.add(visitKey)
      return exportedObjectEntries(imported.file, imported.exportName, ctx.project, visited).map(key => ({
        key, offset: fallbackOffset,
      }))
    }
  }
  return []
}

function isGlobalComponentsExpr(node: Node | null | undefined): boolean {
  if (!node || node.type !== 'MemberExpression' || member(node) !== 'components') return false
  return node.object.type === 'MemberExpression' && member(node.object) === 'global'
}

function isGlobalDirectivesExpr(node: Node | null | undefined): boolean {
  if (!node || node.type !== 'MemberExpression' || member(node) !== 'directives') return false
  return node.object.type === 'MemberExpression' && member(node.object) === 'global'
}

function hasRegisteredComponent(key: string, testRegistry: Registry, appRegistry: Registry): boolean {
  if (testRegistry.components.has(key) || appRegistry.components.has(key)) return true
  const pascal = toPascal(key)
  return testRegistry.components.has(pascal) || appRegistry.components.has(pascal)
}

const normalizeDirectiveKey = (key: string) => key
  .replace(/^v(?=[A-Z])/, '')
  .replace(/^v-/, '')
  .replace(/\B([A-Z])/g, '-$1')
  .toLowerCase()

function registeredDirectiveName(key: string, testRegistry: Registry, appRegistry: Registry): string | undefined {
  const norm = normalizeDirectiveKey(key)
  if (testRegistry.directives.has(norm) || appRegistry.directives.has(norm)) return norm
}

function globalObjName(expr: Node | null | undefined): string | undefined {
  const unwrapped = unwrapExpression(expr)
  return unwrapped?.type === 'Identifier' && GLOBAL_OBJECTS.has(unwrapped.name) ? unwrapped.name : undefined
}

function testRisks(
  node: Node,
  testRegistry: Registry,
  appRegistry: Registry,
  globallyRegisteredDirectives: ReadonlySet<string>,
  ctx: TestObjectContext,
  add: AddFinding,
): void {
  const addMockIfMatched = (name: string | undefined, offset: number, binding: string) => {
    if (!name) return
    const entry = testRegistry.imports.get(name)
    if ((entry && !entry.type) || testRegistry.components.has(name)) {
      add('global-mock', name, offset, 'Replace the global mock with vi.mock(...) for the imported module.', binding)
    }
  }
  const addComponentsFromExpr = (expr: Node | null | undefined, fallbackOffset: number, prefix: string) => {
    const seen = new Set<string>()
    for (const { key, offset } of collectComponentEntries(expr, ctx, fallbackOffset)) {
      const dedupeKey = `${key}\0${offset}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      if (hasRegisteredComponent(key, testRegistry, appRegistry)) {
        add('global-component', key, offset, 'Move this Vue Test Utils override from global.components to global.stubs.', `${prefix}.${key}`)
      }
    }
  }
  const addDirectivesFromExpr = (expr: Node | null | undefined, fallbackOffset: number, prefix: string) => {
    const seen = new Set<string>()
    for (const { key, offset } of collectComponentEntries(expr, ctx, fallbackOffset)) {
      const dedupeKey = `${key}\0${offset}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const norm = registeredDirectiveName(key, testRegistry, appRegistry)
      if (norm && !globallyRegisteredDirectives.has(norm)) {
        add(
          'global-directive',
          `v-${norm}`,
          offset,
          `Vue Test Utils ${prefix}.${key} will not intercept a locally imported v${toPascal(norm)} directive. Either opt into global app.directive('${norm}', ...) registration or mock the directive module explicitly.`,
          `${prefix}.${key}`,
        )
      }
    }
  }

  // 1. Global mock patterns: vi.stubGlobal, vi.spyOn(globalThis|window|global, ...), Object.assign/defineProperty(globalObj, ...)
  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
    const calleeObj = node.callee.object
    const calleeMethod = member(node.callee)
    if (calleeObj.type === 'Identifier' && calleeObj.name === 'vi') {
      if (calleeMethod === 'stubGlobal') {
        const name = stringValue(node.arguments[0])
        if (name) addMockIfMatched(name, node.start, `vi.stubGlobal('${name}')`)
      } else if (calleeMethod === 'spyOn') {
        const objName = globalObjName(node.arguments[0])
        const name = stringValue(node.arguments[1])
        if (objName && name) addMockIfMatched(name, node.start, `vi.spyOn(${objName}, '${name}')`)
      }
    } else if (calleeObj.type === 'Identifier' && calleeObj.name === 'Object' && calleeMethod === 'assign'
      && node.arguments.length >= 2) {
      const target = node.arguments[0]
      const objName = globalObjName(target)
      if (objName) {
        for (const arg of node.arguments.slice(1)) {
          const obj = unwrapExpression(arg)
          if (obj?.type !== 'ObjectExpression') continue
          for (const prop of obj.properties) {
            if (prop.type === 'Property') {
              const name = propertyName(prop)
              if (name) addMockIfMatched(name, prop.key.start, `Object.assign(${objName}, { ${name} })`)
            }
          }
        }
      } else if (isGlobalComponentsExpr(target)) {
        for (const arg of node.arguments.slice(1)) addComponentsFromExpr(arg, arg.start, 'config.global.components')
      } else if (isGlobalDirectivesExpr(target)) {
        for (const arg of node.arguments.slice(1)) addDirectivesFromExpr(arg, arg.start, 'config.global.directives')
      }
    } else if (calleeObj.type === 'Identifier' && calleeObj.name === 'Object' && calleeMethod === 'defineProperty'
      && node.arguments.length >= 2) {
      const objName = globalObjName(node.arguments[0])
      const name = stringValue(node.arguments[1])
      if (objName && name) addMockIfMatched(name, node.start, `Object.defineProperty(${objName}, '${name}')`)
    }
  }

  // 2. Global assignments & VTU config.global.components / config.global.directives assignments
  if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left.type === 'MemberExpression') {
    const objName = globalObjName(node.left.object)
    if (objName) {
      const name = member(node.left)
      if (name) addMockIfMatched(name, node.start, `${objName}.${name}`)
    } else if (isGlobalComponentsExpr(node.left)) {
      addComponentsFromExpr(node.right, node.right.start, 'config.global.components')
    } else if (isGlobalComponentsExpr(node.left.object)) {
      const key = member(node.left)
      if (key && hasRegisteredComponent(key, testRegistry, appRegistry)) {
        add('global-component', key, node.left.start, 'Move this Vue Test Utils override from global.components to global.stubs.', `config.global.components.${key}`)
      }
    } else if (isGlobalDirectivesExpr(node.left)) {
      addDirectivesFromExpr(node.right, node.right.start, 'config.global.directives')
    } else if (isGlobalDirectivesExpr(node.left.object)) {
      const key = member(node.left)
      const norm = key ? registeredDirectiveName(key, testRegistry, appRegistry) : undefined
      if (key && norm && !globallyRegisteredDirectives.has(norm)) {
        add(
          'global-directive',
          `v-${norm}`,
          node.left.start,
          `Vue Test Utils config.global.directives.${key} will not intercept a locally imported v${toPascal(norm)} directive. Either opt into global app.directive('${norm}', ...) registration or mock the directive module explicitly.`,
          `config.global.directives.${key}`,
        )
      }
    }
  }

  // 3. Inline mount/shallowMount options: { global: { components: ..., directives: ... } }
  if (node.type === 'Property' && node.kind === 'init' && propertyName(node) === 'global'
    && node.value.type === 'ObjectExpression') {
    for (const item of node.value.properties) {
      if (item.type !== 'Property') continue
      const key = propertyName(item)
      if (key === 'components') addComponentsFromExpr(item.value, item.value.start, 'global.components')
      else if (key === 'directives') addDirectivesFromExpr(item.value, item.value.start, 'global.directives')
    }
  }
}

const TEST_HELPER_PATH = /(?:^|\/)(?:__tests__|__mocks__|tests?|test-utils|mocks|stubs|fixtures)(?:\/|$)|(?:^|\/)[^/]*(?:helper|mock|stub|setup|fixture|test-util)[^/]*$/i

function discoverSharedTestHelpers(
  project: Project,
  tests: readonly string[],
  vitestSetupFiles: readonly string[],
): { helperFiles: Set<string>; setupScopeFiles: Set<string>; helperImporters: Map<string, Set<string>> } {
  const helperFiles = new Set<string>()
  const setupScopeFiles = new Set<string>(vitestSetupFiles)
  const helperImporters = new Map<string, Set<string>>()
  const testSet = new Set(tests)
  const localDepsCache = new Map<string, string[]>()

  const localImportsOf = (file: string): string[] => {
    const cached = localDepsCache.get(file)
    if (cached) return cached
    const deps: string[] = []
    if (!file.endsWith('.vue')) {
      try {
        const source = readFileSync(file, 'utf8')
        const parsed = parseSync(file, source)
        if (!parsed.errors.length) {
          for (const stmt of parsed.program.body) {
            if (stmt.type === 'ImportDeclaration' && stmt.importKind === 'type') continue
            if (stmt.type === 'ExportAllDeclaration' && stmt.exportKind === 'type') continue
            if (stmt.type === 'ExportNamedDeclaration' && stmt.exportKind === 'type') continue
            const spec = sourceOf(stmt)
            if (!spec) continue
            const target = project.resolveLocal(spec, dirname(file))
            const resolved = target && project.sourceModule(target)
            if (resolved && !resolved.endsWith('.vue')) deps.push(resolved)
          }
        }
      } catch {
        // Ignore unreadable helper files; audit focuses on statically inspectable files.
      }
    }
    localDepsCache.set(file, deps)
    return deps
  }

  const isSpecFile = (file: string) => /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(file)
  const isTestHelper = (file: string) => !isSpecFile(file) && (testSet.has(file) || TEST_HELPER_PATH.test(relative(project.root, file)))

  for (const testFile of tests) {
    if (!isSpecFile(testFile)) continue
    const visited = new Set<string>([testFile])
    const queue = [...localImportsOf(testFile)]
    while (queue.length) {
      const next = queue.pop()!
      if (visited.has(next)) continue
      visited.add(next)
      if (!isTestHelper(next)) continue
      if (!testSet.has(next)) helperFiles.add(next)
      const importers = helperImporters.get(next) ?? new Set<string>()
      importers.add(testFile)
      helperImporters.set(next, importers)
      for (const dep of localImportsOf(next)) {
        if (!visited.has(dep)) queue.push(dep)
      }
    }
  }

  for (const setupFile of vitestSetupFiles) {
    const visited = new Set<string>([setupFile])
    const queue = [...localImportsOf(setupFile)]
    while (queue.length) {
      const next = queue.pop()!
      if (visited.has(next)) continue
      visited.add(next)
      if (!isTestHelper(next)) continue
      if (!testSet.has(next)) helperFiles.add(next)
      setupScopeFiles.add(next)
      for (const dep of localImportsOf(next)) {
        if (!visited.has(dep)) queue.push(dep)
      }
    }
  }

  return { helperFiles, setupScopeFiles, helperImporters }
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
  const setupFiles: string[] = []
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
      if (node.type === 'Property' && propertyName(node) === 'setupFiles') {
        const single = stringValue(node.value)
        if (single) setupFiles.push(resolve(dirname(file), single))
        else if (node.value.type === 'ArrayExpression') {
          for (const el of node.value.elements) {
            const val = el ? stringValue(el) : undefined
            if (val) setupFiles.push(resolve(dirname(file), val))
          }
        }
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
    setupFiles.push(...inherited.setupFiles)
  }
  return { aliases, packages, autoImport, setupFiles: [...new Set(setupFiles)] }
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

type AddFinding = (kind: AuditKind, name: string, offset: number, message: string, binding?: string) => void

export function auditProject(options: AuditOptions = {}, context: {
  registry?: Registry
  testRegistry?: Registry
  testRegistrySource?: TestRegistrySource
  configGraph?: ConfigDependencyGraph
  onConfigError?: (file: string, error: unknown) => void
} = {}): AuditReport {
  const root = resolve(options.root ?? process.cwd())
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Project root is not a directory: ${root}`)
  for (const file of [options.importsDts, options.componentsDts, options.unimportItems, options.config]) {
    if (file !== undefined && !isFile(resolve(root, file))) throw new Error(`Audit input file does not exist: ${resolve(root, file)}`)
  }
  const project = new Project({ ...options, root })
  let graph = context.configGraph
  if (!graph) {
    try { graph = discoverConfigDependencies({ root, config: options.config }) } catch { graph = undefined }
  }
  const tests = project.testFiles()
  const discoveredTests = project.discoveredTestFiles()
  const resolvedRegistries = context.registry && (context.testRegistry !== undefined || context.testRegistrySource !== undefined)
    ? {
        registry: context.registry,
        testRegistry: context.testRegistry,
        testRegistrySource: context.testRegistrySource ?? (context.testRegistry ? 'dedicated' : 'shared'),
      }
    : (() => {
        const resolved = resolveProjectRegistries(project, {
          testRegistry: options.testRegistry,
          configGraph: graph,
          includesTests: tests.length > 0,
        })
        return {
          registry: context.registry ?? resolved.registry,
          testRegistry: context.testRegistry ?? resolved.testRegistry,
          testRegistrySource: context.testRegistrySource ?? (context.testRegistry ? 'dedicated' : resolved.testRegistrySource),
        }
      })()
  const { registry, testRegistry, testRegistrySource } = resolvedRegistries
  // Preserve strict isolation when Vitest owns a missing dedicated dts output (e.g. dts: 'vitest-auto-imports.d.ts'),
  // but when Vitest explicitly disables dts generation (dts: false) and has no dedicated registry, fall back to the
  // application registry for risk auditing so audit never silently hides global-mock risks.
  const vitestDisabledImportsDts = Boolean(graph && testRegistry && !testRegistry.sources.imports) && (() => {
    const vitestImports = graph!.plugins.filter(usage => usage.configKind === 'vitest'
      && (usage.plugin === 'unplugin-auto-import' || usage.capabilities.includes('script-imports')))
    return vitestImports.length > 0 && vitestImports.every(usage => usage.options?.dts === false)
  })()
  const effectiveTestRegistry: Registry = testRegistry
    ? {
        sources: {
          imports: testRegistry.sources.imports ?? (vitestDisabledImportsDts ? registry.sources.imports : undefined),
          components: testRegistry.sources.components ?? registry.sources.components,
        },
        imports: testRegistry.sources.imports || !vitestDisabledImportsDts ? testRegistry.imports : registry.imports,
        components: testRegistry.sources.components ? testRegistry.components : registry.components,
        directives: testRegistry.sources.components ? testRegistry.directives : registry.directives,
      }
    : registry
  const globallyRegisteredDirectives = project.globalRegistrations().directives
  const findings: AuditFinding[] = []
  const importsByFile = new Map<string, { local: string; imported: string; from: string; type: boolean }[]>()
  const annotate = (file: string, source: string): AddFinding => (kind, name, offset, message, binding) => {
    const lines = source.slice(0, offset).split(/\r\n|\r|\n/)
    const evidenceSource: AuditFinding['evidenceSource'] = kind === 'global-mock'
      ? (vitestDisabledImportsDts ? 'app-registry-candidate' : 'confirmed-test-registry')
      : (kind === 'global-component' || kind === 'global-directive')
        ? 'confirmed-test-registry'
        : undefined
    findings.push({
      kind, file, name, line: lines.length, column: lines.at(-1)!.length + 1, message,
      ...(binding ? { binding } : {}),
      ...(evidenceSource ? { evidenceSource } : {}),
    })
  }
  const viteConfig = options.config === undefined ? findViteConfig(root) : resolve(root, options.config)
  const evidence = (file: string) => {
    try { return configEvidence(file) } catch (error) {
      if (!context.onConfigError) throw error
      context.onConfigError(file, error)
    }
  }
  const vite = viteConfig ? evidence(viteConfig) : undefined
  const vitest = findVitestConfigs(root).flatMap(file => {
    const config = evidence(file)
    return config ? [{ file, ...config }] : []
  })
  for (const config of vitest) {
    if (!config.autoImport) continue
    const { file, source, offset } = config.autoImport
    const configName = basename(config.file)
    annotate(file, source)('vitest-auto-import', 'unplugin-auto-import', offset,
      vite && !vite.autoImport
        ? configName + ' still uses unplugin-auto-import. The Vite config has no direct AutoImport reference. Review which globals the tests still receive.'
        : configName + ' still uses unplugin-auto-import. Compare its scope with Vite before removing the plugin.')
  }

  const vitestSetupFiles = [...new Set([
    ...(vite?.setupFiles ?? []),
    ...vitest.flatMap(config => config.setupFiles),
  ])].filter(isFile)
  const { helperFiles, setupScopeFiles, helperImporters } = discoverSharedTestHelpers(project, tests, vitestSetupFiles)
  const testFiles = new Set([...tests, ...vitestSetupFiles, ...helperFiles])
  const files = new Set([...testFiles, ...(vitest.length ? project.sourceFiles() : [])])
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    const add = annotate(file, source)
    const isTestFile = testFiles.has(file)
    const inspect = (code: string, filename: string, start: number) => {
      const addAtOffset: AddFinding = (kind, name, offset, message, binding) => add(kind, name, start + offset, message, binding)
      const result = parseSync(filename, code)
      if (result.errors.length) return
      const testObjCtx = isTestFile ? buildTestObjectContext(file, result.program, project) : undefined
      walk(result.program, {
        enter(node) {
          if (isTestFile && node.type === 'ImportDeclaration') {
            const imports = importsByFile.get(file) ?? []
            for (const specifier of node.specifiers) {
              const imported = specifier.type === 'ImportDefaultSpecifier' ? 'default'
                : specifier.type === 'ImportNamespaceSpecifier' ? '*'
                : specifier.imported.type === 'Identifier' ? specifier.imported.name : String(specifier.imported.value)
              imports.push({ local: specifier.local.name, imported, from: node.source.value,
                type: node.importKind === 'type' || (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') })
            }
            importsByFile.set(file, imports)
          }
          if (isTestFile && testObjCtx) {
            testRisks(node, effectiveTestRegistry, registry, globallyRegisteredDirectives, testObjCtx, addAtOffset)
          }
          const specifier = sourceOf(node)
          if (!specifier || !isVirtual(specifier)) return
          const missing = vitest.filter(config => !covered(specifier, config))
          if (missing.length) {
            addAtOffset('vitest-virtual-module', specifier, node.start,
              'No matching alias or plugin was detected in ' + missing.map(config => basename(config.file)).join(', ')
              + '. Verify Vitest can resolve this module or add an alias or stub.')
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
  for (const repo of findNestedGitRepos(project)) {
    findings.push({
      kind: 'git-submodule', file: repo.file, line: repo.line, column: 1, name: relative(root, repo.root),
      message: 'Source changes here belong to a separate Git repository. Commit them there before updating the parent repository reference.',
    })
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column)
  const byKind: Record<AuditKind, number> = {
    'global-mock': 0,
    'global-component': 0,
    'global-directive': 0,
    'git-submodule': 0,
    'vitest-auto-import': 0,
    'vitest-virtual-module': 0,
  }
  const mockFiles = new Set<string>()
  const symbols = new Map<string, number>()
  for (const finding of findings) {
    byKind[finding.kind]++
    if (finding.kind === 'global-mock') {
      mockFiles.add(finding.file)
      symbols.set(finding.name, (symbols.get(finding.name) ?? 0) + 1)
    }
  }
  const directives = directiveUsage(project, registry)
  const risks = graph ? resolverRisks(project, graph, options.externalStyles) : []
  const entries = inspectApplicationEntries(project.root, isFile,
    (from, directory) => project.resolveLocal(from, directory),
    path => project.sourceModule(path),
    project.srcDirs)
  const preflight = preflightReport(project, registry, graph, directives, risks, entries, globallyRegisteredDirectives)

  const references: (ConfigReference & { span?: SourceSpan })[] = graph
    ? [
        ...graph.generatedFiles.flatMap(file => file.consumers.map(consumer => ({
          file: consumer.file, kind: consumer.kind, target: file.path,
          removableSafely: consumer.removableSafely, reason: consumer.reason,
          manualReview: !consumer.removableSafely,
          ...(consumer.jsonPath ? { jsonPath: consumer.jsonPath } : {}),
          ...(consumer.span ? { span: consumer.span } : {}),
        }))),
        // Package scripts are reported for review only; verification scripts may assert absence.
        ...graph.scriptReferences.map(reference => ({
          file: reference.file, kind: 'script' as const, target: reference.targetFile,
          removableSafely: false, reason: reference.reason, manualReview: false,
        })),
      ]
    : []
  const lineAt = (file: string, offset: number) => {
    try { return readFileSync(file, 'utf8').slice(0, offset).split(/\r\n|\n|\r/).length } catch { return undefined }
  }
  const configReferences = [...new Map(references.map(({ span, ...reference }) => {
    const value = span ? { ...reference, line: lineAt(reference.file, span.start) } : reference
    return [JSON.stringify([reference.file, reference.kind, reference.target, reference.reason,
      reference.jsonPath ?? null, span?.start ?? null]), value]
  })).values()]
    .sort((a, b) => a.file.localeCompare(b.file) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind))

  const includedTests = new Set(project.options.includeTests ? tests : [])
  const skippedTestFiles = discoveredTests.filter(file => !includedTests.has(file))
  const tasks = buildTasks({
    findings, registry, testRegistry: effectiveTestRegistry, importsByFile, directives, globallyRegisteredDirectives,
    resolverRisks: risks, entries, configReferences, manualDecisions: preflight.manualDecisions,
    nestedRepos: preflight.nestedRepos, tests: preflight.tests, skippedTestFiles,
    setupFiles: setupScopeFiles, allTestFiles: tests, helperImporters,
  })

  const hasTestSources = Boolean(testRegistry && (testRegistry.sources.imports || testRegistry.sources.components))
  return {
    root, sources: registry.sources,
    ...(hasTestSources ? { testSources: testRegistry!.sources } : {}),
    testRegistrySource,
    findings, tasks, configReferences,
    summary: {
      total: findings.length, testFiles: tests.length, byKind,
      globalMocks: {
        files: mockFiles.size, calls: byKind['global-mock'],
        symbols: [...symbols].map(([name, calls]) => ({ name, calls }))
          .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
      },
      tasks: tasks.length,
      configReferences: configReferences.length,
    },
    preflight,
  }
}
