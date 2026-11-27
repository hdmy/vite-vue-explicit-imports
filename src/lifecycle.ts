import { lstatSync, readFileSync, statSync } from 'node:fs'
import { parse } from '@vue/compiler-sfc'
import { basename, dirname, relative, resolve } from 'pathe'
import { globSync } from 'tinyglobby'
import pkg from '../package.json'
import { auditProject } from './audit'
import type { AuditReport, PreflightReport } from './audit'
import { createWriteBoundary, findNestedGitRepos, insidePath } from './boundary'
import { removeConfigNodes, removeJsonPaths, removeUnusedBindings, referencesPlugin } from './cleanup'
import { CAPABILITIES, discoverConfigDependencies } from './config-graph'
import type { AutoImportCapability, AutoImportPlugin, ConfigDependencyGraph, GeneratedFile, ManualReviewItem,
  PluginUsage, SourceSpan } from './config-graph'
import { existingDeclaredGlobalDirectives } from './directives'
import { findViteConfig, GENERATED_EXCLUDE, isFile, Project, readJsonc } from './project'
import { classifyConfigGraph, resolveProjectRegistries } from './registries'
import { migrationCompleteness } from './report'
import { check, sessionSourceScope, sessionTestScope } from './run'
import type { Session, SessionOptions } from './run'
import { applyCleanup, detectPackageManager, formatRemoveDependencyCommand } from './lifecycle-files'
import type { CleanupSnapshot, PackageManager } from './lifecycle-files'
import type {
  ApplyState, Category, CompletenessStatus, IssueOwner, MigrationCompleteness, ScanDiagnostic, ScanStatus, SourceScope, TestScope,
} from './types'

export type MigrationStatus = 'ready' | 'blocked' | 'manual-review' | 'already-clean' | 'completed'
export type StageStatus = 'completed' | 'incomplete' | 'blocked'
export type StaticMigrationStatus = StageStatus | 'unverified'
export type ProjectVerificationStatus = 'not-run'
export type RequiredVerificationCheck = 'typecheck' | 'lint' | 'test' | 'build'

export interface StaticDetectionCapabilities {
  imports: 'registry-backed' | 'unavailable-no-registry' | 'not-targeted'
  components: 'registry-backed' | 'registry-free' | 'not-targeted'
  directives: 'registry-backed' | 'registry-free' | 'not-targeted'
}

export interface MigrationOptions extends Omit<SessionOptions, 'mode' | 'paths' | 'report'> {
  categories?: Category[]
  capabilities?: AutoImportCapability[]
  allowNestedRepos?: boolean | string[]
}
export interface FinalizeOptions extends MigrationOptions { apply?: boolean; dryRun?: boolean }

export interface PlannedEdit {
  file: string
  reason: string
  capability: AutoImportCapability
  before: string
  after: string
  diff: string
}
export interface PlannedDeletion {
  file: string
  reason: string
  capability: AutoImportCapability
}
export interface PlannedDependencyRemoval {
  plugin: AutoImportPlugin
  file: string
  section: 'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies'
  packageManager: PackageManager
  command: string
}
export interface PlannedPluginRemoval { usage: PluginUsage; file: string; plugin: AutoImportPlugin }
export interface RetainedPlugin { usage: PluginUsage; reasons: string[] }
export interface UnresolvedPlugin { usage: PluginUsage; reasons: string[] }
export interface MigrationIssue {
  code: string
  message: string
  /** Primary file to open first; matches `files[0]` when both are present. */
  file?: string
  /** Every file associated with the issue. */
  files?: string[]
  capability?: AutoImportCapability
  /** Why the issue blocks or needs review. */
  reason: string
  owner: IssueOwner
  /** Concrete next command or edit. */
  nextStep: string
}
export interface ProjectExitStatus {
  /** Project-wide Target 2 completion state across all detected capabilities and legacy plugins. */
  status: CompletenessStatus
  remainingCapabilities: AutoImportCapability[]
  remainingPlugins: AutoImportPlugin[]
}
export interface MigrationStages {
  /** Static source and test migration scan status (`unverified` once script-import registry is gone). */
  staticMigration: StaticMigrationStatus
  /** Legacy plugin config, generated files, config consumers, and dependency cleanup status. */
  infrastructureCleanup: StageStatus
  /** Real project verification (typecheck, lint, test, build) is never forged by this tool. */
  projectVerification: ProjectVerificationStatus
}
export interface MigrationVerificationState {
  status: ProjectVerificationStatus
  requiredChecks: RequiredVerificationCheck[]
  message: string
}
export interface MigrationPlan {
  toolVersion: string
  generatedAt: string
  root: string
  status: MigrationStatus
  targetCapabilities: AutoImportCapability[]
  detectedCapabilities: AutoImportCapability[]
  scanStatus: ScanStatus
  diagnostics: ScanDiagnostic[]
  findingsSummary: ReturnType<typeof check>['summary']
  configGraph: ConfigDependencyGraph
  auditSummary: AuditReport['summary']
  detectedPlugins: PluginUsage[]
  plannedRemovals: PlannedPluginRemoval[]
  plannedEdits: PlannedEdit[]
  plannedDeletions: PlannedDeletion[]
  dependencyRemovals: PlannedDependencyRemoval[]
  retainedPlugins: RetainedPlugin[]
  unresolvedPlugins: UnresolvedPlugin[]
  blockers: MigrationIssue[]
  manualReview: MigrationIssue[]
  /** Non-test source coverage of this plan. */
  sourceScope: SourceScope
  /** Test coverage of this plan; skipped tests keep the plan from reporting completion. */
  testScope: TestScope
  /** Machine-readable completion state, separate from `scanStatus`. */
  completeness: MigrationCompleteness
  /** Project-wide Target 2 exit status, distinct from selected-capability completion. */
  projectExit: ProjectExitStatus
  /** Distinct status of static migration, infrastructure cleanup, and real project verification. */
  stages: MigrationStages
  /** Explicit static detection capability per category (before and after registry removal). */
  staticDetection: StaticDetectionCapabilities
  /** Honest verification status: real typecheck/lint/test/build must be run by the Agent or developer. */
  verification: MigrationVerificationState
  /** Structured pre-migration risks: test scope, nested repositories, manual decisions. */
  preflight: PreflightReport
}
export interface MigrationFinalization extends MigrationPlan {
  dryRun: boolean
  applied: boolean
  /** `none` when nothing was applied, `partial` when safe cleanup ran but work remains, `complete` when selected capabilities completed. */
  applyState: ApplyState
  appliedEdits: string[]
  appliedDeletions: string[]
}

const sourceCapabilities = {
  imports: 'script-imports', components: 'template-components', directives: 'template-directives',
} as const
const categories = Object.keys(sourceCapabilities) as Category[]
const generatedCapabilities: AutoImportCapability[] = ['generated-type-declarations', 'generated-eslint-globals']
const pluginSources = {
  'unplugin-auto-import': ['script-imports'],
  'unplugin-vue-components': ['template-components', 'template-directives'],
  'vite-vue-explicit-imports': [],
} satisfies Record<AutoImportPlugin, AutoImportCapability[]>
const legacy = (usage: PluginUsage) => usage.plugin !== 'vite-vue-explicit-imports'
const STATIC_BLOCKER_CODES = new Set([
  'missing-registry',
  'incomplete-scan',
  'remaining-findings',
  'excluded-scope',
  'out-of-scope-entries',
  'global-mock',
  'global-component',
])

