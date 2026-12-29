import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build, version as vite } from 'vite'
import { resolveModes } from 'vite-vue-explicit-imports'
import explicitImports from 'vite-vue-explicit-imports/vite'
import { ref, version as vue } from 'vue'

assert.deepEqual([vite, vue], process.argv.slice(2))
assert.equal(resolveModes('warn').imports, 'warn')
assert.equal(ref(1).value, 1)
mkdirSync('src')
writeFileSync('src/auto-imports.d.ts', "export {}\ndeclare global { const ref: typeof import('vue').ref }")
writeFileSync('src/entry.js', 'export const value = ref(1)')
await build({
  configFile: false, logLevel: 'silent',
  plugins: [explicitImports({ mode: { imports: 'warn', components: 'off', directives: 'off' } })],
  build: { write: false, rollupOptions: { input: resolve('src/entry.js') } },
})
const report = JSON.parse(readFileSync('.explicit-imports-report.json', 'utf8'))
assert.deepEqual(report.findings.map(f => f.name), ['ref'])
console.log(`Packed consumer passed with Vite ${vite} and Vue ${vue}`)
