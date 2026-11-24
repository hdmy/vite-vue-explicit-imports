import type { Node, Program } from 'oxc-parser'
import { isReferenceIdentifier, ScopeTracker, walk } from 'oxc-walker'
import { staticName } from './registry'

export function stringValue(node: Node | null | undefined): string | undefined {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined
}

export function sourceOf(node: Node): string | undefined {
  if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
    if (node.type === 'ImportDeclaration' && node.specifiers.length
      && node.specifiers.every(spec => spec.type === 'ImportSpecifier' && spec.importKind === 'type')) return
    if (node.type === 'ExportNamedDeclaration' && node.specifiers.length
      && node.specifiers.every(spec => spec.exportKind === 'type')) return
    if ((node.type === 'ImportDeclaration' ? node.importKind : node.exportKind) !== 'type') return stringValue(node.source)
  }
  if (node.type === 'ImportExpression') return stringValue(node.source)
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
    return stringValue(node.arguments[0])
  }
}

export function propertyName(prop: Extract<Node, { type: 'Property' }>): string | undefined {
  return prop.computed ? stringValue(prop.key) : staticName(prop.key)
}


export function referencedBindings(program: Program): Set<Node> {
  const scope = new ScopeTracker({ preserveExitedScopes: true })
  walk(program, { scopeTracker: scope })
  scope.freeze()
  const used = new Set<Node>()
  walk(program, { scopeTracker: scope, enter(node, parent) {
    if (node.type !== 'Identifier' || !isReferenceIdentifier(node, parent, { mode: 'all' })) return
    const declaration = scope.getDeclaration(node.name, { mode: 'all' })
    if (declaration) used.add(declaration.node)
  } })
  return used
}
