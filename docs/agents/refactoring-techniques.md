# Smells and refactoring techniques

Reference for the [discovery](../../.agents/playbooks/refactoring-discovery.md) and [round](../../.agents/playbooks/refactoring-round.md) playbooks. It names what to look for in Worktabs and the standard techniques that may fit. Choose and combine techniques from the code in front of you. Any other technique from the refactoring catalog is fine if it fits better. Applying a technique is never the goal.

## Smells found in Worktabs

Most of these come from code that was added feature by feature without finding what already existed. The linked issues and PRs show a real case.

| Look for | Techniques that may fit | Keep it as it is when | Case |
| --- | --- | --- | --- |
| An existing helper written again, often under another name or with one extra condition | Replace Inline Code with Function Call. Extract Function only if no shared one exists | The inputs mean something else, or the code runs in a process of its own | [#616](https://github.com/worktabs/worktabs/issues/616) |
| A shared function whose callers all repeat the rule around it | Extract Function, Parameterize Function | The callers' rules change for different reasons | [#636](https://github.com/worktabs/worktabs/issues/636) |
| One feature improved while its neighbor keeps the old problem | Move Function, Replace Inline Code with Function Call | The neighbor differs on purpose | [#617](https://github.com/worktabs/worktabs/issues/617) |
| The same default or fallback filled in by several readers | Move Function, Introduce Special Case | Missing, unknown and explicitly empty values have different meanings | [#586](https://github.com/worktabs/worktabs/pull/586) |
| A new kind that needs one more branch in several places | Move Function into the existing registry, a lookup table, Replace Conditional with Polymorphism | The branches test the same value to answer different questions | [#587](https://github.com/worktabs/worktabs/pull/587) |
| State updates and cleanup spread over success, failure, cancel and retry | Extract Function, Encapsulate Variable | The paths differ on purpose, for example for late events | [#618](https://github.com/worktabs/worktabs/issues/618), [#716](https://github.com/worktabs/worktabs/issues/716) |
| Checks after an `await` that differ from place to place | Extract Function, Decompose Conditional | The checks ask different questions | [#717](https://github.com/worktabs/worktabs/issues/717), [#732](https://github.com/worktabs/worktabs/issues/732) |
| An error turned into an ordinary value, as in `.catch(() => 0)`, so that "could not check" reads as "nothing there" | Introduce Special Case, Replace Error Code with Exception | The value is only shown, and the next read corrects it | [#765](https://github.com/worktabs/worktabs/issues/765) |
| A file that is there but cannot be read for a moment, treated like a missing one | Introduce Special Case, Decompose Conditional | The file is a cache that is rebuilt completely | [#771](https://github.com/worktabs/worktabs/issues/771), [#772](https://github.com/worktabs/worktabs/issues/772) |
| State that says "done" before the write succeeded, or a failure with no way back: no retry, a dropped queue, a feature that stays off | Split Phase, Slide Statements | Doing it again could repeat an effect, such as sending a message twice | [#773](https://github.com/worktabs/worktabs/issues/773), [#770](https://github.com/worktabs/worktabs/issues/770) |
| A wait for a page, process or host without a limit | Replace Inline Code with Function Call, with `within` from `src/util.js` and a fallback that means "no answer" | The user sees the progress and can cancel. Work that takes minutes needs a limit of its own | [#767](https://github.com/worktabs/worktabs/issues/767) |
| A getter, search or test that also changes state | Separate Query from Modifier | Never for the read itself. Keep the time of the update for the callers | [#697](https://github.com/worktabs/worktabs/issues/697) |
| A factory or controller with several responsibilities | Extract Class, Move Function, Split Phase | The split only adds argument passing | [#619](https://github.com/worktabs/worktabs/issues/619), [#639](https://github.com/worktabs/worktabs/issues/639) |
| One loop that matches, totals and prepares the next request | Split Phase, Decompose Conditional | Splitting needs large intermediate data or another scan | [#698](https://github.com/worktabs/worktabs/issues/698) |
| A required dependency hidden by an empty default callback | Change Function Declaration | A caller really leaves out an optional notification | [#620](https://github.com/worktabs/worktabs/issues/620) |
| A whole list copied or scanned for one new row or one redraw | Substitute Algorithm, Split Phase | The cost does not grow with the data, or no gain can be measured | [#696](https://github.com/worktabs/worktabs/issues/696), [#710](https://github.com/worktabs/worktabs/issues/710) |
| Values matched by position, such as headers and cells or a long argument list | Introduce Parameter Object | The values do not change together | [#699](https://github.com/worktabs/worktabs/issues/699) |
| Array indexes and special values known to both producer and consumer | Replace Magic Literal | The value is used once, beside its definition | [#700](https://github.com/worktabs/worktabs/issues/700) |
| Compatibility code that may have no use left | Remove Dead Code | A release wrote the old format. [#485](https://github.com/worktabs/worktabs/issues/485) tracks planned removals | [#502](https://github.com/worktabs/worktabs/pull/502) |
| An abstraction or option that nobody needs | Inline Function, Inline Class, Remove Middle Man | It guards an OS, process or compatibility boundary | None yet |

Size alone is not evidence. A long factory of small named functions, many options in one object or a `switch` needs a concrete change or bug that it makes harder.

## When to leave the code alone

- The current code has a sound reason, such as a process boundary or an event that can arrive late.
- Sharing would mix rules that are meant to differ.
- The abstraction would be harder to follow than what it replaces.
- The real benefit of a speedup cannot be confirmed. If the change also makes the code easier to read, judge it as a refactoring instead.
- A supported release or stored file still needs the old behavior.
- Another change already solved it.
- The check shows that the problem does not exist.
- Whether code is unused cannot be proven. Look at settings, dynamic registration, stored files and released versions too.

## Settled differences

Earlier rounds kept these on purpose. Do not unify them without a new reason.

- **Element builders.** Usage, Security, Stalled and the extensions dialog treat null, zero and empty text differently ([#650](https://github.com/worktabs/worktabs/pull/650)).
- **Calendar days.** The Security model starts its days from timestamps. The Usage and Harness models use `YYYY-MM-DD` keys ([#642](https://github.com/worktabs/worktabs/issues/642)).
- **Empty chart axis.** Usage returns `[0]` and Security returns `[0, 1]` ([#640](https://github.com/worktabs/worktabs/issues/640)).
- **Totals of a merged PR.** They include work from before the period. Totals of the period do not ([#636](https://github.com/worktabs/worktabs/issues/636)).
- **Months.** The app stores 13 months and shows 12 ([#719](https://github.com/worktabs/worktabs/issues/719)).
- **Tab and run checks.** `sameRun` needs the same run. `sameOrEndedRun` also accepts a run that has ended ([#717](https://github.com/worktabs/worktabs/issues/717)). To check after an `await`, take `runCheck(tab)` before it, which remembers the run ([#732](https://github.com/worktabs/worktabs/issues/732)).
- **Helpers in `wsl-agent.js`.** The agent runs by itself inside WSL and keeps its own copies ([layout](layout.md)).
