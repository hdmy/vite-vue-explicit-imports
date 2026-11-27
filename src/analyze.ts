import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { compileScript, compileTemplate, invalidateTypeCache, parse, registerTS } from '@vue/compiler-sfc'
import type { SFCDescriptor } from '@vue/compiler-sfc'
import { parseSync } from 'oxc-parser'
import type {
  ImportDeclaration, ImportDefaultSpecifier, ImportNamespaceSpecifier, ImportSpecifier, Node, ObjectExpression, Program,
} from 'oxc-parser'
import { isReferenceIdentifier, parseAndWalk, ScopeTracker, ScopeTrackerImport, walk } from 'oxc-walker'
import { basename, dirname, join, relative, resolve } from 'pathe'
import { isFile, Project, SOURCE_EXTENSIONS } from './project'
import { kebabCase, pascalCase, resolverStylePackage, staticName } from './registry'
import type { ImportEntry, Registry } from './registry'
import { scanStatus } from './report'
import type {
  Category, DiagnosticCode, DiagnosticSeverity, Finding, ImportConflict, ScanDiagnostic, ScanStatus,
} from './types'

const UNRESOLVED_METADATA = 'Vue script metadata or externally imported prop types could not be resolved. Verify this template usage manually.'
const MACROS = new Set([
  'defineProps', 'defineEmits', 'defineExpose', 'defineOptions', 'defineSlots', 'defineModel', 'withDefaults',
])

export interface ImportRequest {
  from: string
  exportName: string
  local: string
  type: boolean
}

/** Deterministic in-place rewrite of an existing type-only import into a runtime one. */
export interface ImportUpgrade {
  /** Script-relative start of the import declaration this edit belongs to. */
  declarationStart?: number
  /** Remove the `type` keyword from a whole `import type` declaration. */
  declarationType?: { start: number; end: number }
  /** Specifiers that keep their type-only meaning through an inline `type` modifier. */
  keepType?: { start: number }[]
  /** Inline `type` modifiers to remove from individual specifiers. */
  dropType?: { start: number; end: number; specifier?: number }[]
}

export interface ScriptTarget {
  start: number
  end: number
  program: Program
  requests: ImportRequest[]
  upgrades?: ImportUpgrade[]
  registration?: {
    options: ObjectExpression
    components?: ObjectExpression
    componentNames: string[]
    directives?: ObjectExpression
    directiveEntries: string[]
  }
}

export interface Analysis {
  file: string
  source: string
  findings: Finding[]
  status: ScanStatus
  diagnostics: ScanDiagnostic[]
  scripts: ScriptTarget[]
  createSetup?: { lang: 'ts' | 'js'; requests: ImportRequest[] }
}

interface ParsedScript {
  target: ScriptTarget
  scope: ScopeTracker
  bindings: Set<string>
}

type ImportBindingSpecifier = ImportSpecifier | ImportDefaultSpecifier | ImportNamespaceSpecifier

interface ImportBinding {
  script: ParsedScript
  declaration: ImportDeclaration
  specifier: ImportBindingSpecifier
  source: string
  local: string
  imported: string
  typeOnly: boolean
}

function importedName(specifier: ImportBindingSpecifier): string {
  if (specifier.type === 'ImportDefaultSpecifier') return 'default'
  if (specifier.type === 'ImportNamespaceSpecifier') return '*'
  return specifier.imported.type === 'Identifier' ? specifier.imported.name : String(specifier.imported.value)
}

function collectImportBindings(scripts: ParsedScript[]): {
  byName: Map<string, ImportBinding>
  bySpecifier: Map<Node, ImportBinding>
} {
  const byName = new Map<string, ImportBinding>()
  const bySpecifier = new Map<Node, ImportBinding>()
  for (const script of scripts) {
    for (const statement of script.target.program.body) {
      if (statement.type !== 'ImportDeclaration') continue
      for (const specifier of statement.specifiers) {
        const binding: ImportBinding = {
          script, declaration: statement, specifier, source: statement.source.value,
          local: specifier.local.name, imported: importedName(specifier),
          typeOnly: statement.importKind === 'type'
            || (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type'),
        }
        bySpecifier.set(specifier, binding)
        if (!byName.has(binding.local)) byName.set(binding.local, binding)
      }
    }
  }
  return { byName, bySpecifier }
}

const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, comment => ' '.repeat(comment.length))

