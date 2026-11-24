import MagicString from 'magic-string'
import { parseSync } from 'oxc-parser'
import type { Node } from 'oxc-parser'
import { walk } from 'oxc-walker'
import { propertyName, referencedBindings, sourceOf, stringValue } from './config-ast'
import type { SourceSpan } from './config-graph'

type CommentSpan = SourceSpan

function sameSpan(node: SourceSpan, span: SourceSpan): boolean {
  return node.start === span.start && node.end === span.end
}

function removeItems(edit: MagicString, source: string, items: (SourceSpan | null)[], end: number,
  selected: Set<SourceSpan>, comments: CommentSpan[]): void {
  // Each item owns its following comma. A trailing run also removes the preceding
  // comma if no trailing comma was present. Comments between nodes remain intact.
  let previousComma = -1
  let trailingRemoval = false
  for (const [index, item] of items.entries()) {
    if (!item) continue
    const boundary = index + 1 < items.length && items[index + 1] ? items[index + 1]!.start : end
    let comma = source.indexOf(',', item.end)
    while (comma >= 0 && comma < boundary) {
      const comment = comments.find(comment => comment.start <= comma && comma < comment.end)
      if (!comment) break
      comma = source.indexOf(',', comment.end)
    }
    if (comma >= boundary) comma = -1
    if (selected.has(item)) {
      edit.remove(item.start, item.end)
      if (comma >= 0) edit.remove(comma, comma + 1)
      else trailingRemoval = true
    } else {
      previousComma = comma
      trailingRemoval = false
    }
  }
  if (trailingRemoval && previousComma >= 0) edit.remove(previousComma, previousComma + 1)
}

function parseScript(file: string, source: string) {
  const result = parseSync(file, source)
  if (result.errors.length) throw new Error(result.errors[0].message)
  return result
}

export function removeConfigNodes(file: string, source: string, spans: SourceSpan[]): string {
  const { program, comments } = parseScript(file, source)
  const edit = new MagicString(source)
  const pending = new Set(spans)
  walk(program, {
    enter(node) {
      if (node.type === 'ArrayExpression') {
        const selected = new Set<SourceSpan>()
        for (const item of node.elements) {
          const match = item && [...pending].find(span => sameSpan(item, span))
          if (!match || !item) continue
          // Holes make ownership of separators ambiguous.
          if (node.elements.includes(null)) throw new Error('Array has holes.')
          pending.delete(match)
          selected.add(item)
        }
        if (selected.size) removeItems(edit, source, node.elements, node.end - 1, selected, comments)
      }
      if (node.type === 'ImportDeclaration' || node.type === 'VariableDeclaration') {
        const match = [...pending].find(span => sameSpan(node, span))
        if (match) {
          pending.delete(match)
          edit.remove(node.start, node.end)
        }
      }
    },
  })
  if (pending.size) throw new Error('An expected cleanup location no longer matches the AST.')
  const result = edit.toString()
  parseScript(file, result)
  return result
}

export function removeUnusedBindings(file: string, before: string, after: string, names: Set<string>): string {
  const original = parseScript(file, before).program
  const { program, comments } = parseScript(file, after)
  const used = referencedBindings(program)
  const originalUsed = referencedBindings(original)
  const originalResolvers = new Set(original.body.flatMap(statement =>
    statement.type === 'ImportDeclaration' && statement.source.value === 'unplugin-vue-components/resolvers'
      ? statement.specifiers.filter(specifier => originalUsed.has(specifier)).map(specifier => specifier.local.name) : []))

  const edit = new MagicString(after)
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration' && statement.specifiers.length) {
      const resolverImport = statement.source.value === 'unplugin-vue-components/resolvers'
      const removed = statement.specifiers.filter(specifier =>
        (names.has(specifier.local.name) || (resolverImport && originalResolvers.has(specifier.local.name))) && !used.has(specifier))
      if (!removed.length) continue
      if (removed.length === statement.specifiers.length) {
        edit.remove(statement.start, statement.end)
        continue
      }
      const named = statement.specifiers.filter(specifier => specifier.type === 'ImportSpecifier')
      const removedNamed = removed.filter(specifier => specifier.type === 'ImportSpecifier')
      const nonNamed = removed.find(specifier => specifier.type !== 'ImportSpecifier')
      if (removedNamed.length && named.length === removedNamed.length) {
        // The leading comma and braces belong to the named import group.
        const previous = statement.specifiers.find(specifier => specifier.type !== 'ImportSpecifier')!
        const keptComments = comments.filter(comment => comment.start >= previous.end && comment.end <= statement.source.start)
        const tokens = [...after.slice(previous.end, statement.source.start)]
        for (const character of [',', '{', '}']) {
          const index = tokens.findIndex((value, offset) => value === character
            && !keptComments.some(comment => comment.start <= previous.end + offset && previous.end + offset < comment.end))
          if (index >= 0 && (character !== ',' || previous.end + index < named[0].start)) edit.remove(previous.end + index, previous.end + index + 1)
        }
        // Remove separators outside the specifier nodes, including those next to comments.
        removeItems(edit, after, named, statement.source.start, new Set(removedNamed), comments)
      } else {
        if (nonNamed) {
          const next = statement.specifiers[1]
          removeItems(edit, after, [nonNamed], next.start, new Set([nonNamed]), comments)
        }
        if (removedNamed.length) removeItems(edit, after, named, statement.source.start, new Set(removedNamed), comments)
      }
    }
    if (statement.type === 'VariableDeclaration' && statement.declarations.length === 1) {
      const [declaration] = statement.declarations
      if (declaration.id.type === 'Identifier' && names.has(declaration.id.name) && !used.has(declaration.id)
        && declaration.init && sourceOf(declaration.init)) edit.remove(statement.start, statement.end)
    }
  }
  const result = edit.toString()
  parseScript(file, result)
  return result
}

