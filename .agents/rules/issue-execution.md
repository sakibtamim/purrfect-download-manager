---
trigger: manual
---

# Issue Execution Protocol

Follow this protocol when implementing a GitHub issue.

## 1. Discovery

- Fetch issue details before coding:

```bash
gh issue view <ISSUE_NUMBER> --comments
```

- Confirm scope, acceptance criteria, and any unresolved discussion.
- If issue context is missing or contradictory, pause and ask for clarification.

## 2. Implementation Plan

- Map issue scope to concrete files first.
- Keep changes focused; avoid unrelated refactors.
- Reuse existing architecture patterns in:
  - `src/lib/`
  - `src/store/`
  - `src/components/`
  - `src-tauri/src/`
  - `extension/`

## 3. Validation Rules

- Always run `pnpm lint` and `pnpm typecheck`.
- Run `pnpm test` for domain logic, calculations, download/settings state, or utilities.
- Run `cargo test --manifest-path src-tauri/Cargo.toml` and `cargo clippy --manifest-path src-tauri/Cargo.toml` for Rust changes.
- For build- or release-sensitive work, run `pnpm build` (and `pnpm package:extension` for extension changes).

## 4. Completion Criteria

Before marking done, ensure:

- Acceptance criteria are explicitly satisfied.
- Any skipped/deferred item is documented with reason and follow-up path.
- Relevant docs are updated when behavior changes (`README.md`, `ROADMAP.md`, `docs/taxonomy/project-ledger.md`, `.github/SECURITY.md`).
