import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { version as vite } from 'vite'
import { version as vue } from 'vue'

const temp = mkdtempSync(join(tmpdir(), 'explicit-imports-'))
try {
  // A publish dry run still needs a real tarball for the isolated consumers.
  const [{ filename }] = JSON.parse(execFileSync('npm', ['pack', '--no-dry-run', '--json', '--pack-destination', temp], { encoding: 'utf8' }))
  for (const [v, u] of [['5.0.0', '3.3.0'], [vite, vue]]) {
    const cwd = join(temp, v + '-' + u)
    mkdirSync(cwd)
    writeFileSync(join(cwd, 'package.json'), '{"private":true,"type":"module"}')
    writeFileSync(join(cwd, 'pnpm-workspace.yaml'), 'allowBuilds:\n  esbuild: true\n')
    execFileSync('pnpm', ['add', join(temp, filename), 'vite@' + v, 'vue@' + u], { cwd, stdio: 'inherit' })

    const root = join(cwd, 'node_modules/vite-vue-explicit-imports')
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    for (const entry of ['.', './vite']) {
      for (const key of ['types', 'import'])
        assert.ok(statSync(join(root, pkg.exports[entry][key])).size > 0)
    }
    for (const file of ['SKILL.md', 'references/manual-fixes.md'])
      assert.ok(statSync(join(root, 'skills/vite-vue-explicit-imports', file)).size > 0)

    const cli = join(cwd, 'node_modules/.bin', pkg.name)
    execFileSync(cli, ['--help'], { cwd })
    assert.ok(execFileSync(cli, ['--version'], { cwd, encoding: 'utf8' }).includes(pkg.version))
    copyFileSync('test/consumer.mjs', join(cwd, 'consumer.mjs'))
    execFileSync(process.execPath, ['consumer.mjs', v, u], { cwd, stdio: 'inherit' })
  }
}
finally {
  rmSync(temp, { recursive: true, force: true })
}
