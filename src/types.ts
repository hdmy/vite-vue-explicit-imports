export const CATEGORIES = ['imports', 'components', 'directives'] as const
export type Category = (typeof CATEGORIES)[number]
export type Mode = 'off' | 'warn' | 'strict'
export type ModeOption = Mode | Partial<Record<Category, Mode>>
export type FindingKind = 'import' | 'type' | 'component' | 'directive'

export type ScanStatus = 'complete' | 'partial' | 'failed'
export type DiagnosticSeverity = 'warning' | 'error'
export type DiagnosticCode = 'sfc-parse-error' | 'script-parse-error' | 'template-compile-error'
  | 'unresolved-vue-compiler-options' | 'unresolved-script-metadata' | 'unsupported-block' | 'vite-config-load-failed'
  | 'alias-fallback' | 'ambiguous-source' | 'file-read-error' | 'external-path'

export interface ScanDiagnostic {
  code: DiagnosticCode
  severity: DiagnosticSeverity
  file?: string
  line?: number
  column?: number
  message: string
  detail?: string
}

export type SkippedFile =
  | { file: string; reason: string; code: 'git-boundary'; repoRoot: string }
  | { file: string; reason: string; code: 'external-path'; targetPath: string }
  | { file: string; reason: string; code: 'scan-error' }

export type ImportConflictKind = 'type-import' | 'type-declaration' | 'value-binding'

/** Structured evidence about an existing binding that blocks an otherwise safe import. */
export interface ImportConflict {
  kind: ImportConflictKind
  local: string
  /** Module specifier of the conflicting import, when the binding is an import. */
  from?: string
  /** True when a conflicting type import comes from the module the runtime import needs. */
  sameModule?: boolean
  /** Suggested alias for the conflicting type binding, e.g. `CreativeCanvasNodeType`. */
  alias?: string
}

export interface Finding {
  file: string
  line: number
  column: number
  category: Category
  kind: FindingKind
  name: string
  suggestion: string
  fixable: boolean
  reason?: string
  /** Set when an existing binding owns the name a runtime import needs. */
  conflict?: ImportConflict
}

/** Machine-readable units of manual or policy work for a coding agent. */
export type AgentTaskKind =
  | 'test-global-mock'
  | 'test-global-component'
  | 'test-global-directive'
  | 'high-frequency-directive'
  | 'resolver-side-effects'
  | 'style-coverage'
  | 'entry-coverage'
  | 'generated-file-reference'
  | 'dynamic-config'
  | 'nested-repository'
  | 'test-scope'

export type TaskSourceResolution = 'resolved' | 'unresolved'

/** Who must act on a plan issue: the coding agent, a developer, or this tool. */
export type IssueOwner = 'agent' | 'developer' | 'tool'

/** How much of a `finalize --apply` cleanup was applied. */
export type ApplyState = 'none' | 'partial' | 'complete'

export interface AgentTaskLocation {
  file: string
  line: number
  detail?: string
}

/**
 * One deterministic unit of work. `module` is only set when the registry or explicit
 * imports prove the source; otherwise `sourceResolution` is 'unresolved'.
 */
export interface AgentTask {
  kind: AgentTaskKind
  /** Symbol or named entity the task is grouped by, e.g. `useRoute` or `v-loading`. */
  symbol?: string
  module?: string
  sourceResolution: TaskSourceResolution
  /** Module candidates when more than one source is observed; never a guess. */
  candidates?: string[]
  /** Distinguishes confirmed test-registry bindings from app-registry candidate risks (e.g. when Vitest sets `dts: false`). */
  evidenceSource?: 'confirmed-test-registry' | 'app-registry-candidate'
  /** Binding relied upon under auto-import or test globals (e.g. `vi.stubGlobal('useRoute')`, `global.components.ElButton`). */
  originalBinding?: string
  /** Explicit binding observed or required after migration (e.g. `import { useRoute } from 'vue-router'`). */
  currentBinding?: string
  autoFixable: boolean
  affectedFiles: string[]
  /** Test files affected through a Vitest setup file or shared test helper. */
  affectedTestFiles?: string[]
  locations?: AgentTaskLocation[]
  suggestedAction: string
  verification: string[]
  message?: string
  reason?: string
}

