import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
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
import { findViteConfig, GENERATED_EXCLUDE, isFile, Project, readJsonc } from './project'
import { classifyConfigGraph, resolveProjectRegistries } from './registries'
import type { Registry } from './registry'
import { migrationCompleteness } from './report'
import { check, sessionSourceScope, sessionTestScope } from './run'
import type { Session, SessionOptions } from './run'
import { applyCleanup, discoverVerificationPlan, governingLockfiles, inspectVerificationCoverage, probeVueCustomElements, verifyInCopy } from './lifecycle-files'
import type { CleanupSnapshot, IsolatedVerification, VerificationCommand, VerificationGate } from './lifecycle-files'
import type {
  ApplyState, Category, CompletenessStatus, IssueOwner, MigrationCompleteness, ScanDiagnostic, ScanStatus, SourceScope, TestScope,
} from './types'
import type { CustomElementPredicate } from './vue-compiler-options'

export type MigrationStatus = 'ready' | 'blocked' | 'manual-review' | 'already-clean' | 'completed'
export interface MigrationOptions extends Omit<SessionOptions, 'mode' | 'paths' | 'report'> {
  categories?: Category[]
  capabilities?: AutoImportCapability[]
  allowNestedRepos?: boolean | string[]
}
export interface VerificationOptions extends MigrationOptions {
  verifyCommands?: VerificationCommand[]
  allowIncompleteVerification?: boolean
}
export interface FinalizeOptions extends VerificationOptions { apply?: boolean; dryRun?: boolean }