interface IssueAction { owner: IssueOwner; nextStep: string; reason?: string }

const manualActions: Record<string, IssueAction> = {
  'dynamic-config': { owner: 'agent', nextStep: 'Rewrite the plugin configuration into a static form or remove the plugin manually, then re-run plan.' },
  'dynamic-directives': { owner: 'agent', nextStep: 'Target both template capabilities or confirm the directive registration manually, then re-run plan.' },
  'resolver-side-effects': { owner: 'developer', nextStep: 'Confirm resolver styles and side effects in every entry, then pass --external-styles <package> or keep the resolver.' },
  'external-config': { owner: 'developer', nextStep: 'Update the shared configuration in the project that owns it.' },
  'git-boundary': { owner: 'developer', nextStep: 'Commit inside the nested repository and update the parent reference, or pass --allow-nested-repos <root>.' },
  'unsafe-config-edit': { owner: 'agent', nextStep: 'Edit the configuration manually, then re-run plan.' },
  'non-editable-plugin': { owner: 'agent', nextStep: 'Move the plugin call into a directly editable plugins array element, then re-run plan.' },
  'retained-guard': { owner: 'agent', nextStep: 'Review guard modes and registry paths, then re-run plan.' },
  'possible-generator': { owner: 'developer', nextStep: 'Confirm whether the dynamic or shared configuration still generates this file; keep it if so.' },
  'retained-guard-registry': { owner: 'agent', nextStep: 'Update the retained guard before deleting this registry.' },
  'unsafe-generated-file': { owner: 'developer', nextStep: 'Inspect the generated file path or permissions and delete it manually if intended.' },
  'unhandled-consumer': { owner: 'agent', nextStep: 'Update the listed configuration consumer manually, then re-run plan.' },
  'unsafe-consumer-edit': { owner: 'agent', nextStep: 'Edit the consumer configuration manually, then re-run plan.' },
  'unaccounted-plugin': { owner: 'tool', nextStep: 'Report this as a tool defect; do not remove the plugin manually.' },
  'unresolved-plugin': { owner: 'agent', nextStep: 'Resolve the listed plugin issues or retain the plugin explicitly.' },
  'retained-dependency': { owner: 'agent', nextStep: 'Remove the remaining references to the plugin or keep the dependency.' },
  'workspace-dependency': { owner: 'developer', nextStep: 'Uninstall the dependency from its owning workspace using the workspace package manager, then re-run plan.' },
  'remove-dependencies': { owner: 'agent', nextStep: 'Uninstall the unused legacy dependencies with the project package manager, then re-run plan.' },
  'unparsed-config': { owner: 'agent', nextStep: 'Inspect the configuration manually; fix parse errors or remove the plugin by hand.' },
  'oxlint-consumer': { owner: 'agent', nextStep: 'Update or remove the .oxlintrc.json reference before deleting the generated file.' },
  'script-consumer': { owner: 'developer', nextStep: 'Update the package script (or confirm it only asserts absence) before deleting the generated file.' },
  'complex-eslint': { owner: 'agent', nextStep: 'Update the computed ESLint globals reference manually.' },
  'unreadable-generated-file': { owner: 'developer', nextStep: 'Inspect the generated file manually before deleting it.' },
  'vitest-auto-import': { owner: 'agent', nextStep: 'Compare this Vitest config with Vite; remove the AutoImport plugin or keep the matching globals.' },
  'vitest-virtual-module': { owner: 'agent', nextStep: 'Add a Vitest alias or stub so the virtual module resolves, then re-run plan.' },
  'transaction-backup-retained': { owner: 'developer', nextStep: 'Remove the backup directory after confirming the applied changes.' },
  'global-mock': { owner: 'agent', nextStep: 'Replace the global mock with vi.mock for the source module; see audit tasks.' },
  'global-mock-candidate': { owner: 'agent', nextStep: 'Vitest has no dedicated auto-import registry (dts: false). Confirm whether this global mock targets a migrated module and replace with vi.mock if needed.' },
  'global-component': { owner: 'agent', nextStep: 'Move global.components overrides to global.stubs.' },
  'global-directive': { owner: 'agent', nextStep: 'Align VTU global.directives stub with the directive scope: opt into app.directive(...) registration or mock the locally imported directive module.' },
  'missing-directive-declaration': { owner: 'agent', nextStep: 'Preserve GlobalDirectives declarations in a standalone .d.ts file (e.g. src/global-directives.d.ts) before deleting the generated components declaration.' },
}

const blockerActions: Record<string, IssueAction> = {
  'missing-registry': { owner: 'developer', nextStep: 'Generate the registry (run the legacy plugin once) or pass --imports-dts/--components-dts, then re-run plan.' },
  'incomplete-scan': { owner: 'agent', nextStep: 'Fix the scan diagnostics in plan.diagnostics, then re-run plan.' },
  'remaining-findings': { owner: 'agent', nextStep: 'Run migrate for the affected files, then re-run plan.' },
  'excluded-scope': { owner: 'developer', nextStep: 'Remove --exclude patterns that omit project sources or tests, then re-run plan.' },
  'out-of-scope-entries': { owner: 'developer', nextStep: 'Pass --src-dirs <dirs> covering the listed application entry files, then re-run plan.' },
  'global-mock': { owner: 'agent', nextStep: 'Replace the global mock with vi.mock for the source module; see audit tasks.' },
  'global-component': { owner: 'agent', nextStep: 'Move global.components overrides to global.stubs.' },
  'unaccounted-plugin': { owner: 'tool', nextStep: 'Report this as a tool defect; do not remove the plugin manually.' },
  'apply-failed': { owner: 'tool', nextStep: 'Inspect the failure and the retained backup, then re-run finalize --apply.' },
}

function migrationIssue(kind: 'blocker' | 'manual', code: string, message: string, options: {
  file?: string
  files?: string[]
  capability?: AutoImportCapability
  reason?: string
  owner?: IssueOwner
  nextStep?: string
} = {}): MigrationIssue {
  const action = (kind === 'blocker' ? blockerActions : manualActions)[code]
  const file = options.file ?? options.files?.[0]
  return {
    code, message,
    ...(file ? { file } : {}),
    ...(options.files?.length ? { files: options.files } : {}),
    ...(options.capability ? { capability: options.capability } : {}),
    reason: options.reason ?? action?.reason ?? message,
    owner: options.owner ?? action?.owner ?? 'agent',
    nextStep: options.nextStep ?? action?.nextStep ?? 'Review the item and re-run plan.',
  }
}

function statusOf(
  plan: Pick<MigrationPlan, 'blockers' | 'manualReview' | 'plannedEdits' | 'plannedDeletions' | 'plannedRemovals' | 'dependencyRemovals' | 'detectedPlugins' | 'detectedCapabilities'>,
  applied = false,
): MigrationStatus {
  if (plan.blockers.length) return 'blocked'
  if (plan.manualReview.length) return 'manual-review'
  if (applied) return 'completed'
  if (!plan.plannedEdits.length && !plan.plannedDeletions.length && !plan.plannedRemovals.length
    && !plan.dependencyRemovals.length
    && !plan.detectedPlugins.some(legacy) && !plan.detectedCapabilities.length) return 'already-clean'
  return 'ready'
}

