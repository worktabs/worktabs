---
extends: opening-a-pr, babysit, session-pickup, shipping
when: Apply to every Worktabs PR submission, update, push, ready transition, follow-up, resume or merge, including tasks that never mention babysitting.
---

# Check both Codex reviews

- **In** "Open PRs ready" honor explicit draft requests and use the [Worktabs template](../../.github/pull_request_template.md). Record the change's intent in the PR and commits.
- **After** "Opening a PR does not start a babysit." Run the review loop immediately after authorized submission, even without a separate babysit request.
- **After** "Declare the mode in your first line" run the loop only if the chosen mode is `drive`. Keep `check` read-only and `threads-only` limited to threads.
- **After** "Reconstruct operational state." Refresh the live PR and resume the loop for an authorized follow-up.
- **Before** "Land only the contiguous verified run rooted at the bottom." Require the result below for every PR. Never carry Codex results across heads, even for an identical patch.

## Review loop

1. Designate one agent to post requests for this PR. Run this loop on submission, when marking ready, on resume and after **every push** to an open PR, including fixes outside babysit. Status requests are read-only. For those, report the live state and stop without posting, pushing or cleaning up. Check the repository, PR number, state, draft flag, head SHA, comments, reviews, inline threads and CI on GitHub. For example, start with `gh pr view <number> --json state,isDraft,headRefOid,comments,reviews,statusCheckRollup`. Wait for GitHub to show the pushed SHA. Stop on closed or merged PRs. Defer draft reviews until ready.
2. Track Code Review and Security Review separately by repository, PR and current head SHA. Count automatic reviews. Match each to its commit or a confirmed request for that head. Recheck the live head and requests before each post. Restart if the head has changed. If already requested, running or complete, skip that kind. If failed, ambiguous or never picked up, report the blocker with links and investigate before retrying. For each confirmed missing review when authorized to submit or update the PR, post only its exact line as a separate top-level PR comment. Extra text can trigger the wrong review ([#495](https://github.com/worktabs/worktabs/issues/495)).

   | Kind | Entire comment |
   | --- | --- |
   | Code | `@codex review` |
   | Security | `@codex security review` |

3. Confirm each request starts. Save the SHA and request links for resumption. Poll CI and both reviews through completion. If CI shows an [agent configuration checklist](../../docs/agents/pstack.md#review-plugin-changes), review the listed changes, including the upstream diff for a new pin. Record the result in the PR before declaring readiness. Read the summaries and inline findings. A reaction, a green watcher or an internal pstack review cannot establish completion. Judge findings against the stated intent. Before fixing, check the round limit. Fix confirmed issues in scope when authorized, rerun checks and restart at step 1 after pushing. Explain disagreements, escalate scope changes and revisit unresolved threads. After five rounds (one pair per head), report remaining findings and wait for the maintainer before further fixes.
4. Reread the live head before declaring readiness and again before merge. Restart for any new head. Report the PR URL, SHA, CI, both results and outstanding findings. Require green CI, two completed successful reviews on that SHA and no unaddressed findings. Missing evidence blocks readiness. Merge only with explicit permission for this PR and an expected head SHA. Follow the [worktree safeguards](../../docs/agents/worktrees.md) after merge or close.