export function removeJsonPaths(source: string, paths: (string | number)[][]): string {
  const prefix = '('
  const wrapped = prefix + source.replace(/^\uFEFF/, ' ') + '\n)'
  const { program, comments } = parseScript('config.js', wrapped)
  const statement = program.body[0]
  if (statement?.type !== 'ExpressionStatement' || statement.expression.type !== 'ParenthesizedExpression') {
    throw new Error('Expected a JSON object.')
  }
  const edit = new MagicString(wrapped)
  function visit(node: Node, remaining: (string | number)[][]) {
    const items = node.type === 'ArrayExpression' ? node.elements : node.type === 'ObjectExpression' ? node.properties : undefined
    if (!items) throw new Error('Expected a JSON object or array at cleanup path.')
    const selected = new Set<SourceSpan>()
    for (const key of new Set(remaining.map(path => path[0]))) {
      const matches = typeof key === 'number' ? [items[key]] : items.filter(item =>
        item?.type === 'Property' && propertyName(item) === key)
      const child = matches[0]
      if (matches.length !== 1 || !child) throw new Error('JSON cleanup path is missing or ambiguous.')
      const nested = remaining.filter(path => path[0] === key).map(path => path.slice(1))
      if (nested.some(path => !path.length)) selected.add(child)
      else visit(child.type === 'Property' ? child.value : child, nested)
    }
    removeItems(edit, wrapped, items, node.end - 1, selected, comments)
  }
  const json = statement.expression.expression
  if (json.type === 'ObjectExpression') {
    const property = (name: string) => json.properties.find(item => item.type === 'Property' && propertyName(item) === name)
    const files = property('files')
    const indices = new Set(paths.filter(path => path[0] === 'files' && typeof path[1] === 'number').map(path => path[1]))
    const references = property('references')
    const hasReferences = references?.type === 'Property' && references.value.type === 'ArrayExpression' && references.value.elements.length
    if (indices.size && files?.type === 'Property' && files.value.type === 'ArrayExpression'
      && files.value.elements.every((_, index) => indices.has(index)) && !hasReferences) {
      if (!property('include')) throw new Error('Removing the final files entry would change the TypeScript project scope.')
      // Keep the explicit include as the project scope instead of leaving an empty files array.
      paths = [...paths.filter(path => path[0] !== 'files'), ['files']]
    }
  }
  visit(json, paths)
  const result = edit.toString().slice(1, -2)
  parseScript('config.js', '(' + result + '\n)')
  return source.startsWith('\uFEFF') ? '\uFEFF' + result.slice(1) : result
}

export function referencesPlugin(file: string, source: string, plugin: string): boolean {
  let found = false
  walk(parseScript(file, source).program, {
    enter(node) {
      const specifier = stringValue(node) ?? (node.type === 'TemplateLiteral' && !node.expressions.length
        ? node.quasis[0]?.value.cooked ?? undefined : undefined)
      if (specifier === plugin || specifier?.startsWith(plugin + '/')) found = true
    },
  })
  return found
}
