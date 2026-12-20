# Worktabs

Worktabs runs code-server for each git worktree in an Electron tab on Windows and macOS. WSL tabs run on Windows. Use the [source map](docs/agents/layout.md) to find files and [architecture](docs/architecture.md) for how they fit together.

## Before editing

- Check `git status --short --branch` and `git worktree list`. Use a separate worktree per task. Reuse one already assigned to this task. Leave the main worktree and unrelated changes alone, except for fast-forwarding main after a merge.
- For new work, run `git fetch origin main` and `git worktree add --no-track -b <type>/<name> <sibling-path> origin/main`. Switch to that directory and verify the branch before editing or installing dependencies. Follow the [branch naming rules](.github/CONTRIBUTING.md#2-branches).

## Rules

- Write comments in English. Explain why. Keep logic testable without Electron or VS Code and add tests for fixes. For git tests use `makeRepo` from `test/support.js` and build paths with `path`.
- Keep JavaScript type-checked with JSDoc. Follow the [type and page script rules](docs/development.md#javascript-and-page-scripts) when editing source.
- In Rust (`native/core`), write comments in English that explain why. Keep `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test` passing, with tests against local servers for behavior changes. Keep OS-specific code and FFI in their own modules behind a small interface. See [development](docs/development.md#rust).
- Bump `version` in `helper-extension/package.json` whenever you change anything in `helper-extension/`. Tabs use it to decide when to reinstall the helper.
- Pass complete English UI strings to `t()` as literals with `{name}` placeholders. Use `data-i18n` attributes in HTML. Adding Japanese UI strings is optional.
- Document behavior changes in `docs/` in plain English. Keep the README brief. Only update Japanese documents when asked. Use the `sync-ja` skill or follow [translations](docs/translations.md). For English edits that need no translation, include `Translation: not needed` in the commit message.

## How to verify

- In a new session run `npm ci --no-audit --no-fund` in the task worktree before checks. See [development](docs/development.md) for running and packaging the app.
- Run `npm run check`, `npm run lint`, `npm run typecheck` and `npm test`. See [tests and CI](docs/development.md#tests) for coverage and platform checks.
- On Linux, run [the smoke check](docs/development.md#smoke-check-on-linux) for changes to `main.js`, pages or code-server managers. Compare with a clean checkout of main.
- Use Windows and Ubuntu CI by default for PRs. If the PR includes any of the following changes, also run `gh workflow run mac.yml --ref <branch>` and wait for the result.
  - A change to macOS-specific behavior or a fix for an OS-dependent bug affecting macOS, even in shared code (for example, macOS shell startup).
  - A change to how the Mac app is built or packaged.
  - A major Electron upgrade.
- For other PRs, skip macOS CI without waiting for it. Examples include routine shared UI or logic changes, sidebar refactors, Windows-only or WSL-only changes, and updates limited to docs, the app version or the changelog.
- State what you tested and list remaining checks by OS in the [PR template](.github/pull_request_template.md).
- For visible changes, [show the result](docs/development.md#showing-ui-changes) with a screenshot in the current chat.

## Pull request follow-up

- Write issues, commits and PRs in plain English. Follow [CONTRIBUTING.md](.github/CONTRIBUTING.md). Use Conventional Commit prefixes and imperative titles for commits and PRs. Use bullets for reasons and verification changes in commits. Link issues with `Closes #number`.
- When opening or updating an authorized PR, use the `pr-follow-up` skill or read [the shared procedure](docs/agents/pull-requests.md). Request both Codex reviews once per head commit when ready. Track CI and both reviews through completion, fix confirmed issues in scope, and repeat after a push. Report results or blockers. Merge only when asked.
- When a PR you are working on is merged or closed, [remove its local task worktree](docs/agents/pull-requests.md#clean-up-the-task-worktree) if safe. After a merge, also delete its local and remote task branches and [fast-forward the main worktree](docs/agents/pull-requests.md#update-the-main-worktree) when safe using the same procedure. Keep branches of closed, unmerged PRs. Status-only requests are read-only.
