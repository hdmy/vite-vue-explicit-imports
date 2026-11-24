import { spawnSync } from 'node:child_process'
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { parseSync } from 'oxc-parser'
import { walk } from 'oxc-walker'
import { stringValue } from './config-ast'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'pathe'
import type { ConfigDependencyGraph } from './config-graph'
import { isFile, readJsonc } from './project'

export interface CleanupSnapshot { before: Buffer; after?: string; mode: number }

export interface VerificationCommandResult {
  command: string
  exitCode: number | null
  stdout: string
  stderr: string
  durationMs: number
  passed: boolean
}

export interface VerificationCoverage {
  typecheck: boolean
  lint: boolean
  test: boolean
  build: boolean
}
export type VerificationGate = keyof VerificationCoverage
export type VerificationCommand = string | { command: string; gates: VerificationGate[] }
export interface DiscoveredVerificationPlan {
  commands: string[]
  coverage: VerificationCoverage
}

export type IsolatedVerification = (
  | { status: 'skipped' | 'unverified'; reason: string }
  | { status: 'passed'; commands: VerificationCommandResult[] }
  | { status: 'failed'; reason: string; commands: VerificationCommandResult[] }
) & {
  commandSource?: 'explicit' | 'discovered'
  coverage?: VerificationCoverage
  missingGates?: VerificationGate[]
  verificationWaiver?: { missingGates: VerificationGate[]; reason: string }
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}

function assertSnapshot(root: string, file: string, snapshot: CleanupSnapshot) {
  if (!isInside(root, file) || !lstatSync(file).isFile() || !isInside(realpathSync(root), realpathSync(file))
    || !readFileSync(file).equals(snapshot.before)) throw new Error(`File changed since planning: ${file}`)
}

export function applyCleanup(root: string, snapshots: Map<string, CleanupSnapshot>): string[] {
  const leftovers: string[] = []
  const transaction: { file: string; directory: string; snapshot: CleanupSnapshot; moved: boolean; preserve: boolean }[] = []
  try {
    for (const [file, snapshot] of snapshots) {
      assertSnapshot(root, file, snapshot)
      const directory = mkdtempSync(join(dirname(file), '.explicit-imports-'))
      transaction.push({ file, directory, snapshot, moved: false, preserve: false })
      if (snapshot.after !== undefined) {
        const next = join(directory, 'next')
        writeFileSync(next, snapshot.after, { mode: snapshot.mode })
        chmodSync(next, snapshot.mode)
      }
    }
    for (const entry of transaction) {
      assertSnapshot(root, entry.file, entry.snapshot)
      renameSync(entry.file, join(entry.directory, 'original'))
      entry.moved = true
      if (entry.snapshot.after !== undefined) renameSync(join(entry.directory, 'next'), entry.file)
    }
  } catch (error) {
    const restoreErrors: string[] = []
    for (const entry of transaction.reverse()) {
      if (!entry.moved) continue
      try {
        renameSync(join(entry.directory, 'original'), entry.file)
      } catch (restoreError) {
        entry.preserve = true
        restoreErrors.push(`${entry.directory}: ${String(restoreError)}`)
      }
    }
    if (restoreErrors.length) throw new Error(`${String(error)}. Backups retained: ${restoreErrors.join('; ')}`)
    throw error
  } finally {
    for (const entry of transaction) {
      if (!entry.preserve) {
        try { rmSync(entry.directory, { recursive: true, force: true }) } catch {
          leftovers.push(entry.directory)
        }
      }
    }
  }
  return leftovers
}

const skip = new Set(['node_modules', '.git', 'dist', '.explicit-imports-report.json'])
const generatedCaches = new Set(['.vite', '.vite-temp', '.cache'])

function linkDependencies(source: string, destination: string) {
  if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) return
  // Keep dependency resolution intact while Vite writes local cache directories.
  mkdirSync(destination, { recursive: true })
  for (const name of readdirSync(source)) {
    if (!generatedCaches.has(name)) symlinkSync(join(source, name), join(destination, name))
  }
}

