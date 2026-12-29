# Purrfect Download Manager Agent Guide

This file defines baseline behavior for coding agents working in this repository.

## First Read

Core rules (`always_on`) live under `.agents/rules/`:

- `.agents/rules/guardrails.md`
- `.agents/rules/coding-standards.md`
- `.agents/rules/security-standards.md`
- `.agents/rules/project-structure.md`
- `.agents/rules/tech-stack.md`

Task-specific rules (`manual`, load when relevant):

- `.agents/rules/issue-execution.md`
- `.agents/rules/issue-creation-standards.md`
- `.agents/rules/pr-code-review-address-guidelines.md`
- `.agents/rules/onboarding.md`

## Non-Negotiables

- Never commit directly to protected branches (`deploy` or `develop`).
- Use focused, atomic commits.
- Do not suppress build, lint, or test failures silently.
- Do not edit lockfiles manually.
- Keep documentation and rules in sync with behavioral or workflow changes.

## Repo Shape

This is a single Next.js + Tauri application with a companion browser extension.

- `src/app`: App Router routes and layouts.
- `src/components`: Shared UI and feature components.
- `src/lib`: Shared helpers and service wrappers.
- `src/store`: Zustand state stores.
- `src-tauri`: Rust backend and Tauri configuration.
- `extension`: Manifest V3 companion browser extension.
- `scripts`: Local maintenance, packaging, and GitHub automation scripts.

Respect existing feature boundaries and prefer the shared `src/` modules over duplication.

## MCP and Tooling

- This repository does not include an `mcp.json` by default. If your
  environment adds MCP configuration, treat `mcp.json` as the MCP server's
  source of truth and run the corresponding project-specific commands if they
  exist. Do not assume `pnpm mcp:*` scripts are available in `package.json`.

## Working Style

- Prefer strict TypeScript-safe changes.
- Keep changes minimal and local to the task scope.
- Surface assumptions and risks clearly.
- When behavior changes, update docs in the same change.
- Primary validation commands: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm package:extension`, `cargo test --manifest-path src-tauri/Cargo.toml`, and `cargo clippy --manifest-path src-tauri/Cargo.toml`.

<!-- Added by AGYIS-HARNESS -->

<!-- SPDX-License-Identifier: Apache-2.0 -->

> Inherits universal invariants PSL-INV-001 through PSL-INV-008 from the active global Agyis plugin rules.

## Explicit Project Command Dictionary

_Explicit CLI palettes yield 10x lower human intervention rates:_

```bash
# ◆ Project Verification & Native Toolchain
pnpm test                                      # Run complete project test suite
pnpm build                                     # Build project artifacts
pnpm lint                                      # Code quality & linting checks
pnpm dev                                       # Start local development server
pnpm start                                     # Launch production runtime
pnpm typecheck                                 # Static type checking
pnpm clean                                     # Terminate zombie sidecar/app processes
pnpm tauri                                     # Execute tauri
pnpm dev:app                                   # Execute dev:app
pnpm setup                                     # Execute setup
pnpm package:extension                         # Execute package:extension
pnpm prepare                                   # Execute prepare
pnpm version                                   # Execute version
pnpm postversion                               # Execute postversion
cargo test --manifest-path src-tauri/Cargo.toml # Run Rust / Cargo test suite
cargo build --manifest-path src-tauri/Cargo.toml # Build Rust native binaries
cargo clippy --manifest-path src-tauri/Cargo.toml # Run Cargo Clippy linter

# ◆ Project Verification & Agyis Quality Gates
agyis test --diff                              # Run fast targeted tests for uncommitted changes
agyis test --full                              # Run complete project verification suite

# ◆ Environment Diagnostics, Auto-Healing & Hygiene
agyis doctor                                   # Audit 3-tier runtime matrix, hooks & DB port collisions
agyis status                                   # Print harness health, active hooks, horizon & telemetry
agyis clean                                    # Clean stale checkpoints, dead worktrees & scratchpads

# ◆ Skills, Rules, Role Playbooks & Cockpit Routing
agyis skills                                   # List installed modular skills & stack triggers
agyis rules --lint                             # Lint workspace skills and rules for echoes
agyis agents                                   # List 9 1x-quota role playbooks (0 custom .md agents)
agyis agents prompt <role>                     # Print [AGYIS-ROLE: <role>] Turn-0 prompt for built-in self/research
agyis subagents --liveness                     # Inspect active subagents & heartbeat liveness
agyis cockpit status                           # Print flight deck status, runway tokens & git state
agyis router <workflow>                        # Display dynamic subagent router briefing & payload
agyis checkpoint status                        # Check pre-compaction state capture & horizon status
agyis crosstalk status                         # Check inbound crosstalk baton, active hops & surface
agyis crosstalk list                           # List Desktop & CLI peer conversations across projects

# ◆ Remote Operations & Empirical Telemetry
agyis remote exec <target> "<cmd>"             # Multiplexed SSH with login-shell promotion
agyis remote script <target> <file>            # Stdin script streaming (zero disk footprint)
agyis remote triage <target>                   # Compact (<2KB) multi-component health report
agyis sync                                     # Bi-directional telemetry synchronization
```

<!-- End AGYIS-HARNESS -->
