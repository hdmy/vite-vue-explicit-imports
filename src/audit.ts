import { propertyName, sourceOf, stringValue } from './config-ast'
import { readFileSync, statSync } from 'node:fs'
import { parse } from '@vue/compiler-sfc'
import { parseSync } from 'oxc-parser'
import type { Node } from 'oxc-parser'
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

export type AuditKind = 'global-mock' | 'global-component' | 'git-submodule' | 'vitest-auto-import' | 'vitest-virtual-module'

export interface AuditFinding {
  kind: AuditKind
  file: string
  line: number
  column: number
  name: string
  message: string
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
  /** High-frequency directives should prefer one application-level registration. */
  recommendGlobal: boolean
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
  /** High-frequency global directives that need an application-level strategy. */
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

function directiveDecisions(reports: DirectiveUsageReport[]): PreflightDecision[] {
  return reports.filter(highFrequency).map(report => ({
    code: 'directive-strategy',
    message: `v-${report.name} is used ${report.occurrences} time(s) in ${report.files.length} file(s).`,
    action: 'Prefer one application-level registration (for example an app.use(...) call) in every entry over per-file imports, then confirm the directive side effects.',
  }))
}

function preflightDirectives(reports: DirectiveUsageReport[], registry: Registry): PreflightDirective[] {
  return reports.filter(highFrequency).map(report => {
    const entry = registry.directives.get(report.name)
    return { name: `v-${report.name}`, occurrences: report.occurrences, files: report.files.length,
      recommendGlobal: true, ...(entry?.from ? { module: entry.from } : {}) }
  })
}

function preflightReport(project: Project, registry: Registry, graph: ConfigDependencyGraph | undefined,
  directives: DirectiveUsageReport[], risks: ResolverRisk[], entries: EntryInspection,
): PreflightReport {
  const discovered = project.discoveredTestFiles()
  const included = project.options.includeTests ? project.testFiles() : []
  const includedSet = new Set(included)
  const skippedFiles = discovered.filter(file => !includedSet.has(file))
  const manualDecisions = graph ? graphDecisions(graph) : []
  manualDecisions.push(...resolverDecisions(risks), ...directiveDecisions(directives))
  return {
    tests: { discovered: discovered.length, included: included.length, skipped: skippedFiles.length,
      skippedFiles: skippedFiles.map(file => relative(project.root, file)) },
    nestedRepos: findNestedGitRepos(project).map(repo => ({
      root: repo.root, file: repo.file, line: repo.line, path: relative(project.root, repo.root),
    })),
    manualDecisions,
    directives: preflightDirectives(directives, registry),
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
  resolverRisks: ResolverRisk[]
  entries: EntryInspection
  configReferences: ConfigReference[]
  manualDecisions: PreflightDecision[]
  nestedRepos: PreflightRepo[]
  tests: PreflightTests
  /** Absolute paths of discovered tests outside this audit scope. */
  skippedTestFiles: string[]
}

/** Group raw findings and preflight evidence into deterministic agent tasks. */
function buildTasks(input: TaskInput): AgentTask[] {
  const tasks: AgentTask[] = []
  const resolveForFile = (symbol: string, file: string, prefer: 'import' | 'component' = 'import') => {
    const modules = new Set<string>()
    // Only match the actual local binding in this file; aliased imports like
    // `import { useRoute as customRoute }` do not bind `useRoute`.
    for (const item of input.importsByFile.get(file) ?? []) {
      if (!item.type && item.local === symbol) modules.add(item.from)
    }
    const entry = prefer === 'component'
      ? input.testRegistry.components.get(symbol) ?? input.testRegistry.imports.get(symbol)
      : input.testRegistry.imports.get(symbol) ?? input.testRegistry.components.get(symbol)
    if (entry?.from) modules.add(entry.from)
    if (modules.size === 1) return { module: [...modules][0], sourceResolution: 'resolved' as const }
    if (modules.size > 1) return { sourceResolution: 'unresolved' as const, candidates: [...modules].sort() }
    return { sourceResolution: 'unresolved' as const }
  }
  const locations = (findings: AuditFinding[]) => findings
    .map(finding => ({ file: finding.file, line: finding.line, detail: finding.message }))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)

  const addSymbolTasks = (
    kind: 'global-mock' | 'global-component',
    taskKind: 'test-global-mock' | 'test-global-component',
    prefer: 'import' | 'component',
    suggestedAction: string,
    messageFor: (symbol: string) => string,
  ) => {
    const buckets = new Map<string, {
      symbol: string
      module?: string
      sourceResolution: 'resolved' | 'unresolved'
      candidates: Set<string>
      findings: AuditFinding[]
    }>()
    for (const finding of input.findings) {
      if (finding.kind !== kind) continue
      const resolution = resolveForFile(finding.name, finding.file, prefer)
      const key = resolution.sourceResolution === 'resolved'
        ? `${finding.name}\0resolved\0${resolution.module}`
        : `${finding.name}\0unresolved`
      const bucket = buckets.get(key) ?? {
        symbol: finding.name,
        module: resolution.sourceResolution === 'resolved' ? resolution.module : undefined,
        sourceResolution: resolution.sourceResolution,
        candidates: new Set<string>(),
        findings: [],
      }
      if (resolution.sourceResolution === 'unresolved' && resolution.candidates) {
        for (const candidate of resolution.candidates) bucket.candidates.add(candidate)
      }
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
      tasks.push({
        kind: taskKind,
        symbol: bucket.symbol,
        ...(bucket.module ? { module: bucket.module } : {}),
        sourceResolution: bucket.sourceResolution,
        ...(bucket.sourceResolution === 'unresolved' && candidates.length ? { candidates } : {}),
        autoFixable: false,
        affectedFiles: files,
        locations: locations(bucket.findings),
        suggestedAction,
        verification: ['run-affected-tests'],
        message: messageFor(bucket.symbol),
      })
    }
  }

  addSymbolTasks(
    'global-mock', 'test-global-mock', 'import', 'review-module-mock',
    symbol => `Replace global mocks for ${symbol} with explicit module mocks.`,
  )
  addSymbolTasks(
    'global-component', 'test-global-component', 'component', 'review-global-stub',
    symbol => `Move the global ${symbol} component override from global.components to global.stubs.`,
  )
  for (const report of input.directives.filter(highFrequency)) {
    const entry = input.registry.directives.get(report.name)
    tasks.push({
      kind: 'high-frequency-directive', symbol: `v-${report.name}`,
      ...(entry?.from ? { module: entry.from, sourceResolution: 'resolved' as const } : { sourceResolution: 'unresolved' as const }),
      autoFixable: false, affectedFiles: report.files,
      locations: report.locations.map(location => ({ ...location })),
      suggestedAction: 'plan-directive-registration', verification: ['review-entry-registrations', 'run-affected-tests'],
      message: `v-${report.name} is used ${report.occurrences} time(s) in ${report.files.length} file(s). Prefer one application-level registration in every entry over per-file imports.`,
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
  const effectiveTestRegistry = testRegistry ?? registry
  const findings: AuditFinding[] = []
  const importsByFile = new Map<string, { local: string; imported: string; from: string; type: boolean }[]>()
  const annotate = (file: string, source: string): AddFinding => (kind, name, offset, message) => {
    const lines = source.slice(0, offset).split(/\r\n|\r|\n/)
    findings.push({ kind, file, name, line: lines.length, column: lines.at(-1)!.length + 1, message })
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
          if (isTestFile) testRisks(node, effectiveTestRegistry, addAtOffset)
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
  const directives = directiveUsage(project, registry)
  const risks = graph ? resolverRisks(project, graph, options.externalStyles) : []
  const entries = inspectApplicationEntries(project.root, isFile,
    (from, directory) => project.resolveLocal(from, directory),
    path => project.sourceModule(path),
    project.srcDirs)
  const preflight = preflightReport(project, registry, graph, directives, risks, entries)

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
  const tasks = buildTasks({ findings, registry, testRegistry: effectiveTestRegistry, importsByFile, directives, resolverRisks: risks, entries,
    configReferences, manualDecisions: preflight.manualDecisions, nestedRepos: preflight.nestedRepos,
    tests: preflight.tests, skippedTestFiles })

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