function fileOwners(file: GeneratedFile): AutoImportCapability[] {
  if (file.kind === 'components-dts') return ['template-components', 'template-directives']
  return ['script-imports']
}

function preview(path: string, before: string, after: string): string {
  const oldLines = before.split('\n')
  const newLines = after.split('\n')
  let start = 0
  while (oldLines[start] === newLines[start] && start < oldLines.length) start++
  let last = 0
  while (last < Math.min(oldLines.length, newLines.length) - start && oldLines.at(-1 - last) === newLines.at(-1 - last)) last++
  const oldPart = oldLines.slice(start, oldLines.length - last)
  const newPart = newLines.slice(start, newLines.length - last)
  return [`--- a/${path}`, `+++ b/${path}`, `@@ -${start + 1},${oldPart.length} +${start + 1},${newPart.length} @@`,
    ...oldPart.map(line => '-' + line), ...newPart.map(line => '+' + line)].join('\n')
}

function sourceReferencesPlugin(root: string, file: string, source: string, plugin: string): boolean {
  if (!source.includes(plugin)) return false
  if (file.endsWith('.vue')) {
    const parsed = parse(source, { filename: file })
    if (parsed.errors.length) return true
    for (const block of [parsed.descriptor.script, parsed.descriptor.scriptSetup]) {
      if (!block) continue
      if (block.src) {
        if (block.src === plugin || block.src.startsWith(plugin + '/')
          || !insidePath(root, resolve(dirname(file), block.src))) return true
        continue
      }
      if (block.lang && !/^[jt]sx?$/i.test(block.lang)) {
        if (block.content.includes(plugin)) return true
        continue
      }
      if (!block.content.includes(plugin)) continue
      if (referencesPlugin(`${file}.${(block.lang ?? 'js').toLowerCase()}`, block.content, plugin)) return true
    }
    return false
  }
  return referencesPlugin(file, source, plugin)
}

