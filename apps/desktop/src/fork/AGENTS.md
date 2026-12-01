# AGENTS.md — fork-owned directory

Scope: renderer components, hooks, and interaction logic for fork features.
This directory is an **island** of the fork `Nick-JuRan/PI-Desktop`; upstream
(`vastsa/PI-Desktop`) does not have it. The root `AGENTS.md` and
`apps/desktop/src/AGENTS.md` still govern code quality, architecture
boundaries, and testing here. This file tightens the rules that decide where
things go, per `FORK-STANDARD.md` (repository root), which wins over any
delivery document on placement questions (root `AGENTS.md` §1 "Workflow
policy precedence").

## Placement

- New code for a fork feature lives in this directory (or another `fork/`
  island), never inline in an upstream file. An upstream file may receive one
  hook per feature: one separate import statement placed at the very top of
  the file (before upstream's first import — upstream appends new imports at
  the end), one call / field / spread, or a `withX(upstreamValue)` wrapper.
- Never edit upstream prompt text, i18n strings, import lists, formatting, or
  comments to make room for fork code; wrap or hook instead.

## This layer

- One feature per subdirectory (`fork/<feature>/`). Pure decision logic is
  separated from DOM/React wiring so node tests can drive it without a
  browser.
- Imports are relative; islands may depend on upstream code freely, but
  upstream code reaches an island only through a registered hook.
- User-visible strings go through i18n, in the per-locale `fork` blocks.

## Documentation

- Each feature has a spec page `docs/spec/90-fork/NN-<slug>.md` with a paired
  `docs/zh-CN/spec/90-fork/NN-<slug>.md`, and its upstream hooks are
  registered in the root `FORK.md`.
- Tests live in `apps/desktop/test/fork-<feature>.test.mjs` (node runner) or
  beside the module.
