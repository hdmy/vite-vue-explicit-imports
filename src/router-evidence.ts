import type { ArrowFunctionExpression, Function as AstFunction, Node, Program } from 'oxc-parser'
import { ScopeTracker, ScopeTrackerImport, isReferenceIdentifier, walk } from 'oxc-walker'
import { propertyName, stringValue } from './config-ast'

type FunctionNode = ArrowFunctionExpression | AstFunction
type Call = Extract<Node, { type: 'CallExpression' }>
type Execution = Call | Extract<Node, { type: 'ReturnStatement' }>

export interface RegisteredDirectiveSource {
  from?: string
  exportName?: string
  filePath?: string
  local?: boolean
  registeredIn: string
}

export interface AppRegistrations {
  components: Set<string>
  directives: Set<string>
  directiveSources: Map<string, RegisteredDirectiveSource>
  root?: string
  entryFiles: readonly string[]
  entryModules: ReadonlySet<string>
}
type App = AppRegistrations & { kind: 'app'; ssr: boolean }
type Value = 'create-app' | 'create-ssr-app' | 'router' | 'create-router' | 'vue-namespace' | 'router-namespace' | 'render'
  | App | { kind: 'component'; file: string }
  | { kind: 'helper'; frame: Frame; node: FunctionNode | Extract<Node, { type: 'ObjectExpression' }> }

interface Frame {
  file: string
  parent?: Frame
  values: Map<Node, Value | undefined>
}

const isFunction = (node: Node): node is FunctionNode =>
  node.type === 'ArrowFunctionExpression' || node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression'

function bindings(program: Program) {
  const scope = new ScopeTracker({ preserveExitedScopes: true })
  walk(program, { scopeTracker: scope })
  scope.freeze()
  const references = new Map<Node, NonNullable<ReturnType<ScopeTracker['getDeclaration']>>>()
  const initializers = new Map<Node, Node>()
  const reassigned = new Set<Node>()
  const exports = new Map<string, Node>()
  const calls = new Map<FunctionNode | undefined, Execution[]>()
  const functions: FunctionNode[] = []
  const guarded: Node[] = []
  walk(program, {
    scopeTracker: scope,
    enter(node, parent) {
      if (isFunction(node)) functions.push(node)
      if ((parent?.type === 'LogicalExpression' && node === parent.right)
        || ((parent?.type === 'ConditionalExpression' || parent?.type === 'IfStatement') && node !== parent.test)
        || ((parent?.type === 'WhileStatement' || parent?.type === 'ForOfStatement' || parent?.type === 'ForInStatement'
          || parent?.type === 'ForStatement') && node === parent.body)
        || parent?.type === 'SwitchCase') guarded.push(node)
      if (node.type === 'Identifier' && isReferenceIdentifier(node, parent)) {
        const binding = scope.getDeclaration(node.name)
        if (binding) references.set(node, binding)
      }
      const assignment = node.type === 'AssignmentExpression' || node.type === 'ForInStatement' || node.type === 'ForOfStatement' ? node.left
        : node.type === 'UpdateExpression' ? node.argument : undefined
      if (assignment?.type === 'Identifier') {
        const binding = scope.getDeclaration(assignment.name)
        if (binding) reassigned.add(binding.node)
      }
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init
        && parent?.type === 'VariableDeclaration' && parent.kind === 'const') initializers.set(node.id, node.init)
      if (node.type === 'ExportDefaultDeclaration') exports.set('default', node.declaration)
      if (node.type === 'ExportNamedDeclaration' && !node.source && node.exportKind !== 'type') {
        if (node.declaration?.type === 'VariableDeclaration') {
          for (const item of node.declaration.declarations) if (item.id.type === 'Identifier') exports.set(item.id.name, item.id)
        }
        if (node.declaration?.type === 'FunctionDeclaration' && node.declaration.id) {
          exports.set(node.declaration.id.name, node.declaration)
        }
        for (const spec of node.specifiers) {
          if (spec.exportKind !== 'type') exports.set(spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value, spec.local)
        }
      }
    },
    leave(node) {
      if (!guarded.length && (node.type === 'ReturnStatement' || (node.type === 'CallExpression' && !node.optional))) {
        const owner = functions.at(-1)
        const list = calls.get(owner)
        if (list) list.push(node)
        else calls.set(owner, [node])
      }
      if (isFunction(node)) functions.pop()
      if (guarded.at(-1) === node) guarded.pop()
    },
  })
  return { references, initializers, reassigned, exports, calls }
}