/** Plan a rewrite that turns only the needed specifiers of one declaration into runtime values. */
function upgradeEdit(scriptStart: number, source: string, declaration: ImportDeclaration,
  needed: Set<ImportBindingSpecifier>): ImportUpgrade | undefined {
  if (declaration.importKind === 'type') {
    const first = declaration.specifiers[0]
    const head = withoutComments(source.slice(scriptStart + declaration.start,
      scriptStart + (first?.start ?? declaration.source.start)))
    const match = /^import(\s+)type([ \t]*)/.exec(head)
    if (!match) return undefined
    const remaining = declaration.specifiers.filter(specifier => !needed.has(specifier))
    // A type-only default or namespace specifier cannot keep its meaning through an inline modifier.
    if (remaining.some(specifier => specifier.type !== 'ImportSpecifier')) return undefined
    const start = declaration.start + 'import'.length + match[1].length
    return {
      declarationStart: declaration.start,
      declarationType: { start, end: start + 'type'.length + match[2].length },
      keepType: remaining.map(specifier => ({ start: specifier.start })),
    }
  }
  const dropType: { start: number; end: number; specifier: number }[] = []
  for (const specifier of needed) {
    if (specifier.type !== 'ImportSpecifier' || specifier.importKind !== 'type') return undefined
    const match = /^(\s*)type([ \t]*)/.exec(source.slice(scriptStart + specifier.start, scriptStart + specifier.imported.start))
    if (!match) return undefined
    const start = specifier.start + match[1].length
    dropType.push({ start, end: start + 'type'.length + match[2].length, specifier: specifier.start })
  }
  return dropType.length ? { declarationStart: declaration.start, dropType } : undefined
}

function parseScript(content: string, filename: string, start: number, onError: (message: string, offset?: number) => void): ParsedScript | undefined {
  const scope = new ScopeTracker({ preserveExitedScopes: true })
  const names = new Set<string>()
  const result = parseAndWalk(content, filename, {
    parseSync,
    scopeTracker: scope,
    enter(node) {
      if (node.type === 'Identifier') names.add(node.name)
    },
  })
  if (result.errors.length) {
    for (const error of result.errors) onError(error.message, error.labels[0] && start + error.labels[0].start)
    return
  }
  const bindings = new Set([...names].filter(name => scope.isDeclared(name)))
  scope.freeze()
  return { target: { start, end: start + content.length, program: result.program, requests: [] }, scope, bindings }
}

function optionsObject(program: Program): ObjectExpression | undefined {
  const declaration = program.body.find(node => node.type === 'ExportDefaultDeclaration')?.declaration
  const unwrap = (node: Node | undefined): Node | undefined => {
    while (node?.type === 'TSAsExpression' || node?.type === 'TSSatisfiesExpression'
      || node?.type === 'ParenthesizedExpression') node = node.expression
    return node
  }
  let expression = unwrap(declaration)
  if (expression?.type === 'CallExpression'
    && expression.callee.type === 'Identifier' && expression.callee.name === 'defineComponent') {
    expression = unwrap(expression.arguments[0])
  }
  if (expression?.type === 'ObjectExpression') return expression
}

function optionRegistry(options: ObjectExpression | undefined, name: string) {
  const properties = options?.properties.filter(prop => prop.type === 'Property' && staticName(prop.key) === name
    && (!prop.computed || prop.key.type === 'Literal'))
  const property = properties?.at(-1)
  const object = property?.type === 'Property' && property.value.type === 'ObjectExpression' ? property.value : undefined
  const names = new Set(object?.properties.flatMap(prop => {
    const key = prop.type === 'Property' && (!prop.computed || prop.key.type === 'Literal') ? staticName(prop.key) : undefined
    return key ? [kebabCase(pascalCase(key))] : []
  }))
  return { object, names, writable: !!options
    && options.properties.every(prop => prop.type === 'Property' && (!prop.computed || prop.key.type === 'Literal'))
    && (!property || !!object)
    && (object?.properties.every(prop =>
      prop.type === 'Property' && prop.kind === 'init' && (!prop.computed || prop.key.type === 'Literal')) ?? true) }
}

function setupProps(program: Program): Set<string> {
  const names = new Set<string>()
  const add = (name: string | undefined) => { if (name) names.add(name) }
  const types = new Map<string, Node>()
  for (const statement of program.body) {
    const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    if (node?.type === 'TSInterfaceDeclaration' || node?.type === 'TSTypeAliasDeclaration') types.set(node.id.name, node)
  }
  const visited = new Set<Node>()
  const collect = (node: Node | null | undefined): void => {
    if (!node || visited.has(node)) return
    visited.add(node)
    switch (node.type) {
      case 'ObjectExpression':
        for (const prop of node.properties) if (prop.type === 'Property' && !prop.computed) add(staticName(prop.key))
        break
      case 'ArrayExpression':
        for (const item of node.elements) if (item?.type === 'Literal') add(staticName(item))
        break
      case 'TSInterfaceDeclaration':
        collect(node.body)
        for (const parent of node.extends) if (parent.expression.type === 'Identifier') collect(types.get(parent.expression.name))
        break
      case 'TSInterfaceBody':
      case 'TSTypeLiteral':
        for (const prop of node.type === 'TSTypeLiteral' ? node.members : node.body) {
          if ((prop.type === 'TSPropertySignature' || prop.type === 'TSMethodSignature') && !prop.computed) add(staticName(prop.key))
        }
        break
      case 'TSTypeAliasDeclaration':
        collect(node.typeAnnotation)
        break
      case 'TSTypeReference':
        if (node.typeName.type === 'Identifier') collect(types.get(node.typeName.name))
        break
      case 'TSIntersectionType':
      case 'TSUnionType':
        for (const part of node.types) collect(part)
        break
    }
  }
  const macro = (node: Node | null | undefined): void => {
    if (node?.type !== 'CallExpression' || node.callee.type !== 'Identifier') return
    if (node.callee.name === 'withDefaults') {
      macro(node.arguments[0])
      collect(node.arguments[1])
    } else if (node.callee.name === 'defineProps') {
      collect(node.typeArguments?.params[0])
      collect(node.arguments[0])
    }
  }
  for (const statement of program.body) {
    if (statement.type === 'ExpressionStatement') macro(statement.expression)
    if (statement.type === 'VariableDeclaration') for (const declaration of statement.declarations) macro(declaration.init)
  }
  return names
}

