import MagicString from 'magic-string'
import { walk } from 'oxc-walker'
import { formatImport, namedSpecifier } from './analyze'
import type { Analysis, ImportRequest, ScriptTarget } from './analyze'

interface Span { start: number; end: number }
interface ImportStyle {
  indent: string
  unit: string
  newline: string
  trailingComma: boolean
  quote?: string
  semicolon?: string
}

const IMPORT_WIDTH = 100

function indentation(source: string, offset: number): string | undefined {
  const start = source.lastIndexOf('\n', offset - 1) + 1
  const prefix = source.slice(start, offset)
  return /^[\t ]*$/.test(prefix) ? prefix : undefined
}

function maskComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, comment => ' '.repeat(comment.length))
}

function appendEntries(
  edit: MagicString, source: string, entries: Span[], open: number, close: number,
  additions: string[], newline: string,
): void {
  const last = entries.at(-1)
  const closingIndent = indentation(source, close)
  if (!last && !source.slice(open + 1, close).trim() && closingIndent === undefined) {
    const spacing = source.slice(open + 1, close) || ' '
    const contents = spacing + additions.join(', ') + spacing
    if (open + 1 === close) edit.appendLeft(close, contents)
    else edit.update(open + 1, close, contents)
    return
  }
  const trailing = last && maskComments(source.slice(last.end, close)).includes(',')
  if (closingIndent !== undefined && source.slice(open, close).includes('\n')) {
    if (last && !trailing) edit.appendLeft(last.end, ',')
    const indent = (entries[0] && indentation(source, entries[0].start)) ?? closingIndent + '  '
    const lines = additions.map((item, i) => indent + item + (trailing || i < additions.length - 1 ? ',' : ''))
    edit.appendLeft(close - closingIndent.length, lines.join(newline) + newline)
  } else if (last) {
    edit.appendLeft(last.end, ', ' + additions.join(', '))
  } else {
    edit.appendLeft(close, ' ' + additions.join(', ') + ' ')
  }
}

