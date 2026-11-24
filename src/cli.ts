#!/usr/bin/env node
import { existsSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { cac } from 'cac'
import { dirname, join, relative, resolve } from 'pathe'
import pkg from '../package.json'
import { auditProject } from './audit'
import { CAPABILITIES } from './config-graph'
import type { AutoImportCapability } from './config-graph'
import { finalizeMigration, planMigration, verifyMigration } from './lifecycle'
import type { MigrationPlan, VerificationOptions } from './lifecycle'
import type { IsolatedVerification, VerificationGate } from './lifecycle-files'
import { countFindings, formatDiagnostic, formatFileLine } from './report'
import { check, migrate, openSession } from './run'
import type { SessionOptions } from './run'
import { CATEGORIES } from './types'
import type { Category, MigrationCompleteness, Mode, ScanDiagnostic, ScanStatus, SourceScope, TestScope } from './types'

interface Flags {
  root?: string
  config?: string
  category?: string | string[]
  importsDts?: string
  componentsDts?: string
  unimportItems?: string
  ignoreImports?: string | string[]
  reportUnknownComponents?: boolean | string
  ignoreComponents?: string | string[]
  ignoreDirectives?: string | string[]
  externalStyles?: string | string[]
  exclude?: string | string[]
  srcDirs?: string | string[]
  report?: boolean | string
  json?: boolean
  strictCompleteness?: boolean
  dryRun?: boolean
  allowNestedRepos?: string | string[]
  apply?: boolean
  capabilities?: string | string[]
  verifyCmd?: string | string[]
  allowIncompleteVerification?: boolean
  includeTests?: boolean | string
  testUnimportItems?: string
  testImportsDts?: string
  testComponentsDts?: string
  shareTestRegistry?: boolean | string
  format?: string
  failOnFindings?: boolean
  failOnIncomplete?: boolean | string
  detailed?: boolean
}

const cli = cac('vite-vue-explicit-imports')
const split = (value?: string | string[]) => value === undefined
  ? undefined
  : [value].flat().flatMap(item => item.split(',')).map(item => item.trim()).filter(Boolean)
const enabled = (value?: string | boolean) => value === true || value === 'true'
const print = (line: string) => process.stdout.write(line + '\n')

function warnIfDistStale(): void {
  try {
    const entry = fileURLToPath(import.meta.url)
    const dir = dirname(entry)
    if (!entry.endsWith('.mjs') || !dir.endsWith('dist')) return
    const srcDir = resolve(dir, '..', 'src')
    if (!existsSync(srcDir)) return
    const distMtime = statSync(entry).mtimeMs
    const stale = readdirSync(srcDir).some(name => name.endsWith('.ts') && statSync(join(srcDir, name)).mtimeMs > distMtime + 1000)
    if (stale) process.stderr.write('[explicit-imports] Warning: dist/cli.mjs is older than src/. Run `pnpm run build` to rebuild CLI artifacts.\n')
  } catch {
    // Never block CLI execution on freshness checks.
  }
}

cli.option('--root <dir>', 'Project root')
  .option('--config <file>', 'Vite config file relative to root')
  .option('--category <list>', 'Comma-separated categories: imports, components, directives')
  .option('--imports-dts <file>', 'Auto-import declarations')
  .option('--components-dts <file>', 'Component and directive declarations')
  .option('--unimport-items <file>', 'Unimport registry dump')
  .option('--ignore-imports <list>', 'Comma-separated global import names')
  .option('--report-unknown-components', 'Allow checking unresolved components without components.d.ts (enabled by default; use --no-report-unknown-components to disable)')
  .option('--ignore-components <list>', 'Comma-separated component names')
  .option('--ignore-directives <list>', 'Comma-separated directive names')
  .option('--external-styles <list>', 'Sources with resolver side effects verified')
  .option('--include-tests', 'Include matching unit test files in the project')
  .option('--test-unimport-items <file>', 'Unimport dump generated for the test setup')
  .option('--test-imports-dts <file>', 'Auto-import declarations generated for the test setup')
  .option('--test-components-dts <file>', 'Component and directive declarations generated for the test setup')
  .option('--share-test-registry', 'Confirm the application registry also applies to tests')
  .option('--src-dirs <list>', 'Comma-separated source discovery roots (default: src)')
  .option('--exclude <list>', 'Comma-separated glob exclusions')
  .option('--report <path>', 'Write the check report to this path')
  .option('--no-report', 'Disable the check report', { default: '' })
  .option('--strict-completeness', 'Exit with status 2 on a partial scan')
  .option('--json', 'Print machine-readable JSON')

function sessionOptions(paths: string[], flags: Flags, options: { requireIncludeTestsForTestRegistry?: boolean } = {}): SessionOptions {
  const { testUnimportItems, testImportsDts, testComponentsDts } = flags
  const includeTests = enabled(flags.includeTests)
  const shareTestRegistry = enabled(flags.shareTestRegistry)
  const hasTestInputs = [testUnimportItems, testImportsDts, testComponentsDts].some(file => file !== undefined)
  if (hasTestInputs && shareTestRegistry) throw new Error('Choose either test registry paths or --share-test-registry.')
  if ((options.requireIncludeTestsForTestRegistry ?? true) && (hasTestInputs || shareTestRegistry) && !includeTests) {
    throw new Error('Test registry options require --include-tests.')
  }
  const testRegistry = shareTestRegistry ? true : hasTestInputs
    ? { unimportItems: testUnimportItems, importsDts: testImportsDts, componentsDts: testComponentsDts }
    : undefined
  const categories = split(flags.category)
  let mode: Partial<Record<Category, Mode>> | undefined
  if (categories) {
    if (!categories.length || categories.some(category => !CATEGORIES.includes(category as Category))) {
      throw new Error(`Invalid category list. Expected one or more of ${CATEGORIES.join(', ')}.`)
    }
    mode = Object.fromEntries(CATEGORIES.map(category => [category, categories.includes(category) ? 'warn' : 'off']))
  }
  return {
    root: flags.root, config: flags.config, mode, paths, includeTests, testRegistry,
    importsDts: flags.importsDts, componentsDts: flags.componentsDts, unimportItems: flags.unimportItems,
    reportUnknownComponents: flags.reportUnknownComponents === undefined ? undefined : enabled(flags.reportUnknownComponents),
    ignoreImports: split(flags.ignoreImports), ignoreComponents: split(flags.ignoreComponents),
    ignoreDirectives: split(flags.ignoreDirectives), externalStyles: split(flags.externalStyles),
    srcDirs: split(flags.srcDirs), exclude: split(flags.exclude), report: flags.report === '' ? undefined : flags.report,
  }
}

function printDiagnostics(status: ScanStatus, diagnostics: ScanDiagnostic[], root: string) {
  if (!diagnostics.length) return
  print(`Scan ${status} (${diagnostics.length} diagnostic(s))`)
  for (const diagnostic of diagnostics) print(formatDiagnostic(diagnostic, root))
}

function scanFailed(status: ScanStatus, flags: Flags): boolean {
  return status === 'failed' || (status === 'partial' && enabled(flags.strictCompleteness))
}

function describeCounts(counts: ReturnType<typeof countFindings>): string {
  return `${counts.total} total, ${CATEGORIES.map(category => `${counts[category]} ${category}`).join(', ')}`
}

function printSourceScope(scope: SourceScope) {
  const label = scope.empty ? 'empty scope' : scope.kind === 'partial' ? 'partial scope' : 'project scope'
  const roots = scope.roots?.length ? ` · roots ${scope.roots.join(', ')}` : ''
  print(`Sources — ${scope.discovered} discovered, ${scope.included} scanned, ${scope.skipped} skipped (${label})${roots}`)
  if (scope.outOfScopeEntries?.length) {
    print(`Hint — Entry file(s) outside source roots (${scope.outOfScopeEntries.join(', ')}). Pass --src-dirs <dirs> to include them in discovery.`)
  }
  if (scope.outOfScopePaths?.length) {
    print(`Hint — Requested path(s) outside source roots (${scope.outOfScopePaths.join(', ')}). Pass --src-dirs <dirs> to include them in discovery.`)
  }
}

function printTestScope(scope: TestScope) {
  const hint = scope.skipped && !scope.includeTests ? ' (use --include-tests with a confirmed test registry)' : ''
  print(`Tests — ${scope.discovered} discovered, ${scope.included} scanned, ${scope.skipped} skipped${hint} · registry ${scope.registry}`)
}

function printCompleteness(completeness: MigrationCompleteness) {
  const detail = completeness.reasons.length ? ` · ${completeness.reasons.join(', ')}` : ''
  const scopeNote = completeness.status !== 'completed' && completeness.scopeStatus === 'completed'
    ? ' (selected scope complete)' : ''
  print(`Completeness — ${completeness.status}${scopeNote}${detail}`)
  print(completeness.status === 'completed'
    ? 'Migration complete — scoped files and tests were scanned with no manual findings left.'
    : 'Migration not complete — resolve the states above. Use --fail-on-incomplete to fail CI on this state.')
}

const incomplete = (completeness: MigrationCompleteness): boolean => completeness.status !== 'completed'
const lifecycleIncomplete = (plan: Pick<MigrationPlan, 'completeness' | 'projectExit'>): boolean =>
  incomplete(plan.completeness) || plan.projectExit.status !== 'completed'

function lifecycleExitCode(
  command: 'plan' | 'verify' | 'finalize',
  result: MigrationPlan & { dryRun?: boolean },
  flags: Flags,
): number {
  if (scanFailed(result.scanStatus, flags)) return 2
  const strictFail = enabled(flags.failOnIncomplete) && lifecycleIncomplete(result)
  if (command === 'plan') return strictFail ? 1 : 0
  if (command === 'verify') {
    const ready = result.status === 'ready' || result.status === 'already-clean'
    return ready && !strictFail ? 0 : 1
  }
  const succeeded = result.dryRun || result.status === 'completed' || result.status === 'already-clean'
  return succeeded && !strictFail ? 0 : 1
}

cli.command('check [...paths]', 'Find usages that still rely on auto-imports')
  .option('--fail-on-incomplete', 'Exit with status 1 unless the migration is complete')
  .action(async (paths: string[], flags: Flags) => {
    const opened = await openSession(sessionOptions(paths, flags))
    const { report, reportFile, summary, completeness, testScope, sourceScope } = check(opened)
    if (flags.json) print(JSON.stringify({ ...report, reportFile, summary, completeness, testScope, sourceScope }, null, 2))
    else {
      for (const finding of report.findings) {
        print(`${formatFileLine(finding, opened.project.root)} [${finding.category}] ${finding.name}. ${finding.suggestion}${finding.reason ? ` (${finding.reason})` : ''}`)
      }
      printDiagnostics(report.status, report.diagnostics, opened.project.root)
      print(`Findings — ${describeCounts(summary)}`)
      for (const [directory, counts] of Object.entries(summary.directories)) print(`  ${directory} — ${describeCounts(counts)}`)
      printSourceScope(sourceScope)
      printTestScope(testScope)
      printCompleteness(completeness)
      if (reportFile) print(`Report written to ${relative(opened.project.root, reportFile)}`)
    }
    process.exitCode = scanFailed(report.status, flags) ? 2
      : report.findings.length || (enabled(flags.failOnIncomplete) && incomplete(completeness)) ? 1 : 0
  })

cli.command('migrate [...paths]', 'Insert explicit imports and report manual work')
  .option('--dry-run', 'Preview changes without writing files')
  .option('--fail-on-incomplete', 'Exit with status 1 unless no manual, skipped, or unscanned test work remains')
  .option('--allow-nested-repos <list>', 'Allow edits in listed nested repository roots, or all')
  .action(async (paths: string[], flags: Flags) => {
    const opened = await openSession(sessionOptions(paths, flags))
    const dryRun = enabled(flags.dryRun)
    const nested = split(flags.allowNestedRepos)
    const allowNestedRepos = nested?.includes('all') ? true : nested
    const result = migrate(opened, { dryRun, allowNestedRepos, strictCompleteness: enabled(flags.strictCompleteness) })
    if (flags.json) print(JSON.stringify({ ...result, dryRun }, null, 2))
    else {
      for (const file of result.changed) print(`${dryRun ? 'Would update' : 'Updated'} ${relative(opened.project.root, file)}`)
      for (const skipped of result.skipped) {
        const location = skipped.code === 'git-boundary' ? ` (${relative(opened.project.root, skipped.repoRoot)})`
          : skipped.code === 'external-path' ? ` (${skipped.targetPath})` : ''
        print(`Skipped ${relative(opened.project.root, skipped.file)}${location} · ${skipped.reason}`)
      }
      for (const finding of result.manual) print(`${formatFileLine(finding, opened.project.root)} ${finding.name}. ${finding.reason} ${finding.suggestion}`)
      printDiagnostics(result.status, result.diagnostics, opened.project.root)
      if (dryRun) {
        print(`${result.changed.length} file(s), ${result.fixable.length} fixable, ${result.pending.length} pending, ${result.manual.length} manual, ${result.skipped.length} skipped.`)
      } else {
        print(`${result.changed.length} file(s), ${result.fixed.length} fixed, ${result.manual.length} manual, ${result.skipped.length} skipped.`)
      }
      printSourceScope(result.sourceScope)
      printTestScope(result.testScope)
      printCompleteness(result.completeness)
    }
    if (scanFailed(result.status, flags)) process.exitCode = 2
    else if (enabled(flags.failOnIncomplete) && incomplete(result.completeness)) process.exitCode = 1
  })

cli.command('audit', 'Inspect test and repository risks before migration')
  .option('--format <format>', 'Output format (text or json)')
  .option('--fail-on-findings', 'Exit with status 1 when risks are found')
  .action((flags: Flags) => {
    if (cli.args.length) throw new Error('audit does not accept positional paths. Use --root to select the project.')
    if (flags.format !== undefined && flags.format !== 'json' && flags.format !== 'text') {
      throw new Error('Invalid audit format. Expected text or json.')
    }
    const result = auditProject(sessionOptions([], flags, { requireIncludeTestsForTestRegistry: false }))
    if (flags.json || flags.format === 'json') print(JSON.stringify(result, null, 2))
    else {
      for (const [name, path] of Object.entries({ imports: result.sources.imports, components: result.sources.components })) {
        print(`${name} registry — ${path ? relative(result.root, path) : 'not loaded'}`)
      }
      if (result.testSources) {
        for (const [name, path] of Object.entries({ 'test imports': result.testSources.imports, 'test components': result.testSources.components })) {
          if (path) print(`${name} registry — ${relative(result.root, path)} (${result.testRegistrySource})`)
        }
      }
      for (const finding of result.findings) {
        print(`${formatFileLine(finding, result.root)} [${finding.kind}] ${finding.name}. ${finding.message}`)
      }
      const { testFiles, total, globalMocks, byKind } = result.summary
      print(`Audit — ${total} finding(s), ${testFiles} test file(s) scanned`)
      print(Object.entries(byKind).map(([kind, count]) => `${kind} ${count}`).join(', '))
      print(`Global mocks — ${globalMocks.calls} call(s) in ${globalMocks.files} file(s)`)
      if (globalMocks.symbols.length) print(globalMocks.symbols.map(({ name, calls }) => `${name} (${calls})`).join(', '))
      const { tests, nestedRepos, manualDecisions, directives, entries } = result.preflight
      if (tests.discovered) {
        print(`Test scope — ${tests.discovered} discovered, ${tests.included} covered by the migration scope, ${tests.skipped} skipped`)
        for (const file of tests.skippedFiles.slice(0, 20)) print(`  Uncovered test ${file}`)
        if (tests.skippedFiles.length > 20) print(`  … and ${tests.skippedFiles.length - 20} more`)
      }
      if (nestedRepos.length) {
        print(`Nested repositories — ${nestedRepos.length}`)
        for (const repo of nestedRepos) print(`  ${repo.path} · commit changes in that repository separately`)
      }
      if (manualDecisions.length) {
        print(`Preflight decisions — ${manualDecisions.length}`)
        for (const decision of manualDecisions) {
          print(`  ${decision.code}${decision.file ? ' ' + relative(result.root, decision.file) : ''} · ${decision.message} → ${decision.action}`)
        }
      }
      if (entries.discovered.length) {
        print(`Entries — ${entries.discovered.length} discovered`)
        for (const entry of entries.discovered) {
          const details = [entry.source, entry.styles.length ? `styles ${entry.styles.join(', ')}` : 'no UI styles']
          if (entry.uses.length) details.push(`use ${entry.uses.join(', ')}`)
          if (entry.components.length) details.push(`components ${entry.components.join(', ')}`)
          if (entry.directives.length) details.push(`directives ${entry.directives.join(', ')}`)
          print(`  ${relative(result.root, entry.file)} · ${details.join(' · ')}`)
        }
      }
      if (entries.gaps.length) {
        print(`Entry gaps — ${entries.gaps.length}`)
        for (const gap of entries.gaps) {
          print(`  ${gap.kind} ${gap.name} missing in ${gap.missing.map(file => relative(result.root, file)).join(', ')}`)
        }
      }
      if (directives.length) {
        print(`Directive strategy — ${directives.length}`)
        for (const directive of directives) {
          print(`  ${directive.name} ${directive.occurrences} occurrence(s) in ${directive.files} file(s)`
            + ` · prefer one application-level registration${directive.module ? ` (${directive.module})` : ''}`)
        }
      }
      if (result.configReferences.length) {
        print(`Config references — ${result.configReferences.length}`)
        for (const reference of result.configReferences) {
          print(`  ${relative(result.root, reference.file)} [${reference.kind}] → ${relative(result.root, reference.target)}`
            + ` · ${reference.manualReview ? 'manual review' : 'removable'}`)
        }
      }
      if (result.tasks.length) {
        print(`Agent tasks — ${result.tasks.length}`)
        for (const task of result.tasks) {
          const source = task.module ? ` (${task.module})`
            : task.sourceResolution === 'unresolved'
              ? ` (unresolved${task.candidates?.length ? ': ' + task.candidates.join(', ') : ''})` : ''
          const files = task.affectedFiles.map(file => relative(result.root, file))
          print(`  ${task.kind}${task.symbol ? ' ' + task.symbol : ''}${source}`
            + ` · ${files.slice(0, 2).join(', ')}${files.length > 2 ? ` +${files.length - 2}` : ''}`
            + ` · ${task.suggestedAction}`)
        }
      }
    }
    if (flags.failOnFindings && result.findings.length) process.exitCode = 1
  })

function lifecycleOptions(flags: Flags): VerificationOptions {
  if (cli.args.length) throw new Error('This command does not accept positional paths. Use --root to select the project.')
  const { mode: _mode, paths: _paths, report: _report, ...common } = sessionOptions([], { ...flags, includeTests: true })
  const capabilities = split(flags.capabilities)
  if (capabilities && (!capabilities.length || capabilities.some(value => !CAPABILITIES.includes(value as AutoImportCapability)))) {
    throw new Error(`Invalid capability list. Expected one or more of ${CAPABILITIES.join(', ')}.`)
  }
  const verifyCommands = flags.verifyCmd === undefined ? undefined : [flags.verifyCmd].flat().map(input => {
    const qualified = /^(build|typecheck|test|lint)=(.*)$/s.exec(input)
    const command = qualified ? qualified[2] : input
    if (!command.trim()) throw new Error('Expected a verification command.')
    return qualified ? { command, gates: [qualified[1] as VerificationGate] } : command
  })
  const nested = split(flags.allowNestedRepos)
  const allowNestedRepos = nested?.includes('all') ? true : nested
  return { ...common, categories: split(flags.category) as Category[] | undefined,
    capabilities: capabilities as AutoImportCapability[] | undefined, verifyCommands, allowNestedRepos,
    allowIncompleteVerification: enabled(flags.allowIncompleteVerification) }
}

function formatLifecycleJson<T extends MigrationPlan>(plan: T, detailed: boolean): T | Record<string, unknown> {
  if (detailed) return plan
  return {
    ...plan,
    plannedEdits: plan.plannedEdits.map(({ before: _before, after: _after, ...edit }) => ({
      ...edit,
      relativeFile: relative(plan.root, edit.file) || '.',
    })),
    plannedDeletions: plan.plannedDeletions.map(deletion => ({
      ...deletion,
      relativeFile: relative(plan.root, deletion.file) || '.',
    })),
  }
}

function printPlan(plan: MigrationPlan, verification?: IsolatedVerification) {
  const path = (file: string) => relative(plan.root, file) || '.'
  print(`Migration ${plan.status} · scan ${plan.scanStatus}`)
  if (plan.status === 'already-clean') print('No legacy auto-import infrastructure remains. Keep the project verification checks running.')
  print(`Target capabilities — ${plan.targetCapabilities.join(', ') || 'none'}`)
  print(`Detected capabilities — ${plan.detectedCapabilities.join(', ') || 'none'}`)
  print(`Findings — ${describeCounts(plan.findingsSummary)}`)
  printSourceScope(plan.sourceScope)
  printTestScope(plan.testScope)
  if (plan.preflight.nestedRepos.length) {
    print(`Nested repositories — ${plan.preflight.nestedRepos.length}`)
    for (const repo of plan.preflight.nestedRepos) print(`  ${repo.path} · commit changes in that repository separately`)
  }
  if (plan.preflight.manualDecisions.length) {
    print(`Preflight decisions — ${plan.preflight.manualDecisions.length}`)
    for (const decision of plan.preflight.manualDecisions) {
      print(`  ${decision.code}${decision.file ? ' ' + path(decision.file) : ''} · ${decision.message} → ${decision.action}`)
    }
  }
  for (const config of plan.configGraph.configs) print(`Config ${path(config.file)} (${config.kind})`)
  for (const usage of plan.configGraph.plugins) print(`Plugin ${usage.plugin} in ${path(usage.configFile)}`)
  for (const { usage, reasons } of plan.retainedPlugins) print(`Keep ${usage.plugin} in ${path(usage.configFile)} · ${reasons.join(' ')}`)
  for (const { usage, reasons } of plan.unresolvedPlugins) print(`Unresolved ${usage.plugin} in ${path(usage.configFile)} · ${reasons.join(' ')}`)
  for (const edit of plan.plannedEdits) print(edit.pending
    ? `Pending edit ${path(edit.file)} · ${edit.reason}` : `Edit ${path(edit.file)} · ${edit.reason}\n${edit.diff}`)
  for (const deletion of plan.plannedDeletions) print(`Delete ${path(deletion.file)} · ${deletion.reason}`)
  for (const [label, issues] of [['Blocker', plan.blockers], ['Manual review', plan.manualReview]] as const) {
    for (const issue of issues) {
      const extraFiles = issue.files && issue.files.length > 1 ? ` (+${issue.files.length - 1} more)` : ''
      print(`${label} ${issue.file ? path(issue.file) + extraFiles + ' · ' : ''}${issue.message}`)
      if (issue.reason !== issue.message) print(`  reason — ${issue.reason}`)
      print(`  owner ${issue.owner} · next — ${issue.nextStep}`)
    }
  }
  printDiagnostics(plan.scanStatus, plan.diagnostics, plan.root)
  const remaining = plan.projectExit.remainingCapabilities.length
    ? plan.projectExit.remainingCapabilities
    : plan.projectExit.remainingPlugins
  print(`Project exit — ${plan.projectExit.status}${remaining.length ? ` · remaining: ${remaining.join(', ')}` : ''}`)
  printCompleteness(plan.completeness)
  if (verification) {
    const sourceTag = 'commandSource' in verification && verification.commandSource ? ` [${verification.commandSource}]` : ''
    print(`Isolated verification ${verification.status}${sourceTag}${'reason' in verification ? ' · ' + verification.reason : ''}`)
    if (verification.missingGates?.length) print(`Missing verification gates — ${verification.missingGates.join(', ')}`)
    if (verification.verificationWaiver) print(`Verification waiver — ${verification.verificationWaiver.reason}`)
    if ('commands' in verification) for (const command of verification.commands) {
      print(`${command.passed ? 'Passed' : 'Failed'} ${command.command} (${command.durationMs} ms)`)
      if (!command.passed && command.stderr) print(command.stderr.trimEnd())
    }
  }
}

cli.command('plan', 'Plan capability-driven plugin removal')
  .option('--capabilities <list>', 'Comma-separated migration capabilities')
  .option('--allow-nested-repos <list>', 'Allow edits in listed nested repository roots, or all')
  .option('--fail-on-incomplete', 'Exit with status 1 unless the migration and project exit are complete')
  .option('--detailed', 'Include full before/after file payloads in JSON output')
  .action((flags: Flags) => {
    const result = planMigration(lifecycleOptions(flags))
    if (flags.json) print(JSON.stringify(formatLifecycleJson(result, enabled(flags.detailed)), null, 2))
    else printPlan(result)
    process.exitCode = lifecycleExitCode('plan', result, flags)
  })

cli.command('verify', 'Verify plugin removal in an isolated project copy')
  .option('--capabilities <list>', 'Comma-separated migration capabilities')
  .option('--verify-cmd <cmd>', 'Verification command, optionally prefixed by build=, typecheck=, test= or lint=. Repeat for more.')
  .option('--allow-incomplete-verification', 'Explicitly accept missing required verification gates')
  .option('--allow-nested-repos <list>', 'Allow edits in listed nested repository roots, or all')
  .option('--fail-on-incomplete', 'Exit with status 1 unless the migration and project exit are complete')
  .option('--detailed', 'Include full before/after file payloads in JSON output')
  .action((flags: Flags) => {
    const result = verifyMigration(lifecycleOptions(flags))
    if (flags.json) print(JSON.stringify(formatLifecycleJson(result, enabled(flags.detailed)), null, 2))
    else printPlan(result, result.isolatedVerification)
    process.exitCode = lifecycleExitCode('verify', result, flags)
  })

cli.command('finalize', 'Preview or apply safe migration cleanup')
  .option('--capabilities <list>', 'Comma-separated migration capabilities')
  .option('--verify-cmd <cmd>', 'Verification command, optionally prefixed by build=, typecheck=, test= or lint=. Repeat for more.')
  .option('--allow-incomplete-verification', 'Explicitly accept missing required verification gates')
  .option('--allow-nested-repos <list>', 'Allow edits in listed nested repository roots, or all')
  .option('--dry-run', 'Preview without making changes (default)')
  .option('--apply', 'Apply safe cleanup to the project')
  .option('--fail-on-incomplete', 'Exit with status 1 unless the migration and project exit are complete')
  .option('--detailed', 'Include full before/after file payloads in JSON output')
  .action((flags: Flags) => {
    const result = finalizeMigration({ ...lifecycleOptions(flags), apply: enabled(flags.apply), dryRun: enabled(flags.dryRun) })
    if (flags.json) print(JSON.stringify(formatLifecycleJson(result, enabled(flags.detailed)), null, 2))
    else {
      printPlan(result, result.isolatedVerification)
      if (result.dryRun) print('Dry run. No files written.')
      else if (result.applied) {
        print(`Applied ${result.appliedEdits.length} edit(s) and ${result.appliedDeletions.length} deletion(s). Apply state: ${result.applyState}.`)
        if (result.applyState === 'partial') {
          print(`Safe partial cleanup applied. Target 2 is not complete: ${result.manualReview.length} manual review item(s) remain. Resolve them and re-run finalize.`)
        } else if (result.projectExit.status !== 'completed') {
          const remaining = result.projectExit.remainingCapabilities.join(', ') || result.projectExit.remainingPlugins.join(', ') || 'untargeted work'
          print(`Selected capabilities reached exit, but project-wide Target 2 is not complete (remaining: ${remaining}).`)
        } else print('Target 2 reached for the project.')
      } else print('No changes applied.')
    }
    process.exitCode = lifecycleExitCode('finalize', result, flags)
  })

cli.help()
cli.version(pkg.version)

try {
  warnIfDistStale()
  // CAC consumes the next positional argument after a bare boolean flag.
  const argv = [...process.argv]
  const optionsEnd = argv.indexOf('--')
  for (let index = 2; index < (optionsEnd === -1 ? argv.length : optionsEnd); index++) {
    if (['--json', '--dry-run', '--apply', '--include-tests', '--share-test-registry', '--fail-on-findings', '--fail-on-incomplete',
      '--report-unknown-components', '--strict-completeness', '--detailed', '--allow-incomplete-verification'].includes(argv[index])) argv[index] += '=true'
  }
  cli.parse(argv, { run: false })
  if (cli.matchedCommand) await cli.runMatchedCommand()
  else if (!cli.options.help && !cli.options.version) {
    if (cli.args.length) throw new Error(`Unknown command "${cli.args[0]}". Use --help to list commands.`)
    cli.outputHelp()
  }
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
  process.exitCode = 2
}
