# Answer questions about Worktabs

Use this guide directly or through the `worktabs-help` skill in Codex or Claude Code. Follow the conversation from “How do I do this?” to “Why does it work that way?” without asking the user to choose a different skill.

A question calls for a read-only answer. Use the checkout and what the user has shared. Skip contributor setup, installs, builds and app launches. Leave files, branches and settings alone. Do not inspect private app data or logs, contact GitHub or file an issue.

## Check which version the answer applies to

- Use the version and environment the user gives you. The version in [package.json](../../package.json) describes this checkout. Even a matching version number can include unreleased changes.
- When the installed version is known, look for its local release tag, for example with `git tag --list v0.27.0`. If available, read the relevant section at that tag with a command such as `git show v0.27.0:docs/worktrees.md`. Compare the corresponding source or tests if the behavior differs. Keep the current branch selected.
- Lead with what works in the installed release. Label differences in the checkout separately. A proposal or work on another branch does not establish that a feature shipped. If the version, tag or evidence is missing, say what you could verify and where. Ask for a version, OS or repository location only if it changes the advice.

## Answer in the user's language

Start with the steps or the explanation they asked for. Use the UI labels for their language when known. Cite the relevant guide section or source path and identify the tag when using one.

- **How to use it.** Start with the [window map](../features.md), [usage](../usage.md), [worktrees](../worktrees.md) or [settings](../config.md). Check [WSL](../wsl.md), [SSH](../ssh.md) and [known limitations](../limitations.md) when relevant. Distinguish the host running Worktabs from the environment holding the repository.
- **Something went wrong.** Separate what the user saw from possible causes. Suggest one small, reversible check and explain what its result would tell them. Ask only for a missing detail that would change the next step.
- **Why it happens.** Give the short explanation first. For implementation details, follow the [architecture](../architecture.md) and [source map](layout.md) to the relevant source or test.

For example, if the user asks “別のタブでも VS Code の設定が変わったのはなぜ？”, check [which settings the tabs share](../usage.md#vs-code-settings) and [how Worktabs shares them](../architecture.md#sharing-vs-code-settings). Check the scope of the specific setting before suggesting a change.