function prepareCopy(graph: ConfigDependencyGraph, temporary: string) {
  const { root, workspaceRoot } = graph
  if (graph.configs.some(config => !isInside(root, config.file) || (existsSync(config.file)
    && !isInside(realpathSync(root), realpathSync(config.file))))) throw new Error('A shared configuration is outside the project root.')
  if (graph.manualReview.some(item => item.code === 'external-config' && item.reason.startsWith('TypeScript config dependency'))) {
    throw new Error('An external or unresolved TypeScript configuration cannot be copied reliably.')
  }
  if (graph.generatedFiles.some(file => file.generators.length && !isInside(root, file.path))) {
    throw new Error('A plugin may write generated output outside the project root.')
  }
  for (const config of graph.configs) {
    if (!existsSync(config.file)) continue
    const parsed = parseSync(config.file, readFileSync(config.file, 'utf8'))
    walk(parsed.program, { enter(node) {
      const value = stringValue(node)
      if (value && isAbsolute(value) && isInside(root, value)) {
        throw new Error(`Configuration uses an absolute path into the original project: ${relative(root, config.file)}.`)
      }
    } })
  }
  const workspace = workspaceRoot ?? root
  const destination = resolve(temporary, 'workspace', relative(workspace, root))
  const links: { path: string; target: string }[] = []
  const dependencyDirs: string[] = []
  cpSync(root, destination, { recursive: true, filter(source) {
    if (source === root) return true
    if (skip.has(basename(source))) {
      if (basename(source) === 'node_modules' && dirname(source) !== root) dependencyDirs.push(source)
      return false
    }
    const stat = lstatSync(source)
    if (stat.isSymbolicLink()) {
      const target = resolve(dirname(source), readlinkSync(source))
      if (!isInside(root, target) || !isInside(realpathSync(root), realpathSync(target))
        || relative(root, target).split('/').some(segment => skip.has(segment))) {
        throw new Error(`Cannot isolate symbolic link ${relative(root, source)}.`)
      }
      links.push({ path: relative(root, source), target: relative(root, target) })
      return false
    }
    if (!stat.isFile() && !stat.isDirectory()) throw new Error(`Unsupported project entry ${relative(root, source)}.`)
    return true
  } })
  for (const { path, target } of links) {
    const link = resolve(destination, path)
    symlinkSync(relative(dirname(link), resolve(destination, target)), link)
  }
  const installed = dependencyDirs.map(source => [source, join(destination, relative(root, source))] as const)
  for (let source = root, copy = destination; ; source = dirname(source), copy = dirname(copy)) {
    if (source !== root) for (const name of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
      const path = join(source, name)
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) cpSync(path, join(copy, name))
    }
    installed.push([join(source, 'node_modules'), join(copy, 'node_modules')])
    if (source === workspace) break
  }
  return { cwd: destination, linkInstalledDependencies() {
    for (const [source, target] of installed) linkDependencies(source, target)
  } }
}

const lockfileNames = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb']

export function governingLockfiles(root: string, workspaceRoot = root): string[] {
  const files: string[] = []
  for (let dir = root; ; dir = dirname(dir)) {
    for (const name of lockfileNames) {
      const file = join(dir, name)
      if (lstatSync(file, { throwIfNoEntry: false })) files.push(file)
    }
    if (dir === workspaceRoot || dirname(dir) === dir) return files
  }
}

type LockfileRefresh = {
  path: string
  snapshot: CleanupSnapshot
  onRefreshed: (contents: string) => void
  onFailure: (reason: string) => void
}

