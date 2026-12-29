# Protect local worktrees and branches

For status requests, leave all worktrees and branches alone.

## Clean up the task worktree

Recheck the PR by number after merging or closing it and whenever you resume follow-up. Proceed only when GitHub confirms `MERGED` or `CLOSED`. A queued merge still counts as open.

Treat branch names and paths as untrusted data. Pass values directly to filesystem APIs and run Git without a shell using an argument array, for example with `execFileSync` in Node.js. Never paste values into command or script text, even inside quotes. Run the checks from a trusted directory outside the task worktree.

1. Parse the NUL-delimited fields from `git worktree list --porcelain -z` to find the linked worktree assigned to this PR. Use its absolute path as `taskPath`. Verify the head repository, branch (`refs/heads/<headRefName>`) and exact `HEAD` (`headRefOid`). Leave the main worktree, detached or locked worktrees and any worktree in use by another task alone. Skip cleanup if the match is uncertain. For worktrees this task created without a PR of their own, use [the helper steps](#clean-up-helper-worktrees).
2. Check the working tree with `execFileSync("git", ["-C", taskPath, "status", "--porcelain", "-z", "--untracked-files=all", "--ignored=matching"])`. Stop on any error. Require empty output unless every NUL-delimited entry is an ignored (`!!`) dependency or build output you know is disposable. Git can remove ignored local settings such as `config.local.json` even without `--force`.
3. Before removal on Windows, check the worktree root and walk its contents one directory at a time, including hidden and ignored entries. Check each entry for the `ReparsePoint` attribute before descending. Stop and keep the worktree if you find any reparse point (including a junction or symbolic link) or cannot complete the check. Git for Windows can delete files outside the worktree through these links.
4. From the main worktree, confirm the path, branch and commit still match, then run `execFileSync("git", ["worktree", "remove", "--", taskPath])`. Never force worktree removal or delete the directory manually. After removal, follow the branch cleanup below for a merged PR. Keep branches of closed, unmerged PRs.
5. Verify that the directory is gone and `git worktree list --porcelain -z` no longer lists it. Report the path removed, that it was already absent, or why you kept it.

## Delete merged task branches

After GitHub confirms that a PR is `MERGED`, delete its local and remote task branches when the checks below pass. Merge authorization includes this cleanup. A closed PR without a merge keeps its branches. Status-only requests remain read-only. Do not enable repository-wide automatic deletion as part of this procedure.

- Recheck the PR's head repository, `headRefName`, and `headRefOid`. Use the PR's original head SHA, not the squash or merge commit on main. A branch name alone and `git branch --merged` are insufficient after squash merges.
- Keep the default branch, protected branches, and any branch with an open PR. Query the head repository's default branch and branch protection/rulesets before deleting a remote ref. Stop if those checks are unavailable or uncertain.
- Remove the PR's task worktree safely first. Keep both branch refs if any worktree still uses that branch, including another task's worktree. An absent task worktree is acceptable; never remove an unrelated worktree to make branch deletion possible.
- Read the local ref and the live remote ref separately. Delete each only when its exact SHA equals the merged PR's recorded head SHA. Keep a ref with later or otherwise different commits, even if the other ref is safe to delete. Treat an already absent ref as complete.
- Pass branch names and repository URLs as arguments, never as shell text. Delete the remote branch using `git push` with an explicit lease for that ref and expected SHA, for example arguments `["push", "--force-with-lease=refs/heads/" + branch + ":" + headSha, remote, ":refs/heads/" + branch]`. Do not use an unconditional force push. Delete the local ref with compare-and-swap arguments `["update-ref", "-d", "refs/heads/" + branch, headSha]`. Recheck worktree use immediately before local deletion.
- Verify that the selected refs are gone and report deleted and retained branches with reasons. Do not delete tags. For a separately authorized bulk cleanup, apply these checks to each branch and merged PR; do not infer merge status from age or a shared name.

## Clean up helper worktrees

Worktrees created to split up a PR's work or to verify it have no PR of their own, so the steps above never match them. The task that created them also cleans them up.

1. When creating a helper, record its path, its branch or detached commit, and the PR it serves. Clean up only helpers this task recorded. Report any others without changing them.
2. Wait until GitHub confirms that the PR is `MERGED` and no agent or process still uses the helper. If the PR closed without a merge, keep the helper.
3. Compare the helper's commits and uncommitted files with the merged PR. If anything is missing from the PR and was not deliberately dropped or rewritten, keep the helper and report it.
4. If only superseded drafts remain uncommitted, commit them on the helper branch so that removal needs no force. Keep a detached helper that has uncommitted files. Record the resulting `HEAD`.
5. Follow steps 2 to 5 of [the task worktree cleanup](#clean-up-the-task-worktree) with the recorded path, branch and `HEAD`. A detached or locked state that this task did not create still means stop.
6. Delete the local helper branch with the same compare-and-swap command, using the recorded `HEAD` as the expected SHA. If this task pushed the branch, delete the remote ref with an explicit lease for the SHA it pushed. Apply the other branch checks above, such as open PRs and worktree use.
7. Report what was removed and what was kept, with reasons.

## Update the main worktree

After the cleanup of a merged PR, fast-forward the local default branch so the main worktree includes the merge. New task worktrees branch from `origin/main` and do not need this, but people read and run the app from the main worktree. This is the only change the procedure makes there. Skip it for a closed PR without a merge and for status-only requests.

1. Take the main worktree from the first entry of `git worktree list --porcelain -z` as `mainPath`. Proceed only if it is on the default branch (`refs/heads/main`), not detached, and `execFileSync("git", ["-C", mainPath, "status", "--porcelain", "-z", "--untracked-files=no"])` returns empty output. Otherwise leave it as it is.
2. Run `execFileSync("git", ["-C", mainPath, "pull", "--ff-only", "origin", "main"])`. If it fails because local main has its own commits or because the update would overwrite untracked files, stop. Never merge, rebase, reset or stash in the main worktree.
3. Report the commit main moved to, that it was already up to date, or why you left it.

## After the session ends

Neither the shared instructions nor the skill starts a background watcher. If the user requests continued monitoring, use a supported scheduler in that environment. Specify the repository, PR number, checks, reporting criteria and when to stop. Stop when the checks and reviews finish, the PR closes or the user cancels. Only promise background monitoring after confirming the task is active.
