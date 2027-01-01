# Worktabs

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/assets/icon.png">
  <img src="src/assets/icon-light.png" width="80" height="80" alt="Worktabs: three stacked editor windows">
</picture>

**English** | [日本語](README.ja.md)

One window for your Claude Code, Codex, and Antigravity conversations, one tab per git worktree.

> Early preview (v0.x): settings and behavior may change from one version to the next.

![Worktabs: the sidebar lists repositories, their worktrees with their pull requests and CI, and the Claude Code and Codex conversations in each, with their states and Codex subagents; on the right, the VS Code of the selected worktree with the Claude Code chat panel. Example data.](docs/images/worktabs.png)

[Watch it in motion: a 40-second video on YouTube](https://youtu.be/DdB_f7G_cYw)

Worktabs starts a browser-based VS Code (code-server) for each git worktree and lets you switch between them from a sidebar. Each tab runs the selected agent's own extension and chat panel. On first launch, choose Claude Code, Codex, or [Google Antigravity](docs/extensions.md#google-antigravity). You can enable all three. Antigravity runs in local tabs. Badges in the sidebar and OS notifications tell you which conversations are working and which are waiting for you. It runs on Windows and macOS.

## Who it is for

**People who want to keep using VS Code as they always have.** Agentic development environments (ADEs) keep multiplying, and most of them ask you to move to a new editor and chat panel that some company or developer designed. Worktabs does not replace VS Code. Each tab is VS Code (code-server), and the chat is the Claude Code extension itself. Worktabs only adds the frame around them: a tab per worktree and a sidebar that shows every conversation.

**The ADE for when you are at your PC, used alongside cloud sessions.** Claude Code on the web runs in the cloud, so you can use it without turning on your PC. Worktabs is for the time you sit at your PC, and the two are meant to be used together. The author uses Worktabs every day and still uses cloud sessions when away from the PC.

## Why

With AI agents, running many conversations across many repositories at once has become normal. Worktabs started from wanting to see all of them in one place.

**Parallel conversations in one repository collide.** Several conversations in one folder fight over the branch and step on each other's changes. Separate git worktrees keep them apart.

**The Claude Code extension for VS Code cannot give each conversation its own worktree** ([anthropics/claude-code#69554](https://github.com/anthropics/claude-code/issues/69554)). Opening one VS Code per worktree works around that, but on Windows VS Code windows cannot be grouped into tabs (`window.nativeTabs` is macOS only), and on either OS you have to look at each window to see which Claude is waiting for you.

**So Worktabs puts the VS Code of each worktree into tabs of one window and gathers the state of every conversation in a sidebar.** You get nearly full VS Code, and the Claude Code chat panel is the real extension, not a rebuild, so new extension features work right away.

Other tools did not fit this workflow:

- [herdr](https://github.com/herdrdev/herdr) is a terminal multiplexer for agents. It does not fit using Claude Code inside VS Code.
- [Orca](https://github.com/stablyai/orca) runs agents side by side per worktree, but runs Claude Code as a CLI. Its experimental chat panel has fewer features than the VS Code extension.
- The Code tab of the Claude desktop app separates conversations by worktree, but you cannot use the VS Code editor and extensions there.
- Claude Code on the web separates the environment per conversation, but runs in a cloud Linux environment. It cannot fix or check things that need a real machine, which is a bottleneck when building client apps such as this one. It still works well alongside Worktabs ([Who it is for](#who-it-is-for)).
- The VS Code Agents window can use Claude, but through VS Code's own harness, not the Claude Code extension (it runs on a Copilot subscription by default).
- Many tools of this kind are macOS only (Conductor, Superset, and others).

Detailed comparisons and the design decisions are in [docs/research.md](docs/research.md).

### Trade-offs

- Worktabs uses the code-server editor and each agent’s own chat panel.
- Each tab is code-server, not your desktop VS Code. Settings and extensions are kept apart. Worktabs installs agent extensions from Open VSX by default. Compatible, licensed extensions can also be imported from desktop VS Code or VSIX ([extension management](docs/extensions.md)).
- Worktrees made by other means (`git worktree`, Orca, and so on) open as they are.
- Each tab uses about 0.8 GB of memory, in exchange for full VS Code.
- Worktabs runs on Windows, macOS and Linux. WSL tabs are available on Windows.

## Features

- The sidebar shows a tree of owners → repositories → worktrees → conversations. Clicking a worktree opens its VS Code as a tab.
- Each conversation has a badge for working, waiting for approval, or done, and how long it has been in that state. When a conversation in a background tab waits for approval or finishes, an OS notification appears.
- Add and remove worktrees from the sidebar. Files listed in `.worktreeinclude` (such as `.env`) are copied.
- [Create a worktree](docs/worktrees.md#suggesting-a-branch-name) from a task, issue, or PR. A branch name suggestion sends your task text or issue number and title to the agent shown, along with up to 15 recent local and remote branch names. Enter or **Create** also requests a suggestion if the branch name is empty. Type a name first or use a PR branch to skip the request. The first chat message stays in the new worktree as an editable draft until you send it.
- Each worktree row shows the state of the branch's PR (draft, open, merged, closed) and its CI result, plus the CI on main after the merge and the CI of the release tag. A red dot on a repository's icon marks your own PRs there that are approved but not merged yet, even those without a worktree.
- Repository rows mark private and internal GitHub repositories with an icon.
- The repositories of your GitHub account and your organizations that are not cloned yet are listed by owner, and clone with one click (with ghq if it is installed, else with git into ghq's layout under a root you choose once; on Windows, into Windows or WSL). Any other repository clones by its URL from the "＋" menu.
- Idle tabs are suspended to free memory. The tabs open at exit are restored on the next start.
- Worktabs shows subscription usage at the bottom of the sidebar when available.
- Repositories inside WSL open as tabs the same way (Windows only).

The UI is in English or Japanese, following the system's language (`locale` in the settings).

A map of the window, with what you can do in each part, is in [docs/features.md](docs/features.md).

## Requirements

- Windows 11, macOS (tested on macOS 26.5, Apple Silicon), or x64 Linux with a desktop ([details](docs/install.md#linux-targz))
- git
- (Optional) [ghq](https://github.com/x-motemen/ghq). The repository list in the sidebar comes from `ghq list`. Without ghq, the app lists the repositories under ghq's roots (`~/ghq` by default) itself
- (Optional) WSL2, to open repositories inside WSL
- (Only to build from source) Node.js and npm

## Install

Before installing, check [what Worktabs reads, stores, and sends](docs/data-privacy.md). The guide covers differences between releases and how to try one repository with manual approvals.

Download the file for your OS from [Releases](https://github.com/worktabs/worktabs/releases).

- `Worktabs-<version>-setup.exe`: Windows installer. It installs per user, so no administrator rights are needed.
- `Worktabs-<version>-win.zip`: Windows, no installation. Extract it anywhere and run `Worktabs.exe`.
- `Worktabs-<version>-arm64-mac.zip`: macOS (Apple Silicon). Move the extracted `Worktabs.app` to Applications and start it.
- `Worktabs-<version>-x64-linux.tar.gz`: Linux (x64). Extract it to a folder of your own and run `worktabs`.

**Before you run Worktabs**

Windows may show a SmartScreen warning because the app is unsigned. The macOS app has an ad-hoc signature and is not notarized, so Gatekeeper may block it.

I maintain Worktabs on my own as an open source project. I can't currently cover the recurring costs of Windows code signing and Apple Developer Program membership. As downloads grow, I plan to [sign both apps and notarize the Mac app](https://github.com/worktabs/worktabs/issues/473).

**How to check a release**

- Our [review process](.agents/playbooks/codex-reviews.md) calls for checking both the Codex code review and security review on each pull request, including [stable release PRs](https://github.com/worktabs/worktabs/pull/479#issuecomment-7887626629). These reviews cover the changes in that PR.
- [GitHub Actions](https://github.com/worktabs/worktabs/actions) runs tests on Windows and Ubuntu for each PR and on Windows, macOS and Ubuntu for releases. It builds the downloads from the tagged commit. The [install guide](docs/install.md#downloading) shows how to check the SHA-256 checksums and verify the build with GitHub artifact attestations.

See the instructions for [Windows](docs/install.md#installer-and-zip-windows) or [macOS](docs/install.md#macos-zip) or [Linux](docs/install.md#linux-targz), or [build from source](docs/install.md#building-from-source). On first launch, Worktabs downloads code-server and the extensions you choose.

## Usage

1. Start Worktabs, choose your agents, and select how each should handle approval requests. Change these choices in **Settings > Agents**. The sidebar lists your repositories from `ghq list`. Add others with "＋" → "Add repository…" at the top of the sidebar.
2. Click a worktree to open its VS Code in a tab. Sign in from the chat panel if prompted.
3. Watch the badges in the sidebar. Click a conversation, or its notification, to jump to that tab and conversation.
4. Add a worktree from the "＋" on a repository row. Remove one from its right-click menu or the trash button on its row.

See [docs/usage.md](docs/usage.md) and [docs/worktrees.md](docs/worktrees.md) for details.

### Ask your coding assistant

Run `git clone https://github.com/worktabs/worktabs.git` and open the `worktabs` folder in any assistant that can read local files. You can ask questions without installing dependencies, building or running Worktabs.

> I use Worktabs [version] on Windows with a repository in WSL. How do I create a worktree from a GitHub issue? Read the docs in this clone, show the steps and link to the relevant section. Flag any differences from my version. Leave the checkout unchanged.

Replace the version and environment with yours. The default branch may be ahead of your release. Ask follow-up questions in your own language, including why something works that way. Leave private logs and credentials out of prompts.

## Configuration

The settings file is `%APPDATA%\Worktabs\config.json` on Windows, `~/Library/Application Support/Worktabs/config.json` on macOS and `~/.config/Worktabs/config.json` on Linux. Open it from **⋮ > Worktabs settings… > Open settings file**. Keys you leave out use the defaults. See [config.example.json](config.example.json) for an example.

| Key | Meaning |
|---|---|
| `repoSources` | Where the repository list comes from: `"ghq"`, `"wsl:<distro>"` (that WSL distro, with or without ghq) or `"ssh:<alias>"`. The sidebar asks before it scans a new WSL distro. Choose them in Settings > Locations. Default `["ghq", "wsl"]` |
| `repos` | Repositories added by hand |
| `codeServerVersion` | The code-server version to download (default: the tested version) |
| `updateCheck` | Check for new versions of Worktabs, code-server, and extensions at start (default `true`) |
| `agents` | Agents selected on first launch or in **Settings > Agents** |
| `extensions` | Extra extensions to install from Open VSX. Worktabs adds the display language pack automatically |
| `locale` | Display language of the app and of VS Code. Empty (the default) follows the system |
| `permissionMode` | Approval mode for new Claude Code conversations (`manual`, `auto`, `acceptEdits`, `plan`). Choose when first selecting Claude Code |
| `codexApprovalMode` | Approval mode for new Codex conversations (`manual`, `auto-review`). Choose separately for Codex |
| `usageFromLogs` | Read past and new Claude Code and Codex logs for Dashboard usage (default `false`) |
| `idleSuspendMinutes` | Suspend idle tabs after this many minutes (`0` disables) |

All keys, the data folder, and the logs are in [docs/config.md](docs/config.md).

## How it works

- **code-server**: one process per worktree, listening only on `127.0.0.1`. Each worktree has its own `user-data-dir`; extensions are shared, and VS Code settings are shared among the worktrees of a repository.
- **Claude Code hooks**: the extension starts `claude` through a small wrapper (`claudeCode.claudeProcessWrapper`), which adds `--settings` with HTTP hooks. Only conversations started by Worktabs get these hooks; `~/.claude/settings.json` and the repository's `.claude/` are not changed. The wrapper also passes the usage events from Claude's output to the app.
- **Helper extension**: a small extension installed into each code-server. It brings a conversation to the front when you click it in the sidebar, passes the theme colors to the sidebar, and adds desktop commands that VS Code Web lacks (such as revealing a file in File Explorer or Finder).

### The agents' record

Activity and Harness always record work and wait times, counts, names, and paths locally. [Reading agent logs for Dashboard usage](docs/data-privacy.md#when-you-use-dashboard) is optional. Token counts stay local. Dashboard can send repository and branch names and PR numbers to GitHub through `gh`. See the [data folder table](docs/config.md#data-folder).

### Security assumptions

- Everything listens on `127.0.0.1` only: code-server, the hook receiver, and the helper extension. Each uses a random port.
- code-server uses `--auth password` with a random value per start. The app writes the matching cookie into its tab directly; no plain-text password exists, so nobody can log in through the login page.
- The hook receiver checks a token generated per start.
- Other programs running as the same user on the same machine are trusted. Worktabs does not protect against them.

Details are in [docs/architecture.md](docs/architecture.md). To report a vulnerability, see [SECURITY.md](.github/SECURITY.md).

## Third-party software

On the first start, Worktabs downloads and runs:

- [code-server](https://github.com/coder/code-server) from its GitHub releases
- The extensions you select ([Claude Code](https://open-vsx.org/extension/Anthropic/claude-code), [Codex](https://open-vsx.org/extension/openai/chatgpt), or [Google Antigravity](https://open-vsx.org/extension/Google/google-antigravity)) and the language pack for non-English displays, from [Open VSX](https://open-vsx.org/)

Claude Code requires a Claude account and is subject to Anthropic’s terms. Codex requires an OpenAI account and is subject to OpenAI’s terms.

Worktabs is an independent project. It is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI. Claude and Claude Code are trademarks of Anthropic. OpenAI and Codex are trademarks of OpenAI.

## Documentation

Japanese translations are in [docs/ja/](docs/ja/).

| Page | Contents |
|---|---|
| [docs/features.md](docs/features.md) | A map of the window, and what you can do in each part |
| [docs/install.md](docs/install.md) | Install, update, build from source |
| [docs/usage.md](docs/usage.md) | Usage (sidebar, badges and notifications, tabs, usage limits, updating code-server) |
| [docs/worktrees.md](docs/worktrees.md) | Adding and removing worktrees |
| [docs/wsl.md](docs/wsl.md) | Repositories in WSL |
| [docs/data-privacy.md](docs/data-privacy.md) | Data access, storage, network requests, and controls |
| [docs/config.md](docs/config.md) | Settings file and data folder |
| [docs/limitations.md](docs/limitations.md) | Known limitations |
| [docs/outbound.md](docs/outbound.md) | Outbound rules: modes, scopes, matching, approvals, coverage, and how they apply to Electron's requests (in progress) |
| [docs/architecture.md](docs/architecture.md) | How it works |
| [docs/development.md](docs/development.md) | Development (run from source, tests, dev checks) |
| [docs/translations.md](docs/translations.md) | Updating the Japanese documents and UI strings |
| [docs/releasing.md](docs/releasing.md) | Releasing (versioning, CHANGELOG, GitHub Releases) |
| [docs/research.md](docs/research.md) | Summary of the research and verification behind the design (English) |

For questions about Worktabs, Codex and Claude Code can use the `worktabs-help` skill. Other assistants can read the [help guide](docs/agents/worktabs-help.md) directly.

## Contributing

See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for branches, commits, and pull requests, and the [Code of Conduct](.github/CODE_OF_CONDUCT.md) for how we treat each other. Planned work is tracked in [issues](https://github.com/worktabs/worktabs/issues). Issues and pull requests are welcome in English or Japanese.

To turn your experience into a draft issue or comment, use the `worktabs-feedback` skill in Codex or Claude Code, or give your assistant the [feedback guide](docs/agents/worktabs-feedback.md). You decide whether to post it.

## License

[MIT](LICENSE). Third-party software in the installer and zips, and what Worktabs downloads at run time, is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Worktabs does not ship the Claude Code extension. When Claude Code is enabled, Worktabs downloads the extension from Open VSX, under Anthropic's license. Using it needs your own Claude account and is subject to Anthropic's terms of service.

Worktabs does not ship the Codex extension either. When Codex is enabled, it downloads the extension from OpenAI's publication on Open VSX, whose license refers to [OpenAI's terms of use](https://openai.com/policies/row-terms-of-use).
