import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'pathe'
import picomatch from 'picomatch'
import { globSync } from 'tinyglobby'
import { GENERATED_EXCLUDE, isFile } from './project'
import type { Project } from './project'

export interface NestedGitRepo {
  root: string
  file: string
  line: number
}

export type WriteBoundaryCheck =
  | { allowed: true; physical: string }
  | { allowed: false; code: 'git-boundary'; repoRoot: string; reason: string }
  | { allowed: false; code: 'external-path'; targetPath: string; reason: string }
  | { allowed: false; code: 'unreadable-path'; reason: string; detail: string }

export function insidePath(base: string, target: string): boolean {
  const suffix = relative(base, target)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('../')
}

export function findNestedGitRepos(project: Project, files = project.sourceFiles(), options: { allRoot?: boolean } = {}): NestedGitRepo[] {
  const repositories = new Map<string, NestedGitRepo>()
  const generated = picomatch(GENERATED_EXCLUDE, { dot: true })
  const sourceDirs = options.allRoot || (project.options.includeTests && !project.options.srcDirs) ? ['.'] : project.srcDirs
  const add = (path: string, file: string, line: number) => {
    if (path === project.root || repositories.has(path) || !insidePath(project.root, path)
      || !sourceDirs.some(dir => insidePath(resolve(project.root, dir), path) || insidePath(path, resolve(project.root, dir)))
      || generated(relative(project.root, path) + '/')) return
    repositories.set(path, { root: path, file, line })
  }
  const modules = resolve(project.root, '.gitmodules')
  if (isFile(modules)) {
    let submodule = false
    readFileSync(modules, 'utf8').split(/\r?\n/).forEach((line, index) => {
      if (/^\s*\[/.test(line)) submodule = /^\s*\[\s*submodule\s+"/i.test(line)
      const match = submodule && /^\s*path\s*=\s*(?:"([^"]+)"|([^;#]+))/i.exec(line)
      if (match) add(resolve(project.root, (match[1] ?? match[2]).trim()), modules, index + 1)
    })
  }
  for (const dir of sourceDirs) {
    const source = resolve(project.root, dir)
    for (let ancestor = source; ancestor !== project.root && insidePath(project.root, ancestor); ancestor = dirname(ancestor)) {
      const marker = resolve(ancestor, '.git')
      if (lstatSync(marker, { throwIfNoEntry: false })) add(ancestor, marker, 1)
    }
    for (const marker of globSync('**/.git', {
      cwd: source, absolute: true, dot: true, onlyFiles: false, followSymbolicLinks: false,
      ignore: GENERATED_EXCLUDE.filter(pattern => !pattern.includes('.git')),
    })) add(dirname(marker), marker, 1)
  }
  const physicalRoot = realpathSync(project.root)
  const visited = new Set<string>()
  for (const file of files) {
    let physical: string
    try { physical = realpathSync(file) } catch { continue }
    if (physical === resolve(physicalRoot, relative(project.root, file))) continue
    for (let directory = dirname(physical); !visited.has(directory) && !insidePath(directory, physicalRoot); directory = dirname(directory)) {
      visited.add(directory)
      const marker = resolve(directory, '.git')
      if (!repositories.has(directory) && lstatSync(marker, { throwIfNoEntry: false })) {
        repositories.set(directory, { root: directory, file: marker, line: 1 })
      }
    }
  }
  return [...repositories.values()].sort((a, b) => b.root.length - a.root.length || a.root.localeCompare(b.root))
}

export function createWriteBoundary(
  root: string,
  repositories: NestedGitRepo[],
  allowNestedRepos: boolean | string[] = false,
  options: { allowExternalNestedRepo?: boolean } = {},
) {
  const { allowExternalNestedRepo = true } = options
  const physicalRoot = realpathSync(root)
  const allowed = new Set(Array.isArray(allowNestedRepos) ? allowNestedRepos.flatMap(path => {
    const absolute = resolve(root, path)
    try { return [absolute, realpathSync(absolute)] } catch { return [absolute] }
  }) : [])
  const enclosing = (path: string) => repositories.find(repo => insidePath(repo.root, path))
  const isAllowed = (repo: NestedGitRepo) => {
    if (allowNestedRepos === true || allowed.has(repo.root)) return true
    try { return allowed.has(realpathSync(repo.root)) } catch { return false }
  }
  return {
    physicalRoot,
    check(file: string): WriteBoundaryCheck {
      let physical: string
      try {
        physical = realpathSync(file)
      } catch (error) {
        return {
          allowed: false, code: 'unreadable-path',
          reason: 'Could not resolve source file path before writing.',
          detail: error instanceof Error ? error.message : String(error),
        }
      }
      const lexical = enclosing(file)
      const resolved = physical === file ? undefined : enclosing(physical)
      const blocked = [resolved, lexical].find((repo): repo is NestedGitRepo => !!repo && !isAllowed(repo))
      if (blocked) {
        return {
          allowed: false, code: 'git-boundary', repoRoot: blocked.root,
          reason: 'Source belongs to a nested Git repository. Opt in by its repository root with --allow-nested-repos.',
        }
      }
      const outsideProject = !insidePath(root, file) || !insidePath(physicalRoot, physical)
      if (outsideProject && !(allowExternalNestedRepo && resolved && isAllowed(resolved))) {
        return {
          allowed: false, code: 'external-path', targetPath: physical,
          reason: 'Resolved source path is outside the project root.',
        }
      }
      return { allowed: true, physical }
    },
  }
}
