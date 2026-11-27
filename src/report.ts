import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'pathe'
import type {
  Category, CompletenessReason, Finding, MigrationCompleteness, NormalizedReport, Report, ScanDiagnostic, ScanStatus,
  SourceScope, TestScope,
} from './types'

export function reportPath(rootDir: string, customPath?: string): string {
  return resolve(rootDir, customPath ?? '.explicit-imports-report.json')
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((a, b) => compare(a.file, b.file) || a.line - b.line || a.column - b.column
    || compare(a.category, b.category) || compare(a.name, b.name))
}

export function scanStatus(diagnostics: readonly ScanDiagnostic[]): ScanStatus {
  if (diagnostics.some(({ severity }) => severity === 'error')) return 'failed'
  return diagnostics.length ? 'partial' : 'complete'
}

export interface CompletenessInput {
  scanStatus: ScanStatus
  /** Findings that remain in the report (fixable or manual). */
  manual?: number
  /** Files withheld from this run. */
  skipped?: number
  /** Planned but unapplied changes. */
  pending?: number
  /** Present only when a safety gate blocks the migration. */
  blocked?: number
  testScope?: Pick<TestScope, 'skipped'>
  sourceScope?: Pick<SourceScope, 'skipped' | 'empty' | 'outOfScopeEntries' | 'outOfScopePaths'>
  /** Detected capabilities outside the selected target. */
  untargetedCapabilities?: number
}

/** Derive completion state from scan status plus remaining work, never from exit code alone. */
export function migrationCompleteness({ scanStatus, manual = 0, skipped = 0, pending = 0, blocked = 0,
  testScope, sourceScope, untargetedCapabilities = 0 }: CompletenessInput): MigrationCompleteness {
  const skippedTests = testScope?.skipped ?? 0
  const skippedSources = sourceScope?.skipped ?? 0
  const outOfScopeEntries = sourceScope?.outOfScopeEntries?.length ?? 0
  const outOfScopePaths = sourceScope?.outOfScopePaths?.length ?? 0
  const reasons: CompletenessReason[] = []
  if (blocked) reasons.push('blocked')
  if (manual) reasons.push('manual')
  if (skipped) reasons.push('skipped')
  if (skippedSources || skippedTests || outOfScopeEntries || outOfScopePaths || untargetedCapabilities) reasons.push('incomplete-scope')
  if (pending) reasons.push('pending-changes')
  if (sourceScope?.empty) reasons.push('empty-scope')
  if (scanStatus === 'failed') reasons.push('scan-failed')
  else if (scanStatus === 'partial') reasons.push('scan-partial')
  const status = blocked ? 'blocked' : reasons.length ? 'incomplete' : 'completed'
  const scopeReasons = reasons.filter(reason => reason !== 'incomplete-scope')
  const scopeStatus = blocked ? 'blocked' : scopeReasons.length ? 'incomplete' : 'completed'
  return {
    status, reasons, scanStatus, manual, skipped, skippedTests, skippedSources, outOfScopeEntries,
    ...(outOfScopePaths ? { outOfScopePaths } : {}),
    pending, scopeStatus,
  }
}

export function sortDiagnostics(diagnostics: readonly ScanDiagnostic[]): ScanDiagnostic[] {
  return [...diagnostics].sort((a, b) => compare(a.file ?? '', b.file ?? '')
    || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0)
    || compare(a.code, b.code) || compare(a.message, b.message) || compare(a.detail ?? '', b.detail ?? ''))
}

export function formatDiagnostic(diagnostic: ScanDiagnostic, root: string): string {
  const { file, line, column, code, severity, message, detail } = diagnostic
  const location = file ? relative(root, file) + (line === undefined ? '' : `:${line}:${column ?? 1}`) + ' ' : ''
  return `${location}[${severity} ${code}] ${message}${detail ? ' ' + detail : ''}`
}

export function writeReport(file: string, report: Report): void {
  const diagnostics = sortDiagnostics(report.diagnostics ?? [])
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ ...report, status: scanStatus(diagnostics), diagnostics, findings: sortFindings(report.findings) }, null, 2) + '\n')
}

export function mergeReport(report: Report, file: string, findings: readonly Finding[],
  diagnostics: readonly ScanDiagnostic[] = []): NormalizedReport {
  const merged = sortDiagnostics([...(report.diagnostics ?? []).filter(item => item.file !== file), ...diagnostics])
  const mergedFindings = sortFindings([...report.findings.filter(finding => finding.file !== file), ...findings])
  const status = scanStatus(merged)
  const previous = report.completeness
  const completeness = previous
    ? migrationCompleteness({
        scanStatus: status,
        manual: mergedFindings.length,
        skipped: previous.skipped,
        pending: previous.pending ?? 0,
        blocked: previous.status === 'blocked' ? 1 : 0,
        sourceScope: report.scope?.sourceScope ?? (previous.skippedSources || previous.outOfScopeEntries || previous.reasons.includes('empty-scope')
          ? {
              skipped: previous.skippedSources ?? 0,
              empty: previous.reasons.includes('empty-scope'),
              ...(previous.outOfScopeEntries ? { outOfScopeEntries: Array.from({ length: previous.outOfScopeEntries }, (_, index) => `<out-of-scope-${index}>`) } : {}),
            }
          : undefined),
        testScope: report.scope?.testScope ?? (previous.skippedTests ? { skipped: previous.skippedTests } : undefined),
      })
    : undefined
  return {
    ...report, generatedAt: new Date().toISOString(), status, diagnostics: merged, findings: mergedFindings,
    ...(completeness ? { completeness } : {}),
  }
}

export function formatFileLine(finding: Pick<Finding, 'file' | 'line' | 'column'>, root?: string): string {
  return `${root ? relative(root, finding.file) : finding.file}:${finding.line}:${finding.column}`
}

export interface FindingCounts extends Record<Category, number> {
  total: number
}

export function countFindings(findings: readonly Finding[]): FindingCounts {
  const counts = { total: findings.length, imports: 0, components: 0, directives: 0 }
  for (const finding of findings) counts[finding.category]++
  return counts
}

export function summarizeByDirectory(findings: readonly Finding[], root = process.cwd()): Record<string, FindingCounts> {
  const groups = new Map<string, Finding[]>()
  for (const finding of findings) {
    const segments = relative(root, finding.file).split('/')
    segments.pop()
    const directory = segments.slice(0, segments[0] === 'src' ? 2 : 1).join('/') || '.'
    const group = groups.get(directory)
    if (group) group.push(finding)
    else groups.set(directory, [finding])
  }
  return Object.fromEntries([...groups].sort(([a], [b]) => compare(a, b))
    .map(([directory, group]) => [directory, countFindings(group)]))
}
