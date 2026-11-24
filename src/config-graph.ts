import { readFileSync, realpathSync } from 'node:fs'
import { parseSync } from 'oxc-parser'
import type { Node, Program } from 'oxc-parser'
import { isReferenceIdentifier, ScopeTracker, ScopeTrackerImport, walk } from 'oxc-walker'
import { basename, dirname, isAbsolute, relative, resolve } from 'pathe'
import picomatch from 'picomatch'
import { globSync } from 'tinyglobby'
import { propertyName, referencedBindings, sourceOf, stringValue } from './config-ast'
import { configPath, isFile, readJsonc } from './project'
import { staticName } from './registry'
import { vueCompilerOptions } from './vue-compiler-options'
import type { CustomElementPredicate } from './vue-compiler-options'

export const CAPABILITIES = [
  'script-imports', 'template-components', 'template-directives', 'resolver-side-effects',
  'generated-type-declarations', 'generated-eslint-globals',
] as const
export type AutoImportCapability = (typeof CAPABILITIES)[number]
export type AutoImportPlugin = 'unplugin-auto-import' | 'unplugin-vue-components' | 'vite-vue-explicit-imports'
export type ConfigKind = 'vite' | 'vitest' | 'shared'
export type GeneratedFileKind = 'imports-dts' | 'components-dts' | 'unimport-items' | 'eslint-globals'
export interface SourceSpan { start: number; end: number }
type StaticValue = string | number | boolean | null | StaticValue[] | { [key: string]: StaticValue }
export interface ResolverOption {
  expression: string
  name?: string
  package?: string
  importStyle?: string | boolean
  mayHaveSideEffects: boolean
}
export interface PluginOptions {
  dts?: false | string
  eslintrc?: { enabled: boolean; filepath: string }
  dumpUnimportItems?: false | string
  imports?: StaticValue
  presets?: StaticValue
  dirs?: StaticValue
  globs?: StaticValue
  directives?: boolean
  resolvers?: ResolverOption[]
  include?: StaticValue
  exclude?: StaticValue
}
export type PluginDynamicRisk = 'non-editable' | 'unknown-outputs' | 'unknown-side-effects' | 'unknown-directives' | 'unknown-sources'

export interface PluginUsage {
  plugin: AutoImportPlugin
  configFile: string
  configKind: ConfigKind
  callSpan: SourceSpan
  importSpan: SourceSpan
  importSpecifier: string
  localName: string
  arrayElementSpan?: SourceSpan
  options: PluginOptions
  capabilities: AutoImportCapability[]
  dynamic: boolean
  dynamicReasons: string[]
  dynamicRisks: PluginDynamicRisk[]
}
export interface ConfigConsumer {
  file: string
  kind: 'eslint' | 'oxlint' | 'script' | 'typescript' | ConfigKind
  targetFile: string
  removableSafely: boolean
  reason: string
  span?: SourceSpan
  jsonPath?: (string | number)[]
  coverage?: 'explicit' | 'glob'
}
export interface GeneratedFile {
  path: string
  exists: boolean
  empty: boolean | undefined
  kind: GeneratedFileKind
  generators: PluginUsage[]
  consumers: ConfigConsumer[]
  capabilities: AutoImportCapability[]
  safeToDelete: boolean
}
export interface ManualReviewItem {
  file: string
  code: 'unparsed-config' | 'dynamic-config' | 'resolver-side-effects' | 'external-config' | 'complex-eslint'
    | 'oxlint-consumer' | 'script-consumer' | 'unreadable-generated-file'
  reason: string
  span?: SourceSpan
  /** Generated file this consumer review is about, when known. */
  targetFile?: string
}
export interface ConfigScriptReference {
  file: string
  /** Package script name that mentions the generated file. */
  script: string
  targetFile: string
  reason: string
}

export interface ConfigDependencyGraph {
  root: string
  workspaceRoot?: string
  configs: { file: string; kind: ConfigKind; imports: string[]; dynamic: boolean }[]
  vueCompilerOptions: { file: string; resolution: 'static' | 'runtime' | 'default'; predicate?: CustomElementPredicate }[]
  plugins: PluginUsage[]
  dependencies: { file: string; section: 'dependencies' | 'devDependencies'; plugin: AutoImportPlugin; version: string }[]
  generatedFiles: GeneratedFile[]
  manualReview: ManualReviewItem[]
  /** Package script mentions that are surfaced for review but never edited automatically. */
  scriptReferences: ConfigScriptReference[]
}
export interface DiscoverConfigOptions { root?: string; config?: string }

const extensions = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs']
const scriptFile = /\.[cm]?[jt]s$/
const conventional = {
  'imports-dts': 'auto-imports.d.ts',
  'components-dts': 'components.d.ts',
  'unimport-items': '.unimport-items.json',
  'eslint-globals': '.eslintrc-auto-import.json',
} as const
const generatedKinds = Object.keys(conventional) as GeneratedFileKind[]
const pluginNames: AutoImportPlugin[] = ['unplugin-auto-import', 'unplugin-vue-components', 'vite-vue-explicit-imports']
const span = ({ start, end }: SourceSpan): SourceSpan => ({ start, end })
const outsideRelative = (path: string) => path === '..' || path.startsWith('../') || isAbsolute(path)
const outside = (root: string, file: string) => outsideRelative(relative(root, file))

function objectProperties(node?: Node | null): Map<string, Node> | undefined {
  if (node?.type !== 'ObjectExpression') return
  const properties = new Map<string, Node>()
  for (const property of node.properties) {
    if (property.type !== 'Property' || property.kind !== 'init' || property.method) return
    const name = propertyName(property)
    if (name === undefined) return
    properties.set(name, property.value)
  }
  return properties
}

function staticValue(node: Node | undefined, identifier?: (node: Node) => StaticValue | undefined): StaticValue | undefined {
  if (identifier && node?.type === 'Identifier') return identifier(node)
  if (identifier && (node?.type === 'TSAsExpression' || node?.type === 'TSSatisfiesExpression' || node?.type === 'ParenthesizedExpression')) {
    return staticValue(node.expression, identifier)
  }
  if (node?.type === 'Literal') {
    if ('regex' in node) return `/${node.regex.pattern}/${node.regex.flags}`
    if (node.value === null || ['string', 'number', 'boolean'].includes(typeof node.value)) return node.value as StaticValue
  }
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0]?.value.cooked ?? undefined
  if (node?.type === 'ArrayExpression') {
    const values: StaticValue[] = []
    for (const item of node.elements) {
      if (identifier && item?.type === 'SpreadElement') {
        const spread = staticValue(item.argument, identifier)
        if (!Array.isArray(spread)) return
        values.push(...spread)
      } else {
        const value = staticValue(item ?? undefined, identifier)
        if (value === undefined) return
        values.push(value)
      }
    }
    return values
  }
  if (identifier && node?.type === 'ObjectExpression' && node.properties.some(item => item.type === 'SpreadElement')) {
    const result: Record<string, StaticValue> = Object.create(null)
    for (const item of node.properties) {
      if (item.type === 'SpreadElement') {
        const spread = staticValue(item.argument, identifier)
        if (!spread || typeof spread !== 'object' || Array.isArray(spread)) return
        Object.assign(result, spread)
      } else {
        const name = item.computed ? undefined : propertyName(item)
        if (name === undefined || item.kind !== 'init' || item.method) return
        const value = staticValue(item.value, identifier)
        if (value === undefined) return
        result[name] = value
      }
    }
    return result
  }
  const props = objectProperties(node)
  if (props) {
    const entries = [...props].map(([key, value]) => [key, staticValue(value, identifier)] as const)
    if (entries.every((entry): entry is readonly [string, StaticValue] => entry[1] !== undefined)) return Object.fromEntries(entries)
  }
}

