# Verify a refactoring

Reference for the [round](../../.agents/playbooks/refactoring-round.md) and [discovery](../../.agents/playbooks/refactoring-discovery.md) playbooks. Choose the methods that could show that this change is wrong. Do not run all of them on every issue. Record which ones you chose, why, and what stays unchecked.

## Choose by the change

Except for a change to tests only, first compare the old and new code on the same inputs and count the differences. Load the old version from Git and the new one from the worktree, so that the [evidence](#keep-the-evidence) names what ran. Cover boundaries, missing and empty values, and random input. For async code, vary the order, cancellation and retries, and compare the order and number of side effects. Compare public APIs, saved data and messages too. For a fix, list the inputs that should differ before you run the comparison.

Then prove that the comparison can fail. Run it against a copy with a planted mistake, as in [V2](#v2-prove-that-the-tests-can-fail). Print the settings that the comparison depends on, such as the time zone, and confirm that they took effect. This applies to every comparison. The V2 entries in the table below ask for the same proof of the tests that stay in the repository.

| Change | Add |
| --- | --- |
| A rule or helper now shared by several callers | [V3](#v3-check-each-caller), and V2 at the boundaries |
| Dates, periods, limits or defaults | [V1](#v1-take-the-expected-value-from-the-specification) and V2 |
| State, event order, an operation on several targets, or code whose reads, writes, checks or waits can fail | [V4](#v4-fail-at-each-position) |
| Rows, indexes or stored formats | Feed the producer's real output to the consumer. V2 with two columns swapped |
| A fix | A failing test whose expected value comes from V1. V3 for the callers that must not change. V4 for each step that the fix adds |
| Any `perf` change | [V5](#v5-measure-the-whole-operation) |
| Tests only | V2 |
| Page scripts, load order or the main process | A run in the real Electron page, for example with the [disposable copy](../development.md#disposable-copy-of-the-app) |

## V1. Take the expected value from the specification

Differential testing cannot find a mistake that both versions share. State something that must hold according to the docs, the UI text or the issue, and compare the old and the new result with it. Work out the expected value without the code under test, for example as a literal date. Use boundary value analysis to pick inputs just before, on and after the limit.

If both versions miss the expected value, that is an existing bug. In a refactoring, record how to reproduce it and leave it for its own issue. In [#730](https://github.com/worktabs/worktabs/issues/730), old and new code agreed while the view offered 30 days and the file kept 29 after a clock change.

## V2. Prove that the tests can fail

Use mutation testing. Confirm that the check passes, then plant one mistake in an isolated copy and run the same check. Examples are a shifted boundary, a flipped comparison, two swapped columns, UTC in place of local time, or a missing state update.

- The check must fail because of the planted mistake. A syntax error, a failed start or a timeout is not a catch.
- Look at the result of the unchanged copy first. If it fails, no catch in that run means anything.
- If the mistake survives, check that the input reaches the changed line and that the result depends on it. Then add the missing case.
- Do not call a surviving mistake harmless from reading the code. Run the changed copy in the situation where it would do the most harm, and compare the results with the original. If nothing differs, name that run in the report. In [#791](https://github.com/worktabs/worktabs/pull/791) one was reported as having no visible effect, and it would have undone a user's setting.
- Set a time limit, because a planted mistake can hang a test. If the defect itself is a hang, make the test fail with a message instead of a timeout. For a promise that never settles, race it against a short timer and assert which one finished. No timer fires during a busy loop, so run that in a child process with a time limit.
- Plant mistakes in a copy, never in the task worktree. Confirm with `git status` that nothing is left behind.

## V3. Check each caller

Use characterization tests. List every caller of the shared code and record what each one did before the change. Compare each caller with its own past, not with the other callers. Look at what is counted, the units, the stored and the shown period, empty and unknown values, errors, the runtime and the format on screen and on disk. Explain each difference between callers. Mark a difference without a known reason as unconfirmed.

## V4. Fail at each position

Use fault injection. With at least three targets, compare success of all with a failure of the first, a middle and the last one. Then try cancellation, a retry, a target that is created again during the operation, and a completion that arrives late.

Fail what the code relies on too, not only its targets. Let a check, a read or a write fail once and then work again, fail every time, and never answer. For a file, try missing, damaged and unreadable separately. A check that guards against a loss must not pass when it could not run ([#765](https://github.com/worktabs/worktabs/issues/765)). After the failure is over, confirm that the next operation works and that nothing good was overwritten.

Include what happens on a real machine, not only failures on a clean one: a clock set back, a line cut off in the middle, a file that can be appended to but not replaced, a folder deleted while it is listed, and a source that goes away and comes back.

A fix is new code that can fail too. Let each step that it adds fail, and count the cases where only the new code loses or changes something. Those are defects of the fix, even if the old code failed in more cases ([#791](https://github.com/worktabs/worktabs/pull/791)).

Record the actual state of every target, notifications, cleanup, targets that were not attempted, and what a retry repeats. The return value alone hides partial success ([#731](https://github.com/worktabs/worktabs/issues/731)). Whether partial success is acceptable is a question of behavior, so follow [decisions](../../.agents/playbooks/refactoring-round.md#decisions). Say whether you used a simulator or a real host, and never inject faults into a real service.

## V5. Measure the whole operation

Measure the old code before editing, and the new code under the same conditions. Vet the numbers with the **benchmark-checklist** skill. Keep these apart:

- Elements processed, copies and scans, counted in a separate process from the timing, because counting can change the timing
- Time of the changed function
- Memory
- Time from the user's action to the finished display, in the real Electron page when users should notice. Check that the page is in view and has a size. A hidden page skips layout and drawing, and its times look too good

Use a small and a large input. Report the data size, machine, warm-up, number of runs, median, spread and the cases that did not improve. Check the steps before and after, because the cost can move: after [#696](https://github.com/worktabs/worktabs/issues/696) made unchanged redraws fast, adding a row still copied the whole history ([#710](https://github.com/worktabs/worktabs/issues/710)). Guard the gain with a test that counts work instead of time. Claim only what you measured.

## Keep the evidence

`scripts/evidence.js` stores each result with the exact content that it ran on, and prints the table for the [readiness report](../../.agents/playbooks/refactoring-round.md#readiness-report). Run it in the task worktree. Give each PR its own `<folder>`, as an absolute path in the main worktree, such as `<main worktree>/.audit/issue<number>`, because cleanup deletes the task worktree.

```sh
node scripts/evidence.js run <folder> "npm test" -- npm test
node scripts/evidence.js run <folder> "Old and new" -- node <folder>/compare.js
node scripts/evidence.js fails <folder> "New test on the old code" -- node --test test/<name>.test.js
node scripts/evidence.js add <folder> no-comments HEAD "2 findings, both fixed"
node scripts/evidence.js add <folder> blast-radius HEAD "skipped: only a test name changed"
node scripts/evidence.js table <folder>
```

- `run` and `fails` keep the whole output and take the counts of `node --test` from it. `fails` is for a check that should fail. Read its output, because it can also fail for another reason. `add` is for a check without a command, such as a review or a verdict. Name the commit that the check saw, not the one you are on now. Add the result of `mac.yml` as `macOS`, starting with its conclusion, such as `success` or `cancelled`. The result of `Independent verdict` starts with `PASS` or `FAIL`. A second result under the same name replaces the first in the table.
- `check` asks for an entry named `deslop`, `no-comments`, `blast-radius` and `Independent verdict`, because nothing else shows that one is missing. Commit first, and add each when that step ends. Say what you looked at and what you found, or write `skipped:` and the reason. The verdict cannot be skipped.
- The column **Files changed since** compares the content that the check saw with the current commit. Repeat `npm test` and the static checks if it names any file. For another check, repeat it if it runs or reads one of these files, or if you cannot tell. Otherwise give the reason in the report. Files outside the worktree and ignored files, such as `node_modules` and `native/worktabs-core`, are not tracked. Repeat a check if you change its script or one of those.
- The script records what is in the worktree, not what a command loads. So print the commit of the old version that a comparison loads.
- The script looks in new test lines for common calls such as `spawn`, `kill`, `chmod` and `process.platform`, and then asks for `mac.yml`. It does not find every case. A test like that from [#782](https://github.com/worktabs/worktabs/pull/782) passed on Windows and Ubuntu and never ended on macOS.

## Traps in this repository

- **Time zones.** Git Bash on Windows does not pass `TZ` to Node. Set it in the `env` of a child process, or in `process.env.TZ` before the first date. Print the offset to confirm it. Git for Windows does not know names such as `America/New_York`. Started from Node with one, it silently uses UTC in winter and an hour more in summer. Use `EST5EDT` when the code runs Git, because both read it, and compare a date that Git prints. No name east of UTC is known to work in both. A machine on UTC cannot show a mix-up of UTC and local time, so use zones on both sides of UTC and a time near midnight.
- **Load.** Do not run comparisons, planted mistakes or benchmarks at the same time as the full tests. Some tests depend on time and fail under load.
- **A single failure in a full run.** Run that test alone and the full suite again. Log the test, its output and both results. Do not call it unrelated without evidence. If it fails again, run it on a clean main. If main fails too, report that, and hold the PR until CI passes.