function uniqueRequests(requests: ImportRequest[]): ImportRequest[] {
  const seen = new Set<string>()
  return requests.filter(({ from, exportName, local, type }) => {
    const key = JSON.stringify([from, exportName, local, type])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function groupImports(requests: ImportRequest[]): ImportRequest[][] {
  const groups = new Map<string, ImportRequest[]>()
  for (const request of requests) {
    const separate = request.exportName === '*' || request.exportName === 'default'
    const key = JSON.stringify([request.from, request.type, separate ? request.local : undefined])
    const group = groups.get(key)
    if (group) group.push(request)
    else groups.set(key, [request])
  }
  return [...groups.values()]
}

function multilineNamed(specifiers: string[], style: ImportStyle): string {
  const { indent, unit, newline, trailingComma } = style
  return '{' + newline + specifiers.map((item, index) =>
    indent + unit + item + (trailingComma || index < specifiers.length - 1 ? ',' : '')).join(newline)
    + newline + indent + '}'
}

function renderGroup(group: ImportRequest[], style: ImportStyle): string {
  const first = formatImport(group[0], style.quote)
  const semicolon = style.semicolon ?? ''
  if (group[0].exportName === 'default' || group[0].exportName === '*') return style.indent + first + semicolon
  const render = (named: string) => style.indent + first.replace('{ ' + namedSpecifier(group[0]) + ' }', () => named) + semicolon
  const specifiers = group.map(namedSpecifier)
  const line = render('{ ' + specifiers.join(', ') + ' }')
  return line.length <= IMPORT_WIDTH ? line : render(multilineNamed(specifiers, style))
}

function patchScript(edit: MagicString, source: string, target: ScriptTarget, newline: string): void {
  const { start, end, program, requests, upgrades, registration } = target
  const absolute = (span: Span): Span => ({ start: start + span.start, end: start + span.end })
  // Whole-declaration `import type` removals stay valid even when the declaration is later reflowed.
  const convertedDeclarations = new Set<number>()
  const retainedType = new Set<number>()
  const droppedType = new Map<number, Span>()
  for (const upgrade of upgrades ?? []) {
    if (upgrade.declarationType) {
      const span = absolute(upgrade.declarationType)
      edit.remove(span.start, span.end)
      if (upgrade.declarationStart !== undefined) convertedDeclarations.add(upgrade.declarationStart)
    }
    for (const { start: offset } of upgrade.keepType ?? []) retainedType.add(start + offset)
    for (const span of upgrade.dropType ?? []) {
      if (span.specifier !== undefined) droppedType.set(start + span.specifier, absolute(span))
    }
  }
  const imports = program.body.filter(statement => statement.type === 'ImportDeclaration')
  const effectiveImportKind = (node: typeof imports[number]): 'type' | 'value' =>
    node.importKind === 'type' && !convertedDeclarations.has(node.start) ? 'type' : 'value'
  const last = imports.at(-1)
  const first = program.body[0]
  const indent = (last ?? first) ? indentation(source, start + (last ?? first).start) ?? '' : ''
  const sample = imports.flatMap(node => {
    const specifiers = node.specifiers.filter(spec => spec.type === 'ImportSpecifier')
    const spec = specifiers[0]
    if (!spec) return []
    const internal = indentation(source, start + spec.start)
    const base = indentation(source, start + node.start) ?? ''
    const tail = maskComments(source.slice(start + specifiers.at(-1)!.end, start + node.source.start))
    return internal?.startsWith(base) && internal.length > base.length && tail.includes('\n')
      ? [{ unit: internal.slice(base.length), trailing: /^\s*,/.test(tail) }] : []
  }).at(-1)
  const inferredUnit = source.slice(start, end).split(/\r?\n/).flatMap(line => {
    const prefix = /^[\t ]*/.exec(line)![0]
    return prefix.startsWith(indent) && prefix.length > indent.length && line.trim() ? [prefix.slice(indent.length)] : []
  }).sort((a, b) => a.length - b.length)[0]
  let quote = last ? source[start + last.source.start] : undefined
  if (!quote && requests.length) walk(program, {
    enter(node) {
      if (!quote && node.type === 'Literal' && typeof node.value === 'string') quote = source[start + node.start]
    },
  })
  const statementStyle = last ?? program.body.find(node =>
    node.type === 'VariableDeclaration' || node.type === 'ExpressionStatement'
    || (node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'VariableDeclaration'))
  const style: ImportStyle = {
    newline, indent, unit: sample?.unit ?? inferredUnit ?? (indent || '  '),
    trailingComma: sample?.trailing ?? true, quote: quote === '"' ? '"' : "'",
    semicolon: statementStyle && source[start + statementStyle.end - 1] === ';' ? ';' : '',
  }
  type ImportDestination = { node: typeof imports[number]; specs: Span[] } & ({ open: number; close: number } | { insert: number })
  const namedImports = imports.flatMap<ImportDestination>(node => {
    if (node.attributes.length) return []
    const specs = node.specifiers.filter(spec => spec.type === 'ImportSpecifier').map(absolute)
    const first = specs[0]
    const statement = start + node.start
    const prefixEnd = first?.start ?? start + node.source.start
    const masked = maskComments(source.slice(statement, prefixEnd))
    if (!first) {
      if (node.specifiers.some(spec => spec.type === 'ImportNamespaceSpecifier')) return []
      const empty = /\{\s*\}(?=\s*from\s*$)/.exec(masked)
      if (empty) {
        const open = statement + empty.index
        return [{ node, specs, open, close: open + empty[0].length - 1 }]
      }
      const [defaultSpec] = node.specifiers
      return node.importKind !== 'type' && defaultSpec?.type === 'ImportDefaultSpecifier'
        ? [{ node, specs, insert: start + defaultSpec.end }] : []
    }
    const last = specs.at(-1)!
    const tail = source.slice(last.end, start + node.source.start)
    const closing = /^(?:\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|[\s,])*\}/.exec(tail)
    if (!closing) return []
    const brace = masked.lastIndexOf('{')
    return brace < 0 ? [] : [{ node, specs, open: statement + brace, close: last.end + closing[0].length - 1 }]
  })
  const named = new Map<typeof namedImports[number], string[]>()
  const remaining: ImportRequest[] = []
  for (const request of uniqueRequests(requests)) {
    const alreadyImported = imports.some(node => node.source.value === request.from && node.specifiers.some(spec => {
      if (spec.local.name !== request.local) return false
      const imported = spec.type === 'ImportDefaultSpecifier' ? 'default' : spec.type === 'ImportNamespaceSpecifier' ? '*'
        : spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
      const type = effectiveImportKind(node) === 'type'
        || (spec.type === 'ImportSpecifier' && (spec.importKind === 'type' || retainedType.has(start + spec.start)))
      return imported === request.exportName && (request.type || !type)
    }))
    if (alreadyImported) continue
    const existing = request.exportName !== 'default' && request.exportName !== '*' && namedImports.find(({ node }) =>
      node.source.value === request.from && (effectiveImportKind(node) === 'type') === request.type)
    if (!existing) remaining.push(request)
    else {
      const additions = named.get(existing) ?? []
      additions.push(namedSpecifier(request))
      named.set(existing, additions)
    }
  }
  const rewritten = new Set<number>()
  for (const [existing, additions] of named) {
    const { node, specs } = existing
    const statement = start + node.start
    const statementEnd = start + node.end
    const baseIndent = indentation(source, statement) ?? ''
    const declaration = source.slice(statement, statementEnd)
    if ('insert' in existing) {
      const singleLine = '{ ' + additions.join(', ') + ' }'
      const list = declaration.split(/\r?\n/)[0].length + baseIndent.length + singleLine.length + 2 > IMPORT_WIDTH
        ? multilineNamed(additions, { ...style, indent: baseIndent }) : singleLine
      edit.appendLeft(existing.insert, ', ' + list)
      continue
    }
    const { open, close } = existing
    const existingContent = source.slice(open + 1, close)
    const spacing = !specs.length && !existingContent.trim() ? existingContent.length || 2 : 2
    const extraLength = additions.join(', ').length + spacing
    if (declaration.includes('\n') || declaration.length + baseIndent.length + extraLength <= IMPORT_WIDTH) {
      appendEntries(edit, source, specs, open, close, additions, newline)
      continue
    }

    // A full reflow overwrites the specifier range, so upgrades are rendered into the replacement text.
    rewritten.add(node.start)
    let leading = source.slice(open + 1, specs[0]?.start ?? close).trim()
    let trailingComma = false
    const old = specs.map((spec, index) => {
      const gap = source.slice(spec.end, specs[index + 1]?.start ?? close)
      const comma = maskComments(gap).indexOf(',')
      const before = comma >= 0 ? gap.slice(0, comma).trim() : gap.trim()
      const dropped = droppedType.get(spec.start)
      const specification = dropped ? source.slice(dropped.end, spec.end)
        : retainedType.has(spec.start) ? 'type ' + source.slice(spec.start, spec.end)
        : source.slice(spec.start, spec.end)
      const item = [leading, specification, before].filter(Boolean).join(' ')
      leading = comma >= 0 ? gap.slice(comma + 1).trim() : ''
      trailingComma = comma >= 0
      return item
    })
    const added = leading ? [leading + ' ' + additions[0], ...additions.slice(1)] : additions
    edit.update(open, close + 1, multilineNamed([...old, ...added], { ...style, indent: baseIndent, trailingComma }))
  }

  for (const upgrade of upgrades ?? []) {
    if (upgrade.declarationStart !== undefined && rewritten.has(upgrade.declarationStart)) continue
    for (const span of upgrade.dropType ?? []) {
      const keyword = absolute(span)
      edit.remove(keyword.start, keyword.end)
    }
    for (const { start: offset } of upgrade.keepType ?? []) edit.appendLeft(start + offset, 'type ')
  }

  if (remaining.length) {
    const directives = program.body.filter(node => 'directive' in node && typeof node.directive === 'string')
    const preceding = last ?? directives.at(-1) ?? program.hashbang
    const lines = groupImports(remaining).map(group => renderGroup(group, style)).join(newline)
    if (preceding) {
      const position = start + preceding.end
      const gap = source.slice(position, end)
      const lineEnd = /^[\t ]*(?:\/\*[^\r\n]*?\*\/[\t ]*)*(?:\/\/[^\r\n]*)?\r?\n/.exec(gap)
      if (lineEnd) edit.appendLeft(position + lineEnd[0].length, lines + newline)
      else edit.appendLeft(position, newline + lines + newline)
    } else {
      const leading = /^(?:\uFEFF)?(?:[\t ]*\r?\n)*/.exec(source.slice(start, end))![0]
      const position = start + leading.length
      const prefix = start > 0 && !leading.endsWith('\n') ? newline : ''
      edit.appendLeft(position, prefix + lines + newline)
    }
  }

  if (registration) {
    const optionAdditions: string[] = []
    if (registration.componentNames.length) {
      if (registration.components) {
        appendEntries(edit, source, registration.components.properties.map(absolute),
          start + registration.components.start, start + registration.components.end - 1, registration.componentNames, newline)
      } else optionAdditions.push('components: { ' + registration.componentNames.join(', ') + ' }')
    }
    if (registration.directiveEntries.length) {
      if (registration.directives) {
        appendEntries(edit, source, registration.directives.properties.map(absolute),
          start + registration.directives.start, start + registration.directives.end - 1, registration.directiveEntries, newline)
      } else optionAdditions.push('directives: { ' + registration.directiveEntries.join(', ') + ' }')
    }
    if (optionAdditions.length) {
      appendEntries(edit, source, registration.options.properties.map(absolute),
        start + registration.options.start, start + registration.options.end - 1, optionAdditions, newline)
    }
  }
}

export function applyFixes(analysis: Analysis): string {
  const { source } = analysis
  const edit = new MagicString(source)
  const newline = /\r?\n/.exec(source)?.[0] ?? '\n'
  for (const target of analysis.scripts) patchScript(edit, source, target, newline)
  if (analysis.createSetup?.requests.length) {
    const { lang, requests } = analysis.createSetup
    const opening = lang === 'ts' ? '<script setup lang="ts">' : '<script setup>'
    const block = [opening, ...groupImports(uniqueRequests(requests)).map(group => renderGroup(group, { indent: '', unit: '  ', newline, trailingComma: true })), '</script>', '', ''].join(newline)
    edit.appendLeft(source.startsWith('\uFEFF') ? 1 : 0, block)
  }
  return edit.toString()
}
