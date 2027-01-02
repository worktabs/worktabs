# Settings and data folder

**English** | [日本語](ja/config.md)

## Settings file

Every setting can be changed in **Worktabs settings** (the gear in the title bar), so you do not need to edit this file. It stays as a way out, for example to fix a value by hand. Only `codeServerVersion` and `controlPort` have no place in Settings: updates and development set them.

| How you start the app | Settings file |
|---|---|
| Installer or zip version (Windows) | `%APPDATA%\Worktabs\config.json` |
| Worktabs.app (macOS) | `~/Library/Application Support/Worktabs/config.json` |
| Linux version | `~/.config/Worktabs/config.json` |
| `npm run try` ([install.md](install.md#updating-your-own-build-of-worktabs)) | `%LOCALAPPDATA%\Worktabs-try\config.json` (Linux: `~/.config/Worktabs-try/config.json`) |
| `npm start` ([development.md](development.md)) | `config.local.json` in the repository |

- If the environment variable `WORKTABS_CONFIG` is set, the app uses that path, however it was started.
- Click the gear in the title bar and choose **Open settings file** to edit it. **＋ > Add repository…** beside the sidebar filter adds a repository to the file. **Settings > Locations** writes `repoSources`, `ignoredRepoSources`, `repos`, `unclonedRepos`, `hiddenGithubOwners` and `githubHosts` ([usage.md](usage.md#choosing-the-sources)). **Settings > Agents** writes `agents`, `defaultAgent`, `codexApprovalMode`, `permissionMode`, `stalledDays`, `usageFromLogs` and `idleSuspendMinutes`, and **Settings > Appearance** writes `locale`, when you press **Save**. **Settings > Extensions and updates** writes `updateCheck` and `extensions` at once ([extensions.md](extensions.md#settings-on-the-page)).
- Keys you leave out take their default values. See [config.example.json](../config.example.json) for an example.
- `restrictExtensionGallery`, `sidebarWidth`, `extensionsDir`, `codeServerDir`, `wslCodeServerDir` and `pasteFallback` were removed (#517). A value left in the file is ignored and stays there. Worktabs always pins the versions of the extensions it manages, the sidebar goes back to 260 pixels on a double click, the extensions are in `extensions` in the data folder, the tabs run the code-server that Worktabs downloads and checks, and Ctrl+V is left to the page.
- `harnessRecord`, `visualizer` and `branchAgent` were removed too (#517). A value left in the file is ignored and stays there. Worktabs still keeps the live Harness and Activity records. Dashboard log collection starts off on upgrades, including with `harnessRecord: false`. Only `usageFromLogs: true` enables it. **Home** offers Team and Rungraph for local and WSL Git worktrees. Worktabs downloads each viewer only after you choose **Download and start** on its card ([usage.md](usage.md#visualizer)). Branch name suggestions use the default agent (`defaultAgent`).

| Key | Meaning |
|---|---|
| `repoSources` | Where the sidebar gets its list of repositories. `"ghq"` (`ghq list`; without ghq, the repositories under ghq's roots, see [usage.md](usage.md#repositories)), `"wsl:<distro name>"` (the same inside that WSL distro, e.g. `"wsl:Ubuntu-24.04"`; see [wsl.md](wsl.md#opening-them)), and `"ssh:<alias>"` (the same on that [SSH host](ssh.md)). The default is `["ghq", "wsl"]`. `"wsl"` (every distro, in earlier versions) is replaced on the first start with the distros the last list had repositories from, and after that reads nothing. A card in the sidebar asks about each WSL distro installed that is neither here nor in `ignoredRepoSources`; "Scan" adds it here. **Settings > Locations** checks and unchecks these sources. On anything other than Windows, sources starting with `"wsl"` are not read |
| `persistentSshHosts` | SSH aliases whose editors should stay running on the Linux host after disconnect or app quit (default `[]`). Requires [systemd user services and lingering](ssh.md#keep-jobs-running-after-disconnect). Add the host separately to `repos` or `repoSources`. Restart Worktabs after editing. |
| `ignoredRepoSources` | WSL distros answered "Don't scan" in the sidebar, written as `"wsl:<distro name>"` (default `[]`). They are not read, and the sidebar does not ask about them again. A distro unchecked in **Settings > Locations** is added here too. Remove one to be asked again, or check it in Settings (or move it to `repoSources`) to read it |
| `repos` | Repositories added by hand, including [SSH repositories](ssh.md) written as `ssh://alias/absolute/path`. **＋ > Add repository…** adds one. **Settings > Locations** lists them under "Repositories added by hand", where **Add…** adds one and **Remove from list** takes one out (the folder stays) |
| `githubHosts` | Extra hosts to treat as GitHub (e.g. `["git.example.co.jp"]`). github.com, hosts starting with `github.`, `<tenant>.ghe.com`, and hosts gh is signed in to are treated as GitHub without being listed. This is for GitHub Enterprise Server without gh ([architecture.md](architecture.md#github-buttons)). Edit the list under "GitHub Enterprise Server hosts" in **Settings > Locations** |
| `unclonedRepos` | Shows "Repositories not cloned" in the sidebar (default `true`; [usage.md](usage.md#repositories-not-cloned)). With `false`, gh is not asked either, and the owner rows of the other sections do not know which owners are your own accounts ([usage.md](usage.md#owners)). **Show repositories not cloned** in **Settings > Locations** sets it |
| `hiddenGithubOwners` | Owners not shown under "Repositories not cloned". `"<owner>"` (on any host) or `"<host>/<owner>"` (e.g. `["big-org", "ghe.example.com/team"]`). Case-insensitive. This is for leaving out orgs with many repositories. You can also add one with "Hide this owner" in the right-click menu of an owner row. **Settings > Locations** lists them under "Hidden owners", where **Show** takes one out |
| `codeServerVersion` | The code-server version to download into `code-server` in the data folder (default `4.139.1`, the version tested). The download is checked against the SHA-256 that GitHub publishes for it. When you update from the sidebar, the app writes the new version here. The Linux build of the same version is installed in WSL. Not in Settings: updates write it |
| `previewReleases` | Include preview builds in Worktabs update checks (default `false`). **Receive preview releases** in Settings saves this immediately. See [how to return to stable](usage.md#preview-releases). |
| `updateCheck` | At startup, checks GitHub and Open VSX for new versions of Worktabs, code-server, and the extensions (default `true`). It also turns on the checks while Worktabs runs: Worktabs twice a day, and newer versions of imported extensions every minute. With `false`, open settings with the gear. Use **Check for Worktabs updates** for the app and **Extensions and updates** for code-server and extensions. **Check for updates at start** in **Settings > Extensions and updates** sets it; the checks while Worktabs runs follow it without a restart |
| `minimumReleaseAge` | Days a release of code-server or an extension must be public before Worktabs offers or installs it. Worktabs takes the newest release that is old enough. The defaults are 2 days for Claude Code and Codex and 7 days for everything else. Use a number for everything, or an object of exceptions such as `{ "default": 7, "code-server": 14, "anthropic.claude-code": 1 }`. `0` takes new releases at once, for example for an urgent fix. **Settings → Extensions and updates** edits it too ([extensions.md](extensions.md#minimum-release-age)) |
| `extensions` | Extra IDs to install from Open VSX when missing, unless locked to an import. The language pack is added automatically ([extensions.md](extensions.md)). **Extra extensions to install (Open VSX)** in **Settings > Extensions and updates** lists them, adds one (and installs it) and takes one out of the list without uninstalling it. The agents' own extensions are not listed there; `agents` decides them |
| `editorSettings` | [Appearance](#appearance) and [VS Code settings for all tabs](#vs-code-settings-for-all-tabs), including WSL. Only values that differ from the defaults are saved |
| `agents` | A list of one or more of `"claude"`, `"codex"`, and `"antigravity"`. Choose on first launch or in **Settings > Agents** |
| `defaultAgent` | Agent opened in new tabs when more than one agent is enabled (`"claude"`, `"codex"`, or `"antigravity"`). It also suggests branch names. **Default agent for new tabs** in **Settings > Agents** sets it |
| `locale` | Display language of the app and of VS Code (default: empty). Empty follows the system's preferred languages: the first of them the app has (English or Japanese), else English, and VS Code takes the same. The app's own menus, dialogs, and messages are in English or Japanese; another language (such as `de` or `zh-cn`) sets VS Code's, and the app's own show in English. The language pack VS Code needs is installed on its own. **Display language** in **Settings > Appearance** chooses between following the system, English and Japanese (another language written here shows as it is and stays unless you change it). A new language applies after Worktabs restarts |
| `permissionMode` | Initial permission mode for new conversations (`auto`, `manual`, `acceptEdits`, `plan`). If empty, conversations start in Manual. **Permission mode for new Claude Code conversations** in **Settings > Agents** sets it while Claude Code is enabled; an empty value shows as Manual and stays empty unless you change it. After **Save**, the next new conversation in open tabs starts in the new mode (tabs whose helper is not ready get it at their next start); existing conversations keep theirs |
| `codexApprovalMode` | Choose `"auto-review"` or `"manual"` for new Codex conversations. Automatic review selects **Approve for me** only when the active extension offers it and allows it. **Codex approval for new conversations** in **Settings > Agents** sets it |
| `idleSuspendMinutes` | Inactive tabs with nothing working, waiting for approval, or unread are suspended after this many minutes (`0` turns it off, the default; at most `1440`). **Suspend unused tabs after (minutes)** in **Settings > Agents** sets it, and a new value applies without a restart |
| `stalledDays` | Days without a prompt, a commit or a file change after which Dashboard lists a conversation or worktree as stalled (default `7`, from `1` to `365`). **Worktabs settings > Agents** edits it too ([usage.md](usage.md#stalled-conversations-and-worktrees)) |
| `antigravityHistory` | With `usageFromLogs` on, include [local Antigravity token history](usage.md#antigravity-usage) in Dashboard. Defaults to `false`. |
| `usageFromLogs` | **Settings > Agents > Read agent logs for Dashboard usage** (default `false`). Set to `true` to count Claude Code and Codex sessions on this computer and in connected WSL distributions, including past sessions outside Worktabs. Dashboard can ask GitHub to match usage to PRs. Turning it off stops collection and hides the results. `token-usage.json` and `pull-requests.json` stay on disk ([usage.md](usage.md#usage-time-and-prs)) |
| `outboundRecording` | Preview. With `true`, local tabs on Windows and macOS started from then on send the connections of tools that follow the proxy variables through Worktabs, which records where each goes and blocks nothing (default `false`). **Worktabs settings > Network** edits it too ([outbound.md](outbound.md#the-core)) |
| `controlPort` | Control port for development ([development.md](development.md)). Normally not set, and not in Settings |

In the settings dialog, each provider has its own checkbox under "Agents to use". You can enable one or more providers, and at least one stays enabled. The default-agent choice contains only the enabled providers.

On first launch, the agent you choose opens in new tabs and suggests branch names. To use all three, check **Enable all agents** before choosing. Choose an [approval mode](install.md#requirements) for Claude Code and Codex if prompted. For [Antigravity](extensions.md#google-antigravity), choose whether to use **Auto** if Google has no saved preset. You can change the global preset later in **Settings > Agents**. Quitting before you finish discards all answers. Worktabs skips this step if it finds agent settings, an agent extension in `extensions`, or a saved `tabs.json`. Older sessions without agent settings keep the Claude Code default.

Existing installations keep their saved preferences. For agents already enabled without a saved mode, Worktabs continues to request `auto` for Claude Code and `"auto-review"` for Codex. When you enable another agent in **Settings > Agents**, choose its mode before saving. Disabling an agent preserves its saved preference.

Existing tabs and conversation rows keep their provider after saving and restarting. WSL gets its own Linux extension from Open VSX when a tab of the distribution starts, and needs its own sign-in. See [config.codex.example.json](../config.codex.example.json) for a single-agent configuration.

**Worktabs settings > Extensions and updates** shows sources, versions, imports, and updates. Worktabs manages updates for both agents from Open VSX. Desktop and VSIX imports need periodic source updates and re-importing. Worktabs does not fetch them from Microsoft Marketplace ([extensions.md](extensions.md)).

Why `permissionMode` is needed is explained in [limitations.md](limitations.md). It applies to Claude Code only. Codex approvals and sandboxing are different settings in Codex, so Worktabs does not show them as the same choice.

Choose **Worktabs settings > Agents > Codex approval for new conversations** to save a Codex preference independently of Claude. It applies to the visible new, empty Codex composer in every Worktabs tab, including after restart or reopening. Hidden retained chats do not consume initialization. If more than one permission picker is visible, Worktabs waits until it can identify one. A setting changed while a composer is open applies to the next new conversation. Resumed conversations keep their selected mode. Worktabs also preserves Full Access and custom profiles. Opening the permission picker takes precedence over initialization; ordinary typing and clicks elsewhere do not cancel it.

The Codex permission control shows the effective mode. An older extension, an unavailable feature, a managed restriction, or an unrecognized permission picker keeps the extension's existing mode, normally **Ask for approval**. Worktabs does not pass unsupported reviewer values to older app-servers. It checks the active picker again when its webview restarts, including after extension updates, re-imports, or restoration of a previous version. Each local or WSL tab uses its own active extension and runtime.

Worktabs selects the extension's own approval option. It does not change global Codex configuration, install a second CLI, accept approval requests itself, or select Full Access. [Automatic review](https://learn.chatgpt.com/docs/sandboxing/auto-review) retains the sandbox and routes eligible requests to a reviewer; denials and errors still prevent the requested action.

When Codex is enabled, Worktabs also manages a few Codex editor settings in each tab's VS Code. It sets `chatgpt.openOnStartup` to `false`, because Worktabs opens the Codex panel itself. It sets `chatgpt.localeOverride` to the VS Code display language, except for English where the setting is cleared.

Worktabs also sets `chatgpt.runCodexInWindowsSubsystemForLinux` to `false`. Worktabs chooses Windows or WSL by opening either a Windows tab or a WSL tab. It does not let the Codex extension redirect a Windows tab into WSL.

Worktabs does not write Codex's `config.toml`. The Codex model, approval policy, sandbox mode, MCP servers, personalization, and login stay in Codex. This keeps Worktabs from mixing Claude Code's permission mode with Codex's own approval and sandbox model. When [local MCP](local-mcp.md#let-claude-code-and-codex-use-worktabs-tools) lets Codex use Worktabs tools, Worktabs adds its server to each app-server it launches with `-c` overrides, and `config.toml` stays as it is.

For [Antigravity](extensions.md#google-antigravity), branch suggestions use `agy` in `~/.gemini/bin`. Claude and Codex bundle their executables in their extensions. Neither provider needs a separate `codex` or `claude` on `PATH`. Updates, re-imports, and restores also replace the executable used by subsequent suggestions ([extensions.md](extensions.md)).

For a WSL repository, suggestions use the Linux extension installed in that repository's distribution under `~/.worktabs/extensions`. Open a tab in the distribution to install Codex there from Open VSX, or import the matching Linux Codex extension first. Claude uses its Linux Open VSX extension there. Windows executables and Windows login credentials are not used for WSL suggestions.

The add-worktree dialog explains how to fix missing extension files and how to sign in when authentication is missing or expired. Sign in through the provider's chat panel in a local Worktabs tab, or in a tab in the matching WSL distribution. Other execution failures keep the CLI's error message. Startup and settings-save warnings for Codex branch suggestions check the local extension executable; the suggestion checks the environment of the selected repository.

## Appearance

Open **Worktabs settings > Appearance** to choose the colors of the Worktabs window and of VS Code in every tab, including WSL. The sections of Worktabs settings are listed down the left of the dialog.

**Color theme** starts at **Follow VS Code**. Each repository keeps its VS Code theme choices. Turn off **Follow system colors** to use a single theme in VS Code without switching when the system changes.

Choose **Worktabs themes** to use one of the Worktabs themes in every tab. Pick one dark theme and one light theme from the cards. **Light and dark** can follow the system or keep the dark or light theme.

| Dark themes | Light themes |
|---|---|
| Jade: charcoal with teal (default) | Linen: off-white with wine red (default) |
| Sapphire: charcoal with blue | Mint: white with teal |
| Amethyst: charcoal with violet | Sky: white with blue |
| Topaz: charcoal with amber | Lilac: white with violet |
| Rose Quartz: charcoal with rose | Honey: white with amber |
| Midnight: deep indigo | Blossom: white with rose |

The Carbon, Fjord and Paper families of earlier versions are gone. A saved family now selects the Worktabs themes with Jade and Linen. A theme picked by name in VS Code's own theme picker is not changed: choose it again, or choose **Worktabs themes** here.

Worktabs remembers the independent **Follow system colors** switch. Choose **Follow VS Code** and save to restore the previous themes, including settings that were unset. **Cancel** discards the draft. **Restore defaults** resets this section in the draft.

A ready helper applies a saved change immediately. Reopen a tab if it was still starting, in Restricted Mode or missing the helper. Suspended tabs pick up the choice when they resume. A failed restore keeps the original choices for the next start.

## VS Code settings for all tabs

Open **Worktabs settings > VS Code** in Worktabs. These settings apply to every repository and folder, including WSL. Click **Save** to send changes to open tabs. Some changes take effect when you reopen a tab. To undo your choices, click **Restore defaults**, then **Save**.

The menu bar appears across the top except in full screen (`classic`). Choose **Side bar button** (`compact`) for the old layout. You can also keep the menu visible in full screen, show it on demand, or hide it.

**Agent launch buttons** defaults to **Hidden (recommended)**. It hides the Claude Code and Codex launch buttons above an editor. Markdown preview, Split Editor, diff actions, shortcuts and the right chat pane remain available. **Show** restores the buttons that Worktabs hid. Individual menu customizations still apply.

On upgrade, the previous **Editor actions → Hidden** choice returns the toolbar to the tab bar and hides just the two launch buttons. An explicit **Title bar** choice stays in place. Worktabs saves **Show** as `editorSettings.agentLaunchButtons` set to `"show"` in `config.json`. Each open workbench gets the choice on save. New and suspended tabs apply it when they load.

Worktabs applies these settings and the [appearance](#appearance) each time a tab starts. Other preferences, such as what to open on startup, stay with each repository. Worktabs leaves the project's `.vscode/settings.json` alone.

| VS Code setting | Worktabs default |
|---|---|
| `window.menuBarVisibility` | `"classic"` |
| `worktabs.colorTheme` | `"vscode"` (also accepts `"worktabs"`) |
| `worktabs.colorScheme` | `"system"` (also accepts `"dark"` and `"light"`) |
| `worktabs.darkTheme` | `"Jade"` (or another dark theme above) |
| `worktabs.lightTheme` | `"Linen"` (or another light theme above) |
| `window.autoDetectColorScheme` | `true` when following VS Code. A Worktabs theme uses its own appearance choice |
| `workbench.editor.editorActionsLocation` | `"default"` |

Worktabs no longer sets `security.workspace.trust.enabled` to `false` for new repositories. Existing values stay in place. To enable Workspace Trust for a repository that has it off, turn it on in VS Code's user settings.

## Data folder

The data folder is `%APPDATA%\Worktabs` on Windows, `~/Library/Application Support/Worktabs` on macOS and `~/.config/Worktabs` on Linux. With `npm run try` it is `%LOCALAPPDATA%\Worktabs-try` (Linux: `~/.config/Worktabs-try`), and if the environment variable `WORKTABS_DATA_DIR` is set, it is that folder. The entries marked "agents' record" make up the record of the agents' sessions that Dashboard and Harness show. Worktabs keeps the live Harness record and Activity times locally. With `usageFromLogs` enabled, it also keeps token counts and PR matches locally. To match those counts to PRs, Dashboard can send repository and branch names and PR numbers to GitHub. These files omit prompts, replies and tool contents. The main contents are:

| Location | Contents |
|---|---|
| `local-mcp.json` | Optional [local MCP access grants](local-mcp.md), written by Settings > Local MCP. Disabled when absent |
| `outbound-rules.json` | Optional [outbound rules](outbound.md#the-rules-file). Monitor, which blocks nothing, when absent |
| `outbound-trusted.json` | The version of `outbound-rules.json` applied last, and its digest. A change to the rules file applies only once you confirm it ([outbound.md](outbound.md#trust-boundary)) |
| `outbound-history.jsonl`, `outbound-history/` | The outbound connections behind the Security view's Report, the older ones compressed in the folder: at most 1,000,000, none older than 90 days, without URL paths, credentials, headers or bodies. **Clear history…** in the Report removes it ([outbound.md](outbound.md#history)) |
| `outbound-hosts.json` | The hosts your tabs reached for the first time, with their first connection, and the names of those you marked as checked ([outbound.md](outbound.md#new-destinations)) |
| `tabs.json` | The open tabs and their ports (`tabs`), ports of closed tabs (`ports`, per folder), when a tab of each repository was last used (`repoUsed`) and when you last prompted in it (`repoPrompted`), the view chosen in the header (`view`: `chat`, `review` or `code`), and the chat panel and side bar widths that all tabs share (`panelWidths`, in pixels, with a pair under `code` and one under `review`). Why ports are remembered and when they are forgotten: [architecture.md](architecture.md#code-server). The shared widths: [architecture.md](architecture.md#width-of-the-right-chat-panel) |
| `window.json` | Window size, position, and maximized state, the window width of each view (`chatWidth`, `reviewWidth`, `codeWidth`), and the sidebar width set by dragging |
| `repos.json` | The last list of repositories read (`repos`), the worktrees read (`worktrees`), the remote of each repository (`remotes`: provider, GitHub URL, owner on its host, the key a URL clone tells it by (`<host>/<path>`), visibility, and the current URL of repositories that were renamed or moved to another owner), and the accounts gh is signed in to with the repositories of their orgs (`owned`; the ones not cloned are shown from these). On the next start, the app shows this first |
| `theme.json` | The colors of the VS Code theme last matched |
| `usage.json` | The last Claude usage received (the windows and the monthly spend limit) |
| `token-usage.json` | With `usageFromLogs` on, token usage read from the Claude Code and Codex logs and any enabled local Antigravity history for Dashboard, by day, folder (the worktree the conversation worked in), Git branch, agent and model, for 13 months. It also keeps the fix rounds (prompts sent after a finished turn) as counts by day, folder, branch and agent, how far each log was read with the worktree its conversation was in, the repository found for each folder, the worktrees calls went to with their branches, and one-way hashes of the API calls of the last two days to count each once. Older hashes are kept while a log or log folder cannot be read, or the last read of a WSL distribution was cut off. No prompts, replies or tool contents (agents' record; [architecture.md](architecture.md#token-usage)) |
| `pull-requests.json` | With `usageFromLogs` on, GitHub's answers for Dashboard's PR view: per repository, its GitHub address, when it was last asked and how that went, the merged pull requests (number, title, address, merge and creation times) of each branch with tokens, and the CI failures and pushes after opening of the pull requests with tokens. Asked again after 30 minutes (agents' record; [architecture.md](architecture.md#tokens-per-pull-request)) |
| `activity-time.json` | What Activity observed, for Dashboard's Time view: work and waiting times per day, conversation and working folder for 13 months, and the timeline's intervals of the last 24 hours so they survive a restart. Conversation IDs are kept only as one-way hashes. No titles, prompts or replies (agents' record; [architecture.md](architecture.md#activity-time)) |
| `code-server\` | The code-server the app downloaded (the current version and the one before) |
| `extensions\` | Extensions shared by all tabs |
| `extension-imports\` | Imported snapshots, SHA-256 hashes, per-platform source records, and the previous snapshot for restoration |
| `instances\<tab ID>\` | The code-server `user-data-dir` of each tab. For tabs of git repositories, the settings in `User\` are kept the same as in `repos\` below |
| `repos\<repository ID>\` | For each repository, the VS Code settings shared by the tabs of its worktrees (`settings.json`, `keybindings.json`, `tasks.json`, `mcp.json`, `snippets\`, `prompts\`). `repo.json` holds the repository path and the tabs that joined the sharing. It stays after a worktree is removed ([architecture.md](architecture.md#sharing-vs-code-settings)). `harness.json` holds what the repository's Claude Code and Codex sessions used, day by day, for the last 30 days (agents' record; [architecture.md](architecture.md#harness-record)) |
| `bin\` | macOS and Linux. The claude wrapper (`claude-wrap` and `mac-claude-wrap.js`). Rewritten at every start ([architecture.md](architecture.md#the-claude-wrapper)) |
| `logs\` | Logs (below) |

For WSL tabs, code-server, the extensions, and the agent are placed in `~/.worktabs` in WSL ([wsl.md](wsl.md)).

### Logs

Logs are in `logs\`.

- `hooks.log`: Claude Code hooks and the usage received
- `code-server-<tab ID>.log`: code-server for each tab. Logs of code-server for WSL tabs are written under the same name
- `updates.log`: Updates of Worktabs, code-server and the extensions, and the agent chats that did not start. On Windows, the start after a Worktabs update also writes what the swap recorded (see [usage.md](usage.md#updating-worktabs))
- `repos.log`: Sources whose repository list could not be read, and why (WSL not installed, and so on). Also hosts where gh could not read the visibility or the account's repositories, the ghq or git output when a clone fails, and repositories whose remote git could not read for the GitHub buttons
- `settings.log`: Why VS Code settings could not be shared between tabs
- `token-usage.log`: Agent logs that could not be read for Dashboard's token usage, and why
- `tabs.log`: Tabs that could not start, and why (the message the tab's page shows)
