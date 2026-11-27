import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'pathe'
import { isFile, readJsonc } from './project'

export interface CleanupSnapshot {
  /** Original file bytes for existing files; omit when atomically creating a new file. */
  before?: Buffer
  after?: string
  mode: number
}

export type PackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm'

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}

function assertSnapshot(root: string, file: string, snapshot: CleanupSnapshot) {
  if (!isInside(root, file)) throw new Error(`File is outside project root: ${file}`)
  if (snapshot.before === undefined) {
    if (existsSync(file)) throw new Error(`File changed since planning: ${file}`)
    const parent = dirname(file)
    if (existsSync(parent) && !isInside(realpathSync(root), realpathSync(parent))) {
      throw new Error(`Target directory resolves outside project root: ${file}`)
    }
    return
  }
  if (!lstatSync(file).isFile() || !isInside(realpathSync(root), realpathSync(file))
    || !readFileSync(file).equals(snapshot.before)) throw new Error(`File changed since planning: ${file}`)
}

export function applyCleanup(root: string, snapshots: Map<string, CleanupSnapshot>): string[] {
  const leftovers: string[] = []
  const transaction: { file: string; directory: string; snapshot: CleanupSnapshot; moved: boolean; created: boolean; preserve: boolean }[] = []
  try {
    for (const [file, snapshot] of snapshots) {
      assertSnapshot(root, file, snapshot)
      const parent = dirname(file)
      if (snapshot.before === undefined && !existsSync(parent)) mkdirSync(parent, { recursive: true })
      const directory = mkdtempSync(join(parent, '.explicit-imports-'))
      transaction.push({ file, directory, snapshot, moved: false, created: false, preserve: false })
      if (snapshot.after !== undefined) {
        const next = join(directory, 'next')
        writeFileSync(next, snapshot.after, { mode: snapshot.mode })
        chmodSync(next, snapshot.mode)
      }
    }
    for (const entry of transaction) {
      assertSnapshot(root, entry.file, entry.snapshot)
      if (entry.snapshot.before === undefined) {
        if (entry.snapshot.after !== undefined) {
          renameSync(join(entry.directory, 'next'), entry.file)
          entry.created = true
        }
      } else {
        renameSync(entry.file, join(entry.directory, 'original'))
        entry.moved = true
        if (entry.snapshot.after !== undefined) renameSync(join(entry.directory, 'next'), entry.file)
      }
    }
  } catch (error) {
    const restoreErrors: string[] = []
    for (const entry of transaction.reverse()) {
      if (entry.created) {
        try {
          rmSync(entry.file, { force: true })
        } catch (restoreError) {
          restoreErrors.push(`${entry.file}: ${String(restoreError)}`)
        }
        continue
      }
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

function findNearestWorkspaceRoot(root: string): string | undefined {
  for (let dir = root; ; dir = dirname(dir)) {
    if (isFile(join(dir, 'pnpm-workspace.yaml'))) return dir
    const manifest = join(dir, 'package.json')
    if (isFile(manifest)) {
      try {
        const pkg = readJsonc<{ workspaces?: unknown }>(manifest)
        if (pkg.workspaces) return dir
      } catch { /* ignore */ }
    }
    if (dirname(dir) === dir) break
  }
  return undefined
}

export function detectPackageManager(root: string, workspaceRoot?: string): PackageManager {
  const stop = workspaceRoot ?? findNearestWorkspaceRoot(root) ?? root
  let sawPnpmWorkspace = false
  for (let dir = root; ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json')
    if (isFile(manifest)) {
      try {
        const pkg = readJsonc<{ packageManager?: string }>(manifest)
        if (typeof pkg.packageManager === 'string') {
          if (pkg.packageManager.startsWith('pnpm@')) return 'pnpm'
          if (pkg.packageManager.startsWith('yarn@')) return 'yarn'
          if (pkg.packageManager.startsWith('bun@')) return 'bun'
          if (pkg.packageManager.startsWith('npm@')) return 'npm'
        }
      } catch { /* ignore */ }
    }
    if (isFile(join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
    if (isFile(join(dir, 'yarn.lock'))) return 'yarn'
    if (isFile(join(dir, 'bun.lock')) || isFile(join(dir, 'bun.lockb'))) return 'bun'
    if (isFile(join(dir, 'package-lock.json')) || isFile(join(dir, 'npm-shrinkwrap.json'))) return 'npm'
    if (isFile(join(dir, 'pnpm-workspace.yaml'))) sawPnpmWorkspace = true
    if (dir === stop || dirname(dir) === dir) break
  }
  return sawPnpmWorkspace ? 'pnpm' : 'npm'
}

export function formatRemoveDependencyCommand(packageManager: PackageManager, packages: string[]): string {
  const unique = [...new Set(packages)].sort()
  if (packageManager === 'npm') return `npm uninstall ${unique.join(' ')}`
  return `${packageManager} remove ${unique.join(' ')}`
}