function scriptsReferencePlugin(manifestFile: string, root: string, checkedFiles: Set<string>, plugin: string): boolean {
  if (!isFile(manifestFile)) return false
  try {
    const manifest = readJsonc<{ scripts?: Record<string, unknown> }>(manifestFile)
    if (!manifest.scripts || typeof manifest.scripts !== 'object') return false
    for (const value of Object.values(manifest.scripts)) {
      if (typeof value !== 'string') continue
      if (value.includes(plugin)) return true
      for (const rawToken of value.split(/[\s;&|()]+/)) {
        const token = rawToken.replace(/^['"]|['"]$/g, '')
        if (!token || token.startsWith('-') || token.includes('://')) continue
        const candidate = resolve(root, token)
        if (!insidePath(root, candidate) || checkedFiles.has(candidate) || !isFile(candidate)) continue
        try {
          if (readFileSync(candidate, 'utf8').includes(plugin)) return true
        } catch { return true }
      }
    }
    return false
  } catch { return true }
}

function resolveCustomElements(options: MigrationOptions, graph: ConfigDependencyGraph, diagnostics: ScanDiagnostic[]) {
  if (options.isCustomElement) return options.isCustomElement
  const config = options.config === undefined ? findViteConfig(graph.root) : resolve(graph.root, options.config)
  if (!config) return
  const reachable = new Set([config])
  for (const file of reachable) graph.configs.find(item => item.file === file)?.imports.forEach(imported => reachable.add(imported))
  const vue = graph.vueCompilerOptions.filter(item => reachable.has(item.file))
  if (!vue.some(item => item.resolution !== 'default')) return
  const runtime = vue.some(item => item.resolution === 'runtime')
  if (!runtime) return vue.find(item => item.predicate)?.predicate
  diagnostics.push({ code: 'unresolved-vue-compiler-options', severity: 'warning', file: config,
    message: 'Vue isCustomElement could not be statically resolved from the Vite configuration. Provide an explicit predicate or make the configuration statically resolvable.' })
}

function buildPlan(options: MigrationOptions) {
  const root = resolve(options.root ?? process.cwd())
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Project root is not a directory: ${root}`)
  if (options.categories !== undefined && options.capabilities !== undefined) throw new Error('Choose categories or capabilities.')
  if (options.categories?.some(category => !categories.includes(category)) || options.capabilities?.some(capability => !CAPABILITIES.includes(capability))) {
    throw new Error('Unknown migration category or capability.')
  }
  const configGraph = discoverConfigDependencies({ root, config: options.config })
  const detected = new Set(configGraph.plugins.flatMap(usage => usage.capabilities))
  for (const file of configGraph.generatedFiles.filter(file => file.exists)) {
    if (!file.generators.length) fileOwners(file).forEach(capability => detected.add(capability))
    file.capabilities.forEach(capability => detected.add(capability))
  }
  for (const { plugin } of configGraph.dependencies) {
    if (!configGraph.plugins.some(usage => usage.plugin === plugin)) pluginSources[plugin].forEach(capability => detected.add(capability))
  }

  const all = options.capabilities === undefined && options.categories === undefined
  const requested = new Set(options.capabilities ?? options.categories?.map(category => sourceCapabilities[category]) ?? detected)
  const target = new Set(requested)
  for (const usage of configGraph.plugins.filter(legacy)) {
    if (usage.capabilities.some(capability => requested.has(capability) && !generatedCapabilities.includes(capability))) {
      usage.capabilities.filter(capability => generatedCapabilities.includes(capability)).forEach(capability => target.add(capability))
    }
  }
  for (const file of configGraph.generatedFiles.filter(file => file.exists)) {
    if (fileOwners(file).some(capability => requested.has(capability))) file.capabilities.forEach(capability => {
      if (generatedCapabilities.includes(capability)) target.add(capability)
    })
  }

  const manualReview: MigrationIssue[] = []
  const blockers: MigrationIssue[] = []
  const reportManual = (code: string, message: string, file?: string,
    options: Omit<Parameters<typeof migrationIssue>[3], 'file'> = {}) => {
    if (!manualReview.some(item => item.code === code && item.file === file && item.message === message)) {
      manualReview.push(migrationIssue('manual', code, message, { ...options, file }))
    }
  }
  const pushBlocker = (code: string, message: string, options: Parameters<typeof migrationIssue>[3] = {}) => {
    blockers.push(migrationIssue('blocker', code, message, options))
  }
  const selectedSources = (usage: PluginUsage) => usage.capabilities.filter(capability =>
    Object.values<AutoImportCapability>(sourceCapabilities).includes(capability))
  const selectedUsage = (usage: PluginUsage) => all || (selectedSources(usage).length
    ? usage.capabilities.some(capability => requested.has(capability))
    : [...usage.capabilities, ...pluginSources[usage.plugin]].some(capability => requested.has(capability)))
  const selectedOutput = (file: GeneratedFile) => {
    if (!file.capabilities.some(capability => target.has(capability))) return false
    if (all || file.capabilities.some(capability => requested.has(capability))) return true
    if (file.generators.length) return file.generators.some(selectedUsage)
    return fileOwners(file).every(capability => requested.has(capability) || !detected.has(capability))
  }

  const mode = Object.fromEntries(categories.map(category => [category, target.has(sourceCapabilities[category]) || (!detected.size && category !== 'imports') ? 'warn' : 'off'])) as Project['modes']
  const diagnostics: ScanDiagnostic[] = []
  const projectOptions = { ...options, root, mode, includeTests: true, reportUnknownComponents: true }
  const project = new Project(projectOptions)
  const files = project.sourceFiles()
  const templateScan = mode.components !== 'off' || mode.directives !== 'off'
  const isCustomElement = templateScan ? resolveCustomElements(options, configGraph, diagnostics) : options.isCustomElement
  projectOptions.isCustomElement = isCustomElement
  projectOptions.reportUnknownComponents = !diagnostics.some(item => item.code === 'unresolved-vue-compiler-options')
  const { registry, testRegistry, testRegistrySource } = resolveProjectRegistries(project, {
    testRegistry: options.testRegistry,
    configGraph,
    includesTests: files.some(file => project.isTestFile(file)),
  })
  const ownership = classifyConfigGraph(configGraph)
  const hasVitestOnlyOutput = (category: Category) => configGraph.generatedFiles.some(file =>
    (category === 'imports' ? file.kind === 'imports-dts' || file.kind === 'unimport-items' : file.kind === 'components-dts')
    && ownership.isVitestOnlyFile(file))
  for (const [category, capability] of Object.entries(sourceCapabilities) as [Category, AutoImportCapability][]) {
    if (!target.has(capability)) continue
    // For script-imports, even a dynamic AutoImport plugin requires a registry to avoid false 0-finding scans.
    const usages = configGraph.plugins.filter(usage =>
      usage.capabilities.includes(capability) && (!usage.dynamic || capability === 'script-imports'))
    if (!usages.length) continue
    const needsApp = usages.some(ownership.isAppUsage)
    const needsTest = usages.some(ownership.isVitestUsage)
    const sourceKey = category === 'imports' ? 'imports' : 'components'
    const hasApp = !!registry.sources[sourceKey]
    const isolatedTest = (options.testRegistry !== undefined && options.testRegistry !== true)
      || (options.testRegistry === undefined && (!!testRegistry || hasVitestOnlyOutput(category)))
    const hasTest = !!(isolatedTest ? testRegistry?.sources[sourceKey] : registry.sources[sourceKey])
    if ((needsApp && !hasApp) || (needsTest && !hasTest)) {
      const usageFiles = [...new Set(usages.map(usage => usage.configFile))].sort()
      pushBlocker('missing-registry', `Generate or configure the registry for ${capability} before removing its plugin.`, {
        capability, files: usageFiles,
      })
    }
  }
  const explicitConfig = options.config === undefined ? undefined : resolve(root, options.config)
  const invalidConfig = !!explicitConfig && configGraph.manualReview.some(item => item.file === explicitConfig && item.code === 'unparsed-config')
  if (invalidConfig) {
    diagnostics.push({ code: 'vite-config-load-failed', severity: 'error', file: explicitConfig,
      message: 'The explicitly selected configuration could not be read or parsed.' })
  }
  const session: Session = { project, registry, testRegistry, testRegistrySource, files, diagnostics }
  const testScope = sessionTestScope(session)
  const sourceScope = sessionSourceScope(session)
  session.testScope = testScope
  session.sourceScope = sourceScope
  const { report, summary: findingsSummary } = check(session, { report: false })
  if (report.status !== 'complete') {
    const diagnosticFiles = [...new Set(report.diagnostics.map(item => item.file).filter((file): file is string => !!file))].sort()
    pushBlocker('incomplete-scan', `Source scan is ${report.status}.`, { files: diagnosticFiles })
  }
  if (findingsSummary.total) {
    const findingFiles = [...new Set(report.findings.map(item => item.file))].sort()
    pushBlocker('remaining-findings', `${findingsSummary.total} implicit usage(s) remain in targeted capabilities.`, { files: findingFiles })
  }
  const includedFiles = new Set(files)
  const excludedFiles = [...new Set([
    ...project.discoveredSourceFiles(),
    ...project.discoveredTestFiles(),
  ])].filter(file => !includedFiles.has(file)).sort()
  if (excludedFiles.length && (Object.values(mode).some(value => value !== 'off') || target.size > 0)) {
    pushBlocker('excluded-scope', `${excludedFiles.length} discovered project file(s) are excluded from the scan scope.`, {
      files: excludedFiles,
    })
  }
  const outOfScopeEntryFiles = (sourceScope.outOfScopeEntries ?? []).map(file => resolve(root, file))
  if (outOfScopeEntryFiles.length && (Object.values(mode).some(value => value !== 'off') || target.size > 0)) {
    pushBlocker('out-of-scope-entries', `${outOfScopeEntryFiles.length} discovered application entry file(s) are outside srcDirs (${project.srcDirs.join(', ')}).`, {
      files: outOfScopeEntryFiles,
    })
  }

  const boundaryCandidates = [...new Set([
    ...configGraph.configs.map(config => config.file),
    ...configGraph.plugins.map(usage => usage.configFile),
    ...configGraph.generatedFiles.filter(file => file.exists).map(file => file.path),
    ...configGraph.generatedFiles.flatMap(file => file.consumers.map(consumer => consumer.file)),
    ...configGraph.dependencies.map(dependency => dependency.file),
  ])]
  const boundary = createWriteBoundary(
    root,
    findNestedGitRepos(project, boundaryCandidates, { allRoot: true }),
    options.allowNestedRepos,
    { allowExternalNestedRepo: false },
  )
  const writableFile = (file: string) => {
    if (!insidePath(root, file)) return false
    try { return lstatSync(file).isFile() && boundary.check(file).allowed } catch { return false }
  }

  const legacyUsages = (file: string) => configGraph.plugins.filter(usage => usage.configFile === file && legacy(usage))
  const spansUsage = (item: ManualReviewItem, usage: PluginUsage) => item.span?.start === usage.callSpan.start
    && item.span.end === usage.callSpan.end
  const unknownConfig = (file: string) => configGraph.manualReview.some(item => item.file === file
    && (item.code === 'unparsed-config' || (item.code === 'dynamic-config'
      && !configGraph.plugins.some(usage => usage.configFile === file && spansUsage(item, usage)))))
  const relevantUnknownConfig = (file: string) => {
    const usages = legacyUsages(file)
    return usages.length && !unknownConfig(file) ? usages.some(selectedUsage) : all || target.size > 0
  }
  const configRisk = (item: ManualReviewItem) => {
    if (item.code === 'complex-eslint' || item.code === 'unreadable-generated-file' || item.code === 'resolver-side-effects') return false
    if (configGraph.generatedFiles.some(file => file.path === item.file && selectedOutput(file))) return true
    if (!configGraph.configs.some(config => config.file === item.file)) {
      if (item.code === 'oxlint-consumer' || item.code === 'script-consumer') {
        if (!item.targetFile) return target.size > 0
        return configGraph.generatedFiles.some(file => file.path === item.targetFile && selectedOutput(file))
      }
      if (/^(?:eslint\.config|\.eslintrc)/.test(basename(item.file))) return target.has('generated-eslint-globals')
      if (/^tsconfig/.test(basename(item.file))) return target.has('generated-type-declarations')
      return item.code === 'unparsed-config' ? target.size > 0 : all
    }
    return relevantUnknownConfig(item.file)
  }
  for (const item of configGraph.manualReview.filter(configRisk)) reportManual(item.code, item.reason, item.file)

  const audit = auditProject({ ...options, root, mode, includeTests: true, config: invalidConfig ? undefined : options.config,
    importsDts: undefined, componentsDts: undefined, unimportItems: undefined }, {
    registry, testRegistry, testRegistrySource, configGraph,
    onConfigError(file, error) {
      if (relevantUnknownConfig(file)) reportManual('unparsed-config', String(error), file)
    },
  })
  for (const finding of audit.findings) {
    if (finding.kind === 'global-mock' && target.has('script-imports')) {
      if (finding.evidenceSource === 'app-registry-candidate') {
        reportManual('global-mock-candidate', finding.message, finding.file)
      } else {
        pushBlocker(finding.kind, finding.message, { file: finding.file, files: [finding.file], reason: finding.message })
      }
    } else if (finding.kind === 'global-component' && target.has('template-components')) {
      pushBlocker(finding.kind, finding.message, { file: finding.file, files: [finding.file], reason: finding.message })
    } else if (finding.kind === 'global-directive' && target.has('template-directives')) {
      reportManual('global-directive', finding.message, finding.file)
    }
  }

  const plannedEdits: PlannedEdit[] = []
  const plannedDeletions: PlannedDeletion[] = []
  const dependencyRemovals: PlannedDependencyRemoval[] = []
  const retainedPlugins: RetainedPlugin[] = []
  const unresolvedPlugins: UnresolvedPlugin[] = []
  const removed = new Set<PluginUsage>()
  const pluginEdits = new Map<string, PluginUsage[]>()
  const staged = new Map<string, { before: string; after: string; capability: AutoImportCapability; reasons: Set<string> }>()
  const snapshots = new Map<string, CleanupSnapshot>()
  const capabilityFor = (usage: PluginUsage) => usage.capabilities.find(capability => target.has(capability))
    ?? CAPABILITIES.find(capability => target.has(capability)) ?? 'script-imports'
  const stage = (file: string, capability: AutoImportCapability, reason: string, edit: (source: string) => string) => {
    if (!writableFile(file)) throw new Error('File is outside the project, inside an unallowed nested Git repository, or not a regular file.')
    const previous = staged.get(file)
    const before = previous?.before ?? readFileSync(file, 'utf8')
    const after = edit(previous?.after ?? before)
    staged.set(file, { before, after, capability: previous?.capability ?? capability,
      reasons: new Set([...previous?.reasons ?? [], reason]) })
  }

  for (const usage of configGraph.plugins.filter(legacy)) {
    const missingTargets = selectedSources(usage).filter(capability => !target.has(capability))
    const retainedReasons: string[] = []
    const unresolvedReasons: string[] = []
    if (!selectedUsage(usage)) retainedReasons.push('The plugin serves capabilities outside the target.')
    else {
      if (missingTargets.length) retainedReasons.push(`Still serves unselected capabilities: ${missingTargets.join(', ')}.`)
      if (usage.dynamic || configGraph.configs.some(config => config.file === usage.configFile && config.dynamic)) {
        unresolvedReasons.push('The configuration is dynamic.')
        reportManual('dynamic-config', 'Review the dynamic plugin configuration before removal.', usage.configFile)
      }
      if (usage.dynamicRisks.includes('unknown-directives')
        && (!target.has('template-components') || !target.has('template-directives'))) {
        unresolvedReasons.push('Directive registration is dynamic for this partial migration.')
        reportManual('dynamic-directives', 'Target both template capabilities or confirm the directive configuration manually.', usage.configFile)
      }
      if (usage.capabilities.includes('resolver-side-effects')) {
        const coveredStyles = project.detectedStylePackages()
        const unconfirmed = usage.options.resolvers?.filter(resolver => resolver.mayHaveSideEffects
          && (!resolver.package || (!options.externalStyles?.includes(resolver.package) && !coveredStyles.has(resolver.package)))) ?? []
        if (unconfirmed.length || !usage.options.resolvers?.length) {
          unresolvedReasons.push('Resolver side effects still require confirmation.')
          for (const resolver of unconfirmed) reportManual('resolver-side-effects',
            `Confirm side effects for ${resolver.package ?? resolver.expression} before removing ${usage.plugin}.`, usage.configFile)
        }
      }
      const configBoundary = insidePath(root, usage.configFile) ? boundary.check(usage.configFile) : undefined
      if (!insidePath(root, usage.configFile) || (configBoundary && !configBoundary.allowed && configBoundary.code === 'external-path')) {
        retainedReasons.push('The configuration is shared outside the project root.')
        reportManual('external-config', 'Review the shared plugin configuration in its owning project.', usage.configFile)
      } else if (configBoundary && !configBoundary.allowed) {
        if (configBoundary.code === 'git-boundary') retainedReasons.push(configBoundary.reason)
        else unresolvedReasons.push(configBoundary.reason)
        reportManual(configBoundary.code === 'git-boundary' ? 'git-boundary' : 'unsafe-config-edit', configBoundary.reason, usage.configFile)
      }
      if (!usage.arrayElementSpan) {
        unresolvedReasons.push('There is no directly editable plugins array element.')
        reportManual('non-editable-plugin', 'There is no directly editable plugins array element.', usage.configFile)
      }
      if (blockers.length) unresolvedReasons.push('The targeted source scan has blockers.')
    }
    if (retainedReasons.length) retainedPlugins.push({ usage, reasons: [...retainedReasons, ...unresolvedReasons] })
    else if (unresolvedReasons.length) unresolvedPlugins.push({ usage, reasons: unresolvedReasons })
    else pluginEdits.set(usage.configFile, [...pluginEdits.get(usage.configFile) ?? [], usage])
  }

  // A guard configured by the user can still enforce out-of-scope categories.
  for (const guard of configGraph.plugins.filter(usage => !legacy(usage))) {
    const guardBoundary = insidePath(root, guard.configFile) ? boundary.check(guard.configFile) : undefined
    const eligible = (all || categories.every(category => target.has(sourceCapabilities[category])))
      && !blockers.length && !retainedPlugins.length && !unresolvedPlugins.length && !!guard.arrayElementSpan && !guard.dynamic
      && !configGraph.configs.some(config => config.file === guard.configFile && config.dynamic) && writableFile(guard.configFile)
    if (eligible) pluginEdits.set(guard.configFile, [...pluginEdits.get(guard.configFile) ?? [], guard])
    else {
      const reason = guardBoundary && !guardBoundary.allowed && guardBoundary.code === 'git-boundary'
        ? guardBoundary.reason
        : 'The guard may still enforce categories or depend on retained registries.'
      retainedPlugins.push({ usage: guard, reasons: [reason] })
      if (guardBoundary && !guardBoundary.allowed && guardBoundary.code === 'git-boundary') {
        reportManual('git-boundary', guardBoundary.reason, guard.configFile)
      } else if (all) {
        reportManual('retained-guard', 'Review guard modes and registry paths before removing its registries.', guard.configFile)
      }
    }
  }

  for (const [file, usages] of pluginEdits) {
    try {
      stage(file, capabilityFor(usages[0]), `Remove plugin calls for ${[...new Set(usages.map(usage => usage.plugin))].join(', ')}.`, before => {
        const withoutCalls = removeConfigNodes(file, before, usages.map(usage => usage.arrayElementSpan!))
        return removeUnusedBindings(file, before, withoutCalls, new Set(usages.map(usage => usage.localName)))
      })
      usages.forEach(usage => removed.add(usage))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      reportManual('unsafe-config-edit', reason, file)
      usages.forEach(usage => unresolvedPlugins.push({ usage, reasons: [reason] }))
    }
  }

  for (const finding of audit.findings) {
    if (finding.kind === 'vitest-auto-import' && target.has('script-imports')) {
      const usages = legacyUsages(finding.file).filter(usage => usage.plugin === 'unplugin-auto-import')
      if (!usages.length || usages.some(usage => !removed.has(usage))) reportManual(finding.kind, finding.message, finding.file)
    }
  }

  const uncertainConfig = configGraph.configs.filter(config => config.dynamic || !insidePath(root, config.file))
  const mightGenerate = (file: GeneratedFile) => uncertainConfig.some(config => {
    const usages = legacyUsages(config.file)
    return unknownConfig(config.file) || !usages.length || usages.some(usage => pluginSources[usage.plugin].some(capability => fileOwners(file).includes(capability)))
  })
  const jsonEdits = new Map<string, (string | number)[][]>()
  const jsEdits = new Map<string, SourceSpan[]>()
  const dependencySelection = (plugin: AutoImportPlugin) => all || pluginSources[plugin].some(capability => requested.has(capability))
    || configGraph.plugins.some(usage => usage.plugin === plugin && selectedUsage(usage))
  if (!blockers.length) {
    const eslintConfig = (file: string) => /^(?:eslint\.config|\.eslintrc(?:$|\.(?:js|cjs|json|yml|yaml)$))/.test(basename(file))
    const unresolvedConsumers = configGraph.manualReview.filter(item => item.code === 'unparsed-config'
      || (item.code === 'external-config' && item.reason.startsWith('TypeScript config dependency')))
    for (const file of configGraph.generatedFiles.filter(file => file.exists && selectedOutput(file))) {
      const stillActiveForOwner = [...retainedPlugins, ...unresolvedPlugins].some(({ usage }) =>
        legacy(usage) && usage.capabilities.some(cap => fileOwners(file).includes(cap)))
      if (file.generators.some(usage => !removed.has(usage)) || stillActiveForOwner) continue
      if (mightGenerate(file)) {
        reportManual('possible-generator', 'A dynamic or shared configuration could still generate this file.', file.path)
        continue
      }
      if (retainedPlugins.some(({ usage }) => !legacy(usage))) {
        reportManual('retained-guard-registry', 'The retained guard may still read this registry.', file.path)
        continue
      }
      const fileBoundary = insidePath(root, file.path) ? boundary.check(file.path) : undefined
      if (fileBoundary && !fileBoundary.allowed && fileBoundary.code === 'git-boundary') {
        reportManual('git-boundary', fileBoundary.reason, file.path)
        continue
      }
      if (file.empty === undefined || !writableFile(file.path)) {
        reportManual('unsafe-generated-file', 'The generated file is unreadable or outside the project.', file.path)
        continue
      }
      if (unresolvedConsumers.some(item => file.kind === 'eslint-globals'
        ? eslintConfig(item.file) || basename(item.file) === 'package.json'
        : file.kind.endsWith('-dts') && !eslintConfig(item.file) && basename(item.file) !== 'package.json'
          && item.file.endsWith('.json'))) {
        reportManual('unhandled-consumer', 'A configuration could not be inspected for generated-file references.', file.path)
        continue
      }
      const consumers = file.consumers.filter(consumer => consumer.coverage !== 'glob'
        && ![...removed].some(usage => usage.configFile === consumer.file && consumer.span
          && consumer.span.start >= usage.callSpan.start && consumer.span.end <= usage.callSpan.end))
      const blockedConsumer = consumers.find(consumer => {
        if (!insidePath(root, consumer.file)) return false
        const checked = boundary.check(consumer.file)
        return !checked.allowed && checked.code === 'git-boundary'
      })
      if (blockedConsumer) {
        reportManual('git-boundary', 'Keep the generated file while a consumer configuration belongs to a nested Git repository. Opt in with --allow-nested-repos.', blockedConsumer.file)
        continue
      }
      if (consumers.some(consumer => !consumer.removableSafely || !(consumer.jsonPath || consumer.span)
        || !writableFile(consumer.file) || configGraph.configs.some(config => config.file === consumer.file && config.dynamic))) {
        reportManual('unhandled-consumer', 'Keep the generated file until its remaining configuration consumers can be updated.', file.path)
        continue
      }
      if (file.kind === 'eslint-globals' && configGraph.manualReview.some(item => item.code === 'complex-eslint' && item.reason.includes('computed path'))) {
        reportManual('unhandled-consumer', 'Review ESLint before deleting the generated globals.', file.path)
        continue
      }
      if (project.isTypeScript && file.kind === 'components-dts'
        && registry.sources.components && resolve(root, registry.sources.components) === file.path
        && registry.directives.size > 0) {
        const runtimeDirectives = project.globalRegistrations().directives
        if (runtimeDirectives.size > 0) {
          const generatedComponentSet = new Set(
            configGraph.generatedFiles.filter(item => item.kind === 'components-dts').map(item => item.path),
          )
          const standalone = existingDeclaredGlobalDirectives(project, generatedComponentSet)
          const uncovered = [...registry.directives.keys()]
            .filter(name => runtimeDirectives.has(name) && !standalone.has(name))
            .sort()
          if (uncovered.length) {
            reportManual(
              'missing-directive-declaration',
              `Globally registered directive(s) ${uncovered.map(name => `v-${name}`).join(', ')} rely on GlobalDirectives in ${relative(root, file.path)} without a standalone .d.ts declaration.`,
              file.path,
            )
            continue
          }
        }
      }
      const capability = file.capabilities[0]
      const nextJson = new Map<string, (string | number)[][]>()
      const nextJs = new Map<string, SourceSpan[]>()
      try {
        for (const consumer of consumers) {
          const original = staged.get(consumer.file)?.before ?? readFileSync(consumer.file, 'utf8')
          if (consumer.jsonPath) {
            const paths = [...(nextJson.get(consumer.file) ?? jsonEdits.get(consumer.file) ?? []), consumer.jsonPath]
            removeJsonPaths(original, paths)
            nextJson.set(consumer.file, paths)
          } else {
            const spans = [...(nextJs.get(consumer.file) ?? jsEdits.get(consumer.file) ?? []), consumer.span!]
            removeConfigNodes(consumer.file, original, spans)
            nextJs.set(consumer.file, spans)
          }
        }
      } catch (error) {
        reportManual('unsafe-consumer-edit', String(error), file.path)
        continue
      }
      for (const [target, paths] of nextJson) jsonEdits.set(target, paths)
      for (const [target, spans] of nextJs) jsEdits.set(target, spans)
      plannedDeletions.push({ file: file.path, capability, reason: 'No remaining generator or unhandled configuration reference.' })
      snapshots.set(file.path, { before: readFileSync(file.path), mode: lstatSync(file.path).mode })
    }

    const removableDependencies = configGraph.dependencies.filter(dependency => dependency.plugin !== 'vite-vue-explicit-imports'
      && dependencySelection(dependency.plugin)
      && !configGraph.plugins.some(usage => usage.plugin === dependency.plugin && !removed.has(usage)))
    const projectFiles = removableDependencies.length
      ? globSync(['**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs,vue}'], {
        cwd: root, absolute: true, dot: true, followSymbolicLinks: false, ignore: GENERATED_EXCLUDE,
      }) : []
    const checkedProjectFiles = new Set(projectFiles)
    const configFileSet = new Set(configGraph.configs.map(config => config.file))
    const rootManifest = resolve(root, 'package.json')
    const packageManager = detectPackageManager(root, configGraph.workspaceRoot)
    const removableByManifest = new Map<string, { plugin: AutoImportPlugin; section: typeof removableDependencies[number]['section'] }[]>()
    for (const dependency of removableDependencies) {
      const { plugin, file, section } = dependency
      const stillReferenced = configGraph.configs.some(config => {
        if (unknownConfig(config.file)) return true
        if (config.dynamic && legacyUsages(config.file).some(usage => usage.plugin === plugin)) return true
        try { return referencesPlugin(config.file, staged.get(config.file)?.after ?? readFileSync(config.file, 'utf8'), plugin) } catch { return true }
      })
      const projectReference = projectFiles.some(candidate => {
        if (configFileSet.has(candidate)) return false
        try {
          const planned = staged.get(candidate)
          const source = planned ? planned.after : readFileSync(candidate, 'utf8')
          const spans = jsEdits.get(candidate)
          return sourceReferencesPlugin(root, candidate, spans ? removeConfigNodes(candidate, source, spans) : source, plugin)
        } catch { return true }
      })
      const scriptReference = scriptsReferencePlugin(rootManifest, root, checkedProjectFiles, plugin)
      if (stillReferenced || projectReference || scriptReference) {
        reportManual('retained-dependency', `A configuration, script, or project file may still reference ${plugin}.`, file)
        continue
      }
      if (file !== rootManifest || !writableFile(file)) {
        const wsPm = detectPackageManager(dirname(file), configGraph.workspaceRoot)
        const wsCmd = formatRemoveDependencyCommand(wsPm, [plugin])
        reportManual('workspace-dependency', `Review ${plugin} in the owning package manifest.`, file, {
          nextStep: `Run \`${wsCmd}\` in the owning workspace (${relative(root, dirname(file)) || '.'}), then re-run plan.`,
        })
        continue
      }
      const list = removableByManifest.get(file) ?? []
      list.push({ plugin, section })
      removableByManifest.set(file, list)
    }
    for (const [file, items] of removableByManifest) {
      const plugins = [...new Set(items.map(item => item.plugin))].sort()
      const command = formatRemoveDependencyCommand(packageManager, plugins)
      for (const item of items) {
        dependencyRemovals.push({
          plugin: item.plugin,
          file,
          section: item.section,
          packageManager,
          command,
        })
      }
    }

    const cleanupCapability = CAPABILITIES.find(capability => target.has(capability)) ?? 'script-imports'
    for (const [file, paths] of jsonEdits) stage(file, cleanupCapability,
      'Remove generated-file references.', before => removeJsonPaths(before, paths))
    for (const [file, spans] of jsEdits) stage(file, 'generated-eslint-globals',
      'Remove generated ESLint globals references.', before => removeConfigNodes(file, before, spans))
  }

  if (!blockers.length) {
    for (const [file, { before, after, capability, reasons }] of staged) {
      if (before === after) continue
      plannedEdits.push({ file, before, after, capability, reason: [...reasons].join(' '), diff: preview(relative(root, file), before, after) })
      snapshots.set(file, { before: Buffer.from(before), after, mode: lstatSync(file).mode })
    }
    if (!plannedEdits.length && !plannedDeletions.length && dependencyRemovals.length) {
      const byFile = new Map<string, PlannedDependencyRemoval[]>()
      for (const removal of dependencyRemovals) {
        byFile.set(removal.file, [...(byFile.get(removal.file) ?? []), removal])
      }
      for (const [file, items] of byFile) {
        const plugins = [...new Set(items.map(item => item.plugin))].sort()
        const { packageManager, command } = items[0]
        reportManual(
          'remove-dependencies',
          `Uninstall unused legacy auto-import dependencies with ${packageManager}: ${plugins.join(', ')}.`,
          file,
          {
            owner: 'agent',
            reason: 'Dependency uninstallation and lockfile updates are delegated to the project package manager.',
            nextStep: `Run \`${command}\`, then re-run plan and execute real project verification (typecheck, lint, test, build).`,
          },
        )
      }
    }
  }
  const detectedPlugins = [...configGraph.plugins]
  const plannedRemovals: PlannedPluginRemoval[] = [...removed].map(usage => ({ usage, file: usage.configFile, plugin: usage.plugin }))
  const accounted = new Set<PluginUsage>([
    ...plannedRemovals.map(item => item.usage),
    ...retainedPlugins.map(item => item.usage),
    ...unresolvedPlugins.map(item => item.usage),
  ])
  for (const usage of detectedPlugins) {
    if (!accounted.has(usage)) {
      const reason = 'Detected plugin usage was not accounted for in removal or retention.'
      unresolvedPlugins.push({ usage, reasons: [reason] })
      reportManual('unaccounted-plugin', reason, usage.configFile)
    }
  }
  if (unresolvedPlugins.length && !blockers.length && !manualReview.length) {
    for (const { usage, reasons } of unresolvedPlugins) {
      reportManual('unresolved-plugin', reasons.join(' '), usage.configFile)
    }
  }
  const targetedLegacy = detectedPlugins.filter(usage => legacy(usage) && selectedUsage(usage))
  if (targetedLegacy.length && !plannedRemovals.length && !plannedEdits.length && !plannedDeletions.length
    && !blockers.length && !manualReview.length
    && targetedLegacy.some(usage => !retainedPlugins.some(item => item.usage === usage))) {
    const unaccountedFiles = [...new Set(
      targetedLegacy.filter(usage => !retainedPlugins.some(item => item.usage === usage)).map(usage => usage.configFile),
    )].sort()
    pushBlocker('unaccounted-plugin', 'Detected legacy plugins were not planned for removal or explicitly retained.', {
      files: unaccountedFiles,
    })
  }
  const detectedCapabilities = CAPABILITIES.filter(capability => detected.has(capability))
  const targetCapabilities = CAPABILITIES.filter(capability => target.has(capability))
  const status = statusOf({ blockers, manualReview, plannedEdits, plannedDeletions, plannedRemovals, dependencyRemovals, detectedPlugins, detectedCapabilities })
  const completeness = planCompleteness({
    status, scanStatus: report.status, manualReview, plannedEdits, plannedDeletions, dependencyRemovals,
    testScope, sourceScope, detectedCapabilities, targetCapabilities,
  })
  const projectExit = projectExitFor({
    configGraph, detectedCapabilities, detectedPlugins, plannedRemovals, plannedDeletions, completeness,
  }, false)
  const staticDetection: StaticDetectionCapabilities = {
    imports: mode.imports === 'off'
      ? (detected.size === 0 ? 'unavailable-no-registry' : 'not-targeted')
      : registry.sources.imports ? 'registry-backed' : 'unavailable-no-registry',
    components: mode.components === 'off'
      ? 'not-targeted'
      : registry.sources.components ? 'registry-backed' : 'registry-free',
    directives: mode.directives === 'off'
      ? 'not-targeted'
      : registry.sources.components ? 'registry-backed' : 'registry-free',
  }
  const verification = verificationStateFor(project.isTypeScript)
  const stages = stagesFor({
    blockers, manualReview, scanStatus: report.status, findingsSummary, testScope, sourceScope, status, projectExit, staticDetection,
  }, false)
  const plan: MigrationPlan = {
    toolVersion: pkg.version,
    generatedAt: new Date().toISOString(),
    root,
    status,
    targetCapabilities,
    detectedCapabilities, scanStatus: report.status,
    diagnostics: report.diagnostics, findingsSummary, configGraph, auditSummary: audit.summary,
    detectedPlugins, plannedRemovals, plannedEdits, plannedDeletions, dependencyRemovals, retainedPlugins, unresolvedPlugins, blockers, manualReview,
    sourceScope, testScope, preflight: audit.preflight,
    completeness,
    projectExit,
    stages,
    staticDetection,
    verification,
  }
  return { plan, snapshots }
}

