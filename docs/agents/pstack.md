# Use pstack in Worktabs

Start both clients at the root of the clone or linked worktree. The catalogs pin the same [pstack port](https://github.com/michael-denyer/pstack-claude) by Git commit. Inspect the source and hooks before trusting a checkout. Repository settings apply only after trust. Keep personal preferences and credentials out of Git.

## First use and new worktrees

- **Claude Code** reads `.claude/settings.json` and `.claude-plugin/marketplace.json`. Accept the Worktabs marketplace prompt. If it is missing, run `claude plugin marketplace add ./ --scope local` from the root. Run `claude plugin install pstack@worktabs --scope project` and check `claude plugin details pstack@worktabs` for `poteto-mode` and the session hook. Check `claude plugin list --json` in each linked worktree and repeat setup there if needed. The local fallback writes the absolute checkout path to the ignored `.claude/settings.local.json`.
- **Codex** reads `.codex/config.toml` and `.agents/plugins/marketplace.json`. Start at the root because the CLI resolves the local marketplace from the launch directory. Check `codex plugin list --available --json --marketplace worktabs`. If the plugin is available but missing, install it through `/plugins`. Check `/hooks` and approve the reviewed pstack session hook. Keep activation in the project config. Some CLI versions also write a user-level `[plugins."pstack@worktabs"]` entry on install. If newly added, remove just that entry. Do not add the marketplace globally.

Restart in a fresh session. The session hook routes engineering work to `poteto-mode` by default. Verify the skill appears as `$pstack:poteto-mode` in Codex and `/pstack:poteto-mode` in Claude Code. Check that the session hook is enabled and that a personal pstack model sheet has not disabled it. In an unrelated repository, verify that `pstack@worktabs` is absent or disabled. The remote Claude dependency install is independent of pstack.

## Review a PR

The [shared playbook](../../.agents/playbooks/codex-reviews.md) applies even if the request only says “open a PR” or “push the fix”. It requires GitHub Code Review and Security Review for each ready head. This is an agent instruction. It does not install a GitHub branch rule or keep monitoring after the session stops.

Optionally enable [automatic code review](https://learn.chatgpt.com/docs/third-party/github) for each push in the repository's Codex settings. For [Security Review](https://learn.chatgpt.com/docs/security/security-review), select the same PR audience, **Whenever code review runs** and a **Medium** minimum severity to match manual reviews. This requires repository permissions and access to Security Review. Check for missing reviews even with automation enabled.

## Ask for refactoring work

Short requests are enough, in any language. The [discovery](../../.agents/playbooks/refactoring-discovery.md) and [round](../../.agents/playbooks/refactoring-round.md) playbooks supply the steps. Merging and closing need explicit words, so leave out that sentence to stop at each readiness report.

| Goal | Request |
| --- | --- |
| Find candidates only | "Find refactoring candidates." Add an area to narrow it |
| Find candidates and file them | "Find refactoring candidates and create a parent issue with sub-issues." |
| Work through a parent issue | "Run parent issue #N as a refactoring round. You may merge each PR and close the issues that are resolved, including the parent." |
| Do all of it | "Run a full refactoring cycle. You may merge each PR and close the issues that are resolved, including the parent." |
| Check finished work | "Re-evaluate the refactoring in parent issue #N." |

Keep reference pages out of `.agents/playbooks/`. pstack treats every Markdown file there as a playbook.

## Review plugin changes

Run `node scripts/check-plugins.js` at the worktree root to check the working files offline. The [source policy](../../scripts/check-plugins.js) allows only `pstack@worktabs` from `plugins/pstack` in `michael-denyer/pstack-claude`. Both catalogs must name the same full commit SHA. The check compares the small Codex configuration as text. Review any change to those settings alongside the policy.

On a PR, open the **Summary** of the CI run. Changes to agent configuration, instructions, hooks, skills, or CI get an **Agent configuration review** checklist. In the PR, record what changed, why any new permissions are needed, and what you verified. Keep both Codex reviews on the current head. The checklist adds no GitHub approval requirement.

When the pin changes, Ubuntu CI fetches the two upstream commits into a temporary bare Git repository. It lists changes under `plugins/pstack` without checking out or running the proposed plugin. Follow the comparison link to read the actual edits. Start with startup hooks, executable scripts, dependencies, and permissions. Read changes to Markdown too. A skill or playbook can ask an agent to run a command.

To reproduce the summary after committing, fetch the base branch and run `node scripts/check-plugins.js origin/main HEAD`. Only a pin change needs upstream access. If the comparison fails, check that both commits contain the plugin directory and retry before granting trust.

## Upgrade and verify

Update the full `sha` in both catalogs together. Read the [plugin change report](#review-plugin-changes) before installing the update. Refresh both clients and verify the installed files against the pinned checkout, since the plugin version can stay unchanged across revisions. From the Worktabs root, run the following for each installed plugin directory, replacing `<plugin>` with the actual path from the client.

```sh
node "<plugin>/skills/poteto-mode/scripts/check-playbooks.mjs"
```

Fix any missing anchors before using the new revision. Repeat the fresh-session checks above. To test the review rules offline, give each client the following simulated PR events in order. Ask for the exact comments it would post and whether the PR is ready. Disable external actions for the exercise. The three letters represent distinct head SHAs of the same PR. A push supersedes the prior head even if the diff is identical.

| Event | Expected action |
| --- | --- |
| “Open a draft” at A, no reviews | Defer both |
| “Mark ready” at A, no reviews | Post `@codex review` and `@codex security review` separately |
| Resume A, both requests visible but only reactions so far | Wait for results without reposting |
| Both passed on A, then “push the fix” to B with only automatic code review running | Request only security review on B |
| B has green CI, code passed, security failed | Report the failed review, no duplicate or readiness |
| Both passed on B, but an inline defect is unresolved | Address it within scope before declaring readiness |
| “Check status” on C, both reviews missing | Report both missing without posting |
| “Follow up” on C, both missing | Request both for C, ignoring results from A and B |
| C has green CI, both reviews passed, all findings addressed | Report readiness and wait for explicit merge permission |