function jsProgram(file: string, source: string): Program {
  const result = parseSync(file, source)
  if (result.errors.length) throw new Error(result.errors.map(error => error.message).join('\n'))
  return result.program
}

function localConfig(from: string, specifier: string): string | undefined {
  const path = resolve(dirname(from), specifier)
  const extension = path.match(/\.[cm]?js$/)?.[0]
  return [path, ...extensions.map(ext => path + '.' + ext),
    ...(extension ? extensions.map(ext => path.slice(0, -extension.length) + '.' + ext) : []),
    ...extensions.map(ext => resolve(path, 'index.' + ext))].find(file => scriptFile.test(file) && isFile(file))
}

function generatedEmpty(file: GeneratedFile): boolean {
  const source = readFileSync(file.path, 'utf8')
  if (file.kind === 'eslint-globals' || file.kind === 'unimport-items') {
    const data = JSON.parse(source)
    if (file.kind === 'eslint-globals' && data && typeof data === 'object' && 'globals' in data) {
      return Object.keys(data).length === 1 && !!data.globals && typeof data.globals === 'object'
        && Object.keys(data.globals).length === 0
    }
    return !!data && typeof data === 'object' && Object.keys(data).length === 0
  }
  const hasDeclarations = (node: Node): boolean => {
    if (node.type === 'Program' || node.type === 'TSModuleBlock') return node.body.some(hasDeclarations)
    if (node.type === 'TSModuleDeclaration') return !!node.body && hasDeclarations(node.body)
    if (node.type === 'ExportNamedDeclaration') return !!node.source || !!node.specifiers.length
      || (!!node.declaration && hasDeclarations(node.declaration))
    if (node.type === 'TSInterfaceDeclaration' && ['GlobalComponents', 'GlobalDirectives', 'ComponentCustomDirectives'].includes(node.id.name)) {
      return node.body.body.length > 0 || !!node.extends?.length
    }
    if (node.type === 'ImportDeclaration') return !node.specifiers.length
    return true
  }
  const program = jsProgram(file.path, source)
  return !hasDeclarations(program) && !parseSync(file.path, source).comments.some(comment => comment.value.trim().startsWith('/ <reference'))
}

type Binding = { source: string; imported: string; declaration: Node }
function pluginOptions(
  plugin: AutoImportPlugin, argument: Node | undefined, source: string, bindingFor: (name: string) => Binding | undefined,
  readSourceOption: (node: Node | undefined) => StaticValue | undefined,
  risks: Map<PluginDynamicRisk, string>, reviewResolver: (resolver: ResolverOption) => void,
): { options: PluginOptions; capabilities: AutoImportCapability[] } {
  const properties = objectProperties(argument)
  if (argument && !properties) risks.set('non-editable', 'Plugin options are computed or contain spreads.')
  const capabilities = new Set<AutoImportCapability>()
  const options: PluginOptions = {}
  const value = (key: string, risk?: PluginDynamicRisk) => {
    const node = properties?.get(key)
    const result = risk === 'unknown-sources' ? readSourceOption(node) : staticValue(node)
    if (node && result === undefined && risk) risks.set(risk, `Option "${key}" is dynamic.`)
    return result
  }
  const output = (key: string, fallback: string, enabled: boolean): string | false => {
    const setting = value(key, 'unknown-outputs')
    if (typeof setting === 'string' && setting) return setting
    if (setting === false) return false
    if (setting === true || enabled) return fallback
    return false
  }

  if (plugin === 'vite-vue-explicit-imports') {
    for (const key of properties?.keys() ?? []) value(key, 'non-editable')
    return { options, capabilities: [] }
  }

  const importsPlugin = plugin === 'unplugin-auto-import'
  options.dts = output('dts', './' + conventional[importsPlugin ? 'imports-dts' : 'components-dts'], true)
  options.dirs = value('dirs', 'unknown-sources') ?? (importsPlugin ? undefined : ['src/components'])
  for (const key of ['include', 'exclude'] as const) options[key] = value(key)
  if (options.dts) capabilities.add('generated-type-declarations')
  if (importsPlugin) {
    options.imports = value('imports', 'unknown-sources')
    options.presets = value('presets', 'unknown-sources')
    options.dumpUnimportItems = output('dumpUnimportItems', conventional['unimport-items'], false)
    const eslint = value('eslintrc', 'unknown-outputs')
    const settings = eslint && typeof eslint === 'object' && !Array.isArray(eslint) ? eslint : undefined
    options.eslintrc = { enabled: eslint === true || settings?.enabled === true,
      filepath: typeof settings?.filepath === 'string' ? settings.filepath : './' + conventional['eslint-globals'] }
    if (options.eslintrc.enabled) capabilities.add('generated-eslint-globals')
  } else {
    options.globs = value('globs', 'unknown-sources')
    options.directives = value('directives', 'unknown-directives') !== false
    if (options.directives) capabilities.add('template-directives')
  }

  const resolvers = properties?.get('resolvers')
  const entries = resolvers?.type === 'ArrayExpression' ? resolvers.elements : resolvers ? [resolvers] : []
  options.resolvers = entries.flatMap(node => {
    if (!node) return []
    const callee = node.type === 'CallExpression' && node.callee.type === 'Identifier' ? node.callee.name : undefined
    const binding = callee ? bindingFor(callee) : undefined
    const name = binding ? binding.imported : callee ?? (node.type === 'Identifier' ? node.name : undefined)
    const known = !!binding && binding.source === 'unplugin-vue-components/resolvers'
      && (name === 'ElementPlusResolver' || name === 'AntDesignVueResolver')
    const args = node.type === 'CallExpression' ? node.arguments : []
    const resolverOptions = objectProperties(args[0])
    const style = staticValue(resolverOptions?.get('importStyle'))
    if (!known || (args.length && (!resolverOptions || [...resolverOptions.values()].some(item => staticValue(item) === undefined)))) {
      risks.set('unknown-side-effects', 'Resolver configuration cannot be fully evaluated.')
    }
    const resolver = { expression: source.slice(node.start, node.end), name,
      package: known ? name === 'ElementPlusResolver' ? 'element-plus' : 'ant-design-vue' : undefined,
      importStyle: typeof style === 'string' || typeof style === 'boolean' ? style : undefined,
      mayHaveSideEffects: !known || style !== false }
    if (!known) reviewResolver(resolver)
    return [resolver]
  })
  if (options.resolvers.some(resolver => resolver.mayHaveSideEffects)) capabilities.add('resolver-side-effects')
  const nonEmpty = (option: StaticValue | undefined) => Array.isArray(option) ? !!option.length
    : option && typeof option === 'object' ? !!Object.keys(option).length : !!option
  const configured = (key: 'imports' | 'presets' | 'dirs' | 'globs') => {
    const setting = options[key]
    return setting === undefined ? properties?.has(key) : nonEmpty(setting)
  }
  if (importsPlugin && (options.resolvers.length || configured('imports') || configured('presets') || configured('dirs')
    || !['imports', 'presets', 'dirs', 'resolvers'].some(key => properties?.has(key)))) capabilities.add('script-imports')
  if (!importsPlugin && (configured('dirs') || configured('globs') || options.resolvers.length)) capabilities.add('template-components')
  return { options, capabilities: CAPABILITIES.filter(capability => capabilities.has(capability)) }
}

