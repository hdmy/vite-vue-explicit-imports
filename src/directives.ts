import { existsSync, readFileSync } from 'node:fs'
import { compileTemplate, parse } from '@vue/compiler-sfc'
import MagicString from 'magic-string'
import type { ImportDeclaration, Node, ObjectExpression, Program, Statement } from 'oxc-parser'
import { parseSync } from 'oxc-parser'
import { walk } from 'oxc-walker'
import { dirname, isAbsolute, join, relative, resolve } from 'pathe'
import picomatch from 'picomatch'
import { globSync } from 'tinyglobby'
import { propertyName, stringValue } from './config-ast'
import { findViteConfig, findVitestConfigs, isFile, Project, readJsonc } from './project'
import type { DirectiveEntry, Registry } from './registry'
import type { RegisteredDirectiveSource } from './router-evidence'
import { applicationEntryRecords, createAppEntries } from './style-evidence'

const STYLE_FREE_PACKAGES = new Set(['vue', 'vue-router'])

const pascalCase = (value: string) => value.replace(/(?:^|-)(\w)/g, (_, letter: string) => letter.toUpperCase())
const kebabCase = (value: string) => value.replace(/\B([A-Z])/g, '-$1').toLowerCase()
const normalizeDirectiveName = (name: string) => kebabCase(pascalCase(name.replace(/^v(?=[A-Z])/, '').replace(/^v-/, '')))

const packageRoot = (specifier: string) => specifier.startsWith('@')
  ? specifier.split('/').slice(0, 2).join('/')
  : specifier.split('/')[0]

export type GlobalDirectiveStrategy = 'already-global' | 'local-explicit' | 'global-registration' | 'local-fallback' | 'manual'

export interface DirectiveSourceEvidence {
  /** Normalized kebab-case directive name without `v-` prefix, e.g. `loading`. */
  name: string
  /** Module specifier to import from (package specifier or original relative specifier). */
  from: string
  /** Export name (`default` or named export such as `ElLoadingDirective`). */
  exportName: string
  /** Resolved local file path when the directive is defined inside the project. */
  filePath?: string
  /** Where the source evidence came from. */
  origin: 'registry' | 'app-registration'
  /** Optional resolver side-effect style package if known. */
  stylePackage?: string
  /** Set when the registry path could not be resolved safely. */
  unresolvedReason?: string
}

export interface DirectiveTestCoverage {
  status: 'covered' | 'not-applicable' | 'unconfirmed'
  setupFiles: string[]
  coveredDirectives: string[]
  note: string
}

export interface GlobalDirectivePlanItem {
  /** Normalized kebab-case directive name without `v-` prefix, e.g. `loading`. */
  name: string
  /** Template form, e.g. `v-loading`. */
  directive: string
  /** True when the user or Agent explicitly opted this directive into application-level global registration. */
  requestedGlobal: boolean
  strategy: GlobalDirectiveStrategy
  reason: string
  source?: DirectiveSourceEvidence
  /** Files with implicit template usage (no local binding and not yet covered globally). */
  implicitFiles: string[]
  implicitOccurrences: number
  /** Files that define or import a local directive binding for this name. */
  localBindingFiles: string[]
  /** Application entries discovered for this project. */
  entries: string[]
  /** Entries that already register this directive with a compatible source. */
  registeredEntries: string[]
  /** Entries that still need `app.directive(...)`. */
  missingEntries: string[]
  /** Entries that register this directive with a different/custom implementation. */
  conflictingEntries: string[]
  /** Entries whose `createApp` site could not be safely edited via AST. */
  uneditableEntries: string[]
  stylePackage?: string
  styleCovered: boolean
  testCoverage: DirectiveTestCoverage
  needsTypeDeclaration: boolean
}

export interface GlobalDirectiveAnalysis {
  entries: string[]
  testSetupFiles: string[]
  testCoveredDirectives: string[]
  directives: GlobalDirectivePlanItem[]
}

export interface PlannedDeclarationEdit {
  file: string
  existed: boolean
  content: string
  directives: string[]
}

function normalizedSpecifier(specifier: string, project: Project): string {
  const map: Record<string, string> = {
    'element-plus/es': 'element-plus',
    'ant-design-vue/es': 'ant-design-vue',
    ...project.options.packageSpecifiers,
  }
  return Object.hasOwn(map, specifier) ? map[specifier] : specifier
}

function sameDirectiveSource(
  project: Project,
  a: { from?: string; exportName?: string; filePath?: string; local?: boolean },
  b: { from?: string; exportName?: string; filePath?: string; local?: boolean },
): boolean {
  if (a.local || b.local) return false
  if (a.exportName && b.exportName && a.exportName !== b.exportName) return false
  if (a.filePath && b.filePath) return project.sameFile(a.filePath, b.filePath)
  if (a.filePath || b.filePath) return false
  if (!a.from || !b.from) return false
  return normalizedSpecifier(a.from, project) === normalizedSpecifier(b.from, project)
}

function stylePackageForEntry(entry: Pick<DirectiveEntry, 'from' | 'filePath'>, project: Project): string | undefined {
  if (entry.filePath) return undefined
  const root = packageRoot(entry.from)
  if (STYLE_FREE_PACKAGES.has(root)) return undefined
  return normalizedSpecifier(entry.from, project)
}