function refreshPnpmLockfile(cwd: string, file: string, snapshot: CleanupSnapshot): string {
  assertSnapshot(cwd, file, snapshot)
  const workingDirectory = realpathSync(cwd)
  for (const freeze of ['--no-frozen-lockfile', '--frozen-lockfile']) {
    const result = spawnSync('pnpm', [
      'install', '--lockfile-only', '--ignore-scripts', '--offline', freeze, '--lockfile-dir', realpathSync(dirname(file)),
      '--config.manage-package-manager-versions=false',
    ], {
      cwd: workingDirectory, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, CI: 'true', PWD: workingDirectory, INIT_CWD: workingDirectory },
    })
    if (result.status !== 0 || result.error) {
      throw new Error('Offline pnpm lockfile refresh or frozen consistency check failed.')
    }
  }
  const refreshed = readFileSync(file, 'utf8')
  if (!/^lockfileVersion:/m.test(refreshed)) throw new Error('pnpm did not produce a valid lockfile.')
  return refreshed
}

function packageRunner(root: string, workspaceRoot?: string): string {
  const manifest = join(root, 'package.json')
  if (isFile(manifest)) {
    try {
      const pkg = readJsonc<{ packageManager?: string }>(manifest)
      if (typeof pkg.packageManager === 'string') {
        if (pkg.packageManager.startsWith('pnpm@')) return 'pnpm run'
        if (pkg.packageManager.startsWith('yarn@')) return 'yarn'
        if (pkg.packageManager.startsWith('bun@')) return 'bun run'
        if (pkg.packageManager.startsWith('npm@')) return 'npm run'
      }
    } catch { /* ignore */ }
  }
  const stop = workspaceRoot ?? root
  for (let dir = root; ; dir = dirname(dir)) {
    if (isFile(join(dir, 'pnpm-lock.yaml')) || isFile(join(dir, 'pnpm-workspace.yaml'))) return 'pnpm run'
    if (isFile(join(dir, 'yarn.lock'))) return 'yarn'
    if (isFile(join(dir, 'bun.lock')) || isFile(join(dir, 'bun.lockb'))) return 'bun run'
    if (isFile(join(dir, 'package-lock.json'))) return 'npm run'
    if (dir === stop || dirname(dir) === dir) break
  }
  return 'npm run'
}

function isMutatingOrInteractiveScript(command: string): boolean {
  return /(?:^|\s)(?:--fix|--write|--watch|-w|--ui|--open|--serve)(?=\s|$|=)/.test(command)
    || /\b(?:playwright|cypress|vite\s+dev|vite\s+preview|nuxt\s+dev)\b/.test(command)
}

function isWatchVitestScript(command: string): boolean {
  return /\bvitest\b/.test(command) && !/\bvitest\s+(?:run|bench|typecheck)\b/.test(command) && !/(?:^|\s)--run(?=\s|$)/.test(command)
}

const verificationScripts = {
  typecheck: ['typecheck', 'type-check', 'check:types', 'tsc'],
  lint: ['lintcheck', 'lint:check', 'check:lint', 'lint'],
  test: ['test:unit', 'test:run', 'test'],
  build: ['build', 'build:web', 'build:app'],
}
const verificationGates = Object.keys(verificationScripts) as VerificationGate[]

export function discoverVerificationPlan(root: string, workspaceRoot?: string): DiscoveredVerificationPlan {
  const commands: string[] = []
  const coverage: VerificationCoverage = { typecheck: false, lint: false, test: false, build: false }
  const manifest = join(root, 'package.json')
  if (!isFile(manifest)) return { commands, coverage }
  let scripts: Record<string, unknown> | undefined
  try {
    scripts = readJsonc<{ scripts?: Record<string, unknown> }>(manifest).scripts
  } catch {
    return { commands, coverage }
  }
  if (!scripts || typeof scripts !== 'object') return { commands, coverage }
  const runner = packageRunner(root, workspaceRoot)
  for (const gate of verificationGates) {
    const script = verificationScripts[gate].find(name => {
      const value = scripts[name]
      return typeof value === 'string' && !!value.trim() && !isMutatingOrInteractiveScript(value)
        && (gate !== 'test' || !isWatchVitestScript(value))
    })
    if (!script) continue
    coverage[gate] = true
    commands.push(`${runner} ${script}`)
  }
  return { commands, coverage }
}