/** Completion state of a plan: blocked > manual review > pending changes > completed. */
function planCompleteness(plan: Pick<MigrationPlan, 'status' | 'scanStatus' | 'manualReview' | 'plannedEdits'
  | 'plannedDeletions' | 'dependencyRemovals' | 'testScope' | 'sourceScope' | 'detectedCapabilities'
  | 'targetCapabilities'>, applied = false): MigrationCompleteness {
  const targeted = new Set(plan.targetCapabilities)
  const untargetedCapabilities = plan.detectedCapabilities.filter(capability => !targeted.has(capability)).length
  return migrationCompleteness({
    scanStatus: plan.scanStatus,
    blocked: plan.status === 'blocked' ? 1 : 0,
    manual: plan.manualReview.length,
    pending: (applied ? 0 : plan.plannedEdits.length + plan.plannedDeletions.length) + plan.dependencyRemovals.length,
    testScope: plan.testScope,
    sourceScope: plan.sourceScope,
    untargetedCapabilities,
  })
}

/** Project-wide Target 2 exit status, distinct from capability-scoped completion. */
function projectExitFor(
  plan: Pick<MigrationPlan, 'configGraph' | 'detectedCapabilities' | 'detectedPlugins' | 'plannedRemovals'
    | 'plannedDeletions' | 'completeness'>,
  applied = false,
): ProjectExitStatus {
  const removedUsages = applied ? new Set(plan.plannedRemovals.map(item => item.usage)) : new Set<PluginUsage>()
  const deletedFiles = applied ? new Set(plan.plannedDeletions.map(item => item.file)) : new Set<string>()
  const remainingCapabilitiesSet = new Set<AutoImportCapability>()
  const remainingPluginsSet = new Set<AutoImportPlugin>()
  for (const usage of plan.detectedPlugins) {
    if (!legacy(usage) || removedUsages.has(usage)) continue
    remainingPluginsSet.add(usage.plugin)
    usage.capabilities.forEach(capability => remainingCapabilitiesSet.add(capability))
  }
  for (const file of plan.configGraph.generatedFiles) {
    if (!file.exists || deletedFiles.has(file.path)) continue
    if (!file.generators.length) fileOwners(file).forEach(capability => remainingCapabilitiesSet.add(capability))
    file.capabilities.forEach(capability => remainingCapabilitiesSet.add(capability))
  }
  for (const dep of plan.configGraph.dependencies) {
    if (dep.plugin === 'vite-vue-explicit-imports') continue
    remainingPluginsSet.add(dep.plugin)
    if (!plan.detectedPlugins.some(usage => usage.plugin === dep.plugin && !removedUsages.has(usage))) {
      pluginSources[dep.plugin].forEach(capability => remainingCapabilitiesSet.add(capability))
    }
  }
  const remainingCapabilities = CAPABILITIES.filter(capability => remainingCapabilitiesSet.has(capability))
  const remainingPlugins = [...remainingPluginsSet].sort()
  const status: CompletenessStatus = plan.completeness.status === 'blocked' ? 'blocked'
    : plan.completeness.status === 'completed' && !remainingCapabilities.length && !remainingPlugins.length
      ? 'completed' : 'incomplete'
  return { status, remainingCapabilities, remainingPlugins }
}

