# Contributing to agy-run

Thank you for your interest in contributing to `agy-run`!

## Design Principles

Please keep these invariants in mind when proposing changes:

- **Zero runtime dependencies & zero build step**: Everything runs directly on Node.js >= 20 ESM and standard browser APIs.
- **Low-intrusion plugin surface**: Keep the bundle strictly to `1 Sidecar + 1 Hook script (SessionStart + PreInvocation)` (no MCP servers, global Rules, or Skills).
- **Safe process & file boundaries**: Never weaken loopback-only binding, token verification, symlink/workspace checks, or external process safety guards.
- **Isolated CSS tokens**: Prefix internal UI custom properties with `--ar-*` so they never collide with Antigravity host theme variables.

## Local Development

```bash
git clone https://github.com/pzpupu/agy-run.git
cd agy-run

# Link your local checkout directly into Antigravity's plugins directory
node scripts/install.mjs install --link

# Run all unit, linkage, UI view-model, and installer tests
npm test

# Strictly validate plugin manifest, Sidecar, and Hook definitions (requires agy CLI)
npm run validate

# Run full installation & runtime diagnostics
npm run doctor
```

UI edits in `sidecars/runner/ui/*` take effect immediately on panel refresh (`Cache-Control: no-store`). Backend changes in `lib/*` or `sidecars/runner/main.mjs` apply after restarting the Sidecar (or restarting Antigravity).

## Pull Request Checklist

- [ ] `npm test` passes with no failures.
- [ ] `npm run validate` passes with zero errors and zero warnings (if `agy` CLI is available locally).
- [ ] New behavior includes focused tests in `test/*.test.mjs`.
- [ ] User-facing UI changes include both `en` and `zh-CN` strings in `sidecars/runner/ui/i18n.js` and are verified in Light and Dark themes.
- [ ] Documentation (`README.md`, `README.zh-CN.md`, `CHANGELOG.md`, or `SECURITY.md`) is updated when public behavior or contracts change.