function discoverApplicationEntryFiles(project: Project, overrides?: ReadonlyMap<string, string>): string[] {
  const resolveImport = (from: string, specifier: string) => {
    const path = specifier.startsWith('/') && !isFile(specifier) ? resolve(project.root, '.' + specifier)
      : project.resolveLocal(specifier, dirname(from))
    return path && project.sourceModule(path)
  }
  const records = applicationEntryRecords(project.root, (specifier, html) => {
    const path = specifier.split(/[?#]/, 1)[0]
    if (!path || /^(?:\/\/|[\w+.-]+:)/.test(path)) return
    return resolveImport(html, path.startsWith('.') || path.startsWith('/') ? path : './' + path)
  })
  const files = new Set<string>()
  for (const record of records) {
    const primary = record.entry ?? record.files[0]
    if (primary && isFile(primary)) files.add(primary)
  }
  for (const file of createAppEntries(project.root, files, project.srcDirs, overrides)) {
    files.add(file)
  }
  return [...files].sort()
}

function collectObjectKeys(
  node: Node | null | undefined,
  localObjects: ReadonlyMap<string, ObjectExpression>,
  importedObjects: ReadonlyMap<string, { file: string; exportName: string }>,
  project: Project,
  visited = new Set<string>(),
): string[] {
  if (!node) return []
  while (node.type === 'ParenthesizedExpression' || node.type === 'TSAsExpression'
    || node.type === 'TSSatisfiesExpression' || node.type === 'TSNonNullExpression') {
    node = node.expression
  }
  if (node.type === 'ObjectExpression') {
    const state = new Map<string, boolean>()
    for (const prop of node.properties) {
      if (prop.type === 'Property') {
        const name = propertyName(prop)
        if (name) state.set(name, !isInvalidDirectiveValue(prop.value))
      } else if (prop.type === 'SpreadElement') {
        for (const key of collectObjectKeys(prop.argument, localObjects, importedObjects, project, visited)) {
          state.set(key, true)
        }
      }
    }
    return [...state.entries()].filter(([, valid]) => valid).map(([key]) => key)
  }
  if (node.type === 'Identifier') {
    const local = localObjects.get(node.name)
    if (local) return collectObjectKeys(local, localObjects, importedObjects, project, visited)
    const imported = importedObjects.get(node.name)
    if (imported) {
      const visitKey = `${imported.file}\0${imported.exportName}`
      if (visited.has(visitKey)) return []
      visited.add(visitKey)
      return extractExportedObjectKeys(imported.file, imported.exportName, project, visited)
    }
  }
  return []
}

function extractExportedObjectKeys(file: string, exportName: string, project: Project, visited: Set<string>): string[] {
  if (!isFile(file)) return []
  let source: string
  try { source = readFileSync(file, 'utf8') } catch { return [] }
  const parsed = parseSync(file, source)
  if (parsed.errors.length) return []
  const localObjects = new Map<string, ObjectExpression>()
  const importedObjects = new Map<string, { file: string; exportName: string }>()
  collectTopLevelObjects(file, parsed.program, project, localObjects, importedObjects)
  for (const stmt of parsed.program.body) {
    if (exportName === 'default' && stmt.type === 'ExportDefaultDeclaration') {
      return collectObjectKeys(stmt.declaration, localObjects, importedObjects, project, visited)
    }
    if (stmt.type === 'ExportNamedDeclaration' && !stmt.source) {
      if (stmt.declaration?.type === 'VariableDeclaration') {
        for (const decl of stmt.declaration.declarations) {
          if (decl.id.type === 'Identifier' && decl.id.name === exportName && decl.init) {
            return collectObjectKeys(decl.init, localObjects, importedObjects, project, visited)
          }
        }
      }
      for (const spec of stmt.specifiers) {
        const exported = spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value
        if (exported === exportName && spec.local.type === 'Identifier') {
          return collectObjectKeys(spec.local, localObjects, importedObjects, project, visited)
        }
      }
    }
  }
  return []
}

function collectTopLevelObjects(
  file: string,
  program: Program,
  project: Project,
  localObjects: Map<string, ObjectExpression>,
  importedObjects: Map<string, { file: string; exportName: string }>,
): void {
  for (const stmt of program.body) {
    if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
      const target = project.resolveLocal(stmt.source.value, dirname(file))
      const resolved = target && project.sourceModule(target)
      if (!resolved) continue
      for (const spec of stmt.specifiers) {
        if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
          const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
          importedObjects.set(spec.local.name, { file: resolved, exportName: imported })
        } else if (spec.type === 'ImportDefaultSpecifier') {
          importedObjects.set(spec.local.name, { file: resolved, exportName: 'default' })
        }
      }
    }
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (decl?.type === 'VariableDeclaration') {
      for (const item of decl.declarations) {
        if (item.id.type === 'Identifier' && item.init) {
          let init: Node = item.init
          while (init.type === 'ParenthesizedExpression' || init.type === 'TSAsExpression'
            || init.type === 'TSSatisfiesExpression' || init.type === 'TSNonNullExpression') {
            init = init.expression
          }
          if (init.type === 'ObjectExpression') localObjects.set(item.id.name, init)
        }
      }
    }
  }
}

interface VitestConfigCoverage {
  configFile: string
  setupFiles: string[]
  coveredDirectives: Set<string>
  confirmed: boolean
  reason?: string
}

function unwrapExpr(node: Node | null | undefined): Node | undefined {
  let current = node ?? undefined
  while (current && (current.type === 'ParenthesizedExpression' || current.type === 'TSAsExpression'
    || current.type === 'TSSatisfiesExpression' || current.type === 'TSNonNullExpression')) {
    current = current.expression
  }
  return current
}

/**
 * Returns true when an expression is provably not a valid Vue directive value
 * (e.g. `undefined`, `void 0`, `null`, or a primitive/template literal).
 */
function isInvalidDirectiveValue(node: Node | null | undefined): boolean {
  const expr = unwrapExpr(node)
  if (!expr) return true
  if (expr.type === 'Identifier' && expr.name === 'undefined') return true
  if (expr.type === 'UnaryExpression' && expr.operator === 'void') return true
  if (expr.type === 'Literal' || expr.type === 'TemplateLiteral') return true
  return false
}

function collectStaticObjectKeys(
  node: Node | null | undefined,
  localObjects: ReadonlyMap<string, ObjectExpression>,
  importedObjects: ReadonlyMap<string, { file: string; exportName: string }>,
  project: Project,
  isSelfDirectives?: (expr: Node) => boolean,
  visited = new Set<string>(),
): { keys: string[]; removedKeys: string[]; preservesSelf: boolean; dynamic: boolean } {
  const expr = unwrapExpr(node)
  if (!expr) return { keys: [], removedKeys: [], preservesSelf: false, dynamic: true }
  if (isSelfDirectives?.(expr)) return { keys: [], removedKeys: [], preservesSelf: true, dynamic: false }
  if (expr.type === 'LogicalExpression' && (expr.operator === '??' || expr.operator === '||')) {
    const left = unwrapExpr(expr.left)
    const right = unwrapExpr(expr.right)
    if (left && isSelfDirectives?.(left) && right?.type === 'ObjectExpression' && right.properties.length === 0) {
      return { keys: [], removedKeys: [], preservesSelf: true, dynamic: false }
    }
  }
  if (expr.type === 'ObjectExpression') {
    const state = new Map<string, boolean>()
    let preservesSelf = false
    for (const prop of expr.properties) {
      if (prop.type === 'Property') {
        const name = propertyName(prop)
        if (!name) return { keys: [], removedKeys: [], preservesSelf: false, dynamic: true }
        const normalized = normalizeDirectiveName(name)
        state.set(normalized, !isInvalidDirectiveValue(prop.value))
      } else if (prop.type === 'SpreadElement') {
        const spread = collectStaticObjectKeys(prop.argument, localObjects, importedObjects, project, isSelfDirectives, visited)
        if (spread.dynamic) return { keys: [], removedKeys: [], preservesSelf: false, dynamic: true }
        if (spread.preservesSelf) preservesSelf = true
        for (const key of spread.removedKeys) state.set(key, false)
        for (const key of spread.keys) state.set(key, true)
      }
    }
    const keys: string[] = []
    const removedKeys: string[] = []
    for (const [key, valid] of state) {
      if (valid) keys.push(key)
      else removedKeys.push(key)
    }
    return { keys, removedKeys, preservesSelf, dynamic: false }
  }
  if (expr.type === 'Identifier') {
    const local = localObjects.get(expr.name)
    if (local) return collectStaticObjectKeys(local, localObjects, importedObjects, project, undefined, visited)
    const imported = importedObjects.get(expr.name)
    if (imported) {
      const visitKey = `${imported.file}\0${imported.exportName}`
      if (visited.has(visitKey)) return { keys: [], removedKeys: [], preservesSelf: false, dynamic: true }
      visited.add(visitKey)
      const exported = extractExportedObjectKeys(imported.file, imported.exportName, project, visited)
      if (!exported.length) return { keys: [], removedKeys: [], preservesSelf: false, dynamic: true }
      return { keys: exported.map(normalizeDirectiveName), removedKeys: [], preservesSelf: false, dynamic: false }
    }
  }
  return { keys: [], removedKeys: [], preservesSelf: false, dynamic: true }
}

/**
 * Inspect top-level unconditional mutations of VTU `config.global.directives` in a setup file.
 * Rejects files with conditional/nested/function-scoped mutations or dynamic overwrites
 * (returns `undefined` -> `unconfirmed`) rather than guessing control flow.
 */
