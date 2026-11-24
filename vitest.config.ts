import { defineConfig } from 'vitest/config'

// The suite runs real Vite builds, TypeScript and isolated verification copies. A global timeout
// keeps those integration-heavy tests from failing on a loaded machine; it does not change any
// product gate.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], testTimeout: 120_000, hookTimeout: 60_000 } })