export type TestRegistryOption = true | Pick<ExplicitImportsOptions, 'unimportItems' | 'importsDts' | 'componentsDts'>

/** Where the registry used for scanned test files came from. */
export type TestRegistrySource = 'none' | 'shared' | 'dedicated' | 'auto-discovered'

/** Machine-readable test coverage of one scan. Counts, not a completeness claim. */
export interface TestScope {
  /** Test files discovered in the project scope, including excluded-from-scan ones. */
  discovered: number
  /** Test files this scan actually analyzed. */
  included: number
  /** Discovered test files this scan did not analyze. */
  skipped: number
  registry: TestRegistrySource
  includeTests: boolean
}

/**
 * `completed` is the only state that may be reported as a finished migration.
 * `incomplete` means the command succeeded but migration work or scope remains.
 * `blocked` means a safety gate prevents applying changes.
 */
export type CompletenessStatus = 'completed' | 'incomplete' | 'blocked'
export type CompletenessReason = 'blocked' | 'manual' | 'skipped' | 'incomplete-scope'
  | 'pending-changes' | 'empty-scope' | 'scan-partial' | 'scan-failed'

/** Migration completion state, deliberately separate from scan status. */
export interface MigrationCompleteness {
  status: CompletenessStatus
  reasons: CompletenessReason[]
  scanStatus: ScanStatus
  /** Findings that remain in the report (fixable or manual). */
  manual: number
  /** Files withheld from this run (scan errors, Git boundaries, external paths). */
  skipped: number
  /** Discovered test files that were not scanned. */
  skippedTests: number
  /** Discovered source files omitted from this run. */
  skippedSources: number
  /** Discovered application entry files outside the configured `srcDirs` discovery roots. */
  outOfScopeEntries?: number
  /** Explicit path filters matching existing files/directories outside `srcDirs`. */
  outOfScopePaths?: number
  /** Unapplied changes: pending fixable findings in migrate dry-runs, or unapplied planned file operations in lifecycle plans. */
  pending: number
  /** Completion of the selected batch/capability scope, excluding broader scope omissions. */
  scopeStatus?: CompletenessStatus
}

/** Source discovery versus the executed batch scope within the configured discovery roots (`srcDirs`). */
export interface SourceScope {
  kind: 'project' | 'partial'
  /** Discovery root directories scanned for non-test sources (defaults to `['src']` when `src/` exists, otherwise `['.']`). */
  roots?: string[]
  discovered: number
  included: number
  skipped: number
  paths: string[]
  empty: boolean
  /** Application entry modules discovered outside `roots` (for example via root HTML `<script type="module">` tags). */
  outOfScopeEntries?: string[]
  /** Explicit path filters matching existing project files/directories outside `roots`. */
  outOfScopePaths?: string[]
}

export interface ReportScope {
  root: string
  srcDirs: string[]
  paths?: string[]
  includeTests: boolean
  testScope?: TestScope
  sourceScope?: SourceScope
}

export interface Report {
  version: 1
  toolVersion?: string
  generatedAt: string
  source: 'check' | 'dev' | 'build'
  scope?: ReportScope
  status?: ScanStatus
  diagnostics?: ScanDiagnostic[]
  modes: Record<Category, Mode>
  findings: Finding[]
  completeness?: MigrationCompleteness
}

/** A report with the fields always populated by `check()` and `mergeReport()`. */
export interface NormalizedReport extends Report {
  status: ScanStatus
  diagnostics: ScanDiagnostic[]
}


export interface ExplicitImportsOptions {
  mode?: ModeOption
  root?: string
  srcDirs?: string[]
  includeTests?: boolean
  exclude?: string[]
  alias?: Record<string, string>
  resolveExtensions?: string[]
  unimportItems?: string
  importsDts?: string
  componentsDts?: string
  packageSpecifiers?: Record<string, string>
  ignoreImports?: string[]
  reportUnknownComponents?: boolean
  isCustomElement?: (tag: string) => boolean
  ignoreComponents?: string[]
  ignoreDirectives?: string[]
  externalStyles?: string[]
  report?: boolean | string
}
