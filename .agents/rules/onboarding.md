---
trigger: manual
---

# Agent Onboarding Protocol

## 1. Read Core Rules (`always_on`)

- `.agents/rules/guardrails.md`
- `.agents/rules/coding-standards.md`
- `.agents/rules/security-standards.md`
- `.agents/rules/project-structure.md`
- `.agents/rules/tech-stack.md`

Load task-specific rules (`manual`) as needed:

- `.agents/rules/issue-creation-standards.md`
- `.agents/rules/issue-execution.md`
- `.agents/rules/pr-code-review-address-guidelines.md`

## 2. Read Project Context

- `AGENTS.md` for repository rules, protected branches, and command palette.
- `README.md` for setup, scripts, and feature conventions.
- `ROADMAP.md` and `docs/taxonomy/project-ledger.md` for milestone context and architecture decisions.

## 3. Working Directives

- Respect strict TypeScript and existing architecture.
- Prefer editing existing modules over introducing new structural patterns.
- Run the appropriate checks (`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `cargo test --manifest-path src-tauri/Cargo.toml` for Rust changes).
