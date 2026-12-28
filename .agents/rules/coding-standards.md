---
trigger: always_on
---

# Coding Standards

## 1. Safety First

- Verify file paths with workspace tools (`list_dir`, `file_search`, `grep_search`) before editing.
- Do not add or upgrade dependencies without explicit user approval.
- When dependencies change, run `pnpm audit` and do not introduce high/critical vulnerabilities.
- Keep commits focused by concern (code, config, docs).

## 2. TypeScript and React

- Follow strict TypeScript patterns. Avoid `any` unless there is no practical alternative.
- Prefer explicit types for component props, store state, and helper return values.
- Keep React components small and composable.
- Use memoization (`useMemo`, `useCallback`) only when it prevents meaningful re-render cost.

## 3. Project Conventions

- Keep reusable app logic in `src/lib/` and state management in `src/store/`.
- Co-locate tests next to domain utilities where practical (for example `*.test.ts`).

## 4. Verification and Docs

- Run `pnpm lint` and `pnpm typecheck` for code-quality and static type validation.
- Run `pnpm test` (Vitest) and `cargo test --manifest-path src-tauri/Cargo.toml` (for Rust changes) when behavior or business logic changes.
- Keep docs in sync when behavior changes (`README.md`, `ROADMAP.md`, `docs/taxonomy/project-ledger.md`, `.github/SECURITY.md`).
