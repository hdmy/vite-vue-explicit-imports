# Package conventions

- Keep the public core API in `src/index.ts`. Separate project discovery, registry, analysis and source edits.
- Keep Vitest suites and input fixtures under `test/`. Tests that create project files must clean up their scratch directories.
- Use pnpm and keep generated `dist/`, `node_modules/` and test scratch directories out of source control.
- Ship the migration skill in `skills/vite-vue-explicit-imports/`. Keep the workflow in `SKILL.md` and manual cases in `references/`.
- Keep release checks in `test/package.mjs` and the isolated consumer in `test/consumer.mjs`. Run `pnpm run verify:release` before publishing. It installs the packed tarball with minimum and local peer versions in temporary directories and removes them on exit.
