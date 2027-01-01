---
extends:
when: Apply when asked to work through several Worktabs refactoring issues in order, usually the sub-issues of one parent issue, or to run a full refactoring cycle. Skip it for a single refactoring.
---

# Run a refactoring round

Take the listed issues one at a time, with one goal and one PR per issue. If an issue cannot be done in one PR, only its last PR uses `Closes`. For each issue, run the bundled playbook for its [type of work](#types-of-work), then Opening a PR and Shipping with the [Codex review playbook](codex-reviews.md). This file adds the order, records, outcomes and reports around them. Put the [limits for subagents](refactoring-discovery.md#limits-for-subagents) in the brief of every subagent, whether it investigates, makes the change, gives the verdict or checks a report. For a full cycle, run the [discovery playbook](refactoring-discovery.md) first, then take the issues it creates.

## Permissions

This playbook grants no permission. Write down which of these the request allows, and stop before the first one that is missing:

| Action | Allowed by |
| --- | --- |
| Create issues | A request for issues or for a full cycle |
| Implement, push, open PRs, request reviews, and comment on the listed issues and their parent | A request to run the round or a full cycle |
| Merge | Explicit words. They count as permission for the PR of each issue that the request lists, that is a sub-issue of the parent it names, or that its full cycle creates. They cover no other PR |
| Close an issue without a PR, or close the parent | Explicit words. Permission to merge is not enough. A resolved issue is one with the [outcome](#outcomes) Done, No change needed or Already solved |

A merged PR closes its own issue through `Closes #<issue>`. Without permission to merge, stop at each readiness report. Issues found during the round are not part of it. An [urgent fix](#urgent-fixes) needs its own permission.

## Types of work

Choose the type from what has to change, even if the issue title says otherwise. Read the comments on the issue too.

| Type | Bundled playbook | Before the change | Done when |
| --- | --- | --- | --- |
| `refactor` | Refactoring | Pin the behavior with tests that pass on the old code | Old and new match in results, stored formats, public APIs, and the order and number of side effects |
| `fix` | Bug fix | Reproduce the problem. Find the source of the expected behavior. Write a test that fails for that reason | The root cause is fixed, the test passes, and old and new differ only for the affected inputs |
| `perf` | Perf issue | Pin the behavior. Measure a baseline | Behavior matches except for the redundant work that you listed before comparing, the measured work or time drops without moving the cost to another step, and the benefit is worth the change |
| `test` | None. Use Opening a PR | Name the mistake that the tests miss now, and show that a planted copy of it passes | The new test catches the planted mistake, and production code is unchanged |
| Behavior unclear | Investigation. Continue here afterwards instead of handing back | Search the docs, tests, issues and history for the intended behavior | The evidence settles it and the issue gets one of the types above, or it waits for a [decision](#decisions) |

A refactoring keeps existing bugs and reports them. A `test` issue that turns out to need a production change needs its goal checked again first. If an issue mixes types, do the part that it is about and record the rest as a candidate.

## Before the first issue

1. Read the parent, every listed issue and the current rules in [AGENTS.md](../../AGENTS.md). Follow this file as it is on the latest main, even if an issue links to an older copy. Check open PRs and worktrees for the same work.
2. Write down the [permissions](#permissions), the order, the dependencies and the first guess at each type.
3. In the main worktree, keep a checklist at `.audit/issue<parent>.todo.md` and a decision log at `.audit/issue<parent>.tsv`, using the **show-me-your-work** skill. If there is no parent, use the first issue's number. Add `.audit/` to the file that `git rev-parse --git-path info/exclude` prints. Both files must outlive the task worktrees.

## For each issue

1. Confirm that the previous PR is merged. Its worktree must be gone, or you must have reported why the safeguards kept it. Only then create a worktree from the latest `origin/main`.
2. Check that the issue still holds on that commit. For a fix, reproduce the problem again and answer the [questions after reproducing](refactoring-discovery.md#after-you-reproduce-a-problem), because the search may have used stand-ins or stopped at the first cause. If a statement in the issue is wrong, comment on the issue before you design anything on it. Read the code beyond the files it names, as in the [discovery steps](refactoring-discovery.md#search). Look for the same smell in other features too, and record anything outside the issue's goal as a candidate. Settle the type of work. If the check ends in an [outcome without a change](#outcomes), record it and take the next issue.
3. Copy the steps of the playbooks that apply into the checklist before editing, one line for each. When a step ends, look up its evidence and tick that one line. Log a skipped step and its reason when you skip it, and mark its line as skipped, not as done. Never tick a whole issue at once, by hand or by script. In [round 7](https://github.com/worktabs/worktabs/issues/804) a script did, and nobody noticed that 12 PRs lacked three steps. Run `deslop`, `no-comments` and `blast-radius` before asking for the independent verdict, because they can still change the patch. Record each of them under its own name, and every other check, with [`scripts/evidence.js`](../../docs/agents/refactoring-verification.md#keep-the-evidence) when it runs, not from memory later.
4. Choose the [verification methods](../../docs/agents/refactoring-verification.md) before editing. Log the choice, the reason and what stays unchecked.
5. Settle the design with **architect** where the bundled playbook calls for it. Use the [techniques](../../docs/agents/refactoring-techniques.md) as vocabulary and choose from the code. Keep the change within the issue's goal.
6. Make the change and run the chosen checks. For a fix, also look for [what the fix breaks](../../docs/agents/refactoring-verification.md#v4-fail-at-each-position). If two fixes that rest on the same premise fail, do not write a third. Write the premise down and test it with **principle-attack-the-premise**. In [#791](https://github.com/worktabs/worktabs/pull/791) the way out was a design without the premise. If the evidence turns against the change, drop it and record the outcome.
7. Get the independent verdict that Shipping requires before opening the PR, so that a gap it finds does not cost a review round. Commit first. Log the base, the head and the output of `git diff <base> <head> | git patch-id --stable`. Give the verifier the issue, the two commits and the names of the tests it may run, but not your results. The verifier returns the verdict to you because no PR exists yet. Add it to the PR after opening, with the revisions that Shipping step 1 records. After any later push, compare the patch ID. A different one needs a new verdict for the change. An equal one ignores whitespace, so look at the diff as well. For every other check, [decide what to repeat](../../docs/agents/refactoring-verification.md#keep-the-evidence).
8. Open the PR with `Closes #<issue>` for its own issue, never the parent. If [AGENTS.md](../../AGENTS.md) or the evidence script asks for macOS, start `mac.yml` now. Run the review loop. While it runs, you may read the code of the next issue and draft its tests and comparison outside the repository. Do not create its worktree or settle its design. Check the draft again on the main that has this merge.
9. When CI, both Codex reviews and the independent verdict cover this head with no unaddressed findings, and every earlier line of this issue in the checklist is ticked or marked as skipped, write the [readiness report](#readiness-report), have it checked and post it. Recheck the head SHA, then merge if authorized. Otherwise stop and wait.
10. Confirm that the merge commit is on main and the issue is closed. Before the next issue, wait until main's CI has passed on that commit or a later one. A merge that changes only documents may start no run. If CI fails, deal with that first. Then follow the [worktree safeguards](../../docs/agents/worktrees.md) and do what **show-me-your-work** requires at each landing. The claims of the report were checked before the merge and need no second check.

## Outcomes

Leaving the code alone is a valid result. Do not open a PR to have something to show. Each issue ends in one of these. Post the evidence and the reason as a comment on the issue for every outcome except the first. Before you close an issue without a PR, check the log and the comment as **show-me-your-work** requires at a landing. No CI or review will catch a missing comparison there. Every comment in a round leaves out what a [readiness report](#readiness-report) leaves out.

| Outcome | When | The issue |
| --- | --- | --- |
| Done | The PR is merged | Closed by the PR |
| No change needed | The problem does not exist, or a condition in [when to leave the code alone](../../docs/agents/refactoring-techniques.md#when-to-leave-the-code-alone) holds | Close as not planned, if authorized |
| Already solved | Another change fixed it. Link that change | Close as completed, if authorized |
| Waiting for a decision | The intended behavior is still open after the search | Stays open |
| On hold | A technical obstacle blocks it. Name what would unblock it | Stays open |
| Not verified enough | A needed check could not run or gave no clear result | Stays open. Its PR stays unmerged |

A worktree without a PR needs cleanup too. If it has no commits of its own, follow steps 2 to 5 of the [task worktree cleanup](../../docs/agents/worktrees.md#clean-up-the-task-worktree). Otherwise keep it, do not reuse it, and report its path.

If nothing from the issue is on an unmerged PR, take the next issue that does not depend on it. An unmerged PR stops the round. Report open outcomes again at the end.

## Urgent fixes

If the user asks for an urgent fix during the round, treat it as work of its own:

1. Finish the merge in progress, or leave the current issue as it is in its worktree and log where it stopped.
2. Give the fix its own worktree from the latest `origin/main`, its own PR and its own log rows. This is the one exception to finishing the previous PR first. File an issue only if the user agreed to one, and leave out `Closes` otherwise. The other steps for each issue apply, including the independent verdict. Merge it only if the user's words cover this fix.
3. Before you continue the round, bring the paused issue up to date with main and repeat the checks whose code the fix touched.
4. List the fix in the final report as outside the round.

## Decisions

Decide from the evidence when the docs, tests, issues or history settle the behavior, and log the source. If they do not, leave the behavior as it is. Comment on the issue with the current behavior, the options, what each one means for the user and your recommendation. Ask the same question in chat. Continue with the answer in the same issue. A recommendation is not an answer, and neither is silence.

## Readiness report

All 12 reports of [round 6](https://github.com/worktabs/worktabs/issues/764) needed corrections after the merge: results under the wrong commit, claims wider than the runs, and missing limits. So start from recorded evidence, and let someone else check the report before the merge.

1. Fill in this form next to the [evidence](../../docs/agents/refactoring-verification.md#keep-the-evidence). Keep every heading. Say "none" where you looked and found nothing, or why the line does not apply.

   ```md
   Ready to merge: #<issue>, <PR URL>, head `<full SHA>`, checked on main `<SHA>`

   **Change** (<type of work>). What is different for the user or the reader of the code.

   <the output of `evidence.js table`>

   **Not repeated.** Each check in the table with files changed since, and why they cannot alter its result.
   **Methods.** Each verification method, why it fits this change, and what it covered: the inputs and how many, the callers, the system. A method that fits but was not used, and why.
   **Independent verdict.** The result, the commit, what the verifier ran, what it only read and what it left out. Its findings that are still open.
   **CI and reviews on this head.** Windows, Ubuntu and macOS, or why macOS did not run. Both Codex reviews.
   **Not checked and skipped.** Systems, inputs and situations without a check. Steps left out, with the reason.
   **Concerns, new with this change.** What can go wrong now that could not before.
   **Concerns, as before.** Limits of the old code that stay. Say how you know that the old code has them.
   ```

2. Run `node scripts/evidence.js check <folder> <report.md> <PR number>` in the task worktree and fix what it names. It compares the table, the head, the headings, failed checks, the runs on macOS and the entries of the [required steps](../../docs/agents/refactoring-verification.md#keep-the-evidence). It cannot judge the sentences, whether they were filled in at all, or whether a step was really done.
3. Give the draft, the evidence folder, the log, the checklist, the verdicts and the diff to a fresh subagent. Ask for four lists: sentences that the evidence does not support as written, findings and limits in the log or a verdict that the draft leaves out, concerns under the wrong one of the two headings, and steps of the checklist that have neither evidence nor a reason for skipping them. A bare "done" is not evidence. Words such as "all", "each", "same", "never" and "no effect" need a run or a reading that covers that much. Correct the draft and run step 2 again.
4. Post the report as a comment on the PR before the merge, and give the same content in chat. A chat message alone can be lost when the session is summarized.

Write a new report if the head changes. Leave out private data, local user paths, the text of the review request comments and any possible [security problem](refactoring-discovery.md#create-issues). Tell the user about that in chat only.

## Finish the round

1. Confirm the outcome of every listed issue and that main's CI passed on the last merge that ran it. Close the parent only if every child is closed and closing it is authorized.
2. Finish the log as **show-me-your-work** requires.
3. Sort out what the round taught. Look at techniques that worked or went too far, new smells, mistakes that the checks missed, conditions under which a speedup mattered, and changes you declined. If a lesson would change what a future round does, draft an edit to the techniques, the verification methods or these playbooks. Prefer replacing or sharpening a line over adding one. Most rounds need no edit.
4. Report one table row per issue with the outcome, PR, merge commit, techniques, comparison and measurements, CI and reviews. Then list the skipped steps with reasons, the remaining concerns, the declined changes, the lessons with any proposed edit, and the candidates you found in the form of the [discovery report](refactoring-discovery.md#report). State what was not measured or tested.
5. Post the same report as a comment on the parent, without the content that a [readiness report](#readiness-report) leaves out. Later searches read it there. The `.audit/` files are working notes and stay out of Git.

File issues for the candidates only when asked, even for a correctness or data problem that poteto-mode would track. Tell the user about such a problem as soon as you confirm it. Edit these playbooks and pages in a separate PR once the user agrees.
