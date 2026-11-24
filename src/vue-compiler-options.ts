import type { Node } from 'oxc-parser'
import { propertyName, stringValue } from './config-ast'

export type CustomElementPredicate = (tag: string) => boolean

function property(node: Node | undefined, name: string): Node | undefined | 'unknown' {
  if (!node) return
  if (node.type !== 'ObjectExpression') return 'unknown'
  let value: Node | undefined | 'unknown'
  for (const item of node.properties) {
    if (item.type === 'SpreadElement') value = 'unknown'
    else {
      const key = propertyName(item)
      if (key === undefined) value = 'unknown'
      else if (key === name) value = item.kind === 'init' ? item.value : 'unknown'
    }
  }
  return value
}

function expressionPredicate(node: Node, name: string): CustomElementPredicate | undefined {
  if (node.type === 'ParenthesizedExpression') return expressionPredicate(node.expression, name)
  if (node.type === 'Literal' && typeof node.value === 'boolean') return () => node.value as boolean
  const tag = (item: Node) => item.type === 'Identifier' && item.name === name
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    const arg = expressionPredicate(node.argument, name)
    if (arg) return value => !arg(value)
  }
  if (node.type === 'LogicalExpression' && (node.operator === '||' || node.operator === '&&')) {
    const left = expressionPredicate(node.left, name)
    const right = expressionPredicate(node.right, name)
    if (left && right) return node.operator === '||' ? value => left(value) || right(value) : value => left(value) && right(value)
  }
  if (node.type === 'BinaryExpression' && (node.operator === '===' || node.operator === '!==')) {
    const literal = tag(node.left) ? stringValue(node.right) : tag(node.right) ? stringValue(node.left) : undefined
    if (literal !== undefined) return value => node.operator === '===' ? value === literal : value !== literal
  }
  if (node.type !== 'CallExpression' || node.optional || node.callee.type !== 'MemberExpression'
    || node.callee.computed || node.callee.optional || node.callee.property.type !== 'Identifier' || node.arguments.length !== 1) return
  const { object, property: { name: method } } = node.callee
  const literal = stringValue(node.arguments[0])
  if (tag(object) && literal !== undefined) {
    if (method === 'startsWith') return value => value.startsWith(literal)
    if (method === 'endsWith') return value => value.endsWith(literal)
    if (method === 'includes') return value => value.includes(literal)
  }
  if (method === 'includes' && tag(node.arguments[0]) && object.type === 'ArrayExpression') {
    const values = object.elements.map(stringValue)
    if (values.every(value => value !== undefined)) return value => values.includes(value)
  }
}

export function vueCompilerOptions(argument: Node | undefined): CustomElementPredicate | 'unknown' | undefined {
  const template = property(argument, 'template')
  if (template === 'unknown') return 'unknown'
  const compiler = property(template, 'compilerOptions')
  if (compiler === 'unknown') return 'unknown'
  const predicate = property(compiler, 'isCustomElement')
  if (predicate === 'unknown' || !predicate) return predicate
  if ((predicate.type !== 'ArrowFunctionExpression' && predicate.type !== 'FunctionExpression') || predicate.async || predicate.params.length !== 1) return 'unknown'
  const [param] = predicate.params
  if (param.type !== 'Identifier') return 'unknown'
  const body = predicate.body
  if (!body) return 'unknown'
  if (body.type === 'BlockStatement') {
    const [statement] = body.body
    return body.body.length === 1 && statement.type === 'ReturnStatement' && statement.argument
      ? expressionPredicate(statement.argument, param.name) ?? 'unknown' : 'unknown'
  }
  return expressionPredicate(body, param.name) ?? 'unknown'
}