function applySetupFileDirectives(file: string, project: Project, covered: Set<string>): boolean {
  let source: string
  try { source = readFileSync(file, 'utf8') } catch { return false }
  const parsed = parseSync(file, source)
  if (parsed.errors.length) return false
  const localObjects = new Map<string, ObjectExpression>()
  const importedObjects = new Map<string, { file: string; exportName: string }>()
  collectTopLevelObjects(file, parsed.program, project, localObjects, importedObjects)
  const vtuConfigNames = new Set<string>()
  for (const stmt of parsed.program.body) {
    if (stmt.type === 'ImportDeclaration' && stmt.source.value === '@vue/test-utils' && stmt.importKind !== 'type') {
      for (const spec of stmt.specifiers) {
        if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
          const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
          if (imported === 'config') vtuConfigNames.add(spec.local.name)
        }
      }
    }
  }
  if (!vtuConfigNames.size) return true

  const isConfigGlobal = (expr: Node): boolean => {
    if (expr.type !== 'MemberExpression') return false
    const prop = expr.property
    const key = prop.type === 'Identifier' && !expr.computed ? prop.name : stringValue(prop)
    return key === 'global' && expr.object.type === 'Identifier' && vtuConfigNames.has(expr.object.name)
  }
  const isConfigGlobalDirectives = (expr: Node): boolean => {
    if (expr.type !== 'MemberExpression') return false
    const prop = expr.property
    const key = prop.type === 'Identifier' && !expr.computed ? prop.name : stringValue(prop)
    return key === 'directives' && isConfigGlobal(expr.object)
  }
  const isConfigDirectiveMutation = (node: Node): boolean => {
    if (node.type === 'AssignmentExpression') {
      return isConfigGlobal(node.left)
        || isConfigGlobalDirectives(node.left)
        || (node.left.type === 'MemberExpression' && isConfigGlobalDirectives(node.left.object))
    }
    if (node.type === 'UnaryExpression' && node.operator === 'delete') {
      return isConfigGlobalDirectives(node.argument)
        || (node.argument.type === 'MemberExpression' && isConfigGlobalDirectives(node.argument.object))
    }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
      && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Object'
      && node.callee.property.type === 'Identifier' && node.callee.property.name === 'assign'
      && node.arguments.length >= 2) {
      return isConfigGlobal(node.arguments[0]) || isConfigGlobalDirectives(node.arguments[0])
    }
    return false
  }

  // Reject any nested/conditional/function-scoped mutation of config.global(.directives).
  const topLevelExprs = new Set<Node>(
    parsed.program.body
      .filter((stmt): stmt is Extract<Statement, { type: 'ExpressionStatement' }> => stmt.type === 'ExpressionStatement')
      .map(stmt => stmt.expression),
  )
  let hasUnprovableMutation = false
  walk(parsed.program, {
    enter(node) {
      if (hasUnprovableMutation) return
      if (isConfigDirectiveMutation(node) && !topLevelExprs.has(node)) {
        hasUnprovableMutation = true
      }
    },
  })
  if (hasUnprovableMutation) return false

  // Evaluate only top-level ExpressionStatements in sequential order.
  for (const stmt of parsed.program.body) {
    if (stmt.type !== 'ExpressionStatement') continue
    const expr = stmt.expression
    if (expr.type === 'AssignmentExpression' && expr.operator === '=') {
      if (isConfigGlobal(expr.left)) {
        covered.clear()
        return false
      }
      if (isConfigGlobalDirectives(expr.left)) {
        const result = collectStaticObjectKeys(expr.right, localObjects, importedObjects, project, isConfigGlobalDirectives)
        if (result.dynamic) {
          covered.clear()
          return false
        }
        if (!result.preservesSelf) covered.clear()
        for (const key of result.removedKeys) covered.delete(key)
        for (const key of result.keys) covered.add(key)
        continue
      }
      if (expr.left.type === 'MemberExpression' && isConfigGlobalDirectives(expr.left.object)) {
        const prop = expr.left.property
        const key = prop.type === 'Identifier' && !expr.left.computed ? prop.name : stringValue(prop)
        if (!key) return false
        if (isInvalidDirectiveValue(expr.right)) {
          covered.delete(normalizeDirectiveName(key))
        } else {
          covered.add(normalizeDirectiveName(key))
        }
        continue
      }
    }
    if (expr.type === 'UnaryExpression' && expr.operator === 'delete') {
      if (isConfigGlobalDirectives(expr.argument)) {
        covered.clear()
        continue
      }
      if (expr.argument.type === 'MemberExpression' && isConfigGlobalDirectives(expr.argument.object)) {
        const prop = expr.argument.property
        const key = prop.type === 'Identifier' && !expr.argument.computed ? prop.name : stringValue(prop)
        if (!key) return false
        covered.delete(normalizeDirectiveName(key))
        continue
      }
    }
    if (expr.type === 'CallExpression' && expr.callee.type === 'MemberExpression'
      && expr.callee.object.type === 'Identifier' && expr.callee.object.name === 'Object'
      && expr.callee.property.type === 'Identifier' && expr.callee.property.name === 'assign'
      && expr.arguments.length >= 2) {
      if (isConfigGlobal(expr.arguments[0])) {
        covered.clear()
        return false
      }
      if (isConfigGlobalDirectives(expr.arguments[0])) {
        for (const arg of expr.arguments.slice(1)) {
          const result = collectStaticObjectKeys(arg, localObjects, importedObjects, project, isConfigGlobalDirectives)
          if (result.dynamic) return false
          for (const key of result.removedKeys) covered.delete(key)
          for (const key of result.keys) covered.add(key)
        }
      }
    }
  }
  return true
}

/**
 * Inspect directive coverage per Vitest configuration and intersect across all configs.
 * Never unions setupFiles across distinct Vitest environments; any unconfirmed config
 * (missing/dynamic setupFiles, projects/workspace, or parse error) blocks confirmation.
 */
function inspectTestSetupDirectives(project: Project): {
  setupFiles: string[]
  coveredDirectives: Set<string>
  unconfirmedConfigs: string[]
} {
  const vitestConfigs = findVitestConfigs(project.root)
  const viteConfig = findViteConfig(project.root)
  const configs: string[] = [...vitestConfigs]
  if (viteConfig && !configs.includes(viteConfig) && isFile(viteConfig)) {
    try {
      const source = readFileSync(viteConfig, 'utf8')
      const parsed = parseSync(viteConfig, source)
      if (!parsed.errors.length) {
        let hasTestBlock = false
        walk(parsed.program, {
          enter(node) {
            if (node.type === 'Property' && propertyName(node) === 'test') hasTestBlock = true
          },
        })
        if (hasTestBlock) configs.push(viteConfig)
      }
    } catch { /* ignore */ }
  }

  const allSetupFiles = new Set<string>()
  const perConfig: VitestConfigCoverage[] = []
  for (const config of configs) {
    if (!isFile(config)) continue
    let source: string
    try { source = readFileSync(config, 'utf8') } catch {
      perConfig.push({ configFile: config, setupFiles: [], coveredDirectives: new Set(), confirmed: false, reason: 'unreadable config' })
      continue
    }
    const parsed = parseSync(config, source)
    if (parsed.errors.length) {
      perConfig.push({ configFile: config, setupFiles: [], coveredDirectives: new Set(), confirmed: false, reason: 'unparseable config' })
      continue
    }
    const setupFiles: string[] = []
    let dynamicSetup = false
    let hasSubProjects = false
    let sawSetupProperty = false
    walk(parsed.program, {
      enter(node) {
        if (node.type !== 'Property') return
        const prop = propertyName(node)
        if (prop === 'projects' || prop === 'workspace') hasSubProjects = true
        if (prop !== 'setupFiles') return
        sawSetupProperty = true
        const addPath = (raw: string | undefined) => {
          if (!raw) { dynamicSetup = true; return }
          const candidate = isAbsolute(raw) ? raw : resolve(dirname(config), raw)
          const resolved = project.sourceModule(candidate) ?? (isFile(candidate) ? candidate : undefined)
          if (resolved) setupFiles.push(resolved)
          else dynamicSetup = true
        }
        if (node.value.type === 'ArrayExpression') {
          for (const elem of node.value.elements) {
            if (!elem) { dynamicSetup = true; continue }
            addPath(stringValue(elem))
          }
        } else {
          addPath(stringValue(node.value))
        }
      },
    })
    for (const file of setupFiles) allSetupFiles.add(file)
    if (hasSubProjects || dynamicSetup || !sawSetupProperty || !setupFiles.length) {
      perConfig.push({
        configFile: config,
        setupFiles,
        coveredDirectives: new Set(),
        confirmed: false,
        reason: hasSubProjects ? 'uses multi-project Vitest workspace'
          : dynamicSetup ? 'setupFiles is dynamic or unresolved'
            : 'no static setupFiles configured',
      })
      continue
    }
    const covered = new Set<string>()
    let setupConfirmed = true
    for (const file of setupFiles) {
      if (!applySetupFileDirectives(file, project, covered)) { setupConfirmed = false; break }
    }
    perConfig.push({
      configFile: config,
      setupFiles,
      coveredDirectives: setupConfirmed ? covered : new Set(),
      confirmed: setupConfirmed,
      ...(!setupConfirmed ? { reason: 'setupFile directive registration is conditional, overwritten, dynamic, or unparseable' } : {}),
    })
  }

  const unconfirmedConfigs = perConfig.filter(item => !item.confirmed).map(item => item.configFile)
  if (!perConfig.length || unconfirmedConfigs.length > 0) {
    return { setupFiles: [...allSetupFiles].sort(), coveredDirectives: new Set(), unconfirmedConfigs }
  }
  const [first, ...rest] = perConfig
  const intersected = new Set<string>(first.coveredDirectives)
  for (const config of rest) {
    for (const name of [...intersected]) {
      if (!config.coveredDirectives.has(name)) intersected.delete(name)
    }
  }
  return { setupFiles: [...allSetupFiles].sort(), coveredDirectives: intersected, unconfirmedConfigs }
}