function stagesFor(
  plan: Pick<MigrationPlan, 'blockers' | 'manualReview' | 'scanStatus' | 'findingsSummary' | 'testScope' | 'sourceScope' | 'status' | 'projectExit' | 'staticDetection'>,
  applied = false,
): MigrationStages {
  const staticBlocked = plan.scanStatus === 'failed' || plan.blockers.some(item => STATIC_BLOCKER_CODES.has(item.code))
  const staticIncomplete = plan.findingsSummary.total > 0
    || plan.scanStatus !== 'complete'
    || plan.testScope.skipped > 0
    || plan.sourceScope.skipped > 0
    || (plan.sourceScope.outOfScopeEntries?.length ?? 0) > 0
    || (plan.sourceScope.outOfScopePaths?.length ?? 0) > 0
    || plan.sourceScope.empty
  const importsUnverifiable = !applied && plan.staticDetection.imports === 'unavailable-no-registry'
  const staticMigration: StaticMigrationStatus = staticBlocked
    ? 'blocked'
    : staticIncomplete
      ? 'incomplete'
      : importsUnverifiable
        ? 'unverified'
        : 'completed'

  const infrastructureCleanup: StageStatus = plan.blockers.length
    ? 'blocked'
    : (applied || plan.status === 'already-clean') && plan.projectExit.status === 'completed' && !plan.manualReview.length
      ? 'completed'
      : 'incomplete'

  return {
    staticMigration,
    infrastructureCleanup,
    projectVerification: 'not-run',
  }
}

