# AGENTS.md — fork-owned directory

Scope: Rust `host-core` logic for fork features (fork plugin concurrency lanes
and host-side fork extensions). This directory is an **island** of the fork
`Nick-JuRan/PI-Desktop`; upstream (`vastsa/PI-Desktop`) does not have it.
The root `AGENTS.md` still governs code quality, architecture boundaries, and
testing here. This file tightens the rules that decide where things go, per
`FORK-STANDARD.md` (repository root), which wins over any delivery document
on placement questions (root `AGENTS.md` §1 "Workflow policy precedence").

## Placement

- New Rust code for a fork feature lives in this directory (or another `fork/`
  island), never inline in upstream host-core modules (`tool_budget.rs`,
  `state.rs`, `rpc/mod.rs`, `sessions.rs`, etc.).
- Upstream files receive minimal hooks only: `crates/host-core/src/main.rs`
  declares `mod fork;`, and call sites in `rpc/mod.rs` delegate to
  `crate::fork::<feature>::…` without growing upstream modules unnecessarily.
- Never reformat, reorder imports, or edit upstream comments/logic outside the
  minimal hook site.

## This layer

- Keep `crates/host-core/src/tool_budget.rs` and `crates/host-core/src/state.rs`
  untouched whenever a fork policy can live behind its own lane/budget here.
- When a constant mirrors a TypeScript value in `packages/shared`, document the
  cross-reference in a comment on the Rust constant.
- Avoid `unwrap()` / `expect()` on external-failure paths; map admission/wait
  failures cleanly to existing host-core error types.

## Documentation

- Specification and E2E scenarios for this directory's features go to
  `docs/spec/90-fork/` with a `docs/zh-CN/spec/90-fork/` mirror and a `NAV.md`
  row in both trees — **not** into upstream spec pages.
- Fork ADRs use slug file names (`docs/adr/<slug>.md`, H1 `# ADR: …`), never a
  number.
- Register every upstream file a change touches in `FORK.md` (path, feature,
  line count, hook vs integration point, reason) in the same PR.

## Validation and delivery

- Unit tests live beside the code (`#[cfg(test)] mod tests` in each island
  module). Run `cargo fmt --manifest-path crates/host-core/Cargo.toml --check`
  and targeted `cargo test --manifest-path crates/host-core/Cargo.toml` before
  delivery.
- Branch from `origin/main`, PR base `main`, merge commit only. Sync upstream
  first (`FORK-STANDARD.md` part C) when `origin/main` is behind.