interface VueFileDirectiveUsage {
  implicit: Map<string, number>
  local: Set<string>
}

function collectPatternBindings(pattern: Node | null | undefined, target: Set<string>): void {
  if (!pattern) return
  if (pattern.type === 'Identifier') target.add(pattern.name)
  else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'Property') collectPatternBindings(prop.value, target)
      else if (prop.type === 'RestElement') collectPatternBindings(prop.argument, target)
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) collectPatternBindings(el, target)
  } else if (pattern.type === 'AssignmentPattern') {
    collectPatternBindings(pattern.left, target)
  } else if (pattern.type === 'RestElement') {
    collectPatternBindings(pattern.argument, target)
  }
}

function scanVueDirectives(file: string, source: string, project: Project): VueFileDirectiveUsage {
  const implicit = new Map<string, number>()
  const local = new Set<string>()
  const sfc = parse(source, { filename: file, ignoreEmpty: false, templateParseOptions: { isCustomElement: project.options.isCustomElement } })
  const template = sfc.descriptor.template
  if (sfc.errors.length || !template) return { implicit, local }
  const { descriptor } = sfc

  const setupBindings = new Set<string>()
  const optionsDirectives = new Set<string>()

  if (descriptor.scriptSetup && !descriptor.scriptSetup.src) {
    const parsed = parseSync(`${file}.${descriptor.scriptSetup.lang ?? 'js'}`, descriptor.scriptSetup.content)
    if (!parsed.errors.length) {
      for (const stmt of parsed.program.body) {
        if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
          for (const spec of stmt.specifiers) {
            if (spec.type !== 'ImportSpecifier' || spec.importKind !== 'type') setupBindings.add(spec.local.name)
          }
        } else if (stmt.type === 'VariableDeclaration') {
          for (const decl of stmt.declarations) collectPatternBindings(decl.id, setupBindings)
        } else if (stmt.type === 'FunctionDeclaration' && stmt.id) {
          setupBindings.add(stmt.id.name)
        } else if (stmt.type === 'ClassDeclaration' && stmt.id) {
          setupBindings.add(stmt.id.name)
        }
      }
    }
  }

  if (descriptor.script && !descriptor.script.src) {
    const parsed = parseSync(`${file}.${descriptor.script.lang ?? 'js'}`, descriptor.script.content)
    if (!parsed.errors.length) {
      for (const stmt of parsed.program.body) {
        if (stmt.type === 'ExportDefaultDeclaration') {
          let obj: Node | undefined = stmt.declaration
          if (obj.type === 'CallExpression' && obj.arguments[0]) obj = obj.arguments[0]
          if (obj.type === 'ObjectExpression') {
            const dirProp = obj.properties.find(p => p.type === 'Property' && propertyName(p) === 'directives')
            if (dirProp?.type === 'Property' && dirProp.value.type === 'ObjectExpression') {
              for (const prop of dirProp.value.properties) {
                if (prop.type === 'Property') {
                  const key = propertyName(prop)
                  if (key) optionsDirectives.add(normalizeDirectiveName(key))
                }
              }
            }
          }
        }
      }
    }
  }

  const compiled = compileTemplate({
    filename: file,
    id: 'explicit-imports-directives',
    source: template.content,
    compilerOptions: { prefixIdentifiers: true, isCustomElement: project.options.isCustomElement },
  })
  if (!compiled.ast || compiled.errors.length) return { implicit, local }
  const directiveSet = new Set(compiled.ast.directives)
  if (!directiveSet.size) return { implicit, local }

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child)
      return
    }
    if (!value || typeof value !== 'object' || !('type' in value)) return
    const node = value as { type: number; name?: string }
    if (node.type === 7 && node.name && directiveSet.has(node.name)) {
      const name = normalizeDirectiveName(node.name)
      const localVar = `v${pascalCase(name)}`
      if (setupBindings.has(localVar) || optionsDirectives.has(name)) {
        local.add(name)
      } else {
        implicit.set(name, (implicit.get(name) ?? 0) + 1)
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'ast' && key !== 'codegenNode' && key !== 'loc' && key !== 'hoists') visit(child)
    }
  }
  visit(compiled.ast)
  return { implicit, local }
}

type InsertionSite =
  | { kind: 'statement'; appVar: string; insertBefore: number; indent: string }
  | { kind: 'chain'; insertBefore: number; chainStart: number }

