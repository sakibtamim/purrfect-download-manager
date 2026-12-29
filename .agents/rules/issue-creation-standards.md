---
trigger: manual
---

# Issue Creation Standards

Use these rules whenever creating or rewriting GitHub issues for this repository.

## 1. Required Sections

Every implementation issue must include these sections in this order:

1. Objective
2. Scope
3. Acceptance Criteria
4. Technical Notes
5. QA Checklist
6. Out of Scope

## 2. Title and Labels

- Write human-readable titles without commit prefixes.
- Apply exactly one type label:
  - `type: feature`
  - `type: bug`
  - `type: enhancement`
  - `type: infra`
  - `type: docs`
- Add one priority label when possible:
  - `priority: P0`, `priority: P1`, `priority: P2`, or `priority: P3`.

## 3. Project-Specific Acceptance Expectations

Acceptance criteria should call out applicable checks from this project:

- `pnpm lint`
- `pnpm typecheck`
- `pnpm test` (for TypeScript/logic changes)
- `cargo test --manifest-path src-tauri/Cargo.toml` (for Rust backend changes)
- Compact viewport verification (`700×450` min, `920×560` default) for UI changes

## 4. Technical Notes Requirements

Mention concrete touchpoints when known:

- Routes/pages in `src/app/`
- Components in `src/components/`
- Helpers/services in `src/lib/`
- Stores in `src/store/`
- Rust backend in `src-tauri/src/`
- Extension code in `extension/`

## 5. Preferred Creation Command

Use `gh issue create` with labels and full body content. Avoid creating empty placeholder issues unless explicitly requested.
