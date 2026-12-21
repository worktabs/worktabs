# Hand an issue to a subagent

A session that coordinates work (the control session) can give one issue to a subagent, such as a Claude Code agent or a Codex subagent, which works in its own worktree. The subagent knows only what the brief says. A missing point leads to drift, an unwanted merge, or a report without the facts needed to continue. Use the template below for every brief.

## Before writing the brief

- Check that no other session already works on the issue. Look at `git worktree list`, the remote branches and the open PRs for its number.
- Read the issue. Settle the intent and the scope with the maintainer if the issue leaves them open.
- Decide whether the subagent may merge and under which conditions. Only the maintainer's own words authorize a merge. For example: "merge into `outbound` when CI is green and both Codex reviews are clean."

## Brief template

Fill in every part. Write "none" rather than leaving a part out.

```md
You work in the Worktabs repository. Read AGENTS.md and docs/agents/pull-requests.md first and follow them.

## Task
- Issue: #<number> <title>
- Base branch: <main or an integration branch such as outbound>
- Worktree: <sibling path>, branch <type>/issue<number>-<short description>, created from origin/<base>
- PR: target <base>, link the issue with `Closes #<number>`, or note that an integration branch does not close it

## Intent and scope
- The change must: <what it achieves>
- Out of scope: <what it leaves out>, covered by <issues>
- State this intent in every commit message and in the PR body, and judge review findings against it (see "Keep the PR's intent" in the PR procedure).

## Guardrails
- <limits on the environment, such as what may be installed or where>
- Leave the main worktree, other worktrees and other PRs alone: <list them>
- Never force-push. Never force-remove a worktree.
- Do not start the full app with the user's data folder.
- Ask before an unplanned fix that changes the design or grows the PR by more than about 100 lines of non-test code.

## Review and merge
- Request both Codex reviews for each head commit. Allow at most 5 rounds.
- Merge: <"do not merge; report when ready" or the exact conditions and merge method>
- After a merge, clean up the worktree and branches as the PR procedure describes.

## Report
PR URL and head SHA; CI per OS; both Codex outcomes per round; findings declined and why; checks run and checks left by OS; decisions for the maintainer; cleanup done or the worktree kept.
```

## While the subagent works

- Do not repeat its work in the control session. Wait for its report and use status checks that change nothing.
- Pass new decisions from the maintainer to the running subagent instead of starting another one.
- Relay its report to the maintainer, including declined findings and the decisions it left open.
