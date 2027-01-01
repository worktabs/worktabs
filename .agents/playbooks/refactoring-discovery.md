---
extends:
when: Apply when asked to find refactoring, cleanup, performance or test candidates in Worktabs, to turn them into issues, to run a full refactoring cycle, or to re-evaluate finished refactoring.
---

# Find refactoring candidates

Find places worth changing and prove that each one matters. Leave the code as it is. A request to find candidates ends with the [report](#report). Create issues only if the request asks for them or asks for a full cycle. A full cycle then continues with the [round playbook](refactoring-round.md), whose [permissions](refactoring-round.md#permissions) apply.

## Search

1. Record the commit that you search, normally the latest `origin/main`. If the request names an area, start there. Otherwise choose areas from recent fixes and churn in `git log`, open issues, and the candidates in the closing comments of earlier parent issues.
2. Learn what is already settled. Search open and closed issues and PRs by the area's file names and terms, including issues closed as not planned. Read the [settled differences](../../docs/agents/refactoring-techniques.md#settled-differences).
3. Search wider than the named files. Look for the same purpose in other views, for the same operation under another name, and for the same data in other layers. Compare each shared helper with all of its callers. Follow the data from creation through conversion, storage, reading, display and update to disposal. Check whether a technique from an earlier round fits similar code elsewhere. For each file, command, page and host that the code relies on, ask what the caller does if it fails once, keeps failing or never answers.
4. Use the [smells and techniques](../../docs/agents/refactoring-techniques.md) as starting points. A match is not yet a candidate. Name the input, the operation or the likely next change that goes wrong or costs more because of it.
5. Try to disprove each candidate. Look for a reason in the callers, tests, docs and history with the **why** skill. Run the cheapest check that could show you are wrong, in a scratch folder outside the repository. To run tests there, export the commit, run `npm ci --no-audit --no-fund` and confirm that the tests pass before you change anything. To judge speed, use the data sizes and shapes of real use.
6. Drop a candidate that meets a condition in [when to leave the code alone](../../docs/agents/refactoring-techniques.md#when-to-leave-the-code-alone). Keep the reason for the report.

Subagents may search separate areas. Check their findings against the code yourself before you report them.

### After you reproduce a problem

The first cause you confirm is often not the only one. Answer these before you rate the candidate, and again when a round takes the issue. In a round, put the answers in the log.

- **What else ends the same way?** List each step between the trigger and the harm. Let one step at a time refuse, find nothing, answer late, or report success with only a warning. Every step that leads to the same harm belongs to the problem.
- **What does the description take for granted?** Write down each statement about Git, the system, another program or this code that the problem or its fix relies on. Test it with the real thing, even if the issue states it as a fact.
- **Who else reads or writes it?** List every writer and every reader of the same file, setting or channel, including other processes, other tabs and older versions. Decide the size of the work only after that.
- **Was the failure seen or planted?** Say which. A planted failure proves the harm, not that users meet it.

### Limits for subagents

Put these limits in the brief of every subagent, whether it searches, changes or verifies. A subagent knows only what its brief says.

- Write only in the folders that the brief names, and by absolute path. For a change that is the task worktree and a scratch folder. For a search, a verdict or the check of a report it is only a scratch folder outside every checkout. All worktrees are then read-only, so do not run `git fetch` in them either. Do not put scripts or output in any other place, not even for a moment. Temporary folders that the repository's own scripts and tests make for themselves are fine. Do not link a copy to the files of a checkout, because deleting the copy can delete them through the link.
- Do not open or list the user's real data. That covers the data folder of the installed app with its logs, the logs and settings of Claude Code and Codex, and personal files. Use made-up data. Give each run of the app, of Claude Code or Codex, or of code that reads their files a home and data folder of its own, and remove the `WORKTABS_*` variables, which can point at the running app.
- Run only the tests that the brief names. Do not install, download, commit, push, comment on GitHub or change settings unless the brief says so.
- Leave other worktrees, WSL distributions, hosts and running apps alone, unless the brief names one for a test. Stop only processes that it started.
- Report a slip instead of hiding it.

After it returns, run `git status` in each checkout it could reach.

## Rate each candidate

Rate priority by the harm if nothing changes. Rate likelihood and confidence separately. A serious guess is P1 with low confidence, and its next step is a check instead of a fix.

| Priority | Harm if nothing changes |
| --- | --- |
| P1 | Behavior differs because one place was missed, state changes unexpectedly, a state transition or stored data is wrong, or data is lost |
| P2 | One change needs edits in several places or features, responsibilities or dependencies keep growing, or work grows with the amount of data |
| P3 | Code is harder to read, names or data layouts are unclear, a small part is repeated, code is proven unused, or a small cost is wasted |

| Likelihood | Meaning |
| --- | --- |
| Often | Normal use leads to it, or a user report, a CI log or a test without a planted failure shows that it happens |
| Sometimes | It needs a documented setting, a common environment or an ordinary failure, such as a slow network |
| Rare | It needs an unusual failure at one moment, or no real trigger is known |

Give the reason for the likelihood. A failure that you planted shows what happens, not how often. Say so if nobody measured it. For a cost of maintenance, rate how often the change that pays it comes up, for example from `git log`.

Order the candidates by these groups:

1. P1, except a rare one that loses no work for good
2. P2 that happens often
3. The remaining P1
4. The remaining P2
5. P3

Within a group, put the larger effect on the user first. A lost record comes before a wrong count. Between similar effects, the more likely one comes first.

| Confidence | Meaning |
| --- | --- |
| High | You reproduced it, or read every path involved and found nothing against it |
| Medium | You read the code, but a caller, environment or reason is still unchecked |
| Low | It is a guess |

## Report

Record these for each candidate, in chat and in any issue:

- File, function and lines at the recorded commit
- The smell and the problem it causes now
- The evidence, marked as confirmed by running, confirmed by reading, or a guess
- The answers to the [questions after reproducing](#after-you-reproduce-a-problem), if you reproduced a problem
- What it affects, and what happens if it stays
- The [type of work](refactoring-round.md#types-of-work), the techniques that may fit and the expected gain
- Differences between callers that must stay
- How to [verify](../../docs/agents/refactoring-verification.md) the change
- Priority, likelihood and confidence
- Related issues and PRs, open and closed

Then list the areas you searched, the areas you did not search and the candidates you dropped with reasons. Recommend an order. Do not aim for a number of candidates. If none holds up, say what you checked and why nothing qualifies, then stop.

## Create issues

1. Never put a possible security problem in a public issue, PR or comment. Tell the user in chat and follow the [security policy](../../.github/SECURITY.md).
2. Leave out guesses. Check them first or keep them in the report. Search for duplicates again just before you create anything.
3. Give each issue one goal. Split a behavior change from a refactoring. Write in English and leave out private data and local paths.
4. State the current behavior with links pinned to the recorded commit, the acceptance criteria, the differences that must stay and the verification. For a fix, add the steps to reproduce and the source of the expected behavior. Write any open behavior question as a decision to make.
5. Create a parent that lists the order, the reason for it and the dependencies. Order the children as [rated](#rate-each-candidate), and put an issue before the ones that build on it.
6. Attach each child with GitHub's sub-issue feature. A mention in the text is not enough. The API takes the child's `id`, not its number:

   ```sh
   gh api repos/{owner}/{repo}/issues/<child number> --jq .id
   gh api repos/{owner}/{repo}/issues/<parent number>/sub_issues -F sub_issue_id=<id>
   ```

7. Read the list back with `gh api repos/{owner}/{repo}/issues/<parent number>/sub_issues`.

## Re-evaluate finished refactoring

Use this for a request to check work that is already merged. Take the rounds or PRs that the request names, or the last closed parent. Leave closed issues closed. Search the open issues first and report what they already track as tracked.

1. Check on the current main that the goal still holds. Look for new copies, callers that were missed and neighbors with the same problem.
2. Check the behavior against the docs, the UI text or the issue, and say which you used. The old comparison could only show that nothing changed. Choose from the [verification methods](../../docs/agents/refactoring-verification.md).
3. Check whether a change went too far. Look for an abstraction with one user, an extra layer nobody needs or a gain that was never measured. Undoing it is a valid candidate.
4. Give a verdict for each change with the checks you ran and what you did not check. Report new findings as candidates. "It worked as intended" is a complete result.