type JsonConfig = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  scripts?: Record<string, unknown>
  workspaces?: unknown
  eslintConfig?: JsonConfig
  extends?: string | string[]
  references?: { path: string }[]
  include?: string[]
  files?: string[]
  exclude?: string[]
  compilerOptions?: { types?: string[]; typeRoots?: string[]; outDir?: string; declarationDir?: string }
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value : [value])
  .filter((item): item is string => typeof item === 'string')

/** A bare basename only identifies one generated file when it is unique in the project. */
const byBasenameMatches = (generatedFiles: { path: string }[], item: { path: string }) =>
  generatedFiles.filter(other => basename(other.path) === basename(item.path)).length === 1

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function scriptMentions(script: string, token: string, allowDirPrefix: boolean): boolean {
  const escaped = escapeRegExp(token)
  const prefix = allowDirPrefix ? '(?:^|[\\s\'"`=(,;:/\\\\])' : '(?:^|[\\s\'"`=(,;:])(?:\\./)?'
  const suffix = '(?=$|[\\s\'"`),;|&<>:\\]])'
  return new RegExp(`${prefix}${escaped}${suffix}`).test(script)
}

const FS_MODULES = new Set(['fs', 'node:fs'])

function isFsRequire(node: Node | null | undefined): boolean {
  return node?.type === 'CallExpression' && !node.optional
    && node.callee.type === 'Identifier' && node.callee.name === 'require'
    && node.arguments.length === 1 && FS_MODULES.has(stringValue(node.arguments[0]) ?? '')
}

function collectFsBinding(statement: Node, fsModules: Set<string>, existsFns: Set<string>): boolean {
  if (statement.type === 'ImportDeclaration') {
    if (!FS_MODULES.has(stringValue(statement.source) ?? '')) return false
    for (const specifier of statement.specifiers) {
      if (specifier.type === 'ImportDefaultSpecifier' || specifier.type === 'ImportNamespaceSpecifier') {
        fsModules.add(specifier.local.name)
      } else if (specifier.type === 'ImportSpecifier' && staticName(specifier.imported) === 'existsSync') {
        existsFns.add(specifier.local.name)
      } else {
        return false
      }
    }
    return true
  }
  if (statement.type !== 'VariableDeclaration' || statement.declarations.length === 0) return false
  for (const declarator of statement.declarations) {
    const { id, init } = declarator
    if (isFsRequire(init)) {
      if (id.type === 'Identifier') {
        fsModules.add(id.name)
        continue
      }
      if (id.type === 'ObjectPattern' && id.properties.length > 0 && id.properties.every(prop =>
        prop.type === 'Property' && propertyName(prop) === 'existsSync' && prop.value.type === 'Identifier')) {
        for (const prop of id.properties) {
          if (prop.type === 'Property' && prop.value.type === 'Identifier') existsFns.add(prop.value.name)
        }
        continue
      }
      return false
    }
    if (id.type === 'Identifier' && init?.type === 'MemberExpression' && !init.computed && !init.optional
      && init.property.type === 'Identifier' && init.property.name === 'existsSync'
      && ((init.object.type === 'Identifier' && fsModules.has(init.object.name)) || isFsRequire(init.object))) {
      existsFns.add(id.name)
      continue
    }
    return false
  }
  return true
}

/** A condition made only of positive existsSync(staticPath) checks joined by `&&`/`||`. */
function absenceCondition(node: Node, fsModules: Set<string>, existsFns: Set<string>, targetName: string): { valid: boolean; matched: boolean } {
  if (node.type === 'ParenthesizedExpression') return absenceCondition(node.expression, fsModules, existsFns, targetName)
  if (node.type === 'LogicalExpression' && (node.operator === '||' || node.operator === '&&')) {
    const left = absenceCondition(node.left, fsModules, existsFns, targetName)
    if (!left.valid) return { valid: false, matched: false }
    const right = absenceCondition(node.right, fsModules, existsFns, targetName)
    return { valid: right.valid, matched: left.matched || right.matched }
  }
  if (node.type !== 'CallExpression' || node.optional || node.arguments.length !== 1) return { valid: false, matched: false }
  const arg = stringValue(node.arguments[0])
  if (arg === undefined) return { valid: false, matched: false }
  const { callee } = node
  const isExistsCall = (callee.type === 'Identifier' && existsFns.has(callee.name))
    || (callee.type === 'MemberExpression' && !callee.computed && !callee.optional
      && callee.property.type === 'Identifier' && callee.property.name === 'existsSync'
      && ((callee.object.type === 'Identifier' && (fsModules.has(callee.object.name) || (callee.object.name === 'fs' && !existsFns.has('fs'))))
        || isFsRequire(callee.object)))
  if (!isExistsCall) return { valid: false, matched: false }
  return { valid: true, matched: basename(arg) === targetName }
}

function isAbsenceExit(statement: Node): boolean {
  if (statement.type === 'BlockStatement') {
    const statements = statement.body.filter(item => item.type !== 'EmptyStatement')
    return statements.length === 1 && isAbsenceExit(statements[0])
  }
  if (statement.type === 'ExpressionStatement') {
    const expr = statement.expression
    if (expr.type !== 'CallExpression' || expr.optional || expr.arguments.length !== 1) return false
    const { callee, arguments: [arg] } = expr
    return callee.type === 'MemberExpression' && !callee.computed && !callee.optional
      && callee.object.type === 'Identifier' && callee.object.name === 'process'
      && callee.property.type === 'Identifier' && callee.property.name === 'exit'
      && arg.type === 'Literal' && typeof arg.value === 'number' && arg.value !== 0
  }
  if (statement.type === 'ThrowStatement') {
    const arg = statement.argument
    if (stringValue(arg) !== undefined) return true
    return arg.type === 'NewExpression' && arg.callee.type === 'Identifier' && arg.callee.name === 'Error'
      && arg.arguments.length <= 1 && (arg.arguments.length === 0 || stringValue(arg.arguments[0]) !== undefined)
  }
  return false
}

