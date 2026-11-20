#!/usr/bin/env node
import { cac } from 'cac'
import { relative } from 'pathe'
import pkg from '../package.json'
import { auditProject } from './audit'
import { countFindings, formatFileLine } from './report'
import { check, migrate, openSession } from './run'
import type { SessionOptions } from './run'
import { CATEGORIES } from './types'
import type { Category, Mode } from './types'

interface Flags {
  root?: string
  config?: string
  category?: string | string[]
  importsDts?: string
  componentsDts?: string
  unimportItems?: string
  ignoreImports?: string | string[]
  ignoreComponents?: string | string[]
  ignoreDirectives?: string | string[]
  externalStyles?: string | string[]
  exclude?: string | string[]
  report?: boolean | string
  json?: boolean
  dryRun?: boolean
  includeTests?: boolean
  format?: string
  failOnFindings?: boolean
}

const cli = cac('vite-vue-explicit-imports')
const split = (value?: string | string[]) => value === undefined
  ? undefined
  : [value].flat().flatMap(item => item.split(',')).map(item => item.trim()).filter(Boolean)
const print = (line: string) => process.stdout.write(line + '\n')

cli.option('--root <dir>', 'Project root')
  .option('--config <file>', 'Vite config file relative to root')
  .option('--category <list>', 'Comma-separated categories: imports, components, directives')
  .option('--imports-dts <file>', 'Auto-import declarations')
  .option('--components-dts <file>', 'Component and directive declarations')
  .option('--unimport-items <file>', 'Unimport registry dump')
  .option('--ignore-imports <list>', 'Comma-separated global import names')
  .option('--ignore-components <list>', 'Comma-separated component names')
  .option('--ignore-directives <list>', 'Comma-separated directive names')
  .option('--external-styles <list>', 'UI packages with styles provided separately in every entry point')
  .option('--include-tests', 'Include test files under project source directories')
  .option('--exclude <list>', 'Comma-separated glob exclusions')
  .option('--report <path>', 'Write the check report to this path')
  .option('--no-report', 'Disable the check report', { default: '' })
  .option('--json', 'Print machine-readable JSON')

function sessionOptions(paths: string[], flags: Flags): SessionOptions {
  const categories = split(flags.category)
  let mode: Partial<Record<Category, Mode>> | undefined
  if (categories) {
    if (!categories.length || categories.some(category => !CATEGORIES.includes(category as Category))) {
      throw new Error(`Invalid category list. Expected one or more of ${CATEGORIES.join(', ')}.`)
    }
    mode = Object.fromEntries(CATEGORIES.map(category => [category, categories.includes(category) ? 'warn' : 'off']))
  }
  return {
    root: flags.root, config: flags.config, mode, paths, includeTests: flags.includeTests,
    importsDts: flags.importsDts, componentsDts: flags.componentsDts, unimportItems: flags.unimportItems,
    ignoreImports: split(flags.ignoreImports), ignoreComponents: split(flags.ignoreComponents),
    ignoreDirectives: split(flags.ignoreDirectives), externalStyles: split(flags.externalStyles),
    exclude: split(flags.exclude), report: flags.report === '' ? undefined : flags.report,
  }
}

async function session(paths: string[], flags: Flags) {
  const result = await openSession(sessionOptions(paths, flags))
  if (result.configError) process.stderr.write(`Vite config aliases unavailable. Using project aliases. ${result.configError}\n`)
  return result
}

function describeCounts(counts: ReturnType<typeof countFindings>): string {
  return `${counts.total} total, ${CATEGORIES.map(category => `${counts[category]} ${category}`).join(', ')}`
}

cli.command('check [...paths]', 'Find usages that still rely on auto-imports')
  .action(async (paths: string[], flags: Flags) => {
    const opened = await session(paths, flags)
    const { report, reportFile, summary } = check(opened)
    if (flags.json) print(JSON.stringify({ ...report, reportFile, summary }, null, 2))
    else {
      for (const finding of report.findings) {
        print(`${formatFileLine(finding, opened.project.root)} [${finding.category}] ${finding.name}. ${finding.suggestion}${finding.reason ? ` (${finding.reason})` : ''}`)
      }
      print(`Findings — ${describeCounts(summary)}`)
      for (const [directory, counts] of Object.entries(summary.directories)) print(`  ${directory} — ${describeCounts(counts)}`)
      if (reportFile) print(`Report written to ${relative(opened.project.root, reportFile)}`)
    }
    process.exitCode = report.findings.length ? 1 : 0
  })

cli.command('migrate [...paths]', 'Insert explicit imports and report manual work')
  .option('--dry-run', 'Preview changes without writing files')
  .action(async (paths: string[], flags: Flags) => {
    const opened = await session(paths, flags)
    const result = migrate(opened, { dryRun: flags.dryRun })
    if (flags.json) print(JSON.stringify({ ...result, dryRun: !!flags.dryRun }, null, 2))
    else {
      for (const file of result.changed) print(`${flags.dryRun ? 'Would update' : 'Updated'} ${relative(opened.project.root, file)}`)
      for (const finding of result.manual) print(`${formatFileLine(finding, opened.project.root)} ${finding.name}. ${finding.reason} ${finding.suggestion}`)
      print(`${result.changed.length} file(s), ${result.fixed.length} ${flags.dryRun ? 'fixable' : 'fixed'}, ${result.manual.length} manual.`)
    }
  })

cli.command('audit', 'Inspect test and repository risks before migration')
  .option('--format <format>', 'Output format (text or json)')
  .option('--fail-on-findings', 'Exit with status 1 when risks are found')
  .action((flags: Flags) => {
    if (cli.args.length) throw new Error('audit does not accept positional paths. Use --root to select the project.')
    if (flags.format !== undefined && flags.format !== 'json' && flags.format !== 'text') {
      throw new Error('Invalid audit format. Expected text or json.')
    }
    const result = auditProject(sessionOptions([], flags))
    if (flags.json || flags.format === 'json') print(JSON.stringify(result, null, 2))
    else {
      for (const [name, path] of Object.entries({ imports: result.sources.imports, components: result.sources.components })) {
        print(`${name} registry — ${path ? relative(result.root, path) : 'not loaded'}`)
      }
      for (const finding of result.findings) {
        print(`${formatFileLine(finding, result.root)} [${finding.kind}] ${finding.name}. ${finding.message}`)
      }
      const { testFiles, total, globalMocks, byKind } = result.summary
      print(`Audit — ${total} finding(s), ${testFiles} test file(s) scanned`)
      print(Object.entries(byKind).map(([kind, count]) => `${kind} ${count}`).join(', '))
      print(`Global mocks — ${globalMocks.calls} call(s) in ${globalMocks.files} file(s)`)
      if (globalMocks.symbols.length) print(globalMocks.symbols.map(({ name, calls }) => `${name} (${calls})`).join(', '))
    }
    if (flags.failOnFindings && result.findings.length) process.exitCode = 1
  })

cli.help()
cli.version(pkg.version)

try {
  // CAC consumes the next positional argument after a bare boolean flag.
  const argv = [...process.argv]
  const optionsEnd = argv.indexOf('--')
  for (let index = 2; index < (optionsEnd === -1 ? argv.length : optionsEnd); index++) {
    if (['--json', '--dry-run', '--include-tests', '--fail-on-findings'].includes(argv[index])) argv[index] += '=true'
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