let registeredTypeScript = false
const attemptedTypeScript = new WeakSet<Project>()

function registerProjectTypeScript(project: Project): void {
  if (registeredTypeScript || attemptedTypeScript.has(project)) return
  attemptedTypeScript.add(project)
  for (const from of [join(project.root, 'package.json'), import.meta.url]) {
    try {
      const compiler = createRequire(from)('typescript')
      registerTS(() => compiler)
      registeredTypeScript = true
      return
    } catch {
      // Relative type imports still work through the filesystem adapter.
    }
  }
}

function scriptMetadata(descriptor: SFCDescriptor, project: Project, normal?: ParsedScript, setup?: ParsedScript) {
  let metadata: NonNullable<NonNullable<Parameters<typeof compileTemplate>[0]['compilerOptions']>['bindingMetadata']> = {}
  let metadataError: string | undefined
  const dependencies = new Set<string>()
  try {
    const declaration = normal?.target.program.body.find(node => node.type === 'ExportDefaultDeclaration')?.declaration
    const object = !setup && normal && optionsObject(normal.target.program)
    // Vue reads Options API metadata from a bare object. Unwrap defineComponent for this pass.
    const input = descriptor.script && declaration && object && declaration !== object
      ? { ...descriptor, script: { ...descriptor.script, content:
        descriptor.script.content.slice(0, declaration.start) + descriptor.script.content.slice(object.start, object.end)
        + descriptor.script.content.slice(declaration.end) } }
      : descriptor
    if (input.script || input.scriptSetup) {
      if (input.scriptSetup) registerProjectTypeScript(project)
      const compiled = compileScript(input, {
        id: 'explicit-imports',
        fs: {
          fileExists: isFile,
          readFile(file) {
            if (!isFile(file)) return
            dependencies.add(file)
            return readFileSync(file, 'utf8')
          },
          realpath(file) {
            try {
              return realpathSync(file)
            } catch {
              return file
            }
          },
        },
      })
      metadata = compiled.bindings ?? {}
      for (const file of compiled.deps ?? []) dependencies.add(file)
    }
  } catch (error) {
    metadataError = error instanceof Error ? error.message : String(error)
    if (setup) for (const name of setupProps(setup.target.program)) metadata[name] = 'props' as typeof metadata[string]
  } finally {
    // The compiler caches imported scopes and tsconfigs across analyses, including dev transforms.
    for (const file of dependencies) invalidateTypeCache(file)
  }
  if (setup) {
    for (const script of [normal, setup]) {
      for (const name of script?.bindings ?? []) {
        if (!Object.hasOwn(metadata, name)) metadata[name] = 'setup-const' as typeof metadata[string]
      }
    }
  }
  return { metadata, metadataError }
}

