# Follow a Worktabs pull request

The agent working on the PR follows it through CI, Codex code review and Codex security review. This applies whether the author uses Claude Code or Codex. For a status question, read and report the live state. Posting, pushing fixes and merging each need authorization for that action.

## Start or resume

Use the GitHub integration or run these commands in the task worktree. Replace `<number>` with the PR number.

```sh
gh pr view <number> --json url,state,isDraft,headRefOid,statusCheckRollup,comments,reviews
gh pr checks <number>
```

Record the URL and `headRefOid`. Check the PR conversation for previous requests and the Codex summary for that commit. Stop if the PR is closed or merged. For a draft, defer review requests until the author marks it ready.

## Request missing reviews

For a ready PR you are authorized to submit or update, use two separate top-level comments. Skip each review already requested, running or complete for the current commit, including [automatic reviews](https://learn.chatgpt.com/docs/third-party/github).

| Review | Exact comment |
|---|---|
| Code | `@codex review` |
| Security | `@codex security review` |

Confirm that Codex picked up each request. If one never starts, check access, configuration and the trigger before retrying. Keep links to the requests so another session can resume.

## Check the outcome

1. Recheck at intervals while work is pending. Check CI jobs and both review results separately. Read the Codex completion messages and inline threads under **Files changed**. A reaction may mean work has only started.
2. Inspect failed job logs. Verify findings against the code. Explain disagreements and flag decisions that need the maintainer. For confirmed issues within scope, fix them, rerun relevant checks and push when authorized.
3. Recheck the head after each push and before reporting. If it changed, check CI and both reviews for the new commit. Request any missing reviews. Revisit unresolved threads from earlier commits.
4. Report the PR URL, commit, CI results, both review outcomes and any unresolved findings. If blocked or interrupted, identify pending work and the next check. Resume from the live PR.

## Ready to merge

Report **Ready to merge** when CI is green and both Codex reviews have passed on the current head commit. Check the findings as well as the completion status. If a result is missing, pending or failed, or a finding still needs attention, report what remains.

Wait for explicit permission to merge that PR. Before merging, verify the head and all three results again. Use the verified head SHA as the expected commit so a later push cannot slip into the merge.

## After the session ends

Neither the shared instructions nor the skill starts a background watcher. If the user requests continued monitoring, use a supported scheduler in that environment. Specify the repository, PR number, checks, reporting criteria and when to stop. Stop when the checks and reviews finish, the PR closes or the user cancels. Only promise background monitoring after confirming the task is active.
