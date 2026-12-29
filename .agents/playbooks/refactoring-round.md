---
extends:
when: Apply when asked to work through several Worktabs refactoring issues in order, usually the sub-issues of one parent issue. Skip it for a single refactoring.
---

# Run a refactoring round

Take the listed issues one at a time, with one PR per issue. For each issue, run the bundled Refactoring playbook, or Perf issue if the goal is speed. Then run Opening a PR and Shipping with the [Codex review playbook](codex-reviews.md). This file adds the order, records and reports around them. See [#715](https://github.com/worktabs/worktabs/issues/715) for an example.

## Before the first issue

1. Read the parent, every listed issue and the current rules in [AGENTS.md](../../AGENTS.md). Check open PRs and worktrees for the same work.
2. Write down what the request authorizes. This playbook grants no permission to merge, close the parent or file issues. Explicit permission to merge the round's PRs covers the PR of each listed issue and no others. Without it, stop at each readiness report.
3. In the main worktree, keep a checklist at `.audit/issue<parent>.todo.md` and a decision log at `.audit/issue<parent>.tsv`, using the **show-me-your-work** skill. If there is no parent, use the first issue's number. Add `.audit/` to the file that `git rev-parse --git-path info/exclude` prints. Both files must outlive the task worktrees.

## For each issue

1. Confirm that the previous PR is merged. Its worktree must be gone, or you must have reported why the safeguards kept it. Only then create a worktree from the latest `origin/main`.
2. Copy the steps of the playbooks that apply into the checklist before editing. Log a skipped step and its reason when you skip it. Tick a step only after a log row points to its evidence. Run `deslop`, `no-comments` and `blast-radius` before opening the PR and give each its own row.
3. Search beyond the files that the issue names. Look for the same responsibility under other names and in other views and layers. Follow the data from creation to disposal. Separate shared rules from intended differences. Keep the change within the issue's goal and note anything else as a [candidate](#out-of-scope-candidates).
4. Add tests that pin the behavior on the old code first. Then run the old and new code on the same inputs and count the differences. Cover boundaries, missing and empty values, and random input. For async code, vary the order, cancellation and retries, and compare the order and number of side effects. Compare public APIs, saved data and messages too.
5. Prove that the comparison can fail by running it against a deliberately broken copy. Check inside the script that settings such as the time zone took effect.
6. For a performance change, measure the old code before editing and the new code under the same conditions. Record the data size, machine, number of runs, medians and the cases that did not improve. Do not run benchmarks or comparisons at the same time as the full tests, because the load can skew timings and fail tests that depend on time.
7. Get the independent verdict that Shipping requires before opening the PR, so that a gap it finds does not cost a review round. The verifier returns the verdict to you because no PR exists yet. Add it to the PR after opening, with the revisions that Shipping step 1 records. After any later push, check whether the verdict still covers the patch.
8. Open the PR with `Closes #<issue>` for its own issue, never the parent. Run the review loop.
9. When CI, both Codex reviews and the independent verdict cover this head with no unaddressed findings, post the [readiness report](#readiness-report). Recheck the head SHA, then merge if authorized. Otherwise stop and wait.
10. Confirm that the merge commit is on main and the issue is closed. Follow the [worktree safeguards](../../docs/agents/worktrees.md) before starting the next issue. If you continue past this merge, first run the log audit and review that **show-me-your-work** requires at each landing.

## Readiness report

Post the report as a comment on the PR before the merge, and give the same content in chat. A chat message alone can be lost when the session is summarized. Post a new report if the head changes. Leave out private data, local user paths and the text of the review request comments.

- Ready to merge, with the issue number, PR URL and head SHA
- What changed
- Test results and the comparison between old and new code, with counts
- CI by OS and the result of each Codex review on this SHA
- The independent verdict and the SHA it was given for
- Skipped steps with reasons, and remaining concerns

## Finish the round

1. Confirm that every PR is merged, every listed issue is closed and main's CI passed on the last merge that ran it. Close the parent if authorized.
2. Run the log audit and review for the rows since the last landing.
3. Report one table row per issue with the PR, merge commit, refactoring techniques, comparison and measurements, CI and reviews. Then list the candidates, the skipped steps with reasons and the remaining concerns. State what was not measured or tested.

## Out-of-scope candidates

Look for the same code smells in other features and layers. Keep these findings out of the current PR. Report them at the end. File issues only when asked, even for a correctness or data problem that poteto-mode would track. Tell the user about such a problem as soon as you confirm it. Record the following for each one:

- The problem and its file, function and lines
- The evidence, marked as confirmed by running, confirmed by reading or a guess
- The likely effect
- The refactoring technique that fits
- A priority from P1 to P3
- Any existing issue that covers it, after searching open and closed issues