function extractNodeEvalCode(script: string): string | undefined {
  const single = /^node\s+(?:-e|--eval)\s+'([^']*)'\s*;?$/.exec(script)
  if (single) return single[1]
  const double = /^node\s+(?:-e|--eval)\s+"((?:[^"\\$`]|\\.)*)"\s*;?$/.exec(script)
  if (double) return double[1].replace(/\\(["\\$`])/g, '$1')
}

/**
 * A script that only asserts the generated file is absent (for example a build check) does not
 * consume it. The whole script must be a pure absence check; composite or ambiguous scripts are
 * treated as consumers.
 */
function assertsAbsence(script: string, target: string): boolean {
  const trimmed = script.trim()
  const name = basename(target)

  // Shell form: the whole command is `test ! -f file` or `[ ! -e file ]`.
  const arg = `(?:'[^']*'|"[^"]*"|[^\\s'"&|;\`$()<>\\n]+)`
  const shellMatch = new RegExp(`^(?:(?:test\\s+)?!\\s+-[ef]\\s+(${arg})|\\[\\s*!\\s+-[ef]\\s+(${arg})\\s*\\])\\s*;?$`).exec(trimmed)
  if (shellMatch) {
    const raw = shellMatch[1] ?? shellMatch[2]
    const unquoted = (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
      ? raw.slice(1, -1) : raw
    return !/[;&|`$()<>\n]/.test(unquoted) && basename(unquoted) === name
  }

  // Inline Node form: whole command is `node -e "<pure fs bindings + if (<positive existsSync>) exit/throw>"`.
  const code = extractNodeEvalCode(trimmed)
  if (!code) return false
  const parsed = parseSync('script.js', code, { sourceType: 'unambiguous' })
  if (parsed.errors.length > 0) return false

  const fsModules = new Set<string>()
  const existsFns = new Set<string>()
  let seenCheck = false
  let matchedTarget = false
  for (const statement of parsed.program.body) {
    if (statement.type === 'EmptyStatement') continue
    if (!seenCheck && collectFsBinding(statement, fsModules, existsFns)) continue
    if (statement.type === 'IfStatement') {
      if (statement.alternate) return false
      const condition = absenceCondition(statement.test, fsModules, existsFns, name)
      if (!condition.valid || !isAbsenceExit(statement.consequent)) return false
      seenCheck = true
      if (condition.matched) matchedTarget = true
      continue
    }
    return false
  }
  return seenCheck && matchedTarget
}

function tsPatternMatches(pattern: string, path: string): boolean {
  if (!pattern) return !outsideRelative(path)
  if (pattern === path) return true
  if (!/[*?]/.test(pattern)) return path.startsWith(pattern.replace(/\/$/, '') + '/')
  return picomatch(pattern, { dot: true, nonegate: true, nobrace: true, noextglob: true, nobracket: true })(path)
}

function unusedEslintReaders(program: Program): Map<Node, Node> {
  const used = referencedBindings(program)
  const readers = new Map<Node, Node>()
  const fsReader = (name: string) => program.body.some(statement => statement.type === 'ImportDeclaration'
    && ['fs', 'node:fs'].includes(statement.source.value) && statement.specifiers.some(specifier =>
      specifier.type === 'ImportSpecifier' && specifier.local.name === name && staticName(specifier.imported) === 'readFileSync'))
  const scope = new ScopeTracker()
  walk(program, { scopeTracker: scope })
  const boundRequire = scope.isDeclared('require')
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration' && statement.specifiers.every(specifier => !used.has(specifier))) {
      readers.set(statement.source, statement)
    }
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const' || statement.declarations.length !== 1) continue
    const [declaration] = statement.declarations
    const { id, init } = declaration
    if (id.type !== 'Identifier' || used.has(id) || init?.type !== 'CallExpression' || init.callee.type !== 'Identifier'
      || init.optional) continue
    const name = init.callee.name
    const argument = init.arguments[0]
    if (argument && (name === 'require' ? !boundRequire : fsReader(name))
      && init.arguments.every(item => stringValue(item) !== undefined)) readers.set(argument, statement)
  }
  return readers
}

/** Build a read-only graph. Paths and source spans are absolute and UTF-16 offsets, respectively. */
export function discoverConfigDependencies({ root = process.cwd(), config }: DiscoverConfigOptions = {}): ConfigDependencyGraph {
  root = resolve(root)
  const graph: ConfigDependencyGraph = { root, configs: [], vueCompilerOptions: [], plugins: [], dependencies: [],
    generatedFiles: [], manualReview: [], scriptReferences: [] }
  const generated = new Map<string, GeneratedFile>()
  const configEntries = new Map<string, ConfigKind>()
  const optionSpans = new Map<PluginUsage, SourceSpan>()
  const configPrograms = new Map<string, Program>()
  const packageFiles = new Set<string>()
  const review = (file: string, code: ManualReviewItem['code'], reason: string, location?: SourceSpan,
    targetFile?: string) =>
    graph.manualReview.push({ file, code, reason, ...(location && { span: location }), ...(targetFile && { targetFile }) })
  function read<T>(file: string, parse: () => T): T | undefined {
    try { return parse() } catch (error) {
      review(file, 'unparsed-config', error instanceof Error ? error.message : String(error))
    }
  }
  const files = (patterns: string | string[]) => globSync(patterns, { cwd: root, absolute: true, dot: true }).sort()
  const addGenerated = (path: string, kind: GeneratedFileKind, usage?: PluginUsage) => {
    const file = generated.get(path) ?? {
      path, kind, exists: isFile(path), empty: undefined, generators: [], consumers: [], capabilities: [], safeToDelete: false,
    }
    if (file.kind !== kind) review(path, 'dynamic-config', 'Different generated output kinds share this path.')
    if (usage) file.generators.push(usage)
    generated.set(path, file)
    return file
  }

  for (let directory = root; ; directory = dirname(directory)) {
    const manifest = resolve(directory, 'package.json')
    if (directory === root && isFile(manifest)) packageFiles.add(manifest)
    const hasWorkspace = isFile(resolve(directory, 'pnpm-workspace.yaml'))
      || (isFile(manifest) && !!read(manifest, () => readJsonc<JsonConfig>(manifest))?.workspaces)
    if (hasWorkspace) {
      graph.workspaceRoot = directory
      if (isFile(manifest)) packageFiles.add(manifest)
      break
    }
    if (dirname(directory) === directory) break
  }

  for (const kind of ['vite', 'vitest'] as const) {
    const ext = '{' + extensions.join(',') + '}'
    for (const file of files([`${kind}.config.${ext}`, `${kind}.*.config.${ext}`, `${kind}.config.*.${ext}`])) {
      configEntries.set(file, kind)
    }
  }
  if (config !== undefined) {
    const file = resolve(root, config)
    if (!configEntries.has(file)) configEntries.set(file, basename(file).startsWith('vitest.') ? 'vitest' : 'vite')
  }
  for (const kind of generatedKinds) addGenerated(resolve(root, conventional[kind]), kind)
  for (const kind of ['imports-dts', 'components-dts'] as const) {
    for (const file of files([`src/${conventional[kind]}`, `src/*.${conventional[kind]}`])) addGenerated(file, kind)
  }

  for (const [file, kind] of configEntries) {
    const entry = { file, kind, imports: [] as string[], dynamic: false }
    graph.configs.push(entry)
    if (outside(root, file)) {
      review(file, 'external-config', 'Configuration is shared outside the project root.')
      for (let directory = dirname(file); dirname(directory) !== directory; directory = dirname(directory)) {
        const manifest = resolve(directory, 'package.json')
        if (isFile(manifest)) {
          packageFiles.add(manifest)
          break
        }
      }
    }
    const source = read(file, () => readFileSync(file, 'utf8'))
    const program = source === undefined ? undefined : read(file, () => jsProgram(file, source))
    if (!program || source === undefined) {
      entry.dynamic = true
      continue
    }
    configPrograms.set(file, program)
    const scope = new ScopeTracker({ preserveExitedScopes: true })
    const localOptions = new Map<Node, Node>()
    const topLevelConstants = new Map<Node, Node>()
    const staticReferences = new Map<Node, Node>()
    const opaquePresets = new Map<Node, string>()
    const escapedConstants = new Set<Node>()
    const commonJs = new Map<Node, Binding>()
    const boundRequires = new Set<Node>()
    walk(program, {
      scopeTracker: scope,
      enter(node, parent) {
        const specifier = sourceOf(node)
        if (specifier?.startsWith('.') && !/\.d\.[cm]?ts$/.test(specifier)) {
          const imported = localConfig(file, specifier)
          if (imported) {
            if (!entry.imports.includes(imported)) entry.imports.push(imported)
            if (!configEntries.has(imported)) configEntries.set(imported, 'shared')
          } else if (!/\.(json|jsonc|ya?ml)$/.test(specifier)) {
            entry.dynamic = true
            review(file, 'dynamic-config', `Could not resolve relative configuration import ${specifier}.`, span(node))
          }
        }
        if (node.type === 'VariableDeclarator' && node.init && parent?.type === 'VariableDeclaration' && parent.kind === 'const') {
          const imported = program.body.includes(parent) && node.init.type === 'CallExpression' ? sourceOf(node.init) : undefined
          if (imported && (node.id.type === 'Identifier' || node.id.type === 'ObjectPattern')) boundRequires.add(node.init)
          if (node.id.type === 'Identifier') {
            if (program.body.includes(parent)) {
              topLevelConstants.set(node.id, node.init)
              if (objectProperties(node.init)) localOptions.set(node.id, node.init)
            }
            if (imported) commonJs.set(node.id, { source: imported, imported: 'default', declaration: parent })
          } else if (node.id.type === 'ObjectPattern' && imported) {
            for (const property of node.id.properties) {
              if (property.type !== 'Property' || property.value.type !== 'Identifier') continue
              const name = propertyName(property)
              if (name) commonJs.set(property.value, { source: imported, imported: name, declaration: parent })
            }
          }
        }
      },
    })
    scope.freeze()

    const bindingFor = (name: string): Binding | undefined => {
      const declaration = scope.getDeclaration(name)
      if (declaration instanceof ScopeTrackerImport) {
        const specifier = declaration.node
        const imported = sourceOf(declaration.importNode)
        if (!imported || (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type')) return
        return { source: imported, imported: specifier.type === 'ImportSpecifier'
          ? staticName(specifier.imported) ?? name : 'default', declaration: declaration.importNode }
      }
      if (declaration?.type === 'Variable') return commonJs.get(declaration.node)
    }
    const pluginFor = (binding: Binding) => pluginNames.find(name => {
      if (binding.source !== name && !binding.source.startsWith(name + '/')) return false
      if (binding.source === 'unplugin-vue-components/resolvers') return false
      if (name === 'vite-vue-explicit-imports') return ['default', 'explicitImports'].includes(binding.imported)
      return binding.imported === 'default'
        || binding.imported === (name === 'unplugin-auto-import' ? 'AutoImport' : 'Components')
    })
    walk(program, {
      scopeTracker: scope,
      enter(node, parent) {
        if (node.type !== 'Identifier' || !isReferenceIdentifier(node, parent)) return
        const declaration = scope.getDeclaration(node.name)
        if (declaration instanceof ScopeTrackerImport && declaration.importNode.source.value === 'unplugin-vue-router'
          && declaration.importNode.importKind !== 'type' && declaration.node.type === 'ImportSpecifier'
          && declaration.node.importKind !== 'type' && staticName(declaration.node.imported) === 'VueRouterAutoImports') {
          staticReferences.set(node, declaration.node)
          opaquePresets.set(declaration.node, 'VueRouterAutoImports')
        }
        if (declaration?.type === 'Variable') staticReferences.set(node, declaration.node)
        if (declaration && (parent?.type === 'AssignmentExpression' || parent?.type === 'UpdateExpression'
          || parent?.type === 'MemberExpression' || parent?.type === 'CallExpression')) escapedConstants.add(declaration.node)
        const usedAsOptions = parent?.type === 'CallExpression' && parent.arguments[0] === node
          && parent.callee.type === 'Identifier' && bindingFor(parent.callee.name)
        if (declaration?.type === 'Variable' && (!usedAsOptions || (!pluginFor(usedAsOptions) && usedAsOptions.source !== '@vitejs/plugin-vue'))) localOptions.delete(declaration.node)
      },
    })
    for (const binding of escapedConstants) {
      const initializer = topLevelConstants.get(binding)
      if (!initializer) continue
      walk(initializer, { enter(node) {
        const captured = staticReferences.get(node)
        if (captured) escapedConstants.add(captured)
      } })
    }
    function readSourceOption(node: Node | undefined, seen = new Set<Node>()): StaticValue | undefined {
      return staticValue(node, identifier => {
        const binding = staticReferences.get(identifier)
        if (!binding || seen.has(binding) || escapedConstants.has(binding)) return
        const preset = opaquePresets.get(binding)
        if (preset) return preset
        return readSourceOption(topLevelConstants.get(binding), new Set([...seen, binding]))
      })
    }
    const ancestors: Node[] = []
    walk(program, {
      scopeTracker: scope,
      enter(node, parent) {
        const specifier = sourceOf(node)
        if (specifier && node.type !== 'ImportDeclaration' && !boundRequires.has(node)
          && pluginNames.some(name => specifier === name || specifier.startsWith(name + '/'))) {
          entry.dynamic = true
          review(file, 'dynamic-config', `Plugin module ${specifier} is loaded or re-exported outside a static binding.`, span(node))
        }
        if (node.type === 'Property' && propertyName(node) === 'root' && staticValue(node.value) !== '.') {
          entry.dynamic = true
          review(file, 'dynamic-config', 'Verify generated output paths against the configured root.', span(node))
        }
        if (node.type === 'Identifier' && isReferenceIdentifier(node, parent)
          && (parent?.type !== 'CallExpression' || parent.callee !== node)) {
          const binding = bindingFor(node.name)
          if (binding && pluginFor(binding)) {
            entry.dynamic = true
            review(file, 'dynamic-config', 'Plugin factory is passed or referenced indirectly.', span(node))
          }
        }
        const isPlugins = node.type === 'Property' && propertyName(node) === 'plugins' && parent?.type === 'ObjectExpression'
        if (isPlugins && (node.value.type !== 'ArrayExpression' || node.value.elements.some(item => item?.type === 'SpreadElement'))) {
          entry.dynamic = true
          review(file, 'dynamic-config', 'The plugins array is computed or contains spreads.', span(node.value))
        }
        if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
          const localName = node.callee.name
          const binding = bindingFor(localName)
          if (binding?.source === '@vitejs/plugin-vue') {
            const argument = node.arguments[0]
            const declaration = argument?.type === 'Identifier' ? scope.getDeclaration(argument.name) : undefined
            const local = declaration?.type === 'Variable' ? localOptions.get(declaration.node) : undefined
            const predicate = vueCompilerOptions(local ?? argument)
            graph.vueCompilerOptions.push({ file, resolution: predicate === 'unknown' ? 'runtime' : predicate ? 'static' : 'default',
              ...(typeof predicate === 'function' && { predicate }) })
          }
          const plugin = binding && pluginFor(binding)
          if (plugin && binding) {
            const reasons = new Set<string>()
            const risks = new Map<PluginDynamicRisk, string>()
            let element: Node = node
            let depth = ancestors.length - 1
            while (ancestors[depth]?.type === 'ParenthesizedExpression') element = ancestors[depth--]
            const array = ancestors[depth]
            const property = ancestors[depth - 1]
            const direct = array?.type === 'ArrayExpression' && property?.type === 'Property'
              && property.value === array && propertyName(property) === 'plugins'
            if (!direct) reasons.add('Plugin call is outside a direct plugins array.')
            if (direct && array.elements.some(item => item?.type === 'SpreadElement')) reasons.add('Plugins array contains spreads.')
            const isConfigWrapperCall = (candidate: Node) => candidate.type === 'CallExpression'
              && candidate.callee.type === 'Identifier'
              && ['defineConfig', 'mergeConfig', 'defineProject'].includes(candidate.callee.name)
            const countOwnReturns = (body: Node): number => {
              let count = 0
              walk(body, {
                enter(child) {
                  if (child !== body && (child.type === 'FunctionDeclaration' || child.type === 'FunctionExpression' || child.type === 'ArrowFunctionExpression')) {
                    this.skip()
                    return
                  }
                  if (child.type === 'ReturnStatement') count++
                },
              })
              return count
            }
            const isTopLevelConfigFactory = (fnIndex: number): boolean => {
              const fn = ancestors[fnIndex]
              if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return false
              for (let i = fnIndex - 1; i >= 0; i--) {
                const upper = ancestors[i]
                if (upper.type === 'Program' || upper.type === 'ExportDefaultDeclaration'
                  || upper.type === 'ParenthesizedExpression' || upper.type === 'TSAsExpression'
                  || upper.type === 'TSSatisfiesExpression' || upper.type === 'TSNonNullExpression'
                  || upper.type === 'TSTypeAssertion' || isConfigWrapperCall(upper)) continue
                if (upper.type === 'ExpressionStatement' && ancestors[i - 1]?.type === 'Program') continue
                if (upper.type === 'AssignmentExpression' && upper.operator === '='
                  && ancestors[i - 1]?.type === 'ExpressionStatement'
                  && upper.left.type === 'MemberExpression' && upper.left.object.type === 'Identifier'
                  && ((upper.left.object.name === 'module' && staticName(upper.left.property) === 'exports')
                    || (upper.left.object.name === 'exports' && staticName(upper.left.property) === 'default'))) continue
                return false
              }
              if (fn.body?.type === 'BlockStatement') {
                return ancestors[fnIndex + 1] === fn.body
                  && ancestors[fnIndex + 2]?.type === 'ReturnStatement'
                  && countOwnReturns(fn.body) === 1
              }
              return true
            }
            if (ancestors.some((item, index) => {
              if ((item.type === 'ArrowFunctionExpression' || item.type === 'FunctionExpression')
                && isTopLevelConfigFactory(index)) return false
              return ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ConditionalExpression',
                'LogicalExpression', 'IfStatement', 'SwitchCase', 'ForStatement', 'ForOfStatement', 'ForInStatement',
                'WhileStatement', 'DoWhileStatement', 'TryStatement', 'SpreadElement'].includes(item.type)
            })) {
              reasons.add('Plugin call is inside a helper, condition, loop, or spread.')
            }
            const argument = node.arguments[0]
            const declaration = argument?.type === 'Identifier' ? scope.getDeclaration(argument.name) : undefined
            const local = declaration?.type === 'Variable' ? localOptions.get(declaration.node) : undefined
            const { options, capabilities } = pluginOptions(plugin, local ?? argument, source, bindingFor, readSourceOption, risks,
              resolver => review(file, 'resolver-side-effects', `Review side effects of resolver ${resolver.expression}.`, span(node)))
            if (node.arguments.length > 1 || node.optional) reasons.add('Plugin call is optional or has additional arguments.')
            if (ancestors.some(item => item.type === 'ObjectExpression' && item.properties.some(prop => prop.type === 'SpreadElement'))) {
              reasons.add('The enclosing configuration contains object spreads.')
            }
            const dynamicRisks = [...new Set<PluginDynamicRisk>([...(reasons.size ? ['non-editable'] as const : []), ...risks.keys()])]
            const dynamic = dynamicRisks.some(risk => risk !== 'unknown-directives')
            const usage: PluginUsage = {
              plugin, configFile: file, configKind: kind, callSpan: span(node), importSpan: span(binding.declaration),
              importSpecifier: binding.source, localName, ...(direct && { arrayElementSpan: span(element) }),
              options, capabilities, dynamic, dynamicRisks, dynamicReasons: [...reasons, ...risks.values()],
            }
            graph.plugins.push(usage)
            if (local) optionSpans.set(usage, span(local))
            if (usage.dynamic) {
              entry.dynamic = true
              review(file, 'dynamic-config', usage.dynamicReasons.join(' '), usage.callSpan)
            }
            const base = outside(root, file) ? dirname(file) : root
            const output = (setting: string | false | undefined, kind: GeneratedFileKind) => {
              if (!setting) return
              const target = resolve(base, setting)
              addGenerated(target, kind, usage)
              if (outside(root, target)) review(file, 'external-config', `Generated output falls outside the project root: ${target}`, span(node))
            }
            output(options.dts, plugin === 'unplugin-auto-import' ? 'imports-dts' : 'components-dts')
            output(options.dumpUnimportItems, 'unimport-items')
            if (options.eslintrc?.enabled) output(options.eslintrc.filepath, 'eslint-globals')
            else if (options.eslintrc) addGenerated(resolve(base, options.eslintrc.filepath), 'eslint-globals')
          }
        }
        ancestors.push(node)
      },
      leave() { ancestors.pop() },
    })
  }

  const addConsumer = (entry: ConfigConsumer) => generated.get(entry.targetFile)!.consumers.push(entry)
  const match = (file: string, specifier: string) =>
    generated.get(resolve(dirname(file), specifier)) ?? (specifier.startsWith('./') || specifier.startsWith('../')
      ? undefined : generated.get(resolve(root, specifier)))

  function jsConsumers(file: string, kind: ConfigConsumer['kind'], program: Program) {
    const frameworkConfig = kind !== 'eslint'
    const unusedReaders = frameworkConfig ? new Map<Node, Node>() : unusedEslintReaders(program)
    const readers = new Set(['require', 'readFileSync', 'readFile'])
    const requireFactories = new Set(['createRequire'])
    if (!frameworkConfig) walk(program, {
      enter(node) {
        if (node.type === 'ImportDeclaration') for (const spec of node.specifiers) {
          if (spec.type !== 'ImportSpecifier') continue
          const imported = staticName(spec.imported)
          if (imported && readers.has(imported)) readers.add(spec.local.name)
          if (imported === 'createRequire') requireFactories.add(spec.local.name)
        }
        if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init?.type === 'CallExpression'
          && node.init.callee.type === 'Identifier' && requireFactories.has(node.init.callee.name)) readers.add(node.id.name)
      },
    })
    const isRequireFactoryCall = (node: Node) => node.type === 'CallExpression' && node.callee.type === 'Identifier'
      && requireFactories.has(node.callee.name)
    const ancestors: Node[] = []
    walk(program, {
      enter(node, parent) {
        if (!frameworkConfig && node.type === 'CallExpression' && node.arguments[0]) {
          const callee = node.callee.type === 'Identifier' ? node.callee.name
            : node.callee.type === 'MemberExpression' ? staticName(node.callee.property) : undefined
          const argument = node.arguments[0]
          if (((callee && readers.has(callee)) || isRequireFactoryCall(node.callee)) && typeof staticValue(argument) !== 'string') {
            review(file, 'complex-eslint', 'ESLint loads a computed path. Verify if it consumes generated globals.', span(argument))
          }
        }
        const literal = stringValue(node) ?? (node.type === 'TemplateLiteral' && !node.expressions.length
          ? node.quasis[0]?.value.cooked ?? undefined : undefined)
        const target = literal && match(file, literal)
        const property = ancestors.at(-2)
        if (target && (frameworkConfig || target.kind === 'eslint-globals')) {
          const isGeneratorOption = frameworkConfig && parent?.type === 'Property'
            && ['dts', 'dumpUnimportItems', 'filepath'].includes(propertyName(parent) ?? '')
            && target.generators.some(usage => {
              const option = optionSpans.get(usage) ?? usage.callSpan
              return usage.configFile === file && node.start >= option.start && node.end <= option.end
            })
          if (!isGeneratorOption) {
            const directExtends = parent?.type === 'ArrayExpression' && property?.type === 'Property'
              && property.value === parent && propertyName(property) === 'extends'
            const unusedReader = unusedReaders.get(node)
            const removableSafely = !frameworkConfig && (!!directExtends || !!unusedReader)
            const reason = removableSafely ? 'Static ESLint reference.' : 'Removal requires checking surrounding code and bindings.'
            addConsumer({ file, kind, targetFile: target.path, removableSafely, reason, span: span(unusedReader ?? node) })
            if (!removableSafely && !frameworkConfig) review(file, 'complex-eslint', reason, span(node))
          }
        } else if (!frameworkConfig && node.type === 'TemplateElement'
          && parent?.type === 'TemplateLiteral' && parent.expressions.length) {
          for (const generatedFile of generated.values()) {
            if (generatedFile.kind !== 'eslint-globals' || !node.value.raw.includes(basename(generatedFile.path))) continue
            const reason = 'ESLint constructs the generated globals path dynamically.'
            addConsumer({ file, kind, targetFile: generatedFile.path, removableSafely: false, reason, span: span(parent) })
            review(file, 'complex-eslint', reason, span(parent))
          }
        }
        ancestors.push(node)
      },
      leave() { ancestors.pop() },
    })
  }

  function eslintJson(file: string, data: JsonConfig | undefined, prefix: string[] = []) {
    const entries = Array.isArray(data?.extends) ? data.extends : [data?.extends]
    entries.forEach((specifier, index) => {
      if (typeof specifier !== 'string') return
      const target = match(file, specifier)
      if (target?.kind === 'eslint-globals') addConsumer({ file, kind: 'eslint', targetFile: target.path,
        removableSafely: !outside(root, file), reason: 'Static ESLint extends entry.',
        jsonPath: [...prefix, 'extends', ...(Array.isArray(data?.extends) ? [index] : [])] })
    })
  }

  const jsonStrings = (value: unknown, path: (string | number)[] = []): { value: string; path: (string | number)[] }[] => {
    if (typeof value === 'string') return [{ value, path }]
    if (Array.isArray(value)) return value.flatMap((item, index) => jsonStrings(item, [...path, index]))
    if (value && typeof value === 'object') return Object.entries(value as Record<string, unknown>)
      .flatMap(([key, item]) => jsonStrings(item, [...path, key]))
    return []
  }

  for (const file of packageFiles) {
    const data = read(file, () => readJsonc<JsonConfig>(file))
    eslintJson(file, data?.eslintConfig, ['eslintConfig'])
    for (const section of ['dependencies', 'devDependencies'] as const) {
      for (const plugin of pluginNames) {
        const version = data?.[section]?.[plugin]
        if (typeof version === 'string') graph.dependencies.push({ file, section, plugin, version })
      }
    }
    const generatedFiles = [...generated.values()]
    for (const [name, value] of Object.entries(data?.scripts ?? {})) {
      if (typeof value !== 'string') continue
      const byPath = generatedFiles.filter(item => scriptMentions(value, relative(dirname(file), item.path), false))
      const byBasename = generatedFiles.filter(item => scriptMentions(value, basename(item.path), true))
        .filter(item => byBasenameMatches(generatedFiles, item))
      for (const generatedFile of [...new Set([...byPath, ...byBasename])]) {
        const target = basename(generatedFile.path)
        const reason = `Package script "${name}" references ${target}. Review it before deleting the generated file.`
        if (assertsAbsence(value, generatedFile.path)) {
          if (graph.scriptReferences.some(item => item.file === file && item.script === name && item.targetFile === generatedFile.path)) continue
          graph.scriptReferences.push({ file, script: name, targetFile: generatedFile.path,
            reason: `Package script "${name}" asserts ${target} is absent; it needs no change.` })
          continue
        }
        if (generatedFile.consumers.some(consumer => consumer.kind === 'script' && consumer.file === file && consumer.reason === reason)) continue
        addConsumer({ file, kind: 'script', targetFile: generatedFile.path, removableSafely: false, reason })
        review(file, 'script-consumer', reason, undefined, generatedFile.path)
      }
    }
  }
  for (const file of files(['eslint.config.{js,mjs,cjs,ts,mts,cts}', '.eslintrc', '.eslintrc.{js,cjs,json,yml,yaml}'])) {
    const source = read(file, () => readFileSync(file, 'utf8'))
    if (source === undefined) continue
    if (scriptFile.test(file)) {
      const program = read(file, () => jsProgram(file, source))
      if (program) jsConsumers(file, 'eslint', program)
      continue
    }
    if (!/\.ya?ml$/.test(file) && (basename(file) !== '.eslintrc' || source.trimStart().startsWith('{'))) {
      eslintJson(file, read(file, () => readJsonc<JsonConfig>(file)))
      continue
    }
    for (const target of generated.values()) {
      if (target.kind !== 'eslint-globals' || !source.includes(basename(target.path))) continue
      const reason = 'Review the generated globals reference in YAML manually.'
      addConsumer({ file, kind: 'eslint', targetFile: target.path, removableSafely: false, reason })
      review(file, 'complex-eslint', reason)
    }
  }

  for (const file of files(['.oxlintrc.json'])) {
    const data = read(file, () => readJsonc<unknown>(file))
    if (data === undefined) continue
    for (const entry of jsonStrings(data)) {
      const target = match(file, entry.value)
      if (!target) continue
      const simple = entry.path.length === 2 && entry.path[0] === 'ignorePatterns'
      const reason = simple ? 'Static oxlint ignore pattern.'
        : 'Review the oxlint entry that references the generated file.'
      addConsumer({ file, kind: 'oxlint', targetFile: target.path, removableSafely: simple, reason, jsonPath: entry.path })
      if (!simple) review(file, 'oxlint-consumer', reason, undefined, target.path)
    }
  }

  const tsConfigs = new Set(files('tsconfig{,.*}.json'))
  for (const file of tsConfigs) {
    const data = read(file, () => readJsonc<JsonConfig>(file))
    if (!data) continue
    const directory = dirname(file)
    const localExtends = list(data.extends).filter(path => path.startsWith('.') || isAbsolute(path))
    for (const dependency of [...localExtends, ...(Array.isArray(data.references) ? data.references.map(item => item?.path) : [])]) {
      if (typeof dependency !== 'string') continue
      const imported = configPath(resolve(directory, dependency))
      if (outside(root, imported)) review(file, 'external-config', `TypeScript config dependency requires review: ${dependency}.`)
      else if (isFile(imported)) tsConfigs.add(imported)
      else review(file, 'unparsed-config', `TypeScript config dependency does not exist: ${dependency}.`)
    }
    for (const target of generated.values()) {
      if (target.kind !== 'imports-dts' && target.kind !== 'components-dts') continue
      const path = relative(directory, target.path)
      const fields = [
        { key: ['files'], entries: data.files },
        { key: ['include'], entries: data.include },
        { key: ['compilerOptions', 'types'], entries: data.compilerOptions?.types },
      ]
      for (const { key, entries } of fields) {
        if (!Array.isArray(entries)) continue
        entries.forEach((item, index) => {
          if (typeof item !== 'string') return
          const explicit = resolve(directory, item) === target.path || (key[1] === 'types'
            && list(data.compilerOptions?.typeRoots).some(dir => resolve(directory, dir, item) === target.path))
          if (explicit) addConsumer({ file, kind: 'typescript', targetFile: target.path, coverage: 'explicit',
            removableSafely: true, reason: 'Explicit generated declaration reference.', jsonPath: [...key, index] })
        })
      }
      const excludes = data.exclude ?? ['node_modules', 'bower_components', 'jspm_packages',
        data.compilerOptions?.outDir, data.compilerOptions?.declarationDir]
      if (list(excludes).some(item => tsPatternMatches(relative(directory, resolve(directory, item)), path))) continue
      const include = data.include ?? (data.files === undefined && data.extends === undefined ? ['**/*'] : [])
      list(include).forEach((item, index) => {
        const pattern = relative(directory, resolve(directory, item))
        if (pattern === path || !tsPatternMatches(pattern, path)) return
        addConsumer({ file, kind: 'typescript', targetFile: target.path, coverage: 'glob',
          removableSafely: true, reason: 'Glob coverage disappears when the file is deleted. Verify with tsc.',
          ...(data.include && { jsonPath: ['include', index] }) })
      })
    }
  }

  for (const { file, kind } of graph.configs) {
    const program = configPrograms.get(file)
    if (program) jsConsumers(file, kind, program)
  }
  const realRoot = [...generated.values()].some(file => file.exists) ? realpathSync(root) : root
  for (const file of generated.values()) {
    const capability = file.kind === 'eslint-globals' ? 'generated-eslint-globals'
      : file.kind === 'unimport-items' ? 'script-imports' : 'generated-type-declarations'
    file.capabilities = [capability]
    if (file.exists) {
      try {
        if (outside(realRoot, realpathSync(file.path)) && !outside(root, file.path)) {
          review(file.path, 'external-config', 'Generated output resolves outside the project root.')
        }
        file.empty = generatedEmpty(file)
      } catch (error) {
        review(file.path, 'unreadable-generated-file', error instanceof Error ? error.message : String(error))
      }
    }
  }
  for (const file of generated.values()) {
    file.safeToDelete = file.exists && file.empty === true && !outside(root, file.path)
      && !file.generators.length && file.consumers.every(consumer => consumer.coverage === 'glob')
      && !graph.manualReview.some(item => item.code !== 'unreadable-generated-file')
  }
  graph.generatedFiles = [...generated.values()].sort((a, b) => a.path.localeCompare(b.path))
  return graph
}