type EditTarget = {
  file: string
  reason: string
  capability: AutoImportCapability
}
export type PlannedEdit = EditTarget & (
  | { pending: true; before?: never; after?: never; diff?: never }
  | { pending?: false; before: string; after: string; diff: string }
)
export interface PlannedDeletion {
  file: string
  reason: string
  capability: AutoImportCapability
  requiresVerification: boolean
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
  /** Structured pre-migration risks: test scope, nested repositories, manual decisions. */
  preflight: PreflightReport
}
export interface MigrationVerification extends MigrationPlan { isolatedVerification: IsolatedVerification }
export interface MigrationFinalization extends MigrationPlan {
  dryRun: boolean
  applied: boolean
  /** `none` when nothing was applied, `partial` when safe cleanup ran but work remains, `complete` when selected capabilities completed. */
  applyState: ApplyState
  appliedEdits: string[]
  appliedDeletions: string[]
  isolatedVerification?: IsolatedVerification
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
  'workspace-dependency': { owner: 'developer', nextStep: 'Update the dependency in its owning workspace manifest, then re-run plan.' },
  'unsafe-manifest-edit': { owner: 'developer', nextStep: 'Edit the manifest manually, then re-run plan.' },
  'lockfile-update-required': { owner: 'developer', nextStep: 'Update the lockfile with the workspace package manager, then re-run plan.' },
  'unparsed-config': { owner: 'agent', nextStep: 'Inspect the configuration manually; fix parse errors or remove the plugin by hand.' },
  'oxlint-consumer': { owner: 'agent', nextStep: 'Update or remove the .oxlintrc.json reference before deleting the generated file.' },
  'script-consumer': { owner: 'developer', nextStep: 'Update the package script (or confirm it only asserts absence) before deleting the generated file.' },
  'complex-eslint': { owner: 'agent', nextStep: 'Update the computed ESLint globals reference manually.' },
  'unreadable-generated-file': { owner: 'developer', nextStep: 'Inspect the generated file manually before deleting it.' },
  'vitest-auto-import': { owner: 'agent', nextStep: 'Compare this Vitest config with Vite; remove the AutoImport plugin or keep the matching globals.' },
  'vitest-virtual-module': { owner: 'agent', nextStep: 'Add a Vitest alias or stub so the virtual module resolves, then re-run plan.' },
  'verification-incomplete': { owner: 'developer', nextStep: 'Add verification commands covering the missing gates: typecheck and build.' },
  'verification-skipped': { owner: 'agent', nextStep: 'Provide working --verify-cmd commands or fix the isolated copy.' },
  'isolation-unverified': { owner: 'agent', nextStep: 'Fix the isolated verification setup and re-run verify.' },
  'transaction-backup-retained': { owner: 'developer', nextStep: 'Remove the backup directory after confirming the applied changes.' },
  'global-mock': { owner: 'agent', nextStep: 'Replace the global mock with vi.mock for the source module; see audit tasks.' },
  'global-component': { owner: 'agent', nextStep: 'Move global.components overrides to global.stubs.' },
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
  'verification-failed': { owner: 'agent', nextStep: 'Fix the failing verification command output, then re-run verify.' },
  'verification-incomplete': { owner: 'developer', nextStep: 'Add verification commands covering the missing gates: typecheck and build.' },
  'verification-required': { owner: 'agent', nextStep: 'Provide --verify-cmd commands covering the required gates, then re-run finalize --apply.' },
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
  plan: Pick<MigrationPlan, 'blockers' | 'manualReview' | 'plannedEdits' | 'plannedDeletions' | 'plannedRemovals' | 'detectedPlugins' | 'detectedCapabilities'>,
  applied = false,
): MigrationStatus {
  if (plan.blockers.length) return 'blocked'
  if (plan.manualReview.length) return 'manual-review'
  if (applied) return 'completed'
  if (!plan.plannedEdits.length && !plan.plannedDeletions.length && !plan.plannedRemovals.length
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

function resolveCustomElements(options: MigrationOptions, graph: ConfigDependencyGraph, files: string[], diagnostics: ScanDiagnostic[]) {
  if (options.isCustomElement) return options.isCustomElement
  const config = options.config === undefined ? findViteConfig(graph.root) : resolve(graph.root, options.config)
  if (!config) return
  const reachable = new Set([config])
  for (const file of reachable) graph.configs.find(item => item.file === file)?.imports.forEach(imported => reachable.add(imported))
  const vue = graph.vueCompilerOptions.filter(item => reachable.has(item.file))
  if (!vue.some(item => item.resolution !== 'default')) return
  const runtime = vue.some(item => item.resolution === 'runtime')
  if (!runtime) return vue.find(item => item.predicate)?.predicate
  const tags = new Set<string>()
  function collect(node: { tag?: unknown; children?: unknown[] }) {
    if (typeof node.tag === 'string') tags.add(node.tag)
    for (const child of node.children ?? []) if (child && typeof child === 'object') collect(child)
  }
  for (const file of files.filter(file => file.endsWith('.vue'))) {
    let source: string
    try { source = readFileSync(file, 'utf8') } catch { continue }
    const { descriptor } = parse(source, { filename: file })
    if (descriptor.template?.ast) collect(descriptor.template.ast)
  }
  const matches = probeVueCustomElements(graph, [config], [...tags]).get(config)
  if (matches) return (tag: string) => matches.has(tag)
  diagnostics.push({ code: 'unresolved-vue-compiler-options', severity: 'warning', file: config,
    message: 'Vue isCustomElement could not be confirmed from the isolated Vite configuration. Provide an explicit predicate or make the configuration resolvable.' })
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
  const isCustomElement = templateScan ? resolveCustomElements(options, configGraph, files, diagnostics) : options.isCustomElement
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
    const usages = configGraph.plugins.filter(usage => !usage.dynamic && usage.capabilities.includes(capability))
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
    if ((finding.kind === 'global-mock' && target.has('script-imports'))
      || (finding.kind === 'global-component' && target.has('template-components'))) {
      pushBlocker(finding.kind, finding.message, { file: finding.file, files: [finding.file], reason: finding.message })
    }
  }

  const plannedEdits: PlannedEdit[] = []
  const plannedDeletions: PlannedDeletion[] = []
  const retainedPlugins: RetainedPlugin[] = []
  const unresolvedPlugins: UnresolvedPlugin[] = []
  const removed = new Set<PluginUsage>()
  const pluginEdits = new Map<string, PluginUsage[]>()
  const staged = new Map<string, { before: string; after: string; capability: AutoImportCapability; reasons: Set<string> }>()
  const snapshots = new Map<string, CleanupSnapshot>()
  const removedDependencyKeys = new Set<string>()
  let removesLegacyDependency = false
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
      if (file.generators.some(usage => !removed.has(usage))) continue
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
      plannedDeletions.push({ file: file.path, capability, reason: 'No remaining generator or unhandled configuration reference.',
        requiresVerification: file.consumers.some(consumer => consumer.coverage === 'glob')
          || (file.kind.endsWith('-dts') && file.empty !== true) })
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
        reportManual('workspace-dependency', `Review ${plugin} in the owning package manifest.`, file)
        continue
      }
      const paths = [...jsonEdits.get(file) ?? [], [section, plugin]]
      try {
        removeJsonPaths(readFileSync(file, 'utf8'), paths)
        jsonEdits.set(file, paths)
        removedDependencyKeys.add(`${file}\0${section}\0${plugin}`)
        removesLegacyDependency = true
      } catch (error) { reportManual('unsafe-manifest-edit', String(error), file) }
    }

    const cleanupCapability = CAPABILITIES.find(capability => target.has(capability)) ?? 'script-imports'
    for (const [file, paths] of jsonEdits) stage(file, cleanupCapability,
      'Remove generated-file references or unused auto-import dependencies.', before => removeJsonPaths(before, paths))
    for (const [file, spans] of jsEdits) stage(file, 'generated-eslint-globals',
      'Remove generated ESLint globals references.', before => removeConfigNodes(file, before, spans))
  }

  if (!blockers.length) {
    for (const [file, { before, after, capability, reasons }] of staged) {
      if (before === after) continue
      plannedEdits.push({ file, before, after, capability, reason: [...reasons].join(' '), diff: preview(relative(root, file), before, after) })
      snapshots.set(file, { before: Buffer.from(before), after, mode: lstatSync(file).mode })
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
  const lockfiles = removesLegacyDependency ? governingLockfiles(root, configGraph.workspaceRoot) : []
  const localLockfile = lockfiles.find(file => file === resolve(root, 'pnpm-lock.yaml') && writableFile(file))
  for (const file of lockfiles) {
    if (file !== localLockfile) reportManual('lockfile-update-required',
      'Dependency cleanup also requires updating this lockfile. Update it in its governing workspace with the appropriate package manager.', file)
  }
  let lockfile: { file: string; before: Buffer; mode: number } | undefined
  if (localLockfile && !manualReview.some(item => item.code === 'lockfile-update-required')) {
    try {
      lockfile = { file: localLockfile, before: readFileSync(localLockfile), mode: lstatSync(localLockfile).mode }
      const manifest = plannedEdits.find(edit => edit.file === resolve(root, 'package.json'))!
      plannedEdits.push({ file: localLockfile, capability: manifest.capability, pending: true,
        reason: 'Compute the pnpm lockfile update during isolated verification.' })
    } catch {
      reportManual('lockfile-update-required', 'The pnpm lockfile could not be read before cleanup.', localLockfile)
    }
  }
  const detectedCapabilities = CAPABILITIES.filter(capability => detected.has(capability))
  const targetCapabilities = CAPABILITIES.filter(capability => target.has(capability))
  const status = statusOf({ blockers, manualReview, plannedEdits, plannedDeletions, plannedRemovals, detectedPlugins, detectedCapabilities })
  const completeness = planCompleteness({
    status, scanStatus: report.status, manualReview, plannedEdits, plannedDeletions,
    testScope, sourceScope, detectedCapabilities, targetCapabilities,
  })
  const projectExit = projectExitFor({
    configGraph, detectedCapabilities, detectedPlugins, plannedRemovals, plannedDeletions, completeness,
  }, removedDependencyKeys, false)
  const plan: MigrationPlan = {
    toolVersion: pkg.version,
    generatedAt: new Date().toISOString(),
    root,
    status,
    targetCapabilities,
    detectedCapabilities, scanStatus: report.status,
    diagnostics: report.diagnostics, findingsSummary, configGraph, auditSummary: audit.summary,
    detectedPlugins, plannedRemovals, plannedEdits, plannedDeletions, retainedPlugins, unresolvedPlugins, blockers, manualReview,
    sourceScope, testScope, preflight: audit.preflight,
    completeness,
    projectExit,
  }
  return { plan, snapshots, removesLegacyDependency, removedDependencyKeys, isCustomElement, isTypeScript: project.isTypeScript, lockfile }
}

/** Completion state of a plan: blocked > manual review > pending changes > completed. */
function planCompleteness(plan: Pick<MigrationPlan, 'status' | 'scanStatus' | 'manualReview' | 'plannedEdits'
  | 'plannedDeletions' | 'testScope' | 'sourceScope' | 'detectedCapabilities'
  | 'targetCapabilities'>, applied = false): MigrationCompleteness {
  const targeted = new Set(plan.targetCapabilities)
  const untargetedCapabilities = plan.detectedCapabilities.filter(capability => !targeted.has(capability)).length
  return migrationCompleteness({
    scanStatus: plan.scanStatus,
    blocked: plan.status === 'blocked' ? 1 : 0,
    manual: plan.manualReview.length,
    pending: applied ? 0 : plan.plannedEdits.length + plan.plannedDeletions.length,
    testScope: plan.testScope,
    sourceScope: plan.sourceScope,
    untargetedCapabilities,
  })
}

/** Project-wide Target 2 exit status, distinct from capability-scoped completion. */
function projectExitFor(
  plan: Pick<MigrationPlan, 'configGraph' | 'detectedCapabilities' | 'detectedPlugins' | 'plannedRemovals'
    | 'plannedDeletions' | 'completeness'>,
  removedDependencyKeys: ReadonlySet<string>,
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
    if (applied && removedDependencyKeys.has(`${dep.file}\0${dep.section}\0${dep.plugin}`)) continue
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

export function planMigration(options: MigrationOptions = {}): MigrationPlan {
  return buildPlan(options).plan
}

function verifyPlan(context: ReturnType<typeof buildPlan>, options: VerificationOptions): MigrationVerification {
  const { plan, snapshots, removesLegacyDependency, removedDependencyKeys, isCustomElement, isTypeScript, lockfile } = context
  const manifestFile = resolve(plan.root, 'package.json')
  const manifestFiles = isFile(manifestFile) ? [manifestFile] : undefined
  const explicit = options.verifyCommands !== undefined
  const discovered = explicit ? undefined : discoverVerificationPlan(plan.root, plan.configGraph.workspaceRoot)
  const inputs = options.verifyCommands ?? discovered!.commands
  const commands = inputs.map(input => typeof input === 'string' ? input : input.command)
  const commandSource = explicit ? 'explicit' : 'discovered'
  if (commands.some(command => typeof command !== 'string' || !command.trim())) throw new Error('Expected a verification command.')
  const coverage = discovered?.coverage ?? inspectVerificationCoverage(plan.root, inputs)
  const infrastructureExit = removesLegacyDependency || plan.plannedDeletions.length > 0
    || plan.plannedRemovals.some(item => legacy(item.usage))
  const required: VerificationGate[] = infrastructureExit ? (isTypeScript ? ['typecheck', 'build'] : ['build']) : []
  const missingGates = required.filter(gate => !coverage[gate])
  const verificationWaiver = options.allowIncompleteVerification && missingGates.length && commands.length
    ? { missingGates, reason: 'Required verification gates were explicitly waived.' } : undefined
  const incomplete = missingGates.length > 0 && !verificationWaiver
  const reason = 'No verification commands configured (--verify-cmd) or discovered in package.json.'
  let isolatedVerification: IsolatedVerification
  if (plan.blockers.length) isolatedVerification = { status: 'skipped', reason: 'Resolve static blockers before verification.' }
  else if (incomplete) {
    const message = `Missing required verification gates: ${missingGates.join(', ')}. Add verification scripts or supply commands covering the required gates.`
    plan.manualReview.push(migrationIssue('manual', 'verification-incomplete', message, { files: manifestFiles }))
    isolatedVerification = { status: 'skipped', reason: commands.length ? message : reason }
  } else if (!commands.length) {
    isolatedVerification = { status: 'skipped', reason }
    if (snapshots.size) plan.manualReview.push(migrationIssue('manual', 'verification-skipped', reason, { files: manifestFiles }))
  } else {
    const removedLegacyByFile = new Map<string, Set<AutoImportPlugin>>()
    for (const item of plan.plannedRemovals) {
      if (item.plugin === 'vite-vue-explicit-imports') continue
      const rel = relative(plan.root, item.file)
      const set = removedLegacyByFile.get(rel) ?? new Set<AutoImportPlugin>()
      set.add(item.plugin)
      removedLegacyByFile.set(rel, set)
    }
    const deletedRelPaths = plan.plannedDeletions.map(item => relative(plan.root, item.file))
    const retainsComponentsPlugin = [...plan.retainedPlugins, ...plan.unresolvedPlugins].some(item => item.usage.plugin === 'unplugin-vue-components')
    const checkComponents = plan.targetCapabilities.includes('template-components') && !retainsComponentsPlugin
    const checkDirectives = plan.targetCapabilities.includes('template-directives') && !retainsComponentsPlugin

    isolatedVerification = verifyInCopy(plan.configGraph, snapshots, commands, {
      commandSource,
      lockfile: lockfile && {
        path: relative(plan.root, lockfile.file),
        snapshot: lockfile,
        onFailure(message) { plan.manualReview.push(migrationIssue('manual', 'lockfile-update-required', message, { file: lockfile.file })) },
        onRefreshed(after) {
          const before = lockfile.before.toString('utf8')
          const index = plan.plannedEdits.findIndex(edit => edit.file === lockfile.file)
          if (before !== after) snapshots.set(lockfile.file, { ...lockfile, after })
          plan.plannedEdits[index] = { file: lockfile.file, before, after, pending: false, capability: plan.plannedEdits[index].capability,
            reason: 'Refresh the pnpm lockfile after dependency removal and verify frozen consistency.',
            diff: preview(relative(plan.root, lockfile.file), before, after) }
        },
      },
      assertAfterCleanup(cwd) {
        const errors: string[] = []
        for (const rel of deletedRelPaths) {
          if (existsSync(resolve(cwd, rel))) errors.push(`Deleted file still exists in isolated copy: ${rel}.`)
        }
        if (removedLegacyByFile.size) {
          const postGraph = discoverConfigDependencies({ root: cwd, config: options.config })
          for (const usage of postGraph.plugins) {
            const rel = relative(cwd, usage.configFile)
            if (removedLegacyByFile.get(rel)?.has(usage.plugin)) {
              errors.push(`Legacy plugin ${usage.plugin} still detected in ${rel} after cleanup.`)
            }
          }
        }
        if (checkComponents || checkDirectives) {
          const postProject = new Project({
            ...options,
            root: cwd,
            isCustomElement,
            mode: { imports: 'off', components: checkComponents ? 'warn' : 'off', directives: checkDirectives ? 'warn' : 'off' },
            includeTests: true,
            reportUnknownComponents: true,
          })
          const emptyRegistry: Registry = { sources: {}, imports: new Map(), components: new Map(), directives: new Map() }
          const postCheck = check({ project: postProject, registry: emptyRegistry, files: postProject.sourceFiles(), diagnostics: [] }, { report: false })
          if (postCheck.status !== 'complete') errors.push(`Post-cleanup isolated scan is ${postCheck.status}.`)
          if (postCheck.summary.total) errors.push(`${postCheck.summary.total} unresolved template usage(s) remain after cleanup.`)
        }
        return errors
      },
      assertAfterCommands(cwd) {
        const errors: string[] = []
        for (const rel of deletedRelPaths) {
          if (existsSync(resolve(cwd, rel))) errors.push(`Verification command regenerated deleted file: ${rel}.`)
        }
        return errors
      },
    })
    if (isolatedVerification.status === 'failed') {
      plan.blockers.push(migrationIssue('blocker', 'verification-failed', isolatedVerification.reason, { files: manifestFiles }))
    }
    if (isolatedVerification.status === 'unverified') {
      plan.manualReview.push(migrationIssue('manual', 'isolation-unverified', isolatedVerification.reason, { files: manifestFiles }))
    }
  }
  const status = statusOf(plan)
  const completeness = planCompleteness({ ...plan, status })
  const projectExit = projectExitFor({ ...plan, completeness }, removedDependencyKeys, false)
  return { ...plan, status, completeness, projectExit,
    isolatedVerification: { ...isolatedVerification, commandSource, coverage, missingGates, verificationWaiver } }
}

export function verifyMigration(options: VerificationOptions = {}): MigrationVerification {
  return verifyPlan(buildPlan(options), options)
}

export function finalizeMigration(options: FinalizeOptions = {}): MigrationFinalization {
  if (options.apply && options.dryRun) throw new Error('Choose either --apply or --dry-run.')
  const context = buildPlan(options)
  const { plan, snapshots, removesLegacyDependency, removedDependencyKeys } = context
  const manifestFile = resolve(plan.root, 'package.json')
  const manifestFiles = isFile(manifestFile) ? [manifestFile] : undefined
  const result: MigrationFinalization = { ...plan, dryRun: !options.apply, applied: false, applyState: 'none', appliedEdits: [], appliedDeletions: [] }
  if (!options.apply || plan.blockers.length) return result
  if (!snapshots.size && plan.status === 'already-clean' && options.verifyCommands === undefined) return result
  const verified = verifyPlan(context, options)
  Object.assign(result, verified)
  if (verified.status === 'blocked') return result
  const incomplete = result.manualReview.find(issue => issue.code === 'verification-incomplete')
  if (incomplete) {
    result.manualReview = result.manualReview.filter(issue => issue !== incomplete)
    result.blockers.push(incomplete)
    result.status = 'blocked'
    result.completeness = planCompleteness(result)
    result.projectExit = projectExitFor(result, removedDependencyKeys, false)
    return result
  }
  if (result.manualReview.some(issue => issue.code === 'lockfile-update-required')) return result
  if (verified.isolatedVerification.status === 'unverified'
    || (verified.isolatedVerification.status === 'skipped' && (removesLegacyDependency
      || plan.plannedRemovals.some(item => item.plugin !== 'vite-vue-explicit-imports')
      || plan.plannedDeletions.some(item => item.requiresVerification)))) {
    result.blockers.push(migrationIssue('blocker', 'verification-required', 'Isolated verification is required before applying this cleanup.', {
      files: manifestFiles,
    }))
    result.status = 'blocked'
    result.completeness = planCompleteness(result)
    result.projectExit = projectExitFor(result, removedDependencyKeys, false)
    return result
  }
  if (!snapshots.size) return result
  try {
    for (const path of applyCleanup(plan.root, snapshots)) {
      result.manualReview.push(migrationIssue('manual', 'transaction-backup-retained', 'Cleanup succeeded. Remove this backup directory manually.', { file: path, files: [path] }))
    }
  } catch (error) {
    result.blockers.push(migrationIssue('blocker', 'apply-failed', String(error), { reason: String(error), files: [...snapshots.keys()].sort() }))
    result.status = 'blocked'
    result.completeness = planCompleteness(result)
    result.projectExit = projectExitFor(result, removedDependencyKeys, false)
    return result
  }
  result.applied = true
  result.appliedEdits = plan.plannedEdits.filter(item => !item.pending && item.before !== item.after).map(item => item.file)
  result.appliedDeletions = plan.plannedDeletions.map(item => item.file)
  result.status = statusOf(result, true)
  result.applyState = result.status === 'completed' || result.status === 'already-clean' ? 'complete' : 'partial'
  result.completeness = planCompleteness(result, true)
  result.projectExit = projectExitFor(result, removedDependencyKeys, true)
  return result
}
