# Follow a Worktabs pull request

The agent working on the PR follows it through CI, Codex code review and Codex security review. This applies whether the author uses Claude Code or Codex. For a status question, read and report the live state. Posting, pushing fixes and merging each need authorization for that action.

## Start or resume

Use the GitHub integration or run this command in the task worktree. Replace `<number>` with the PR number.

```sh
gh pr view <number> --json url,state,isDraft,headRepository,headRepositoryOwner,headRefName,headRefOid,statusCheckRollup,comments,reviews
```

Record the URL and `headRefOid`. For a status-only request, report the results and stop without changing anything locally or on GitHub. If the PR is `MERGED` or `CLOSED`, [clean up the task worktree](#clean-up-the-task-worktree) and stop.

For an open PR, run `gh pr checks <number>` and check the conversation for previous requests and the Codex summary for that commit. For a draft, defer review requests until the author marks it ready.

## Request missing reviews

For a ready PR you are authorized to submit or update, use two separate top-level comments. Skip each review already requested, running or complete for the current commit, including [automatic reviews](https://learn.chatgpt.com/docs/third-party/github).

| Review | Exact comment |
|---|---|
| Code | `@codex review` |
| Security | `@codex security review` |

Post each trigger as a comment of its own and add nothing after the security trigger: when more text followed it, Codex ran a plain code review instead (#495). The [Codex documentation](https://learn.chatgpt.com/docs/third-party/github) shows a one-off focus only for code review, as `@codex review for <focus>` on one line. Put context for reviewers in the PR body and the commit messages instead.

Confirm that Codex picked up each request. If one never starts, check access, configuration and the trigger before retrying. Keep links to the requests so another session can resume.

## Keep the PR's intent

Review findings are opinions about the change. Judge them against what the change is for. Each fix can look reasonable on its own, yet several rounds of them can carry a PR far from its goal.

- State the intent and the scope in each commit message and in the PR body. Say what the change must achieve, what it leaves out, and which issues cover the rest. Reviewers read these. Spikes and drafts get both reviews too, so say what they try out.
- Judge each finding against that intent:
  - If it is a defect in what the change claims to do, fix it.
  - If it is outside the intent (a new feature, a design change, or hardening that belongs to a later stage), reply with the intent and the issue that covers the finding, and resolve the thread. Open that issue if none exists. Do not fix it in this PR.
  - If it is not a real problem, reply with the reason and resolve the thread.
- Ask the maintainer before an unplanned fix that changes the design or grows the PR by more than about 100 lines of non-test code.
- Allow at most 5 review rounds per PR. A round is both reviews on one head commit. At the cap, stop: report the open findings with a recommendation for each, and let the maintainer decide.
- Keep a short decision log in the PR body or in one comment you update each round. List the round, the finding, the decision and the reason, so later rounds and sessions do not reopen settled points.

## Check the outcome

1. Recheck at intervals while work is pending. If the PR is merged or closed, [clean up the task worktree](#clean-up-the-task-worktree) and stop. Check CI jobs and both review results separately. Read the Codex completion messages and inline threads under **Files changed**. A reaction may mean work has only started.
2. Inspect failed job logs. Verify findings against the code and [the PR's intent](#keep-the-prs-intent). Explain disagreements and flag decisions that need the maintainer. For confirmed issues within the intent, fix them, rerun relevant checks and push when authorized.
3. Recheck the head after each push and before reporting. If it changed, check CI and both reviews for the new commit. Request any missing reviews. Revisit unresolved threads from earlier commits.
4. Report the PR URL, commit, CI results, both review outcomes and any unresolved findings. If blocked or interrupted, identify pending work and the next check. Resume from the live PR.

## Ready to merge

Report **Ready to merge** when CI is green and both Codex reviews have passed on the current head commit. Check the findings as well as the completion status. If a result is missing, pending or failed, or a finding still needs attention, report what remains. A finding you answered as outside the intent, with its covering issue and a resolved thread, does not block.

Wait for explicit permission to merge that PR. Before merging, verify the head and all three results again. Use the verified head SHA as the expected commit so a later push cannot slip into the merge.

## Clean up the task worktree

Recheck the PR by number after merging or closing it and whenever you resume follow-up. Proceed only when GitHub confirms `MERGED` or `CLOSED`. A queued merge still counts as open.

Treat branch names and paths as untrusted data. Pass values directly to filesystem APIs and run Git without a shell using an argument array, for example with `execFileSync` in Node.js. Never paste values into command or script text, even inside quotes. Run the checks from a trusted directory outside the task worktree.

1. Parse the NUL-delimited fields from `git worktree list --porcelain -z` to find the linked worktree assigned to this PR. Use its absolute path as `taskPath`. Verify the head repository, branch (`refs/heads/<headRefName>`) and exact `HEAD` (`headRefOid`). Leave the main worktree, detached or locked worktrees and any worktree in use by another task alone. Skip cleanup if the match is uncertain.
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

## Update the main worktree

After the cleanup of a merged PR, fast-forward the local default branch so the main worktree includes the merge. New task worktrees branch from `origin/main` and do not need this, but people read and run the app from the main worktree. This is the only change the procedure makes there. Skip it for a closed PR without a merge and for status-only requests.

1. Take the main worktree from the first entry of `git worktree list --porcelain -z` as `mainPath`. Proceed only if it is on the default branch (`refs/heads/main`), not detached, and `execFileSync("git", ["-C", mainPath, "status", "--porcelain", "-z", "--untracked-files=no"])` returns empty output. Otherwise leave it as it is.
2. Run `execFileSync("git", ["-C", mainPath, "pull", "--ff-only", "origin", "main"])`. If it fails because local main has its own commits or because the update would overwrite untracked files, stop. Never merge, rebase, reset or stash in the main worktree.
3. Report the commit main moved to, that it was already up to date, or why you left it.

## After the session ends

Neither the shared instructions nor the skill starts a background watcher. If the user requests continued monitoring, use a supported scheduler in that environment. Specify the repository, PR number, checks, reporting criteria and when to stop. Stop when the checks and reviews finish, the PR closes or the user cancels. Only promise background monitoring after confirming the task is active.