function verificationStateFor(isTypeScript: boolean): MigrationVerificationState {
  const requiredChecks: RequiredVerificationCheck[] = isTypeScript
    ? ['typecheck', 'lint', 'test', 'build']
    : ['lint', 'test', 'build']
  return {
    status: 'not-run',
    requiredChecks,
    message: 'Static checks and infrastructure cleanup do not run real project verification. Execute typecheck, lint, test, and build in the workspace or a Git worktree.',
  }
}

export function planMigration(options: MigrationOptions = {}): MigrationPlan {
  return buildPlan(options).plan
}

export function finalizeMigration(options: FinalizeOptions = {}): MigrationFinalization {
  if (options.apply && options.dryRun) throw new Error('Choose either --apply or --dry-run.')
  const { plan, snapshots } = buildPlan(options)
  const result: MigrationFinalization = { ...plan, dryRun: !options.apply, applied: false, applyState: 'none', appliedEdits: [], appliedDeletions: [] }
  if (!options.apply || plan.blockers.length || !snapshots.size) return result
  try {
    for (const path of applyCleanup(plan.root, snapshots)) {
      result.manualReview.push(migrationIssue('manual', 'transaction-backup-retained', 'Cleanup succeeded. Remove this backup directory manually.', { file: path, files: [path] }))
    }
  } catch (error) {
    result.blockers.push(migrationIssue('blocker', 'apply-failed', String(error), { reason: String(error), files: [...snapshots.keys()].sort() }))
    result.status = 'blocked'
    result.completeness = planCompleteness(result)
    result.projectExit = projectExitFor(result, false)
    result.stages = stagesFor(result, false)
    return result
  }
  result.applied = true
  result.appliedEdits = plan.plannedEdits.filter(item => item.before !== item.after).map(item => item.file)
  result.appliedDeletions = plan.plannedDeletions.map(item => item.file)
  result.status = statusOf(result, true)
  result.applyState = result.status === 'completed' || result.status === 'already-clean' ? 'complete' : 'partial'
  result.completeness = planCompleteness(result, true)
  result.projectExit = projectExitFor(result, true)
  result.stages = stagesFor(result, true)
  return result
}