export function discoverVerificationCommands(root: string, workspaceRoot?: string): string[] {
  return discoverVerificationPlan(root, workspaceRoot).commands
}

export function inspectVerificationCoverage(root: string, inputs: VerificationCommand[]): VerificationCoverage {
  let scripts: Record<string, unknown> | undefined
  const manifest = join(root, 'package.json')
  if (isFile(manifest)) scripts = readJsonc<{ scripts?: Record<string, unknown> }>(manifest).scripts
  const prefix = /^(?:(?:npm|pnpm|yarn|bun)\s+exec\s+(?:--\s+)?|npx\s+|node\s+(?=[^\s]*\/))?(?:[^\s]+\/)?/
  const tools = {
    typecheck: /^(?:vue-tsc|tsc)(?:\.m?js)?\s+[^;&|]*--noEmit\b/,
    lint: /^(?:eslint|oxlint|biome\s+lint)(?:\.m?js)?(?:\s|$)/,
    test: /^(?:vitest|jest|mocha|playwright\s+test|node\s+--test)(?:\.m?js)?(?:\s|$)/,
    build: /^(?:(?:vite|nuxt|next)(?:\.m?js)?\s+build|tsdown|webpack|rollup)(?:\s|$)/,
  }
  const coverage: VerificationCoverage = { typecheck: false, lint: false, test: false, build: false }
  const seen = new Set<string>()
  function inspect(command: string) {
    for (const match of command.matchAll(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^'";&|])+/g)) {
      const segment = match[0].trim()
      const name = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:-]+)/.exec(segment)?.[1]
      const script = name && scripts?.[name]
      if (name && typeof script === 'string' && !seen.has(name)) {
        seen.add(name)
        inspect(script)
      }
      const direct = segment.replace(prefix, '')
      for (const gate of verificationGates) if (tools[gate].test(direct)) coverage[gate] = true
    }
  }
  for (const input of inputs) {
    if (typeof input !== 'string') {
      for (const gate of input.gates) {
        if (!verificationGates.includes(gate)) throw new Error(`Unknown verification gate: ${gate}.`)
        coverage[gate] = true
      }
    }
    inspect(typeof input === 'string' ? input : input.command)
  }
  return coverage
}

export interface VerifyInCopyOptions {
  commandSource?: 'explicit' | 'discovered'
  lockfile?: LockfileRefresh
  assertAfterCleanup?: (cwd: string) => string[]
  assertAfterCommands?: (cwd: string) => string[]
}