function findAppDirectiveInsertionSite(file: string, source: string): InsertionSite | undefined {
  const parsed = parseSync(file, source)
  if (parsed.errors.length) return undefined

  const vueCreateAppNames = new Set<string>()
  const vueNamespaces = new Set<string>()
  for (const stmt of parsed.program.body) {
    if (stmt.type === 'ImportDeclaration' && stmt.source.value === 'vue' && stmt.importKind !== 'type') {
      for (const spec of stmt.specifiers) {
        if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
          const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
          if (imported === 'createApp' || imported === 'createSSRApp') vueCreateAppNames.add(spec.local.name)
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          vueNamespaces.add(spec.local.name)
        }
      }
    }
  }
  // Require proven Vue createApp/createSSRApp import; never match an unrelated local createApp helper.
  if (!vueCreateAppNames.size && !vueNamespaces.size) return undefined

  const isCreateAppCall = (node: Node | null | undefined): boolean => {
    if (!node || node.type !== 'CallExpression') return false
    if (node.callee.type === 'Identifier') {
      return vueCreateAppNames.has(node.callee.name)
    }
    if (node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.object.type === 'Identifier' && vueNamespaces.has(node.callee.object.name)
      && node.callee.property.type === 'Identifier' && /^(?:createApp|createSSRApp)$/.test(node.callee.property.name)) {
      return true
    }
    return false
  }

  const isAppChain = (node: Node | null | undefined): boolean => {
    if (!node) return false
    if (isCreateAppCall(node)) return true
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property.type === 'Identifier'
      && ['use', 'component', 'directive', 'provide', 'mixin'].includes(node.callee.property.name)) {
      return isAppChain(node.callee.object)
    }
    return false
  }

  const sites: InsertionSite[] = []
  const reassigned = new Set<string>()
  let createAppCount = 0
  walk(parsed.program, {
    enter(node) {
      if (isCreateAppCall(node)) createAppCount++
      if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
        reassigned.add(node.left.name)
      }
    },
  })
  // Require a single unambiguous Vue app instance in the entry file.
  if (createAppCount !== 1) return undefined

  const inspectStatementList = (stmts: Statement[]) => {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i]
      // Pattern A: const app = createApp(...)
      if (stmt.type === 'VariableDeclaration' && stmt.kind === 'const') {
        for (const decl of stmt.declarations) {
          if (decl.id.type === 'Identifier' && decl.init && isAppChain(decl.init) && !reassigned.has(decl.id.name)) {
            const appVar = decl.id.name
            let anchor: Statement | undefined
            for (let j = i + 1; j < stmts.length; j++) {
              const next = stmts[j]
              if (next.type === 'ExpressionStatement' && next.expression.type === 'CallExpression'
                && next.expression.callee.type === 'MemberExpression' && !next.expression.callee.computed
                && next.expression.callee.object.type === 'Identifier' && next.expression.callee.object.name === appVar
                && next.expression.callee.property.type === 'Identifier' && next.expression.callee.property.name === 'mount') {
                anchor = next
                break
              }
              if (next.type === 'ReturnStatement' && next.argument?.type === 'Identifier' && next.argument.name === appVar) {
                anchor = next
                break
              }
            }
            if (anchor) {
              // Reject if any earlier mount call on appVar exists (e.g. inside a conditional branch before anchor).
              let earlierMount = false
              walk(parsed.program, {
                enter(node) {
                  if (earlierMount || node.start >= anchor.start) return
                  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
                    && node.callee.object.type === 'Identifier' && node.callee.object.name === appVar
                    && node.callee.property.type === 'Identifier' && node.callee.property.name === 'mount') {
                    earlierMount = true
                  }
                },
              })
              if (!earlierMount) {
                const lineStart = source.lastIndexOf('\n', anchor.start - 1) + 1
                const indent = /^[\t ]*/.exec(source.slice(lineStart, anchor.start))?.[0] ?? ''
                sites.push({ kind: 'statement', appVar, insertBefore: lineStart, indent })
              }
            }
          }
        }
      }
      // Pattern B: createApp(App).use(...).mount('#app')
      if (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'CallExpression'
        && stmt.expression.callee.type === 'MemberExpression' && !stmt.expression.callee.computed
        && stmt.expression.callee.property.type === 'Identifier' && stmt.expression.callee.property.name === 'mount'
        && isAppChain(stmt.expression.callee.object)) {
        const dotPos = source.indexOf('.', stmt.expression.callee.object.end)
        if (dotPos !== -1 && dotPos < stmt.expression.callee.property.start) {
          sites.push({ kind: 'chain', insertBefore: dotPos, chainStart: stmt.expression.start })
        }
      }
    }
  }

  // Only inspect top-level statements and unconditional bootstrap function bodies,
  // never conditional/loop/catch branches where registration timing or execution is uncertain.
  const inspectUnconditional = (stmts: Statement[]) => {
    inspectStatementList(stmts)
    for (const stmt of stmts) {
      if (stmt.type === 'FunctionDeclaration' && stmt.body) {
        inspectUnconditional(stmt.body.body)
      } else if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'FunctionDeclaration' && stmt.declaration.body) {
        inspectUnconditional(stmt.declaration.body.body)
      } else if (stmt.type === 'ExportDefaultDeclaration'
        && (stmt.declaration.type === 'FunctionDeclaration' || stmt.declaration.type === 'FunctionExpression'
          || stmt.declaration.type === 'ArrowFunctionExpression')
        && stmt.declaration.body?.type === 'BlockStatement') {
        inspectUnconditional(stmt.declaration.body.body)
      } else if (stmt.type === 'VariableDeclaration') {
        for (const decl of stmt.declarations) {
          if ((decl.init?.type === 'FunctionExpression' || decl.init?.type === 'ArrowFunctionExpression')
            && decl.init.body?.type === 'BlockStatement') {
            inspectUnconditional(decl.init.body.body)
          }
        }
      } else if (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'CallExpression'
        && (stmt.expression.callee.type === 'FunctionExpression' || stmt.expression.callee.type === 'ArrowFunctionExpression')
        && stmt.expression.callee.body?.type === 'BlockStatement') {
        inspectUnconditional(stmt.expression.callee.body.body)
      }
    }
  }

  inspectUnconditional(parsed.program.body)

  return sites.length === 1 ? sites[0] : undefined
}

const VUE_AUGMENTATION_MODULES = new Set(['vue', '@vue/runtime-core'])

function findVueGlobalDirectivesInterfaces(program: Program): Extract<Node, { type: 'TSInterfaceDeclaration' }>[] {
  const result: Extract<Node, { type: 'TSInterfaceDeclaration' }>[] = []
  for (const stmt of program.body) {
    if (stmt.type !== 'TSModuleDeclaration' || stmt.global) continue
    const modName = stmt.id.type === 'Literal' && typeof stmt.id.value === 'string'
      ? stmt.id.value
      : stmt.id.type === 'Identifier' ? stmt.id.name : undefined
    if (!modName || !VUE_AUGMENTATION_MODULES.has(modName)) continue
    if (stmt.body?.type !== 'TSModuleBlock') continue
    for (const inner of stmt.body.body) {
      const decl = inner.type === 'ExportNamedDeclaration' ? inner.declaration : inner
      if (decl?.type === 'TSInterfaceDeclaration' && decl.id.name === 'GlobalDirectives') {
        result.push(decl)
      }
    }
  }
  return result
}

const INVALID_DIRECTIVE_TYPE_REFS = new Set([
  'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Object', 'Record', 'Array', 'ReadonlyArray', 'Promise', 'Map', 'Set',
])

/**
 * Checks whether a `GlobalDirectives` property type annotation plausibly describes a Vue directive
 * (rejecting `any`, `unknown`, `never`, primitives, and literal types).
 */
function isPlausibleDirectiveType(node: Node | undefined): boolean {
  if (!node) return false
  if (node.type === 'TSParenthesizedType') return isPlausibleDirectiveType(node.typeAnnotation)
  if (node.type === 'TSImportType' || node.type === 'TSTypeQuery' || node.type === 'TSIndexedAccessType' || node.type === 'TSFunctionType') {
    return true
  }
  if (node.type === 'TSTypeReference') {
    const name = node.typeName.type === 'Identifier' ? node.typeName.name : undefined
    return !name || !INVALID_DIRECTIVE_TYPE_REFS.has(name)
  }
  if (node.type === 'TSTypeLiteral') return node.members.length > 0
  if (node.type === 'TSIntersectionType') {
    return node.types.length > 0 && node.types.every(isPlausibleDirectiveType)
  }
  return false
}