export function formatImport(request: ImportRequest, quote = "'"): string {
  const { from, exportName, local, type } = request
  const source = from.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`).replaceAll('\r', '\\r').replaceAll('\n', '\\n')
  const specification = exportName === 'default' ? local
    : exportName === '*' ? `* as ${local}` : `{ ${namedSpecifier(request)} }`
  return `import ${type ? 'type ' : ''}${specification} from ${quote}${source}${quote}`
}

export function namedSpecifier({ exportName, local }: ImportRequest): string {
  return exportName === local ? local : `${exportName} as ${local}`
}

export interface AnalyzeOptions {
  /** In-memory source overrides for application entry files (used during dry-run global directive re-analysis). */
  overrides?: ReadonlyMap<string, string>
  /** Directives blocked from automatic per-file fallback (e.g. conflicting custom global registration). */
  blockedDirectives?: ReadonlyMap<string, string>
}

export function analyzeFile(
  file: string,
  source: string,
  project: Project,
  registry: Registry,
  analyzeOptions?: AnalyzeOptions,
): Analysis {
  file = resolve(project.root, file)
  const analysis: Analysis = { file, source, findings: [], scripts: [], status: 'complete', diagnostics: [] }
  const diagnose = (code: DiagnosticCode, severity: DiagnosticSeverity, message: string, offset?: number, detail?: string) => {
    const lines = offset === undefined ? undefined : source.slice(0, offset).split(/\r\n|\n|\r/)
    analysis.diagnostics.push({ code, severity, message, file, detail,
      ...(lines && { line: lines.length, column: lines.at(-1)!.length + 1 }) })
  }
  const syntax = (code: DiagnosticCode, error: string | { message: string; loc?: { start: { offset: number } } }, base = 0) => {
    const offset = typeof error === 'string' ? undefined : error.loc?.start.offset
    diagnose(code, 'error', typeof error === 'string' ? error : error.message, offset === undefined ? undefined : base + offset)
  }
  const scriptError = (message: string, offset?: number) => diagnose('script-parse-error', 'error', message, offset)
  if (!SOURCE_EXTENSIONS.test(file)) return analysis
  const isVue = file.endsWith('.vue')
  const isCustomElement = project.options.isCustomElement
  const sfc = isVue ? parse(source, { filename: file, ignoreEmpty: false, templateParseOptions: { isCustomElement } }) : undefined
  if (sfc?.errors.length) {
    for (const error of sfc.errors) syntax('sfc-parse-error', error)
    analysis.status = 'failed'
    return analysis
  }
  const descriptor = sfc?.descriptor

  const selfClosing = (block: SFCDescriptor['script']) => !!block
    && block.loc.start.offset === block.loc.end.offset
    && source.slice(block.loc.start.offset - 2, block.loc.start.offset) === '/>'
  const selfClosingSetup = selfClosing(descriptor?.scriptSetup ?? null)
  const unsupported = (block: { src?: string; lang?: string; loc: { start: { offset: number } } },
    tag: string, languages: string[]) => {
    if (block.src === undefined && (block.lang === undefined || languages.includes(block.lang))) return false
    diagnose('unsupported-block', 'warning', block.src !== undefined
      ? `External <${tag}> source cannot be scanned.` : `Unsupported <${tag}> language: ${block.lang}.`, block.loc.start.offset)
    return true
  }
  const parseBlock = (block: SFCDescriptor['script']) => block
    && !unsupported(block, 'script', ['js', 'jsx', 'ts', 'tsx']) && !selfClosing(block)
    ? parseScript(block.content, `${file}.${block.lang ?? 'js'}`, block.loc.start.offset, scriptError)
    : undefined
  const normal = descriptor ? parseBlock(descriptor.script) : parseScript(source, file, 0, scriptError)
  const setup = descriptor ? parseBlock(descriptor.scriptSetup) : undefined
  const scripts = [normal, setup].filter(script => script !== undefined)
  analysis.scripts = scripts.map(script => script.target)
  const { byName: scriptImports, bySpecifier: importSpecifiers } = collectImportBindings(scripts)
  const declaredTypes = new Set<string>()
  for (const script of scripts) for (const statement of script.target.program.body) {
    const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    if (node?.type === 'TSInterfaceDeclaration' || node?.type === 'TSTypeAliasDeclaration') declaredTypes.add(node.id.name)
  }

  const STYLE_FREE_PACKAGES = new Set(['vue', 'vue-router'])
  const packageRoot = (specifier: string) => specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0]
  // Aligns with registry package normalization; subpaths stay distinct unless explicitly mapped.
  const packageSpecifiers = { 'element-plus/es': 'element-plus', 'ant-design-vue/es': 'ant-design-vue', ...project.options.packageSpecifiers }
  const normalizedSpecifier = (specifier: string) => Object.hasOwn(packageSpecifiers, specifier)
    ? packageSpecifiers[specifier as keyof typeof packageSpecifiers] : specifier
  const sameSource = (source: string, entry: ImportEntry) => {
    if (!entry.filePath) return normalizedSpecifier(source) === normalizedSpecifier(entry.from)
    const resolved = project.resolveLocal(source, dirname(file))
    return !!resolved && project.sameFile(resolved, entry.filePath)
  }
  const reuseImport = (entry: ImportEntry, script: ParsedScript | undefined) => !!script?.target.program.body.some(statement =>
    statement.type === 'ImportDeclaration' && statement.importKind !== 'type'
    && sameSource(statement.source.value, entry)
    && statement.specifiers.some(specifier => specifier.local.name === entry.local
      && (specifier.type !== 'ImportSpecifier' || specifier.importKind !== 'type')
      && importedName(specifier) === entry.exportName))
  type RegisterAction = { kind: 'components' | 'directives'; entry: string; label: string }
  type PendingUsage = {
    entry: ImportEntry; category: Category; offset: number; type: boolean
    target?: ScriptTarget; reason?: string; register?: RegisterAction; reuse?: boolean
  }
  const pending = new Map<string, PendingUsage>()
  const unverifiedEffects = new Map<string, string>()
  const add = (
    entry: ImportEntry, category: Category, offset: number, type: boolean,
    target?: ScriptTarget, reason?: string, register?: RegisterAction, reuse?: boolean,
  ) => {
    if (project.modes[category] === 'off' || project.sameFile(entry.filePath, file)) return
    const unverified = reason === UNRESOLVED_METADATA
    const styleSource = !type && !entry.filePath
      ? (resolverStylePackage(entry) ?? (category !== 'imports' && !STYLE_FREE_PACKAGES.has(packageRoot(entry.from)) ? entry.from : undefined))
      : undefined
    const styleCovered = !!styleSource && (
      project.options.externalStyles?.some(value => styleSource === value || styleSource.startsWith(value + '/'))
      || project.detectedStylePackages().has(styleSource)
    )
    if (styleSource && !styleCovered) {
      const warning = `Explicit imports from '${styleSource}' can bypass resolver-injected styles or other side effects. Verify the resolver effects, then confirm with --external-styles ${styleSource}.`
      unverifiedEffects.set(entry.local, warning)
      reason ??= warning
    }
    const key = JSON.stringify([category, entry.local, unverified, (category === 'components' || category === 'directives') && !!reason && !register])
    const current = pending.get(key)
    if (!current || (current.type && !type)) {
      pending.set(key, {
        entry, category, offset: current?.offset ?? offset, type,
        target: current?.target === normal?.target && !current?.reason ? current?.target ?? target : target,
        reason, register, reuse,
      })
    }
  }

  for (const script of scripts) {
    const ancestors: Node[] = []
    walk(script.target.program, {
      scopeTracker: script.scope,
      enter(node, parent) {
        const grandparent = ancestors.at(-2)
        ancestors.push(node)
        // Skipping whole subtrees would change ScopeTracker's frozen scope numbering.
        if ((node.type !== 'Identifier' && node.type !== 'JSXIdentifier') || !parent) return
        const entry = registry.imports.get(node.name)
        if (!entry || (script === setup && MACROS.has(node.name))) return
        if (ancestors.some(ancestor => ancestor.type === 'ExportNamedDeclaration' && ancestor.source)) return

        let queryTarget: Node = node
        let level = ancestors.length - 2
        while (true) {
          const ancestor = ancestors[level]
          if (ancestor?.type !== 'TSQualifiedName' || ancestor.left !== queryTarget) break
          queryTarget = ancestor
          level--
        }
        const queryParent = ancestors[level]
        if (queryParent?.type === 'TSImportType' && queryParent.qualifier === queryTarget) return
        const query = queryParent?.type === 'TSTypeQuery' && queryParent.exprName === queryTarget
        const typeExport = parent.type === 'ExportSpecifier' && (parent.exportKind === 'type'
          || (grandparent?.type === 'ExportNamedDeclaration' && grandparent.exportKind === 'type'))
        const typeOnly = query || typeExport || (isReferenceIdentifier(node, parent, { mode: 'type' })
          && !isReferenceIdentifier(node, parent, { mode: 'value' }))
        if (!isReferenceIdentifier(node, parent, { mode: typeOnly && !query && !typeExport ? 'type' : 'all' })
          && !query && !typeExport) return
        if (query && parent.type === 'TSQualifiedName' && parent.left !== node) return
        if (typeExport && parent.type === 'ExportSpecifier' && parent.local !== node) return
        const mode = typeOnly && !query ? 'type' : 'value'
        const declared = (block: ParsedScript | undefined) => block?.scope.isDeclared(node.name, { mode })
          || (query && block?.scope.getDeclaration(node.name, { mode: 'type' }) instanceof ScopeTrackerImport)
        if (declared(script) || (script === setup && declared(normal))) return

        const reason = (!typeOnly || query) && entry.type ? 'The registry exposes this name only as a type.'
          : !typeOnly && /\.(?:cts|cjs)$/.test(file) ? 'A CommonJS file requires a manual runtime import.'
          : undefined
        add(entry, 'imports', script.target.start + node.start, typeOnly, script.target, reason)
      },
      leave() { ancestors.pop() },
    })
  }

  const template = descriptor?.template
  if (descriptor && template && !unsupported(template, 'template', ['html'])) {
    const { metadata, metadataError } = scriptMetadata(descriptor, project, normal, setup)
    const unresolvedMetadata = metadataError !== undefined || analysis.diagnostics.some(item => item.code === 'unsupported-block')
    if (metadataError !== undefined) diagnose('unresolved-script-metadata', 'warning', UNRESOLVED_METADATA,
      template.loc.start.offset, metadataError)
    const compiled = compileTemplate({
      filename: file, id: 'explicit-imports', source: template.content,
      compilerOptions: { prefixIdentifiers: true, bindingMetadata: metadata, isCustomElement },
    })
    for (const error of compiled.errors) syntax('template-compile-error', error, template.loc.start.offset)
    if (!compiled.ast && !compiled.errors.length) diagnose('template-compile-error', 'error',
      'Vue did not return a template AST.', template.loc.start.offset)
    if (compiled.ast && !compiled.errors.length) {
      const components = new Set(compiled.ast.components)
      const directives = new Set(compiled.ast.directives)
      const bindings = new Set(scripts.flatMap(script => [...script.bindings]))
      const hasScript = !!(descriptor.script || descriptor.scriptSetup)
      const options = !descriptor.scriptSetup && normal ? optionsObject(normal.target.program) : undefined
      const registeredComponents = optionRegistry(options, 'components')
      const registeredDirectives = optionRegistry(options, 'directives')
      const selfNames = new Set<string>([pascalCase(basename(file, '.vue'))])
      const addDeclaredComponentName = (obj: ObjectExpression | undefined) => {
        const prop = obj?.properties.find(item => item.type === 'Property' && !item.computed && staticName(item.key) === 'name')
        if (prop?.type === 'Property' && prop.value.type === 'Literal' && typeof prop.value.value === 'string' && prop.value.value.trim()) {
          selfNames.add(pascalCase(prop.value.value.trim()))
        }
      }
      addDeclaredComponentName(options)
      if (setup) {
        for (const stmt of setup.target.program.body) {
          if (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'CallExpression'
            && stmt.expression.callee.type === 'Identifier' && stmt.expression.callee.name === 'defineOptions'
            && stmt.expression.arguments[0]?.type === 'ObjectExpression') {
            addDeclaredComponentName(stmt.expression.arguments[0])
          }
        }
      }
      const reportUnknown = project.options.reportUnknownComponents !== false
      const globals = (project.modes.components !== 'off' || project.modes.directives !== 'off')
        ? project.globalRegistrations(file, analyzeOptions?.overrides)
        : undefined
      const unavailable = selfClosingSetup ? 'Expand the self-closing <script setup /> before adding imports.'
        : unresolvedMetadata ? UNRESOLVED_METADATA
        : hasScript && !setup ? 'This template requires a manual Options API binding.' : undefined
      const unavailableComponent = selfClosingSetup ? unavailable
        : unresolvedMetadata ? UNRESOLVED_METADATA
        : 'Could not safely edit the Options API components registry.'
      const templateOffset = template.loc.start.offset
      const unknownComponents = new Set<string>()
      const unknownDirectives = new Set<string>()
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const child of value) visit(child)
          return
        }
        if (!value || typeof value !== 'object' || !('type' in value)) return
        const node = value as {
          type: number; tag?: string; name?: string; content?: string; isStatic?: boolean
          loc?: { start: { offset: number } }
        }
        const offset = templateOffset + (node.loc?.start.offset ?? 0)
        if (node.type === 4 && !node.isStatic && typeof node.content === 'string') {
          const match = /^_ctx\.([$\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)(?![$\u200c\u200d\p{ID_Continue}])/u.exec(node.content)
          const name = match?.[1]
          const entry = name && registry.imports.get(name)
          const component = name && !entry && registry.components.get(name)
          if (entry && !bindings.has(entry.local) && !Object.hasOwn(metadata ?? {}, entry.local)) {
            add(entry, 'imports', offset, false, setup?.target,
              unavailable ?? (entry.type ? 'The registry exposes this name only as a type.' : undefined))
          }
          if (component && name === component.pascalName
            && !bindings.has(component.local) && !Object.hasOwn(metadata, component.local)) {
            add(component, 'components', offset, false, setup?.target, unavailable)
          }
        }
        if (node.type === 1 && node.tag && (components.has(node.tag) || components.has(`${node.tag}__self`))) {
          const componentName = pascalCase(node.tag)
          const entry = registry.components.get(node.tag) ?? registry.components.get(componentName)
          if (!entry && project.modes.components !== 'off' && reportUnknown
            && components.has(node.tag) && !components.has(`${node.tag}__self`) && !unresolvedMetadata
            && !selfNames.has(componentName)
            && !(setup && bindings.has(componentName))
            && !registeredComponents.names.has(kebabCase(componentName))
            && !globals?.components.has(componentName)
            && !project.options.ignoreComponents?.some(name => pascalCase(name) === componentName)
            && !unknownComponents.has(componentName)) {
            unknownComponents.add(componentName)
            const lines = source.slice(0, offset + 1).split(/\r\n|\r|\n/)
            analysis.findings.push({
              file, line: lines.length, column: lines.at(-1)!.length + 1, category: 'components', kind: 'component',
              name: node.tag, fixable: false,
              suggestion: 'Verify the component source and import it explicitly, or confirm its global registration.',
              reason: 'Vue could not resolve the template component and it is missing from the registry.',
            })
          }
          if (entry && !(setup && bindings.has(entry.local)) && !registeredComponents.names.has(entry.kebabName)) {
            const reuse = reuseImport(entry, normal)
            const canRegister = normal && options && registeredComponents.writable
            if (canRegister) {
              normal.target.registration ??= {
                options,
                components: registeredComponents.object, componentNames: [],
                directives: registeredDirectives.object, directiveEntries: [],
              }
              normal.target.registration.components ??= registeredComponents.object
            }
            add(entry, 'components', offset + 1, false, setup?.target ?? (canRegister ? normal.target : undefined),
              unresolvedMetadata || (hasScript && !setup && !canRegister) ? unavailableComponent : undefined,
              canRegister ? { kind: 'components', entry: entry.local, label: entry.local } : undefined, reuse)
          }
        }
        if (node.type === 7 && node.name && directives.has(node.name)) {
          const name = kebabCase(pascalCase(node.name))
          const local = `v${pascalCase(name)}`
          const entry = registry.directives.get(name)
          if (!entry && project.modes.directives !== 'off' && reportUnknown && !unresolvedMetadata
            && !(setup && bindings.has(local))
            && !registeredDirectives.names.has(name)
            && !globals?.directives.has(name)
            && !project.options.ignoreDirectives?.some(ignore => kebabCase(ignore.replace(/^v(?=[A-Z])/, '').replace(/^v-/, '')) === name)
            && !unknownDirectives.has(name)) {
            unknownDirectives.add(name)
            const lines = source.slice(0, offset).split(/\r\n|\r|\n/)
            analysis.findings.push({
              file, line: lines.length, column: lines.at(-1)!.length + 1, category: 'directives', kind: 'directive',
              name: `v-${name}`, fixable: false,
              suggestion: 'Verify the directive source and import it explicitly, or confirm its global registration.',
              reason: 'Vue could not resolve the template directive and it is missing from the registry.',
            })
          }
          const blockedDirectiveReason = analyzeOptions?.blockedDirectives?.get(name)
          if (entry && !(setup && bindings.has(entry.local)) && !registeredDirectives.names.has(name) && (!globals?.directives.has(name) || blockedDirectiveReason)) {
            const reuse = reuseImport(entry, normal)
            const canRegister = normal && options && registeredDirectives.writable
            if (canRegister) {
              normal.target.registration ??= {
                options,
                components: registeredComponents.object, componentNames: [],
                directives: registeredDirectives.object, directiveEntries: [],
              }
              normal.target.registration.directives ??= registeredDirectives.object
            }
            const camelName = name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase())
            const unavailableDirective = selfClosingSetup ? unavailable
              : unresolvedMetadata ? UNRESOLVED_METADATA
              : 'Could not safely edit the Options API directives registry.'
            add(entry, 'directives', offset, false, setup?.target ?? (canRegister ? normal.target : undefined),
              blockedDirectiveReason ?? (unresolvedMetadata || (hasScript && !setup && !canRegister) ? unavailableDirective : undefined),
              canRegister ? { kind: 'directives', entry: `${camelName}: ${entry.local}`, label: camelName } : undefined, reuse)
          }
        }
        for (const [key, child] of Object.entries(value)) {
          if (key !== 'ast' && key !== 'codegenNode' && key !== 'loc' && key !== 'hoists') visit(child)
        }
      }
      visit(compiled.ast)
    }
  }

  const claimed = new Map<string, ImportRequest>()
  const sharedRuntime = new Set([...pending.values()].filter(usage =>
    !usage.type && !usage.reason && !unverifiedEffects.has(usage.entry.local))
    .map(({ entry }) => JSON.stringify([entry.local, entry.filePath ?? entry.from, entry.exportName])))
  const requestFor = (entry: ImportEntry, type: boolean): ImportRequest => ({
    from: entry.filePath ? project.aliasFor(entry.filePath, entry.filePath.endsWith('.vue'), file)! : entry.from,
    local: entry.local, exportName: entry.exportName,
    type: type && !sharedRuntime.has(JSON.stringify([entry.local, entry.filePath ?? entry.from, entry.exportName])),
  })

  type UsageEvaluation = {
    request: ImportRequest
    binding?: ImportBinding
    /** The name is owned by a same-source type-only import that can be promoted for a runtime use. */
    typeImport?: ImportBinding
    /** Manual reason that is independent of whether an import can be inserted or promoted. */
    blocked?: string
    ambiguous?: string
  }
  const evaluateUsage = ({ entry, type, reason }: PendingUsage): UsageEvaluation => {
    const request = requestFor(entry, type)
    const binding = scriptImports.get(request.local)
    const crossRepository = !!entry.filePath && project.crossRepositoryImport(file, entry.filePath)
    const ambiguous = entry.filePath && /\.(?:[cm]?ts|tsx)$/.test(request.from)
      ? 'The source path cannot be shortened safely. Verify that the project accepts this explicit TypeScript extension.'
      : undefined
    const typeImport = !request.type && binding?.typeOnly && binding.imported === request.exportName
      && sameSource(binding.source, entry) ? binding : undefined
    const blocked = entry.unresolvedReason
      ?? (!request.type && entry.type ? 'The registry exposes this name only as a type.' : undefined)
      ?? reason
      ?? (request.type ? undefined : unverifiedEffects.get(request.local))
      ?? ambiguous
      ?? (crossRepository
        ? `The target module '${entry.filePath ? relative(project.root, entry.filePath) : entry.from}' belongs to a different Git repository. Keep this import inside the repository that owns the target instead of writing a host-only path.`
        : undefined)
    return { request, binding, typeImport, blocked, ambiguous }
  }

  // Only usages that can actually be fixed may promote their specifier; blocked ones keep the inline type.
  const upgradeNeeds = new Map<ImportDeclaration, Set<ImportBindingSpecifier>>()
  for (const usage of pending.values()) {
    const { typeImport, blocked } = evaluateUsage(usage)
    if (!typeImport || blocked) continue
    const needed = upgradeNeeds.get(typeImport.declaration) ?? new Set<ImportBindingSpecifier>()
    needed.add(typeImport.specifier)
    upgradeNeeds.set(typeImport.declaration, needed)
  }
  const plannedUpgrades = new Map<ImportBinding, ImportUpgrade>()
  for (const [declaration, needed] of upgradeNeeds) {
    const script = importSpecifiers.get([...needed][0])?.script
    const edit = script ? upgradeEdit(script.target.start, source, declaration, needed) : undefined
    if (!edit) continue
    for (const specifier of needed) {
      const binding = importSpecifiers.get(specifier)
      if (binding) plannedUpgrades.set(binding, edit)
    }
  }
  const describeConflict = (local: string, entry: ImportEntry): { reason: string; conflict: ImportConflict } => {
    const binding = scriptImports.get(local)
    if (binding?.typeOnly) {
      const alias = `${local}Type`
      const sameModule = sameSource(binding.source, entry)
      const sameExport = binding.imported === entry.exportName
      const conflict: ImportConflict = { kind: 'type-import', local, from: binding.source, sameModule, alias }
      if (sameModule && sameExport) return {
        reason: `The existing type-only import '${local}' from '${binding.source}' cannot be promoted in place. Split it into a runtime import and a separate 'import type' statement.`,
        conflict,
      }
      if (sameModule) return {
        reason: `The existing type import '${local}' from '${binding.source}' brings in '${binding.imported}', not '${entry.exportName}'. Add the runtime import separately and rename the type if needed, e.g. ${local} as ${alias}.`,
        conflict,
      }
      return {
        reason: `An existing type import '${local}' from '${binding.source}' owns this name. Keep the component name for the template and rename the type, e.g. import type { ${local} as ${alias} } from '${binding.source}'.`,
        conflict,
      }
    }
    if (binding) return {
      reason: `An existing import '${local}' from '${binding.source}' binds this name. Resolve the name clash before adding the runtime import.`,
      conflict: { kind: 'value-binding', local, from: binding.source },
    }
    if (declaredTypes.has(local)) {
      const alias = `${local}Type`
      return {
        reason: `A local type declaration '${local}' owns this name. Keep the component name for the template and rename the type, e.g. ${alias}.`,
        conflict: { kind: 'type-declaration', local, alias },
      }
    }
    return {
      reason: 'An existing top-level binding uses this import name.',
      conflict: { kind: 'value-binding', local },
    }
  }

  const upgraded = new Set<ImportBinding>()
  for (const usage of pending.values()) {
    const { entry, category, offset, type, target, register, reuse } = usage
    const { request, binding, typeImport, blocked, ambiguous } = evaluateUsage(usage)
    const previous = claimed.get(request.local)
    const canUpgrade = !!typeImport && !blocked && plannedUpgrades.has(typeImport)
    const collision = previous && (previous.from !== request.from || previous.exportName !== request.exportName || previous.type !== request.type)
    const declared = !reuse && scripts.some(script => script.scope.isDeclared(request.local, { mode: 'all' }))
    // A same-source type import that stays type-only because of another blocker is not a name conflict.
    const conflict = declared && !canUpgrade && !(typeImport && blocked)
      ? describeConflict(request.local, entry) : undefined
    if (ambiguous) diagnose('ambiguous-source', 'warning', ambiguous, offset, request.from)
    const manual = blocked
      ?? conflict?.reason
      ?? (collision ? 'Another finding requires a different import with the same local name.' : undefined)
    if (!manual) {
      if (!previous && !reuse) {
        claimed.set(request.local, request)
        if (canUpgrade && typeImport) upgraded.add(typeImport)
        else if (target) target.requests.push(request)
        else {
          analysis.createSetup ??= { lang: project.isTypeScript ? 'ts' : 'js', requests: [] }
          analysis.createSetup.requests.push(request)
        }
      }
      if (register) {
        if (register.kind === 'components') target?.registration?.componentNames.push(register.entry)
        else target?.registration?.directiveEntries.push(register.entry)
      }
    }
    const lines = source.slice(0, offset).split(/\r\n|\n|\r/)
    analysis.findings.push({
      file, line: lines.length, column: lines.at(-1)!.length + 1, category,
      kind: category === 'imports' ? type ? 'type' : 'import' : category === 'components' ? 'component' : 'directive',
      name: category === 'directives' ? (entry as ImportEntry & { name: string }).name : entry.local,
      suggestion: reuse && register ? `Register ${register.label} in ${register.kind}` : formatImport(request),
      fixable: !manual, ...(manual ? { reason: manual } : {}), ...(conflict ? { conflict: conflict.conflict } : {}),
    })
  }
  const appliedUpgrades = new Set<ImportDeclaration>()
  for (const binding of upgraded) {
    if (appliedUpgrades.has(binding.declaration)) continue
    appliedUpgrades.add(binding.declaration)
    const edit = plannedUpgrades.get(binding)
    if (edit) (binding.script.target.upgrades ??= []).push(edit)
  }
  analysis.status = scanStatus(analysis.diagnostics)
  return analysis
}