export function verifyInCopy(
  graph: ConfigDependencyGraph, snapshots: Map<string, CleanupSnapshot>, commands: string[],
  options: VerifyInCopyOptions = {},
): IsolatedVerification {
  let temporary: string | undefined
  try {
    temporary = mkdtempSync(join(tmpdir(), 'explicit-imports-'))
    const { cwd, linkInstalledDependencies } = prepareCopy(graph, temporary)
    applyCleanup(cwd, new Map([...snapshots].map(([file, snapshot]) => [resolve(cwd, relative(graph.root, file)), snapshot])))
    const lockfile = options.lockfile
    const lockPath = lockfile && resolve(cwd, lockfile.path)
    let refreshed: string | undefined
    if (lockfile && lockPath) {
      // Run pnpm before exposing any installed dependency symlinks from the original project.
      try { refreshed = refreshPnpmLockfile(cwd, lockPath, lockfile.snapshot) } catch (error) {
        lockfile.onFailure(error instanceof Error ? error.message : String(error))
      }
    }
    linkInstalledDependencies()
    const preErrors = options.assertAfterCleanup?.(cwd) ?? []
    if (preErrors.length) {
      return { status: 'failed', reason: preErrors.join(' '), commands: [], commandSource: options.commandSource }
    }
    const results: VerificationCommandResult[] = []
    for (const command of commands) {
      const started = performance.now()
      const result = spawnSync(command, { cwd, shell: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, PWD: cwd, INIT_CWD: cwd } })
      const passed = result.status === 0 && !result.error
      results.push({
        command, exitCode: result.status, stdout: result.stdout ?? '',
        stderr: [result.stderr, result.error?.message].filter(Boolean).join('\n'),
        durationMs: Math.round(performance.now() - started), passed,
      })
    }
    if (results.some(item => !item.passed)) {
      return { status: 'failed', reason: 'One or more isolated verification commands failed.', commands: results, commandSource: options.commandSource }
    }
    const postErrors = options.assertAfterCommands?.(cwd) ?? []
    if (postErrors.length) {
      return { status: 'failed', reason: postErrors.join(' '), commands: results, commandSource: options.commandSource }
    }
    if (lockPath && refreshed !== undefined && lockfile) {
      if (!lstatSync(lockPath, { throwIfNoEntry: false })?.isFile()
        || !isInside(realpathSync(cwd), realpathSync(lockPath)) || readFileSync(lockPath, 'utf8') !== refreshed) {
        lockfile.onFailure('Verification commands changed the refreshed lockfile.')
      } else lockfile.onRefreshed(refreshed)
    }
    return { status: 'passed', commands: results, commandSource: options.commandSource }
  } catch (error) {
    return { status: 'unverified', reason: error instanceof Error ? error.message : String(error) }
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true })
  }
}

// Keep runtime config hooks and Vue plugin closures in the disposable project copy.
const probeVueOptions = String.raw`
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const [configFile] = process.argv.slice(1)
const require = createRequire(resolve(configFile))
const imported = await import(pathToFileURL(require.resolve('vite')).href)
const vite = typeof imported.resolveConfig === 'function' ? imported : imported.default
const configuration = await vite.resolveConfig({
  root: process.cwd(), configFile: resolve(configFile),
  ...(Number.parseInt(vite.version, 10) >= 6 && { configLoader: 'runner' }),
}, 'build')
const vue = configuration.plugins.find(plugin => plugin.name === 'vite:vue')
if (!vue?.api?.options) throw new Error('Vue plugin did not expose its compiler options.')
const predicate = vue.api.options.template?.compilerOptions?.isCustomElement
if (predicate !== undefined && typeof predicate !== 'function') throw new Error('Invalid isCustomElement predicate.')
const tags = JSON.parse(readFileSync(0, 'utf8'))
const matches = predicate ? tags.filter(tag => predicate(tag)) : []
process.stdout.write('\nEXPLICIT_IMPORTS_VUE_TAGS=' + JSON.stringify(matches) + '\n')
`

export function probeVueCustomElements(graph: ConfigDependencyGraph, files: string[], tags: string[]): Map<string, Set<string>> {
  const matches = new Map<string, Set<string>>()
  let temporary: string | undefined
  try {
    temporary = mkdtempSync(join(tmpdir(), 'explicit-imports-vue-'))
    const { cwd, linkInstalledDependencies } = prepareCopy(graph, temporary)
    linkInstalledDependencies()
    for (const file of files) {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', probeVueOptions, relative(graph.root, file)], {
        cwd, input: JSON.stringify(tags), encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024,
        env: { ...process.env, PWD: cwd, INIT_CWD: cwd },
      })
      const output = result.stdout?.split('\n').reverse().find(line => line.startsWith('EXPLICIT_IMPORTS_VUE_TAGS='))
      if (result.status !== 0 || !output) continue
      const selected: unknown = JSON.parse(output.slice('EXPLICIT_IMPORTS_VUE_TAGS='.length))
      if (Array.isArray(selected) && selected.every(tag => typeof tag === 'string' && tags.includes(tag))) {
        matches.set(file, new Set(selected))
      }
    }
  } catch {
    // A missing answer is reported as an incomplete source scan by the caller.
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true })
  }
  return matches
}
