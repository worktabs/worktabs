# What Worktabs reads, stores, and sends

**Check your version before installing.** Worktabs 0.30.0 and 0.40.0-preview.4 automatically scan both agents' past logs about a minute after startup, even with Dashboard closed or `harnessRecord` set to `false`. They default to Claude Code's **Auto** and request Codex's **Approve for me** where available. Version 0.30.0 lacks the outbound controls below.

This guide describes `main`. To exclude past sessions, choose a build with **Read agent logs for Dashboard usage** or use a separate OS account without agent history.

## Before you open a project

For an installed build, the desktop [data folder](config.md#data-folder) is `%APPDATA%\Worktabs` on Windows and `~/Library/Application Support/Worktabs` on macOS.

| Trigger | What happens | Your choices |
|---|---|---|
| First launch | Worktabs saves your agents and the Claude Code and Codex approval choices in `config.json`. It downloads code-server from GitHub Releases and extensions and language packs from Open VSX. Requests identify packages, versions, and platforms. | Choose an approval mode for each agent without a saved preference. Change it in **Settings > Agents**. |
| Antigravity permissions | Worktabs reads the global preset from `~/.gemini/config/config.json` when you open Settings or first choose Antigravity. Saving a preset changes the default for other apps that use this file too. | Review the [preset](extensions.md#google-antigravity) before saving. You can keep your current settings. |
| Automatic updates | At startup and periodically, Worktabs checks GitHub for releases and Open VSX for extensions by ID and platform. GitHub checks can use your signed-in GitHub CLI (`gh`). | Clear **Settings > Extensions and updates > Check for updates at start**. Required downloads still run. |
| Sidebar refresh | Worktabs runs `ghq list` or scans its roots, usually `~/ghq`. It reads Git worktrees, branches, and remotes and caches repository data in `repos.json`. Windows also lists WSL distributions. | Choose sources in **Settings > Locations**. Decline scans of new WSL distributions. SSH connects to hosts you select. |
| GitHub integration | By default, Worktabs lists repositories for signed-in accounts and organizations through `gh` and caches results locally. Visibility, PR, and CI checks can send repository names, branches, and commit IDs to GitHub. | Clear **Show repositories not cloned** in **Locations** to stop account listings. Checks for listed repositories continue. |
| Subscription limits | At startup and every five minutes, enabled agents' CLIs check account limits with Anthropic, OpenAI, or Google without starting a chat. Claude limits go to `usage.json`, Codex and Antigravity limits to memory. | Disable unused agents in **Settings > Agents**. Dashboard settings do not affect these checks. |

## When you add a worktree or chat

In a GitHub repository, typing an issue or PR number triggers a lookup through `gh`. Worktabs saves the number and title in local Git settings when you create the worktree.

**Suggest a branch name** sends the displayed agent your task text or issue number and title, plus up to 15 recent local and remote branch names. **Enter** or **Create** with a task or issue and an empty branch name also requests a suggestion. [Type a name first or use a PR branch](worktrees.md#suggesting-a-branch-name) to skip it.

Your first chat message stays in the extension as an editable draft until you send it. Agents and extensions can send prompts, code, and tool results to their providers or configured services. On upgrade, check **Settings > Agents** before starting a chat. Existing profiles can skip the initial questions. Resumed chats keep their own permissions.

When you enable Antigravity, Worktabs runs `agy usage --json` to read the local account's limits. The Activity list uses conversation IDs, explicit titles, states, and the kinds of requests waiting for you. Worktabs checks workspace paths inside the panel. It does not copy Google's chat text into the Activity list.

## When you use Dashboard

**Settings > Agents > Read agent logs for Dashboard usage** is off by default, including after upgrades. Enabling it scans existing and new sessions in the background and when Dashboard opens. This includes earlier CLI sessions, unrelated projects, and both agents even if you selected only one.

Worktabs reads the following paths locally and in each connected WSL distribution, using each system's home directory. It skips SSH hosts.

- Claude Code uses `~/.claude/projects`. `CLAUDE_CONFIG_DIR` overrides `~/.claude`.
- Antigravity requires a separate opt-in and runs on the local computer only. Worktabs reads workspace paths, timestamps, token counts, model names and response IDs from SQLite history in `~/.gemini/antigravity` and `~/.gemini/antigravity-cli`. A background worker skips message text when decoding the metadata.
- Codex uses `~/.codex/sessions` and `~/.codex/archived_sessions`. `CODEX_HOME` overrides `~/.codex`.

While enabled, `token-usage.json` keeps token and follow-up counts for this month and the previous 12 months by day, agent, folder, and branch. It also stores the model for each token count, log positions, and repository mappings. It omits prompts, replies, and tool contents.

Dashboard can send repository and branch names and PR numbers to GitHub through `gh` to match merged PRs and check CI, even for repositories outside the sidebar. Token counts stay local. Worktabs caches PR results in `pull-requests.json`.

**To delete saved totals**, turn the setting off, quit Worktabs, then delete `token-usage.json` and `pull-requests.json` from the desktop data folder. Turning it off alone stops scans and hides totals but keeps both files. Re-enabling it can recount the original logs.

**Activity and Harness stay on.** Worktabs follows live agent events and Claude transcripts for tab status. It keeps work and wait times in `activity-time.json` for 13 months and per-repository counts, names, and paths in `repos/<id>/harness.json` for 30 days. To show a conversation under [the worktree it works in](usage.md#the-worktree-a-conversation-works-in), it reads the paths in live tool calls and keeps only worktree folders and times in `tabs.json`. To show [a conversation's PRs](usage.md#the-prs-of-a-conversation), it reads the PR links in the transcripts of the Claude conversations you run and in the output of Codex's `gh pr create`, and keeps their addresses in `tabs.json`. It sends their repository names and numbers to GitHub through `gh`, even for repositories outside the sidebar, and only to hosts that `gh` is signed in to. [Optional viewers](usage.md#visualizer) can read agent logs separately.

## What outbound controls cover

The default [Monitor mode](outbound.md#electron) blocks nothing. Worktabs records Electron destinations and outcomes locally, even with outbound recording off. The [history](outbound.md#history) covers up to 90 days. **Security > Report > Clear history…** clears this history. Rules can restrict Electron HTTP, HTTPS, and WebSocket requests and links before browser handoff.

Code-server, extensions, agents, terminal commands, and tools such as `gh` make their own connections. **Settings > Network > Outbound recording (preview)** is off by default. It observes the tools of new local tabs and cannot block them. WSL and SSH tools, later browser requests, and some web APIs fall outside [coverage](outbound.md#coverage).

While it is on, Worktabs also looks for [connections that skip the proxy](outbound.md#connections-around-the-core) several times a second. For this it reads the names, parents, and start times of the running processes, and the addresses and ports of their sockets. On Windows it also reads the environment of some programs whose parent has ended, to find the tab they came from, and keeps none of it. The history keeps the program's name, the IP address and port, and how long the connection lasted, for the programs of your tabs only.

## Try one non-sensitive repository

1. Before first launch on a fresh profile, create `config.json` in the data folder with `{"repoSources":[],"unclonedRepos":false}`. This skips automatic repository scans and account listings.
2. Choose one agent. Select **Manual** for Claude Code or **Ask for approval** for Codex. Leave Dashboard log access off.
3. Choose **＋ > Add repository…** and select a test repository without a remote. Check `.worktreeinclude` for files such as `.env` that Worktabs would copy.
4. Choose **Add worktree…** and type `test/first-run` as the branch name before choosing **Create**. Check the extension's approval mode beside the chat input before sending a message.