export function collectGlobalRegistrations(programs: Map<string, Program>, entries: string[][],
  dependencies: ReadonlyMap<string, string[]>, resolveImport: (from: string, specifier: string) => string | undefined,
): AppRegistrations[] {
  const mounted = new Set<App>()
  const toPascal = (name: string) => name.replace(/(?:^|-)(\w)/g, (_, letter: string) => letter.toUpperCase())
  const toKebab = (name: string) => name.replace(/\B([A-Z])/g, '-$1').toLowerCase()
  const modules = new Map([...programs].map(([file, program]) => [file, bindings(program)]))
  for (const roots of entries) {
    const frames = new Map<string, Frame>()
    const entryModules = new Set<string>()
    const active = new Set<FunctionNode>()
    let ssrProbe: Set<App> | undefined
    const maxDepth = 8

    function value(frame: Frame, node: Node, seen = new Set<Node>()): Value | undefined {
      if (seen.has(node)) return
      seen.add(node)
      if (frame.values.has(node)) return frame.values.get(node)
      const module = modules.get(frame.file)
      if (!module) return
      switch (node.type) {
        case 'Identifier': {
          const binding = module.references.get(node)
          const declaration = binding?.node ?? node
          if (module.reassigned.has(declaration)) return
          for (let owner: Frame | undefined = frame; owner; owner = owner.parent) {
            if (owner.values.has(declaration)) return owner.values.get(declaration)
          }
          if (binding instanceof ScopeTrackerImport) {
            const source = stringValue(binding.importNode.source)
            const spec = binding.node
            if (!source || binding.importNode.importKind === 'type' || (spec.type === 'ImportSpecifier' && spec.importKind === 'type')) return
            const name = spec.type === 'ImportSpecifier' ? (spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value)
              : spec.type === 'ImportDefaultSpecifier' ? 'default' : undefined
            if (source === 'vue') {
              if (name === undefined) return 'vue-namespace'
              if (name === 'createApp') return 'create-app'
              if (name === 'createSSRApp') return 'create-ssr-app'
              if (name === 'renderToString') return 'render'
            }
            if (source === 'vue/server-renderer' || source === '@vue/server-renderer') return name === 'renderToString' ? 'render' : undefined
            if (source === 'vue-router' || source.startsWith('vue-router/')) return name === undefined ? 'router-namespace'
              : name === 'createRouter' ? 'create-router' : undefined
            const target = name && resolveImport(frame.file, source)
            const exported = target && modules.get(target)?.exports.get(name!)
            const owner = target && frames.get(target)
            if (owner && exported) return value(owner, exported, seen)
            if (target && entryModules.has(target)) return { kind: 'component', file: target }
            return
          }
          if (binding?.type === 'Function') {
            return value(frame, binding.node, seen)
          }
          const initializer = module.initializers.get(declaration)
          if (initializer) {
            for (let owner: Frame | undefined = frame; owner; owner = owner.parent) {
              if (owner.values.has(initializer)) return owner.values.get(initializer)
            }
            return value(frame, initializer, seen)
          }
          return
        }
        case 'ParenthesizedExpression':
        case 'TSAsExpression':
        case 'TSSatisfiesExpression':
        case 'TSNonNullExpression':
          return value(frame, node.expression, seen)
        case 'MemberExpression': {
          if (node.computed || node.property.type !== 'Identifier') return
          const object = value(frame, node.object, seen)
          if (object === 'vue-namespace' && node.property.name === 'createApp') return 'create-app'
          if (object === 'vue-namespace' && node.property.name === 'createSSRApp') return 'create-ssr-app'
          if (object === 'router-namespace' && node.property.name === 'createRouter') return 'create-router'
          return
        }
        case 'ObjectExpression':
        case 'FunctionDeclaration':
        case 'FunctionExpression':
        case 'ArrowFunctionExpression':
          return { kind: 'helper', frame, node }
      }
    }

    function invoke(helper: Value | undefined, args: (Value | undefined)[], depth: number, allowMount: boolean, installed = false): Value | undefined {
      if (typeof helper !== 'object' || helper.kind !== 'helper' || depth > maxDepth) return
      const { frame: parent, node } = helper
      if (node.type === 'ObjectExpression') {
        if (!installed || node.properties.some(property => property.type === 'SpreadElement' || property.computed)) return
        const install = [...node.properties].reverse().find(property => property.type === 'Property' && propertyName(property) === 'install')
        if (install?.type === 'Property' && install.kind === 'init') return invoke(value(parent, install.value), args, depth, allowMount)
        return
      }
      if (active.has(node)) return
      const module = modules.get(parent.file)!
      const frame: Frame = { file: parent.file, parent, values: new Map() }
      for (const [index, param] of node.params.entries()) {
        if (param.type === 'Identifier' && !module.reassigned.has(param)) frame.values.set(param, args[index])
      }
      active.add(node)
      try {
        const result = execute(frame, module.calls.get(node) ?? [], depth, allowMount)
        return node.type === 'ArrowFunctionExpression' && node.body.type !== 'BlockStatement' ? value(frame, node.body) : result
      } finally {
        active.delete(node)
      }
    }

    function execute(frame: Frame, events: Execution[], depth: number, allowMount: boolean): Value | undefined {
      for (const event of events) {
        if (event.type === 'ReturnStatement') return event.argument ? value(frame, event.argument) : undefined
        frame.values.set(event, call(frame, event, depth, allowMount))
      }
    }

    function call(frame: Frame, node: Call, depth: number, allowMount: boolean): Value | undefined {
      if (node.arguments.some(arg => arg.type === 'SpreadElement')) return
      const args = node.arguments.map(arg => value(frame, arg))
      const callee = value(frame, node.callee)
      if (callee === 'create-app' || callee === 'create-ssr-app') {
        const component = args[0]
        const root = typeof component === 'object' && component.kind === 'component' ? component.file
          : typeof component === 'object' && component.kind === 'helper' && component.frame.file !== frame.file ? component.frame.file : undefined
        const app: App = {
          kind: 'app',
          root,
          ssr: callee === 'create-ssr-app',
          components: new Set(),
          directives: new Set(),
          directiveSources: new Map(),
          entryFiles: roots,
          entryModules,
        }
        ssrProbe?.add(app)
        return app
      }
      if (callee === 'create-router') return 'router'
      if (callee === 'render' && typeof args[0] === 'object' && args[0].kind === 'app' && allowMount) mounted.add(args[0])
      if (node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.type === 'Identifier') {
        const app = value(frame, node.callee.object)
        if (typeof app === 'object' && app.kind === 'app') {
          const method = node.callee.property.name
          if (ssrProbe && !ssrProbe.has(app)) return
          if (method === 'mount' && args.length && allowMount) mounted.add(app)
          // Registrations after the first mount/render are not guaranteed to cover initial template mounting.
          if (mounted.has(app)) return app
          if (method === 'use') {
            if (args[0] === 'router') {
              app.components.add('RouterLink')
              app.components.add('RouterView')
            } else invoke(args[0], [app, ...args.slice(1)], depth + 1, allowMount, true)
            return app
          }
          if ((method === 'component' || method === 'directive') && args.length >= 2) {
            const name = stringValue(node.arguments[0])?.trim()
            if (name) {
              if (method === 'component') app.components.add(toPascal(name))
              else {
                const directiveName = toKebab(toPascal(name.replace(/^v-/, '')))
                app.directives.add(directiveName)
                let expr: Node = node.arguments[1]
                while (expr.type === 'ParenthesizedExpression' || expr.type === 'TSAsExpression'
                  || expr.type === 'TSSatisfiesExpression' || expr.type === 'TSNonNullExpression') {
                  expr = expr.expression
                }
                const module = modules.get(frame.file)
                const binding = expr.type === 'Identifier' ? module?.references.get(expr) : undefined
                if (binding instanceof ScopeTrackerImport) {
                  const source = stringValue(binding.importNode.source)
                  const spec = binding.node
                  const exportName = spec.type === 'ImportSpecifier'
                    ? (spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value)
                    : spec.type === 'ImportDefaultSpecifier' ? 'default' : '*'
                  app.directiveSources.set(directiveName, {
                    from: source,
                    exportName,
                    filePath: source ? resolveImport(frame.file, source) : undefined,
                    registeredIn: frame.file,
                  })
                } else {
                  app.directiveSources.set(directiveName, {
                    local: true,
                    filePath: frame.file,
                    registeredIn: frame.file,
                  })
                }
              }
            }
            return app
          }
          if (method === 'provide' || method === 'mixin') return app
        }
      }
      return invoke(callee, args, depth + 1, allowMount)
    }

    function load(file: string) {
      if (entryModules.has(file)) return
      entryModules.add(file)
      const frame: Frame = { file, values: new Map() }
      frames.set(file, frame)
      for (const dependency of dependencies.get(file) ?? []) load(dependency)
      execute(frame, modules.get(file)?.calls.get(undefined) ?? [], 0, true)
    }
    for (const root of roots) load(root)
    for (const root of roots) {
      const frame = frames.get(root)!
      for (const exported of modules.get(root)?.exports.values() ?? []) {
        const candidate = value(frame, exported)
        // An exported SSR factory is evidence only for the SSR app it returns.
        ssrProbe = new Set()
        const app = typeof candidate === 'object' && candidate.kind === 'helper' ? invoke(candidate, [], 1, false) : candidate
        ssrProbe = undefined
        if (typeof app === 'object' && app.kind === 'app' && app.ssr) mounted.add(app)
      }
    }
  }
  return [...mounted]
}