function matchesTsconfigPattern(baseDir: string, pattern: string, file: string): boolean {
  const normalized = pattern.replace(/^\.\//, '')
  if (!/[*?[\]{}!]/.test(normalized)) {
    const target = resolve(baseDir, normalized)
    return file === target || file.startsWith(`${target}/`)
  }
  const rel = relative(baseDir, file)
  if (!rel || rel.startsWith('..')) return false
  return picomatch(normalized, { dot: true })(rel)
}

function tsconfigCoversFile(tsconfigPath: string, file: string): boolean | undefined {
  if (!isFile(tsconfigPath)) return undefined
  let config: { files?: unknown; include?: unknown; exclude?: unknown }
  try {
    config = readJsonc<{ files?: unknown; include?: unknown; exclude?: unknown }>(tsconfigPath)
  } catch {
    return undefined
  }
  const baseDir = dirname(tsconfigPath)
  const explicitFiles = Array.isArray(config.files)
    ? new Set(config.files.filter((item): item is string => typeof item === 'string').map(item => resolve(baseDir, item)))
    : undefined
  if (explicitFiles?.has(file)) return true
  if (Array.isArray(config.exclude)) {
    const excluded = config.exclude
      .filter((item): item is string => typeof item === 'string')
      .some(pattern => matchesTsconfigPattern(baseDir, pattern, file))
    if (excluded) return false
  }
  if (Array.isArray(config.include)) {
    return config.include
      .filter((item): item is string => typeof item === 'string')
      .some(pattern => matchesTsconfigPattern(baseDir, pattern, file))
  }
  if (explicitFiles) return false
  return true
}

function isStrictTsconfigExcludedDts(project: Project, file: string): boolean {
  const tsconfigPath = join(project.root, 'tsconfig.json')
  if (!isFile(tsconfigPath)) return false
  try {
    const config = readJsonc<{ files?: unknown; include?: unknown; exclude?: unknown; references?: unknown }>(tsconfigPath)
    const rootCovers = tsconfigCoversFile(tsconfigPath, file)
    if (Array.isArray(config.references) && config.references.length > 0) {
      if (rootCovers === true) return false
      let checkedReference = false
      for (const ref of config.references) {
        if (!ref || typeof ref !== 'object' || typeof (ref as { path?: unknown }).path !== 'string') continue
        const rawRef = resolve(project.root, (ref as { path: string }).path)
        const refPath = isFile(rawRef) ? rawRef : join(rawRef, 'tsconfig.json')
        const covers = tsconfigCoversFile(refPath, file)
        if (covers === undefined) continue
        checkedReference = true
        if (covers) return false
      }
      if (checkedReference) return true
    }
    return rootCovers === false
  } catch { /* ignore */ }
  return false
}

export function existingDeclaredGlobalDirectives(project: Project, generatedComponentFiles: ReadonlySet<string>): Set<string> {
  const declared = new Set<string>()
  const dtsFiles = globSync('**/*.d.ts', {
    cwd: project.root,
    absolute: true,
    ignore: ['**/node_modules/**', '**/dist/**', '**/.git/**', '**/.nuxt/**', '**/.output/**'],
  })
  for (const file of dtsFiles) {
    if (generatedComponentFiles.has(file)) continue
    if (isStrictTsconfigExcludedDts(project, file)) continue
    let source: string
    try { source = readFileSync(file, 'utf8') } catch { continue }
    if (!source.includes('GlobalDirectives')) continue
    const parsed = parseSync(file, source, { lang: 'dts' })
    if (parsed.errors.length) continue
    for (const iface of findVueGlobalDirectivesInterfaces(parsed.program)) {
      for (const member of iface.body.body) {
        if (member.type !== 'TSPropertySignature') continue
        if (!isPlausibleDirectiveType(member.typeAnnotation?.typeAnnotation)) continue
        const key = member.key.type === 'Identifier' ? member.key.name : stringValue(member.key)
        if (key) declared.add(normalizeDirectiveName(key))
      }
    }
  }
  return declared
}

export interface AnalyzeGlobalDirectivesOptions {
  /** Override files to scan for directive usage (defaults to `project.sourceFiles()`). */
  files?: string[]
  /** Directives explicitly opted in by the user or Agent for application-level global registration (e.g. `['loading']` or `['v-loading']`). */
  globalDirectives?: readonly string[]
  /** Paths of generated `components.d.ts` files that will be removed during finalize. */
  generatedComponentFiles?: readonly string[]
  /** In-memory source overrides (for re-analysis). */
  overrides?: ReadonlyMap<string, string>
}

export function analyzeGlobalDirectives(
  project: Project,
  registry: Registry,
  options: AnalyzeGlobalDirectivesOptions = {},
): GlobalDirectiveAnalysis {
  const entries = discoverApplicationEntryFiles(project, options.overrides)
  const { setupFiles, coveredDirectives: testCoveredSet, unconfirmedConfigs } = inspectTestSetupDirectives(project)
  const testCoveredDirectives = [...testCoveredSet].sort()
  const hasTests = project.discoveredTestFiles().length > 0
  const requestedGlobalSet = new Set((options.globalDirectives ?? []).map(normalizeDirectiveName))

  if (project.modes.directives === 'off') {
    return { entries, testSetupFiles: setupFiles, testCoveredDirectives, directives: [] }
  }

  const files = options.files ?? project.sourceFiles()
  const vueFiles = files.filter(file => file.endsWith('.vue'))
  const apps = project.registeredApps(options.overrides)
  const entryEditability = new Map<string, boolean>()
  for (const entry of entries) {
    let source: string
    try { source = options.overrides?.get(entry) ?? readFileSync(entry, 'utf8') } catch { entryEditability.set(entry, false); continue }
    entryEditability.set(entry, !!findAppDirectiveInsertionSite(entry, source))
  }

  // Collect usage stats across Vue files.
  const implicitFilesMap = new Map<string, string[]>()
  const implicitOccurrencesMap = new Map<string, number>()
  const localBindingFilesMap = new Map<string, string[]>()
  for (const file of vueFiles) {
    let source: string
    try { source = options.overrides?.get(file) ?? readFileSync(file, 'utf8') } catch { continue }
    const usage = scanVueDirectives(file, source, project)
    for (const [name, count] of usage.implicit) {
      const list = implicitFilesMap.get(name) ?? []
      list.push(file)
      implicitFilesMap.set(name, list)
      implicitOccurrencesMap.set(name, (implicitOccurrencesMap.get(name) ?? 0) + count)
    }
    for (const name of usage.local) {
      const list = localBindingFilesMap.get(name) ?? []
      list.push(file)
      localBindingFilesMap.set(name, list)
    }
  }

  // Collect proven directive sources from registry + existing app registrations.
  // Note: GlobalDirectives declarations only provide module source evidence and type coverage,
  // never proof that a directive is registered at runtime.
  const candidateNames = new Set<string>([
    ...implicitFilesMap.keys(),
  ])
  const generatedSet = new Set<string>([
    ...(registry.sources.components ? [resolve(project.root, registry.sources.components)] : []),
    ...(options.generatedComponentFiles ?? []).map(file => resolve(project.root, file)),
  ])
  const standaloneDeclared = project.isTypeScript ? existingDeclaredGlobalDirectives(project, generatedSet) : new Set<string>()
  const detectedStyles = project.detectedStylePackages()

  const directives: GlobalDirectivePlanItem[] = []
  for (const name of [...candidateNames].sort()) {
    const implicitFiles = (implicitFilesMap.get(name) ?? []).sort()
    const implicitOccurrences = implicitOccurrencesMap.get(name) ?? 0
    const localBindingFiles = (localBindingFilesMap.get(name) ?? []).sort()
    const ignored = project.options.ignoreDirectives?.some(ignore => normalizeDirectiveName(ignore) === name)
    if (ignored) continue

    const requestedGlobal = requestedGlobalSet.has(name)
    const regEntry = registry.directives.get(name)
    let source: DirectiveSourceEvidence | undefined
    if (regEntry) {
      source = {
        name,
        from: regEntry.from,
        exportName: regEntry.exportName,
        filePath: regEntry.filePath,
        origin: 'registry',
        stylePackage: stylePackageForEntry(regEntry, project),
        unresolvedReason: regEntry.unresolvedReason,
      }
    } else {
      // Check whether existing app entries register this directive from a single unambiguous imported source.
      const existingSources: RegisteredDirectiveSource[] = []
      for (const app of apps) {
        const info = app.directiveSources.get(name)
        if (info) existingSources.push(info)
      }
      if (existingSources.length && existingSources.every(item => !item.local && item.from && item.exportName)) {
        const first = existingSources[0]
        if (existingSources.every(item => sameDirectiveSource(project, first, item))) {
          source = {
            name,
            from: first.from!,
            exportName: first.exportName!,
            filePath: first.filePath,
            origin: 'app-registration',
            stylePackage: first.filePath ? undefined
              : (!STYLE_FREE_PACKAGES.has(packageRoot(first.from!)) ? normalizedSpecifier(first.from!, project) : undefined),
          }
        }
      }
    }

    // Check per-entry runtime global registration status (never inferred from GlobalDirectives types).
    const registeredEntries: string[] = []
    const missingEntries: string[] = []
    const conflictingEntries: string[] = []
    const uneditableEntries: string[] = []

    for (const entry of entries) {
      const entryApps = apps.filter(app => app.entryFiles.includes(entry))
      const registered = entryApps.length > 0 && entryApps.every(app => app.directives.has(name))
      if (registered) {
        const sourcesInEntry = entryApps.map(app => app.directiveSources.get(name)).filter((item): item is RegisteredDirectiveSource => !!item)
        const conflict = !!source && sourcesInEntry.some(existing => !sameDirectiveSource(project, existing, source!))
        if (conflict) conflictingEntries.push(entry)
        else registeredEntries.push(entry)
      } else {
        missingEntries.push(entry)
        if (!entryEditability.get(entry)) uneditableEntries.push(entry)
      }
    }

    const stylePackage = source?.stylePackage
    const styleCovered = !stylePackage
      || !!project.options.externalStyles?.some(value => stylePackage === value || stylePackage.startsWith(value + '/'))
      || detectedStyles.has(stylePackage)

    const testCoverage: DirectiveTestCoverage = !hasTests
      ? { status: 'not-applicable', setupFiles, coveredDirectives: testCoveredDirectives, note: 'No project test files discovered.' }
      : testCoveredSet.has(name)
        ? { status: 'covered', setupFiles, coveredDirectives: testCoveredDirectives, note: `All Vitest setup configurations cover v-${name} via config.global.directives.` }
        : {
            status: 'unconfirmed',
            setupFiles,
            coveredDirectives: testCoveredDirectives,
            note: unconfirmedConfigs.length
              ? `Vitest configuration(s) ${unconfirmedConfigs.map(f => relative(project.root, f)).join(', ')} do not confirm static config.global.directives coverage for v-${name}.`
              : `Project has test files, but not every Vitest setup configuration proves config.global.directives coverage for v-${name}.`,
          }

    let strategy: GlobalDirectiveStrategy
    let reason: string
    if (entries.length > 0 && missingEntries.length === 0 && conflictingEntries.length === 0) {
      strategy = 'already-global'
      reason = `v-${name} is already globally registered at runtime in all ${entries.length} application entry file(s).`
    } else if (!source) {
      strategy = 'manual'
      reason = `No verified module source found for v-${name} in GlobalDirectives or existing app registrations.`
    } else if (source.unresolvedReason) {
      strategy = 'manual'
      reason = source.unresolvedReason
    } else if (conflictingEntries.length > 0) {
      strategy = 'manual'
      reason = `Existing custom global registration for v-${name} conflicts with '${source.from}' in ${conflictingEntries.map(f => relative(project.root, f)).join(', ')}. Preserving custom implementation.`
    } else if (!styleCovered) {
      strategy = 'manual'
      reason = `Migrating v-${name} from '${stylePackage}' requires confirmed styles in every application entry or --external-styles ${stylePackage}.`
    } else if (!requestedGlobal) {
      strategy = 'local-explicit'
      reason = `Defaulting v-${name} to local explicit imports from '${source.from}' to preserve original per-file scope. Pass --global-directives ${name} to explicitly opt into application-level global registration.`
    } else if (source.filePath && missingEntries.some(entry => project.crossRepositoryImport(entry, source.filePath!))) {
      strategy = 'manual'
      reason = `Global registration of v-${name} from '${source.from}' would cross a nested Git repository boundary.`
    } else if (!entries.length) {
      strategy = 'local-fallback'
      reason = `No application entry discovered for global registration of v-${name}; falling back to per-file local imports.`
    } else if (uneditableEntries.length > 0) {
      strategy = 'local-fallback'
      reason = `Application entry ${uneditableEntries.map(f => relative(project.root, f)).join(', ')} has no single unambiguous unconditional app.directive insertion site before mount; falling back to per-file local imports.`
    } else if (testCoverage.status === 'unconfirmed') {
      strategy = 'local-fallback'
      reason = `${testCoverage.note} Falling back to per-file local imports so tests resolve the directive safely.`
    } else {
      strategy = 'global-registration'
      const localNote = localBindingFiles.length
        ? ` Existing local bindings in ${localBindingFiles.length} file(s) will be preserved untouched.`
        : ''
      reason = `Explicitly opted into global registration: register v-${name} via app.directive('${name}', ...) before mount in ${missingEntries.length} application entry file(s) from '${source.from}'.${localNote}`
    }

    const needsTypeDeclaration = project.isTypeScript
      && (strategy === 'global-registration' || (strategy === 'already-global' && registry.directives.has(name)))
      && !!source
      && !standaloneDeclared.has(name)

    directives.push({
      name,
      directive: `v-${name}`,
      requestedGlobal,
      strategy,
      reason,
      source,
      implicitFiles,
      implicitOccurrences,
      localBindingFiles,
      entries,
      registeredEntries,
      missingEntries,
      conflictingEntries,
      uneditableEntries,
      stylePackage,
      styleCovered,
      testCoverage,
      needsTypeDeclaration,
    })
  }

  return { entries, testSetupFiles: setupFiles, testCoveredDirectives, directives }
}

function detectFileStyle(source: string): { quote: "'" | '"'; semi: ';' | ''; eol: '\r\n' | '\n' } {
  const eol: '\r\n' | '\n' = source.includes('\r\n') ? '\r\n' : '\n'
  const singleQuotes = (source.match(/^import\b[^'"\n]*'/gm) ?? []).length
  const doubleQuotes = (source.match(/^import\b[^'"\n]*"/gm) ?? []).length
  const quote: "'" | '"' = doubleQuotes > singleQuotes ? '"' : "'"
  const imports = source.match(/^import\b[^\n]+$/gm) ?? []
  const withSemi = imports.filter(line => line.trimEnd().endsWith(';')).length
  const semi: ';' | '' = imports.length ? (withSemi > imports.length / 2 ? ';' : '') : ''
  return { quote, semi, eol }
}

/**
 * Insert explicit imports and `app.directive('<name>', <ident>)` calls into an application entry file via AST + MagicString.
 * Returns the updated source, or `undefined` if no edits were needed or insertion was unsafe.
 */
export function applyGlobalDirectiveToEntry(
  file: string,
  source: string,
  directives: readonly DirectiveSourceEvidence[],
  project: Project,
): string | undefined {
  if (!directives.length) return undefined
  const parsed = parseSync(file, source)
  if (parsed.errors.length) return undefined
  const site = findAppDirectiveInsertionSite(file, source)
  if (!site) return undefined

  const { quote, semi, eol } = detectFileStyle(source)

  // Collect declared identifiers and existing imports in this entry.
  const declaredNames = new Set<string>()
  const existingImports: ImportDeclaration[] = []
  let lastValueImportEnd = 0
  let firstImportStart = -1

  for (const stmt of parsed.program.body) {
    if (stmt.type === 'ImportDeclaration') {
      if (firstImportStart === -1) firstImportStart = stmt.start
      existingImports.push(stmt)
      if (stmt.specifiers.length > 0) lastValueImportEnd = stmt.end
      for (const spec of stmt.specifiers) declaredNames.add(spec.local.name)
    } else if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) collectPatternBindings(decl.id, declaredNames)
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id) {
      declaredNames.add(stmt.id.name)
    } else if (stmt.type === 'ClassDeclaration' && stmt.id) {
      declaredNames.add(stmt.id.name)
    }
  }

  // Check which directives are already registered on THIS Vue app instance strictly before mount.
  const alreadyRegistered = new Set<string>()
  const isTargetAppReceiver = (expr: Node): boolean => {
    if (site.kind === 'statement') {
      if (expr.type === 'Identifier') return expr.name === site.appVar
      if (expr.type === 'CallExpression' && expr.callee.type === 'MemberExpression' && !expr.callee.computed
        && expr.callee.property.type === 'Identifier'
        && ['use', 'component', 'directive', 'provide', 'mixin'].includes(expr.callee.property.name)) {
        return isTargetAppReceiver(expr.callee.object)
      }
      return false
    }
    return expr.start >= site.chainStart && expr.end <= site.insertBefore
  }
  walk(parsed.program, {
    enter(node) {
      if (node.type === 'IfStatement' || node.type === 'ConditionalExpression' || node.type === 'LogicalExpression'
        || node.type === 'WhileStatement' || node.type === 'ForStatement' || node.type === 'ForInStatement'
        || node.type === 'ForOfStatement' || node.type === 'SwitchCase' || node.type === 'CatchClause') {
        this.skip()
        return
      }
      if (node.end > site.insertBefore) return
      if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
        && node.callee.property.type === 'Identifier' && node.callee.property.name === 'directive'
        && node.arguments.length >= 2 && isTargetAppReceiver(node.callee.object)) {
        const argName = stringValue(node.arguments[0])
        if (argName) alreadyRegistered.add(normalizeDirectiveName(argName))
      }
    },
  })

  const todo = directives.filter(item => !alreadyRegistered.has(item.name))
  if (!todo.length) return undefined

  const magic = new MagicString(source)
  const newImportLines: string[] = []
  const directiveCalls: { name: string; local: string }[] = []

  const chooseLocalName = (preferred: string, name: string): string => {
    if (!declaredNames.has(preferred)) {
      declaredNames.add(preferred)
      return preferred
    }
    const fallbackBase = `v${pascalCase(name)}Directive`
    if (!declaredNames.has(fallbackBase)) {
      declaredNames.add(fallbackBase)
      return fallbackBase
    }
    for (let i = 2; ; i++) {
      const candidate = `${fallbackBase}${i}`
      if (!declaredNames.has(candidate)) {
        declaredNames.add(candidate)
        return candidate
      }
    }
  }

  for (const item of todo) {
    const specifier = item.filePath
      ? (project.aliasFor(item.filePath, false, file) ?? item.from)
      : normalizedSpecifier(item.from, project)

    // Reuse an existing non-type import if one already imports this exact binding.
    let reusedLocal: string | undefined
    for (const imp of existingImports) {
      if (imp.importKind === 'type') continue
      const impMatches = item.filePath
        ? (() => {
            const resolved = project.resolveLocal(imp.source.value, dirname(file))
            return !!resolved && project.sameFile(resolved, item.filePath)
          })()
        : normalizedSpecifier(imp.source.value, project) === normalizedSpecifier(specifier, project)
      if (!impMatches) continue
      for (const spec of imp.specifiers) {
        if (spec.type === 'ImportDefaultSpecifier' && item.exportName === 'default') {
          reusedLocal = spec.local.name
          break
        }
        if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
          const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
          if (imported === item.exportName) {
            reusedLocal = spec.local.name
            break
          }
        }
      }
      if (reusedLocal) break
    }

    if (reusedLocal) {
      directiveCalls.push({ name: item.name, local: reusedLocal })
      continue
    }

    const preferred = item.exportName === 'default' || item.exportName === '*'
      ? `v${pascalCase(item.name)}`
      : item.exportName
    const local = chooseLocalName(preferred, item.name)
    const specText = item.exportName === 'default'
      ? local
      : item.exportName === '*'
        ? `* as ${local}`
        : local === item.exportName
          ? `{ ${item.exportName} }`
          : `{ ${item.exportName} as ${local} }`
    newImportLines.push(`import ${specText} from ${quote}${specifier}${quote}${semi}`)
    directiveCalls.push({ name: item.name, local })
  }

  if (newImportLines.length) {
    const block = newImportLines.join(eol)
    if (lastValueImportEnd > 0) {
      magic.appendRight(lastValueImportEnd, eol + block)
    } else if (firstImportStart !== -1) {
      magic.prependLeft(firstImportStart, block + eol)
    } else {
      magic.prepend(block + eol + eol)
    }
  }

  if (site.kind === 'statement') {
    const lines = directiveCalls
      .map(({ name, local }) => `${site.indent}${site.appVar}.directive(${quote}${name}${quote}, ${local})${semi}`)
      .join(eol)
    magic.prependLeft(site.insertBefore, lines + eol)
  } else {
    const chained = directiveCalls
      .map(({ name, local }) => `.directive(${quote}${name}${quote}, ${local})`)
      .join('')
    magic.prependLeft(site.insertBefore, chained)
  }

  const output = magic.toString()
  // Verify the generated entry file parses cleanly before returning.
  if (parseSync(file, output).errors.length) return undefined
  return output === source ? undefined : output
}

/**
 * Plan a standalone `GlobalDirectives` TypeScript declaration file (`<srcDir>/global-directives.d.ts`)
 * for globally registered directives that are not already declared in a non-generated `.d.ts` file.
 */
export function planGlobalDirectiveDeclaration(
  project: Project,
  items: readonly GlobalDirectivePlanItem[],
): PlannedDeclarationEdit | undefined {
  if (!project.isTypeScript) return undefined
  const needed = items.filter(item => item.needsTypeDeclaration && item.source)
  if (!needed.length) return undefined

  const dtsDir = resolve(project.root, project.srcDirs[0] ?? 'src')
  const file = join(dtsDir, 'global-directives.d.ts')
  const existed = existsSync(file)

  const memberLine = (item: GlobalDirectivePlanItem) => {
    const src = item.source!
    const specifier = src.filePath
      ? (project.aliasFor(src.filePath, false, file) ?? src.from)
      : normalizedSpecifier(src.from, project)
    const propName = `v${pascalCase(item.name)}`
    const exportKey = src.exportName === '*' ? '' : `['${src.exportName}']`
    return `    ${propName}: typeof import('${specifier}')${exportKey}`
  }

  if (!existed) {
    const lines = [
      'export {}',
      '',
      "declare module 'vue' {",
      '  export interface GlobalDirectives {',
      ...needed.map(memberLine),
      '  }',
      '}',
      '',
    ]
    return {
      file,
      existed: false,
      content: lines.join('\n'),
      directives: needed.map(item => item.name),
    }
  }

  let current: string
  try { current = readFileSync(file, 'utf8') } catch { return undefined }
  const parsed = parseSync(file, current, { lang: 'dts' })
  if (parsed.errors.length) return undefined

  let targetCloseBrace = -1
  const existingKeys = new Set<string>()
  for (const iface of findVueGlobalDirectivesInterfaces(parsed.program)) {
    for (const member of iface.body.body) {
      if (member.type !== 'TSPropertySignature') continue
      const key = member.key.type === 'Identifier' ? member.key.name : stringValue(member.key)
      if (key) existingKeys.add(normalizeDirectiveName(key))
    }
    targetCloseBrace = iface.body.end - 1
  }

  const missing = needed.filter(item => !existingKeys.has(item.name))
  if (!missing.length || targetCloseBrace === -1) return undefined

  const eol = current.includes('\r\n') ? '\r\n' : '\n'
  const magic = new MagicString(current)
  const insert = missing.map(memberLine).join(eol) + eol
  const lineStart = current.lastIndexOf('\n', targetCloseBrace - 1) + 1
  magic.prependLeft(lineStart, insert)
  const content = magic.toString()
  if (parseSync(file, content).errors.length) return undefined
  return {
    file,
    existed: true,
    content,
    directives: missing.map(item => item.name),
  }
}
