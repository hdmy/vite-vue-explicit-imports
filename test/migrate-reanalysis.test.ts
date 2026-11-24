import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'pathe'
import { afterEach, describe, expect, test, vi } from 'vitest'

const fixMock = vi.hoisted(() => ({
  impl: undefined as ((analysis: { source: string }) => string) | undefined,
}))

vi.mock('../src/fix', async () => {
  const actual = await vi.importActual<typeof import('../src/fix')>('../src/fix')
  return {
    ...actual,
    applyFixes: (analysis: Parameters<typeof actual.applyFixes>[0]) =>
      fixMock.impl ? fixMock.impl(analysis) : actual.applyFixes(analysis),
  }
})

import { migrate, openSession } from '../src/run'

const roots: string[] = []
afterEach(() => {
  fixMock.impl = undefined
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createProject(files: Record<string, string>) {
  const root = mkdtempSync(resolve(tmpdir(), 'explicit-imports-reanalysis-'))
  roots.push(root)
  for (const [path, content] of Object.entries(files)) {
    const file = resolve(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  return root
}

const baseFiles = {
  'src/auto-imports.d.ts': "export {}\ndeclare global { const ref: typeof import('vue').ref }",
  'src/components.d.ts': 'export {}\n',
  'src/main.ts': 'export const count = ref(0)\n',
}

describe('migrate post-transform re-analysis', () => {
  test('moves fixable finding to manual when transform produces no change', async () => {
    fixMock.impl = analysis => analysis.source
    const root = createProject(baseFiles)
    const session = await openSession({ root })
    const result = migrate(session)
    expect(result).toMatchObject({
      changed: [],
      fixable: [],
      fixed: [],
      pending: [],
      manual: [{ name: 'ref', fixable: false, reason: 'Automatic fix produced no change for this finding.' }],
      completeness: { status: 'incomplete', manual: 1, reasons: ['manual'] },
    })
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(baseFiles['src/main.ts'])
  })

  test('does not report finding as fixed when transformed output still fails re-analysis for that finding', async () => {
    fixMock.impl = analysis => `// untouched ref\n${analysis.source}`
    const root = createProject(baseFiles)
    const session = await openSession({ root })
    const result = migrate(session)
    expect(result).toMatchObject({
      changed: [resolve(root, 'src/main.ts')],
      fixable: [],
      fixed: [],
      pending: [],
      manual: [{ name: 'ref', fixable: false, reason: 'Automatic fix did not resolve this finding.' }],
      completeness: { status: 'incomplete', manual: 1, reasons: ['manual'] },
    })
  })

  test('withholds writes and marks file skipped when transformed output introduces syntax errors', async () => {
    fixMock.impl = () => 'export const count = ('
    const root = createProject(baseFiles)
    const session = await openSession({ root })
    const result = migrate(session)
    expect(result).toMatchObject({
      changed: [],
      fixable: [],
      fixed: [],
      pending: [],
      status: 'failed',
      skipped: [{ file: resolve(root, 'src/main.ts'), code: 'scan-error' }],
      manual: [{ name: 'ref', fixable: false, reason: expect.stringContaining('re-analysis') }],
      completeness: { status: 'incomplete', scanStatus: 'failed' },
    })
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(baseFiles['src/main.ts'])
  })

  test('keeps completeness.pending aligned with pending findings when dry-run transform does not resolve a finding', async () => {
    fixMock.impl = analysis => `// untouched ref\n${analysis.source}`
    const root = createProject(baseFiles)
    const session = await openSession({ root })
    const result = migrate(session, { dryRun: true })
    expect(result).toMatchObject({
      changed: [resolve(root, 'src/main.ts')],
      fixable: [],
      fixed: [],
      pending: [],
      manual: [{ name: 'ref', fixable: false, reason: 'Automatic fix did not resolve this finding.' }],
      completeness: { status: 'incomplete', manual: 1, pending: 0, reasons: ['manual'] },
    })
    expect(readFileSync(resolve(root, 'src/main.ts'), 'utf8')).toBe(baseFiles['src/main.ts'])
  })
})

