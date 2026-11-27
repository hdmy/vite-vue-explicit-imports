export * from './types'
export { resolveModes } from './options'
export { Project } from './project'
export type { ResolveProjectOptions } from './project'
export { resolveProjectRegistries } from './registries'
export type { ResolvedProjectRegistries, ResolveRegistryOptions } from './registries'
export { assertRegistryReady, loadRegistry } from './registry'
export type { Registry, ImportEntry, ComponentEntry, DirectiveEntry } from './registry'
export { analyzeFile } from './analyze'
export type { Analysis, ImportUpgrade } from './analyze'
export { applyFixes } from './fix'
export { reportPath, sortFindings, writeReport, mergeReport, formatFileLine, countFindings, summarizeByDirectory,
  migrationCompleteness } from './report'
export type { CompletenessInput } from './report'
export type { FindingCounts } from './report'
export { openSession, check, migrate, sessionSourceScope, sessionTestScope } from './run'
export type { MigrateOptions, OpenedSession, Session, SessionOptions } from './run'
export { explicitImports } from './vite'
export { auditProject, findNestedGitRepos } from './audit'
export type {
  AuditOptions, AuditFinding, AuditKind, AuditReport, ConfigReference, DirectiveUsageReport, NestedGitRepo,
  PreflightDecision, PreflightDecisionCode, PreflightDirective, PreflightEntries, PreflightReport, PreflightRepo,
  PreflightTests, ResolverRisk,
} from './audit'
export { inspectApplicationEntries } from './style-evidence'
export type {
  ApplicationEntryRecord, ApplicationEntryReport, ApplicationEntrySource, EntryGap, EntryGapKind, EntryInspection,
} from './style-evidence'
export { CAPABILITIES, discoverConfigDependencies } from './config-graph'
export type {
  AutoImportCapability, AutoImportPlugin, ConfigConsumer, ConfigDependencyGraph, ConfigKind, ConfigScriptReference, DiscoverConfigOptions,
  GeneratedFile, GeneratedFileKind, ManualReviewItem, PluginDynamicRisk, PluginOptions, PluginUsage, ResolverOption, SourceSpan,
} from './config-graph'
export { planMigration, finalizeMigration } from './lifecycle'
export type {
  MigrationStatus, MigrationOptions, FinalizeOptions, MigrationPlan, MigrationFinalization, MigrationIssue,
  MigrationStages, MigrationVerificationState, PlannedDependencyRemoval, PlannedPluginRemoval, ProjectExitStatus,
  ProjectVerificationStatus, RequiredVerificationCheck, RetainedPlugin, StageStatus, StaticDetectionCapabilities,
  StaticMigrationStatus, UnresolvedPlugin, PlannedEdit, PlannedDeletion,
} from './lifecycle'
export { detectPackageManager, formatRemoveDependencyCommand } from './lifecycle-files'
export type { PackageManager } from './lifecycle-files'
export { analyzeGlobalDirectives, applyGlobalDirectiveToEntry, planGlobalDirectiveDeclaration } from './directives'
export type {
  AnalyzeGlobalDirectivesOptions, DirectiveSourceEvidence, DirectiveTestCoverage, GlobalDirectiveAnalysis,
  GlobalDirectivePlanItem, GlobalDirectiveStrategy, PlannedDeclarationEdit,
} from './directives'
