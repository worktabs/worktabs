# WSL repositories

**English** | [日本語](ja/wsl.md)

Repositories inside WSL (`\\wsl.localhost\<distro>\...`) also open as tabs. It works like the VS Code WSL extension: the app window stays on Windows, and code-server (the Linux build) runs inside WSL. WSL also needs git inside it.

To use SSH for this distribution or one on another PC, see [SSH repositories](ssh.md).

## Opening them

- The list reads the distros you choose, written as `"wsl:<distro>"` in the `repoSources` setting (for example, `["ghq", "wsl:Ubuntu-24.04"]`).
  - In each distro, the app runs `ghq list` if ghq is installed there. ghq may also be one that the shell's startup files put on the PATH (such as `~/go/bin`).
  - Without ghq, the app finds the repositories under ghq's roots in that distro, as it does on Windows ([usage.md](usage.md#repositories)). The roots are `GHQ_ROOT`, otherwise every `ghq.root`, otherwise `~/ghq`, plus the `ghq.<url>.root` folders. They are read with the shell's environment.
  - Both run as one `sh` script that the app passes in each time. Nothing is installed or written in the distro, which needs only `sh`, `find` and `git`.
- When a distro is installed that you have not chosen yet, a card at the bottom of the sidebar asks whether to scan it. The app lists the installed distros with `wsl.exe -l -q`, which does not start WSL. Docker Desktop's distros are left out. With several new distros, the card asks about one at a time and says how many more are waiting.
  - "Scan" adds `"wsl:<distro>"` to `repoSources` and reads the distro now.
  - "Don't scan" adds `"wsl:<distro>"` to the `ignoredRepoSources` setting, and the app does not ask again.
  - × closes the card until the next start.
  - To change an answer later, check or uncheck the distro in **Settings > Locations** ([usage.md](usage.md#choosing-the-sources)).
- Earlier versions read every distro (`"wsl"` in `repoSources`, also part of the default `["ghq", "wsl"]`). On the first start after upgrading, the app replaces `"wsl"` with `"wsl:<distro>"` for each distro the last list had repositories from, and saves that. The same repositories show, and the card asks about the other distros. From then on, `"wsl"` reads nothing. If the settings file has `"repoSources": ["ghq"]` (written by "Add repository…" in earlier versions), the card asks about each distro once.
- A chosen distro that is no longer installed stays in `repoSources` but is not read, and its repositories leave the list. When `wsl.exe` does not answer, the chosen distros are read anyway.
- At startup, the app starts the agent ([architecture.md](architecture.md)) only in the distros that had repositories last time. Other distros are only read when the list is reloaded.
- On a PC without WSL, nothing is asked or read (no error, and startup is not slower).
- You can also pick a folder inside WSL from "Linux" in Explorer with "Add repository…" or "Open folder…".

In the sidebar, WSL repository rows show "WSL" (hover to see the distro name). Windows repositories do not. Windows and WSL repositories of one owner share one owner row ([usage.md](usage.md#owners)).

## Cloning

You can also clone into WSL from "Repositories not cloned" in the sidebar ([usage.md](usage.md#repositories-not-cloned)), or any repository by its URL with "Clone repository…" in the "＋" menu ([usage.md](usage.md#clone-by-url)), choosing "WSL: <distro>" in "Clone to".

- Pressing the clone button shows a menu to choose the destination: "Windows" or "WSL: <distro>".
  - The WSL choices are every distro installed (`wsl.exe -l -q`, without Docker Desktop's), whether or not ghq is installed in it and whatever `repoSources` says. The app reads them at startup and again each time the menu opens, so a distro installed meanwhile appears from the next time. Listing them does not start WSL.
  - If Windows is the only choice, no menu appears and the app clones into Windows right away.
- If ghq is installed, the app runs `ghq get` inside WSL. ghq may also be one that the shell's startup files put on the PATH (such as `~/go/bin`).
- Without ghq, the app runs `git clone` with git inside WSL, into ghq's layout under the root ghq would use in that distro (`GHQ_ROOT` or `ghq.root` there, read with the shell's environment). The first clone into a distro without a root asks for one in the [root dialog](usage.md#root-dialog), starting with `~/ghq` of that distro, and saves it with `git config --global --add ghq.root` inside the distro. Later clones go there without asking. With no folder in the field, "Browse…" opens in the distro's `/home`. The field holds a `\\wsl.localhost\<distro>\...` path, and the Linux path is shown below it.
- Cloning into a distro you have not chosen chooses it: the app adds `"wsl:<distro>"` to `repoSources` (and removes it from `ignoredRepoSources`), so the repository keeps showing. If the settings file cannot be written, the cloned folder is added to the `repos` setting instead.
- https or SSH follows the gh setting inside WSL (`gh config get git_protocol`). Without gh, it is https.
- Authentication uses the git settings inside WSL. They are separate from the gh sign-in and Git Credential Manager on Windows, so for private repositories, run `gh auth login` and `gh auth setup-git` inside WSL, or set up git in WSL to use the Git Credential Manager on Windows.
- The list of repositories itself comes from gh on Windows (not gh inside WSL). Whether a repository is already cloned is checked against both Windows and WSL repositories.

## What runs in WSL inside a tab

In a tab, everything except the screen runs inside WSL.

- The VS Code terminal opens a WSL shell, and its working folder is the worktree's Linux path.
- The Linux build of the Claude Code extension is installed, and claude also runs inside WSL. claude's Bash tool, hook commands, and MCP servers run inside WSL too. Conversation history and settings are in `~/.claude` in WSL.
- Worktabs reads Claude Code's transcripts (for the conversation rows) and the harness files the Harness view shows (instruction files, rules, skills, and settings in the repository and in `~/.claude`) through its agent in the distribution, which is faster than reading them from Windows through `\\wsl.localhost`. When no tab of the distribution has started, so no agent runs there, they are read through `\\wsl.localhost` as before, and reading them does not start the distribution.
- When Settings lets Claude Code or Codex use [local MCP](local-mcp.md#let-claude-code-and-codex-use-worktabs-tools), they connect in WSL tabs too. Their requests reach Worktabs through its agent in the distribution. Claude Code conversations in WSL also receive messages and assignment reports through it. Codex conversations in WSL do not receive them yet.
- Extensions such as git for source control, tasks, and language servers also run inside WSL.
- The PATH is the same as in a WSL terminal. code-server reads environment variables from a login shell (`$SHELL -i -l`) for the extension host (as the VS Code server does). node installed with nvm and the like are visible.
- `code <file>` in the terminal opens the file in that tab. `code <folder>` opens it in a new tab.

Adding and removing worktrees, branch names, and the GitHub buttons (`git remote` and `gh`) in the sidebar also use git and gh inside WSL.

"Copy Linux path" in the tab menu copies the path inside WSL (`/home/...`). "Copy path" gives `\\wsl.localhost\...`.

VS Code settings are shared among the tabs of worktrees of the same repository, as with Windows repositories ([usage.md](usage.md#vs-code-settings)). They are not shared with tabs of Windows repositories. The shared settings are kept in the Windows data folder (`repos\`) and written to `~/.worktabs/instances/<tab ID>/User` in WSL for each tab.

## First use

- The first time you open a WSL tab, the app downloads the Linux build of code-server (about 210 MB) on Windows and extracts it to `~/.worktabs/code-server` in WSL. The tab's page shows a bar that fills as each goes. Extensions of the same versions as the Windows tabs are installed to `~/.worktabs/extensions` in WSL. Other tabs opened in the same distribution meanwhile wait for this and then start.
- Claude Code is the exception: WSL takes its latest release from Open VSX. When the Windows tabs have a newer Claude Code than WSL, WSL takes the latest again the next time a tab starts while none of the distribution's tabs runs.
- claude needs a separate login in `~/.claude` in WSL (start `claude` once in a WSL terminal and log in).
- When WSL is stopped, the first tab takes a few extra seconds to start.

- Claude in WSL tabs does not report usage yet ([usage.md](usage.md#claude-usage)).

## Removing Worktabs from a distribution

Worktabs keeps everything it puts in a distribution in `~/.worktabs`. It installs no packages, uses no other node, and changes no shell profile or setting of the distribution. The folder holds:

| Location | Contents |
|---|---|
| `bin/` | The WSL agent (`wsl-agent.js`) and the claude wrapper (`claude-wrap`). Rewritten when the agent starts |
| `hook-settings.json` | The Claude Code hooks Worktabs adds with `--settings` to the sessions it starts |
| `code-server/` | The Linux build of code-server, and the node it comes with, which the agent runs on |
| `code-server.yaml`, `install/`, `vsix/`, `unpinned-extensions.json` | code-server's settings, and what installing extensions needs |
| `extensions/` | The extensions of the distribution's tabs |
| `instances/<tab ID>/` | Each tab's VS Code user data, with its settings and the Codex wrapper |
| `team-readers/` | What the Team view reads the distribution's sessions with |
| `ssh/<host>/` | The same files for a host you reach over SSH, kept on that host ([ssh.md](ssh.md)) |

To remove them, close the distribution's tabs or quit Worktabs, then run this in the distribution:

```sh
rm -rf ~/.worktabs
```

If you set up SSH to the distribution itself with [ssh.md](ssh.md#connect-to-wsl-on-this-pc), also remove `~/.worktabs-sshd` as that guide says. The next WSL tab you open puts the files back.

What Claude Code and Codex write themselves, such as `~/.claude` (sign-in and conversation history) and `~/.codex`, is theirs. It stays.

The environments where WSL was tested are in [limitations.md](limitations.md), and how it works is in [architecture.md](architecture.md#wsl-windows).
