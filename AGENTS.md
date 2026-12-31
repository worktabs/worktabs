# Worktabs

Worktabs runs code-server for each git worktree in an Electron tab on Windows and macOS. WSL tabs run on Windows. See the [source map](docs/agents/layout.md) and [architecture](docs/architecture.md).

Use [pstack](docs/agents/pstack.md) for engineering work in Codex and Claude Code. For every PR submission, update, push, resume or merge, apply the [Codex review playbook](.agents/playbooks/codex-reviews.md) even on small edits or if pstack is unavailable. Require CI and **both** Codex reviews on the current head. Status requests are read-only. Merge only when asked. To find refactoring candidates or re-evaluate finished refactoring, open the [discovery playbook](.agents/playbooks/refactoring-discovery.md). To run a refactoring parent issue or a full refactoring cycle, open the [round playbook](.agents/playbooks/refactoring-round.md).

## Worktrees and contributions

- Check `git status --short --branch` and `git worktree list`. Reuse the task's worktree or run `git fetch origin main` and `git worktree add --no-track -b <type>/<name> <sibling-path> origin/main`. Switch there and verify the branch before installing or editing. Leave main and unrelated work alone.
- Follow [CONTRIBUTING](.github/CONTRIBUTING.md) for branches and English commits, issues and PRs. State intent, use imperative Conventional Commit titles and link issues with `Closes #number`. After a PR merges or closes, follow the [worktree safeguards](docs/agents/worktrees.md).
- Use the GitHub CLI (`gh`) first for issues, pull requests, reviews and CI. Check Actions logs with `gh run view <run-id> --log` and use `gh api` for details. Use a browser only when the task requires the UI or `gh` cannot provide the evidence you need.

## Code and verification

- Keep logic testable without Electron or VS Code. Add regression tests for fixes. Use `makeRepo` from `test/support.js` and `path` in Git tests. Follow the [JSDoc and page script rules](docs/development.md#javascript-and-page-scripts). Explain why in English comments.
- Before you write a helper or mechanism, search for an existing one to reuse, but leave intentional copies and code with different responsibilities [as they are](docs/agents/refactoring-techniques.md#when-to-leave-the-code-alone). When a change replaces code, check the callers and remove in the same PR what the change leaves without a use, including parameters, state, re-exports and production code that only tests still call. Do not add return values, fields, settings or abstractions only for a possible future use, and when you port code, find out which behavior the new place needs instead of copying the old structure. Keep what public APIs, outside users, stored files, older versions or dynamic calls still need, and leave unrelated cleanup out.
- In Rust (`native/core`), keep `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings` and `cargo test --locked` passing. Test behavior changes against local servers. Keep OS-specific code and FFI in their own modules behind a small interface. See [development](docs/development.md#rust).
- Bump `version` in `helper-extension/package.json` for any change under `helper-extension/` so tabs reinstall it.
- Pass full English literals with `{name}` placeholders to `t()`. Use `data-i18n` in HTML. Document behavior in English in `docs/`. Only update Japanese docs when asked. Follow [translations](docs/translations.md) for `sync-ja` and `Translation: not needed`.
- In each new session run `npm ci --no-audit --no-fund` in the task worktree, then `npm run check`, `npm run lint`, `npm run typecheck` and `npm test`. On Linux, compare the [smoke check](docs/development.md#smoke-check-on-linux) with clean main for changes to main.js, pages or code-server managers. [Show visible changes](docs/development.md#showing-ui-changes) in chat.
- Use Windows and Ubuntu CI. Also run `gh workflow run mac.yml --ref <branch>` and wait for macOS behavior or packaging changes, OS-dependent fixes affecting macOS, new tests that start processes, or major Electron upgrades. Report tests and pending checks by OS in the [PR template](.github/pull_request_template.md).
